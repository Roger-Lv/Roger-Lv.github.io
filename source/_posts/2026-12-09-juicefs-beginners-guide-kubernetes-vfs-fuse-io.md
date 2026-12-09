---
title: "从 Pod 中的目录到对象存储：JuiceFS 初学者技术指南"
date: 2026-12-09 17:32:07
categories: AI Infra
tags: [JuiceFS, Kubernetes, 存储]
description: "从 Pod 中的 /data 开始，沿一次读写追踪 Kubernetes CSI、Linux VFS、FUSE、JuiceFS 缓存与数据提交。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
manuscript_numbered_toc: true
manuscript_reference_list: true
---
# 从 Pod 中的目录到对象存储：JuiceFS 初学者技术指南

> 从 Kubernetes CSI、Linux 挂载机制讲起，沿着一次文件读取和写入，理解 VFS、FUSE、JuiceFS Client、缓存与数据提交。
>
> **适用范围：** Linux、JuiceFS 社区版、Kubernetes 常见 Mount Pod 模式。写入主线采用未开启 JuiceFS `--writeback`、未开启 FUSE `-o writeback_cache` 的普通写入配置。
>
> **源码核对日期：** 2026 年 12 月 9 日。文末使用固定提交链接，避免分支更新后找不到对应实现。
>
> **阅读建议：** 第一次读第 1—8 节建立整体认识；第二次读第 9—14 节理解 Reader、Writer 和同步；最后用第 15—18 节的场景、命令与问题检验理解。文中的 Mermaid 图需要 Markdown 阅读器支持 Mermaid 渲染。

## 目录

1. [从一个普通目录开始](#1-从一个普通目录开始)
2. [Kubernetes 中有哪些 JuiceFS 组件](#2-kubernetes-中有哪些-juicefs-组件)
3. [一个 PVC 怎样变成容器里的目录](#3-一个-pvc-怎样变成容器里的目录)
4. [Mount Pod 为什么能把挂载交给业务 Pod](#4-mount-pod-为什么能把挂载交给业务-pod)
5. [必须分清的两个 VFS 和两端 FUSE](#5-必须分清的两个-vfs-和两端-fuse)
6. [打开一个文件时内核在管理什么](#6-打开一个文件时内核在管理什么)
7. [Chunk、Slice、Block 怎样描述一个文件](#7-chunksliceblock-怎样描述一个文件)
8. [一次读取从应用走到对象存储](#8-一次读取从应用走到对象存储)
9. [沿源码认识 JuiceFS Reader](#9-沿源码认识-juicefs-reader)
10. [一次写入有几个不同的完成时刻](#10-一次写入有几个不同的完成时刻)
11. [沿源码认识 JuiceFS Writer](#11-沿源码认识-juicefs-writer)
12. [三个 flush 与 fsync、close 的区别](#12-三个-flush-与-fsyncclose-的区别)
13. [两种 writeback 改变了哪一段](#13-两种-writeback-改变了哪一段)
14. [覆盖写、一致性与故障如何联系起来](#14-覆盖写一致性与故障如何联系起来)
15. [放进 AI 训练场景分析性能和可靠性](#15-放进-ai-训练场景分析性能和可靠性)
16. [用一组观察命令把概念对应到现场](#16-用一组观察命令把概念对应到现场)
17. [常见误区与核心概念速查](#17-常见误区与核心概念速查)
18. [理解自测与源码阅读路线](#18-理解自测与源码阅读路线)
19. [参考资料与源码版本](#19-参考资料与源码版本)

---

## 1. 从一个普通目录开始

假设一个训练程序这样读取数据：

```python
with open("/data/train.bin", "rb") as f:
    sample = f.read(4096)
```

应用只看见一个路径，以及熟悉的文件接口。它没有调用对象存储 SDK，也没有直接查询 Redis。

如果 `/data` 是 JuiceFS 提供的目录，背后主要有三类参与者：

| 参与者 | 保存或处理什么 |
|---|---|
| JuiceFS Client | 处理文件操作，管理读写状态和缓存，访问后端服务 |
| 元数据引擎 | 目录和文件属性，以及文件范围到数据片段的映射等 |
| 对象存储 | 文件实际内容对应的数据块 |

JuiceFS 将文件元数据与数据内容分开管理，客户端同时与两类后端交互。元数据服务负责帮助定位数据，文件内容通常由客户端直接从对象存储获取，不需要先由元数据服务转发。[^architecture]

### 1.1 先区分两个问题

学习这套系统时，最容易把两件不同的事情画在同一条调用链里：

- **存储怎样交给应用使用？** 这是 Kubernetes、CSI 和 Linux 挂载机制要解决的问题。
- **应用已经拿到目录，读写怎样完成？** 这是 Linux VFS、FUSE 和 JuiceFS Client 要解决的问题。

前者是挂载管理流程，后者是文件数据路径。

```mermaid
flowchart TB
    K["Kubernetes 与 CSI"]
    A["应用程序"]
    L["Linux 文件系统接口"]
    C["JuiceFS Client"]
    M["元数据引擎"]
    O["对象存储"]

    K -.->|"创建和维护挂载"| C
    A -->|"文件操作"| L
    L -->|"需要客户端处理的请求"| C
    C -->|"属性与数据布局"| M
    C -->|"文件数据块"| O
```

图中的虚线表示管理关系，实线表示文件操作相关的交互。CSI Controller 不需要成为每一次文件读取的中转站。

### 1.2 容器和客户端都运行在节点上

在常见 Mount Pod 模式下，训练进程在业务 Pod 里，JuiceFS Client 在独立 Mount Pod 里。它们是不同进程，但同一节点上的普通 Linux 容器使用该节点的 Linux 内核。

因此，一次读请求可能经历“训练进程用户态 → 节点内核 → JuiceFS Client 用户态”。最后这个用户态属于另一个进程，不能理解为训练程序直接执行了 JuiceFS 的 Go 方法。

---

## 2. Kubernetes 中有哪些 JuiceFS 组件

### 2.1 先认清几个 Kubernetes 对象

| 名称 | 初学者可以怎样理解 |
|---|---|
| StorageClass | 描述如何提供存储的配置模板 |
| PV，PersistentVolume | Kubernetes 对某个存储卷的表示 |
| PVC，PersistentVolumeClaim | 应用申请使用存储的声明 |
| Secret | 保存访问相关配置或凭据的 Kubernetes 对象 |
| Pod 的 `volumes` | 声明 Pod 使用哪些卷 |
| 容器的 `volumeMounts` | 指定卷在容器中呈现在哪个路径 |

PVC 本身不是一个磁盘目录，PV 也不是一个进程。它们是 Kubernetes API 中的资源对象；要使容器真的能够访问存储，还需要节点上的挂载工作。[^k8s-pv]

### 2.2 CSI Controller

CSI 是 Container Storage Interface，即容器存储接口规范。JuiceFS 通过实现这套接口与 Kubernetes 存储管理衔接。

Controller 侧主要参与动态供给和卷生命周期管理。常见官方部署使用 StatefulSet，但它仍然是一个 Kubernetes 工作负载，不能把它画成 API Server 进程里的子模块。

对于动态创建的卷，JuiceFS 通常为 PV 准备文件系统中的一个子目录，而不是每个 PVC 都新建一个对象存储桶或重新格式化一个文件系统。[^csi-intro]

### 2.3 CSI Node Plugin

Node Plugin 通常以 DaemonSet 部署到需要提供存储接入的节点上。Kubelet 通过 CSI 接口请求它准备并发布卷。

在 Mount Pod 模式下，Node Plugin 协调客户端挂载、管理 Mount Pod，并完成到 Kubelet 目标路径的绑定。这里的“管理客户端”，与“替客户端处理每次文件读写”是不同职责。[^csi-node]

### 2.4 Mount Pod 与 JuiceFS Client

Mount Pod 是运行 JuiceFS Client 的容器环境。Client 是实际处理文件系统操作的程序。

默认复用关系可以先这样理解：**同一节点上，多个业务 Pod 使用同一 PV，通常可以复用同一个 Mount Pod。** 跨节点则各自需要本节点的挂载实例。

更宽范围的复用与版本、配置和挂载参数有关，不能把“一 PVC 永远对应一个 Mount Pod”或“一节点永远只有一个 Client”当作固定规则。[^csi-resource]

### 2.5 CSI 辅助容器与客户端 Sidecar 不要混淆

CSI 工作负载中常见这些辅助组件：

| 组件 | 职责 |
|---|---|
| `csi-provisioner` | 在采用标准 external provisioner 的配置下，衔接 PVC 变化与 CSI 卷创建接口 |
| `node-driver-registrar` | 帮助 Node Plugin 向 Kubelet 注册 |
| `liveness-probe` | 配合插件健康检查 |
| 其他辅助组件 | 例如扩容相关组件，取决于部署方式 |

具体容器组合会变化，部分安装方式使用 JuiceFS 自有 provisioner。当前核对的官方部署声明 `attachRequired: false`，所以不应把块设备 Attach 或 `csi-attacher` 当成 JuiceFS 的必经环节。[^csi-deploy][^csi-config]

还有另一种“Sidecar 模式”：把 **JuiceFS Client** 注入业务 Pod。这与上表中的 CSI 辅助容器不是同一个概念。

| 挂载模式 | Client 在哪里 | 生命周期与复用特点 |
|---|---|---|
| Mount Pod | 独立 Pod | 与业务容器分离，可按条件复用 |
| Sidecar | 业务 Pod 内的辅助容器 | 跟随业务 Pod，不采用跨业务 Pod 共享一个 Mount Pod 的方式 |
| 进程挂载 | CSI Node 容器内的进程 | 多个客户端与 Node 组件共享容器资源环境 |

Sidecar 模式不复用一个客户端，并不意味着不同客户端不能访问同一文件系统中的数据。[^csi-intro]

---

## 3. 一个 PVC 怎样变成容器里的目录

### 3.1 静态供给与动态供给

**静态供给：** 管理员先创建 PV，指向已有 JuiceFS 文件系统的根目录或指定子目录，再由 PVC 绑定使用。

**动态供给：** 管理员先提供 StorageClass，用户创建 PVC，provisioner 按配置准备 PV 和相应卷目录。

无论哪种方式，应用最后都通过 PVC 引用卷。动态供给减少的是手工准备 PV 的工作，不改变应用使用文件路径的方式。[^csi-intro]

### 3.2 动态供给之后的挂载过程

可以把常见流程拆成两段：

| 阶段 | 主要动作 | 得到什么 |
|---|---|---|
| 卷准备 | PVC 触发 provisioner；准备 PV 和对应目录；完成绑定 | PVC 进入 Bound 状态 |
| 节点接入 | Pod 调度后，Kubelet 请求 Node Plugin；创建或复用 Mount Pod；发布卷 | 容器获得可访问的挂载路径 |

**PVC Bound 不代表文件系统已经在某台节点上挂好。** 它首先表示存储声明与 PV 建立了绑定关系；节点上的接入通常还要结合使用它的 Pod 进行。[^k8s-pv][^csi-node]

如果 StorageClass 使用 `WaitForFirstConsumer` 等延迟绑定配置，部分卷准备和绑定会等到消费者 Pod 参与调度后发生。上表是职责划分，不是所有配置都遵循的资源创建时间顺序。[^k8s-sc]

### 3.3 重要边界：Stage 是可选能力

CSI 规范中有两个容易被同时介绍的接口：

- `NodeStageVolume`：在驱动支持时，执行节点级的准备。
- `NodePublishVolume`：将卷发布到给定目标路径。

但不能由此得出“所有 CSI 驱动都先 Stage 再 Publish”。

**本文核对的 JuiceFS CSI 源码中，`NodeStageVolume` 返回未实现，主要挂载工作在 `NodePublishVolume` 完成。** 主干包括准备或复用挂载、确定卷目录，再调用 `BindTarget` 绑定到 Kubelet 给出的 target path。[^csi-node]

### 3.4 把责任对应到节点上

```mermaid
flowchart TB
    K["Kubelet"]
    N["CSI Node Plugin"]
    P["Mount Pod 中的 Client"]
    H["节点可见的 JuiceFS 挂载"]
    T["Kubelet 的卷目标路径"]
    R["Kubelet 与容器运行时"]
    A["业务容器中的 /data"]

    K -->|"NodePublishVolume"| N
    N -->|"创建或复用"| P
    P -->|"建立并传播挂载"| H
    H -->|"CSI Node 执行 bind"| T
    T --> R
    R -->|"按 volumeMounts 呈现"| A
```

图中省略了锁、引用计数和错误重试。关键是保留中间的 Kubelet 目标路径：不应直接把这一过程描述为“训练容器凭空看到了另一个 Pod 的目录”。[^csi-node][^csi-builder]

---

## 4. Mount Pod 为什么能把挂载交给业务 Pod

这一节只讨论 Linux 的挂载可见性。

### 4.1 Mount Namespace 隔离的是挂载视图

进程访问的路径与它所在的 Mount Namespace 有关。不同 Mount Namespace 可以拥有不同的挂载树；一个 Namespace 也可以由多个进程共享。

所以，两个容器都存在 `/data`，并不意味着它们的 `/data` 指向相同内容。同处一台节点，也不意味着一个容器新建的挂载会自动出现在另一个容器里。[^mount-ns]

### 4.2 HostPath 提供宿主机路径映射

假设 Mount Pod 将宿主机的一个挂载基础目录映射到容器内：

| 宿主机路径，示意 | Mount Pod 内路径，示意 |
|---|---|
| `/host/juicefs-mounts` | `/mount-base` |

这样，两边可以访问映射到同一底层目录的内容。

但是，**能看见同一目录中的普通文件，不等于能自动看见另一个 Namespace 后来在其中建立的新挂载。** 目录内容共享和挂载事件传播，是两件事。[^k8s-volumes]

### 4.3 Mount Propagation 传播的是挂载事件

Linux 的相关传播属性可以概括为：

| 属性 | 挂载事件传播关系 |
|---|---|
| private | 不接收或向其他挂载传播 |
| shared | 同一 peer group 内共享挂载事件 |
| slave | 接收上游事件，不向上游反向传播 |

Kubernetes 用 `mountPropagation` 配置相关行为：

| Kubernetes 配置 | 理解方式 |
|---|---|
| `None` | 不建立期望的额外传播关系，通常对应 private 语义 |
| `HostToContainer` | 容器可以接收宿主机侧后续出现的挂载 |
| `Bidirectional` | 容器侧的挂载事件也可以向宿主机侧传播 |

具体能否传播还依赖实际挂载树和运行时设置。JuiceFS Mount Pod 的构造代码在相应路径上使用双向传播，让客户端新建立的挂载可以被节点侧使用。[^shared-subtree][^k8s-volumes][^csi-builder]

传播的是“这里新增或移除了一个挂载”，不是把 JuiceFS 文件复制到宿主机。`Bidirectional` 涉及特权权限，应由可信存储组件按部署要求配置。

### 4.4 Bind Mount 提供已有目录的另一个访问位置

Bind Mount 可以让已有目录或挂载内容在另一个路径访问。它不复制文件，也不启动新的 JuiceFS Client。

因此，整个协作关系是：

1. HostPath 把相关宿主机路径提供给 Mount Pod。
2. Client 在其中建立 FUSE 挂载。
3. 挂载传播让节点侧看见该挂载。
4. CSI Node 把需要的卷目录绑定到 Kubelet 目标路径。
5. 容器运行时将这个卷呈现在业务容器的 `/data`。

这五步改变的是访问关系。文件数据仍由 JuiceFS Client 按需读取。[^shared-subtree][^csi-node]

---

## 5. 必须分清的两个 VFS 和两端 FUSE

“VFS 在 FUSE 前面”与“FUSE 调用 VFS”都可能出现在正确描述中，前提是说明具体指谁。

### 5.1 四个名称的边界

| 名称 | 所在位置 | 主要职责 |
|---|---|---|
| Linux VFS | Linux 内核 | 提供统一文件系统接口，分派具体文件操作 |
| 内核 FUSE | Linux 内核 | 将需要用户态处理的文件操作转换为 FUSE 请求 |
| go-fuse 与 JuiceFS `pkg/fuse` | JuiceFS Client 进程 | 接收和适配 FUSE 请求 |
| JuiceFS `pkg/vfs` | JuiceFS Client 进程 | 实现 JuiceFS 文件操作，协调 Reader、Writer 和元数据 |

Linux VFS 与 JuiceFS VFS 是两套不同的实现。JuiceFS 采用 go-fuse 接入 FUSE，不能把它的 Go 包误认为 Linux 内核模块。[^linux-vfs][^fuse-overview][^jfs-internals]

### 5.2 完整边界图

```mermaid
flowchart TB
    subgraph APP["用户态：应用进程"]
        A["open、read、write"]
    end

    subgraph KERNEL["内核态：Linux"]
        V["Linux VFS"]
        E["ext4 等文件系统"]
        F["内核 FUSE"]
        V -->|"ext4 挂载上的文件"| E
        V -->|"FUSE 挂载上的文件"| F
    end

    subgraph CLIENT["用户态：JuiceFS Client"]
        G["go-fuse 与 pkg/fuse"]
        J["JuiceFS VFS：pkg/vfs"]
        B["元数据与文件数据处理"]
        G --> J
        J --> B
    end

    A -->|"系统调用"| V
    F -->|"/dev/fuse 请求与响应"| G
```

因此，请求方向应写成：

**Linux VFS → 内核 FUSE → 用户态 FUSE 接入 → JuiceFS VFS。**

### 5.3 `/dev/fuse` 是通信入口

`/dev/fuse` 是字符设备接口，不是保存 JuiceFS 文件内容的位置。用户态文件系统通过对应连接获取请求并返回结果。

内核也不是直接跨地址空间调用 JuiceFS 的 Go 方法。跨越内核与用户态的部分是请求/响应通信；进入 Client 后，才是它内部的方法调用。[^fuse-overview]

例如，在 JuiceFS 的 FUSE 读取适配代码中，可以看到：

```go
n, err := fs.v.Read(ctx, Ino(in.NodeId), buf, in.Offset, in.Fh)
```

这里的 `fs.v` 是 JuiceFS 的 VFS 对象。它没有把请求“重新送回 Linux VFS”。[^fuse-source]

---

## 6. 打开一个文件时内核在管理什么

理解几个内核对象，可以避免把文件名、文件身份和打开状态混成一件事。

| 概念 | 含义 |
|---|---|
| inode | 文件对象的身份与属性；文件名不等于 inode |
| dentry | 路径名称到文件对象的目录项关系，也参与路径查找缓存 |
| `struct file` | 打开文件的内核状态，关联文件操作与访问状态 |
| `super_block` | 文件系统实例的整体信息 |
| fd | 当前进程文件描述符表中的索引 |
| FUSE `fh` | 用户态文件系统为打开实例关联的句柄标识 |

这些概念属于不同层次，数字值即使偶然相同，也不能互换。一个文件系统实例还可以有多个挂载视图；Bind Mount 不意味着新建了另一个完整文件系统实例。[^linux-vfs][^linux-open][^fuse-lowlevel]

### 6.1 同一个文件可以有多个打开实例

假设分别执行：

```python
f1 = open("/data/train.bin", "rb")
f2 = open("/data/train.bin", "rb")
```

这两次独立打开通常有各自的打开状态和当前位置。

但 `dup()` 或继承文件描述符的情形可能共享同一个打开文件描述，从而共享偏移。不能把“两个 fd”直接等同于“两个完全独立的打开实例”。[^linux-open]

FUSE READ 请求还会单独携带读取偏移。因此，看到 `fh` 时应理解为打开实例的关联标识，不必假设文件当前位置必然保存在 JuiceFS 的这个标识内部。

### 6.2 `open()` 成功不等于内容已经读完

打开阶段需要解析路径、检查相关条件、建立访问状态。读取文件内容是后续操作。

同时，Python 文件对象可能带有自己的缓冲。一次 `f.read(4096)` 与一次内核 `read`、一次 FUSE READ、一次对象存储 GET，都不保证一一对应。[^linux-open][^python-io]

---

## 7. Chunk、Slice、Block 怎样描述一个文件

JuiceFS 提供普通文件接口，但对象存储中通常保存的是内部数据块，而不是与用户文件名一一对应的完整对象。

### 7.1 三个概念分别解决什么问题

| 概念 | 作用 | 大小特点 |
|---|---|---|
| Chunk | 划分文件逻辑偏移空间，便于定位 | 本文核对实现的逻辑跨度为 64 MiB |
| Slice | 描述写入形成的数据及其在 Chunk 中的引用范围 | 长度可变，不能简单理解为固定大小对象 |
| Block | 实际对象数据和本地块缓存的存储单位 | 默认最大逻辑块大小为 4 MiB，尾块等可以更小；对象实际字节数还受压缩、加密影响 |

Chunk 与 Slice 主要服务于逻辑组织；Block 才对应对象存储中的实际数据单元。Slice 在文件中的引用还可能只使用其部分数据。[^architecture][^meta-source]

### 7.2 用偏移计算 Chunk

读取文件的 100 MiB 位置时：

```python
chunk_size = 64 * 1024 * 1024
offset = 100 * 1024 * 1024

chunk_index = offset // chunk_size       # 1
offset_in_chunk = offset % chunk_size    # 36 MiB
```

这是零起始编号：Chunk 0 覆盖前 64 MiB，100 MiB 位于 Chunk 1 的内部。

元数据随后帮助确定该范围由哪些 Slice 提供，客户端再定位相应 Block。这个过程不要求下载整个文件。

### 7.3 Slice 可能重叠

假设某个文件前 8 MiB 原来由 Slice A 提供，现在覆盖写 1 MiB 位置开始的 4 KiB，产生了新的 Slice B。

逻辑视图可以是：

| 文件范围 | 有效数据来源 |
|---|---|
| 0 到 1 MiB | A |
| 1 MiB 到 1 MiB + 4 KiB | B |
| 1 MiB + 4 KiB 到 8 MiB | A |

这是教学示意。它说明 Slice 不是“把文件整齐切成永不重叠的小格子”；读取时需要依据有效映射组合出文件内容。[^architecture]

### 7.4 读 4 KiB 不代表网络恰好传输 4 KiB

实际取数可能受 Block 大小、范围读取、压缩、缓存和预取影响。某些请求可以按范围获取，某些路径可能读取整块或预取更多数据。

可以确定的是：客户端能够定位所需部分，通常不必因为读取一个小范围就下载整个大文件；不能再进一步武断推导“每次固定下载 4 MiB”。[^chunk-source]

---

## 8. 一次读取从应用走到对象存储

考虑：

```python
with open("/data/train.bin", "rb") as f:
    f.seek(100 * 1024 * 1024)
    sample = f.read(4096)
```

理解它时，需要分别追踪：**请求走到哪一层、数据布局怎样定位、哪一层缓存能够满足请求。**

### 8.1 缓存不是一个统一盒子

| 缓存或缓冲 | 在哪里 | 主要保存什么 |
|---|---|---|
| Python 文件缓冲 | 业务进程 | 文件对象预先读取或尚未消费的字节 |
| Linux Page Cache | 节点内核 | 文件数据页 |
| JuiceFS 文件读取缓冲 | Client 内存 | 正在读取或已准备好的文件范围 |
| JuiceFS 元数据缓存 | 内核或 Client，视缓存类型而定 | 属性、名称查询或布局相关信息 |
| JuiceFS 本地块缓存 | Client 配置的本地缓存介质 | 已定位的数据块 |

缓存位置不同，命中效果也不同。Python 缓冲命中可能不需要系统调用；Page Cache 满足读取时可以避免用户态 FUSE 往返；本地块缓存命中则主要减少对象存储访问。[^python-io][^fuse-io][^cache-doc]

**“避免用户态 FUSE 往返”比“完全不经过 FUSE”更准确。** 内核仍可能通过 FUSE 文件操作入口处理请求，再由缓存满足。

### 8.2 一个需要访问 Client 的读取请求

下面重点画客户端内部的决策：

```mermaid
flowchart TB
    Q["JuiceFS 收到读取请求"]
    B{"文件读取缓冲已有就绪数据？"}
    R["返回所需字节"]
    L["取得 Chunk 的有效 Slice 布局"]
    I["定位 Slice 与 Block"]
    C{"本地块缓存命中？"}
    D["读取缓存数据"]
    O["从对象存储获取数据"]
    F["完成读取任务"]

    Q --> B
    B -->|"是"| R
    B -->|"否"| L
    L --> I
    I --> C
    C -->|"是"| D
    C -->|"否"| O
    D --> F
    O --> F
    F --> R
```

这里有一个顺序细节：**新任务通常需要先知道数据布局，才能知道要查哪一个本地数据块。** 不能笼统地写成“先检查块缓存，未命中才查询文件布局”。

“取得布局”也不一定意味着发出远端元数据请求，因为元数据接口内部可能利用缓存。[^reader-source][^chunk-source]

### 8.3 元数据缓存和数据缓存解决不同问题

假设已经知道文件某段数据对应 Block X：

- 元数据缓存帮助减少“这个文件范围对应谁”的重复查询。
- 数据缓存帮助减少“把 X 的内容取回来”的重复下载。

二者缺一项时，代价也不同。一个文件内容很小，仍可能因为频繁路径查找、打开、属性访问而消耗大量元数据操作。

---

## 9. 沿源码认识 JuiceFS Reader

这一节是源码导航，不要求一次记住所有函数。

### 9.1 请求接入与异步读取的分界

| 代码位置 | 关注点 |
|---|---|
| `pkg/fuse/fuse.go` | `fileSystem.Read` 适配 FUSE 请求 |
| `pkg/vfs/vfs.go` | JuiceFS `VFS.Read` 查找句柄，协调读写状态 |
| `pkg/vfs/reader.go` | `fileReader.Read` 准备或复用读取任务，并等待结果 |
| 同上 | `sliceReader.run` 获取布局并执行后台读取 |
| 同上 | `dataReader.Read/readSlice` 按有效片段组织数据读取 |
| `pkg/chunk/cached_store.go` | 通过缓存或对象存储取得相应块 |
| `pkg/object` | 对接具体对象存储后端 |

这条路线中包含后台任务和等待关系，不是所有函数都在同一调用栈上逐个同步执行。[^fuse-source][^vfs-source][^reader-source][^chunk-source]

### 9.2 三个 Reader 名称的区别

| 名称 | 更准确的理解 |
|---|---|
| `dataReader` | 管理文件读取实例与相关失效操作 |
| `fileReader` | 保存某个文件读取实例的状态 |
| `sliceReader` | 管理某段文件范围的异步读取任务和缓冲 |

两个特别容易误读的地方：

**第一，`sliceReader` 不等于元数据中的一个 Slice。** 一个读取任务取得布局后，可能需要组合多个有效 Slice 的内容。

**第二，inode 映射不等于每个 inode 只有一个 Reader。** 在本文固定版本中，`dataReader.Open` 会创建新的 `fileReader`，并将同 inode 的实例串联管理。不同打开实例可以有各自的读取状态，客户端再统一处理长度变化和失效。[^reader-source]

### 9.3 为什么需要等待、通知和引用计数

用一个独立于具体状态名的教学场景理解：

1. 请求 A 需要某个范围，客户端开始后台读取。
2. 数据还没有到达，A 必须等待。
3. 适用范围内的后续请求可以利用已准备或正在准备的数据。
4. 后台任务完成后，通知等待者。
5. 如果文件更新或任务取消，旧数据可能需要失效、重读或释放。

因此 Reader 需要同时管理“数据在哪”和“任务进行到哪”。源码中的状态、条件变量和引用关系都服务于这些问题，而不是装饰性的复杂度。

### 9.4 预读是带预算的预测

顺序读取一个文件时，客户端可以提前准备后续范围，减少应用真正请求数据时的等待。预读效果取决于预测是否命中以及缓冲、带宽和并发预算。

可以用排队取资料类比：提前取下一份有助于减少等待；一次取太多、最后并没有使用，则占用了空间和传输资源。

阅读源码时，先看“什么时候创建任务、谁等待它、什么时候释放”，再看各个阈值，更容易理解预读设计。[^io-workflow][^reader-source]

---

## 10. 一次写入有几个不同的完成时刻

写入的核心问题是“完成到哪一层”。

### 10.1 四个阶段

| 阶段 | 数据状态 | 还不能推出什么 |
|---|---|---|
| Python 接收写入 | 数据可能仍在业务进程的缓冲区 | 不能证明已经发生系统调用 |
| Client 接收写入 | 数据进入文件系统写入处理，可能仍在 Client 内存 | 不能证明已完成远端提交 |
| 数据块上传成功 | 对象存储中已存在相应数据 | 不能证明文件数据映射已提交 |
| 对应映射提交完成 | 文件布局建立了对这批数据的引用 | 不能证明整个多文件 checkpoint 都完整 |

普通 `write` 的成功返回，与同步完成的保证并不相同；写入错误也可能在后续同步或关闭时才报告。[^python-io][^linux-write]

### 10.2 一段示例代码

```python
import os

# 教学示例：使用专门的测试路径；/data 应已挂载 JuiceFS。
with open("/data/checkpoint-demo.bin", "wb") as f:
    f.write(b"example checkpoint data")
    f.flush()
    os.fsync(f.fileno())
```

这段代码分别执行：

1. 将字节交给 Python 文件对象。
2. 排空 Python 写缓冲。
3. 请求底层文件系统同步。
4. 正常退出 `with` 时关闭文件。

它演示单文件同步边界。实际训练 checkpoint 的序列化、分片和全局完成判断，需要由训练框架另外组织。[^python-os]

### 10.3 为什么不能跳过 Python 的 flush

如果字节仍在 Python 私有缓冲区，操作系统还没有收到它们。直接对 fd 执行 `fsync`，不能让系统同步它尚未接收的数据。

因此，对这种带缓冲的 Python 文件对象，先 `f.flush()` 再 `os.fsync(f.fileno())` 是两个各有职责的动作。[^python-os]

---

## 11. 沿源码认识 JuiceFS Writer

### 11.1 先接收，再逐步完成

在 JuiceFS VFS 层，普通文件写入最终交给句柄中的 Writer：

```go
err = h.writer.Write(ctx, off, buf)
```

VFS 入口负责句柄和范围检查、并发协调等工作。Writer 再根据文件偏移组织数据。[^vfs-source]

| 内部对象 | 主要范围 |
|---|---|
| `dataWriter` | 管理客户端中的文件 Writer |
| `fileWriter` | 管理文件写入状态 |
| `chunkWriter` | 管理某个 Chunk 的待提交 Slice |
| `sliceWriter` | 管理一段数据的写入和完成状态 |

写入跨 Chunk 边界时会拆分；符合条件时可以利用已有可写 Slice。数据积累后可能开始上传，不能假设关闭前完全没有网络 I/O。[^writer-source]

### 11.2 默认模式先上传，再提交对应映射

默认情况下，一段数据完成上传后，客户端才提交它在文件中的映射。

注意这里限定的是**本次文件内容的数据映射**。创建文件、分配 inode 或申请 Slice ID 等元数据操作，可能更早已经发生。不能把“先数据后元数据”解释成任何元数据操作都必须排在所有上传之后。[^writer-source][^cache-doc]

### 11.3 完成数据与提交映射是协作任务

在本文固定版本中：

- `sliceWriter.flushData` 调用下层 Writer 的 `Finish`。
- `chunkWriter.commitThread` 等待数据处理完成并检查错误。
- 满足提交条件后，调用元数据写入接口。
- 文件级 `Flush` 推动待处理任务，并等待对应完成状态。

这里的线程式命名表示后台执行逻辑，不能据此推断它固定占用一个独立操作系统线程。上传与提交之间也不能画成毫无异步边界的同步函数链。[^writer-source]

```mermaid
sequenceDiagram
    participant A as 应用
    participant C as JuiceFS Client
    participant O as 对象存储
    participant M as 元数据服务

    A->>C: 写入字节
    C->>C: 接收与缓冲
    C-->>A: 普通写请求完成
    Note over C,O: 后台可提前开始上传
    A->>C: 请求文件同步
    C->>O: 完成待处理数据上传
    O-->>C: 上传确认
    C->>M: 提交对应数据映射
    M-->>C: 提交结果
    C-->>A: 返回同步结果
```

图中采用默认模式，并省略 VFS/FUSE 传输细节。大文件会多次执行相关工作，不是整个文件只有一次上传和一次事务。

### 11.4 缓冲为什么既能提速又会造成等待

下面是一个假设的算例：

- 应用持续产生 2 GiB/s 写入。
- 后端持续处理能力只有 500 MiB/s。
- 最初一段时间，空闲缓冲吸收了速度差。

缓冲容量有限，所以这种差值不能永久维持。随后应用必然减速、等待或者遇到错误。源码也有缓冲压力和待处理数量相关的控制逻辑。[^writer-source]

因此，评价写入吞吐时，应同时观察持续写入和同步收尾，不能仅测“把字节交给缓冲区”的速度。

---

## 12. 三个 flush 与 fsync、close 的区别

### 12.1 三个 flush 分属不同层

| 名称 | 谁执行 | 作用边界 |
|---|---|---|
| Python `f.flush()` | 业务进程中的 Python I/O 实现 | 将流缓冲中的数据写入底层流 |
| FUSE `FLUSH` | 内核与用户态文件系统之间的协议操作 | 与描述符关闭等流程关联，语义由文件系统实现具体处理 |
| JuiceFS Writer `Flush()` | JuiceFS Client 内部 | 推动并等待相关待写数据处理 |

**Python `f.flush()` 不会因为同名，就等于直接发出 FUSE `FLUSH`。** FUSE 的文档也明确区分 FLUSH 与 FSYNC：FLUSH 本身不是通用的强制同步保证。[^python-io][^fuse-lowlevel]

### 12.2 fsync 是明确的同步请求

`fsync` 要求文件系统同步文件数据和相关元数据。`fdatasync` 的要求有所收窄，但也要同步后续正确读出数据所必需的元数据，例如变化后的文件大小；不能把它解释成“完全不管元数据”。[^linux-fsync]

在本文固定的 JuiceFS 实现中，普通可写文件的 VFS `Flush` 和 `Fsync` 都会使用内部 Writer 的刷新逻辑。这表示不同入口复用提交实现，不表示这些入口在通用文件接口中完全等价。[^vfs-source]

### 12.3 close 与 release 负责生命周期

通用 Linux `close` 的成功，不自动等价于所有文件系统上的 `fsync` 保证。JuiceFS 默认模式会在关闭相关流程中推进写入提交，但应用仍需要处理关闭时出现的错误。[^linux-close][^cache-doc]

FUSE 还区分：

| 操作 | 生命周期含义 |
|---|---|
| `FLUSH` | 与描述符关闭相关，同一个打开实例可能出现多次 |
| `RELEASE` | 一个打开实例不再有引用时释放相关状态 |

存在复制描述符、继承描述符或内存映射时，“关闭一个 fd”与“最终释放整个打开实例”尤其不能混为一谈。[^fuse-lowlevel]

### 12.4 同步成功也有明确的系统边界

在本文默认写入模式下，成功同步涉及对应的数据上传和映射提交。最终可靠性仍依赖对象存储与元数据服务实际提供的持久化、复制和故障保证。

同步接口不会自动弥补一个配置不可靠的后端，也不会自动把多个文件组成应用事务。对新建文件目录项的通用崩溃一致性要求，还要结合具体文件系统的目录同步语义判断，不能仅凭一个文件的 `fsync` 推导全部目录操作都已持久化。[^linux-fsync]

---

## 13. 两种 writeback 改变了哪一段

| 名称 | 发生在哪里 | 改变什么 |
|---|---|---|
| FUSE `-o writeback_cache` | Linux 内核 | 内核可先将写入保留在 Page Cache，稍后送给用户态文件系统 |
| JuiceFS `--writeback` | JuiceFS Client | 可先把数据暂存到本地缓存目录，提交元数据，再后台上传对象存储 |

二者分别改变“内核何时交给客户端”和“客户端何时等待对象存储”。[^fuse-io][^cache-doc]

### 13.1 没开 writeback，也可能有缓冲

未开启 JuiceFS `--writeback`，不代表没有 Client 内存写缓冲。它关闭的是特定的本地缓存目录暂存模式。

类似地，FUSE 的 write-through 只表示该段写请求及时交给用户态文件系统，不意味着 JuiceFS 已经同步完成远端对象上传。

### 13.2 开启客户端 writeback 后的完成边界

普通模式与客户端 writeback 可以这样比较：

| 模式 | 对应数据映射提交时，数据在哪里 |
|---|---|
| 普通模式 | 相应数据上传已经完成 |
| 客户端 writeback | 可先在本地缓存目录暂存，远端上传随后完成 |

所以不能脱离配置，宣称“任何 JuiceFS 挂载中，`fsync` 成功都证明全部数据已上传对象存储”。

对于尚未上传的数据，本地暂存副本仍然是可靠性的一部分。“可以重新下载的读缓存”与“尚未上传的写入暂存”也不能采用同样的丢弃假设。[^io-workflow][^cache-doc]

---

## 14. 覆盖写、一致性与故障如何联系起来

### 14.1 已上传的数据块保持不变

文件覆盖修改通过新的数据和映射表达，已上传块不需要原地修改。读取时组合有效片段，因此能够让小范围修改避免重写整个大文件。

代价是 Slice 数量可能增加，进而增加布局解析和空间管理成本，需要合并与清理机制。[^architecture]

### 14.2 看见文件变大，不一定等于提交完成

写入方可能先在自己的挂载点看到长度或读取状态的变化。这不必然代表其他客户端已经能够观察到同样状态，更不能直接推出对应内容已可靠提交。

默认元数据缓存配置提供 close-to-open 一致性：一个客户端完成修改并关闭后，其他客户端重新打开可以看到更新。增强缓存的配置可能改变这个保证；“关闭再打开”也不等于所有已经打开的读者在同一时刻切换视图。[^cache-doc]

### 14.3 三类故障分别分析

| 故障位置 | 可能发生什么 | 应如何理解 |
|---|---|---|
| Client 尚未完成数据处理 | 某些数据仍在内存或暂存阶段 | 普通 write 成功不足以排除损失 |
| 对象已上传，映射未完成 | 可能留下没有元数据引用的对象 | 对象存在不等于文件更新成功 |
| 请求已执行，确认丢失 | 客户端得到错误或超时，但服务端状态可能已改变 | 不宜把报错等同于“完全没有发生” |

JuiceFS 提供对象泄漏检查与清理能力；对象泄漏指对象存储存在数据，但元数据没有相应引用。清理机制也要避免误删仍在处理中的对象。[^maintenance]

### 14.4 Mount Pod 重建不是全部恢复问题的答案

Mount Pod 或客户端异常，可能导致相关 I/O 暂停或失败。较新版本提供挂载恢复和平滑重启能力，实际效果与 CSI、客户端版本、配置和故障范围有关。

必须分别判断：

- 挂载是否恢复；
- 已打开的文件访问状态是否能够恢复；
- 尚未完成的写入是否仍有可靠副本；
- 业务进程是否已经报错退出。

不能断言“Mount Pod 一重启，所有句柄必然失效”，也不能断言“重建成功就保证业务无损继续”。[^csi-config]

---

## 15. 放进 AI 训练场景分析性能和可靠性

这一节使用教学场景进行推理，不给出脱离工作负载的性能承诺。

### 15.1 64 个训练进程不必对应 64 个 Client

假设 8 台节点，每台运行 8 个训练进程；每台节点上的业务 Pod 使用相同 PV，并符合默认复用条件。

那么可以是每台节点一个相关挂载实例，供本节点多个业务进程使用。增加的是访问者数量，不必按进程数增加独立客户端。

但如果使用不同卷、不同挂载配置或不同运行模式，实例数量就会不同。复用范围还会影响故障影响范围与资源竞争。[^csi-resource]

### 15.2 海量小文件与大文件读取的关注点不同

| 工作负载 | 优先观察的问题 |
|---|---|
| 大文件顺序读 | 持续带宽、预读是否有效、客户端资源 |
| 大文件小范围随机读 | 请求延迟、读取放大、块缓存命中 |
| 海量小文件 | 路径查找、打开关闭、元数据操作、对象请求数量 |
| 多个 Worker 重复读取同一批数据 | 节点局部性、缓存容量、冷热状态 |
| 持续写 checkpoint | 上传能力、缓冲积压、同步收尾、失败反馈 |

例如，读取 10 GiB 数据可以是少量大文件，也可以是数百万小文件。总字节数相同，并不意味着请求次数、元数据开销和延迟结构相同。

### 15.3 为什么并发更多不一定更快

更多 DataLoader Worker 会同时增加取数需求，但不会自动增加后端能力。

如果瓶颈已经在节点网卡、对象请求延迟、Client CPU、解码线程或本地缓存盘，继续增加进程可能只增加等待与争用。

因此，应先判断瓶颈位于：

1. 数据生产与 CPU 解码；
2. 文件系统请求处理；
3. 本地缓存介质；
4. 元数据访问；
5. 对象存储和网络。

这些是从读写路径推导出的排查方向，具体结论需要实际指标支持。

### 15.4 冷读与热读必须分开

第一次读可能主要测远端存储与网络；重复读可能主要测本地缓存或内核内存。

比较两个配置时，如果一个已经预热、另一个没有，结果很难说明配置本身的优劣。还应固定数据量、文件大小分布、并发、缓存容量和测量阶段。

不应把“第二次读快了”自动解释成对象存储变快，也不应为了制造冷读而随意清空生产节点缓存。

### 15.5 一个文件同步成功，不代表整个 checkpoint 完整

假设一次 checkpoint 有三个 rank 数据文件和一个描述文件。

即使 rank 0 的文件成功同步，也不能推出：

- 其他 rank 已经完成；
- 所有文件来自同一个训练步；
- 描述文件已经写完；
- 恢复程序现在可以使用这组文件。

这是应用层的集合完整性问题。训练框架通常还需要协调完成状态，并决定何时发布一个可恢复版本。文件系统的单文件同步，是这套机制的基础之一，不能替代全部协调逻辑。

---

## 16. 用一组观察命令把概念对应到现场

以下命令用于观察已有环境。命名空间、Pod 名称和容器名称要使用实际值；本文没有在你的集群中执行这些命令。

### 16.1 先看声明层

```bash
kubectl get storageclass
kubectl get pv
kubectl get pvc -A
kubectl get csidriver csi.juicefs.com -o yaml
```

观察：

- PVC 是否 Bound；
- PV 使用哪个 CSI driver；
- Pod 引用的是哪个 PVC；
- 驱动是否声明需要 Attach。

查看某个业务 Pod：

```bash
kubectl -n <业务命名空间> describe pod <业务Pod>
kubectl -n <业务命名空间> get pod <业务Pod> -o yaml
```

在 YAML 中，把 `volumes[].persistentVolumeClaim.claimName` 与 `containers[].volumeMounts` 对起来，先建立“PVC → 卷名 → 容器路径”的对应关系。

### 16.2 再看挂载组件

```bash
kubectl get pods -A -o wide | rg -i juicefs
kubectl get daemonset,statefulset,deployment -A | rg -i juicefs
```

名字过滤是起点；如果安装时使用了不同命名，应结合标签和 CSIDriver 配置定位。

查看实际容器名：

```bash
kubectl -n <CSI命名空间> get pod <CSI-Node-Pod> \
  -o jsonpath='{.spec.containers[*].name}'
```

然后分别查看 Node Plugin 与 Mount Pod 中 Client 的日志。一个偏挂载管理，一个偏文件系统处理，不要只看其中一类就判断所有问题。

### 16.3 查看当前进程的挂载视图

在业务容器内：

```bash
cat /proc/self/mountinfo
```

具备节点访问权限时：

```bash
findmnt -o TARGET,SOURCE,FSTYPE,PROPAGATION
lsns -t mnt
readlink /proc/self/ns/mnt
```

这些输出分别帮助观察挂载树、传播属性和 Mount Namespace。容器内部可能没有完整的 util-linux 工具，命令是否可用取决于镜像。[^mount-ns]

### 16.4 看数据布局与客户端状态

在具备 JuiceFS CLI 且可以访问相应挂载点的环境中：

```bash
juicefs info /data/train.bin
juicefs stats /data
```

`info` 可以帮助把文件关联到内部数据布局；运行这些命令时，`/data` 必须是当前环境中的真实 JuiceFS 挂载路径。不要假定业务镜像一定安装了 CLI。[^maintenance][^jfs-stats]

### 16.5 已有 StorageClass 时的最小资源示例

下面只演示 PVC 与 Pod 如何关联。前提是已经部署 CSI，且存在可用的 `juicefs-sc`。

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: juicefs-demo-data
spec:
  accessModes:
    - ReadWriteMany
  storageClassName: juicefs-sc
  resources:
    requests:
      storage: 1Gi
---
apiVersion: v1
kind: Pod
metadata:
  name: juicefs-demo
spec:
  containers:
    - name: demo
      image: busybox:1.36
      command: ["sh", "-c", "sleep 3600"]
      volumeMounts:
        - name: data
          mountPath: /data
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: juicefs-demo-data
```

这个示例本身没有执行文件写入。`1Gi` 是申请值，实际配额实施方式要看驱动与存储配置。`ReadWriteMany` 表示允许相应的多节点访问模式，不会自动替应用协调多个进程对同一文件的并发更新。[^k8s-pv]

---

## 17. 常见误区与核心概念速查

### 17.1 常见误区

| 容易产生的理解 | 更准确的理解 |
|---|---|
| VFS 一会儿在 FUSE 前，一会儿在后 | Linux VFS 和 JuiceFS VFS 是两个实现 |
| FUSE 完全属于用户态 | FUSE 有内核端和用户态接入机制 |
| 每次文件读取都经过 CSI Controller | CSI 管理卷接入，Client 处理文件 I/O |
| JuiceFS 必须先 NodeStage 再 NodePublish | 本文核对版本的主线在 NodePublish |
| 一个节点只有一个 Client | 数量取决于卷、参数、模式和复用规则 |
| HostPath 自动传播所有新挂载 | 还需要正确的挂载传播关系 |
| Bind Mount 把文件复制进容器 | 它建立另一个访问路径 |
| `fh` 就是应用的 fd | 二者属于不同层次 |
| `sliceReader` 就是一个元数据 Slice | 它是文件范围读取任务 |
| 每个 inode 只有一个 FileReader | 本文版本允许同 inode 的多个 Reader 实例 |
| 所有“缓存”都能互换理解 | 应用、内核、布局缓存、块缓存各不相同 |
| `write` 成功就是远端持久化 | 普通写入和同步完成是不同阶段 |
| Python flush 就是 FUSE FLUSH | 名称相近，接口和层次不同 |
| 两种 writeback 是同一个开关 | 一种在内核，一种在 Client |
| Mount Pod 恢复就是训练恢复 | 挂载、文件状态、未提交数据和业务恢复需分别判断 |

上表是前文机制的检验清单，具体条件与对应参考资料见相关章节。

### 17.2 核心概念

| 概念 | 一句话解释 |
|---|---|
| CSI | 容器编排系统与存储插件之间的接口规范 |
| Mount Pod | 承载 JuiceFS 挂载客户端的独立 Pod |
| Mount Namespace | 进程所见挂载树的隔离机制 |
| Mount Propagation | 相关挂载之间的挂载事件传播 |
| Linux VFS | 内核中的统一文件系统接口层 |
| JuiceFS VFS | Client 中实现文件操作的 Go 层 |
| FUSE | 让用户态程序参与实现文件系统的机制 |
| inode | 文件对象的身份和属性 |
| dentry | 路径名称与文件对象的关联 |
| Reader | 管理文件读取、任务和缓冲的内部逻辑 |
| Writer | 管理文件写入、上传与提交的内部逻辑 |
| Chunk | 按文件偏移划分的逻辑范围 |
| Slice | 写入数据及其有效引用范围 |
| Block | 对象存储中的实际数据单元 |
| fsync | 应用提出的文件同步请求 |
| close-to-open | 写入方关闭后，其他客户端重新打开看到更新的语义 |

---

## 18. 理解自测与源码阅读路线

### 18.1 六个场景问题

**问题一：两个 Pod 在同一节点上，都有 `/data`，它们必然访问同一份文件吗？**

不必然。要看卷配置与挂载关系，不能只比较路径字符串。

**问题二：Page Cache 满足本次读取，还一定会向 JuiceFS Client 发送 READ 吗？**

不一定。内核可以满足读取而省去用户态请求；这不意味着没有经过内核文件系统入口。

**问题三：对象存储已经存在新数据块，其他客户端是否一定能按文件路径读到？**

不一定。还要有相应文件数据映射，并考虑客户端的可见性和缓存条件。

**问题四：Python `f.flush()` 返回后，为什么还有必要讨论 `fsync`？**

前者处理 Python 流缓冲，后者请求底层文件系统同步，作用边界不同。

**问题五：FileReader 为什么不仅需要一个 `Read` 函数？**

因为它还要管理未完成任务、就绪数据、预读、等待、失效以及资源回收。

**问题六：所有 rank 都能看到某个 checkpoint 目录，能否直接证明这次 checkpoint 完整？**

不能。目录存在不代表全部分片、描述信息与版本发布均已完成。

### 18.2 按问题阅读源码

| 想回答的问题 | 入口 |
|---|---|
| Kubelet 的挂载请求怎样处理 | CSI `pkg/driver/node.go` |
| Mount Pod 怎样配置 HostPath 与传播 | CSI `pkg/juicefs/mount/builder/pod.go` |
| FUSE 请求怎样进入 JuiceFS | `pkg/fuse/fuse.go` |
| 句柄、读写与同步怎样衔接 | `pkg/vfs/vfs.go`、`handle.go` |
| 读取怎样拆分、预读和等待 | `pkg/vfs/reader.go` |
| 写入怎样组织、完成和提交 | `pkg/vfs/writer.go` |
| 如何查块缓存、发起对象读取 | `pkg/chunk/cached_store.go` |
| 文件布局接口是什么 | `pkg/meta/interface.go` |
| 如何对接具体对象后端 | `pkg/object` |

阅读时每次只追踪一个场景，例如“已打开文件读取一个范围”或“写入后执行同步”。把同步调用、后台任务和等待条件分开标注，比把所有函数连成长链更有帮助。

理解完这些层次，再研究临时文件、原子重命名、manifest 和分布式 checkpoint 提交，就能够明确：哪些保证来自文件系统，哪些必须由训练框架补上。

---

## 19. 参考资料与源码版本

### 19.1 固定源码快照

本文的关键代码关系核对于以下提交。它们用于说明可复现的实现，不代表要求读者升级到这些开发分支快照。

| 项目 | 固定提交 |
|---|---|
| JuiceFS Client | `7e052c9729a60fb24420c26c81f5648932de2398` |
| JuiceFS CSI Driver | `3e3a280a81793f535a244c04b94463e69bd6b044` |

文中的教学代码和图省略了部分错误处理、重试及并发细节；函数导航以这些快照为依据。官方文档页面会继续更新，实际部署行为还应与所用发行版本及配置核对。

### 19.2 官方文档与源码

[^architecture]: [JuiceFS 技术架构](https://juicefs.com/docs/community/architecture/)。
[^io-workflow]: [JuiceFS 读写请求处理流程](https://juicefs.com/docs/community/internals/io_processing/)。
[^cache-doc]: [JuiceFS 缓存与一致性](https://juicefs.com/docs/zh/community/guide/cache/)。
[^jfs-internals]: [JuiceFS 内部实现](https://juicefs.com/docs/zh/community/internals/)。该页说明基于较早版本，具体函数关系以本文固定源码为准。
[^csi-intro]: [JuiceFS CSI 介绍与运行模式](https://juicefs.com/docs/zh/csi/introduction/)。
[^csi-resource]: [JuiceFS CSI 资源优化与挂载复用](https://juicefs.com/docs/csi/guide/resource-optimization/)。
[^csi-config]: [JuiceFS CSI 配置、provisioner 与挂载恢复](https://juicefs.com/docs/csi/guide/configurations/)。
[^k8s-pv]: [Kubernetes Persistent Volumes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/)。
[^k8s-sc]: [Kubernetes StorageClass 与卷绑定时机](https://kubernetes.io/docs/concepts/storage/storage-classes/#volume-binding-mode)。
[^k8s-volumes]: [Kubernetes Volumes 与 Mount Propagation](https://kubernetes.io/docs/concepts/storage/volumes/#mount-propagation)。
[^mount-ns]: [Linux mount_namespaces(7)](https://man7.org/linux/man-pages/man7/mount_namespaces.7.html)。
[^shared-subtree]: [Linux 内核 Shared Subtrees](https://docs.kernel.org/filesystems/sharedsubtree.html)。
[^linux-vfs]: [Linux 内核 VFS 概览](https://www.kernel.org/doc/html/latest/filesystems/vfs.html)。
[^fuse-overview]: [Linux 内核 FUSE 概览](https://docs.kernel.org/filesystems/fuse/fuse.html)。
[^fuse-io]: [Linux 内核 FUSE I/O Modes](https://docs.kernel.org/filesystems/fuse/fuse-io.html)。
[^fuse-lowlevel]: [FUSE low-level 操作语义](https://libfuse.github.io/doxygen/structfuse__lowlevel__ops.html)。用于解释 FUSE 操作语义，不表示 JuiceFS 依赖 libfuse。
[^linux-open]: [Linux open(2)](https://man7.org/linux/man-pages/man2/open.2.html)。
[^linux-write]: [Linux write(2)](https://man7.org/linux/man-pages/man2/write.2.html)。
[^linux-fsync]: [Linux fsync(2) 与 fdatasync(2)](https://man7.org/linux/man-pages/man2/fsync.2.html)。
[^linux-close]: [Linux close(2)](https://man7.org/linux/man-pages/man2/close.2.html)。
[^python-io]: [Python io 模块与缓冲文件](https://docs.python.org/3/library/io.html)。
[^python-os]: [Python os.fsync](https://docs.python.org/3/library/os.html#os.fsync)。
[^maintenance]: [JuiceFS 状态检查与维护](https://juicefs.com/docs/community/administration/status_check_and_maintenance/)。
[^jfs-stats]: [JuiceFS 命令参考](https://juicefs.com/docs/community/reference/command_reference/)。
[^fuse-source]: [JuiceFS FUSE 接入源码](https://github.com/juicedata/juicefs/blob/7e052c9729a60fb24420c26c81f5648932de2398/pkg/fuse/fuse.go)。
[^vfs-source]: [JuiceFS VFS 源码](https://github.com/juicedata/juicefs/blob/7e052c9729a60fb24420c26c81f5648932de2398/pkg/vfs/vfs.go)。
[^reader-source]: [JuiceFS Reader 源码](https://github.com/juicedata/juicefs/blob/7e052c9729a60fb24420c26c81f5648932de2398/pkg/vfs/reader.go)。
[^writer-source]: [JuiceFS Writer 源码](https://github.com/juicedata/juicefs/blob/7e052c9729a60fb24420c26c81f5648932de2398/pkg/vfs/writer.go)。
[^chunk-source]: [JuiceFS 数据块与缓存源码](https://github.com/juicedata/juicefs/blob/7e052c9729a60fb24420c26c81f5648932de2398/pkg/chunk/cached_store.go)。
[^meta-source]: [JuiceFS 元数据接口](https://github.com/juicedata/juicefs/blob/7e052c9729a60fb24420c26c81f5648932de2398/pkg/meta/interface.go)。
[^csi-node]: [JuiceFS CSI Node Service 源码](https://github.com/juicedata/juicefs-csi-driver/blob/3e3a280a81793f535a244c04b94463e69bd6b044/pkg/driver/node.go)。
[^csi-builder]: [JuiceFS Mount Pod 构造源码](https://github.com/juicedata/juicefs-csi-driver/blob/3e3a280a81793f535a244c04b94463e69bd6b044/pkg/juicefs/mount/builder/pod.go)。
[^csi-deploy]: [JuiceFS CSI 部署清单](https://github.com/juicedata/juicefs-csi-driver/blob/3e3a280a81793f535a244c04b94463e69bd6b044/deploy/k8s.yaml)。


## 附录：在真实挂载上，改三个字节会写出什么？

第 14 节说，覆盖写会留下新的 Slice。我们在挂载目录里创建一个 8,192 字节的全零文件，然后从偏移 4,095 开始写入 `XYZ`。文件长度始终是 8,192 字节。如果只看 `ls -l`，怎样知道底下究竟改了什么？

实验在本地启动的 ARM64 Linux 虚拟机内完成。内核是 6.12.120，使用 JuiceFS 社区版 1.2.3 实际挂载 FUSE。元数据放在 SQLite，对象后端使用独立的本地目录。Block 设为 4 MiB，关闭压缩、客户端磁盘读缓存和后台清理，保留默认写入模式。每轮新建一个临时卷，方便逐个检查对象。

| 在挂载目录里做什么 | 元数据和对象目录里看到什么 |
| --- | --- |
| 写入 8,192 个零字节并关闭文件 | `juicefs dump` 显示一个 Slice，从偏移 0 开始，长度 8,192。对象目录里有一个 8,192 字节的数据对象。 |
| 覆盖偏移 4,095～4,097，再关闭文件 | 文件长度不变。布局里保留原来的 Slice，又多了一个从 4,095 开始、长度为 3 的 Slice。旧对象的 SHA-256 保持一致，新对象的全部内容恰好是 `XYZ`。 |
| 卸载，启动新的 JuiceFS 客户端再挂载 | 从偏移 4,093 读七个字节，得到 `00 00 58 59 5a 00 00`。整个文件与预期结果逐字节相同。 |

三个字母刚好跨过 4 KiB 的位置。新客户端读这七个字节时，头两个零和尾两个零对应旧 Slice，中间的 `58 59 5a` 对应新 Slice。这样，同一段读取就把两条局部重叠的映射拼成了读者看到的文件。三个全新卷上的布局和读回结果一致。

在具备 FUSE 挂载权限的 Linux 环境准备 JuiceFS 1.2.3 和 `jq`，下载后执行 `sh juicefs-overwrite.sh` 即可复现。脚本会比较覆盖前后的元数据、校验旧对象、检查新对象内容，并在重新挂载后校验整份文件。这组结果覆盖 Linux VFS、FUSE 和 JuiceFS 客户端的实际读写路径；Kubernetes CSI 挂载传播和远端对象存储性能需要在相应环境中另行测量。[下载复现实验脚本](/examples/juicefs-overwrite.sh)
