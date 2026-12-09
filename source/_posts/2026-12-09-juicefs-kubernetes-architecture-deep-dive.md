---
title: "JuiceFS 在 Kubernetes 中的工作原理：从 CSI 挂载到 Linux VFS、FUSE 与对象存储"
date: 2026-12-09 16:35:36
categories: AI Infra
tags: [JuiceFS, Kubernetes, 存储]
description: "沿着一次文件读取，理解 JuiceFS 的 CSI 挂载、Linux VFS、FUSE、元数据引擎与对象存储。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
pandoc_tables: true
manuscript_numbered_toc: true
---
# JuiceFS 在 Kubernetes 中的工作原理：从 CSI 挂载到 Linux VFS、FUSE 与对象存储

> 一篇面向初学者的技术笔记。本文从 Kubernetes 组件开始，逐步解释 JuiceFS
> 如何把分布式存储变成容器中的普通目录，并沿着一次文件读取追踪到元数据引擎和对象存储。
>
> **阅读目标：** 学完后，能够解释 CSI Controller、CSI Node Plugin、Mount
> Pod、Linux Mount Namespace、HostPath、Mount Propagation、Bind
> Mount、VFS、FUSE、Chunk、Slice、Block 之间的关系，并理解训练任务访问
> JuiceFS 时的大致数据路径。

------------------------------------------------------------------------

## 目录

1.  [先建立整体认识](#1-先建立整体认识)
2.  [JuiceFS 的 Kubernetes 组件](#2-juicefs-的-kubernetes-组件)
3.  [一次 PVC 到 Pod 挂载的控制流程](#3-一次-pvc-到-pod-挂载的控制流程)
4.  [Mount Pod：JuiceFS Client
    实际运行在哪里](#4-mount-podjuicefs-client-实际运行在哪里)
5.  [Linux Mount
    Namespace：为什么容器看不到彼此的挂载](#5-linux-mount-namespace为什么容器看不到彼此的挂载)
6.  [HostPath、Mount Propagation 与 Bind
    Mount](#6-hostpathmount-propagation-与-bind-mount)
7.  [VFS：Linux 如何统一不同文件系统](#7-vfslinux-如何统一不同文件系统)
8.  [FUSE：内核如何把请求交给用户态 JuiceFS
    Client](#8-fuse内核如何把请求交给用户态-juicefs-client)
9.  [一次 read() 的完整数据路径](#9-一次-read-的完整数据路径)
10. [Chunk、Slice、Block：文件如何映射到对象存储](#10-chunksliceblock文件如何映射到对象存储)
11. [一次 write() 的基本过程](#11-一次-write-的基本过程)
12. [缓存体系与性能影响](#12-缓存体系与性能影响)
13. [故障场景：Mount Pod 异常会怎样](#13-故障场景mount-pod-异常会怎样)
14. [面向分布式训练的性能分析](#14-面向分布式训练的性能分析)
15. [排查命令与学习源码的建议](#15-排查命令与学习源码的建议)
16. [总结：把所有概念串起来](#16-总结把所有概念串起来)

------------------------------------------------------------------------

## 1. 先建立整体认识

JuiceFS 是一个面向 POSIX
文件接口的分布式文件系统。应用程序可以通过普通文件操作访问它，例如：

``` python
with open("/data/train.bin", "rb") as f:
    data = f.read(4096)
```

应用程序通常不需要知道文件实际存放在 S3、OSS、MinIO
等对象存储中，也不需要直接操作 Redis 或 MySQL 等元数据服务。

JuiceFS 的一个关键设计是**元数据与文件数据分离**：

-   **元数据引擎**：保存目录、文件名、inode、权限、文件大小以及文件数据布局等信息。
-   **对象存储**：保存文件的实际数据块。
-   **JuiceFS
    Client**：实现文件系统逻辑，负责处理文件操作、元数据访问、数据块读写和缓存。
-   **FUSE**：在 Linux 内核与用户态文件系统进程之间提供接口。
-   **Kubernetes CSI Driver**：把 JuiceFS 文件系统接入 Kubernetes 的
    PV/PVC 和 Pod Volume 生命周期。

可以先记住一句话：

> Kubernetes/CSI 负责"把存储挂进 Pod"；Linux VFS/FUSE
> 负责"让应用像访问普通文件一样访问 JuiceFS"；JuiceFS Client
> 负责"把文件操作转换成元数据操作和对象存储读写"。

### 1.1 整体架构图

``` text
                         Kubernetes Cluster
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│  Control Plane                                              │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ API Server / PV Controller                            │  │
│  │                                                       │  │
│  │ PVC、PV、StorageClass 等 Kubernetes 存储资源           │  │
│  └──────────────────────────┬────────────────────────────┘  │
│                             │                               │
│                   CSI Controller / Sidecars                │
│                   Provisioning 等控制操作                   │
│                                                             │
│  Worker Node A                         Worker Node B         │
│  ┌────────────────────────┐           ┌───────────────────┐ │
│  │ CSI Node Plugin        │           │ CSI Node Plugin   │ │
│  │          │             │           │         │         │ │
│  │          ▼             │           │         ▼         │ │
│  │ JuiceFS Mount Pod      │           │ JuiceFS Mount Pod │ │
│  │  └─ JuiceFS Client     │           │  └─ Client        │ │
│  │          │             │           │         │         │ │
│  │       FUSE Mount       │           │      FUSE Mount   │ │
│  │          │             │           │         │         │ │
│  │   ┌──────┴──────┐      │           │    ┌────┴────┐    │ │
│  │   ▼             ▼      │           │    ▼         ▼    │ │
│  │ Train Pod A  Train B   │           │  Train C  Train D │ │
│  └────────────────────────┘           └───────────────────┘ │
└─────────────────────────────────────────────────────────────┘
                 │                              │
                 └──────────────┬───────────────┘
                                ▼
                  ┌────────────────────────┐
                  │ Metadata Engine       │
                  │ Redis / MySQL 等      │
                  └────────────────────────┘
                                │
                  ┌────────────────────────┐
                  │ Object Storage         │
                  │ S3 / OSS / MinIO 等    │
                  └────────────────────────┘
```

图中展示的是常见 Mount Pod 模式的概念结构。实际部署中，Controller 和
Node Pod 内部包含哪些容器、是否启用 Mount Pod、Sidecar
或其他挂载模式，会受到 JuiceFS CSI Driver 版本和配置影响。

------------------------------------------------------------------------

## 2. JuiceFS 的 Kubernetes 组件

JuiceFS 在 Kubernetes 中通常通过 CSI（Container Storage
Interface）接入。CSI 是 Kubernetes 与存储系统之间的标准接口规范。

可以先把 CSI 看成一个"适配层"：Kubernetes 不需要了解 JuiceFS
内部如何连接 Redis 或对象存储，只需要按照 CSI 规范调用存储插件。

### 2.1 CSI Controller

CSI Controller 是集群级别的控制组件，主要处理存储卷生命周期相关操作。

常见职责包括：

-   根据 PVC 请求执行动态 Provisioning。
-   创建或准备对应的 JuiceFS Volume/子目录。
-   删除不再需要的卷资源（具体行为取决于回收策略和驱动实现）。
-   配合 CSI Sidecar 处理 Kubernetes 资源变化。

Controller
通常不在业务数据读写的热路径上。训练进程读取文件时，不会每读一次就经过
CSI Controller。

### 2.2 CSI Node Plugin

CSI Node Plugin 是节点级组件，通常以 DaemonSet
形式部署在需要提供存储服务的节点上。

它的职责主要是：

-   向 Kubelet 注册 CSI Driver。
-   接收 Kubelet 发来的 Node 级挂载请求。
-   执行或协调 Volume 的 Stage、Publish、Unpublish、Unstage 等操作。
-   在 Mount Pod 模式下管理相应的 Mount Pod 和宿主机挂载路径。
-   清理不再使用的挂载资源。

它位于 Kubernetes Volume 管理和实际 Linux 挂载之间。

### 2.3 CSI Sidecar 容器

CSI Driver Pod 中经常能看到一些 Kubernetes 社区提供的 Sidecar
容器。它们不是 JuiceFS 文件系统本身，而是帮助 CSI 插件接入 Kubernetes
控制流程的辅助组件。

  -----------------------------------------------------------------------
  组件                                典型职责
  ----------------------------------- -----------------------------------
  `csi-provisioner`                   监听 PVC/StorageClass，调用 CSI
                                      Controller 创建 Volume

  `csi-attacher`                      在需要 ControllerPublish/Unpublish
                                      的场景中处理 Attach 流程

  `node-driver-registrar`             将 Node Plugin 注册给 Kubelet

  `liveness-probe`                    为 CSI Driver 提供健康检查接口
  -----------------------------------------------------------------------

不同版本和部署方式的容器组合可能不同，不应仅凭容器数量判断安装是否正确。

### 2.4 Controller 与 Node Plugin 的区别

  ------------------------------------------------------------------------------------
  维度                       CSI Controller           CSI Node Plugin
  -------------------------- ------------------------ --------------------------------
  主要范围                   集群级控制               节点级操作

  常见部署方式               Deployment/StatefulSet   DaemonSet
                             等                       

  主要关注                   Volume                   节点挂载、卸载
                             生命周期、Provisioning   

  是否直接处理业务文件读取   通常不处理               负责挂载接入，但数据路径主要由
                                                      Client 处理
  ------------------------------------------------------------------------------------

**关键区分：CSI 负责管理挂载生命周期，JuiceFS Client
负责文件系统数据路径。**

------------------------------------------------------------------------

## 3. 一次 PVC 到 Pod 挂载的控制流程

先看 Kubernetes 用户侧的声明：

``` yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: training-data
spec:
  accessModes:
    - ReadWriteMany
  storageClassName: juicefs-sc
  resources:
    requests:
      storage: 1Ti
```

业务 Pod 引用 PVC：

``` yaml
apiVersion: v1
kind: Pod
metadata:
  name: trainer
spec:
  containers:
    - name: trainer
      image: ubuntu:latest
      command: ["sleep", "infinity"]
      volumeMounts:
        - name: dataset
          mountPath: /data
  volumes:
    - name: dataset
      persistentVolumeClaim:
        claimName: training-data
```

从控制流程看，大致分为两个阶段。

### 3.1 阶段一：创建存储资源

``` text
用户创建 PVC
    │
    ▼
Kubernetes API Server
    │
    ▼
PV Controller / CSI Provisioner
    │
    ▼
CSI Controller
    │
    ▼
创建或准备 JuiceFS 对应 Volume
    │
    ▼
创建 PV 并绑定 PVC
    │
    ▼
PVC = Bound
```

这里要理解：PVC 是用户对存储的声明，PV 是 Kubernetes
对实际存储资源的表示。动态 Provisioning 是把 PVC 请求转化为 PV 的过程。

### 3.2 阶段二：业务 Pod 启动和挂载

``` text
用户创建业务 Pod
    │
    ▼
Scheduler 选择 Worker Node
    │
    ▼
Kubelet 处理 Pod Volume
    │
    ▼
调用 CSI Node Plugin
    │
    ├── NodeStageVolume（若该驱动/卷流程需要）
    │
    └── NodePublishVolume
             │
             ▼
      JuiceFS CSI Node Plugin
             │
             ▼
      准备/复用 JuiceFS Mount
             │
             ▼
      JuiceFS Client 建立 FUSE 挂载
             │
             ▼
      Kubelet 完成 Pod Volume 挂载
             │
             ▼
      容器访问 /data
```

注意：这是概念化主干流程。CSI 规范定义了接口语义，但具体 Driver 是否实现
Stage、如何创建 Mount
Pod、如何安排宿主机挂载目录，需要结合对应版本源码确认。

------------------------------------------------------------------------

## 4. Mount Pod：JuiceFS Client 实际运行在哪里

在常见的 Mount Pod 模式下，JuiceFS Client
并不是直接运行在每个业务容器里，而是运行在独立的 Mount Pod 中。

例如一个 Worker Node 上：

``` text
Worker Node A
│
├── juicefs-csi-node-xxxxx
│   └── CSI Node Plugin
│
├── juicefs-mount-pvc-xxx
│   └── JuiceFS Client
│       └── FUSE Mount
│
├── training-pod-a
│   └── /data
│
└── training-pod-b
    └── /data
```

### 4.1 为什么单独使用 Mount Pod？

**客户端复用**

同一个节点上，多个业务 Pod 使用同一个 PV
时，可以在适用的配置下共享节点上的挂载，不必为每个业务容器都启动一个独立
JuiceFS Client。

**业务与存储客户端解耦**

业务容器不必内置 JuiceFS Client。客户端生命周期可以由 CSI 组件单独管理。

**统一管理**

CSI Node Plugin 可以集中管理 Mount Pod 的创建、健康状态和回收。

### 4.2 Mount Pod 的边界

需要避免一个常见误解：

-   Mount Pod 是一个 Kubernetes Pod。
-   JuiceFS Client 是 Mount Pod 内运行的用户态进程。
-   FUSE 是内核与用户态文件系统之间的接口机制。
-   Mount Pod 不是对象存储，也不是元数据服务器。

Mount Pod
的职责是运行客户端并建立挂载。实际文件数据仍然来自元数据引擎和对象存储。

### 4.3 其他挂载模式

JuiceFS CSI 的具体版本和配置可能提供不同模式，例如：

  --------------------------------------------------------------------------
  模式                    Client 运行位置         特点
  ----------------------- ----------------------- --------------------------
  Mount Pod               独立 Mount Pod          客户端与业务 Pod
                                                  分离，可在节点上复用挂载

  Sidecar                 业务 Pod 内的 Sidecar   客户端跟随业务 Pod
                          容器                    生命周期

  Mount by Process        CSI Node                不使用独立 Mount
                          相关容器/进程环境       Pod，资源和隔离方式不同
  --------------------------------------------------------------------------

不要把 Mount Pod 模式的所有行为套用到其他模式。分析具体集群时，应先检查
CSI Driver 版本、StorageClass 参数和部署配置。

------------------------------------------------------------------------

## 5. Linux Mount Namespace：为什么容器看不到彼此的挂载

理解 Mount Pod 如何把文件系统交给业务 Pod，必须先理解 Linux Mount
Namespace。

### 5.1 Namespace 是什么

Linux Namespace 用于隔离进程看到的系统资源视图。常见类型包括：

-   PID Namespace：进程 ID 视图。
-   Network Namespace：网络设备、路由和端口等视图。
-   Mount Namespace：文件系统挂载点视图。
-   UTS Namespace：主机名和域名视图。
-   IPC Namespace：进程间通信资源视图。
-   User Namespace：用户和组 ID 映射视图。

Mount Namespace 决定进程能看到怎样的挂载树。

**一个 Namespace 可以被多个进程共享；并不是一个进程就对应一个
Namespace。**

### 5.2 为什么 Mount Pod 的挂载不会自动出现在业务 Pod 中

假设 Mount Pod 在自己的 Mount Namespace 中把 JuiceFS 挂载到：

``` text
/juicefs
```

业务 Pod 有自己的 Mount Namespace。默认情况下，它不会自动看到 Mount Pod
新创建的挂载。

``` text
Mount Pod Namespace
└── /juicefs  → JuiceFS

Training Pod Namespace
└── /data     → （默认并不会自动指向上面的挂载）
```

即使两个 Pod 位于同一个 Worker Node，也不意味着它们共享 Mount
Namespace。

因此，需要把挂载通过宿主机路径和挂载传播机制暴露出来，再由 Kubernetes
将它发布到业务容器。

### 5.3 查看 Mount Namespace

``` bash
# 查看系统中的 Mount Namespace
lsns -t mnt

# 查看当前进程所属的 Namespace
readlink /proc/self/ns/mnt

# 查看指定进程的 Mount Namespace
readlink /proc/<PID>/ns/mnt
```

如果两个进程显示相同的 Namespace inode，通常意味着它们处于同一个 Mount
Namespace。

------------------------------------------------------------------------

## 6. HostPath、Mount Propagation 与 Bind Mount

这是 Mount Pod 模式中最值得理解的 Linux 挂载机制。

### 6.1 HostPath：把宿主机目录映射进 Pod

Kubernetes 的 HostPath Volume 可以将宿主机目录挂载到容器内：

``` yaml
volumes:
  - name: host-mount
    hostPath:
      path: /var/lib/juicefs
      type: DirectoryOrCreate

containers:
  - name: mount-container
    volumeMounts:
      - name: host-mount
        mountPath: /host-mount
```

可以理解为：

``` text
宿主机：/var/lib/juicefs
              │
              │ HostPath
              ▼
Mount Pod：/host-mount
```

HostPath
本身只提供路径映射。它不意味着容器后来在该目录中创建的所有新挂载都会自动传播到宿主机。

### 6.2 Mount Propagation：传播挂载事件

Linux 挂载传播属性决定一个挂载点上的挂载/卸载事件是否传播到其他挂载点。

常见属性：

  属性           含义
  -------------- ------------------------------------------------------
  `private`      不向其他挂载传播，也不接收其他挂载的传播
  `shared`       同一 peer group 中的挂载事件可以双向传播
  `slave`        接收 master 侧传播过来的事件，但不向 master 反向传播
  `unbindable`   不能被 bind mount，且不传播

Kubernetes VolumeMount 的 `mountPropagation` 常见取值：

  --------------------------------------------------------------------------------
  Kubernetes 配置                     大致语义
  ----------------------------------- --------------------------------------------
  `None`                              不启用额外传播，通常对应 private 行为

  `HostToContainer`                   容器接收宿主机传播过来的挂载事件，通常对应
                                      slave 语义

  `Bidirectional`                     宿主机和容器之间双向传播，通常对应 shared
                                      语义
  --------------------------------------------------------------------------------

例如：

``` yaml
volumeMounts:
  - name: host-mount
    mountPath: /host-mount
    mountPropagation: Bidirectional
```

当容器在 `/host-mount` 下创建新的挂载时，在正确的 shared mount
关系下，挂载事件可以传播到宿主机侧。

**Mount Propagation
传播的是挂载事件，不是复制目录内容，也不是网络传输文件数据。**

`Bidirectional`
具有明显安全风险：容器可以向宿主机传播挂载。它通常需要较高权限，应只在可信、受控的存储组件中使用。

### 6.3 Bind Mount：把已有挂载点映射到另一个路径

Bind Mount 可以将一个已存在的目录或挂载点映射到另一个位置：

``` bash
mkdir -p /mnt/source
mkdir -p /mnt/target

mount --bind /mnt/source /mnt/target
```

之后通过 `/mnt/source` 和 `/mnt/target` 可以访问同一份目录内容。

它不是复制文件，也不会自动启动新的 JuiceFS Client。

在 Kubernetes Volume 流程中，Kubelet 会把准备好的节点挂载发布到业务 Pod
对应的目标路径。底层涉及 bind mount 等 Linux 挂载操作。

### 6.4 三种机制如何协作

概念上的链路如下：

``` text
1. Mount Pod 内运行 JuiceFS Client
             │
             ▼
2. Client 在指定目录创建 FUSE 挂载
             │
             ▼
3. HostPath 将宿主机目录映射到 Mount Pod
             │
             ▼
4. Mount Propagation 让新挂载事件传播到宿主机
             │
             ▼
5. Kubelet/CSI 将节点挂载发布到业务 Pod
             │
             ▼
6. 业务容器在 /data 访问 JuiceFS
```

不同 JuiceFS CSI 版本的目录结构和具体挂载步骤可能有所差异，但这几个
Linux 概念的职责是不同的：

  技术                解决的问题
  ------------------- ------------------------------------
  Mount Namespace     隔离不同进程看到的挂载树
  HostPath            将宿主机目录映射进容器
  Mount Propagation   传播新建/卸载挂载事件
  Bind Mount          将已有目录或挂载点映射到另一个路径

------------------------------------------------------------------------

## 7. VFS：Linux 如何统一不同文件系统

理解挂载机制之后，再看业务程序访问文件时发生了什么。

Linux 支持 ext4、XFS、NFS、FUSE
等多种文件系统。应用程序不需要为每种文件系统编写不同的 API，这依赖
VFS（Virtual File System，虚拟文件系统）。

### 7.1 VFS 的价值

应用程序统一使用：

``` c
open("/data/train.bin", O_RDONLY);
read(fd, buffer, 4096);
close(fd);
```

无论 `/data` 底下是 ext4、NFS 还是 JuiceFS，应用层接口基本一致。

VFS 负责将通用文件操作分发给具体文件系统实现。

``` text
Application
    │
    ▼
System Call: openat / read / write
    │
    ▼
VFS
    │
    ├── ext4
    ├── XFS
    ├── NFS
    └── FUSE
          │
          ▼
      JuiceFS Client
```

### 7.2 VFS 中的四个重要对象

#### inode

inode 描述文件对象的元信息，例如：

-   inode 编号
-   文件类型
-   权限
-   所有者
-   文件大小
-   时间戳
-   文件系统相关属性

inode 不是文件名。同一个 inode 可以通过多个硬链接名称访问。

#### dentry

dentry（directory entry，目录项）用于表示路径中的名称与 inode
之间的关联。

例如：

``` text
/data/train.bin
```

路径查找时，需要逐级解析目录项。内核会缓存
dentry，以减少重复路径查找成本。

#### file

`struct file` 表示一次打开的文件实例，通常关联：

-   打开的路径
-   文件操作方法
-   文件状态和打开标志
-   文件偏移量等状态
-   文件系统或驱动私有数据

同一个 inode 可以被多个进程打开，每次打开可能对应不同的 `struct file`。

#### super_block

`super_block`
表示一个已挂载文件系统实例的整体信息。它关联该文件系统的元数据操作、文件操作和挂载相关状态。

### 7.3 一次 open() 的概念流程

Python：

``` python
f = open("/data/train.bin", "rb")
```

底层通常会进入 `openat()` 一类系统调用。简化路径如下：

``` text
Python open()
    │
    ▼
openat() System Call
    │
    ▼
Linux VFS
    │
    ▼
Path Lookup
    │
    ├── 查找 dentry
    ├── 必要时查询目录项
    └── 定位 inode
    │
    ▼
确定路径对应的文件系统
    │
    ├── ext4
    ├── NFS
    └── FUSE
    │
    ▼
返回文件描述符
```

VFS 不需要理解 JuiceFS
的对象存储布局。它只需要调用该文件系统注册的操作接口。

------------------------------------------------------------------------

## 8. FUSE：内核如何把请求交给用户态 JuiceFS Client

FUSE 全称 Filesystem in Userspace，即用户态文件系统。

它允许文件系统的主要逻辑运行在用户态，而不是全部实现为内核代码。

### 8.1 普通内核文件系统与 FUSE 的差异

以 ext4 为例，主要文件系统逻辑运行在内核中：

``` text
Application
    │
    ▼
VFS
    │
    ▼
ext4 (Kernel)
    │
    ▼
Block Layer
    │
    ▼
Disk
```

FUSE 则把文件系统实现的一部分放到用户态：

``` text
Application
    │
    ▼
VFS
    │
    ▼
FUSE Kernel Component
    │
    ▼
/dev/fuse
    │
    ▼
User-space Filesystem Daemon
    │
    ▼
Backend Storage
```

JuiceFS Client 可以作为用户态文件系统实现，处理 FUSE 请求。

### 8.2 `/dev/fuse` 是什么

可以在 Linux 中查看：

``` bash
ls -l /dev/fuse
```

它通常是一个字符设备节点。它不是普通的数据文件，也不是 JuiceFS
的数据存储位置。

它是 FUSE 内核组件与用户态文件系统进程进行请求/响应交互的重要接口。

### 8.3 FUSE 请求与响应

假设业务程序执行：

``` python
f = open("/data/train.bin", "rb")
```

简化过程：

1.  应用程序发起系统调用。
2.  VFS 发现目标路径属于 FUSE 挂载。
3.  FUSE 内核组件生成相应请求。
4.  用户态 JuiceFS Client 从 FUSE 通道读取请求。
5.  Client 执行文件系统逻辑。
6.  Client 将结果返回。
7.  内核把结果交给应用程序。

FUSE
协议中有请求头、操作码、请求唯一标识、节点标识和调用者身份等信息。常见操作包括
LOOKUP、OPEN、READ、WRITE、RELEASE 等。

需要注意：并非所有系统调用都必然触发一次用户态 FUSE
往返。缓存、内核优化、异步 I/O 和具体挂载参数都会影响实际路径。

------------------------------------------------------------------------

## 9. 一次 read() 的完整数据路径

现在把 VFS 和 FUSE 与 JuiceFS 内部逻辑连接起来。

应用程序：

``` python
with open("/data/train.bin", "rb") as f:
    data = f.read(4096)
```

### 9.1 open() 和 read() 是两个阶段

`open()`
主要负责路径解析、权限检查、打开文件并建立打开状态。它并不意味着整个文件已经加载到内存。

真正读取内容发生在 `read()`。

### 9.2 一次读取的简化路径

``` text
Training Process
       │
       │ read(fd, 4096)
       ▼
Linux VFS
       │
       ▼
检查内核缓存/文件系统读取路径
       │
       ├── 可从缓存满足
       │       │
       │       ▼
       │    返回数据
       │
       └── 需要底层读取
               │
               ▼
          FUSE Kernel
               │
               ▼
            /dev/fuse
               │
               ▼
         JuiceFS Client
               │
               ▼
         检查 JuiceFS 缓存
               │
               ├── 命中：从本地缓存读取
               │
               └── 未命中：
                       │
                       ▼
                 查询/使用元数据布局
                       │
                       ▼
                 定位 Chunk/Slice/Block
                       │
                       ▼
                 从对象存储读取
                       │
                       ▼
                 返回数据并更新缓存
                       │
                       ▼
                 FUSE → VFS → 应用程序
```

这是便于理解的逻辑路径。实际实现可能存在预读、批量请求、异步执行、缓存命中和内核缓存等优化，不一定严格逐步串行。

### 9.3 Page Cache 是什么

Page Cache 是 Linux 内核用于缓存文件数据的机制。

如果文件系统和挂载方式允许相应缓存生效，第一次读取数据后，后续读取同一范围可能直接从内核缓存返回，从而减少底层文件系统请求。

但 FUSE 存在不同缓存模式和挂载选项。不能简单认为所有 JuiceFS
读取都一定经过同一种 Page Cache 路径。

### 9.4 JuiceFS 自己的缓存

JuiceFS 还可以在 Client
层使用本地缓存，例如将从对象存储读取的数据块缓存到节点本地磁盘。

因此需要区分：

-   Linux Page Cache：内核层文件数据缓存。
-   JuiceFS Client 缓存：JuiceFS 用户态客户端管理的缓存。
-   对象存储：持久化保存文件数据对象的后端。

这些缓存层的命中条件、缓存对象和一致性语义不同，不能简单合并成一个"缓存"。

------------------------------------------------------------------------

## 10. Chunk、Slice、Block：文件如何映射到对象存储

JuiceFS
不只是把每个文件原样上传成一个对象。它会把文件数据组织成逻辑片段，并映射到对象存储中的数据块。

常见概念包括 Chunk、Slice 和 Block。

### 10.1 三个概念的直观理解

  概念    作用                               初学者理解
  ------- ---------------------------------- ------------
  Chunk   文件逻辑空间的较大划分单元         大分段
  Slice   Chunk 内一段连续的文件数据范围     数据片段
  Block   Slice 数据进一步切分后的存储单元   实际数据块

JuiceFS 典型配置中，Chunk 常见大小为 64 MiB，Block 常见大小为 4
MiB。具体值可能随版本、配置或实现变化，阅读源码和排查线上问题时应以实际版本为准。

### 10.2 Chunk：逻辑空间划分

假设一个文件大小为 128 MiB，按 64 MiB 的 Chunk 组织，可以概念化为：

``` text
train.bin（128 MiB）
│
├── Chunk 0：文件偏移 0 ~ 64 MiB
│
└── Chunk 1：文件偏移 64 ~ 128 MiB
```

Chunk 主要用于组织文件的逻辑空间。

### 10.3 Slice：描述数据范围和布局

一个 Chunk 内的数据可能由一个或多个 Slice 组成。

例如：

``` text
Chunk 0
│
├── Slice A：偏移范围 0 ~ 16 MiB
├── Slice B：偏移范围 16 ~ 32 MiB
└── Slice C：偏移范围 32 ~ 64 MiB
```

Slice 是文件数据布局中的逻辑片段。文件被多次写入、覆盖、截断后，Slice
的布局可能发生变化。

因此，Slice 不应被理解成一个永远固定大小、与某个物理对象一一对应的文件。

### 10.4 Block：对象存储中的数据单元

Slice 数据还会进一步切分成 Block。Block
是对象存储读写和缓存管理中重要的数据单元。

例如一个 8 MiB 的 Slice，在 4 MiB Block 大小的示意下可以拆成两个 Block：

``` text
Slice A（8 MiB）
│
├── Block 0（4 MiB）
└── Block 1（4 MiB）
```

这只是便于理解的示意。真实布局还涉及 Slice ID、Block
索引、对象命名、偏移和长度等信息。

### 10.5 为什么要分层组织

假设一个 100 GiB 文件只读取其中 4
KiB。如果必须下载整个文件，效率会非常差。

通过元数据记录文件数据布局，Client 可以根据文件偏移定位对应 Chunk、Slice
和 Block，并结合缓存、预读策略获取需要的数据范围。

需要注意：应用请求 4 KiB，不代表对象存储网络请求一定只传输 4
KiB。实际读取粒度可能受到 Block 大小、预读、缓存和对象存储接口影响。

### 10.6 元数据与对象存储如何配合

元数据引擎保存的信息可以概念化为：

``` text
文件路径：/data/train.bin
inode：10086
size：128 MiB

Chunk 0:
  Slice 元信息
  数据块映射

Chunk 1:
  Slice 元信息
  数据块映射
```

对象存储保存实际数据对象：

``` text
objects/
  <object-for-block-0>
  <object-for-block-1>
  <object-for-block-2>
  ...
```

上面的对象名称仅为示意，不代表真实命名格式。

可以用图书馆类比：

-   Metadata Engine 像索引目录，告诉你书在哪里、书的结构是什么。
-   Object Storage 像仓库，保存真正的书页内容。
-   JuiceFS Client 根据索引找到并读取所需内容。

------------------------------------------------------------------------

## 11. 一次 write() 的基本过程

读取理解了，再看写入。

``` python
with open("/data/output.bin", "wb") as f:
    f.write(b"hello juicefs")
```

简化路径：

``` text
Application
    │
    ▼
write()
    │
    ▼
VFS
    │
    ▼
FUSE
    │
    ▼
JuiceFS Client
    │
    ▼
本地缓冲 / 数据组织
    │
    ▼
生成或更新 Slice / Block
    │
    ▼
上传数据块到对象存储
    │
    ▼
提交/更新元数据
```

实际写入路径还涉及写缓存、异步上传、文件关闭、fsync、事务提交和错误处理等细节。不同写入模式和配置会影响数据何时上传、何时提交元数据，以及调用者何时得到成功返回。

### 11.1 为什么数据和元数据不能随意乱序

假设元数据先记录某个数据块已经存在，但对象存储上传失败：

``` text
Metadata:
  Block 123 存在

Object Storage:
  Block 123 不存在
```

此时元数据指向了不存在的数据，文件系统就可能无法正确读取。

因此，文件系统必须协调数据上传与元数据提交，保证可见的文件布局不会指向未成功保存的数据。

可以从两个方面理解：

-   **数据路径**：将文件内容写入对象存储。
-   **元数据路径**：提交文件结构、Slice 布局和相关状态。

它们相互配合，但不是同一件事。

### 11.2 小文件为什么会对元数据造成压力

如果有大量小文件，可能出现大量：

-   创建和删除文件的元数据操作。
-   路径查找和目录操作。
-   inode、权限和属性查询。
-   文件打开与关闭。
-   数据块对象的创建和管理。

因此，即使小文件总数据量不大，也可能产生很高的元数据操作频率。

------------------------------------------------------------------------

## 12. 缓存体系与性能影响

JuiceFS 的性能不能只看对象存储带宽。读取路径上存在多个缓存层。

### 12.1 缓存层次

``` text
Application
    │
    ▼
Linux Page Cache（是否生效取决于配置和访问路径）
    │
    ▼
FUSE / JuiceFS Client
    │
    ▼
JuiceFS Client Cache（内存/本地磁盘等，依配置而定）
    │
    ▼
Object Storage
```

不同层缓存的内容、生命周期和一致性机制不同。

### 12.2 缓存命中带来的收益

第一次读取某个数据范围时，可能需要从远端对象存储获取数据。数据被缓存后，后续读取可能由本地缓存满足，从而降低网络延迟和对象存储请求量。

但缓存并不是免费的：

-   需要占用内存或本地磁盘。
-   需要缓存淘汰策略。
-   需要处理数据更新后的缓存一致性。
-   多个节点的本地缓存通常不是同一个全局缓存。
-   缓存容量不足或访问局部性差时，命中率可能不高。

### 12.3 预读

训练任务常见顺序读取场景。Client
可以根据访问模式预读后续数据，减少应用发出读取请求后才开始远端取数的等待。

预读过小可能无法隐藏网络延迟；预读过大则可能造成无用数据读取、缓存污染和带宽浪费。

### 12.4 需要区分的性能指标

  指标                含义
  ------------------- ----------------------------------------
  IOPS                每秒完成的 I/O 操作数
  Throughput          单位时间传输的数据量
  Latency             单次请求延迟
  Cache Hit Ratio     缓存命中比例
  Metadata QPS        元数据操作频率
  Network Bandwidth   网络带宽
  CPU Utilization     Client、FUSE 和业务进程的 CPU 使用情况

吞吐高不代表延迟低；IOPS 高也不代表大文件顺序读取吞吐一定高。

------------------------------------------------------------------------

## 13. 故障场景：Mount Pod 异常会怎样

假设一个节点上有两个业务 Pod，共享一个 JuiceFS 挂载：

``` text
Worker Node A
│
├── CSI Node Plugin
│
├── Mount Pod
│   └── JuiceFS Client
│
├── Training Pod A
│   └── /data
│
└── Training Pod B
    └── /data
```

如果 Mount Pod 或 JuiceFS Client 异常退出，可能出现：

1.  FUSE 用户态服务不再正常处理请求。
2.  业务 Pod 对挂载目录的访问可能阻塞、报错或返回 I/O 错误。
3.  同一个挂载实例的其他使用者也可能受到影响。
4.  CSI 组件可能检测异常并尝试恢复或重建挂载实例。
5.  业务进程是否能够继续运行，取决于 I/O
    状态、错误处理和应用自身的恢复能力。

必须区分：

-   Mount Pod 故障不等于对象存储中的数据丢失。
-   Mount Pod 重建不等于重新创建整个 JuiceFS 文件系统。
-   挂载恢复不等于业务进程自动恢复。
-   存储恢复不等于分布式训练任务无损恢复。

例如训练进程可能正在等待一个读取请求。即使客户端后来恢复，应用进程是否能从原有状态继续执行，也需要结合系统调用结果、训练框架和容错机制判断。

------------------------------------------------------------------------

## 14. 面向分布式训练的性能分析

假设训练集群有 8 个 Worker Node，每个节点运行 8 个训练 Worker，总计 64
个 Worker。

``` text
8 Worker Nodes
      │
      ├── 每节点一个 CSI Node Plugin
      │
      ├── 每节点按需运行 JuiceFS Mount 实例
      │
      └── 每节点多个训练 Worker
                │
                ▼
         共享访问 JuiceFS
                │
          ┌─────┴─────┐
          ▼           ▼
     Metadata      Object Storage
```

### 14.1 为什么 64 个 Worker 不一定需要 64 个 Client

在 Mount Pod 模式下，同一节点上使用相同 PV 的多个业务 Pod
可以复用节点级挂载实例。因此，客户端数量通常与节点和卷的使用情况相关，而不是简单等于业务进程数量。

但不要把"一个节点一个
Client"当作绝对规则：同一节点可能有多个不同卷、不同挂载配置或不同文件系统实例。

### 14.2 并发增加为什么不一定线性提升性能

64 个 Worker 同时读取数据，可能使多个层次成为瓶颈：

**元数据引擎**

-   大量文件打开、路径查找和属性查询。
-   大量小文件导致元数据操作频繁。
-   元数据连接池和服务端处理能力受限。

**对象存储**

-   请求并发过高。
-   单请求延迟较高。
-   请求速率或带宽受到后端限制。

**网络**

-   多节点共享网卡带宽。
-   存储网络与训练通信网络竞争。
-   网络拥塞和重传增加延迟。

**客户端与 FUSE**

-   Client CPU 消耗。
-   FUSE 请求处理开销。
-   用户态/内核态切换。
-   并发请求调度和锁竞争。

**本地缓存**

-   缓存容量不足。
-   缓存命中率不高。
-   多个任务争用本地 SSD。
-   冷启动时缓存尚未预热。

### 14.3 小文件与大文件的瓶颈不同

  场景                         常见关注点
  ---------------------------- ----------------------------------------
  大文件顺序读取               吞吐、预读、网络带宽、对象存储性能
  大文件随机读取               随机 I/O 延迟、Block 粒度、缓存命中
  海量小文件                   元数据 QPS、路径查找、文件打开关闭开销
  多 Worker 重复读取同一数据   本地缓存、数据局部性、缓存预热
  多节点同时冷读               对象存储并发、网络带宽、元数据压力

### 14.4 一个实际排查思路

当训练吞吐下降时，不要直接断定是 JuiceFS 慢。可以按层次定位：

1.  业务侧：DataLoader 是否成为瓶颈？CPU 是否忙于解码或数据增强？
2.  容器侧：Pod 是否出现 I/O 等待、错误或资源限制？
3.  节点侧：本地磁盘、网络、CPU 是否饱和？
4.  FUSE/Client 侧：挂载是否健康？Client
    CPU、请求延迟和缓存命中情况如何？
5.  元数据侧：元数据服务延迟、连接数和 QPS 是否异常？
6.  对象存储侧：请求延迟、限流、错误率和吞吐是否异常？

------------------------------------------------------------------------

## 15. 排查命令与学习源码的建议

### 15.1 查看 JuiceFS CSI Pod

``` bash
kubectl -n kube-system get pods -o wide | grep juicefs
```

查看相关工作负载：

``` bash
kubectl -n kube-system get ds,deploy,sts | grep juicefs
```

具体命名空间和标签应以实际安装为准。

### 15.2 查看 Pod 中有哪些容器

``` bash
kubectl -n kube-system get pod <juicefs-csi-node-pod> \
  -o jsonpath='{.spec.containers[*].name}'
```

查看 Mount Pod：

``` bash
kubectl get pods -A | grep juicefs
```

不要假设 Mount Pod 一定在 `kube-system` 命名空间，实际位置取决于 CSI
Driver 配置。

### 15.3 查看挂载点

在 Worker Node 上：

``` bash
findmnt | grep -i juicefs
```

也可以：

``` bash
mount | grep -i juicefs
```

在容器中查看：

``` bash
cat /proc/self/mountinfo
```

`mountinfo` 可以帮助理解当前进程 Mount Namespace 中的挂载树。

### 15.4 查看 Namespace

``` bash
lsns -t mnt
```

查看某个进程的 Namespace：

``` bash
readlink /proc/<PID>/ns/mnt
```

### 15.5 查看 FUSE 设备

``` bash
ls -l /dev/fuse
```

注意：业务 Pod 不一定需要直接持有 `/dev/fuse`。在 Mount Pod 模式下，FUSE
Client 通常运行在独立的挂载容器中。

### 15.6 建议的源码阅读顺序

不要一开始就试图读完整个 JuiceFS 仓库。建议沿着问题逐步深入：

**第一步：CSI Driver**

重点关注：

-   Controller 服务如何处理 CreateVolume/DeleteVolume。
-   Node 服务如何处理 NodeStageVolume/NodePublishVolume。
-   Mount Pod 是如何创建、复用和清理的。
-   宿主机挂载目录如何组织。
-   HostPath 和 Mount Propagation 参数如何设置。

**第二步：Linux 挂载机制**

重点理解：

-   Mount Namespace。
-   `mount()` 系统调用。
-   Bind Mount。
-   Shared/Slave/Private mount。
-   `/proc/<pid>/mountinfo`。

**第三步：FUSE**

重点理解：

-   `/dev/fuse`。
-   FUSE 请求与响应。
-   LOOKUP、OPEN、READ、WRITE 等操作。
-   内核与用户态之间的请求传递。

**第四步：JuiceFS Client**

重点追踪：

``` text
FUSE READ
    ↓
Client 文件读取逻辑
    ↓
Chunk / Slice 定位
    ↓
Block 读取
    ↓
缓存检查
    ↓
对象存储
```

**第五步：性能与容错**

重点关注：

-   元数据缓存。
-   数据缓存。
-   预读。
-   并发控制。
-   请求重试。
-   Mount Pod 异常恢复。
-   业务进程遇到 I/O 错误时的行为。

------------------------------------------------------------------------

## 16. 总结：把所有概念串起来

最后，用两条链路总结 JuiceFS 在 Kubernetes 中的工作方式。

### 16.1 控制面：存储如何挂进 Pod

``` text
PVC / PV / StorageClass
          │
          ▼
Kubernetes 存储控制器
          │
          ▼
CSI Controller
          │
          ▼
Kubelet 调用 CSI Node Plugin
          │
          ▼
准备/复用 JuiceFS Mount
          │
          ▼
Mount Pod 运行 JuiceFS Client
          │
          ▼
FUSE 挂载建立
          │
          ▼
挂载传播到宿主机
          │
          ▼
Kubelet 将挂载发布到业务 Pod
          │
          ▼
业务容器得到 /data
```

### 16.2 数据面：一次文件读取如何到达对象存储

``` text
PyTorch / Python
       │
       ▼
open() / read()
       │
       ▼
Linux System Call
       │
       ▼
VFS
       │
       ▼
FUSE Kernel
       │
       ▼
/dev/fuse
       │
       ▼
JuiceFS Client
       │
       ├── 检查缓存
       │
       ├── 查询元数据布局
       │
       └── 定位 Chunk / Slice / Block
                    │
                    ▼
              Object Storage
                    │
                    ▼
              返回数据给应用
```

### 16.3 核心概念速查表

  概念                一句话解释
  ------------------- --------------------------------------------------
  CSI                 Kubernetes 与存储插件之间的标准接口
  CSI Controller      处理集群级 Volume 生命周期操作
  CSI Node Plugin     处理节点级挂载和卸载
  Mount Pod           承载 JuiceFS Client 的独立 Pod（Mount Pod 模式）
  Mount Namespace     隔离进程看到的挂载树
  HostPath            将宿主机目录映射到 Pod
  Mount Propagation   在相关挂载点之间传播挂载事件
  Bind Mount          将已有目录/挂载点映射到另一个路径
  VFS                 Linux 统一文件系统接口层
  inode               文件对象及其属性信息
  dentry              路径名称与 inode 的关联
  `struct file`       一次打开文件的内核对象
  FUSE                用户态文件系统与 Linux 内核交互的机制
  `/dev/fuse`         FUSE 内核与用户态 Client 通信的重要接口
  JuiceFS Client      实现文件系统逻辑并访问后端存储
  Chunk               文件逻辑空间的较大划分单元
  Slice               Chunk 内描述一段文件数据范围的逻辑片段
  Block               Slice 数据进一步组织的块单元
  Metadata Engine     保存文件系统元数据和数据布局
  Object Storage      保存实际文件数据对象
  Page Cache          Linux 内核的文件数据缓存
  JuiceFS Cache       JuiceFS Client 管理的缓存

### 16.4 最重要的理解

JuiceFS 并不是简单地把对象存储"伪装成一个目录"。

它实际上由多个层次协作完成：

1.  Kubernetes 通过 CSI 管理卷的生命周期。
2.  JuiceFS CSI Node Plugin 协调节点上的挂载。
3.  Mount Pod 中的 JuiceFS Client 建立用户态文件系统。
4.  Linux 通过 Mount Namespace、Mount Propagation 和 Bind Mount
    管理挂载可见性。
5.  VFS 为应用提供统一文件操作接口。
6.  FUSE 把内核文件请求交给用户态 JuiceFS Client。
7.  JuiceFS Client 根据元数据定位数据块，并通过缓存和对象存储完成读写。

当你能够沿着这条链路解释一次 `read("/data/train.bin")`，就已经从"知道
JuiceFS 是什么"迈到了"理解 JuiceFS 如何工作"。

------------------------------------------------------------------------

## 参考资料

建议结合实际部署版本阅读官方文档和源码，尤其注意不同版本在 CSI
部署模式、挂载参数和客户端实现上的差异。

-   JuiceFS 官方文档：<https://juicefs.com/docs/>
-   JuiceFS CSI Driver 文档：<https://juicefs.com/docs/csi/>
-   JuiceFS GitHub：<https://github.com/juicedata/juicefs>
-   JuiceFS CSI Driver
    GitHub：<https://github.com/juicedata/juicefs-csi-driver>
-   Linux Kernel FUSE
    文档：<https://www.kernel.org/doc/html/latest/filesystems/fuse.html>
-   Kubernetes CSI 文档：<https://kubernetes-csi.github.io/docs/>
-   Kubernetes Volumes
    文档：<https://kubernetes.io/docs/concepts/storage/volumes/>
-   Kubernetes Persistent Volumes
    文档：<https://kubernetes.io/docs/concepts/storage/persistent-volumes/>

## 附录：多写一个字节，JuiceFS 会多出什么？

第 10 节区分了 Chunk、Slice 和 Block。这里用真实的 JuiceFS 客户端做一个边界实验：把一个 4 MiB 文件加长一个字节，观察对象数量和元数据是否一起变化。

**实测环境。** 2026-12-09，macOS arm64，JuiceFS 社区版 1.2.3。每轮都创建独立的临时卷，以 SQLite 记录元数据，用本地目录充当对象存储后端，Block 设为 4 MiB，关闭压缩。通过 `juicefs sync` 和 `jfs://` 写入三个文件，再由新启动的客户端读回。这个入口直接调用 JuiceFS 客户端，实验覆盖元数据和对象布局；Kubernetes CSI、Linux VFS/FUSE 挂载及远端对象存储延迟不在这次实测范围内。[JuiceFS 客户端版本](https://github.com/juicedata/juicefs/releases/tag/v1.2.3) · [JuiceFS 数据读写流程](https://juicefs.com/docs/community/internals/io_processing/)

| 输入文件大小 | 元数据中的 Chunk 编号 | Slice 数 | 对象后端实际保存的数据 Block | 读回校验 |
| --- | --- | ---: | --- | --- |
| 4 MiB | 0 | 1 | 1 个，4 MiB | SHA-256 一致 |
| 4 MiB + 1 B | 0 | 1 | 2 个，4 MiB 和 1 B | SHA-256 一致 |
| 64 MiB + 1 B | 0、1 | 2 | 17 个，前 16 个各 4 MiB，最后 1 B | SHA-256 一致 |

这张表有两套独立证据。先用 `juicefs dump` 导出元数据，按文件找到 Chunk 及其 Slice ID，再用这些 ID 到对象后端的 `chunks/` 目录里逐个核对数据块编号和实际文件长度。最后，逐文件比较原始输入和读回内容的 SHA-256。整个实验在三个全新的卷上各跑一遍，三轮结果一致。

**看第二行。** 多出来的一个字节触及下一个 Block，客户端为同一个 Slice 写了第二个数据对象。文件仍在编号 0 的 Chunk 里。再看第三行：前 64 MiB 刚好填满一个 Chunk，最后一个字节进入编号 1 的 Chunk。这组顺序写入中每个 Chunk 都只有一个 Slice；观察随机覆盖写或分多次刷新的文件时，应重新查看 Slice 列表。

### 在本机复现

下载脚本，准备 JuiceFS 1.2.3 和 Python 3.11 或更高版本。脚本只使用 Python 标准库，会在临时目录中格式化实验卷，并在结束后清理。输出包括每个文件的 Chunk 编号、Slice 数、Block 数、尾块字节数和校验值。[下载实验脚本](/examples/juicefs-block-boundaries.py)

```bash
python3 juicefs-block-boundaries.py --juicefs /path/to/juicefs
```
