---
layout: post
title: "Longhorn 入门：从创建 PVC 到三副本写入与故障恢复"
date: 2026-12-23 19:37:01
categories: [Kubernetes]
tags: [Longhorn, Kubernetes, 分布式存储, 故障恢复]
description: "同一个三副本卷，副本节点断网和挂载节点断网，为什么结果不同？从一个 PVC 出发，跟踪块设备挂载、同步写入和副本重建。"
mermaid: true
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# Longhorn 入门：从创建 PVC 到三副本写入与故障恢复

在一个三节点 Kubernetes 集群里，一个 Pod 跑在节点 A 上，向 `/workspace/hello.txt` 写了一行字。节点 B 和 C 上也有这个卷的副本。考虑两种故障。

- 拔掉 C 的网线，A 上的 Pod 还能写吗？
- 如果断网的是 A，B 上明明有完整的数据，为什么新 Pod 还可能卡在 `ContainerCreating`？

关键在于区分两件事。**副本决定数据还在哪里，挂载关系决定哪个节点现在能使用这块盘。** 前一种故障主要考验副本容错，后一种还需要 Kubernetes 和 Longhorn 协调，把卷安全地交给另一个节点。

Longhorn 是为 Kubernetes 设计的分布式块存储系统。本文以 [Longhorn v1.13.1](https://longhorn.io/docs/1.13.1/concepts/) 的 **V1 数据引擎**为例，使用普通 Linux 容器、`ReadWriteOnce`（RWO）、`Filesystem` 和 ext4。源码链接固定到该版本，文中的设备路径、耗时和状态值用于说明机制。

## 1. 一个目录背后，谁在管理卷，谁在搬数据？

### 1.1 控制面和数据面如何分工？

应用看到的是目录，ext4 看到的是一块逻辑磁盘。Longhorn 把这块磁盘上的数据同步复制到多台机器的本地盘上。使用者只需要申请一块卷，无须在程序里实现多份写入。

先看挂载完成后的状态。图中虚线表示管理操作，实线表示业务数据经过的路径。

```mermaid
flowchart TB
    subgraph CP["控制面"]
        K["Kubernetes 与 CSI"] -.-> M["Longhorn Manager"]
        M -.-> CR["卷、引擎和副本的期望状态"]
    end
    subgraph A["节点 A · 业务与引擎"]
        P["Pod 中的 /workspace"] --> F["ext4 与 Linux 块设备"]
        F -->|"本机 iSCSI"| E["这个卷的 Engine"]
    end
    CR -.->|"控制器协调实例"| E
    E -->|"本节点"| RA["A 的副本 · SSD"]
    E -->|"跨节点 TCP"| RB["B 的副本 · SSD"]
    E -->|"跨节点 TCP"| RC["C 的副本 · SSD"]
    classDef storage fill:#e7f6ee,stroke:#338059,color:#133f2c
    class RA,RB,RC storage
    style E fill:#e3efff,stroke:#3265ac,color:#113a70
```

控制面负责把卷准备好，数据面负责处理每一次块读写。沿着图找一遍，就能看出哪几个组件会影响读写延迟。

| 组件 | 负责什么 | 读写文件时会经过它吗 |
|---|---|---|
| CSI 插件 | 实现 Kubernetes 的容器存储接口，负责建卷、附加和挂载等操作 | 挂载完成后，普通读写不经过它 |
| Longhorn Manager | 监听资源变化，调度副本，协调卷的附加、分离与故障恢复 | 不经过 |
| Instance Manager | 在各节点上托管 V1 Engine 和 Replica 进程 | 业务 I/O 由它托管的进程处理 |
| Engine | 为一个卷提供块设备入口，分发读写并处理副本错误 | 经过 |
| Replica | 在本地磁盘上保存这个卷的数据与快照链 | 正常写入会到达所有可写副本，读取通常只需一个 |

**一个卷有独立的 Engine，但不必为每个 Engine 单独创建 Pod。** V1 下，一个 Instance Manager Pod 可以托管多个卷的 Engine 和 Replica 进程。这也解释了为什么重启 `longhorn-manager` 和重启 `instance-manager` 的影响差别很大。前者短暂离线时，正在工作的 I/O 路径通常仍然可用。后者退出时，它托管的进程也会退出，可能影响多个卷。

### 1.2 三副本把 100 GiB 分成了三份吗？

假设卷的逻辑容量是 100 GiB。每个完整副本都能表示整个卷的 100 GiB 逻辑地址空间。三个副本各自保存同一批数据块，应用看到的总容量仍然是 100 GiB。

V1 使用[稀疏文件](https://longhorn.io/docs/1.13.1/nodes-and-volumes/volumes/volume-size/)按需分配空间。在默认数据目录下，一个副本通常位于 `/var/lib/longhorn/replicas/<副本目录>/`，包含当前可写层 `volume-head-*.img`、快照层以及元数据。若只写过 10 GiB 不重复的块，忽略文件系统、快照和元数据开销，三个副本合计约占 30 GiB。

**即使容器里有 `/workspace/hello.txt`，你也不会在宿主机的副本目录下找到同名文件。** 文件名、目录和 inode 由卷内的 ext4 解释。Replica 处理的是数据块及偏移量。

## 2. Longhorn Manager 为什么采用 DaemonSet？

Longhorn 通过 Kubernetes 的自定义资源定义（CRD）注册了 Volume、Engine 和 Replica 等资源。Manager 里的控制器持续比较资源的期望状态和实际状态，这个过程叫作协调（Reconcile）。例如，卷希望维持三个副本，实际只有两个健康副本，控制器就要判断能否补上第三个。

假设用一个有两个副本的 Deployment 部署 Manager，Kubernetes 把两个 Pod 分别放在 A、B。它们通过 API Server 都能看到节点 C 的对象，但在 A 上检查 `/var/lib/longhorn` 的剩余空间，读到的仍是 A 的磁盘信息。C 上那块盘的 UUID、可用空间和遗留副本目录，得由能访问 C 本机环境的进程来检查。

Longhorn 把这份节点工作放进了 Manager。[DaemonSet](https://kubernetes.io/zh-cn/docs/concepts/workloads/controllers/daemonset/) 保证每个符合调度条件的节点都有一个 Manager Pod，新节点加入时也能自动补上。单纯把 Deployment 的副本数设成节点数，无法表达这种逐节点覆盖的要求。

### 2.1 源码里有一道本机检查

先看 [Manager 的 DaemonSet 模板](https://github.com/longhorn/longhorn/blob/v1.13.1/chart/templates/daemonset-sa.yaml#L63-L133)。它通过 `hostPath` 挂载宿主机的 `/dev`、`/proc` 和 `/var/lib/longhorn` 等目录，再通过 Downward API 注入本机名称。

```yaml
env:
  - name: NODE_NAME
    valueFrom:
      fieldRef:
        fieldPath: spec.nodeName
```

[启动代码](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/app/daemon.go#L307-L347)读出节点名，作为 `currentNodeID` 传给 `StartNodeLocalControllers`。于是 A 上的控制器有了自己的身份 `node-a`。

在 [NodeController.syncNode](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/node_controller.go#L453-L510) 中，控制器先处理一些从 Kubernetes 就能判断的状态，然后遇到这段代码。

```go
if nc.controllerID != node.Name {
    return nil
}
```

后面才是 `createDiskMonitor()`、`createEnvironmentCheckMonitor()` 和 `syncDiskStatus()`。当 A 的 Manager 收到 C 的资源变化时，它可以处理公共状态，但会在这里返回。C 的 Manager 才会继续采集 C 的磁盘信息，更新 `status.diskStatus`。

```mermaid
flowchart TD
    Event["节点 C 的资源状态变化"] --> Shared["控制器处理公共状态"]
    Shared --> Local{"当前 Manager 在 C 上吗？"}
    Local -->|"否，位于 A 或 B"| Skip["跳过 C 的本地检查"]
    Local -->|"是"| Probe["读取磁盘标识与空间信息"]
    Probe --> State["更新 C 的 diskStatus"]
    State --> Schedule["供副本调度使用"]
```

### 2.2 三个 Manager 都看见同一个卷，谁来管？

本机磁盘可以按节点名分工，卷的挂载节点却可能变化。Longhorn 另外用 `status.ownerID` 记录哪个 Manager 当前负责协调这个卷。

| Volume 字段 | 它回答的问题 | 示例 |
|---|---|---|
| `spec.nodeID` | 希望把卷附加到哪里？ | `node-a` |
| `status.currentNodeID` | Longhorn 当前记录的附加节点是哪台？ | `node-a` |
| `status.ownerID` | 哪台节点上的 Manager 正在协调这个卷？ | `node-a` |

稳定运行时这三个值经常相同。迁移、分离或故障恢复期间，它们可能不同。尤其要注意，**管理权转移不代表旧节点已停止写盘。**

[VolumeController.syncVolume](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/volume_controller.go#L366-L385) 的关键判断可简化为下面几行。为突出分支，这里省略了部分错误处理。

```go
isResponsible, err := c.isResponsibleFor(volume, defaultEngineImage)
if err != nil || !isResponsible {
    return err
}
if volume.Status.OwnerID != c.controllerID {
    volume.Status.OwnerID = c.controllerID
    volume, err = c.ds.UpdateVolumeStatus(volume)
    if err != nil {
        if apierrors.IsConflict(errors.Cause(err)) {
            return nil
        }
        return err
    }
}
```

对于普通 V1 卷，控制器[优先选择满足引擎镜像等条件的目标节点](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/volume_controller.go#L7323-L7389)。如果首选节点和现任 Owner 都不可用，其他符合条件的 Manager 可以尝试接管。

假设 B 和 C 都符合[接管条件](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/controller_manager.go#L339-L354)，并且同时读到了同一个旧版本。下面用 v 和 v′ 表示前后两个版本的 `resourceVersion`。

```mermaid
sequenceDiagram
    participant B as Manager B
    participant K as API Server
    participant C as Manager C
    K-->>B: 卷的旧版本 v
    K-->>C: 卷的旧版本 v
    B->>K: 基于 v 更新 ownerID 为 B
    K-->>B: 更新成功，返回新版本 v′
    C->>K: 基于 v 更新 ownerID 为 C
    K-->>C: 返回 409 Conflict
    C->>C: 结束本轮处理
    B->>B: 继续协调该卷
```

API Server 使用版本号检查并发更新，只有先成功写入的 B 能沿着这轮逻辑继续处理。分工以卷为单位，B 管理这个卷的同时，C 仍可负责其他卷。

### 2.3 全局工作可以交给 Deployment 吗？

可以。自 [Longhorn v1.13.0](https://longhorn.io/docs/1.13.1/important-notes/) 起，集群级的 Kubernetes Pod 和 PV 控制器已经迁入 `longhorn-global-manager` Deployment。默认三个副本，由一个选出的 Leader 执行这两项工作，减少每个节点重复监听全量 Pod 的开销。

[两组控制器的启动入口](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/controller_manager.go#L245-L269)说明了划分依据。节点检查需要逐机覆盖，卷协调可以按资源分工，而全局 Pod、PV 监听可以集中运行。

## 3. 从 PVC 到容器里的 /workspace

回到开头的文件。先准备一个可以反复重建的单副本 Deployment，它的 Pod 使用同一个 PVC。这里的 **1 个 Pod 副本**决定运行几个应用实例，**3 个存储副本**决定同一个卷的数据存几份，两个数字互相独立。

### 3.1 准备一个最小实验

以下操作适合已经装好 Longhorn 的测试集群。StorageClass 定义了动态创建卷时使用的驱动和参数。先检查集群已有的存储类和可用节点。

```bash
kubectl get storageclass longhorn -o yaml
kubectl -n longhorn-system get nodes.longhorn.io
```

示例假设 `longhorn` 这个 StorageClass 使用 `driver.longhorn.io`，有效配置为 V1、ext4、三个副本和 `Immediate` 绑定模式。实际参数以集群的 [StorageClass 配置](https://longhorn.io/docs/1.13.1/references/storage-class-parameters/) 和 Longhorn 设置为准。指定副本数为 3 也要检查实际落点，才能确认三个副本分布在三台不同的机器上。

将下面的内容保存为 `lh-demo.yaml`。为方便实验，这里只申请 1 GiB。

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: lh-demo
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: workspace
  namespace: lh-demo
spec:
  storageClassName: longhorn
  accessModes: [ReadWriteOnce]
  volumeMode: Filesystem
  resources:
    requests:
      storage: 1Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: writer
  namespace: lh-demo
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app: lh-writer
  template:
    metadata:
      labels:
        app: lh-writer
    spec:
      containers:
        - name: writer
          image: busybox:1.37.0
          command: ["sh", "-c", "while true; do sleep 3600; done"]
          volumeMounts:
            - name: data
              mountPath: /workspace
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: workspace
```

```bash
kubectl apply -f lh-demo.yaml
kubectl -n lh-demo get pvc,pod -o wide
kubectl -n lh-demo rollout status deployment/writer --timeout=5m
```

Kubernetes 会调度 Pod。下文把实际选中的节点叫作 A。`Recreate` 让更新 Deployment 时旧 Pod 先退出，方便观察同一个卷如何被重新使用。

> [RWO](https://kubernetes.io/zh-cn/docs/concepts/storage/persistent-volumes/) 限制的是同时以读写方式挂载的节点数，同一节点上仍可能有多个 Pod 使用它。普通 Longhorn RWX 共享文件卷会引入 [Share Manager 和 NFSv4.1](https://longhorn.io/docs/1.13.1/nodes-and-volumes/volumes/rwx-volumes/)，下面的本机块设备路径适用于本例的 RWO 卷。

### 3.2 一次挂载分成四步

PVC 是应用提出的存储申请，PV 是 Kubernetes 中表示那块持久存储的对象。它们绑定后，Kubernetes 知道了该用哪个卷。接下来还要把这块盘交给节点，再交给 Pod。

```mermaid
sequenceDiagram
    participant K as K8s 存储组件
    participant C as Longhorn CSI
    participant M as Longhorn 控制器
    participant N as 节点 A
    K->>C: CreateVolume
    C->>M: 请求创建卷
    M-->>C: 返回卷 ID
    C-->>K: 返回卷 ID，供创建 PV 使用
    Note over K,N: PVC 与 PV 绑定，Pod 被调度到 A
    K->>C: ControllerPublishVolume
    C->>M: 请求把卷附加到 A
    M->>N: 协调 Engine 连接各副本
    N-->>M: 块设备就绪
    M-->>C: 卷已附加
    C-->>K: 附加成功
    N->>C: kubelet 调用 NodeStageVolume
    C->>N: 检查文件系统，挂到暂存目录
    N->>C: kubelet 调用 NodePublishVolume
    C->>N: 绑定挂载到 Pod 的卷目录
    Note over N: 容器运行时映射到 /workspace
```

**第一步，`CreateVolume` 创建卷。** [external-provisioner](https://kubernetes-csi.github.io/docs/external-provisioner.html) 观察到需要动态制备的 PVC，调用 CSI。Longhorn 的 [CreateVolume](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/csi/controller_server.go#L355-L383) 通过 `cs.apiClient.Volume.Create(vol)` 请求创建卷。Kubernetes 最终把返回的卷 ID 记录在 PV 的 `spec.csi.volumeHandle` 里。PVC 显示 `Bound` 时，后面的三步仍可能没有完成。

**第二步，`ControllerPublishVolume` 把卷附加到 A。** Kubernetes 创建 `VolumeAttachment`，由 [external-attacher](https://kubernetes-csi.github.io/docs/external-attacher.html) 调用 CSI。这里有两个名字很像的对象。

| 对象 | 表达什么 |
|---|---|
| `volumeattachments.storage.k8s.io` | Kubernetes 希望 CSI 驱动把某个卷附加到指定节点 |
| `volumeattachments.longhorn.io` | Longhorn 记录各方的附加请求，每份请求称为一个 attachment ticket |

沿着源码追踪，CSI 的 [publishVolume](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/csi/controller_server.go#L658-L677) 调用 `ActionAttach`。[VolumeManager.Attach](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/manager/volume.go#L323-L343) 写入带目标节点的 ticket。等到卷满足附加条件，[VolumeAttachmentController](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/volume_attachment_controller.go#L718-L741) 才会选中请求并设置 `vol.Spec.NodeID`。

然后 [VolumeController](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/volume_controller.go#L2919-L3079) 协调启动已调度的 Replica，将可用副本的地址交给 Engine，并让它在目标节点运行。本机的 iSCSI 连接让 Linux 把 V1 Engine 提供的存储识别为一块盘，通常可通过 `/dev/longhorn/<卷名>` 访问。**A 到 B、C 的副本流量由 Engine 发送，Pod 无须分别连接三台机器上的副本。**

**第三步，`NodeStageVolume` 在节点上挂载文件系统。** kubelet 调用节点侧 CSI 插件。插件取出设备路径并检查已有文件系统。在这个新卷上，首次使用时创建 ext4，再挂到节点暂存目录 `stagingTargetPath`。已有文件系统的卷重新挂载时会复用原来的文件系统，见 [nodeStageMountVolume](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/csi/node_server.go#L395-L415)。

**第四步，`NodePublishVolume` 让 Pod 使用该挂载。** [NodePublishVolume](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/csi/node_server.go#L266-L285) 的核心就是一次绑定挂载。以下代码为节选，省略只读和额外挂载参数的处理。

```go
mountOptions := []string{"bind"}
// 省略挂载选项处理
if err := mounter.Mount(stagingTargetPath, targetPath, "", mountOptions); err != nil {
    return nil, status.Errorf(codes.Internal, "failed to bind mount volume %v", volumeID)
}
```

绑定挂载让同一份文件系统内容出现在 Pod 专属卷目录下。接着容器运行时把它映射为 `/workspace`。这个过程没有复制整个卷，也不会为每个 Pod 再创建一套 ext4。

### 3.3 沿着卷 ID 查一遍

下面的命令把 Kubernetes 对象与 Longhorn 对象串起来。后面的排查示例会复用本段的 shell 变量。

```bash
PV=$(kubectl -n lh-demo get pvc workspace -o jsonpath='{.spec.volumeName}')
VOL=$(kubectl get pv "$PV" -o jsonpath='{.spec.csi.volumeHandle}')
echo "PV=$PV  Longhorn volume=$VOL"

kubectl -n longhorn-system get volumes.longhorn.io "$VOL" \
  -o custom-columns='STATE:.status.state,HEALTH:.status.robustness,TARGET:.spec.nodeID,CURRENT:.status.currentNodeID,OWNER:.status.ownerID'

kubectl -n longhorn-system get replicas.longhorn.io -l "longhornvolume=$VOL" \
  -o custom-columns='REPLICA:.metadata.name,NODE:.spec.nodeID,DISK:.spec.diskPath,PROCESS:.status.currentState'

kubectl -n longhorn-system get engines.longhorn.io -l "longhornvolume=$VOL" \
  -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.status.replicaModeMap}{"\n"}{end}'

kubectl -n lh-demo exec deployment/writer -- df -h /workspace
```

重点看三处。卷的 `state` 应为 `attached`，`robustness` 在副本齐全时应为 `healthy`。副本的 `NODE` 列告诉你三份数据分布在哪里。Engine 的 `replicaModeMap` 则告诉你哪些副本真正参与读写。一个进程显示 `running` 时，它仍可能在补历史数据。

## 4. 写一行文字，为什么要等最慢的副本？

先让实验 Pod 写入一条能识别来源的记录。

```bash
kubectl -n lh-demo exec deployment/writer -- sh -c \
  'echo "written by $(hostname)" > /workspace/hello.txt && sync && cat /workspace/hello.txt'
```

应用调用 `write()` 时，Linux 可能先将数据写入页缓存就返回。示例里的 `sync` 会请求系统回写脏数据。应用若需要确认某个文件的数据已持久化，应关注 `fsync()` 的返回值和底层设备的刷新语义。

接下来只跟踪 ext4 下发的**一次块写入**。一次文件操作可能产生多个数据块、日志和元数据请求，图中只画其中一个。

### 4.1 一次块写入如何分成三路？

假设三个副本都是 `RW`，Engine 收到一条写请求，要从某个偏移量开始写入 4 KiB 数据。

```mermaid
sequenceDiagram
    participant K as 节点 A 块设备
    participant E as Engine
    participant A as 副本 A
    participant B as 副本 B
    participant C as 副本 C
    K->>E: 写入一段数据
    par 写 A
        E->>A: WriteAt(data, offset)
        A-->>E: 成功，耗时 1 ms
    and 写 B
        E->>B: WriteAt(data, offset)
        B-->>E: 成功，耗时 2 ms
    and 写 C
        E->>C: WriteAt(data, offset)
        C-->>E: 成功，耗时 8 ms
    end
    E->>E: 汇总各路结果
    E-->>K: 块请求完成
```

在 [MultiWriterAt.WriteAt](https://github.com/longhorn/longhorn-engine/blob/v1.13.1/pkg/controller/multi_writer_at.go#L37-L72) 中，每个写入目标对应一个 goroutine。下面保留了原函数里负责并发和等待的部分。

```go
wg := sync.WaitGroup{}
for i, w := range m.writers {
    wg.Add(1)
    go func(index int, w io.WriterAt) {
        wn, err := w.WriteAt(p, off)
        if err != nil {
            errs[index] = err
            wbs[index] = wn
        }
        wg.Done()
    }(i, w)
}
wg.Wait()
```

三次调用并发执行，所以例子里并发阶段约为 `max(1, 2, 8) = 8 ms`，加上分发和汇总开销。`wg.Wait()` 要等各路调用返回，前两路在 2 ms 内成功时，Engine 仍会等 C。若 C 长时间无响应，等待还可能持续到请求报错或超时。

**同步复制要区分“等哪些请求返回”和“出现错误后整次请求怎么判定”。** 前者由 `MultiWriterAt` 处理，后者由 Engine 的错误处理逻辑决定。三副本写入没有固定的“两票成功就立刻返回”规则。

### 4.2 读请求为什么只需要一个副本？

先看 [replicator.buildReaderWriterUnmappers](https://github.com/longhorn/longhorn-engine/blob/v1.13.1/pkg/controller/replicator.go#L178-L206) 如何构造读写列表。省略地址索引和空间回收逻辑后，核心条件只有两个。

```go
if b.mode != types.ERR {
    writers = append(writers, b.backend)
}
if b.mode == types.RW {
    readers = append(readers, b.backend)
}
```

| Engine 记录的模式 | 参与普通读 | 接收新写入 | 含义 |
|---|---|---|---|
| `RW` | 是 | 是 | 已具备完整数据，可以正常服务 |
| `WO` | 否 | 是 | 正在重建，历史数据可能还不完整 |
| `ERR` | 否 | 否 | 已从正常 I/O 路径中排除 |

当读取没有命中 Linux 页缓存、请求到达 Engine 时，[replicator.ReadAt](https://github.com/longhorn/longhorn-engine/blob/v1.13.1/pkg/controller/replicator.go#L97-L127) 会用下面一行选取起始副本。

```go
r.next = (r.next + 1) % readersLen
```

这相当于在 `RW` 列表中轮询。一次读取成功就停止，失败时会尝试列表中的下一个副本，并把遇到的错误交给上层处理。即使 A 上有本地副本，某次读取也可能走网络到 B。

### 4.3 副本内部如何找到最新数据？

每个 V1 副本都有一个当前可写层，称为 Head。创建快照时，过去的内容成为历史层，后续改动写到新 Head。假设一个卷只有四个块，先后创建两次快照。

| 数据层 | 块 0 | 块 1 | 块 2 | 块 3 |
|---|---|---|---|---|
| 当前 Head | — | — | — | F |
| 较新快照 | — | E | — | — |
| 较旧快照 | A | B | C | D |
| **应用读到的结果** | **A** | **E** | **C** | **F** |

表里的横线表示这一层没有覆盖该块。读块 1 时，Head 没有内容，较新快照里的 E 就是所需版本。为了减少反复查找，V1 的 [diffDisk.lookup](https://github.com/longhorn/longhorn-engine/blob/v1.13.1/pkg/replica/diff_disk.go#L297-L325) 会在内存中记录块所在的层。

这套分层机制也回答了重建时最难的一个问题。**旧数据还没复制完，业务又改了同一块，旧内容会不会把新写入覆盖掉？**

## 5. 节点 C 失联，副本如何边写边修？

先假设 C 只承载副本。A 上的业务 Pod、块设备和 Engine 都还在，B 也正常。

### 5.1 从健康变为降级

假设写入 C 的调用最终返回普通后端 I/O 错误。Engine 的 [handleErrorNoLock](https://github.com/longhorn/longhorn-engine/blob/v1.13.1/pkg/controller/control.go#L1320-L1369) 会把相应故障副本设为 `ERR`。如果仍有正常的 `RW` 副本，常规的部分后端错误可以被处理掉，应用这次写入仍有可能成功。磁盘写满等情况另有专门的判断，不能一概而论。

此时卷可能同时显示 `attached` 和 `degraded`。前者说明卷仍附加在节点上，后者说明健康副本数不足。A、B 可继续处理业务，冗余度已经下降。

Manager 接下来会尝试补足副本。Longhorn 可能等待故障副本回来，以便复用已有数据，等待策略可查看 [Replica Replenishment Wait Interval](https://longhorn.io/docs/1.13.1/references/settings/)。如果要求不同节点各放一份，集群又只有 A、B、C，C 离线时只剩两个可用节点。此时需要等 C 恢复或增加合适的节点，才能重新获得三台机器上的三份副本。

### 5.2 为什么重建时能继续写？

假设 C 恢复了，Longhorn 选中它作为重建目标。图中以 A 作为健康数据源，B 继续正常服务。

```mermaid
sequenceDiagram
    participant E as Engine
    participant S as 健康副本 A
    participant T as 重建目标 C
    Note over E,T: 短暂协调 I/O，建立一致的快照边界
    E->>S: 固定历史数据，切换到新 Head
    E->>T: 以 WO 加入，准备新的 Head
    par 接收业务新写入
        E->>S: 写入新 Head
        E->>T: 写入新 Head
    and 后台补齐历史数据
        S->>T: 同步所需的快照层
    end
    T-->>E: 历史同步完成，申请校验
    E->>E: 校验快照链
    E->>T: 通过后切换为 RW
```

把上一节的块 1 带入这个过程。开始重建时，快照里的块 1 存的是 E。同步进行到一半，业务把块 1 改成 G。

1. C 已经加入写入列表，所以 G 会进入 C 的新 Head。
2. 后台即使稍后才把包含 E 的旧快照传到 C，E 也保存在历史层中。
3. 等 C 恢复读服务，读块 1 时先看到 Head 里的 G，历史层的 E 不会覆盖它。

**快照把历史数据和新写入分开，WO 模式让尚未补齐历史的副本暂时不参与读取。** 两者配合，卷只需在建立同步边界等环节短暂协调 I/O，后续大部分传输可以在后台完成。重建仍会占用网络和磁盘带宽，业务延迟可能升高。

沿源码可以找到三个关键位置。

| 位置 | 值得看的动作 |
|---|---|
| [Engine 添加后端](https://github.com/longhorn/longhorn-engine/blob/v1.13.1/pkg/controller/control.go#L481-L523) | 为已有后端与新后端建立共同的快照边界 |
| [Task.AddReplica](https://github.com/longhorn/longhorn-engine/blob/v1.13.1/pkg/sync/sync.go#L512-L550) | 以 `WO` 加入，准备同步清单，传输文件并重新加载 |
| [VerifyRebuildReplica](https://github.com/longhorn/longhorn-engine/blob/v1.13.1/pkg/controller/rebuild.go#L39-L102) | 检查目标状态和快照链，通过后切到 `RW` |

目标盘若保留着可以复用的旧数据，还可能采用[增量或快速重建](https://longhorn.io/docs/1.13.1/advanced-resources/rebuilding/)，实际传输量取决于已有数据和校验条件。

## 6. 节点 A 失联，为什么有副本还要等？

重新从 A、B、C 都健康的状态出发。这一次，失联的是业务节点 A。它同时承载了 Pod、卷的 Engine 和副本 A。B、C 虽然还有数据，但新 Pod 无法直接沿用 A 上的块设备和挂载点。

更麻烦的是，**控制面联系不上 A，并不能证明 A 上的旧进程已经停止写入。** 如果只是网络分区，让 B 也马上挂载同一块盘并写入，两个独立的 ext4 实例就可能同时修改同一个文件系统。

下面画的是恢复所需的条件。调度新 Pod 和处理旧挂载可以部分并行，真正附加到 B 之前需要处理好旧写入端。

```mermaid
flowchart TD
    Lost["业务节点 A 失联"] --> Pod["准备替代 Pod"]
    Lost --> Check{"旧写入端已停止或隔离？"}
    Check -->|"尚未确认"| Wait["等待节点恢复或完成隔离"]
    Wait --> Check
    Check -->|"已确认"| Detach["处理旧 Pod 和旧附加关系"]
    Pod --> Ready["新 Pod 的目标节点为 B"]
    Ready --> Attach["向 B 附加原卷"]
    Detach --> Attach
    Attach --> Start["B 的 Engine 连接副本"]
    Start --> Mount["重新挂载并启动应用"]
    Mount --> Recover["应用执行自身的恢复逻辑"]
```

在 [Longhorn 节点故障处理说明](https://longhorn.io/docs/1.13.1/high-availability/node-failure/) 中，典型现象是旧 Pod 长时间处于 `Terminating`，替代 Pod 因为旧的 RWO 附加关系尚未释放而卡在 `ContainerCreating`。对于 StatefulSet，原 Pod 的稳定身份还可能阻止同名替代 Pod 被创建。

实际恢复时间取决于故障检测、Pod 驱逐、节点隔离、卷分离和应用自身的恢复过程。Longhorn 可通过 `Pod Deletion Policy When Node is Down` 等设置参与处理。图中的“隔离”指让旧节点失去继续写入的能力，例如确认故障主机已经断电。生产环境里要先判断旧节点是否仍能写盘，避免仅凭 `NotReady` 就强制删除 Pod 或强制分离卷。Kubernetes 对[强制删除 StatefulSet Pod 的风险](https://kubernetes.io/docs/tasks/run-application/force-delete-stateful-set-pod/)有专门说明。

### 6.1 四种故障，四个观察点

| 出了什么问题 | 业务可能看到什么 | 先看什么 |
|---|---|---|
| 仅 A 的 Manager 重启，数据进程正常 | 已有读写通常继续，管理操作可能延迟 | Manager Pod、Volume 的 `ownerID` |
| C 上的副本失效 | 写入可能短暂停顿，随后降级运行 | `robustness` 和 Engine 的 `replicaModeMap` |
| A 上的 Instance Manager 退出 | 它托管的 Engine 可能随之退出，应用 I/O 受影响 | Instance Manager、Engine 状态与 Pod 事件 |
| A 整机失联 | 原业务中断，新 Pod 可能等待旧卷释放 | 旧节点隔离情况、Pod 事件及两类 VolumeAttachment |

如果没有任何可信的完整副本，卷可能进入 `faulted`。此时需要评估可恢复的副本或使用备份。三份同步副本也会复制误删除操作。卷内快照可用于回滚，独立故障域中的 [S3 兼容存储或 NFS 备份](https://longhorn.io/docs/1.13.1/concepts/)则可以应对整个集群丢失的情况。

### 6.2 用事件定位卡住的阶段

如果实验 Pod 没有启动，先从事件入手。以下命令只读取状态，`VOL` 沿用第 3 节的值。PVC 尚未绑定时，先检查前两条命令的输出。

```bash
kubectl -n lh-demo describe pvc workspace
kubectl -n lh-demo describe pod -l app=lh-writer

kubectl get volumeattachments.storage.k8s.io \
  -o custom-columns='PV:.spec.source.persistentVolumeName,NODE:.spec.nodeName,ATTACHED:.status.attached'
kubectl -n longhorn-system get volumeattachments.longhorn.io "$VOL" -o yaml
kubectl -n longhorn-system get pods -o wide
```

| 观察到的信号 | 下一步 |
|---|---|
| PVC 为 `Pending` | 查看 PVC 事件中的制备错误，核对 StorageClass、容量、副本调度和绑定模式 |
| PVC 为 `Bound`，出现 `FailedAttachVolume` 或 `Multi-Attach` | 用 `PV` 匹配 Kubernetes 附加记录，核对旧节点和 Longhorn ticket 的目标节点 |
| 已附加，出现 `FailedMount` | 阅读事件中的具体错误，检查目标节点的 CSI 插件、iSCSI 会话、设备路径和文件系统 |
| 应用能用卷，但卷为 `degraded` | 查看 `replicaModeMap`，确认是副本失效、正在重建，还是没有合适的重建位置 |

`ContainerCreating` 也可能由其他原因引起，事件里的失败操作比 Pod 状态本身更有用。

## 7. 做一个不需要断网的验证

还记得 `hello.txt` 里记录的是谁写入的吗？让 Deployment 正常重建测试 Pod，再读一次。

```bash
kubectl -n lh-demo get pod -l app=lh-writer -o wide
kubectl -n lh-demo rollout restart deployment/writer
kubectl -n lh-demo rollout status deployment/writer --timeout=5m
kubectl -n lh-demo exec deployment/writer -- sh -c \
  'echo "reading from $(hostname)" && cat /workspace/hello.txt'
```

预期会看到两个不同的 Pod 名称。第一行来自新 Pod 的主机名，第二行是旧 Pod 写进文件的内容。再看一次 PVC 绑定的 PV，应该仍是原来的卷。

这个实验验证了 **Pod 生命周期结束后，数据仍能通过同一 PVC 读回来**。调度器可能仍然选择 A，因此它不能单独证明跨节点故障切换成功。实验结束后，若要回收资源，先检查数据是否需要保留以及 PV 的 `spec.persistentVolumeReclaimPolicy`。策略为 `Delete` 时，删除 PVC 或整个实验命名空间可能连底层卷一起删除。

回到开头的两个问题。**C 断网时，A 仍有 Engine 和可用的数据副本，可以在处理故障后继续读写。A 断网时，B、C 保存了数据，但还需要确认旧写入端已经停止，重新建立块设备和挂载关系，应用才能恢复。** 下次排查 Longhorn 故障时，先判断卡住的是副本、块设备，还是 Pod 挂载，就知道该从哪里读日志了。
