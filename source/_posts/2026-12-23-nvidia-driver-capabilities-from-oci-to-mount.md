---
layout: post
title: "从 NVIDIA_DRIVER_CAPABILITIES 到 mount(2)：一个环境变量如何把驱动库带进容器"
date: 2026-12-23 15:20:03
categories: [AI Infra]
tags: [NVIDIA, 容器运行时, OCI, Linux, 源码分析]
mermaid: true
description: "只给容器多配一个 video，编码库怎么就出现了？从 OCI 配置追到 mount(2)，再比较 legacy 与 CDI 两条驱动注入路径。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# 从 NVIDIA_DRIVER_CAPABILITIES 到 mount(2)：一个环境变量如何把驱动库带进容器

**GPU 容器源码笔记 · 2026-12-23**

假设我们在一台 GPU 服务器上，用相同的镜像创建两个容器，给它们分配同一张卡。两份启动配置只有一个词的差别。

```bash
# A
NVIDIA_DRIVER_CAPABILITIES=compute,utility

# B
NVIDIA_DRIVER_CAPABILITIES=compute,utility,video
```

在传统 NVIDIA Runtime 的 legacy 模式下，如果宿主机安装了匹配的编码驱动，镜像本身也没有捆绑这些库，B 通常会多出一个文件，比如 `libnvidia-encode.so.550.90.07`。

**谁把 `video` 这个单词翻译成了文件名？谁知道文件应该放到哪个目录？为什么同一组配置换个运行时，两边却都能看到这个文件？**

上一篇从“CUDA 能用，Vulkan 却失败”讲到了怎么检查挂载。这次我们追踪一个文件的来历。先读 NVIDIA Container Toolkit 的 Go 代码，再进入 libnvidia-container 的 C 代码，最后看 Linux 的 `setns(2)` 和 `mount(2)`。文末有一个不用 GPU 就能复现的源码实验。

> **阅读范围**　本文固定在 [NVIDIA Container Toolkit v1.20.0](https://github.com/NVIDIA/nvidia-container-toolkit/tree/v1.20.0) 和 [libnvidia-container v1.20.0](https://github.com/NVIDIA/libnvidia-container/tree/v1.20.0)，以 Linux x86-64 独立显卡为例。正文先走 **legacy** 分支，因为它能完整展示从字符串到系统调用的过程。第 6 节单独讲 **JIT-CDI 与原生 CDI**。源码链接均固定到对应标签，摘录中用省略号跳过无关分支，伪代码另行标明。

## 1. 环境变量在哪个时刻生效

先把容器启动过程分成两个时刻。

- **创建容器时**，运行时准备进程要使用的文件系统、设备和命名空间。NVIDIA 组件可以在这里读取配置，给容器补上驱动文件。
- **执行应用时**，程序从已经准备好的文件系统里加载库。此时再改环境变量，先前的创建过程不会重跑。

以 Docker 为例，下面两条命令都可以让新进程打印出含 `video` 的值，但它们发生在不同阶段。

```bash
# 在已注册 nvidia 运行时的测试机上，创建一个新容器
docker run --rm --runtime=nvidia \
  -e NVIDIA_VISIBLE_DEVICES=0 \
  -e NVIDIA_DRIVER_CAPABILITIES=compute,utility,video \
  ubuntu:24.04 printenv NVIDIA_DRIVER_CAPABILITIES

# 在另一个已运行的容器 sim 中，只给新进程设置环境变量
docker exec -e NVIDIA_DRIVER_CAPABILITIES=compute,utility,video \
  sim printenv NVIDIA_DRIVER_CAPABILITIES
```

这里 `--runtime=nvidia` 选择 NVIDIA 的运行时入口。节点采用哪种注入模式还要看运行时配置。`NVIDIA_VISIBLE_DEVICES=0` 选择设备，`NVIDIA_DRIVER_CAPABILITIES` 描述需要的驱动功能。两者各自回答一个问题。

真正解释时间差的代码在 [runtime_factory.go](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/runtime/runtime_factory.go#L33-L66)。`newNVIDIAContainerRuntime()` 发现命令不包含 `create` 时，直接返回底层运行时。只有进入创建路径，才会加载和修改 OCI 运行时配置。Docker 的 [exec 文档](https://docs.docker.com/reference/cli/docker/container/exec/#set-environment-variables-for-the-exec-process---env--e) 也明确了 `-e` 只作用于本次新进程。

```mermaid
flowchart TD
    A["镜像 ENV、docker run -e 或 Pod env"] --> B["创建配置中的 process.env"]
    B --> C["NVIDIA Runtime 处理 create"]
    C --> D["按选定模式准备设备与挂载"]
    D --> E["容器已有的文件系统视图"]
    E --> F["应用启动并加载驱动库"]
    G["docker exec -e"] --> H["另一个进程的环境变量"]
    E --> I["新进程使用已有挂载"]
    H --> I
```

同理，把 `export NVIDIA_DRIVER_CAPABILITIES=all` 放到镜像的 `ENTRYPOINT` 脚本里，也已经晚了。放到 Dockerfile 的 `ENV`、`docker run -e` 或 Pod 的 `env` 中，才有机会让创建阶段的组件读到。

## 2. 业务进程都没启动，Hook 怎么读到它的环境变量

答案藏在两个不同的输入里。一个来自运行时通过标准输入发来的**容器状态**，另一个来自磁盘上的**容器配置**。

### 2.1 先准备好配置，再运行 Hook

OCI 是一套描述容器如何创建和运行的规范。运行时使用的配置目录叫 bundle，里面有 `config.json`。下面省略了与示例无关的字段。

```json
{
  "root": { "path": "rootfs" },
  "process": {
    "args": ["/app/recorder"],
    "env": [
      "NVIDIA_VISIBLE_DEVICES=0",
      "NVIDIA_DRIVER_CAPABILITIES=compute,utility,video"
    ]
  }
}
```

在 NVIDIA Runtime 的 legacy 分支，[stableRuntimeModifier.Modify()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/modifier/stable.go#L48-L72) 检查是否已有 NVIDIA 的 `prestart` Hook。缺少时，它会向 OCI 配置登记这个辅助程序。之后 `runc` 按配置创建容器。

[OCI 规范](https://github.com/opencontainers/runtime-spec/blob/main/config.md#posix-platform-hooks)给出了重要的时序。运行 `prestart` 时，容器的命名空间已经创建，应用程序还没有执行。Hook 从运行时一侧启动，可以拿到目标进程的 PID。规范已经将该 Hook 标记为弃用，这里描述的是仍使用它的 legacy 实现。

```mermaid
sequenceDiagram
    participant N as NVIDIA Runtime
    participant R as runc
    participant H as NVIDIA Hook
    participant C as NVIDIA CLI
    participant P as 容器初始进程
    N->>R: 交付带 prestart 的 OCI 配置
    R->>P: 建立命名空间并等待
    R->>H: 在标准输入传入状态
    H->>H: 读取 bundle 下的 config.json
    H->>C: exec 替换当前程序
    C->>C: 进入挂载命名空间并准备驱动
    C-->>R: 返回退出状态
    R->>P: 完成后续启动，执行应用
```

图中将 `create` 和后续 `start` 合并展示。Hook 和 CLI 之间的 `exec` 会用 CLI 程序替换当前进程映像，图里分两列是为了看清职责。

### 2.2 两个输入如何汇合

假设运行时传给 Hook 的状态包含这些字段。路径和 PID 都是示例。

```json
{
  "pid": 23456,
  "bundle": "/run/example/bundle"
}
```

打开 [container_config.go 的 getContainerConfig()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/cmd/nvidia-container-runtime-hook/container_config.go#L219-L264)，按下面这段代码读就能抓住主线。

```go
// 原码节选，省略错误处理、路径兼容和其他选项
d := json.NewDecoder(os.Stdin)
// ... d.Decode(&h) 后取出 h.Bundle
s := loadSpec(path.Join(b, "config.json"))
// ... 构造镜像配置时传入
image.WithEnv(s.Process.Env)
```

| Hook 要回答的问题 | 从哪里拿到 | 这个例子中的值 |
| --- | --- | --- |
| 目标进程是谁 | 状态中的 `pid` | `23456` |
| 到哪里取配置 | 状态中的 `bundle` | `/run/example/bundle/config.json` |
| 容器根目录在哪里 | 配置中的 `root.path` | 相对 bundle 的 `rootfs` |
| 容器请求哪些驱动组件 | 配置中的 `process.env` | `compute,utility,video` |

常见的误解是以为 Hook 直接对自己的进程执行 `getenv()`，或去读业务程序的 `/proc/.../environ`。源码里传入 `image.WithEnv()` 的值来自 **OCI 配置的 `process.env`**。业务程序甚至还没有机会执行第一行代码。

### 2.3 默认值、显式值和错误值

[同一文件中的 getNvidiaConfig()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/cmd/nvidia-container-runtime-hook/container_config.go#L177-L215) 先解析设备请求。如果解析得到的设备列表为空，它直接返回，后面不会仅靠 capabilities 把一张 GPU 分配进来。

接着看 [getDriverCapabilities()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/cmd/nvidia-container-runtime-hook/container_config.go#L151-L175)。把运行时允许的能力记作 `supported`，用户显式给出的集合记作 `requested`，可以把这个函数读成下面的伪代码。

```text
起点 = supported 与默认集合 {compute, utility} 的交集
若变量未声明，且镜像符合旧版 CUDA 镜像规则：返回 supported
若变量不存在或值为空：返回起点
若请求 all：返回 supported
若请求中存在不支持的项：报错
其余情况：返回 supported 与 requested 的交集
```

这里有两个容易忽略的细节。

1. 显式传 `video` 会替换默认集合。后面 C 层仍可能为它选入计算库，第 3 节会看到原因。
2. [旧版 CUDA 镜像判定](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/config/image/cuda_image.go#L98-L105)看的是 `CUDA_VERSION` 有值且 `NVIDIA_REQUIRE_CUDA` 为空。它和运行时的 `legacy` 模式是两个不同维度。变量“未声明”和“声明为空”在这个兼容分支里结果也不同。

### 2.4 Go 代码如何把请求交给 C 程序

[capabilityToCLI()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/cmd/nvidia-container-runtime-hook/capabilities.go#L7-L26) 将单个能力翻译成 CLI 参数。[doPrestart()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/cmd/nvidia-container-runtime-hook/main.go#L115-L155) 组装参数，最后调用 `syscall.Exec`。

例如，前面的配置可以近似还原成下面的参数列表。这里省略了日志、动态链接器等选项，**用于读源码，无需手工执行**。

```text
nvidia-container-cli configure
    --device=0
    --compute --utility --video
    --pid=23456
    /run/example/bundle/rootfs
```

现在有三类信息到达了 CLI。`--video` 参与决定哪些文件需要挂载，`--pid` 用来定位哪一套挂载视图需要改变，最后的 `rootfs` 参数决定目标文件应该落在哪里。

## 3. 从一个单词到一个具体的文件名

切换到 C 仓库。这里有两个独立的数据来源。一边是容器请求的能力，另一边是节点上实际安装的文件。它们在 `mount_files()` 里汇合。

```mermaid
flowchart TD
    subgraph Request["容器想要什么"]
        A["CLI 参数 --video"] --> B["查 container_opts 表"]
        B --> C["合并到 cnt 的 flags"]
    end
    subgraph Installed["驱动目录里有什么"]
        D["驱动库名称表"] --> E["查源端动态链接器缓存"]
        E --> F["校验版本，得到候选路径"]
    end
    C --> G{"候选文件名与标志匹配？"}
    F --> G
    G -->|"否"| H["跳过此文件"]
    G -->|"是"| I["构造挂载源路径和目标路径"]
```

### 3.1 容器请求变成位标志

在 [configure.c](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/cli/configure.c#L109-L128) 中，CLI 处理 `--video` 时会把 `video` 加入 `container_flags`。随后 [nvc_container_new()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_container.c#L221-L259) 调用 [options_parse()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/options.c#L14-L44)，查表并用按位或 `|` 合并每一项对应的标志。

最有意思的是 [src/options.h 里的 container_opts 表](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/options.h#L58-L98)。下面只保留和本文有关的映射。

| 传给 CLI 的参数 | 选中的内部标志 | 含义 |
| --- | --- | --- |
| `--utility` | `OPT_UTILITY_BINS` 和 `OPT_UTILITY_LIBS` | 管理工具和管理库 |
| `--compute` | `OPT_COMPUTE_BINS` 和 `OPT_COMPUTE_LIBS` | 计算相关程序和库 |
| `--video` | `OPT_VIDEO_LIBS` 和 `OPT_COMPUTE_LIBS` | 视频库与计算库 |
| `--graphics` | `OPT_GRAPHICS_LIBS` | 图形库 |
| `--display` | `OPT_DISPLAY` 和 `OPT_GRAPHICS_LIBS` | 显示相关功能和图形库 |

以 `video` 为例，计算库标志位为 `1 << 6`，视频库标志位为 `1 << 8`，都是在一个整数里用单独一位记录“是否启用”。合并后是 `0x0040 | 0x0100 = 0x0140`。之后只需做一次按位与 `&`，就能判断某一位有没有被选中。

这可以解释一句看似矛盾的话。**显式写 `video` 替换了默认的能力集合，但 C 层仍会选中计算库。** 前者发生在 Go 层，决定发出哪些参数。后者发生在 C 层，决定每个参数要带上哪些依赖。只写 `video` 并没有选中 `OPT_UTILITY_BINS`，因此不能由此推断容器会得到 `nvidia-smi`。

### 3.2 从节点上找出候选文件

[库名表](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_info.c#L60-L141) 中写的是 `libnvidia-encode.so` 这样的名称前缀。磁盘上的真实文件可能叫 `libnvidia-encode.so.550.90.07`。版本号由节点上的驱动决定。

在这里追三个函数就够了。

1. [lookup_libraries()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_info.c#L390-L411) 合并需要查找的库名，包括计算、视频、图形等类别。这时得到的是候选名字。
2. [find_library_paths()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_info.c#L210-L244) 读取驱动根目录下的动态链接器缓存，按架构查找相应路径。常规宿主机安装时，驱动根目录通常为 `/`。
3. [select_libraries()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_info.c#L144-L183) 对发现的文件做进一步筛选，包括检查真实库名的驱动版本后缀。

因此，工具日志中出现 `selecting ...libnvidia-encode.so...`，只能说明候选发现阶段选中了它。后面还有一次面向具体容器的判断。

### 3.3 哪些候选文件会被跳过

[这里是 mount_files() 的循环](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_mount.c#L127-L145)。下面直接摘出决定“跳过还是继续”的三行。

```c
file = basename(paths[i]);
if (!match_binary_flags(file, cnt->flags) && !match_library_flags(file, cnt->flags))
        continue;
```

`basename()` 去掉目录，只保留文件名。两次匹配都失败才跳过。对于 `libnvidia-encode.so.550.90.07`，关键判断在 [match_library_flags()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_info.c#L776-L794)，可以简化成下面的伪代码。

```text
如果 flags 中包含 OPT_VIDEO_LIBS
并且文件名以 video_libs 表中的某个前缀开头
    允许这个候选文件进入后续挂载流程
```

于是，A 和 B 两个容器即使共用一份候选清单，也能得到不同的结果。

| 假设源端已经找到的文件 | A · `compute,utility` | B · `compute,utility,video` |
| --- | --- | --- |
| `nvidia-smi` | 选中 | 选中 |
| `libcuda.so.550.90.07` | 选中 | 选中 |
| `libnvidia-encode.so.550.90.07` | 跳过 | 选中 |
| `libGLX_nvidia.so.550.90.07` | 跳过 | 跳过 |

这张表只预测本次 legacy 筛选会选择什么。镜像自带的文件、额外的卷挂载和其他组件添加的文件仍可能出现在最终容器里。

## 4. 追踪一次绑定挂载，文件到底放在哪里

现在只跟着 B 容器里的编码库往下走。先看 [CLI 的 configure 主流程](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/cli/configure.c#L410-L472)。它依次调用驱动挂载、逐卡设备挂载和目标容器的链接器缓存更新。把调用关系与 Linux 对象放在一起看，就能解释为什么前面需要同时传进 PID 和 rootfs。

```mermaid
flowchart TD
    subgraph Host["运行时一侧"]
        A["目标 PID 23456"] --> B["/proc/23456/ns/mnt"]
        C["驱动根目录和候选路径"] --> D["源文件 src"]
        E["rootfs 和容器库目录"] --> F["目标路径 dst"]
    end
    B --> G["setns 加入目标挂载命名空间"]
    G --> H["在目标视图中执行绑定挂载"]
    D --> H
    F --> H
    subgraph Container["业务进程最终看到的视图"]
        H --> I["带版本号的驱动库文件"]
        I --> J["链接与动态链接器缓存"]
        J --> K["应用请求 libnvidia-encode.so.1"]
    end
```

### 4.1 PID 决定修改谁的挂载表

[find_namespace_path()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_container.c#L50-L59) 使用目标 PID 拼出命名空间路径。对于 Hook 传入 PID 的普通受管容器，可以把接下来的 [nvc_driver_mount()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_mount.c#L693-L709) 和 [ns_enter()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/utils.c#L336-L354) 理解成下面两行。

```c
// 示意代码，省略错误处理和文件描述符清理
int fd = open("/proc/23456/ns/mnt", O_RDONLY);
setns(fd, CLONE_NEWNS);
```

这里 `CLONE_NEWNS` 表示挂载命名空间类型。传给 `setns` 时，执行调用的线程加入文件描述符指向的已有命名空间。随后发出的挂载操作就能作用于目标挂载视图。

还有一个很容易混淆的细节。**加入挂载命名空间与切换进程根目录是两件事。** 这也解释了为什么程序还要保留 `rootfs`，并专门计算目标路径。挂载完成后，库会[切回原来的挂载命名空间](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_mount.c#L798-L810)。

### 4.2 rootfs 决定文件在容器里的落点

假设宿主机驱动文件在 `/usr/lib64`，容器采用 Debian 系 x86-64 文件布局。源码在 [copy_config()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_container.c#L150-L180) 检查容器根目录下的 `/etc/debian_version`，并按[架构常量](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/common.h#L22-L37)选择默认库目录。实际部署还可以指定其他目录。

| 视角 | 本例对应的路径 |
| --- | --- |
| 源端真实文件 | `/usr/lib64/libnvidia-encode.so.550.90.07` |
| 示例容器根目录 | `/run/example/bundle/rootfs` |
| 容器内选定的库目录 | `/usr/lib/x86_64-linux-gnu` |
| 挂载时解析出的目标路径示意 | `/run/example/bundle/rootfs/usr/lib/x86_64-linux-gnu/libnvidia-encode.so.550.90.07` |
| 应用看见的文件 | `/usr/lib/x86_64-linux-gnu/libnvidia-encode.so.550.90.07` |

表中的路径用于演示映射关系。实际代码会解析根目录和符号链接。关键是它保留了源文件的基本名，同时按照**目标容器的目录布局**选择落点。宿主机和容器里的绝对路径可以不同。

### 4.3 为什么 mount 要调用两次

[mount_in_root() 与 mount_with_flags()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_mount.c#L69-L101) 会解析目标路径，准备挂载点，再分两步操作。下面用标准系统调用写成等价示意，实际项目通过 `xmount` 封装错误处理。

```c
// 第一步，将同一个源文件绑定到目标路径
mount(src, dst, NULL, MS_BIND, NULL);

// 第二步，给这个绑定挂载设置属性
mount(NULL, dst, NULL,
      MS_BIND | MS_REMOUNT | MS_RDONLY | MS_NODEV | MS_NOSUID,
      NULL);
```

- 第一次建立路径映射。应用读目标文件时访问同一份底层内容，镜像无需额外打包一份驱动库。
- 第二次设置这个挂载点的属性。`MS_RDONLY` 使它在该挂载点只读，`MS_NODEV` 和 `MS_NOSUID` 限制设备文件和特殊权限位的解释。这些是这里挂载**普通库文件**时使用的标志。

如果原镜像的目标位置已经有文件，挂载会遮住它。于是同一个镜像，带 GPU 启动和无 GPU 启动时，同一路径可能读到不同内容。可对照 Linux [mount(2)](https://man7.org/linux/man-pages/man2/mount.2.html) 中的 bind 和 remount 语义。

### 4.4 库文件、设备节点、链接器缓存各做一件事

**库文件**携带用户态驱动代码。**设备节点**给进程提供访问内核驱动的入口。**动态链接器缓存**帮助程序按名字找到磁盘上的库。它们各有独立的处理步骤。

例如，挂载的真实文件名带完整驱动版本，程序请求的通常是 `libnvidia-encode.so.1`。在常见 glibc 环境中，`ldconfig` 可以根据共享库中的 SONAME（库向外声明的兼容名称）维护相应的链接和缓存。源码还有[针对部分特殊库名的补链逻辑](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_mount.c#L541-L562)，例如为使用 `libcuda.so` 这个名字的程序准备链接。

回头看第 3 节，能发现一次容器创建中出现了两份容易混淆的缓存。

| 发生阶段 | 缓存属于谁 | 目的 |
| --- | --- | --- |
| [发现候选库](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_info.c#L210-L244) | 源端驱动环境 | 找到可提供的实际文件 |
| [更新链接器缓存](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_ldcache.c#L462-L500) | 目标容器 | 让容器内的程序能按库名查找文件 |

设备则另走一路。[device_mount_native()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_mount.c#L594-L616) 根据配置准备具体 GPU 的设备节点，并在启用设备访问控制时配置相应规则。`/dev/nvidia0` 是字符设备，不能照搬普通库文件的 `MS_NODEV` 挂载标志。[mount_device()](https://github.com/NVIDIA/libnvidia-container/blob/v1.20.0/src/nvc_mount.c#L210-L240) 中还会核对设备号。

### 4.5 怎样验证容器和宿主机读的是同一个文件

可以利用 Linux 文件系统的一个性质。在同一内核下，普通文件的文件系统设备号 `st_dev` 和 inode 编号 `st_ino` 放在一起，可以用来判断两个路径是否指向同一个底层文件。只比较文件大小、文件名或者文件内容，无法区分绑定挂载和复制。

假设 Docker 容器 `sim` 已在本机运行，沿用第 4.2 节的示例布局。先把两个路径换成节点上的**真实版本文件**，再在宿主机执行。这里的 `jq` 用来取出容器初始进程在宿主机上的 PID。

```bash
container=sim
src=/usr/lib64/libnvidia-encode.so.550.90.07
dst=/usr/lib/x86_64-linux-gnu/libnvidia-encode.so.550.90.07
pid=$(docker inspect "$container" | jq -er '.[0].State.Pid | select(. > 0)')

if [ -n "$pid" ]; then
    sudo stat -Lc 'dev=%d inode=%i path=%n' "$src" "/proc/$pid/root$dst"
    sudo awk -v path="$dst" '$5 == path {print $4, $5, $6}' "/proc/$pid/mountinfo"
fi
```

[`/proc/$pid/root`](https://man7.org/linux/man-pages/man5/proc_pid_root.5.html) 给出目标进程看到的文件系统视图。`stat -L` 跟随链接，`%d` 和 `%i` 分别输出文件系统设备号和 inode。这里的设备号与显卡设备号无关。

若两行的 `dev` 和 `inode` 都相同，且挂载表第 5 列正好是 `dst`，就同时看到了**同一个底层文件**和**独立的目标挂载点**。如果只有前者成立，也可能是目录级挂载或其他路径别名。若两者不同，先检查两端是否选中了同一份驱动文件、容器是否已经重启，或有无其他挂载覆盖了目标路径。

## 5. graphics 的两条路径，分别处理图形库和配置文件

假设我们接下来要解释 `/etc/vulkan/icd.d/nvidia_icd.json` 的来源。只在 `video_libs` 旁边的 `graphics_libs` 表中找这个文件，会一无所获。它是一份让 Vulkan 加载器发现厂商驱动的 JSON 清单，来源与 `.so` 文件不同。

在**使用 NVIDIA Runtime 包装器的 legacy 路径**上，`graphics` 会被两处代码消费。下面画的是职责分工。时间上，Go 包装器修改 OCI 配置在前，prestart Hook 执行在后。

```mermaid
flowchart TD
    A["OCI process.env 含 graphics"] --> B["NVIDIA Runtime 的 Go 修改器"]
    B --> C["检查设备请求与图形能力"]
    C --> D["查找 Vulkan 清单、图形配置和 DRM 节点"]
    D --> E["加入 OCI 的挂载或设备配置"]
    A --> F["prestart Hook 再读 OCI 配置"]
    F --> G["CLI 接收 --graphics"]
    G --> H["C 层筛选图形库"]
    H --> I["挂载 libGLX_nvidia 等文件"]
    E --> J["容器获得清单和图形库"]
    I --> J
```

### 5.1 跟踪一份 JSON 清单

按下面的次序打开三个 Go 文件。

1. [internal/modifier/graphics.go](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/modifier/graphics.go#L27-L76) 中的 `requiresGraphicsModifier()` 检查有没有设备请求，以及是否请求了 `graphics` 或 `display`。满足条件后，`newGraphicsModifier()` 会组合图形挂载与 DRM 设备发现逻辑。
2. [internal/discover/graphics.go](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/discover/graphics.go#L51-L110) 中的 `newVulkanConfigsDiscover()` 搜索 `vulkan/icd.d/nvidia_icd.json` 等候选相对路径，也处理部分发行版带架构名的文件。该发现器把容器目标根目录设为 `/etc`。
3. [mounts-to-container-path.go](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/discover/mounts-to-container-path.go#L43-L78) 选取找到的源文件，将目标根目录和相对路径拼起来。没有找到候选文件时，这段代码会记录提示并继续查找其他项。

举个例子，若发现器在宿主机 `/usr/share` 下找到了清单，生成的挂载可以近似表示为下面这条 OCI 配置。

```json
{
  "source": "/usr/share/vulkan/icd.d/nvidia_icd.json",
  "destination": "/etc/vulkan/icd.d/nvidia_icd.json",
  "type": "bind",
  "options": ["ro", "nosuid", "nodev", "rbind", "rprivate"]
}
```

这也解释了为什么检查 `config.json` 的 `mounts` 时，可能看见 Vulkan JSON，却找不到每一条由 CLI 在 prestart 阶段直接执行的库挂载。前者在运行前写进了配置，后者要到运行期间才能从实际挂载表中观察到。

### 5.2 一个空格能让两处判断不一致

下面两种写法，肉眼看起来差别很小。

```text
compute,utility,graphics
compute,utility, graphics
```

对比 v1.20.0 的两个函数就能发现问题。

| 读取位置 | 对逗号后空格的处理 | 第二行中的最后一项 |
| --- | --- | --- |
| Hook 使用的 [NewDriverCapabilities()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/config/image/capabilities.go#L50-L63) | 分割后执行 `strings.TrimSpace` | `"graphics"` |
| 图形修改器使用的 [GetDriverCapabilities()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/config/image/cuda_image.go#L181-L191) | 分割后直接用原字符串当键 | `" graphics"` |

如果原字符串未经其他组件清理就传到了这两处，Hook 能识别 `graphics`，而图形修改器按精确名称查询 `graphics` 时可能匹配失败。于是库筛选通过，额外图形配置却可能缺失。

这是对**指定版本、指定调用路径**的源码推导。真实容器还有镜像自带文件等其他来源。实际写配置时直接用 `compute,utility,graphics`，逗号两侧都不加空格。

## 6. 为什么在另一台机器上，删掉 video 也能找到编码库

到目前为止，所有按 `OPT_VIDEO_LIBS` 筛选文件的分析，都以进入 legacy 的 `nvidia-container-cli configure` 路径为前提。要把这个结论用于一台真实机器，首先要确认它走了哪条路。

从 [Toolkit 1.18.0](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/1.18.0/release-notes.html) 起，NVIDIA Runtime 调整了默认模式。在本文分析的 v1.20.0 中，[自动选择逻辑](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/info/auto.go#L87-L135) 会考虑设备名和平台。普通 NVML 平台使用 NVIDIA Runtime、`mode = "auto"` 且请求普通 GPU 编号时，通常进入 JIT-CDI。已经使用完整 CDI 设备名的请求，还可能进入读取现有规格的 CDI 路径。

CDI（Container Device Interface）用一份设备规格描述容器需要增加的设备节点、挂载、环境变量和 Hook。其中 `containerEdits` 可以理解成一组要应用到 OCI 配置上的修改。

```mermaid
flowchart TD
    A["GPU 设备请求"] --> B{"哪个组件处理请求？"}
    B -->|"NVIDIA Runtime"| C{"运行模式"}
    C -->|"legacy"| D["登记 NVIDIA prestart Hook"]
    D --> E["CLI 按能力标志逐个筛选文件"]
    C -->|"jit-cdi"| F["内存里生成 CDI 规格"]
    C -->|"cdi"| G["按设备名查已有规格"]
    B -->|"容器引擎原生 CDI"| G
    F --> H["合并 containerEdits"]
    G --> H
    H --> I["低层运行时应用 OCI 配置"]
    E --> J["最终挂载视图"]
    I --> J
```

### 6.1 源码里的分岔点

[internal/modifier/mode.go](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/modifier/mode.go#L10-L35) 很短，却比从头搜索环境变量名更能解释差别。`supportedModifierTypes()` 对 CDI 和 JIT-CDI 选择移除旧 NVIDIA Hook 的修改器及当前模式的修改器。legacy 分支才会单独选择上一节讲的图形修改器，再登记传统 Hook。

沿着 JIT-CDI 往下读，还能找到以下实现。

| 源码位置 | 这一层在做什么 |
| --- | --- |
| [newAutomaticCDISpecModifier()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/modifier/cdi.go#L175-L224) | 根据请求的设备生成内存规格，并把结果交给 CDI 修改器 |
| [GetCommonEdits()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/pkg/nvcdi/lib-nvml.go#L36-L44) | 准备多个 GPU 可以共用的配置 |
| [newCommonNVMLDiscoverer()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/pkg/nvcdi/common-nvml.go#L25-L49) | 组合控制设备、图形挂载、驱动文件和应用配置 Hook |
| [getVersionLibs()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/pkg/nvcdi/driver-nvml.go#L289-L308) | 其中一组库按 `*.so.<驱动版本>` 查找 |
| [FromDiscoverer()](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.20.0/internal/edits/edits.go#L66-L109) | 将发现的设备、环境变量、挂载和 Hook 转成 `containerEdits` |

回到开篇的编码库。`libnvidia-encode.so.550.90.07` 既符合传统路径中视频库的文件名前缀，又可能符合 CDI 路径中版本后缀的匹配规则。两条路径选到同一个文件，依据却不同。

**在上面这条 v1.20.0 NVML JIT-CDI 路径中，不能用 legacy 的 `match_library_flags()` 预测最终文件集合。** 即使没有显式写 `video`，版本匹配的编码库也可能被共同发现。在原生 CDI 下，设备规格可能早在容器创建之前就已经生成了。环境变量即使出现在业务进程中，也不能据此认定它参与了清单筛选。

### 6.2 判断当前节点走哪条路

在运行容器的节点上，可以先做三项只读检查。路径以常规软件包安装为例。

```bash
nvidia-ctk --version
grep -A 10 '^\[nvidia-container-runtime\]' /etc/nvidia-container-runtime/config.toml
nvidia-ctk cdi list
```

把这三项看成线索即可。`auto` 是选择策略，`cdi list` 反映持久化规格。JIT-CDI 可以在内存中生成规格，单凭磁盘上存在或缺少某份 YAML 都不能确定某个容器实际使用了它。

若节点已经启用了 NVIDIA Runtime 的日志，在同一次创建记录中查找 `Auto-detected mode as` 或 `Using requested mode`。前者来自自动选择，后者对应显式配置。引擎直接处理原生 CDI 时，也可能完全绕过 NVIDIA Runtime 包装器。

对于容器平台开发者，还有一个设计上的直接结论。**不要把 `NVIDIA_DRIVER_CAPABILITIES` 当成跨运行时的设备隔离策略。** 哪些设备被分配、哪些设备允许打开、哪些文件进入容器，分别需要在各自的配置和运行结果里核实。

## 7. 动手实验：没有 GPU，也能跑一遍 NVIDIA 的文件筛选代码

如果只想验证哪一类文件会被选中，完全可以先把驱动发现和实际挂载拿掉。给筛选函数提供四个假设已经找到的候选文件名，再观察结果。

我在没有 NVIDIA 设备的 Linux 环境中，使用 GCC 14.2 从 v1.20.0 源文件提取选项表、文件名前缀表和原始匹配函数，编译了一个小程序。下面是四次运行的实际输出。左边的十六进制数只包含传给小程序的能力标志。

```text
0x1860  nvidia-smi  libcuda.so.550.90.07
0x1960  nvidia-smi  libcuda.so.550.90.07  libnvidia-encode.so.550.90.07
0x0140  libcuda.so.550.90.07  libnvidia-encode.so.550.90.07
0x0200  libGLX_nvidia.so.550.90.07
```

四行依次对应 `compute utility`、`compute utility video`、`video`、`graphics`。这里故意传独立的参数，因为实验从 C 层的能力名开始，跳过了 Go Hook 对逗号分隔字符串的解析。

- 前两行相差的标志位是 `0x0100`。`compute` 已经带上了计算库，新增 `video` 时只有视频库这一位从 0 变为 1。
- 第三行单独传 `video`，仍能选中 `libcuda.so`，但没有 `nvidia-smi`。这正是 `options.h` 中复合标志的效果。
- 最后一行只在四个候选中选中了 `libGLX_nvidia.so`。实验并未运行 Go 图形修改器，所以这里无法观察 Vulkan JSON 的挂载。

### 复现方法

需要 Git、支持 C11 的 C 编译器和常用 Linux 命令。用一个新目录检出指定版本。已有该版本源码时，直接进入仓库根目录即可。

```bash
git clone --depth 1 --branch v1.20.0 \
  https://github.com/NVIDIA/libnvidia-container.git
cd libnvidia-container
```

以下脚本按**固定版本的行号**抽取代码片段，因此请勿直接切换到其他标签运行。它保留 NVIDIA 的 `match_binary_flags()` 和 `match_library_flags()`，自己写了一个小入口来查表、合并有效选项并打印结果。所有候选文件名都是字符串，脚本不访问 GPU、不请求挂载权限，也不会修改系统驱动。

```bash
(
set -eu
test -f src/options.h
work=$(mktemp -d)
trap 'rm -f "$work/probe.c" "$work/probe"; rmdir "$work"' EXIT

{
    cat <<'C'
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#define nitems(x) (sizeof(x) / sizeof((x)[0]))
C
    sed -n '12,15p;59,98p' src/options.h
    sed -n '140,144p;152,156p;174,182p' src/utils.c
    sed -n '60,141p;766,794p' src/nvc_info.c
    cat <<'C'
int main(int argc, char **argv) {
    int32_t flags = 0;
    for (int a = 1; a < argc; a++) {
        size_t i = 0;
        while (i < nitems(container_opts) &&
               strcmp(argv[a], container_opts[i].name) != 0) i++;
        if (i == nitems(container_opts)) return 2;
        flags |= container_opts[i].value;
    }
    printf("0x%04x", (unsigned)flags);
    const char *files[] = {"nvidia-smi", "libcuda.so.550.90.07",
        "libnvidia-encode.so.550.90.07", "libGLX_nvidia.so.550.90.07"};
    for (size_t i = 0; i < nitems(files); i++) {
        if (match_binary_flags(files[i], flags) ||
            match_library_flags(files[i], flags))
            printf("  %s", files[i]);
    }
    puts("");
    return 0;
}
C
} > "$work/probe.c"

cc -std=c11 "$work/probe.c" -o "$work/probe"
"$work/probe" compute utility
"$work/probe" compute utility video
"$work/probe" video
"$work/probe" graphics
)
```

这组实验验证的是“候选文件能否通过能力筛选”。它没有验证源端文件是否存在、挂载是否成功、应用能否初始化 GPU。将这些问题拆开，就能用普通开发机先验证其中一段真实代码。

## 8. 回到最初的那个文件

再看到 `libnvidia-encode.so.1` 时，可以沿着下面这条路径解释它的来源。

```mermaid
flowchart TD
    A["运行时选择了哪条路径？"] -->|"legacy"| B["请求中有 video 吗？"]
    B --> C["源端是否发现了匹配版本的编码库？"]
    C --> D["文件名前缀和能力位是否同时命中？"]
    A -->|"CDI"| E["最终设备规格是否包含编码库挂载？"]
    D --> F["目标路径上是否真的出现了挂载？"]
    E --> F
    F --> G["程序能否通过 .so.1 找到实际文件？"]
```

对开篇的 A、B 两个容器，legacy 下最关键的差别发生在 `mount_files()` 的那条 `continue`。两边都可能已经找到了同一个源文件，一边跳过它，另一边继续执行绑定挂载。换到 CDI 路径，同一个文件还可能由设备规格直接提供。

**理解这个环境变量，最有用的办法是找到读取它的程序、读取发生的时刻，以及读取结果具体改变了什么。** 这三个问题也能解释为什么容器里打印出了正确的值，挂载却没有发生变化。

### 延伸阅读

- [NVIDIA Container Toolkit 1.20.0 · 设备选择与驱动能力](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/1.20.0/docker-specialized.html)
- [NVIDIA Container Toolkit 1.20.0 · CDI 与 JIT-CDI](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/1.20.0/cdi-support.html)
- [OCI Runtime Specification · 容器生命周期](https://github.com/opencontainers/runtime-spec/blob/main/runtime.md#lifecycle)
- [Linux setns(2) · 加入既有命名空间](https://man7.org/linux/man-pages/man2/setns.2.html)
- [Linux ldconfig(8) · 链接与缓存](https://man7.org/linux/man-pages/man8/ldconfig.8.html)
