---
layout: post
title: "Longhorn Manager 该拆成 Deployment 和 DaemonSet 吗？"
date: 2026-12-23 19:37:02
categories: [Kubernetes]
tags: [Longhorn, Kubernetes, DaemonSet, Deployment, 源码分析]
description: "一个没有挂载持久卷的 Pod 变成 Ready，100 个 Manager 都需要收到更新吗？对照 Longhorn v1.12.0 和 v1.13.1，分析节点监控、全局控制器与重复监听的成本。"
mermaid: true
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# Longhorn Manager 该拆成 Deployment 和 DaemonSet 吗？

读 Longhorn 源码时，我对它的部署方式有个疑问。

> 为了检查每台机器的磁盘，在每个节点上跑一个 Agent 很合理。可为什么要把负责整个集群的控制器也装进去？能不能把全局控制器放进 Deployment，只让 DaemonSet 干必须在本机做的事？

假设集群有 100 个节点，每个节点都跑着一个 Manager。现在，业务命名空间里一个**没有申请持久存储**的普通 Pod 变成了 Ready。

这次状态更新，有几个 Longhorn Manager 会收到？

以 v1.12.0 的实现为例，在各个监听连接都正常时，答案是 **100 个**。哪怕最后没有一个控制器需要为它做存储操作，这 100 个进程仍然收到了事件。

我的判断是，**节点上的磁盘监控应该保留，全局控制器值得按需拆分。** 判断依据之一，就是这个控制器让多少进程订阅了本来用不到的事件。

本文对照 Longhorn v1.12.0 和 v1.13.1 的代码，追踪这个 Pod 事件。最后再回到最初的设想，看看如果进一步拆出 Node Agent，还要解决哪些问题。

## 一、在节点上采集磁盘信息，算数据面吗？

想象一下，节点 C 的磁盘快满了。围绕同一块盘，系统需要完成三件事。

| 操作 | 谁使用结果 | 在 Longhorn 里的职责 |
|---|---|---|
| 读取文件系统可用空间，更新节点状态 | 副本调度逻辑 | 节点侧控制面 |
| 决定下一个副本放在 B 还是 C | 负责创建和启动副本的控制器 | 集群级控制面 |
| 将业务发来的 4 KiB 内容写入副本文件 | 等待本次块写入完成的应用 | 数据面 |

前两项维护系统状态、做出管理决策，第三项直接承载用户数据。即使把采集磁盘信息的代码单独编译成一个 `node-agent`，它仍在为控制面工作。

这里其实有两个独立的问题。

- **控制面和数据面**描述组件做什么。一次普通的业务读写会经过哪些进程？
- **Deployment 和 DaemonSet**描述实例怎么分布。需要维持指定数量的实例，还是每个符合条件的节点都需要一份？

Longhorn 的[早期开发者架构说明](https://github.com/longhorn/longhorn/wiki/Architecture-Overview-For-Developers)就把 Manager 归入控制面，同时让它在工作节点上监控本机附加的卷。[现在的架构文档](https://longhorn.io/docs/1.13.1/concepts/)也保留了这一区分。

所以，我会保留 Manager 的控制面定位，继续追问它的**进程边界**。哪些逻辑确实要在本机运行，哪些可以放到其他进程里？

## 二、Manager 内部的三种分工

### 本机磁盘归本机管

[NodeController.syncNode](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/node_controller.go#L453-L510) 先处理一部分公共状态，然后执行这段检查。

```go
if nc.controllerID != node.Name {
    return nil
}
```

越过这里，控制器才会创建磁盘监控器、检查本机环境，并同步磁盘状态。拿到节点 C 的 Kubernetes 对象，并不能让 A 上的进程直接读取 C 的本地挂载目录。

这段代码解释了为什么需要一个驻留在 C 上的进程。至于这个进程还要携带多少其他控制器，需要逐项判断。

### 不同的卷可以交给不同的 Manager

[VolumeController.syncVolume](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/volume_controller.go#L366-L385) 使用另一套分工方式。它先调用 `isResponsibleFor` 判断当前 Manager 是否应该处理这个卷，需要接管时再尝试更新 `volume.Status.OwnerID`。

于是 Manager A 可以协调卷 1，Manager B 同时协调卷 2。这里的“协调”（Reconcile）指的是比较期望状态与实际状态，并推动系统消除差异。例如，期望有三个健康副本，实际只剩两个，就需要判断在哪里补副本。

按卷分工和部署方式也可以分别设计。即使把协调逻辑迁入 Deployment，依然可以让多个实例按卷分工。如果改为单 Leader 模式，就要评估它在大量卷同时需要恢复时的处理能力。

### 有些控制器必须看见其他命名空间的 Pod

Kubernetes 里，Pod 引用 PVC（持久卷声明）使用存储，PV（持久卷）表示实际供给的存储资源。假设 `team-a` 里有个 Pod 使用了 Longhorn 卷。即使 Longhorn 安装在 `longhorn-system`，它仍需要知道这个 Pod 和卷的关系。比如，用户会希望在卷详情里看到哪个工作负载正在使用它。

Longhorn 的 [KubernetesPVController](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/kubernetes_pv_controller.go#L80-L99) 就要订阅 Pod 事件，并[维护卷关联的 Kubernetes 状态](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/kubernetes_pv_controller.go#L200-L226)。另一个需要全局 Pod 视图的是 `KubernetesPodController`，它还参与节点失联等场景下的工作负载处理。

**全局视图确实有用。问题在于，每个节点各自维护一份全局视图，代价有多大？**

## 三、跟踪一次没有使用持久卷的 Pod 更新

Kubernetes 控制器通常使用 Informer 跟踪对象变化。可以把它理解为一个持续更新的本地索引。控制器先拿到初始对象集合，再通过 [Watch](https://kubernetes.io/docs/reference/using-api/api-concepts/) 接收后续变更。Informer 更新本地缓存，并把变化通知注册的事件处理函数。

[SharedInformer](https://pkg.go.dev/k8s.io/client-go/tools/cache#SharedInformer) 允许**同一个进程内**的多个控制器共享一份缓存。A、B 两台机器里的两个 Manager 各有自己的内存，无法通过同一个 Go 对象共享缓存。

在 [v1.12.0 的 DataStore](https://github.com/longhorn/longhorn-manager/blob/v1.12.0/datastore/datastore.go#L186-L195) 中，Pod Informer 来自面向整个集群的工厂。

```go
podInformer := informerFactories.KubeInformerFactory.Core().V1().Pods()
```

接下来沿着开头那个没有持久卷的业务 Pod 走一遍。为方便阅读，图里只展开两个 Manager，且只画出 Pod 控制器的相关分支。

```mermaid
flowchart TD
    U["业务 Pod 状态更新"] --> K["API Server 发布更新"]
    K -->|"Watch A"| A["Manager A 更新本地缓存"]
    K -->|"Watch B"| B["Manager B 更新本地缓存"]
    A --> HA["A 检查缓存中的卷列表"]
    B --> HB["B 检查缓存中的卷列表"]
    HA --> XA["没有 PVC，跳过"]
    HB --> XB["没有 PVC，跳过"]
```

读 [v1.12.0 的 enqueuePodChange](https://github.com/longhorn/longhorn-manager/blob/v1.12.0/controller/kubernetes_pod_controller.go#L763-L818) 时，能看到下面的判断。对于普通业务 Pod，控制器会检查它引用的卷。

```go
for _, v := range pod.Spec.Volumes {
    if v.PersistentVolumeClaim == nil {
        continue
    }
    // 后续查找 PVC 和关联的 PV
}
```

这里还藏着一个优化。[v1.12.0 的 podTransform](https://github.com/longhorn/longhorn-manager/blob/v1.12.0/util/informer_factory.go#L64-L98) 会在缓存前裁剪对象。对于开头那个没有 PVC 或通用临时卷的普通业务 Pod，连 `spec` 和 `status` 都会被清空，所以上面的循环直接跳过。这样保留下来的每条记录更小，但每个 Manager 仍然有一条记录。

**执行到这段循环时，事件已经从 API Server 传过来，本地缓存也已经更新了。** 改进循环里的判断可以少做后续处理，却省不掉之前的传输和缓存。

这也解释了为什么 `ownerID` 解决不了开头的问题。它决定哪个 Manager 有责任协调某个卷，API Server 并不会据此推导每个 Manager 该订阅哪些 Pod。

| 在哪里做筛选 | 能省掉什么 | 仍然要付出的成本 |
|---|---|---|
| 协调时检查 Owner | 多个实例重复执行同一项管理操作 | 前面的对象接收、缓存和事件处理 |
| 事件回调中检查 PVC | 无关对象入队及后续协调 | 事件传输和本地缓存 |
| 发起 Pod 监听时就限定命名空间 | 范围外 Pod 的事件传输、缓存与回调 | 范围内对象的监听成本 |

三种机制可以同时使用。优化哪一层，取决于实际开销出现在什么地方。

## 四、Longhorn 为什么先拆出 Pod 和 PV 控制器？

在 [Issue #13059](https://github.com/longhorn/longhorn/issues/13059) 中，维护者记录了大集群面对的两项压力。API Server 要把同一批 Pod 事件发给每个节点的 Manager，每个 Manager 又要在自己的内存里保留一份集群 Pod 缓存。

[官方设计提案](https://github.com/longhorn/longhorn/blob/ac13135c721b66a24bc40340559f52a5be9e26c9/enhancements/20260506-global-longhorn-manager.md#L147-L175)里有一个决定拆分范围的发现。需要看到所有命名空间里业务 Pod 的控制器只有两个。其余使用 Pod 信息的控制器，例如监控 Instance Manager 的控制器，关注的 Pod 都在 Longhorn 自己的命名空间内。

把这两个全局消费者搬出去，剩下的节点进程就能缩小订阅范围。只要还留下其中任何一个，节点进程仍然需要完整的 Pod 视图。

从 [v1.13.0](https://longhorn.io/docs/1.13.1/important-notes/) 起，Longhorn 增加了 `longhorn-global-manager` Deployment。下面只画与此次改动有关的 **Pod 监听**，省略其他资源的 Watch。

```mermaid
flowchart TD
    API["Kubernetes API Server"]
    API -->|"全部命名空间的 Pod"| G["Global Manager 副本"]
    API -->|"仅 longhorn-system 的 Pod"| N["各节点的 Manager"]
    G -->|"仅 Leader 执行"| L["全局控制循环"]
    L --> PC["KubernetesPodController"]
    L --> PV["KubernetesPVController"]
    N --> MC["节点与实例监控"]
    PV -.->|"更新工作负载信息"| V["Longhorn Volume"]
    VC["节点侧 VolumeController"] -.->|"按卷协调期望状态"| V
    style G fill:#e1edff,stroke:#648ec9,color:#173f72
    style N fill:#e4f6f0,stroke:#579b87,color:#065945
    style VC fill:#e4f6f0,stroke:#579b87,color:#065945
```

这里有三个容易看错的实现细节。

### 1. 同一份程序，通过不同命令启动

对照 Helm 模板里的 [DaemonSet](https://github.com/longhorn/longhorn/blob/v1.13.1/chart/templates/daemonset-sa.yaml#L20-L36) 和 [Deployment](https://github.com/longhorn/longhorn/blob/v1.13.1/chart/templates/deployment-global-manager.yaml#L20-L33)，会看到它们复用了同一个 Manager 镜像，分别通过 `daemon` 和 `global` 子命令选择角色。

在 [StartNodeLocalControllers](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/controller_manager.go#L31-L68) 里，仍然能看到 `VolumeController`、`EngineController`、`ReplicaController` 和 `NodeController`。而 [StartGlobalControllers](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/controller_manager.go#L245-L269) 启动的是前面提到的 Pod 和 PV 两个控制器。

这里的 `KubernetesPVController` 负责跟踪 Kubernetes 里的卷和工作负载关系。`VolumeController` 负责协调 Longhorn 自己的卷。二者名称相近，迁移范围却不同。

### 2. 真正缩小监听范围的是 Informer 工厂

对比 [v1.13.1 的两个 DataStore 构造函数](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/datastore/datastore.go#L147-L165)，关键差异只有一处。下面给两个局部变量换了名字，方便并排比较。

```go
// Global Manager
globalPods := informerFactories.KubeInformerFactory.Core().V1().Pods()

// 节点上的 Manager
localPods := informerFactories.KubeNamespaceFilteredInformerFactory.Core().V1().Pods()
```

第二个工厂在[初始化时](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/util/informer_factory.go#L22-L33)传入了 `informers.WithNamespace(namespace)`。默认安装时，这个命名空间就是 `longhorn-system`。

这里的 `local` 容易让人误会。A 上的 Manager 依然能收到 B 上 `longhorn-system` 里的 Pod 事件，却不会再收到 A 上 `team-a` 业务 Pod 的更新。**筛选依据是命名空间，跟 Pod 运行在哪台机器上无关。**

另外，迁走 PV 控制器之后，节点侧[公共 DataStore 里仍有 PV、PVC 等 Informer](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/datastore/datastore.go#L238-L246)。不能把这次优化推广成“节点 Manager 不再监听任何全局资源”。

### 3. 只有一个 Leader，为什么仍有三份缓存？

Global Manager [默认有三个副本](https://github.com/longhorn/longhorn/blob/v1.13.1/chart/values.yaml#L561-L564)。阅读 [app/global.go](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/app/global.go#L99-L133) 时，最重要的是调用顺序。以下为省略配置和错误处理后的伪代码。

```go
clients, err := client.NewClients(kubeconfigPath, true, electionCtx.Done())
// NewClients 已启动 Informer，并等待缓存同步完成

leaderelection.RunOrDie(electionCtx, leaderelection.LeaderElectionConfig{
    Callbacks: leaderelection.LeaderCallbacks{
        OnStartedLeading: func(leaderCtx context.Context) {
            controller.StartGlobalControllers(logger, clients, leaderCtx.Done())
        },
    },
})
```

[创建客户端](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/util/client/client.go#L111-L122)时就会启动 Informer，等缓存同步完毕，进程才参加选举。选举决定谁能启动两套全局控制循环。

两个备用副本平时也要接收事件、占用内存，换来的好处是接管时已有一份持续同步的本地视图，无须再从头拉取整个集群的 Pod 列表。切换仍需等待选举租约（Lease）释放或过期，以及新 Leader 获得租约。

## 五、算一笔账，从 100 万份降到多少？

只统计这两类 Manager 的 **Pod Informer 缓存条目数**。假设有 100 个节点，每个节点运行一个 Manager。集群共 10,000 个 Pod，其中 500 个属于 `longhorn-system`，全局 Deployment 有三个副本。为便于比较，两种部署沿用同一组 Pod 数量。

| 缓存位置 | v1.12.0 的模型 | v1.13.1 的模型 |
|---|---:|---:|
| 节点 Manager | 100 × 10,000 = 1,000,000 | 100 × 500 = 50,000 |
| Global Manager | 0 | 3 × 10,000 = 30,000 |
| **合计** | **1,000,000** | **80,000** |

在这个例子里，Pod 缓存条目数少了 92%。这是按对象数量推算的结果。不同 Pod 的字段大小不同，进程里还有其他资源缓存、工作队列和运行时开销，不能据此推算实际内存或 API Server 的 CPU 也会下降 92%。

再回到文章开头，看看两类 Pod 更新分别要投递给多少个 Manager 进程。

| 一次 Pod 更新 | 拆分前 | 拆分后 |
|---|---:|---:|
| `team-a` 中的业务 Pod | 100 | 3 |
| `longhorn-system` 中的系统 Pod | 100 | 103 |

系统 Pod 既在节点侧订阅范围内，也属于全局订阅范围。一次更新，两个群体都会收到。表中统计稳态下一次普通更新的逻辑接收方，忽略重新连接等额外流量。

这个差异在扩容时也很重要。用 `M` 表示节点 Manager 数，`P` 表示全部 Pod 数，`S` 表示系统命名空间内的 Pod 数，`G` 表示 Global Manager 数。缓存条目由 `M × P` 变成 `M × S + G × P`。如果系统 Pod 数也跟着节点数增长，`M × S` 依然可能呈平方级增长。**此次拆分消除的是在每台主机上重复缓存全体业务 Pod 的成本。**

## 六、既然选一个 Leader 就够了，为什么还需要 Deployment？

还有一个不增加新组件的方案。让现有的 100 个 Manager 直接选主，只有当选的那个进程才启动全局 Pod Informer。这样甚至可以把全局 Pod 监听减少到一份。

Longhorn 团队在[设计提案的备选方案](https://github.com/longhorn/longhorn/blob/ac13135c721b66a24bc40340559f52a5be9e26c9/enhancements/20260506-global-longhorn-manager.md#L177-L202)中讨论过这个选择。难点在于，同一个进程里的两组任务有不同的生命周期。

假设 Manager A 刚刚失去 Leader 身份。它必须停掉全局控制循环和相应的 Informer，释放相关资源，同时继续监控 A 上的磁盘和实例。Manager B 当选后，又要在一个已经运行很久的节点进程里启动全局监听、同步缓存、注册处理函数。还要考虑 B 在缓存同步过程中再次失去领导权的情况。

单独的 Deployment 让这两组任务可以分开启动和退出。Global Manager 丢失租约后可以结束进程，本机磁盘监控照常工作。代价是多了一个需要保证可用的组件。换主期间，依赖全局控制器的状态更新和故障处理可能推迟，已有卷的正常读写通常仍能继续。

还有一个常被忽略的收益。节点 Manager 需要访问宿主机目录，默认以特权容器运行。全局控制器可以在一个没有这些宿主机挂载、无须开启 `privileged` 的 Pod 里工作。

不过，要把宿主机权限和 Kubernetes API 权限分开看。在 v1.13.1 的默认 Helm 模板中，[节点 Manager](https://github.com/longhorn/longhorn/blob/v1.13.1/chart/templates/daemonset-sa.yaml#L178-L182) 和 [Global Manager](https://github.com/longhorn/longhorn/blob/v1.13.1/chart/templates/deployment-global-manager.yaml#L101-L106) 仍使用同一个 `longhorn-service-account`。如果希望两者在 API 层也拥有不同权限，还得分别设计 ServiceAccount 和 RBAC 规则。

## 七、如果把卷调度也拆出去，我会怎么做？

[官方提案对控制器的分类](https://github.com/longhorn/longhorn/blob/ac13135c721b66a24bc40340559f52a5be9e26c9/enhancements/20260506-global-longhorn-manager.md#L132-L145)里，Volume 属于可以评估迁移的那一类。v1.13.1 仍把它留在节点 Manager 中。**下面是我提出的进一步拆分方案。**

我会把卷控制器与副本调度逻辑放进 Deployment，让 Node Agent 作为 DaemonSet 负责本地检查和进程管理。二者通过 Kubernetes 自定义资源交换期望状态和实际状态。

首先得改掉一个隐藏假设。现有的 [VolumeController](https://github.com/longhorn/longhorn-manager/blob/v1.13.1/controller/volume_controller.go#L7323-L7369) 优先让满足条件的卷附加节点负责协调这个卷。假如控制器 Pod 只跑在 A 和 B，卷却附加在 C，C 上已经没有卷控制器能接手。我的方案会把“哪个节点挂载卷”和“哪个控制器实例负责卷”明确分开，先用单 Leader 管理卷，再根据实测负载决定是否分片。

用一次副本故障检验这套设计。假设副本 C 失效，节点 D 有空间接收新副本。谁能决定选 D？谁能确认 D 上的磁盘仍可用？谁能确认副本已经追平历史数据？

```mermaid
sequenceDiagram
    participant G as 卷控制器
    participant K as API Server
    participant A as 节点 D 的 Agent
    participant I as Instance Manager
    participant E as 卷的 Engine
    G->>K: 提交目标副本，指定节点 D
    K-->>A: 通知目标状态变化
    A->>A: 核对磁盘标识与可用空间
    A->>I: 确保指定副本进程已启动
    I-->>A: 返回进程状态与地址
    A->>K: 上报进程就绪
    K-->>G: 观察到副本地址
    G->>E: 通过管理接口请求加入副本
    Note over E: 以 WO 加入，完成同步与校验
    E-->>G: 确认副本已切到 RW
    G->>K: 更新卷的健康状态
```

图中 Instance Manager 负责托管副本进程，Engine 负责分发卷的读写请求。新副本先以只写模式（`WO`）接收新数据，补齐历史数据并通过校验后，再切到可读写模式（`RW`）。图中省略了管理代理和后台传输过程。

这套设计最重要的约束是，**进程已经运行和数据已经可读，是两个不同的状态。** 节点 Agent 知道进程是否启动成功。只有在确认副本完成重建、进入 `RW` 后，卷控制器才应该把它算作健康副本。否则，界面可能提前显示“三副本健康”，实际仍只有两份完整数据。

我会用三个故障场景检验拆分方案。

| 故障发生在哪一刻 | 拆分后必须保证什么 |
|---|---|
| 调度器选中 D 后，磁盘被换掉了 | Agent 根据磁盘标识重新检查，拒绝在错误磁盘上创建副本，向控制器报告原因 |
| 进程已启动，但 Agent 在回写状态前重启 | Agent 根据稳定的副本标识找到已有进程，重复协调也不会多启动一份 |
| 副本仍在同步时，卷控制器换主 | 新负责人从资源状态和 Engine 重新确认进度，避免因进程已运行就宣布恢复 |

还要防止原来的开销换个地方出现。假设 Agent 收到所有副本的事件，进入回调后才检查 `spec.nodeID`，全量传输和缓存的成本依然存在。若想只订阅分配给本节点的副本资源，得让 API Server 能按标签或[受支持的字段](https://kubernetes.io/docs/concepts/overview/working-with-objects/field-selectors/)筛选，还要保证调度变更时新旧节点都能正确交接。

这也是我不会直接把全部控制器搬进一个 Deployment 的原因。每移出一个控制器，就需要明确状态由谁写、信息过期怎么办、重复执行是否安全。对于已经能按卷分摊的工作，还得证明集中处理或重新分片之后，故障高峰期的恢复速度可以接受。

## 八、怎么在集群里验证这两种分工？

如果集群运行 Longhorn v1.13.1，可以用下面的只读命令分别观察部署方式、全局 Leader 和每个卷的 Owner。示例使用默认命名空间。

```bash
NS=longhorn-system

# 逐节点的 Manager 与独立部署的 Global Manager
kubectl -n "$NS" get daemonset/longhorn-manager deployment/longhorn-global-manager

# 哪个 Global Manager Pod 持有选举租约
kubectl -n "$NS" get lease.coordination.k8s.io longhorn-global-manager \
  -o custom-columns='LEADER:.spec.holderIdentity,RENEWED:.spec.renewTime'

# 哪些节点上的 Manager 正在协调各个卷
kubectl -n "$NS" get volumes.longhorn.io \
  -o custom-columns='VOLUME:.metadata.name,OWNER:.status.ownerID,ATTACHED:.status.currentNodeID'
```

在稳定运行的集群里，租约会显示一个持有者，卷列表却可能出现多个不同的 Owner。前者是执行全局 Pod、PV 控制循环的 **Pod 名**，后者是负责各个卷的 Manager 所在的**节点名**。两种分工可以同时存在。

如果要验证资源收益，我会在节点数、业务 Pod 数和更新频率相近的条件下，分别记录两组 Manager 的总内存、API Server 的 Pod Watch 事件投递量，以及节点故障后卷恢复健康所需的时间。只比较升级前后某一个 Manager Pod 的内存，会漏掉新 Deployment 的开销。

## 结语

下一次再看到一个控制器以 DaemonSet 部署，我会先挑一条与本节点无关的事件，沿着它问三个问题。

1. 谁必须接收它？
2. 谁必须在本地保存它？
3. 谁最终有权修改资源？

节点身份和卷的 Owner 帮 Longhorn 回答了第三个问题。v1.13 的改动重新回答了前两个。

我赞成把不依赖本机资源、又造成大规模重复监听的控制器独立部署。至于下一步该拆谁，我会先找出下一条**被所有节点接收、却只有少数节点真正需要的事件**。
