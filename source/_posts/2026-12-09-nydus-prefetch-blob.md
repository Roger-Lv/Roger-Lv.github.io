---
title: "Nydus 启动预取优化：将关键文件组织为独立 Blob"
date: 2026-12-09 18:46:00
categories: AI Infra
tags: [Nydus, 镜像分发, 容器运行时]
description: "沿着一个启动文件，追踪 Nydus 如何从原 Blob 复制压缩 Chunk、更新偏移，并重建 RAFS Bootstrap。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
pandoc_tables: true
manuscript_soft_wrap: true
---
# Nydus 启动预取优化：将关键文件组织为独立 Blob

> 面向初学者的源码解读\
> 主题：RAFS 元数据、文件树恢复、Chunk 重组、Blob Table 与 Bootstrap
> 重建

------------------------------------------------------------------------

## 1. 背景：为什么需要启动预取？

Nydus
是一种支持按需读取镜像文件数据的容器镜像方案。与传统上先完整下载、解包镜像层再启动容器的方式不同，Nydus
可以先准备文件系统元数据，应用真正读取某个文件时，再根据元数据定位到远端数据。

这种按需读取降低了启动前必须下载的数据量，但也带来一个问题：应用启动时通常会立即访问一批已知文件。例如：

-   `/bin/python`
-   `/lib/libc.so`
-   `/app/main.py`
-   `/app/config.json`

如果这些文件的数据分散在多个 Blob
中，启动阶段可能需要访问多个远端对象。对于已知的启动关键文件，可以考虑提前把它们对应的数据组织起来，形成一个独立的数据对象，供启动阶段优先获取。

本文介绍一种 Nydus 镜像离线优化方法：

**根据用户提供的预取文件列表，从原有 RAFS 镜像数据中抽取这些文件对应的
Chunk，生成一个独立的 Prefetch Blob，并重新生成
Bootstrap，使文件系统元数据指向新的数据布局。**

这里需要明确：本文讨论的是离线数据重组和元数据生成过程，不等同于完整的镜像发布、Registry
上传或运行时预取调度。

## 2. 基础概念：文件、Inode、Chunk、Blob 和 Bootstrap

理解整个过程，需要先分清几个概念。

### 2.1 文件与 Inode

文件系统需要描述目录和文件。一个文件或目录会有对应的元数据记录，可以通过
Inode（索引节点）理解。

例如：

``` text
/
├── bin/
│   └── python
├── lib/
│   └── libc.so
└── app/
    ├── main.py
    └── config.json
```

文件系统元数据需要表达：

-   哪些节点是目录，哪些节点是普通文件；
-   目录与子节点之间是什么关系；
-   文件大小、属性等信息；
-   文件内容由哪些数据块组成。

在 Nydus Builder 中，文件树由 `Tree`、`TreeNode` 等结构表示。Tree
节点不只是文件名，还关联文件节点信息及其 Chunk 元数据。

### 2.2 Chunk：文件数据块

一个文件的数据可能被切分成一个或多个 Chunk。

例如：

``` text
/app/main.py
    ├── Chunk 0
    ├── Chunk 1
    └── Chunk 2
```

Chunk 元数据包含定位数据所需的信息。本文涉及的关键字段包括：

-   `blob_index`：Chunk 属于 Blob Table 中的哪个 Blob；
-   `index`：Chunk 在对应 Blob 中的编号；
-   `compressed_offset`：压缩数据在 Blob 中的偏移；
-   `compressed_size`：压缩数据的长度；
-   `uncompressed_offset`：解压后数据在逻辑布局中的偏移；
-   `uncompressed_size`：解压后数据的长度。

可以先把 Chunk
理解为文件内容的一段，而这些字段告诉系统这段数据在哪里、长度是多少。

### 2.3 Blob：存放实际数据的对象

Blob 是实际承载数据字节的对象。一个 Blob 内部可以包含多个 Chunk 的数据。

例如：

``` text
Blob A
├── Chunk 0 的压缩字节
├── Chunk 1 的压缩字节
└── Chunk 2 的压缩字节
```

Blob 是数据载体，不是文件目录。

### 2.4 Bootstrap：文件系统元数据和数据定位信息

Bootstrap 是 RAFS
文件系统使用的元数据。它描述文件系统的目录、文件、Inode，以及文件 Chunk
与 Blob 的映射关系。

可以用一个简化模型理解：

``` text
Bootstrap
├── 文件/目录元数据
│   ├── /app
│   └── /app/main.py
│       ├── Chunk 0
│       └── Chunk 1
└── Blob Table
    ├── index 0 -> Blob A
    └── index 1 -> Blob B
```

这是概念示意，并非 Bootstrap 二进制格式的完整结构。

当文件系统读取文件时，需要先通过元数据找到该文件对应的 Chunk，再根据
Chunk 的 `blob_index` 找到 Blob，最后根据偏移和长度读取数据。

**一句话总结：Bootstrap 负责描述文件和数据的位置关系，Blob
存放实际数据，Chunk 是文件数据的块。**

## 3. 优化工具的输入与输出

优化工具通过命令行接收原始 Bootstrap、预取文件列表和本地 Blob
目录。命令形式可以概括为：

``` bash
nydus-image optimize \
    --bootstrap <bootstrap-path> \
    --prefetch-files <prefetch-list> \
    --blob-dir <blob-directory>
```

参数含义：

  参数                        含义
  --------------------------- --------------------------------
  `--bootstrap` / `-B`        输入的 RAFS Bootstrap 文件路径
  `--prefetch-files` / `-p`   预取文件列表，每行一个文件路径
  `--blob-dir` / `-D`         本地 Blob 所在目录

预取列表示例：

``` text
/bin/python
/lib/libc.so
/app/main.py
/app/config.json
```

这些路径是输入提示。工具会根据路径，从 Bootstrap
恢复出来的文件树中查找对应节点。

## 4. 整体处理流程

``` text
用户执行 nydus-image optimize
              |
              v
      解析命令行参数
              |
              v
      读取 prefetch 文件列表
              |
              v
      加载原始 Bootstrap
              |
              v
      从 Bootstrap 恢复 Tree
              |
              v
      根据路径找到预取文件节点
              |
              v
      读取这些节点对应的原始 Chunk
              |
              v
      将压缩 Chunk 字节写入新 Prefetch Blob
              |
              v
      更新 Chunk 元数据及 Blob Table
              |
              v
      重新生成 Optimized Bootstrap
```

## 5. 第一步：加载输入 Bootstrap

命令处理函数首先读取参数：

``` rust
let blobs_dir_path = Self::get_blobs_dir(matches)?;
let prefetch_files = Self::get_prefetch_files(matches)?;
let bootstrap_path = Self::get_bootstrap(matches)?;
let config = Self::get_configuration(matches)?;
```

其中 `get_prefetch_files()` 会读取文本文件，并逐行处理：

-   空行跳过；
-   纯空白行跳过；
-   其他行去除首尾空白后加入列表。

接着初始化 `BuildContext`，并调用：

``` rust
let sb = update_ctx_from_bootstrap(
    &mut build_ctx,
    config,
    bootstrap_path
)?;
```

`update_ctx_from_bootstrap()` 的关键操作是：

``` rust
let (sb, _) = RafsSuper::load_from_file(
    bootstrap_path,
    config,
    false
)?;
```

这说明优化阶段使用哪个 Bootstrap，不是程序自动搜索出来的，而是由命令行
`--bootstrap` 参数明确指定。

`RafsSuper::load_from_file()` 加载 RAFS 元数据，并返回 `RafsSuper`
对象。这个对象随后被用于恢复 Tree、读取原 Blob 信息等。

该函数还会从超级块中读取并更新构建上下文中的配置，例如 Blob
features、RAFS 版本、压缩算法，以及 tarfs 模式对应的转换类型。这样新建
Blob 时可以沿用输入 Bootstrap 的相关设置。

## 6. 第二步：从 Bootstrap 恢复内存文件树

代码：

``` rust
let mut tree = Tree::from_bootstrap(&sb, &mut ())?;
```

这一步很容易被误解成扫描磁盘上的目录。实际上，这里是利用已经加载的 RAFS
元数据构造 Builder 内部使用的 Tree。

概念上可以理解为：

``` text
输入 Bootstrap
      |
      v
RafsSuper 元数据访问对象
      |
      v
Tree::from_bootstrap()
      |
      v
内存中的 Tree / TreeNode
```

恢复出来的 Tree 大致对应这样的目录关系：

``` text
/
├── bin/
│   └── python
├── lib/
│   └── libc.so
└── app/
    ├── main.py
    └── config.json
```

Tree 节点还携带文件节点信息以及 Chunk
元数据，所以后续不仅能找到文件名，还能从节点中得到它对应的 Chunk。

注意：`Tree` 是 Builder
侧用于处理文件系统元数据的内存数据结构；它不是运行时挂载出来的 Linux
VFS，也不是实际容器中的目录树。

## 7. 第三步：根据路径从 Tree 中筛选节点

核心代码：

``` rust
let mut prefetch_nodes: Vec<TreeNode> = Vec::new();

for f in prefetch_files.iter() {
    let path = PathBuf::from(f);

    if let Some(tree) = tree.get_node(&path) {
        prefetch_nodes.push(tree.node.clone());
    }
}
```

逐行解释。

### 7.1 `prefetch_files.iter()`

`prefetch_files` 是从文本文件读取的路径列表。`iter()`
逐个遍历其中的路径字符串，类似 Python：

``` python
for f in prefetch_files:
    ...
```

### 7.2 `PathBuf::from(f)`

把字符串路径转换为 Rust 标准库的路径类型 `PathBuf`。后续 Tree
的路径查找接口使用路径对象。

### 7.3 `tree.get_node(&path)`

在已经恢复出来的内存 Tree 中按路径查找节点。

例如查找 `/app/main.py`，概念上就是：

``` text
/
  -> app
      -> main.py
```

这不是访问 Registry，也不是重新打开镜像里的文件，更不是对宿主机
`/app/main.py` 执行磁盘查找。它只是查找内存中的 Tree。

`get_node()` 返回一个可选结果。找到时为 `Some(...)`，找不到时为 `None`。

因此：

``` rust
if let Some(tree) = tree.get_node(&path) {
    ...
}
```

表示只有找到节点才执行内部代码。按当前实现，列表中找不到的路径会被跳过，而不是在这里立即报错。

### 7.4 `tree.node.clone()`

把找到的节点句柄克隆后放进 `prefetch_nodes`。

这里克隆的是 Tree 节点所使用的节点引用/句柄，不是把文件内容或整个 Blob
复制一遍。真正的数据读取和写入发生在后面的节点处理函数中。

这一段代码的整体含义是：

**根据用户给出的文件路径，从内存文件树中筛选出需要处理的文件节点，交给后续预取数据重组逻辑。**

## 8. 第四步：初始化新的 Prefetch Blob

核心实现使用一个状态结构保存新 Blob 的构建状态：

``` rust
struct PrefetchBlobState {
    blob_info: BlobInfo,
    blob_ctx: BlobContext,
    blob_writer: Box<dyn Artifact>,
}
```

可以把它理解为：生成新 Blob 时，需要同时维护三类东西。

  --------------------------------------------------------------------------
  字段                                用途
  ----------------------------------- --------------------------------------
  `blob_info`                         新 Blob
                                      的元信息，例如索引、特征、压缩配置等

  `blob_ctx`                          构建过程中维护的 Blob
                                      状态，例如偏移、Chunk 数量、Hash 等

  `blob_writer`                       将新 Blob 数据写到输出位置的 Writer
  --------------------------------------------------------------------------

初始化过程会创建新的 `BlobInfo`、`BlobContext` 和 `ArtifactWriter`。新
Blob 最初使用临时标识 `prefetch-blob`。

新 Blob 的索引来自原 Blob Table 的条目数量：

``` rust
let blob_layer_num = blob_table.entries.len();
```

也就是说，新 Blob 被追加到原有 Blob 索引表的末尾。

## 9. 第五步：从原 Blob 读取压缩 Chunk

最核心的处理函数针对一个预取文件节点，找到原始 Blob，读取文件对应的
Chunk，并将 Chunk 数据写入新 Blob。

### 9.1 找到 Tree 节点

``` rust
let tree_node = tree
    .get_node_mut(&node.borrow().path())
    .ok_or(anyhow!("failed to get node"))?
    .node
    .as_ref();
```

这里根据节点路径再次从 Tree 中获取可变节点。后续需要修改该节点的 Chunk
元数据，因此使用 `get_node_mut()`。

### 9.2 根据 Chunk 的 Blob 索引找到原 Blob

``` rust
let blob_id = tree_node
    .borrow()
    .chunks
    .first()
    .and_then(|chunk| {
        blob_table.entries.get(
            chunk.inner.blob_index() as usize
        )
    })
    .map(|entry| entry.blob_id())
    .ok_or(anyhow!("failed to get blob id"))?;
```

理解这段代码需要知道：

1.  文件节点有 Chunk 列表；
2.  Chunk 元数据包含 `blob_index`；
3.  `blob_index` 是 Blob Table 中的索引；
4.  Blob Table 对应条目能够提供 Blob ID；
5.  Blob ID 用于定位本地 Blob 文件。

这里通过第一个 Chunk 找到 Blob ID，然后打开该 Blob
文件。该实现隐含了文件节点的 Chunk 归属约束；理解和扩展该实现时，应检查
Nydus 对文件 Chunk 与 Blob 归属的具体约束。

### 9.3 打开原始 Blob

``` rust
let mut blob_file =
    Arc::new(File::open(blobs_dir_path.join(blob_id))?);
```

这里打开的是本地 Blob 文件。因此，`--blob-dir`
不只是一个输出目录，它也用于定位待抽取数据的原始 Blob。

### 9.4 读取压缩字节并写入新 Blob

核心逻辑可以简化为：

``` rust
for chunk in chunks {
    let inner = Arc::make_mut(&mut chunk.inner);

    let mut buf =
        vec![0u8; inner.compressed_size() as usize];

    blob_file.seek(
        std::io::SeekFrom::Start(
            inner.compressed_offset()
        )
    )?;

    blob_file.read_exact(&mut buf)?;

    prefetch_state.blob_writer.write_all(&buf)?;

    // 后续更新 Chunk 元数据
}
```

这段代码的意思是：

1.  读取当前 Chunk 的压缩大小；
2.  根据 `compressed_offset` 移动到原 Blob 中对应位置；
3.  精确读取该 Chunk 的压缩字节；
4.  将这些字节追加写入新的 Prefetch Blob。

例如：

``` text
原始 Blob A
+----------+----------+----------+
| Chunk 0  | Chunk 1  | Chunk 2  |
+----------+----------+----------+
              |
              | seek 到 Chunk 1 的 offset
              | read_exact 读取对应长度
              v
       新 Prefetch Blob
       +----------+
       | Chunk 1  |
       +----------+
```

### 9.5 为什么直接复制压缩数据？

原始 Chunk 已经是压缩后的字节。若先解压、再重新压缩，会增加额外 CPU
开销。

该实现直接复制原始压缩字节，避免不必要的解压缩和重新压缩。

但这并不意味着只复制字节就结束了。Chunk
的位置发生变化，元数据也必须同步更新。

## 10. 第六步：重写 Chunk 元数据

这是数据重组能够正确工作的关键。

假设原来：

``` text
文件 /app/main.py
    |
    v
Chunk 1
    |
    +-- blob_index = 0
    +-- compressed_offset = 1MB
```

现在 Chunk 1 被复制到新的 Prefetch Blob 中，新的位置可能是：

``` text
文件 /app/main.py
    |
    v
Chunk 1
    |
    +-- blob_index = 3
    +-- compressed_offset = 0MB
```

如果只复制数据、不更新元数据，文件系统仍然会按照旧的 Blob
索引和偏移去读取，最终读到错误位置。

实现中更新了多个字段。

### 10.1 更新 Blob 索引

``` rust
inner.set_blob_index(blob_info.blob_index());
```

让 Chunk 指向新 Prefetch Blob 的索引。

### 10.2 更新 Chunk 编号

``` rust
inner.set_index(blob_ctx.chunk_count);
blob_ctx.chunk_count += 1;
```

在新 Blob 的 Chunk 序列中重新分配编号。

### 10.3 更新压缩和解压后偏移

``` rust
inner.set_compressed_offset(
    blob_ctx.current_compressed_offset
);

inner.set_uncompressed_offset(
    blob_ctx.current_uncompressed_offset
);
```

因为新 Blob 中的 Chunk 被连续写入，所以它们在新 Blob 中的偏移与原始 Blob
中的偏移不同，需要重新计算。

### 10.4 更新 Blob 构建状态

代码还会累计：

-   `compressed_blob_size`
-   `uncompressed_blob_size`
-   `current_compressed_offset`
-   `current_uncompressed_offset`
-   `chunk_count`

并调用：

``` rust
blob_ctx.add_chunk_meta_info(&inner, Some(info))?;
blob_ctx.blob_hash.update(&buf);
```

分别维护 Chunk 元数据和 Blob Hash。

**核心原则：数据搬迁和元数据重定位必须作为一个整体完成。**

## 11. 第七步：完成新 Blob 并计算最终 Blob ID

处理完所有预取节点后，构建流程会完成新 Blob。

主要工作包括：

1.  将新 Blob 信息加入 Blob Table；
2.  创建并配置 `BlobManager`；
3.  完成 Blob 数据；
4.  写出 Blob 元数据；
5.  完成 Blob；
6.  获取最终计算得到的 Blob ID。

其中临时 ID `prefetch-blob` 只是构建期间使用的标识。最终 Blob ID
会根据实际内容计算。

## 12. 第八步：重新生成 Bootstrap

这是最后一步，也是整个数据布局修改的收尾。

### 12.1 创建新的 Bootstrap 构建对象

``` rust
let mut bootstrap_ctx = bootstrap_mgr.create_ctx()?;
let mut bootstrap = Bootstrap::new(tree.clone())?;

bootstrap.build(ctx, &mut bootstrap_ctx)?;
```

这里使用的是已经修改过 Chunk 元数据的 Tree。

### 12.2 将临时 Blob ID 替换为实际 Blob ID

``` rust
blob_table
    .entries
    .iter_mut()
    .filter(|blob| blob.blob_id() == "prefetch-blob")
    .for_each(|blob| {
        let mut info = (**blob).clone();
        info.set_blob_id(ctx.blob_id.clone());
        *blob = Arc::new(info);
    });
```

新 Blob 在构建时使用临时名称，完成 Hash 计算后，代码将 Blob Table
中对应条目的 ID 替换为实际 Blob ID。

### 12.3 输出新的 Bootstrap

``` rust
let blob_table_withprefetch =
    RafsBlobTable::V6(blob_table.clone());

bootstrap.dump(
    ctx,
    &mut bootstrap_mgr.bootstrap_storage,
    &mut bootstrap_ctx,
    &blob_table_withprefetch,
)?;
```

最终输出的 Bootstrap 会包含新的文件树元数据以及更新后的 Blob Table。

## 13. 原来的 Blob 会不会被丢弃？

不会。优化过程并不是重建一个只含 Prefetch Blob 的精简文件系统。

在命令处理逻辑中，先从原始 Bootstrap 读取所有 Blob 信息：

``` rust
let blobs = sb.superblock.get_blob_infos();

let mut rafsv6table = RafsV6BlobTable::new();

for blob in &blobs {
    rafsv6table.entries.push(blob.clone());
}
```

这意味着新 Blob Table 一开始就包含原来的所有 Blob 条目。

随后创建新 Blob，并将它追加到 Blob Table 中。

因此，概念上的变化是：

``` text
原始 Blob Table
├── index 0 -> Blob A
├── index 1 -> Blob B
└── index 2 -> Blob C

优化后的 Blob Table
├── index 0 -> Blob A
├── index 1 -> Blob B
├── index 2 -> Blob C
└── index 3 -> Prefetch Blob
```

这里的索引仅为示例。

**新 Bootstrap 不只是记录 Prefetch Blob，它保留原有 Blob
条目，并追加新的 Prefetch Blob。**

因此，未被预取的文件仍然可以通过原来的 Blob 访问；被预取文件的 Chunk
则被修改为指向新 Blob。

## 14. 优化后的文件读取流程

假设：

``` text
/app/main.py       -> Prefetch Blob
/models/model.bin  -> 原始 Blob B
```

应用读取 `/app/main.py`：

``` text
应用读取 /app/main.py
          |
          v
通过新 Bootstrap 查找文件元数据
          |
          v
找到对应 Chunk
          |
          v
读取 blob_index
          |
          v
通过 Blob Table 找到 Prefetch Blob
          |
          v
根据 Chunk offset 读取数据
```

应用读取 `/models/model.bin`：

``` text
应用读取 /models/model.bin
          |
          v
通过新 Bootstrap 查找文件元数据
          |
          v
找到对应 Chunk
          |
          v
读取 blob_index
          |
          v
通过 Blob Table 找到原始 Blob B
          |
          v
根据 Chunk offset 读取数据
```

两条路径都使用优化后的新 Bootstrap。

这意味着新 Bootstrap 是优化后文件系统的统一元数据入口。它同时描述原有
Blob 和新 Prefetch Blob 的位置关系。

### 14.1 新 Bootstrap 如何进入运行时？

需要区分离线优化和实际部署：

-   离线优化阶段生成 Prefetch Blob 和优化后的 Bootstrap；
-   镜像发布阶段需要将新 Bootstrap 和新增 Blob
    发布或放置到运行时可访问的位置；
-   镜像元数据和运行时配置需要选择新 Bootstrap；
-   原始 Blob 仍然需要保持可访问，因为未预取文件仍可能引用它们。

在典型的 Nydus + containerd 部署中，Snapshotter 和 Nydusd
会参与镜像元数据准备、文件系统初始化和数据读取。但具体由哪个
Manifest、Snapshotter 配置或部署步骤选择新
Bootstrap，需要结合实际镜像发布链路确认，不能仅凭离线优化逻辑推断它自动完成了这些步骤。

## 15. 实现边界与注意事项

源码分析不应该只总结设计目标，也要区分代码实际保证了什么。

### 15.1 找不到的预取路径会被跳过

在收集预取节点时：

``` rust
if let Some(tree) = tree.get_node(&path) {
    prefetch_nodes.push(tree.node.clone());
}
```

没有 `else` 分支。因此，路径找不到时会跳过。

如果用户误写了路径，不能假设命令一定会因为该路径不存在而失败。

### 15.2 代码从文件第一个 Chunk 推导原 Blob ID

节点处理逻辑通过第一个 Chunk 的 `blob_index` 找 Blob ID，然后打开该 Blob
文件，再遍历该文件节点的 Chunk。

理解这个实现时，需要注意文件节点 Chunk 的 Blob
归属约束。不能不经验证就把它推广到任意跨 Blob 分布的 Chunk 场景。

### 15.3 核心实现使用 RAFS v6 Blob Table

实现中显式使用 `RafsV6BlobTable`。因此，对不同 RAFS
版本的兼容性判断，应结合具体版本代码和测试，不能只根据工具名称或概括性描述推断所有版本都完整支持。

### 15.4 自动化测试覆盖值得关注

代码评审阶段的覆盖率报告显示，新增核心逻辑的自动化测试覆盖较弱。这不等价于没有做过人工或端到端测试，但说明核心新增逻辑的自动化测试保障是评估工程完备性时应关注的一点。

### 15.5 这是离线数据重组，不是运行时预取调度器

该优化过程负责：

-   读取原始 Bootstrap；
-   恢复 Tree；
-   根据路径抽取 Chunk；
-   生成新 Blob；
-   重写元数据；
-   输出新 Bootstrap。

它本身并没有实现完整的运行时预取调度策略，也没有负责整个 Registry
镜像发布链路。

## 16. 总结

整个优化过程可以浓缩为一句话：

**从原始 Bootstrap 恢复文件树，根据文件路径找到目标节点，从原始 Blob
中读取这些文件对应的压缩 Chunk，将其重新组织为独立 Prefetch Blob，再更新
Chunk 元数据和 Blob Table，最后生成新的 Bootstrap。**

需要牢牢记住三个核心概念：

  概念        作用
  ----------- ------------------------------------------------
  Bootstrap   描述文件系统元数据以及 Chunk 到 Blob 的映射
  Blob        存放实际数据字节
  Chunk       文件内容的数据块，元数据记录其所属 Blob 和偏移

最重要的工程原则是：

**数据搬迁必须与元数据更新保持一致。**

只复制 Chunk 字节而不修改 `blob_index`
和偏移，文件系统就会继续访问旧位置；只修改元数据而没有正确写入新
Blob，也会导致数据读取失败。

因此，这类优化不是简单的文件复制，而是一次需要同时维护数据布局、索引关系和元数据一致性的文件系统镜像重组操作。

------------------------------------------------------------------------

## 延伸学习

建议按照下面的顺序继续阅读 Nydus 相关实现：

1.  `builder/src/core/tree.rs`：理解 Tree 如何表示和查找文件节点。
2.  `builder/src/optimize_prefetch.rs`：理解预取 Blob 的生成、Chunk
    搬运和 Bootstrap 重建。
3.  `builder/src/core/blob.rs`：理解 Blob 数据、元数据和最终化过程。
4.  `storage/src/device.rs`：理解 BlobInfo 记录哪些信息。
5.  `rafs/src/metadata/layout/v6.rs`：理解 RAFS v6 的 Blob Table。
6.  Nydus Runtime 的 Bootstrap 加载和 Blob
    读取路径：理解离线生成的数据布局如何在运行时被使用。

学习时始终沿着这条链路追踪：

``` text
文件路径
   |
   v
Tree / Inode
   |
   v
Chunk 元数据
   |
   v
blob_index
   |
   v
Bootstrap 中的 Blob Table
   |
   v
Blob
   |
   v
compressed_offset / compressed_size
   |
   v
实际数据字节
```

## 附录：两个启动文件能否从同一个 Blob 读回来？

假设镜像由两层构成。基础层里有启动文件 `hot-base`，上层里有 `hot-extra`，两层还各有一个不参与启动的文件。我们只把两个启动文件交给优化器，再问两个问题：读取它们还要找几个数据对象？四个文件解包后，能否和输入逐字节对上？

### 先看数据搬到了哪里

实验在本地 ARM64 Linux 虚拟机上运行官方 `nydus-image v2.4.6`，使用 RAFS v6、LZ4 block 压缩和本地 Blob 目录。四个文件各有 8 KiB，分别填充不同的重复字符，方便追踪。构建时 Chunk 大小为 1 MiB，第一组使用 `--batch-size 4096`。在这组输入下，每个文件对应一个压缩后长 43 字节的 Chunk。[实验使用的 Nydus 发行版](https://github.com/dragonflyoss/nydus/releases/tag/v2.4.6)

先在优化前后分别执行 `nydus-image inspect`，读取每个文件的 Blob ID、压缩偏移和长度。表中用 A、B 表示两个原 Blob，用 P 表示新增的 Prefetch Blob。偏移从 0 算起，单位是字节。

| 文件 | 优化前的 Blob 和偏移 | 优化后的 Blob 和偏移 | 压缩长度 |
| --- | --- | --- | ---: |
| `hot-base` | A，43 | P，0 | 43 B |
| `hot-extra` | B，43 | P，43 | 43 B |
| `cold-base` | A，0 | A，0 | 43 B |
| `cold-extra` | B，0 | B，0 | 43 B |

**启动文件引用的 Blob 从两个变成一个，整张 Blob Table 却从两项增至三项。** P 的前 43 个字节来自 A，接下来的 43 个字节来自 B。脚本按偏移从真实 Blob 截取这两段压缩数据，分别与原位置逐字节比较，两次都相同。两个冷文件仍要用到 A 和 B，这也解释了为什么旧 Blob 需要保留。最后，分别用新旧 Bootstrap 解包，四个文件都与输入一致。

### 再换一个构建参数

保留相同文件、预取列表、压缩方式和工具版本，只把构建参数改为默认的 `--batch-size 0`。这次原镜像仍能解包，四个文件也都正确。优化命令成功退出，但用同版本的 `inspect` 重新打开生成的 Bootstrap 时，第 3 个 Blob 表项未通过校验，日志为 `idx 2 invalid fields, ci_d_size 30, chunk_count 2`。两组对照在三个全新工作目录中各跑了一遍，结果一致。[该版本的 RAFS v6 Blob 表项校验](https://github.com/dragonflyoss/nydus/blob/v2.4.6/rafs/src/metadata/layout/v6.rs)

这个结果给镜像构建流水线提供了一个具体验收方法：优化完成后，用实际部署的工具版本重新打开 Bootstrap，并把预取文件和一个未预取文件解包比对。本实验测量了离线布局和文件内容。要回答“容器启动快了多少”，还需要在运行时冷缓存、真实镜像仓库和相同启动负载下单独计时。

### 按版本复现

正文里的逐行路径清单可以对照 v2.3.5 的命令实现阅读。v2.4.6 的优化器解析 v1 JSON 清单，并可按每个 Chunk 自己的 Blob 索引选取源对象。本实验的清单和命令如下，其中 `-D` 指向原 Blob 所在目录，`--output-blob-dir` 指定新 Blob 的写入位置。[v2.3.5 命令实现](https://github.com/dragonflyoss/nydus/blob/v2.3.5/src/bin/nydus-image/main.rs) · [v2.4.6 预取实现](https://github.com/dragonflyoss/nydus/blob/v2.4.6/builder/src/optimize_prefetch.rs)

```json
{"version":"v1","files":[{"path":"/hot-base"},{"path":"/hot-extra"}]}
```

```bash
nydus-image optimize -B before.boot -p hints.json -D blobs \
  --output-blob-dir blobs -O after.boot
```

在已安装 `nydus-image v2.4.6` 和 `jq` 的 Linux 环境，下载脚本后执行 `sh nydus-prefetch-layout.sh`。脚本会建两层镜像、运行两组对照、校验压缩数据与解包内容，并在退出时清理临时文件。[下载完整实验脚本](/examples/nydus-prefetch-layout.sh)
