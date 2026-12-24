---
layout: post
title: "同一条 git status，耗时为什么能差 28 倍？读懂 runc、gVisor、Kata 与 Firecracker 的架构和性能"
date: 2026-12-24 13:13:23
categories: [AI Infra]
tags: [Agent-Sandbox, 容器运行时, runc, gVisor, Kata Containers, Firecracker]
description: "在两万个小文件的仓库里，git status 从 30 毫秒到 840 毫秒，换成解压文件，排名又变了。沿着启动、系统调用和挂载路径读懂四种方案的性能差异，再用 Git 和 Trace2 检查自己的沙箱。"
mermaid: true
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# 同一条 git status，耗时为什么能差 28 倍？读懂 runc、gVisor、Kata 与 Firecracker 的架构和性能

2026 年 12 月 24 日 · Linux / 容器 / 虚拟化 / Agent 沙箱

假设你正在做一个编程助手。用户让它修改项目里的一个函数，它先用 `git status` 看看工作区里有哪些改动。仓库有两万个小文件，命令几乎不输出任何内容。执行这一步要等多久？

在 [AgentConnect 的同机实验][agent]中，runc 用了 **30 毫秒**，直接运行的 Firecracker 用了 **60 毫秒**，gVisor 用了 **680 毫秒**，Kata + QEMU 用了 **840 毫秒**。最后一个数字恰好是第一个的 28 倍。

如果把同一批文件解压到空目录，名次又变了。gVisor 用了 2.04 秒，比 Firecracker 的 2.60 秒更快。

为什么会这样？读完这篇文章，你可以顺着一条命令回答三个问题。

1. **谁来创建环境？** 这决定了第一条命令要等多久。
2. **谁来处理系统调用？** 这决定了启动进程、打开文件等操作要经过哪些组件。
3. **谁来管理目录和文件？** 这决定了检查两万个文件时，有多少工作能留在虚拟机内部完成。

> 本文整理公开论文和工程实测。开头的 28 倍来自特定机器、挂载方式和工作负载。第 4 节对比同一虚拟机后端的两种存储方式，第 8 节提供可直接运行的 Git 小实验。各组实验独立进行，只在同组、同一指标内比较倍数。

## 1. 四种方案分别运行在哪一层

先认识三个角色。提供 CPU、内存和磁盘的机器叫**宿主机（Host）**。虚拟机里运行的操作系统叫**客户机操作系统（Guest OS）**。把虚拟机建起来、为它设置虚拟 CPU 和设备的程序叫**虚拟机监控器（VMM）**。在本文的 Linux 实验中，VMM 借助宿主机内核的 KVM 模块使用硬件虚拟化能力。

**Kata 和 Firecracker 可以一起用。** Kata Containers 负责把容器的生命周期管理接到虚拟机上，Firecracker 是它能选择的一种 VMM。QEMU 和 Cloud Hypervisor 也处于这一层。直接用 Firecracker 启动一台 microVM 时，可以绕开 Kata，由上层平台自己准备内核、根文件系统和命令执行通道。

**图 1　谁负责把容器或虚拟机启动起来**

```mermaid
flowchart TD
    C["容器管理服务 containerd"] --> R["runc"]
    C --> S["gVisor 的 runsc"]
    C --> K["Kata shim"]
    R --> P["宿主机上的容器进程"]
    S --> G["Sentry 管理的沙箱进程"]
    K --> V["选择 VMM"]
    V --> Q["QEMU 或 Cloud Hypervisor"]
    V --> F["Firecracker"]
    M["自建 microVM 平台"] --> F
    Q --> L["运行独立的 Guest Linux"]
    F --> L
```

图中箭头表示启动和管理关系，省略了部分适配组件。沿着指向 Firecracker 的两条箭头往回看，既能找到 Kata，也能找到直接管理虚拟机的平台。通过 Kata 启动时，Guest 里还需要有进程接收容器管理请求。实际工作负载的系统调用路径见图 3。

### 1.1 runc 让普通 Linux 进程拥有独立的运行环境

[runc][runc] 根据开放容器倡议（OCI）制定的运行时规范，读取配置并创建容器进程。Linux 的 **Namespace** 决定进程能看到哪些资源，例如进程号、挂载点和网络接口。**cgroup** 负责统计和限制 CPU、内存等资源的使用。

例如，容器里的 Python 可以看到自己是 PID 1，宿主机上的管理员却能看到它是一个普通进程，拥有另一个 PID。两个视角下，处理 `read()` 的都是同一个宿主机内核。runc 完成创建工作后，程序读文件时无需再经过 runc。

### 1.2 gVisor 在应用和宿主机内核之间实现一层 Linux 接口

[gVisor][gplatform] 的容器运行时叫 `runsc`。它会启动一个叫 **Sentry** 的用户态内核。应用以为自己在调用 Linux 接口，实际上许多请求会先由 Sentry 接收和处理。

例如，Sentry 可以根据自己维护的进程信息回答进程号查询。需要读取宿主机文件时，它可以借助 Gofer 文件代理，或通过 [Directfs][directfs] 直接访问已授权的文件系统，减少与代理的通信。

gVisor 的 `systrap` 模式可以在没有 KVM 的机器上工作。它也能借助 KVM 隔离地址空间。即使选了 KVM，应用面对的仍然是 Sentry 提供的接口，系统里没有因此多启动一套 Guest Linux。

### 1.3 Kata 把 Pod 放进一台轻量虚拟机

在 Kubernetes 中，Pod 是一组一起调度的容器。典型部署里，Pod 通过 [RuntimeClass][runtimeclass] 指定运行方式。节点上的容器服务把请求交给 [Kata shim][kata]，这个运行在宿主机上的适配进程负责启动和管理虚拟机。Guest 里的 `kata-agent` 再按请求创建容器进程。一个 Pod 里的多个容器通常共用这台虚拟机和同一个 Guest 内核。

这里的 `kata-agent` 是管理容器的系统服务。编程助手也常被称为 Agent，两者职责不同。

运行起来之后，容器里的 Python 会直接向 Guest Linux 发起系统调用。`kata-agent` 负责启动进程、执行命令等管理操作，普通的文件读写无需它逐次转发。

### 1.4 Firecracker 用精简的设备模型运行 microVM

[Firecracker][fcdesign] 保留了运行常见云端工作负载所需的虚拟设备，例如块设备、网卡和主客机通信接口。microVM 依然有自己的内核，虚拟机可以拥有自己的进程、页缓存和文件系统。

直接使用 Firecracker 时，平台可以让 Guest 启动后立即执行一条命令，也可以启动一个常驻服务等待后续请求。前一种方案适合测量最小启动成本，后一种才能直接回答“下一个工具调用多久能返回”。

| 方案 | 应用的 Linux 接口由谁提供 | 是否另启 Guest Linux | 本文实验中的典型文件访问路径 |
|---|---|---|---|
| runc | 宿主机 Linux | 否 | 绑定挂载宿主机目录 |
| gVisor | Sentry | 否 | Directfs 或 Gofer |
| Kata + QEMU | Guest Linux | 是 | virtio-fs 共享目录，也可配置块设备 |
| 裸 Firecracker | Guest Linux | 是 | virtio-blk 块设备上的 ext4 |
| Kata + Firecracker | Guest Linux | 是 | 块设备，另有 Kata 的容器管理流程 |

“裸 Firecracker”指直接调用 VMM、没有套上 Kata 等容器管理层。它与“裸金属服务器”是两个概念。直接调用 VMM 的实验也可能在支持嵌套虚拟化的云主机里进行。

## 2. 冷启动到底从什么时候算起

“启动只要 125 ms”和“第一条命令要等 3 秒”可以同时成立。先看一个例子，假设用户点击运行后，平台要创建沙箱，让 Python 打印一行字，再销毁沙箱。

**图 2　一次请求里有好几个可以停表的时刻**

```mermaid
sequenceDiagram
    participant U as 调用方
    participant P as 沙箱平台
    participant V as Firecracker
    participant G as Guest Linux
    U->>P: 请求一个新环境
    P->>P: 调度并准备镜像、磁盘和网络
    P->>V: InstanceStart
    V->>G: 引导内核
    Note over G: 启动首个用户态进程 init
    alt 裸 Firecracker 的最小配置
        G->>G: 由启动脚本执行 Python
    else 论文中的 Kata 配置
        G->>G: systemd 启动 kata-agent
        P->>G: Kata shim 请求创建容器
        G->>G: 在容器内执行 Python
    end
    G-->>P: 产生第一行输出
    P-->>U: 返回结果
    P->>V: 停止虚拟机
    P->>P: 回收资源
```

图里把调度服务和可选的 Kata shim 归在沙箱平台一侧，用 Python 演示两条启动路径。常驻沙箱可以跳过前半段。下面三个实验把秒表停在了不同的位置。

### 2.1 官方的 125 ms 测到哪里

[Firecracker 官方性能规范][fcspec] 在指定裸金属机型、1 vCPU、128 MiB 内存、精简内核和根文件系统等条件下，给出从收到 `InstanceStart` 请求到 Guest 启动 `/sbin/init` **不超过 125 ms** 的指标。

`init` 是内核启动后的第一个用户态进程。到这个时刻，Python 可能还没启动，应用也可能尚未监听端口。调度、准备磁盘和拉取镜像一般发生得更早。

### 2.2 同一台机器上，执行一次 true 要多久

2026 年 12 月的 [PicoVMs 预印本][pico] 在一台 CloudLab 服务器上做了对比。机器配有两颗 Xeon Silver 4314，共 64 个硬件线程、256 GB 内存，系统为 Ubuntu 24.04、Linux 7.0。

研究者特意运行 `true`。这条命令几乎不做业务计算，只返回成功。因此计时主要反映创建、启动进程和销毁环境的开销。

| 方案 | 一次完整生命周期 | 相对 Docker + runc 的耗时 |
|---|---:|---:|
| 裸 Firecracker | 156 ms | 0.34 倍 |
| Docker + runc | 455 ms | 1.00 倍 |
| gVisor | 496 ms | 1.09 倍 |
| Kata + Firecracker | 1,779 ms | 3.91 倍 |
| Kata + QEMU | 2,031 ms | 4.46 倍 |

*来源为 PicoVMs 图 12。完整生命周期包含清理时间。Docker 一行涵盖命令行和容器管理成本。*

最值得读的是两个对照。裸 Firecracker 与 Kata + Firecracker 的耗时相差约 **11.4 倍**。论文中，裸 Firecracker 花约 15 ms 初始化虚拟设备、118 ms 引导 Linux。Kata 的配置还要启动带 systemd 的 Guest 环境并管理容器。两边启动的系统和管理流程都不同，单凭这两行数据无法拆出 shim 自身的耗时。

如果已经选定 Kata，把 QEMU 方案换成 Firecracker 方案，这次测试从 2,031 ms 降到 1,779 ms，缩短了 **252 ms，约 12.4%**。后一个对照更接近 Kubernetes 用户选后端时面对的问题。

### 2.3 Kubernetes 用户要等多久才能收到响应

[RunR 项目][runr] 在一台 8 vCPU、15.6 GiB 内存、开启嵌套 KVM 的虚拟机中部署了单节点 K3s 和 Knative。镜像已经拉到节点上。请求经过 Traefik，测试从服务副本数为零开始，直到客户端收到完整的 HTTPS 响应。

| Python 服务 | 冷启动 P50 | 冷启动 P90 | 已有服务的请求 P50 |
|---|---:|---:|---:|
| runc | 1.50 s | 2.14 s | 9 ms |
| gVisor | 1.97 s | 2.64 s | 12 ms |
| Kata + Firecracker | 3.17 s | 3.52 s | 11 ms |
| Kata + Cloud Hypervisor | 3.19 s | 3.53 s | 12 ms |
| Kata + QEMU | 3.96 s | 4.21 s | 11 ms |

P50 是中位数。P90 表示约九成观测值不超过这一时长。冷启动每组只有 12 次，热请求每组 100 次。runc 和 gVisor 使用 RunR 0.5.0、Python 3.14，Kata 组复测时使用 RunR 0.6.6、Python 3.15、Kata 4.3.1。这个实验适合估计等待时间的量级，几十毫秒的差别不宜据此排名。

同一项目还测了另一条更接近编程助手的路径，计时到沙箱执行第一条命令。环境为 RunR 0.6.8、Python 3.15，每个运行时冷创建测 10 次。

| 使用方式 | 实测耗时 |
|---|---:|
| 冷创建 gVisor，执行首条命令 | P50 为 1.89 s |
| 冷创建 Kata + Cloud Hypervisor，执行首条命令 | P50 为 3.11 s |
| 冷创建 Kata + Firecracker，执行首条命令 | P50 为 3.57 s |
| 从预先启动两个实例的池中获取沙箱 | 0.25–0.43 s |
| 在已经运行的沙箱里执行命令 | 0.10–0.31 s |

注意最后两行。预热池把启动工作提前做了，代价是空闲时也要占用资源。常驻沙箱则让同一会话重复使用已有环境。假设一个会话创建环境耗时 3 秒，之后连续执行 30 条命令，平均每条分摊 100 ms 创建成本。用户等第一条命令时，仍然要先等这 3 秒。

## 3. 为什么算质数差不多，频繁读写却慢了四倍

### 3.1 CPU 密集型程序主要在用户态运行

计算 `a * b + c` 时，处理器通常直接执行程序指令。读取文件、创建进程时，程序通常要向内核发出请求，这就是**系统调用**。两类工作在不同隔离方案中受到的影响很不一样。

[CLOSER 2021 的对比研究][closer] 在同一台 i7-9750H 机器上使用 Sysbench 1.0.17，单线程计算 2 到 200,000 之间的质数，持续 600 秒。完成轮数越多，计算吞吐量越高。

| 运行环境 | 完成轮数 | 相对 Docker 吞吐量 |
|---|---:|---:|
| Docker + runc | 13,595 | 100.0% |
| gVisor，ptrace | 13,631 | 100.3% |
| gVisor，KVM | 13,533 | 99.5% |
| Kata + Firecracker | 12,835 | 94.4% |
| Kata + QEMU | 14,172 | 104.2% |
| 传统 QEMU/KVM 虚拟机 | 12,833 | 94.4% |

*来源为论文图 11。该研究使用早期版本的 Kata、Firecracker 和 gVisor，表中的 ptrace 也是旧模式。*

各组结果与 Docker 基线的差距都在 6% 以内。**纯计算循环很少触发隔离层的额外工作**，这正是各组表现接近的原因之一。某一轮测试超过 100%，还不足以证明虚拟化让处理器本身算得更快。[gVisor 性能指南][gperf]也解释了为什么计算密集任务的开销往往很小。

### 3.2 一次 read() 会经过谁

假设程序已经打开文件，现在要读下一段内容。Linux 会把读过的文件内容缓存在内存里，这块缓存叫**页缓存**。命中后，内核可能直接把数据交给应用。

**图 3　同一个读请求的三条路径**

```mermaid
flowchart TD
    A["应用调用 read()"] --> R["runc 容器"]
    A --> G["gVisor 沙箱"]
    A --> K["Kata 或裸 microVM"]
    R --> H["宿主机 Linux 处理"]
    G --> S["Sentry 处理"]
    S -->|需要宿主资源| H
    S -->|可自行完成| E["返回给应用"]
    K --> L["Guest Linux 处理"]
    L --> Q{"Guest 能直接返回吗？"}
    Q -->|可以| E
    Q -->|需要外部 I/O| V["通过虚拟设备请求后端"]
    V --> B["结果回到 Guest"]
    B --> E
    H -->|直接或经 Sentry| E
```

**进入 Guest 内核和 VM Exit 是两件事。** 前者是应用从用户态切换到虚拟机内部的内核态。后者指处理器退出 Guest 执行环境，转交虚拟化层处理特定事件。一条查询父进程号的 `getppid()`，通常只需要 Guest 内核读一下自己的进程信息。它不要求每次都退出虚拟机。

gVisor 的路径有所不同。系统调用需要先被截获，再由 Sentry 实现相应语义。即使读写的数据很少，反复进入这条路径也会花时间。

### 3.3 把每次读写缩小到 1 字节

接下来的系统调用、存储、网络和空闲内存数据都来自 [AgentConnect 在 2026 年 12 月发布的实测][agent]。这组实验把每个容器或 VM 配成 2 vCPU、2 GiB，使用相同的 Ubuntu 24.04 用户空间。宿主环境本身是 16 vCPU、62 GiB 的 KVM 虚拟机，里面再跑虚拟机称为**嵌套虚拟化**。

| 项目 | 配置或测量条件 |
|---|---|
| 软件 | runc 1.3.6、gVisor 20261207.3（systrap）、Kata 4.4.0、Firecracker 1.18.0 |
| 入口 | runc、gVisor 和 Kata 通过 Docker，裸 Firecracker 直接启动 |
| 存储 | 工作目录和相关磁盘镜像放在宿主侧 tmpfs，尽量排除慢硬盘的影响 |
| 重复次数 | 启动测试 20 次，文件与网络等多数测试仅 2 至 3 次，适合观察趋势 |
| 重要限制 | 嵌套虚拟化可能增加虚拟设备成本，各组 Guest 内核及其安全缓解配置也有差异 |

| 环境 | 100 万次单字节读写循环 | 单次 getppid | fork 后执行 /bin/true |
|---|---:|---:|---:|
| 直接在宿主环境运行 | 1.74 s | 831 ns | 0.77 ms |
| runc | 1.76 s | 839 ns | 0.75 ms |
| gVisor | 7.19 s | 1,395 ns | 3.51 ms |
| 裸 Firecracker | 1.66 s | 805 ns | 1.08 ms |
| Kata 的三种后端 | 0.54–0.56 s | 272–280 ns | 3.06–5.41 ms |

*三种 Kata 后端为 QEMU、Cloud Hypervisor 和 Dragonball。区间表示不同后端的结果范围。*

gVisor 在单字节读写循环里花了 runc 约 **4.1 倍**的时间。换成 `getppid`，差距约为 **1.7 倍**。而 `fork` 先创建子进程，`exec` 再加载一个新程序，还牵涉地址空间和可执行文件，因而不能拿一次简单查询的结果直接预测它。

Kata 的单字节循环比宿主机还快。原作者指出，Guest 和 Host 的内核及 CPU 安全缓解配置不同。要判断虚拟化本身贡献了多少，需要把这些条件也控制住。

## 4. 回到 git status，为什么小文件会放大差距

`git status` 需要判断工作区里的文件有没有变化。即使没有任何变化需要输出，Git 也可能遍历大量路径，检查文件大小、修改时间等**元数据**。实际检查次数取决于 Git 索引、文件系统监控和缓存状态。

读一个 90 MB 的大文件，和检查两万个总计约 90 MB 的小文件，访问模式完全不同。前者更容易受每秒传输字节数影响，后者还要反复回答“这个名字存在吗”“它是什么类型”“它改过吗”。

### 4.1 文件系统究竟由谁管理

用一个文件 `src/main.py` 来看两种方案的区别。

- **virtio-fs 共享目录。** Guest 可以看到宿主机提供的目录。当缓存无法回答某个文件查询时，Guest 可以用 FUSE 协议发送文件级请求，由宿主侧的 `virtiofsd` 等服务处理。这样宿主机和虚拟机很容易共享文件。
- **virtio-blk 提供块设备。** Guest 看到一块虚拟磁盘，可以在里面使用 ext4。Guest 自己管理目录、文件名和权限。需要读取或写回磁盘块时才请求块设备后端。宿主机若要实时看到这些文件，通常还需安排同步或由 Guest 提供访问接口。

VFS 是 Linux 访问不同文件系统的统一入口。inode 是文件系统中记录文件属性等信息的数据结构。图中两条路径的关键区别是由哪一侧负责解析这些信息。

**图 4　查一次文件属性，什么时候需要宿主机帮忙**

```mermaid
flowchart TD
    A["Guest 中查询文件属性"] --> V["Guest 虚拟文件系统 VFS"]
    V --> F["virtio-fs 共享目录"]
    V --> B["ext4 位于 virtio-blk 上"]
    F --> FC{"属性缓存可用？"}
    B --> BC{"目录和 inode 已缓存？"}
    FC -->|是| R["Guest 返回属性"]
    BC -->|是| R
    FC -->|否| D["宿主侧 virtiofsd 查询文件"]
    BC -->|否| I["虚拟块设备读取磁盘块"]
    D --> R
    I --> E["Guest 的 ext4 解析元数据"]
    E --> R
```

图中省略了并发、预读和部分缓存细节。[Linux 内核的 virtio-fs 文档][virtiofs]说明了 FUSE 请求如何进入虚拟队列。一次系统调用可能命中缓存，也可能触发多个后端请求，不能按“一次 `stat` 等于一次 VM Exit”来估算。

### 4.2 两万个小文件的实测

实验将两万个 1 至 8 KB 的文件解压到工作区，再依次执行 Git 操作。以下为 3 次运行的中位数，所有列都是耗时，越小越好。

| 环境 | 工作区 | 解压 | git add 与 commit | git status |
|---|---|---:|---:|---:|
| runc | 绑定挂载 | 0.60 s | 4.31 s | 0.03 s |
| gVisor | Directfs | 2.04 s | 12.65 s | 0.68 s |
| 裸 Firecracker | virtio-blk + ext4 | 2.60 s | 6.21 s | 0.06 s |
| Kata + QEMU | virtio-fs | 16.40 s | 34.10 s | 0.84 s |
| Kata + Cloud Hypervisor | virtio-fs | 18.80 s | 34.40 s | 0.83 s |

以同表的 runc 解压时间为基准，其余四行分别用了约 **3.4、4.3、27.3、31.3 倍**的时间。开头的 28 倍则来自另一列，`0.84 ÷ 0.03 = 28`。

但是 runc 和 Kata 两行同时改变了内核、挂载方式与虚拟化环境。想知道文件系统的影响，还要看原作者另外做的对照。

| 同一套裸 Cloud Hypervisor | 解压 | git add 与 commit | git status |
|---|---:|---:|---:|
| virtio-blk + ext4 | 2.58 s | 6.24 s | 0.04 s |
| virtio-fs，缓存策略为 auto | 12.70 s | 33.50 s | 0.82 s |

这里两行都没有套上 Kata。相同的 VMM 换一种工作区挂载方式，解压时间就相差约 **4.9 倍**，`git status` 相差约 **20.5 倍**。因此，排查 Git、依赖安装和插件加载缓慢时，很值得先检查工作区挂载到了哪里。

再看同一实验的顺序读取测试。Kata + QEMU 的 virtio-fs 读到了 2,427 MB/s，裸 Firecracker 的块设备是 1,056 MB/s。按顺序读取带宽选型会选前者，按 `git status` 延迟选型则会选后者。两个测试各自回答了不同的问题。

## 5. 网络吞吐量高，为什么请求还是可能更慢

大文件下载关心每秒能传多少数据。频繁发起小请求时，还要关心一个请求从发出到收到回复需要多久，这个时间叫往返时延（RTT）。

AgentConnect 在宿主机上运行 iperf3 和 TCP 回显服务，从沙箱里访问它们。下表是两次测量的中位数。发送和接收方向都以沙箱为准。

| 环境 | 发送吞吐量 | 接收吞吐量 | TCP 往返时延 | 建连再往返一次 |
|---|---:|---:|---:|---:|
| runc，veth 与网桥 | 21.6 Gbit/s | 22.8 Gbit/s | 49 μs | 267 μs |
| gVisor，用户态网络栈 | 8.8 Gbit/s | 12.3 Gbit/s | 128 μs | 527 μs |
| 裸 Firecracker，TAP 与 virtio-net | 12.5 Gbit/s | 14.9 Gbit/s | 248 μs | 682 μs |
| Kata + QEMU | 9.0 Gbit/s | 21.9 Gbit/s | 100 μs | 386 μs |
| Kata + Cloud Hypervisor | 1.3 Gbit/s | 3.2 Gbit/s | 98 μs | 405 μs |

runc 这组使用宿主机 Linux 网络栈，数据经过成对的虚拟网卡和网桥。gVisor 这组由用户态网络栈处理协议。虚拟机里的应用则通常先经过 Guest 网络栈，再由虚拟网卡把数据交给宿主侧。排队、批量处理、内存复制和线程调度都会影响结果。

例如，Firecracker 的发送吞吐量高于 gVisor，但单次 TCP 往返要多等 120 μs。批量传输可以让许多数据同时在路上，串行的小请求却得等上一次往返完成。对于访问公网模型 API 的程序，还要另外测 DNS、TLS、外网传输、服务排队和模型首个 token 的延迟。表里只测了到宿主机的网络路径。

## 6. 空闲时能放多少个沙箱

考虑一个常见场景。沙箱完成了一次代码检查，接下来要等模型生成下一步指令。CPU 可能已经空闲，进程、内核和缓存仍然需要内存。部署预热池时，这部分内存决定了能保留多少随时可用的实例。

### 6.1 每个空闲实例增加了多少宿主机内存占用

AgentConnect 同时启动 8 个空闲实例，将宿主机 `MemAvailable` 的下降量除以 8。该方法会受到后台进程和缓存变化的影响，作者给出的误差约为 ±10 MB。

| 运行环境 | 单实例空闲增量 | 按 1,000 个实例简单线性外推 |
|---|---:|---:|
| runc | 接近测量噪声 | 无法可靠估算 |
| gVisor | 约 16 MB | 约 16 GB |
| 裸 Firecracker | 约 73 MB | 约 73 GB |
| Kata + Cloud Hypervisor | 约 165 MB | 约 165 GB |
| Kata + QEMU | 约 189 MB | 约 189 GB |

最后一列只演示乘法量级，使用十进制 GB。原实验只同时启动了 8 个空闲实例。既不能把 runc 当成零成本，也不能据此外推一千个正在跑测试的 Python 进程。

另一个常见疑问是，为什么 [Firecracker 官方规范][fcspec]给出不超过 5 MiB 的内存开销，表里却有 73 MB？官方测的是指定小型配置下 **VMM 线程本身**的额外开销。宿主机可用内存的变化还会受到 Guest 内核、页缓存和用户进程影响。给一台 VM 配置的内存上限、当前实际使用量和 VMM 开销是三个不同的数。

### 6.2 30 秒的创建能力与 32 GB 的驻留能力

回到 [PicoVMs 图 13][pico]。研究者让每个环境运行空闲 Python，分别测量固定时间里能启动多少个，以及固定内存预算里能容纳多少个。

| 环境 | 30 秒内创建的实例数 | 32 GB 宿主内存可容纳的实例数 |
|---|---:|---:|
| Docker + runc | 约 1,300 | 约 2,400 |
| gVisor | 999 | 约 1,100 |
| 裸 Firecracker | 约 1,500 | 466 |
| Kata + Firecracker | 101 | 181 |
| Kata + QEMU | 173 | 142 |

*两列来自独立测试。原图用 k 缩写的数值已按千展开并取约数。这组实验与上节的 8 实例测试使用了不同环境和负载。*

看 Kata 的两行，QEMU 组在 30 秒内创建得更多，Firecracker 组在 32 GB 下容纳得更多。单个实例的冷启动延迟、批量启动吞吐量和长期驻留密度，三项指标可能各有不同的排序。

在这组内存预算下，gVisor、裸 Firecracker 和 Docker 能容纳的空闲实例数分别约为 Kata + QEMU 的 **7.7 倍、3.3 倍和 17 倍**。规划生产集群时，还要测一批沙箱真的跑过编译、解压或浏览器任务之后，重新空闲时能归还多少内存。

### 6.3 暂停、做快照和保持常驻有什么区别

**暂停**可以让进程停止执行，内存通常还留在机器上。**快照**把恢复状态所需的信息写下来，原实例停掉后有机会释放内存。恢复后，一些内存页可能要等首次访问时才真正读回。

在 [AgentConnect 的恢复实验][agent]中，一个进程分配并填充了 512 MiB 内存，每 50 ms 更新一次计数器。研究者用计数器恢复增长判断程序是否继续工作。

| 操作 | 暂停或保存耗时 | 恢复到计数器继续增长 |
|---|---:|---:|
| Firecracker 暂停后继续运行 | 0.9 ms | 约 30 ms |
| Firecracker 完整快照后在新进程加载 | 1.6 s | 约 70 ms，快照文件已在页缓存中 |
| gVisor 检查点与恢复 | 0.93 s | 约 110 ms |

测量“计数器再次变化”有采样误差，也没有验证外部连接是否还活着。做 Agent 平台时，可以再加一个更严格的终点，让恢复后的环境完整执行第一条真实工具命令，并验证结果。

## 7. 放回真实的 Agent 任务里看

微基准可以定位开销，实际任务会把计算、读写、启动进程和网络访问混合起来。[PicoVMs 图 10][pico]给出了一个有用的交叉验证。

这项研究覆盖 SWE-bench Verified、Aider Polyglot、Terminal-Bench 2、TUA-Bench、AppWorld 和 OSWorld Apps。每种环境分配一个 CPU，命令行任务运行参考解法，图形界面应用使用预设交互脚本。这样可以反复执行近似相同的系统操作，也排除了模型思考、探索和等待的时间。

| 运行环境 | 以 Kata + Firecracker 为基准的任务速度中位数 |
|---|---:|
| Docker + runc | 1.03 倍 |
| Kata + Firecracker | 1.00 倍 |
| Kata + QEMU | 低于 1.00 倍，原图未标出精确中位数 |
| gVisor | 0.75 倍 |

这里的数字表示**速度**，越大越快。0.75 倍速度相当于同样工作量需要约 `1 ÷ 0.75 = 1.33` 倍的时间。论文没有把裸 Firecracker 放进这张任务执行图里。

这也解释了为什么前面有些小文件操作相差几十倍，整项任务的差距却小得多。假设一次任务在 runc 上需要 10 秒，其中只有一次 0.03 秒的 `git status`。如果仅把这一步换成 0.84 秒，其余时间保持不变，总时间就变成 **10.81 秒**，增加 8.1%。这个算例只为说明各步骤在总时间中的权重，实际任务还要看重复次数，以及这些步骤能否并行。

## 8. 自己动手，给一个常驻沙箱做性能检查

### 第一步，先看看工作区挂在哪里

在 Linux 沙箱内进入一个已有的 Git 仓库根目录，运行下面的命令。需要安装 `git`、`findmnt` 和 `python3`。在各组中使用相同的仓库提交、工作区状态和 Git 版本。

```bash
git --version
git rev-parse --short HEAD
findmnt -T "$PWD" -o TARGET,SOURCE,FSTYPE,OPTIONS
git ls-files -z | tr -cd '\0' | wc -c
```

第三行查看工作区所在的挂载点。看到 `virtiofs` 可以继续追查宿主机共享了哪个目录。看到 `ext4` 说明这一层由 ext4 管理，底层可能仍是远程块存储。看到 `overlay` 则需要继续核对上下层目录。容器内部一般看不到完整的宿主机存储链路。

### 第二步，测一条热命令

下面的代码先运行 3 次预热，再测量 30 次。它保留启动 Git 进程的开销，丢弃终端输出，并通过 `--no-optional-locks` 避免 Git 为可选的索引刷新加锁写回。

```bash
python3 - <<'PY'
import statistics
import subprocess
import time

cmd = ["git", "--no-optional-locks", "status", "--porcelain=v1"]

def measure_ms():
    start = time.perf_counter_ns()
    subprocess.run(cmd, stdout=subprocess.DEVNULL, check=True)
    return (time.perf_counter_ns() - start) / 1_000_000

for _ in range(3):
    measure_ms()

samples = [measure_ms() for _ in range(30)]
print(f"样本数 {len(samples)}")
print(f"中位数 {statistics.median(samples):.2f} ms")
print(f"最慢一次 {max(samples):.2f} ms")
PY
```

这是一个方便排查的热缓存实验，命令参数和仓库都可能与公开实验不同。比较时重点看同一份脚本切换挂载方式后发生了什么。30 个样本可以初步看中位数，估计 P99 需要更多样本。

### 第三步，确认 Git 具体做了什么

在装有 `strace` 且允许跟踪自身子进程的 Linux 环境中，再单独执行一次。

```bash
strace -f -c -e trace=%file,getdents64 \
  git --no-optional-locks status --porcelain=v1 >/dev/null
```

`-f` 跟踪子进程，`-c` 汇总次数和时间。可以重点看 `newfstatat` 或 `statx` 等文件属性查询、`openat` 打开文件和 `getdents64` 读取目录项的调用次数。具体名称会因架构和软件版本而变化。

如果属性查询很多，值得用相同仓库对照 Guest 本地盘与共享目录。若查询很少，先检查 Git 文件系统监控和未跟踪文件缓存等配置。跟踪工具会改变时间，延迟用第二步测，第三步只用于解释。应用侧的调用次数也不能直接换算成宿主机上的 FUSE 请求次数。

有些沙箱会拒绝 `ptrace`，这时可以使用 [Git 自带的 Trace2][trace2]，无需变更沙箱权限。

```bash
GIT_TRACE2_PERF=1 git --no-optional-locks status --porcelain=v1 >/dev/null
```

Trace2 会把性能事件输出到标准错误。可以查看 `index`、`refresh`、`untracked` 等记录，分别了解读取索引、刷新文件状态和扫描未跟踪文件的时间。它显示的是 Git 内部各阶段，无法提供完整的系统调用计数。

### 第四步，把实验移到 DSH 插件加载场景

以 DSH 这类支持插件的工具运行环境为例。假设一个常驻沙箱要接收插件压缩包，校验版本，再解压并加载数千个 JavaScript 文件。沙箱重建后还要能恢复插件。可以把“需要持久保留的压缩包”和“当前会话反复读取的文件”分开处理。

**图 5　持久化插件包与临时工作目录的一种设计**

```mermaid
flowchart TD
    A["收到插件包"] --> B["校验来源、版本与内容摘要"]
    B --> C["持久卷保存已验证的包"]
    C --> D{"Guest 内有对应版本的缓存？"}
    D -->|命中| G["从本地目录加载插件"]
    D -->|未命中| E["读取压缩包并解压到临时目录"]
    E --> F["校验完成后切换到新目录"]
    F --> G
    G --> H["注册工具并执行首次调用"]
```

如果宿主机通过 FUSE 挂载 [JuiceFS][juicefs]，再用 virtio-fs 把目录共享给 Guest，一次缓存未命中的文件查询可能先到宿主机的共享服务，再到 JuiceFS 客户端。具体是否访问远端取决于缓存和请求类型。PVC 只是 Kubernetes 中的持久卷申请，实际文件系统和它在哪里挂载，需要单独核对。

可以用下面几组实验，逐步缩小问题范围。**这是建议的验证方案，表中没有预设性能结果。**

| 组别 | 工作目录 | 希望回答的问题 |
|---|---|---|
| A | runc 绑定宿主机本地 ext4 | 这个工作负载在共享宿主机内核时需要多久？ |
| B | Kata + QEMU，virtio-fs 共享本地 ext4 | 引入 VM 和共享目录后，整体增加多少耗时？ |
| C | 同 B，宿主侧目录改用 JuiceFS | 换成分布式文件系统后，冷、热缓存分别有何变化？ |
| D | 同一 Kata 环境，解压目录改为 Guest 内 tmpfs | 多花一次复制时间后，后续加载能节省多少时间？ |
| E | 同一 Kata 环境，工作区放在 Guest 的 virtio-blk + ext4 | 保留 VM 后端，改由 Guest 管理文件系统，结果如何？ |

要确认 D 组的 [tmpfs][tmpfs] 真正挂在 Guest 内部。宿主机的 tmpfs 如果又经 virtio-fs 共享进去，文件请求依然可能跨越 VM 边界。Guest tmpfs 需要计入内存预算，卸载后内容会丢失，适合保存可重建的缓存。缓存还应按租户及插件版本隔离，避免跨沙箱复用可写目录。

具体执行时，固定节点、资源配额、镜像、插件包和程序版本。每次只变更计划中的条件，交错运行各组，分别记录以下阶段。

1. **新建沙箱**。从平台收到请求到第一条命令返回，另记镜像是否已拉取。
2. **首次加载**。分别记录读取、校验、解压、模块导入、工具注册和第一次调用耗时。D 组要把复制时间计进去。
3. **后续调用**。分别测试在同一进程中复用已加载的模块，以及在同一沙箱中新建进程、重新导入模块。
4. **并发与容量**。在节点容量允许时，从单实例逐步增加到 10、100 路并发，记录吞吐量、错误率、CPU、峰值内存和空闲后的内存。每组报告样本数、P50、P95，样本充足再看 P99。

多个进程会重复加载同一批文件时，可以先算一笔账。假设把插件放进 Guest 临时目录额外花 600 ms，之后每次重新加载能省 80 ms，第 8 次加载时累计节省 640 ms，才覆盖第一次复制的成本。如果进程一直复用已导入的模块，后续一百次工具调用也可能只加载一次。**要数的是重新加载的次数。**

## 9. 为自己的工作负载选方案

先确定能否共享宿主机内核、节点是否提供 KVM、是否要求独立 Guest Linux，以及是否必须让宿主机实时访问工作区。这些约束会直接缩小可选范围。再用跟业务最接近的指标挑选。

| 场景 | 值得先测的方案 | 重点核对 |
|---|---|---|
| 可信内部服务，允许共享宿主内核 | runc | 用作启动、内存和吞吐量基线 |
| 节点没有 KVM，希望通过用户态内核隔离应用 | gVisor systrap | 真实依赖的系统调用兼容性、子进程和文件访问 |
| Kubernetes 多租户 Pod，需要独立 Guest 内核 | Kata + QEMU 或 Cloud Hypervisor | 卷挂载方式、首条命令和每个 Pod 的常驻开销 |
| 自建短任务或大批量 Rollout（并行采集任务轨迹）平台 | 直接管理 Firecracker，也对照已有的 Kata 后端 | 镜像准备、快照恢复后首条命令、批量启动和回收成本 |
| 编程助手反复安装依赖和扫描仓库 | 对照 Guest 块设备、共享目录与可重建缓存 | 解压、Git 操作和测试套件的完整耗时 |

回到开头的 `git status`。如果用户等的是进入工作区前的那几秒，先把调度、虚拟机引导和应用启动分段计时。如果工作区早已就绪，每次查状态还要等近一秒，先查挂载点和 Git 的目录扫描。**同样是“助手响应慢”，这两种情况值得做的第一个实验完全不同。**

## 原始实验与延伸阅读

### 论文和可复现实验

1. [PicoVMs: Agent Environments as Deterministic State Machines][pico]（2026 年 12 月，arXiv 预印本） · [论文 PDF][picopdf]。本文采用该题名版本的图 10、12、13，分别对应任务速度、一次性命令和空闲实例密度。
2. [Agent sandboxes, benchmarked: process sandboxes, gVisor, and microVMs][agent]（2026 年 12 月 20 日） · [GitHub 实验脚本与原始数据][repo]。仓库中查看 `agent-sandbox-benchmarks/` 目录。复现整套实验前请先阅读环境准备说明，安装过程会更改测试机的软件配置。
3. [RunR 开源项目][runr]（2026 年 10 至 11 月的测试）。查看 README 中的 *Measured cold starts*，分别列出 Knative 和 Sandbox API 的计时条件。
4. [Comparative Performance Study of Lightweight Hypervisors Used in Container Environment][closer]（CLOSER 2021） · [论文 PDF][closerpdf]。图 11 给出单线程 CPU 数据，表 1 列出软件版本。
5. [Security-Performance Trade-offs of Kubernetes Container Runtimes][mascots]（MASCOTS 2020）。在 Kubernetes 中比较 runc、gVisor 和 Kata，涉及 TeaStore、Redis、Spark。该论文没有完成 Firecracker 组的评测。

### 官方文档和排查工具

- [runc 与 OCI 容器运行时][runc] · [Kubernetes RuntimeClass][runtimeclass]
- [gVisor Performance Guide][gperf] · [Platform Guide][gplatform] · [Directfs 的工作方式][directfs]
- [Kata Containers 快速入门与架构][kata] · [Kata 支持的虚拟机后端][kvmms]
- [Firecracker 设计文档][fcdesign] · [官方性能规范与测试条件][fcspec]
- [Linux virtio-fs][virtiofs] · [Linux tmpfs][tmpfs] · [JuiceFS 技术架构][juicefs]
- [git status][gitstatus] · [Git Trace2][trace2] · [strace 手册][strace]

[pico]: https://arxiv.org/abs/2612.16603
[picopdf]: https://arxiv.org/pdf/2612.16603v1
[agent]: https://www.agentconnect.md/blog/agent-sandbox-microvm-benchmarks/
[repo]: https://github.com/agentconnect-md/agent-studies
[runr]: https://github.com/BRF-Tech/runr
[closer]: https://sdlab.naist.jp/en/project/virtualization-performance/
[closerpdf]: https://pdfs.semanticscholar.org/c4bf/bc08a9f022f5001f1b6fd25fedf5a270013e.pdf
[mascots]: https://cristian.kleinlabs.eu/publications/mascots2020_container_runtime_security.pdf
[runc]: https://github.com/opencontainers/runc
[runtimeclass]: https://kubernetes.io/docs/concepts/containers/runtime-class/
[gperf]: https://gvisor.dev/docs/architecture_guide/performance/
[gplatform]: https://gvisor.dev/docs/architecture_guide/platforms/
[directfs]: https://gvisor.dev/blog/2023/06/27/directfs/
[kata]: https://github.com/kata-containers/kata-containers/blob/main/docs/quick-start-guide.md
[kvmms]: https://github.com/kata-containers/kata-containers/blob/main/docs/hypervisors.md
[fcdesign]: https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md
[fcspec]: https://github.com/firecracker-microvm/firecracker/blob/main/SPECIFICATION.md
[virtiofs]: https://docs.kernel.org/filesystems/virtiofs.html
[tmpfs]: https://docs.kernel.org/filesystems/tmpfs.html
[juicefs]: https://juicefs.com/docs/zh/community/architecture/
[gitstatus]: https://git-scm.com/docs/git-status
[trace2]: https://git-scm.com/docs/api-trace2
[strace]: https://man7.org/linux/man-pages/man1/strace.1.html
