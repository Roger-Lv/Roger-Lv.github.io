---
title: "DSH 恢复会话时，谁来解析指向虚拟机内存的软链接？"
date: 2026-12-22 17:08:00
categories: Agent
tags: [Agent沙盒, Kata, JuiceFS, Linux]
description: "沙箱重建后，为什么看得见 profiles 软链接，新进程却找不到插件？沿两层链接和两段 FUSE 追踪 DSH 如何从 JuiceFS 恢复归档、在 Guest 的 tmpfs 加载代码。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# DSH 恢复会话时，谁来解析指向虚拟机内存的软链接？

设想一次常驻沙箱重建。原来的 Session 还在，配置版本没变，持久卷里也有 ModSearch 的压缩包。进入容器执行 `ls -l`，甚至能看见 `profiles` 链接。此时启动一个新的 DSH 进程，它一定能找到插件吗？

还缺两个条件。Session 必须能找到自己的 Profile，Profile 也必须能找到这一版插件的运行目录。前一条链接存放在 PVC 上，后一条链接存放在 `/tmp` 下，最终的 JavaScript 文件却在虚拟机里的 tmpfs 上。任意一段失效，最后的包名解析都可能失败。

[前篇《一个 621 KiB 的插件，为什么让 Agent 多等了 25 秒？》](https://roger-lv.github.io/2026/12/21/2026-12-21-dsh-plugin-cache-performance/)解释了为何要把文件树移出持久卷。这篇从恢复后的第一次访问讲起，追踪两个动作。Harness 如何打开持久卷里的归档？Node.js 又如何沿着两层软链接找到虚拟机里的代码？

> **阅读范围**　AICP 部分依据 `aicp-agent-platform` 的 `feature/dsh-harness-plugins` 分支摘录和默认路径。底层以 Linux 6.6、QEMU 7.2.0 的 C 版 virtiofsd 和 JuiceFS 1.3.0 为例，假定宿主机以 FUSE 方式挂载 JuiceFS。下文是对照公开源码推演的路径，现场版本、缓存选项和逐请求跟踪数据尚未确认。开头的故障是用于分析的假设场景。

## 1. 先把四个标识分开

排查时最容易犯的错，是拿一次配置的版本号去找一份插件，或者拿插件摘要去找一个 Session。它们各有用途。

| 标识 | 如何产生 | 能从它找到什么 |
|---|---|---|
| `revision` | 控制面生成的配置版本 | 本次交付的配置、清单和可能存在的包文件 |
| `agent_id / session_id` | 业务会话身份 | 保存在持久卷上的会话入口 |
| `identity` | 对该 Session 的 DSH Home 路径计算 SHA-256 | `/tmp` 中对应的 Profile 缓存 |
| `sha256` | 对插件归档的字节计算 SHA-256 | PVC 中的原包与 tmpfs 中的展开目录 |

两个 Session 可以有不同的 `identity`，同时指向相同的 `sha256`。反过来，Session 升级插件时，Home 路径可以保持不变，插件链接的目标却必须切换。**仅凭 Session 目录存在，无法判断它加载了哪一版插件。**

以下用 `R` 表示 revision，`I` 表示 identity，`H` 表示完整的插件归档摘要。三个字母都是占位符。

| 位置 | 默认路径 | 恢复时的作用 |
|---|---|---|
| 临时交付区 | `/aicp/inbox/R/extensions/dsh-plugins/H.tgz` | 本次交付的输入，位于普通 emptyDir |
| 归档缓存 | `/var/lib/aicp/dsh-plugins/H.tgz` | 复用原 PVC 时，可从这里重新读取已保存的原包 |
| 运行目录 | `/run/aicp/runtime/dsh-plugins/H/node_modules/` | 内存型 emptyDir，存放插件和依赖 |
| Profile 缓存 | `/tmp/aicp-dsh-cache/I/profiles/headless/` | 保存某个会话的包声明及插件链接 |

前三行描述插件如何交付和保存，最后一行决定会话从哪里找它。前篇现场的 `/tmp` 显示为 `virtiofs`。这个结果只能说明 Guest 通过共享文件系统访问它，推不出它与 PVC 在宿主机上共用 JuiceFS。

### 为什么归档有时会出现两份？

以控制面直接交付为例，`package_parts()` 生成相对路径。包不超过 8 MiB 时直接交付，超过时按 4 MiB 拆为 `.tgz.part0`、`.tgz.part1` 等。控制面的 `_inbox_file()` 把文件编码进 `stage` 请求。Sandbox Agent 根据 `area=inbox` 选择根目录，落盘后得到本次配置的输入文件。

**首次交付时**，Harness 可以直接用 Inbox 读出的字节在 tmpfs 展开。验签、包摘要及文件树等检查通过后，才把原始归档写入 PVC，再发布运行目录。无需把刚写入 PVC 的归档再读一遍。

**恢复时**，如果运行目录缺失且 PVC 上的归档有效，Harness 才从 PVC 读取原包，重建 tmpfs。只命中已有归档时，无须再写一份相同归档。若运行目录仍然可用，复核后可以跳过解压。

这里也解释了一个看起来矛盾的现场现象。Inbox 和 PVC 中出现同名的 `.tgz`，可能只是交付文件尚未清理。判断有没有重复传输要看 `stage` 请求记录。判断能否离线恢复则要检查可信版本记录、PVC 归档及运行环境。两件事要分开取证。

## 2. 一个包名如何沿两层链接找到代码

假设会话的 `package.json` 在 `dsh.profile.bundles` 中声明了 `@liustack/modsearch`。这份声明告诉 DSH 要加载哪个包。文件系统还需要提供一条从 Profile 到代码的可解析路径。

为便于读图，将 `/var/lib/aicp/dsh/<agent_id>/platform-sessions/<session_id>` 记为 `S`。图中实线表示在目录内继续查找，虚线箭头表示跟随软链接。

```mermaid
flowchart TD
    A["Session A 的 S/profiles"] -.->|"第一层"| B["/tmp 下的 Profile A"]
    C["Session B 的 S/profiles"] -.->|"第一层"| D["/tmp 下的 Profile B"]
    B --> E["A 的 node_modules 中的 modsearch"]
    D --> F["B 的 node_modules 中的 modsearch"]
    E -.->|"第二层"| G["tmpfs 中摘要 H 对应的插件目录"]
    F -.->|"第二层"| G
    G --> J["包入口及其依赖"]
```

`dsh_runner.py` 的 `prepare_cache_links()` 建立第一层。装配器 `plugins.py` 的 `install()` 根据包名和摘要建立第二层。将两次替换写成路径，能看出每次究竟保留了哪一段。

| 路径解析到了哪里 | 该链接保存的目标字符串 | 还要继续查找的部分 |
|---|---|---|
| `S/profiles` | `/tmp/aicp-dsh-cache/I/profiles` | `headless/node_modules/@liustack/modsearch` 及包内路径 |
| Profile 中的 `node_modules/@liustack/modsearch` | `/run/aicp/runtime/dsh-plugins/H/node_modules/@liustack/modsearch` | 包内入口文件或资源路径 |

这是一条从 Session 入口出发的**逻辑路径**。Node.js 也可能先解析目录的真实路径，再根据 `package.json` 的入口规则发起多次文件访问。不能据此假定每次加载都只有一次 `open()`，或者真实入口一定叫 `index.js`。

### 为什么宿主机不需要挂载 Guest 的 tmpfs？

答案藏在 Linux [`pick_link()`](https://github.com/torvalds/linux/blob/v6.6/fs/namei.c#L1795-L1820) 的两个动作里。下面是对应控制流的简写。

```c
// 省略缓存、权限、RCU 重试和错误处理
target = inode->i_op->get_link(dentry, inode, done);
if (target[0] == '/')
    nd_jump_root(nd);
```

先取得链接中保存的文字，再由正在解析这条路径的内核决定从哪里继续。对这里的普通绝对软链接，Guest 从调用进程可见的根目录重新查找目标，然后接着处理剩余路径。相对软链接则从链接所在目录继续。详见 [Linux 路径解析规则](https://man7.org/linux/man-pages/man7/path_resolution.7.html)。

以 PVC 上的第一层链接为例，如果链接内容没有被缓存，各层可能执行以下操作。

| 层级 | 对照源码 | 这一步返回什么 |
|---|---|---|
| Guest Linux | [`fuse_get_link()` 与 `fuse_readlink_page()`](https://github.com/torvalds/linux/blob/v6.6/fs/fuse/dir.c#L1559-L1620) | 通过 `FUSE_READLINK` 获取链接内容 |
| Host 的 virtiofsd | [`lo_readlink()`](https://github.com/qemu/qemu/blob/v7.2.0/tools/virtiofsd/passthrough_ll.c#L1798-L1814) | 用 `readlinkat` 读取宿主机文件对象中的路径文本 |
| Host 上的 JuiceFS Client | [`fileSystem.Readlink()`](https://github.com/juicedata/juicefs/blob/v1.3.0/pkg/fuse/fuse.go#L187-L195) | 根据该链接的节点标识取得目标路径并返回 |

例如，服务端返回 `/tmp/aicp-dsh-cache/I/profiles`，工作就完成了。接下来由 Guest 解析这里的 `/tmp`。同理，第二层链接中出现的 `/run/aicp/runtime` 也可以落到 Guest 自己的 tmpfs。

这带来一个直接的排障结论。**站在节点上沿 PVC 里的绝对软链接执行 `realpath`，可能得到与容器内完全不同的结果。** 要验证 DSH 能否加载插件，应在同一容器、相同挂载视图和相同运行用户下检查。

## 3. 看得见链接，为什么打不开文件？

沿着 `profiles` 做三个观察，分别对应三个不同的问题。

| 观察方式 | Linux 要找的对象 | 能证明什么 |
|---|---|---|
| `lstat("profiles")` | 链接自己的 inode | 最后一个名字确实对应一个软链接 |
| `readlink("profiles")` | 该软链接保存的文本 | 安装时写入了哪个目标路径 |
| `stat("profiles")` | 跟随链接后的目标 inode | 当前调用者能解析到目标并读取属性 |

理解其中的区别，只需跟着内核维护的几条引用走一遍。

- **目录项 dentry** 记录当前名字、父目录项以及关联的 inode。Linux 可以缓存“这个名字不存在”的结果，此时负目录项没有关联 inode。悬空软链接的情况不同，链接本身仍有 inode，查找失败发生在目标路径上。
- **inode** 表示文件、目录或软链接对象。两个硬链接可以通过不同的 dentry 引用同一个 inode。两条指向同一目录的软链接则各自有自己的 inode。持久层的目录记录和 Guest 内核中的 dentry 是不同层的数据。
- **挂载对象和 superblock** 让内核知道当前经过哪个挂载、由哪个文件系统实例提供操作。[指出一个路径位置的 `struct path`](https://github.com/torvalds/linux/blob/v6.6/include/linux/path.h#L8-L11) 同时持有挂载对象和 dentry。因此跟随第二层绝对链接时，可以从共享文件系统切换到 tmpfs。
- **打开文件对象 `struct file`** 保存本次打开的偏移、标志、操作方法和文件系统私有状态。进程的 **fd** 是描述符表中的索引。独立两次打开同一个文件通常有各自的偏移，`dup()` 得到的两个 fd 则共享一次打开状态。

[内核 VFS 对象说明](https://docs.kernel.org/filesystems/vfs.html)与 [open(2)](https://man7.org/linux/man-pages/man2/open.2.html) 给出了这些对象的完整语义。由此还能推导出一个容易漏掉的情况。即使路径已经被替换，原先打开的 fd 仍可能指向旧对象。后面会用一个独立实验展示 Node.js 进程里相似的现象。

## 4. 恢复归档时，一次 open 如何经过两段 FUSE

现在让运行目录暂时缺失。Harness 需要读取 `/var/lib/aicp/dsh-plugins/H.tgz`。这条路径直接访问归档，**不经过上一节的两层 Profile 链接**。前面的路径负责选择并加载插件，这条路径负责重建可供加载的文件树。

先假定父目录已经找到，最后一级归档名在 Guest 和 Host 上都需要查找，文件已存在，两个连接都使用正常的 `OPEN` 请求。为突出调用关系，下图省略属性复核和错误分支。

```mermaid
sequenceDiagram
    participant P as Harness
    participant G as Guest 内核
    participant V as virtiofsd
    participant K as Host 内核
    participant J as JuiceFS Client
    P->>G: openat 只读打开归档
    G->>V: LOOKUP 父目录和文件名
    V->>K: openat 使用 O_PATH
    K->>J: LOOKUP 宿主机侧父目录和文件名
    J-->>K: 节点标识与属性
    K-->>V: 路径 fd
    V-->>G: Guest 侧节点标识与属性
    G->>V: OPEN 节点标识与标志
    V->>K: 重新以只读方式打开
    K->>J: OPEN 宿主机侧节点标识
    J-->>K: JuiceFS 文件句柄
    K-->>V: 可读的 Host fd
    V-->>G: virtiofs 文件句柄
    G-->>P: 可读的 Guest fd
```

### 4.1 第一次过边界，谁决定把请求交给 virtiofsd？

Guest 内核在 [`do_sys_openat2()`](https://github.com/torvalds/linux/blob/v6.6/fs/open.c#L1406-L1432) 中先预留一个 fd，再执行 `do_filp_open()`。只有打开成功，才通过 `fd_install()` 把这个 fd 和打开文件对象关联起来。

[`path_openat()`](https://github.com/torvalds/linux/blob/v6.6/fs/namei.c#L3777-L3802) 将父路径和最后一个名字分开处理。若需要查询归档名，[`fuse_lookup_init()`](https://github.com/torvalds/linux/blob/v6.6/fs/fuse/dir.c#L171-L184) 把父目录的节点标识写入 `nodeid`，把 `H.tgz` 单独作为参数。此时服务端只需回答“这个目录中的这个名字对应谁”。

FUSE 公共代码把请求放进等待队列后，执行一行间接调用。

```c
fiq->ops->wake_pending_and_unlock(fiq);
```

看 [`queue_request_and_unlock()`](https://github.com/torvalds/linux/blob/v6.6/fs/fuse/dev.c#L210-L234) 的调用现场还不知道请求会去哪里。继续查看连接初始化时装进去的函数表，可以看到两种实现。

| 哪一段 | 绑定的队列实现 | 请求交给谁 |
|---|---|---|
| Guest 访问宿主机导出的目录 | [`virtio_fs_fiq_ops`](https://github.com/torvalds/linux/blob/v6.6/fs/fuse/virtio_fs.c#L1224-L1280) | 把 FUSE 请求放入 virtqueue，由 Host 的 virtiofsd 处理 |
| Host 访问 JuiceFS 挂载点 | [`fuse_dev_fiq_ops`](https://github.com/torvalds/linux/blob/v6.6/fs/fuse/dev.c#L210-L223) | 唤醒等待设备请求的线程，由 JuiceFS Client 通过 `/dev/fuse` 取走 |

**FUSE 规定请求表达什么，virtiofs 在第一段用 VirtIO 传递它。** 第二段的出现取决于宿主机导出目录的后端。如果导出的是 ext4 目录，第一段照常存在，Host VFS 会进入 ext4，第二段 FUSE 就消失了。这个对照也解释了为何只看 Guest 里的 `df -T` 无法断定后端是 JuiceFS。参见 [Linux virtiofs 内部机制](https://docs.kernel.org/filesystems/virtiofs.html#internals)。

### 4.2 为什么只打开一次，宿主机却可能调用两次 openat？

QEMU 这个版本在 [`lo_do_lookup()`](https://github.com/qemu/qemu/blob/v7.2.0/tools/virtiofsd/passthrough_ll.c#L1116-L1170) 里先执行下面的调用。

```c
newfd = openat(dir->fd, name, O_PATH | O_NOFOLLOW);
```

`dir->fd` 已经指向宿主机上的父目录。`O_PATH` 让 virtiofsd 持有目标对象的引用，`O_NOFOLLOW` 让它可以保留最后一级软链接本身。此时不能直接用这个 fd 读取压缩包。Linux [`do_dentry_open()` 的 O_PATH 分支](https://github.com/torvalds/linux/blob/v6.6/fs/open.c#L886-L890) 设好路径状态就提前返回，不执行普通文件打开回调。

之后，Guest 按返回的节点标识发起 [`FUSE_OPEN`](https://github.com/torvalds/linux/blob/v6.6/fs/fuse/file.c#L128-L166)。对于这里的普通归档文件，virtiofsd 的 [`lo_inode_open()`](https://github.com/qemu/qemu/blob/v7.2.0/tools/virtiofsd/passthrough_ll.c#L694-L715) 通过已有的路径 fd 重新打开目标，逻辑上相当于只读打开 `/proc/self/fd/43`。这次得到能够读取内容的 Host fd，随后 [`lo_add_fd_mapping()`](https://github.com/qemu/qemu/blob/v7.2.0/tools/virtiofsd/passthrough_ll.c#L2142-L2150) 为它分配返回给 Guest 的句柄。

这两次调用解决不同问题。第一次固定“刚刚查到的那个文件”，第二次为“这次读取”建立状态。假如两步之间同名路径被替换，重新按文件名查找就可能拿到不同对象。

### 4.3 第二次过边界，JuiceFS 收到的是哪个编号？

Host 上的 `openat()` 进入另一套 Linux VFS。挂载点由 JuiceFS 提供时，go-fuse 在 [`readRequest()`](https://github.com/juicedata/go-fuse/blob/58f40c5d2ed9/fuse/server.go#L391-L420) 中读取连接 fd，再按 [opcode](https://github.com/juicedata/go-fuse/blob/58f40c5d2ed9/fuse/opcode.go#L750-L775) 分发。跟踪以下三个入口，比背整条调用栈更有用。

| 阶段 | JuiceFS 源码入口 | 输入与结果 |
|---|---|---|
| 查名字 | [`fileSystem.Lookup`](https://github.com/juicedata/juicefs/blob/v1.3.0/pkg/fuse/fuse.go#L73-L98) | 父目录节点标识和名字，返回文件 inode 标识及属性 |
| 打开对象 | [`VFS.Open`](https://github.com/juicedata/juicefs/blob/v1.3.0/pkg/vfs/vfs.go#L541-L586) | 根据 inode 和 flags 调用 `Meta.Open`，成功后分配文件句柄 `fh` |
| 读取数据 | [`fileSystem.Read`](https://github.com/juicedata/juicefs/blob/v1.3.0/pkg/fuse/fuse.go#L257-L265) | 使用节点标识、`fh`、偏移及缓冲区取得内容 |

JuiceFS 在 `replyEntry` 里用自己的 inode 编号填充 Host 这一段的 `NodeId`。virtiofsd 另有一张节点映射表。**Guest 的 nodeid、Host 的 fd、JuiceFS 的 fh 各有作用域。** 即使日志里碰巧出现同一个数字，也不能拿它直接关联两个连接上的请求。

若元数据后端是 Redis，[JuiceFS 的 `doLookup()`](https://github.com/juicedata/juicefs/blob/v1.3.0/pkg/meta/redis.go#L874-L906) 有一条回退路径，先按父目录和文件名从哈希表取出目录记录，再按解析出的 inode 号获取属性。它恰好展示了“名字”和“文件对象”为什么分开存储。具体环境可能走 Lua、缓存或其他引擎，无法由此推算每次打开必然产生多少次 RPC。

至此，Harness 拿到的仍然只是 Guest fd。等到读取内容时，若需要发出 [`FUSE_READ`](https://github.com/torvalds/linux/blob/v6.6/fs/fuse/file.c#L608-L627)，内核会从 `file->private_data` 取回先前保存的句柄，再附加偏移和长度。命中数据缓存时，这条路径可以缩短。一次成功的 `open` 不能证明对象存储已经返回了归档字节。

### 4.4 解压时为什么走另一条路？

归档的输入 fd 和解压目标的输出 fd 分属两个独立的打开操作。输入从 PVC 打开，不会让输出继承 PVC 的文件系统。创建输出文件时，VFS 再次从目标路径决定调用哪个实现。

如果在 FUSE 挂载上以 `xb` 创建新文件，支持相应操作时，[`fuse_atomic_open()`](https://github.com/torvalds/linux/blob/v6.6/fs/fuse/dir.c#L719-L754) 可发出 `FUSE_CREATE`，创建成功后通过 [`d_instantiate(entry, inode)`](https://github.com/torvalds/linux/blob/v6.6/fs/fuse/dir.c#L679-L701) 把名字与新对象关联。实际恢复方案把普通解压文件写到 Guest 的 tmpfs，创建这些文件时由 Guest 本地文件系统完成相应工作。读取归档、解析指向外部的链接和访问其他挂载点，仍可能需要宿主机参与。

## 5. 做个实验，为什么老进程看起来还正常？

考虑一种容易误判的验收方式。A 会话里的工具还在响应，于是认定 B 会话重启也能使用同一插件。这个推论漏掉了进程已经持有的状态。

下面构造两个独立 Profile，指向同一个临时 CommonJS 包。先让一个 Node.js 进程从两个入口加载它，再将共享目录暂时改名，分别检查链接本身、旧对象和新进程。最后把目录移回原处，保留原来两层链接不动。

实验需要 Linux、Python 3 和 Node.js。所有操作都在自动清理的临时目录中进行，无须安装 npm 包。用目录改名模拟原路径消失，只验证路径和模块加载语义，未模拟真实挂载、插件签名或 DSH 生命周期。

```bash
python3 - <<'PY'
import os, subprocess, tempfile
from pathlib import Path

with tempfile.TemporaryDirectory() as work:
    root = Path(work)
    tree = root / "runtime" / "digest-A"
    pkg = tree / "node_modules" / "@lab" / "restore-demo"
    pkg.mkdir(parents=True)
    (pkg / "index.js").write_text("module.exports = { value: 42 }")
    for sid in ("A", "B"):
        session = root / "state" / sid
        cache = root / "cache" / sid / "profiles"
        scope = cache / "headless" / "node_modules" / "@lab"
        session.mkdir(parents=True)
        scope.mkdir(parents=True)
        (session / "profiles").symlink_to(cache)
        (scope / "restore-demo").symlink_to(pkg)

    # 子进程只操作这个实验的临时目录。
    env = dict(os.environ)
    env.pop("NODE_OPTIONS", None)
    env.pop("NODE_PATH", None)
    subprocess.run(["node", "-"], cwd=root, env=env, check=True, text=True, input=r"""
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const name = '@lab/restore-demo'
const anchor = id => path.resolve('state', id, 'profiles/headless/check.cjs')
const a = createRequire(anchor('A')), b = createRequire(anchor('B'))
const link = path.join(path.dirname(anchor('A')), 'node_modules', name)
const fresh = () => execFileSync(process.execPath, ['-e', `
  const req = require('node:module').createRequire(process.argv[1])
  try { console.log(req(process.argv[2]).value) }
  catch (e) { console.log(e.code) }
`, anchor('A'), name], { encoding: 'utf8' }).trim()

const old = a(name)
console.log('same export', old === b(name))
fs.renameSync('runtime/digest-A', 'runtime/away')
console.log('link exists', fs.lstatSync(link).isSymbolicLink())
console.log('target exists', fs.existsSync(link))
console.log('old reference', old.value)
console.log('fresh process', fresh())
fs.renameSync('runtime/away', 'runtime/digest-A')
console.log('after restore', fresh())
""")
PY
```

在 Linux 和 Node.js v24.24.0 上运行，得到以下结果。

```text
same export true
link exists true
target exists false
old reference 42
fresh process MODULE_NOT_FOUND
after restore 42
```

第一行说明，在这个采用默认解析行为的 CommonJS 进程中，A、B 最后解析到了相同的文件名，并拿到了同一份导出对象。第三行和第四行放在一起看更有意思。此时文件系统已经无法沿链接抵达包目录，旧变量仍能访问先前加载的值。恢复目标路径以后，新进程也能重新加载，无需改写原有链接。

这个结果有两个边界。不同 Node.js 进程各自维护模块状态。即便在同一进程中，ESM、加载器、软链接相关启动参数和延迟加载的其他资源也会影响结果。旧引用还能返回一个数字，不代表原插件还能完成一次需要重新打开文件的调用。详见 [Node.js CommonJS 模块缓存](https://nodejs.org/api/modules.html#caching) 和 [`createRequire()`](https://nodejs.org/api/module.html#modulecreaterequirefilename)。

**验收恢复时应让新进程重新定位插件，并实际调用一个依赖当前输入的工具。** 例如准备本轮唯一标记，检查工具输出中是否出现该标记，同时确认模型请求中的工具清单与 Session 的启用配置一致。仅观察旧进程、目录大小或配置版本都不能替代这一步。

## 6. 在常驻沙箱里定位第一处失败

下面的命令只读取挂载和路径信息。请在常驻沙箱的 DSH 容器里使用 Bash，将实际 Agent ID、Session ID 和来自可信版本记录的完整归档摘要分别设为 `AGENT_ID`、`SESSION_ID`、`PLUGIN_SHA256`。使用默认目录时可以直接运行。如果部署覆盖了根目录，命令会优先采用进程环境中的设置。

```bash
state="${AICP_STATE_DIR:-/var/lib/aicp}"
runtime="${AICP_RUNTIME_DIR:-/run/aicp/runtime}"
inbox="${AICP_INBOX_DIR:-/aicp/inbox}"
home="$state/dsh/${AGENT_ID:?}/platform-sessions/${SESSION_ID:?}"
profiles="$home/profiles"
profile="$profiles/headless"
plugin="$profile/node_modules/@liustack/modsearch"
expected="$runtime/dsh-plugins/${PLUGIN_SHA256:?}/node_modules/@liustack/modsearch"
archive="$state/dsh-plugins/$PLUGIN_SHA256.tgz"

for dir in "$inbox" "$state" /tmp "$runtime"; do
    findmnt -T "$dir" -n -o TARGET,FSTYPE,SOURCE
done

# 按路径顺序分别观察链接和它的目标。需要 GNU stat 与 readlink。
for link in "$profiles" "$plugin"; do
    printf '\n%s\n' "$link"
    stat -c 'self   dev=%d ino=%i type=%F' -- "$link"
    readlink -- "$link"
    stat -Lc 'target dev=%d ino=%i type=%F' -- "$link"
done

namei -l "$plugin"
if [[ -d "$plugin" && -d "$expected" && "$plugin" -ef "$expected" ]]; then
    printf 'Plugin directory matches the selected digest\n'
else
    printf 'Check the first missing, inaccessible or unexpected path\n'
fi
stat -c 'archive type=%F bytes=%s' -- "$archive"
```

这里的 `stat` 对应 GNU 命令行工具，默认查看末级链接本身，`-L` 才跟随末级链接。前面路径分量里的链接仍会被解析。如果第一层已经断开，第二次 `stat` 失败并不能说明第二层链接本身被删了。此时先检查 `readlink "$profiles"` 打印的目标。

`-ef` 比较当前两条路径是否指向相同的设备和 inode。它能发现“目录可访问，却链接到另一版插件”的情况。它不能验证目录内容、签名或依赖完整性。如果需要确认每个路径分量都存在，可以使用 GNU [`readlink -e`](https://man7.org/linux/man-pages/man1/readlink.1.html)，不要单凭能打印出规范化路径就判断成功。

### 6.1 每个结果能缩小到哪一层？

| 首个异常 | 优先检查 | 先别做什么 |
|---|---|---|
| `profiles` 是链接，但 `stat -L` 报 `ENOENT` | 第一层的目标目录、Home 对应的 identity、Profile 是否重建 | 不必立即重传插件 |
| 第一层正常，Profile 缺少插件链接 | 对照 `package.json` 中的 bundles、当前勾选及 `install()` 结果 | 不凭归档存在就认定已启用 |
| 第二层链接存在，目标消失 | 比较链接目标与期望摘要，检查 tmpfs 的运行目录 | 不先删除仍在使用的旧版本 |
| 两条链接有效，但 `-ef` 不匹配 | 核对会话实际选择的摘要、配置提交结果和链接指向 | 不仅比较包名和版本号 |
| 路径均正常，新进程报模块找不到 | 看错误中缺失的是插件本体还是其依赖，检查入口、依赖布局与加载参数 | 不假定所有模块解析错误都来自 PVC |
| 任一层返回 `EACCES` | 用 DSH 实际运行身份检查逐级目录搜索权限与挂载策略 | 不把权限拒绝归类为缓存未命中 |

### 6.2 恢复顺序怎样安排？

先从已确认配置取得本次会话的启用集合和可信摘要，再分别检查共享插件和会话目录。两者必须都满足要求，才能复用旧 Profile。以下是根据依赖关系整理的排查流程，具体实现可在一次加锁或一次配置操作里合并多个步骤。

```mermaid
flowchart TD
    A["读取已确认的启用集合"] --> B{"运行目录检查结果"}
    B -->|"有效"| F{"Profile 和两层链接正确吗"}
    B -->|"缺失"| C["取得恢复锁后重新检查"]
    C -->|"其他会话已恢复"| F
    C -->|"仍缺失"| D{"原包检查结果"}
    D -->|"有效"| E["在 tmpfs 重建并校验后发布"]
    E --> F
    D -->|"缺失"| M["报告缺包并请求重新交付"]
    D -->|"校验失败"| X["拒绝候选配置并保留已确认版本"]
    B -->|"校验失败"| X
    F -->|"否"| G["修复 Profile 与链接注册"]
    F -->|"是"| H["新进程验证工具调用"]
    G --> H
```

如果运行目录和原包均不存在，恢复会话需要重新交付。若处于配置阶段，临时交付区里已经存在本轮原包，可以按正常交付流程继续。只读探测与实际使用之间可能发生变化，不能根据先前一次命中跳过配置阶段的校验。

在标准 Kubernetes 语义下，同一 Pod 的容器崩溃不会移除其 emptyDir，Pod 被移除后则会丢失该卷。普通 emptyDir 与内存型 emptyDir 都遵循这个生命周期。至于 `/tmp`，需要单独确认挂载和清理策略。[Kubernetes emptyDir 文档](https://kubernetes.io/docs/reference/storage/volume-types/#emptydir)

## 7. 如何证明 Inbox 可以安全回收？

从提供的实现摘录看，首次安装成功后，交付区原包可能与 PVC 归档同时存在。清理可以作为后续改进。先验证一个条件。**即使本次交付文件不再可用，系统也能通过已确认状态独立恢复。**

建议在隔离测试环境做以下四组试验。每次只改变表中的条件，保存配置回执、是否重新传包、新进程工具列表和实际调用结果。

| 试验 | 改变的条件 | 通过标准 |
|---|---|---|
| 切断交付区依赖 | 复用 PVC，使用空 Inbox、空运行卷和新进程 | 原会话从可信记录与归档恢复，未重新交付插件 |
| 仅丢失 Profile | 保留共享运行目录，移走测试会话的 Profile 缓存 | 修复该会话的入口与注册，不重复展开插件 |
| 两个会话同时恢复 | A、B 共用同一摘要，运行目录初始缺失 | 锁内复查避免重复重建，两个新进程都能调用工具 |
| 单会话取消启用 | A 取消，B 继续启用同一摘要 | A 的新请求不再携带该工具，B 仍能正常调用 |

建议让交付侧在归档发布、配置提交和重试状态均确认后，仅回收相应 revision 中已消费的包或分片，保留仍需使用的配置与签名清单。失败中的交付、其他并发 revision 和未确认的归档需要单独处理。这个建议不代表当前分支已经实现自动回收。

最终，判断一次恢复是否完成，可以把结果写成一句可验证的话。**一个新进程从指定 Session 的入口出发，沿正确的两层链接找到了选定摘要的插件，并成功处理了这一次的新输入。** 有了这条验收标准，就能区分哪些故障需要重建共享文件，哪些只需修复会话入口。

---

### AICP 源码定位

以下路径均相对 `aicp-agent-platform` 仓库根目录。分支行号随提交变化，优先按函数名搜索。

| 要确认的行为 | 文件与入口 |
|---|---|
| 归档命名、分片 | `services/agent-control-plane/src/aicp_dsh_plugins/__init__.py` 中的 `package_parts` |
| 交付请求编码 | `services/agent-control-plane/src/agent_platform/resident_transport.py` 中的 `_inbox_file` |
| 请求区域与落盘路径 | `backend/internal/sandboxagent/resident_runtime.go` 中的 `inbox` 映射 |
| PVC、Inbox 和运行卷的创建 | `backend/internal/sandboxagent/residents.go` 中的 `agent-inbox`、`agent-runtime` 与 `persistentVolumeName` |
| 根目录默认值 | `services/agent-control-plane/deploy/dsh-runtime/aicp_runtime/store.py` 中的 `state_root`、`runtime_root`、`inbox_root` |
| Session 到 Profile 的链接 | `services/agent-control-plane/deploy/dsh-runtime/aicp_runtime/dsh_runner.py` 中的 `prepare_cache_links` |
| 归档与运行目录、插件链接和包声明 | `services/agent-control-plane/deploy/dsh-runtime/aicp_runtime/plugins.py` 中的 `archive_root`、`cache_root`、`install` |

