---
title: Sky-Scheduler:面向 AI 训练的拓扑感知与 Quota 两级调度器
date: 2026-08-23
updated:
tags: [Kubernetes,调度器,Volcano,RDMA拓扑,云原生]
categories: 云原生
keywords:
description: Sky-Scheduler 是一个 Volcano 衍生的 K8s 调度器,面向 AI 训练负载。本文用图解和类比讲清它的 Quota 两级调度、RDMA 拓扑发现与 Zone 感知、Spot 调度、存储感知、多规格资源等设计,以及这些设计为什么能提升 AI 训练的调度质量。
top_img: /img/default_top_img.jpg
comments:
cover:
toc:
toc_number:
toc_style_simple:
copyright:
copyright_author:
copyright_author_href:
copyright_url:
copyright_info:
mathjax:
katex:
aplayer:
highlight_shrink:
aside:
abcjs:

---

# Sky-Scheduler:面向 AI 训练的拓扑感知与 Quota 两级调度器

把一个千卡训练任务调度好,比把一百个 Web 服务调度好难得多。难点不在"算力够不够",而在三件 Web 服务从不操心的事:

- **通信拓扑要聚拢**:TP/PP 切出来的通信组,必须落在同一片 RDMA 交换机域里,跨机架一跳,AllReduce 延迟能差好几倍。
- **资源要"留得住"**:训练任务动辄跑几小时几天,中途被别的任务抢占、重启就要从头来;但集群又要混部在线/离线,不能不让抢。
- **同卡型才好比**:A100 节点和 H100 节点不能混进同一个通信组,不然快的等慢的,贵的卡当便宜的用。

通用调度器(kube-scheduler)对这三件事基本无解,Volcano 解决了 Gang 但也没碰拓扑。**Sky-Scheduler** 就是冲着这三件事来的——一个 Volcano 衍生的 Kubernetes 调度器,在 Volcano 的 session 框架上做了几处关键改造:把"Pod→Node 一跳"改成 **"Task→Quota→Node 两跳"**,引入 **RDMA 拓扑发现与 Zone 感知**、**Spot GPU 调度**、**存储感知**、**多规格资源池**。

> 前置阅读:Sky-Scheduler 通过 `schedulerName` 路由接管任务,与 kube-scheduler 共存。多调度器共存的机制、模式与坑见 [一个集群,多个调度器:Kubernetes 多调度器共存实践指南](2026-08-23-Kubernetes多调度器共存实践指南.md#四、三个必须警惕的坑);Volcano Queue 的全流程见 [Volcano Queue 全流程拆解](2026-08-23-Volcano-Queue全流程拆解.md)。

---

## 一、先看全貌:三个二进制怎么协作

Sky-Scheduler 不是一个进程,是三个:

```
                         ┌──────────────────────────────┐
                         │   scheduler(主调度进程)      │
                         │                              │
                         │  每 1 秒一个调度周期:         │
                         │   快照 cache → OpenSession    │
                         │   → 跑 actions 流水           │
                         │   → Statement 事务 Commit     │
                         └──────────────┬───────────────┘
                                        │ watch CRD + Pod(NodeName 过滤)
                         ┌──────────────▼───────────────┐
                         │        K8s API Server        │
                         │  PodGroup/Queue/Quota/JobQueue│
                         │  NodeTopology(CRD)/Node/Pod  │
                         └──▲─────────────────────▲─────┘
                            │                     │ 写 NodeTopology CRD
              ┌─────────────┴──────┐  ┌───────────┴────────────┐
              │ topology-discovery │  │ controller-manager     │
              │  RoCE: DaemonSet   │  │ (CRD 控制器)           │
              │  IB:   Deployment  │  │                        │
              └────────────────────┘  └────────────────────────┘
```

- **scheduler**:大脑。每秒一个周期,从 cache 快照开一个 session,顺序跑 actions,事务提交。
- **topology-discovery**:眼睛。专门探测"每张 RDMA 网卡插在哪个交换机上",写进 `NodeTopology` CRD。
- **controller-manager**:手。管 CRD 的生命周期。

scheduler 和 topology-discovery 解耦——拓扑发现是个慢活(要读 LLDP/ibnetdiscover),不该挡调度周期;发现完写 CRD,scheduler watch 来用。这是个很干净的"感知-决策"分离。

---

## 二、Quota 两级调度:为什么不一跳直接绑节点?

这是 Sky-Scheduler 相对 Volcano 最根本的结构差异,值得先讲透。

### 2.1 Volcano 的痛:一跳调度的局限

Volcano 是 Pod→Node 一跳:调度器看到一个 Pod,直接挑一个节点绑上去。听起来直接,但在 AI 训练场景会撞上几堵墙:

- **资源"留不住"**:训练任务被抢占后重启,想优先用回原来的位置(数据本地性、拓扑已对齐),但一跳调度里 Pod 一旦没了,调度器对"它原来在哪"毫无记忆,重新乱放。
- **亲和难表达**:你想说"这个 Pod 要和那个 Pod 在同节点(或同拓扑域)",在一跳模型里只能靠 K8s 的 podAffinity,但 podAffinity 是 Pod 级的、刚性的、且对"quota/资源池"这种逻辑分组无感。
- **资源池抽象缺失**:实际集群里,资源常常是按"逻辑配额"切的(团队 A 占多少、项目 B 占多少),不是按节点切的。一跳调度把 Pod 直接砸到物理节点,跳过了"该用哪份配额"这一层决策。

### 2.2 Sky-Scheduler 的解:中间加一层 Quota

Sky-Scheduler 在 Pod 和 Node 之间塞了一个 **Quota** 对象,调度变成两跳:

```
  Volcano:     Task  ───────────────────►  Node        (一跳)
                                        
  Sky-Scheduler:  Task  ──►  Quota  ──►  Node          (两跳)
                         (逻辑资源池)   
                   ① 选哪份配额      ② 配额绑到哪个物理节点
```

Quota 是什么?你可以理解成一个**"资源容器"**:它声明了一份资源额度(多少 CPU/GPU/内存),最终会被绑定到一个具体的物理节点上。一个节点上可以有多个 Quota。调度分两步:

1. **Task→Quota**(allocateJob):决定这个 task 用哪份配额——按 required(任务声明的) > reserved(预留的) > bound/static-bound(已绑/静态绑的) > free(空闲) 四档挑。
2. **Quota→Node**(allocateZone/allocateQuota):决定这份配额落到哪个物理节点——这一步才考虑拓扑、存储、节点亲和。

### 2.3 Quota 从哪来?和 DevicePlugin 是什么关系?

这是读者最容易问的问题:**Quota 是从节点的 device-plugin 来的吗?** 不是。两者是正交的,一个逻辑、一个物理。

**Quota 是个独立的集群级 CRD**(`<api-group>/v1alpha1`,scope=Cluster,shortName `qo`),像 Pod/Deployment 一样声明式创建。它的 `QuotaSpec` 长这样:

```go
type QuotaSpec struct {
    QueueName      string              // 归属哪个 Queue
    Request        v1.ResourceList     // 这份配额声明多少资源(CPU/GPU/内存)
    NodeSelector   map[string]string   // 限制能绑到哪类节点(比如 spec=A100)
    Tolerations    []v1.Toleration
    Affinity       *Affinity           // 节点/quota 亲和
    SharedQueues   []string            // 共享给哪些 queue
    StaticBindNode string              // 静态绑定到指定节点
}
```

`QuotaStatus` 记录运行时:`Phase`(Empty→Bound 生命周期)、`NodeName`(最终绑到哪个节点)、`Allocated`、`ShadowResource`(超售池)、`StaticBindStatus`。所以 **Quota 是个人造的中间资源对象**——你(或上层编排系统)显式 `kubectl apply quota.yaml` 创建它,声明"我要一份 8 卡 A100 的配额,限定 spec=A100 节点,归属 research 队列"。

**DevicePlugin 是 K8s 原生机制**,把硬件设备 advertise 成 extended resource(`nvidia.com/gpu`、`rdma/hca`、`rdma/roce` 等)——这是**节点物理事实**,由设备厂商 daemonset 跑在节点上向 kubelet 上报。

两者**配合而非替代**,在 Quota→Node 这一跳相遇:

```
   物理层(事实):  Node ──DevicePlugin──► nvidia.com/gpu: 8, rdma/hca: 8
                        ▲
                        │ 绑定时校验(node.QuotaIdle 够不够)
   逻辑层(抽象):  Quota(Request: 8 GPU)──Sky-Scheduler 绑定──► Node
                        ▲
                        │ AllocateTaskToQuota
   任务层:          Task ──► 选哪份 Quota
```

具体交集点:

1. **`rdma/roce`、`rdma/hca`**:由 RDMA device-plugin 上报到节点,Pod request 它**触发拓扑调度开启**(`NeedRDMA()`)。这是"读"设备资源决定调度行为,不是"Quota 由它生成"。
2. **`spot-gpu`**:Spot GPU 的 extended resource,device-plugin 上报,sylas 插件读它做 spot 池拆分。
3. **节点 GPU 计数**:`NodeInfo.QuotaIdle` = 节点 allocatable(含 device-plugin 上报的 extended resource)减去已绑 quota 占用。Quota→Node 绑定时 predicate 校验这个——"这节点真有这么多设备吗"。

**一句话:Quota 是独立 CRD,由人/编排声明式创建;DevicePlugin 上报的 extended resource 是节点物理事实,Quota 绑节点时被用来校验。** Quota 创建时 `status.nodeName` 是空的(纯逻辑份额),调度器在 `allocateQuota`/`allocateZone` 里经 `QNFns` predicate + 评分调 `BindQuotaToNode` 写上 `nodeName`,Quota 才"落"到具体节点;`fixQuotaBinding` 每周期从该 quota 下 live pod 反推 `nodeName` 自愈防漂移。

### 2.4 这层 Quota 带来的四个超能力

加这一层不是炫技,它解锁了 Volcano 做不到的四件事:

**① 静态绑定**:任务的 quota 可以**预先钉死某个节点**(`Quota.Status.StaticBindStatus`)。allocateJob 优先选静态绑定的 quota。这等价于"这个任务指定要这台机器"——但又不是 Pod 级的 nodeSelector(那种是硬约束、没法被 quota 层的亲和/预留微调),而是"偏好+可调度性校验"的中间态。对应 commit "优先选择静态绑定的 Quota"。

**② 资源预留(Reservation)**:训练任务被抢占时,它的 quota 不立刻释放,而是留一个 `ReservedTask` + TTL 在 quota 里。任务重启后,新 Pod 可以 `AllocateReservedResource`(经 `AnnoInheritResourceFrom` 继承)直接吃回这份预留——**保住原来的位置**。这对长时间训练的容错体验是质的提升:重启不是从零开始乱放,而是"回到原位"。

**③ Quota 间亲和/反亲和**:可以声明"quota A 和 quota B 必须同节点"(inter-quota affinity)或"不能同节点"(anti-affinity),以及 pod→quota 亲和。这比 K8s 的 podAffinity 表达力更强,因为 Quota 是个稳定的逻辑对象,Pod 来来去去,Quota 的亲和关系不动。

**④ 多规格资源池**:Quota 能感知 spec code(节点 label 算出来的"卡型标识"),A100 的 quota 和 H100 的 quota 天然分开管,不会混。

### 2.5 新状态:AllocatedToQuota

两跳意味着 task 多了一个中间态。Sky-Scheduler 的 task 状态机:

```
Pending ──► AllocatedToQuota ──► Allocated ──► Binding ──► Bound ──► Running
            (新增!选好了quota,    (绑到节点)   (写Binding)  (节点上跑)
             还没绑节点)
```

`AllocatedToQuota` 是 Sky-Scheduler 的发明:task 已经认领了 quota,但 quota 还没绑到物理节点。这给"先占逻辑资源、再选物理位置"留出了空间——也带来了状态机复杂度,所以有 `fixQuotaBinding` 自愈机制:每周期从 live pod 位置重建 `quota.Status.NodeName`,防止状态漂移。

### 2.6 Quota→Node 这一跳具体怎么做?

讲清两跳模型后,最自然的追问是:第二跳 Quota→Node 到底怎么挑节点、怎么绑?这是 Sky-Scheduler 调度的核心环节,值得展开。

#### 谁来做:`allocateZone` 和 `allocateQuota` 两个 action

每周期 actions 流水里,`allocateJob`(第一跳 task→quota)跑完后,紧接两个做 Quota→Node 的 action,顺序执行:

- **`allocateZone`**:专管**拓扑 job**。门槛是 job 开了拓扑调度且 task 已全部分到 quota(`canAllocateZone`)。它先调 `ssn.PredicateZone(job)`——拓扑插件按权重取第一个返回结果的算法(namedzone/continuity),把"已绑兄弟 task 所在 zone"的节点集合圈出来,**候选节点预先限定在 zone 内**,再走打分挑节点。
- **`allocateQuota`**:通用兜底。对剩下所有未绑 quota,在全集群 `ssn.NodeList` 上挑节点。

两者挑节点的打分机制相同(都用 `QNFns`),区别只在候选节点集合:allocateZone 限定在 zone 内,allocateQuota 全集群。

#### 怎么挑:QNFns 五阶段流水

`QNFns`(Quota→Node 的 plugin 函数包)对每个 (quota, node) 跑五阶段,各阶段由不同 plugin 注册、用表达式语言组合:

```
PrePredicate(一次) → Select(每节点) → Predicate(每节点) → NOrder+BatchNOrder(打分) → BestN(选最优)
```

| 阶段 | 默认组合算子 | 语义 | 注册的 plugin(QNFns) |
|---|---|---|---|
| **PrePredicate** | `or(...)` | 一次性预计算(算 nodeAffinity 的 CycleState、预测 zone 候选节点进 `quotaCache`) | predicates、quotaaffinity、topology |
| **Select** | `joint(...)` | 初筛:quota 的 `NodeSelector` vs 节点 label | quotapredicates |
| **Predicate** | `joint(...)` | 否决式过滤:节点 Ready、`quota.Resource ≤ node.QuotaIdle`、taint/toleration、inter-quota 亲和/反亲和、存储挂载点就绪 | predicates、quotapredicates、quotaaffinity、storage |
| **NOrder + BatchNOrder** | `sum(...)` | 打分:topology(zone 亲和)、binpack(节点已绑 quota 的紧凑度)、sylas(spot 驱逐代价)、nodeorder(K8s 标准评分:nodeAffinity/interPodAffinity/taintToleration/podTopologySpread) | topology、binpack、sylas、nodeorder |
| **BestN** | `or(...)` | 选最优:topology 的 `selectBestNodeForQuota` 按**节点 index** 在 `[preNode, lastNode]` 选最小,保持 rank 升序 | topology |

注意组合算子的含义:`joint`/`or` 是"任一非 Success 即否决"(用于过滤),`sum` 是"分数相加"(用于打分)。表达式语言让"哪个插件参与哪个阶段、怎么组合"可配置,不用改代码。

#### 关键过滤:QuotaIdle —— device-plugin 资源在这里被校验

Predicate 阶段最核心的检查是 `quota.Resource.LessEqualWithResourcesName(node.QuotaIdle)`。`QuotaIdle` 怎么算?

```
node.QuotaIdle = node.Allocatable − Σ(已绑到该节点的 quota.Request)
```

`node.Allocatable` 就是 K8s 标准字段——**device-plugin 上报的 extended resource(`nvidia.com/gpu`、`rdma/hca` 等)就在这里**。所以 quota 请求 8 卡 GPU 时,Predicate 校验的是"这节点 device-plugin 上报的 GPU 减去已被其它 quota 占用的,还够不够 8 卡"——**逻辑配额与物理设备在这一跳相遇**。`LessEqualWithResourcesName` 按资源名逐项比较(标量资源精度到 0.01 GPU),quota 请求的 GPU 名若不在 `QuotaIdle` 里直接判失败。

一个细节:`QuotaIdle` 只用作**过滤**(predicate + 两梯度分流 + 绑前复核),**不参与打分**。打分靠 binpack 的 `Allocated = node.QuotaAllocated.Resource`(节点已绑多少 quota)——即"挑已经塞得比较满的节点",走 binpack 策略。

#### 打分算法:从朴素 Binpack 到"异向 Binpack"

上面说打分靠 binpack,但 binpack 的公式本身值得单独讲——因为**朴素 binpack 在 Guarantee/Spot 混部系统里会坏事**,而 Sky-Scheduler 的修法是这套设计里最有意思的一处。

**朴素 binpack:只问"节点有多满"**

候选节点的 binpack 分数,是各类资源利用率的加权平均:

```
        Σ ( U_i / C_i × W_i )
S =  ─────────────────────────
              Σ W_i
```

`U_i` 是第 i 类资源的使用量、`C_i` 是总量、`W_i` 是权重。分数落在 0～1,**越大表示节点越满,binpack 越倾向放这里**。

权重 `W_i` 的作用是让不同量纲的资源可比,同时让"主导资源"占更大话语权:节点 A 剩 1/8 GPU + 1/2 内存、节点 B 剩 1/2 GPU + 1/8 内存,一个要 GPU 的 Pod 两边都能放——给 GPU 高权重时 A 分更高,于是优先放 A,**把 GPU 用满而不是把内存用满**。这就是 binpack 的本意。

**它在混部系统里为什么会坏**

关键在于:朴素 binpack **只看节点有多满,不看是谁占的**。

2×8 GPU 集群、租户 A 买了 8 GPU Quota 落在 Node1、起了 2 个 2GPU Pod(Node1 用了 4/8);此时租户 B 起 2 个 2GPU 的 Spot Pod——按朴素 binpack,Node1 更满,Spot 落到 Node1。三个后果:

1. Spot 与 Guarantee 混在同一台机器,互相干扰;
2. 租户 A 再起 2 个 Pod 时 Node1 不够,**Spot 被驱逐**;
3. 而 **Node2 从头到尾空着**。

三个问题同一个根因:**binpack 把两类 Pod 的使用量混在一起算,看不到"这是谁的地盘"**。

**异向 Binpack:把两类 Pod 往相反方向推**

修法是**分别算两个 binpack 分**,再按 Pod 类型用不同的方式组合:

- `S_g`:只算 Guarantee Pod 使用量得出的 binpack 分;
- `S_spot`:只算 Spot Pod 使用量得出的 binpack 分。

当调度的是 **Guarantee Pod**:

```
        (1 − S_spot) × W_iso + S_g × W_g
S =  ──────────────────────────────────────
                 W_iso + W_g
```

当调度的是 **Spot Pod**:

```
        (1 − S_g) × W_iso + S_spot × W_spot
S =  ─────────────────────────────────────────
                W_iso + W_spot
```

两项的含义:

| 项 | 含义 |
|---|---|
| `1 − S_spot` / `1 − S_g` | **隔离度**——这个节点没有被"另一类 Pod"占用的程度 |
| `S_g` / `S_spot` | **堆叠度**——这个节点已被"同类 Pod"占用的程度 |

注意两类 Pod 的取向是**相反**的,这就是"异向"的字面含义:

- **Guarantee Pod 优先堆叠**(`W_g` 大),隔离是次要考虑;
- **Spot Pod 优先隔离**(`W_iso` 相对大),堆叠是次要考虑。

实现取值 `W_iso = 2`、`W_g = 10`、`W_spot = 1`——**这组权重不是调出来的经验值,它本身就是策略**:

| Pod 类型 | 隔离项权重 | 堆叠项权重 | 谁占主导 |
|---|---|---|---|
| Guarantee | 2 | **10** | 堆叠 5:1 |
| Spot | **2** | 1 | 隔离 2:1 |

分母 `(W_iso + W_g)` / `(W_iso + W_spot)` 把分数归一到 0～1,让两个公式量纲一致。

**拿上面的例子验算**

只用 GPU 一种资源(`W_i = 1`),Node1 的 `S_g = 0.5`、`S_spot = 0`;Node2 全 0。

来一个 **Spot Pod**:

| 节点 | 计算 | 得分 |
|---|---|---|
| Node1 | `[(1−0.5)×2 + 0×1] / 3` | 0.33 |
| Node2 | `[(1−0)×2 + 0×1] / 3` | **0.67** ✓ |

Node2 赢,Spot 去了空节点。

来一个 **Guarantee Pod**:

| 节点 | 计算 | 得分 |
|---|---|---|
| Node1 | `[(1−0)×2 + 0.5×10] / 12` | **0.58** ✓ |
| Node2 | `[(1−0)×2 + 0×10] / 12` | 0.17 |

Node1 赢,Guarantee 继续堆在 Node1。

**同一个节点,对两类 Pod 给出相反的偏好**——Node1 对 Guarantee 高分、对 Spot 低分,Node2 反过来。两类 Pod 因此被推向不同节点,混部和驱逐都减少。

> **一处文档命名的坑**:设计文档里 Guarantee 公式的分子写的是 `S_g × W_res`,但权重定义列表里只有 `W_iso / W_g / W_spot`,实现取值又写 `W_res = 10`。**`W_res` 和 `W_g` 是同一个权重**(定义里说 `W_g` 是"Guarantee pod 堆叠的权重"),文档里两个名字混用了,对着公式看会卡一下。

> **和 §三 G 的关系**:那里讲的是 **zone 级别**的方向反转(普通路径用 `AntiAffinityScore` 倾向小 zone,Spot 路径用 `1 - AntiAffinityScore` 倾向大 zone)——那是**拓扑维度**的镜像。这一节讲的是**节点级资源堆叠维度**的方向反转。两者是同一个设计哲学("Spot 是填空隙,不是聚拢")在两个维度上的实现。

#### 两梯度分流 + 绑前复核

`allocateQuota` 把 Predicate 通过的节点分两档:

- **第一梯度**:当前 `QuotaIdle` 就够放下 quota 的节点 —— 进打分。
- **第二梯度**:当前不够、但加上 `Releasing`/`Pipelined` 未来释放的会够 —— 代码里实际是过滤掉、不打分(注释"两梯度"略乐观,第二梯度目前没真正打分)。

打分挑出 `bestNode` 后,绑之前再复核一次 `quota.Resource.LessEqual(bestNode.QuotaIdle)`——双重保险,防打分期间状态变了。

#### 怎么绑:Statement 事务 + BindQuotaToNode

挑出 bestNode 后,调 `stmt.AllocateQuotaToNode(quota, bestNode)`——但这步**只在 session 内存里干活**:`node.AddQuota`(预占 `QuotaIdle`、记 `QuotaAllocated`、写 `quota.NodeName`)、追加 `AllocateQuota` 操作到 Statement、触发事件 handler。真正落盘在 `Commit` 之后。

Commit 前还有一道门:`ssn.QuotaAllocate(job)`——`and(...)` 表达式,要 gang 插件确认 `QuotaReady`(够 minAvailable 个 task 的 quota 已绑)且 topology 插件确认 `forceNodeOrderWhenAllocateQuota`(强制拓扑 job 的节点 index 单调递增)。门通过才 `Commit`,否则 `Discard` 回滚整个 job 这一轮的所有 quota 绑定。

`Commit` 时重放 `AllocateQuota` 操作 → `cache.BindQuotaToNode(quota, nodeName)`,这才真正:

1. `node.AddQuota`:`QuotaIdle -= quota.Request`、`QuotaAllocated` 记账、`quota.Status.NodeName = nodeName`;
2. **调 K8s API** `Quotas().UpdateStatus()` 把 `Status.NodeName`/`Status.Allocated` 写回 apiserver(标准 status subresource 更新);
3. API 失败则 `node.RemoveQuota` 回滚记账。

所以 `BindQuotaToNode` 做两件事:**改内存记账(QuotaIdle/QuotaAllocated)+ patch Quota CRD 的 status 到 apiserver**。注意它只动 quota 维度的记账,不碰 `node.Idle`/`node.Used`(普通 pod 资源不算),因为 pod 还没真绑(那是 `bind` action 的事)。

#### 静态绑定:跳过整个 QN 流水

`Spec.StaticBindNode` + `Status.StaticBindStatus` 可把 quota 预钉到某节点。若 `Status.NodeName` 已被外部 controller 写上,`allocateQuota`/`allocateZone` 顶层 `if quota.NodeName != "" { continue }` 直接跳过——**整个 Select/Predicate/打分/BindQuotaToNode 都不跑**,当已绑处理。若只设了 `StaticBindStatus` 还没写 `NodeName`,则在第一跳 task→quota 用 `NodeToBeScheduled()` 影响选 quota(校验该静态节点 Ready),QN 跳本身不限制候选——真正的 `Status.NodeName` 赋值由外部 controller 完成。

#### 自愈:fixQuotaBinding

万一状态漂移(quota.Status.NodeName 和 pod 实际位置对不上)怎么办?每周期快照时 `fixQuotaBinding` 兜底(节流 `MinFixQuotaInterval`):从 **live pod 的实际节点**反推每个 quota 应绑哪(`QuotaBindingFixPlan`:遍历所有 `QuotaName != "" && NodeName != ""` 的 running pod,聚合 quota→node),若与 `quota.NodeName` 不一致就 patch status 修正,并跨节点迁移 QuotaInfo 的记账(老节点 `RemoveQuota` 退回 QuotaIdle、新节点 `UpdateQuota` 扣减)。pod 位置不一致(一个 quota 的 pod 散在多节点)则记错不修。**真相来源是 pod,不是 quota 对象**——这很合理,pod 是物理事实,quota 是逻辑抽象。

#### 一图总览

```
  allocateJob(task→quota)跑完,task 进 AllocatedToQuota,quota.NodeName 还空
                    │
        ┌───────────▼───────────┐
        │ allocateZone(拓扑job) │  allocateQuota(通用兜底)
        │ 候选=zone内节点        │  候选=全集群
        └───────────┬───────────┘
                    │ 对每个未绑 quota:
                    ▼
   PrePredicate → [每节点] Select → Predicate(quota.Resource ≤ node.QuotaIdle)
                    │                  ↑ device-plugin GPU 在 QuotaIdle 里被校验
                    ▼
   NOrder+BatchNOrder 打分(topology/binpack/sylas/nodeorder)
                    │
                    ▼
   BestN(topology 按 node index 选最小,保 rank 升序)
                    │
                    ▼
   stmt.AllocateQuotaToNode(内存:node.AddQuota 预占 QuotaIdle)
                    │
                    ▼
   QuotaAllocate 门(gang QuotaReady + topology forceNodeOrder)
                    │ 通过
                    ▼
   stmt.Commit() → cache.BindQuotaToNode
                    │
                    ├─► node.AddQuota: QuotaIdle -= Request, QuotaAllocated 记账
                    └─► Quotas().UpdateStatus(): patch Status.NodeName 到 apiserver
                    │
                    ▼
   下周期 fixQuotaBinding 从 live pod 反推自愈
```

#### 一个完整例子:8 节点集群跑 4 卡训练 job

设定一个 8 节点小集群,两个 leaf 交换机各挂 4 节点:

```
                 ┌──── Spine ────┐
                 │               │
        ┌─── Leaf-S1 ───┐  ┌── Leaf-S2 ───┐
        │ N0  N1  N2  N3│  │ N4 N5 N6 N7  │
        │ 每节点8卡A100 │  │ 每节点8卡A100 │
        └───────────────┘  └──────────────┘
        (zone = roce#S1)    (zone = roce#S2)
```

每节点装了 NVIDIA device-plugin,上报 `nvidia.com/gpu: 8`、`rdma/hca: 8`;topology-discovery(RoCE DaemonSet)探出 N0-N3 接 S1、N4-N7 接 S2,写进 NodeTopology CRD,scheduler 据此算出 zone。

用户要跑一个训练 job:4 个 worker,每个 1 卡 GPU + 1 个 hca,Gang minAvailable=4(4 个必须全起),请求 `rdma/hca` 所以**自动开启拓扑调度**。事先 apply 了 4 个 Quota(q-train-0/1/2/3),每个声明 `request: {nvidia.com/gpu: 1, rdma/hca: 1}`,此刻 `status.nodeName` 都空——4 份逻辑份额,还没落节点。

**第①跳 allocateJob(task→quota)**:4 个 task 各选一个 quota,task 进 `AllocatedToQuota` 状态,gang 检查 QuotaReady(4 个 task 都有 quota,minAvailable=4 满足),Commit。

```
task-0 ──► q-train-0 (NodeName="")   ┐
task-1 ──► q-train-1 (NodeName="")   │ 4份配额都认了主,
task-2 ──► q-train-2 (NodeName="")   │ 但都不知道放哪台机器
task-3 ──► q-train-3 (NodeName="")   ┘
```

**第②跳 allocateZone(quota→node,zone 内)**:job 开了拓扑调度,`PredicateZone` 圈出候选节点。第一个 quota 没兄弟可跟,选起始 zone `roce#S1`,返回 `{N0,N1,N2,N3}`。对 q-train-0 跑 QNFns:

- Select:quota 无 NodeSelector,全过。
- Predicate:`quota.Resource(1gpu+1hca) ≤ node.QuotaIdle`?N0.QuotaIdle = Allocatable(8gpu,8hca) − Σ已绑(0) = 8,8 ≥ 1 ✓(device-plugin 上报的 GPU 就在 QuotaIdle 里被校验)。
- 打分:topology 给同 zone 高分;BestN 按 node index 选最小 → N0。
- `AllocateQuotaToNode(q-train-0, N0)`:内存里 N0.QuotaIdle -= 1gpu,1hca → 7,7。

第二个 quota `q-train-1`:namedzone 发现兄弟 task-0 已绑 N0(在 zone S1),`PredicateZone` 返回 N0 所在 zone `{N0,N1,N2,N3}`——"和兄弟待同一交换机域"。zone 内打分,BestN 按 index 选最小可用 → N1。同理 q-train-2→N2、q-train-3→N3。

```
q-train-0 → N0  (index 0, zone S1)
q-train-1 → N1  (index 1, 跟兄弟同 zone S1)
q-train-2 → N2  (index 2, 同 zone S1)
q-train-3 → N3  (index 3, 同 zone S1)
```

**关键**:4 个 quota 全落在 `roce#S1` 这一个交换机域,没散到 S2——4 个 worker 的 RDMA 通信全在 S1 内一跳直达,不跨 Spine;且按 index 0→1→2→3 升序落位,保持物理 rank 顺序。`QuotaAllocate` 门(topology index 单调递增 + gang QuotaReady)通过,Commit。Commit 时对每个 quota `BindQuotaToNode`:`node.AddQuota`(QuotaIdle 扣减、QuotaAllocated 记账、`Status.NodeName` 写上)+ `Quotas().UpdateStatus()` patch 到 apiserver。

**第③跳 bind(pod→node)**:每个 task 的 quota 已绑节点,在那一节点重验 TNFns,通过则 `Allocate` → `cache.Bind` → 真正给 pod 写 `spec.nodeName`,kubelet 拉起容器。4 个 pod 分别绑到 N0/N1/N2/N3。

```
N0: pod worker-0 跑起来(1 gpu + 1 hca)
N1: pod worker-1 跑起来
N2: pod worker-2 跑起来
N3: pod worker-3 跑起来
   └─ 4 个 worker 全在 Leaf-S1 域,AllReduce 全本地一跳
```

**事后漂移自愈**:若 N1 宕机、worker-1 被重调度到 N4,下周期 `fixQuotaBinding` 发现 `q-train-1` 的 live pod 在 N4 但 `Status.NodeName` 还是 N1,patch 修正 `Status.NodeName=N4` 并把记账从 N1 迁到 N4(N1 退回 1 卡到 QuotaIdle、N4 扣减)——**真相来源是 pod 实际位置,不是 quota 对象**。

三跳对比:

```
① allocateJob    task ──► quota    "用哪份配额"      (逻辑分配,不碰节点)
② allocateZone   quota ──► node    "放哪个交换机域"  (拓扑感知,zone内选+index升序)
③ bind           pod   ──► node    "真的绑到机器"    (K8s pod binding)
```

核心是中间多了一层 quota:第①跳管逻辑配额分配,第②跳管物理拓扑放置,第③跳才是传统 pod 绑节点。第②跳是精华——把"放哪"拆成"放哪个交换机域(zone)"+"域内选哪个节点(index)",device-plugin 上报的 GPU 在 `node.QuotaIdle` 这一步被校验(逻辑配额撞上物理设备)。

### 2.7 怎么观测调度过程?kubectl 看哪里

讲完机制和例子,实操时最常问的是:调度进行中,`kubectl` 能看到什么?关键认知:**Sky-Scheduler 不改 Node 对象,改的是 Quota 和 Pod**——所以盯 `kubectl get node` 基本看不到调度动静,要盯 Quota。

**`kubectl get node` 看不到调度变化**。Node 的 `allocatable`/`capacity` 由 device-plugin 上报(`nvidia.com/gpu: 8`),调度过程不动它;Sky-Scheduler 也不通过加 taint/label 来标记"节点被占",占用记账全在内存(`node.QuotaIdle`)。所以:

```bash
$ kubectl get node N0 -o json | jq '.status.allocatable'
{ "nvidia.com/gpu": "8", "rdma/hca": "8", ... }   # 调度前后都是 8,不变
```

**真正能看到变化的三处**:

1. **Quota CRD(最直观,主战场)**

```bash
# 调度前:
$ kubectl get quota q-train-0 -o yaml | jq .status
{ "phase": "QuotaEmpty", "nodeName": "" }

# allocateZone 绑定后:
$ kubectl get quota q-train-0 -o yaml | jq .status
{ "phase": "QuotaBound", "nodeName": "N0",
  "allocated": { "nvidia.com/gpu": "1", "rdma/hca": "1" } }
```

`kubectl get quota` 默认列含 `node` 列,从空变 N0——**这是观测调度进展最直接的窗口**。`kubectl get quota -w` watch 它能看到 quota 一个个落节点。

2. **Pod(标准 K8s 行为)**

```bash
$ kubectl get pod worker-0 -o wide
NAME       NODE   STATUS
worker-0   N0     Running          # bind 后 spec.nodeName=N0

$ kubectl get pod worker-0 -o json | jq '.metadata.annotations'
{ "<api-group>/quota-name": "q-train-0" }  # 标记用了哪个 quota
```

3. **Node condition(仅存储感知场景)**

若 job 开了存储感知 + 声明 `RequiredMountPoints`,节点的 node condition 会被存储 daemon 写入(注意:scheduler 只读不写):

```bash
$ kubectl get node N0 -o json | jq '.status.conditions[]|select(.type|startswith("skyfs-"))'
{ "type": "skyfs-mp001", "status": "True", "lastHeartbeatTime": "..." }
```

**用前面 4 卡例子串起来**,各时刻可观测状态:

| 时刻 | `get node` | `get quota` | `get pod` |
|---|---|---|---|
| ①跳完(task→quota) | 无变化 | `q-train-0..3` node 列空、phase=Empty | worker-0..3 Pending,NODE 空 |
| ②跳完(quota→node) | 无变化 | `q-train-0` node=N0 phase=Bound;其余 N1/N2/N3 | 仍 Pending(quota 绑了 pod 还没绑) |
| ③跳完(bind) | 无变化 | 同上(已 Bound) | worker-0 NODE=N0 Running;... worker-3 NODE=N3 |

**盯调度的正确姿势是 `kubectl get quota -w`(watch quota 的 node 列变化),不是 `get node`**。这跟原生 K8s 一样——kube-scheduler 也不改 Node,只改 Pod;Sky-Scheduler 多了 Quota 这层,所以多一个可观测对象。除了 kubectl,还有 `/diagnose` HTTP API 能查"为什么卡住"(见第七节)。

### 2.8 中间的状态值:QuotaIdle、Idle 这些都是什么?

前面反复出现 `QuotaIdle`、`Idle`、`QuotaAllocated` 这些值,它们是调度决策的依据,值得专门讲清。分两套:NodeInfo 上的资源记账(节点视角)+ QuotaInfo 上的生命周期(quota 视角)。

#### 第一套:NodeInfo 的两本账

一个节点**同时维护两套资源账**,因为有两类"占用"——走 quota 路径的(task→quota→node)和走直绑路径的(task→node,如 spot/backfill):

| 字段 | 含义 | 何时变 |
|---|---|---|
| `Allocatable` | 节点可分配总量(device-plugin 上报的 `nvidia.com/gpu:8` 等),只读 | device-plugin 改才变 |
| `Idle` | = Allocatable − Used,**普通 pod 视角的空闲** | pod 绑/解时变(Used 增减) |
| `Used` | 普通 pod 已占(非 quota 路径) | pod 绑/解时变 |
| **`QuotaIdle`** | = Allocatable − Σ(已绑 quota 的 Request),**quota 视角的空闲** | quota 绑/解时变 |
| **`QuotaAllocated`** | 按 quota 名记录的占用明细(map[quota名]Resource) | quota 绑/解时变 |
| `FutureIdle` | = Idle + Releasing − Pipelined,未来会空闲的(抢占用) | Releasing/Pipelined 变时变 |

**关键区分:`Idle` 和 `QuotaIdle` 是两本账**。一个 pod 走 quota 路径,占 `QuotaIdle` 不占 `Idle`;走 spot 直绑,占 `Idle` 不占 `QuotaIdle`。两套调度路径互不干扰、不重复计数——这就是两跳调度能并存的根。

用前面 N0 的例子看两本账怎么同步:

```
N0 初始:   Allocatable = 8gpu,8hca
           Idle = 8,8          QuotaIdle = 8,8       (都满,Used=0)

绑 q-train-0(1gpu,1hca) → AddQuota:
           QuotaIdle = 7,7     ← 扣减(quota 视角)
           QuotaAllocated[q-train-0] = 1,1
           Idle 还是 8,8        ← 没动(pod 还没真绑)

bind worker-0 到 N0 → AddTask:
           Used = 1,1          ← 扣减(普通 pod 视角)
           Idle = 7,7          ← 现在 pod 真占上了
           QuotaIdle 还是 7,7   ← 不再动
```

所以同一台 N0,在 quota 绑定后、pod 绑定前,`QuotaIdle=7,7` 但 `Idle=8,8`——**节点对"下一份 quota"显示只剩 7 卡,但对"直绑 pod"还显示 8 卡**。两本账分开,quota 层和 pod 层不会把同一份资源重复分配。

#### 第二套:QuotaInfo 的生命周期

quoa 自己的状态(`QuotaStatus`):

| 字段 | 含义 |
|---|---|
| `Phase` | 生命周期:`QuotaEmpty` → `QuotaBound`(NodeName 写上)→ 释放回 Empty |
| `NodeName` | 绑到哪个节点(空=未绑) |
| `Allocated` | 这份 quota 实际被 task 用了多少 |
| `Request` | 声明的资源额度(Spec.Request + shadow) |
| `ShadowResource` | 超售池(可超 Request 借) |
| `StaticBindStatus` | 静态绑定状态(NodeName + Bound 标记) |
| `Tasks` / `ReservedTasks` | 认领的 task / 预留的 task(重调度用) |

`Phase` 的流转就是 quota 的生命:创建时 Empty → `allocateQuota`/`allocateZone` 绑节点后 Bound(`Status.NodeName` 写上)→ 任务结束释放回 Empty。`ReservedTasks` 是为重调度保位:TTL 内重启的 task 可继承这份预留,优先回原位。

#### 一句话

**NodeInfo 维护"节点还剩多少资源"的两本账(Idle 给 pod 直绑、QuotaIdle 给 quota 绑定);QuotaInfo 维护"这份配额到哪一步了"的生命周期。** QuotaIdle 在 quota→node 绑定时扣减(AddQuota),Idle 在 pod→node 绑定时扣减(AddTask)——两本账分开记账,是两跳调度不重复计数的根。

### 2.9 一句话:Quota 把"资源分配"和"节点选择"解耦

Volcano 把"用哪份资源"和"放哪个机器"混在一跳里;Sky-Scheduler 拆开:quota 层管逻辑分配(亲和/预留/静态绑定/多规格),节点层只管物理放置。**复杂度被分层吸收,每层只解决一类问题**——这是软件设计里最朴素也最有效的原则。

---

## 三、RDMA 拓扑:发现 + 感知

讲完 Quota,再看拓扑。这是 Sky-Scheduler 为 AI 训练最量身定制的部分。

### 3.1 为什么拓扑这么重要?

AI 训练的集合通信(AllReduce/AllGather)对网络延迟极敏感。一个千卡训练任务的通信组,如果打散在多个机架的多台 leaf 交换机上,每次通信都要跨交换机,延迟翻几倍;如果聚拢在同一台 leaf 交换机域内,全是本地一跳,快得多。

```
   慢的摆法(跨交换机):              快的摆法(同交换机域):
                                              
   ┌─Leaf-A─┐  ┌─Leaf-B─┐              ┌────Leaf-A────┐
   │ N1 N2  │  │ N3 N4  │              │ N1 N2 N3 N4  │
   └────┬───┘  └───┬───┘              └──────────────┘
        └──Spine──┘                    全部一跳直达
        通信组{N1,N2,N3,N4}             通信组{N1,N2,N3,N4}
        每次AllReduce跨Spine            每次AllReduce本地
```

调度器得知道"哪个节点在哪个交换机域",才能把通信组聚拢——这就是拓扑调度的使命。

### 3.2 发现侧:只看 NIC→交换机一跳

Sky-Scheduler 的拓扑发现**不碰** NUMA/PCIe/NVLink/节点内 GPU 摆放,只回答一个问题:**每张 RDMA 网卡插在哪个 leaf 交换机上**。这个"NIC→交换机"的映射,就是调度用的 `zone` 的来源。

两种网络,两种发现姿势。差异不是设计偏好,是**根因逼出来的**:

#### 根因:以太网没有"全网花名册",InfiniBand 有

以太网(以及跑在它上面的 RoCE)是**无中心**的:交换机之间靠生成树/路由协议自组织,没有任何一个实体掌握"全网谁接在谁上"。想知道一张网卡插在哪台交换机上,唯一的办法是**站在那台主机上问一跳** —— LLDP(链路层发现协议)让网卡和直连交换机互相通告身份,本机读一次邻居表,就得到"我的 enp24s0 对端是 Switch-S1"。

InfiniBand 相反,**有中心**:每个子网必须有一个**子网管理器(Subnet Manager, SM)**。SM 掌握整个子网的完整拓扑,而 IB 的管理报文(SMP)可以从**任意一个 HCA 端口**出发逐跳转发,把全网枚举一遍。所以 `ibnetdiscover` 在一台有 HCA 的机器上跑一次,就能列出整个子网的所有交换机和所有 HCA 端口。

```
   RoCE:  没有花名册   →  每台主机自己问一跳   →  数据是「每节点本地的」
   IB  :  有 SM 花名册  →  一个点扫一次看全网  →  数据是「全局的」
```

这条根因往下推,后面所有实现差异都是它的推论:

| | RoCE | InfiniBand |
|---|---|---|
| 一次扫描的视野 | 只有本节点 | 整个 fabric(所有主机 + 所有交换机) |
| 一次扫描的产出 | 1 个节点的拓扑 | N 个节点的拓扑(`List()` 返回切片) |
| 部署形态 | **DaemonSet**,每节点一个探针 | **Deployment `replicas: 1`** + Lease 选主 |
| 为什么 | 少一个探针 = 那个节点永远没有拓扑 | 扫一次就够;单点挂了全网停更,所以要 Lease 保活 |
| 额外依赖 | `hostNetwork` + lldpd sidecar + 挂 Multus CNI 目录 | 一个能跑 `ibnetdiscover` 的 HCA 端口 |
| 落点方式 | nodeAffinity 排除 master | 请求 `rdma/hca: 1`,靠资源落到 IB 机器 |
| 扫描节奏 | **10 秒** | **10 分钟** |
| 节奏为什么不同 | LLDP 是链路状态,插拔网线就变 | fabric 拓扑只在换线/换交换机时变 |

"额外依赖"那一行最直观,两个 manifest 的差别就是答案:

```yaml
# RoCE:必须贴着每台主机的网络命名空间跑
kind: DaemonSet
spec:
  template:
    spec:
      hostNetwork: true                              # 要看宿主机的网卡和 LLDP
      volumes:
      - name: hostpath-volume
        hostPath: { path: /etc/cni/multus/net.d }    # 哪些网卡被 RDMA Pod 用,只有本机 CNI 知道
      containers:
      - name: main
        args: ["--discover=roce", "--lldp-socket=/share/lldpd.socket",
               "--roce-cni-config=/host-net-config"]
      - name: lldpd                                  # sidecar,与主容器共享 unix socket
        command: ["/usr/sbin/lldpd"]
        args: ["-d", "-r", "-u", "/share/lldpd.socket"]
        securityContext: { capabilities: { add: [NET_ADMIN] } }
```

```yaml
# IB:一个点看全网
kind: Deployment
spec:
  replicas: 1                                        # 扫一次就够
  template:
    spec:
      containers:
      - name: topology-discovery
        args: ["--discover=ib"]                      # 没有 hostNetwork,没有 sidecar
        resources:
          requests: { rdma/hca: "1" }                # 靠这个资源请求落到 IB 节点上
```

选主那段在代码里:`IBDiscover.Run` 起一个 Lease(`LeaseDuration 15s / RenewDeadline 10s / RetryPeriod 5s`),租约名 `<deploy-name>-ib`,身份是 Pod hostname。所以 `replicas` 调大也只是抢同一把锁,同一时刻只有一个在扫。

#### 展开:LLDP 是怎么"问一跳"的

前面反复说"读 LLDP 邻居表",它是整套 RoCE 发现的地基,值得展开。

LLDP(IEEE 802.1AB)的核心只有一条:**每个端口周期性地往外丢一个组播帧,里面写着"我是谁、我这个口叫什么";这个帧不会被交换机转发。**

- 目的 MAC 是 `01:80:C2:00:00:0E` —— IEEE 802.1 规定的 **nearest bridge** 组播地址,标准网桥**不转发**它
- EtherType `0x88CC`,载荷是一串 TLV:`Chassis ID`(我是谁)/ `Port ID`(我这个口叫什么)/ `TTL` / `Port Description` / `System Name` / `System Description` / `Management Address` / `End`

"网桥不转发"是整个机制的支点:LLDP 帧一跳即止,**能收到就等于对面是直连的**。所以它天生就是回答"我接在谁上"的工具。

**谁在发?** 这里最容易搞混 —— 交换机发 LLDP 跟我们部署了什么**完全无关**:

```
   交换机 LLDP  ←── 网管配置决定,跟我们无关
        │  每个口周期发(各厂商默认 30s 左右)
        ▼
   主机 lldpd   ←── 我们的 DaemonSet 提供
        │  unix socket
        ▼
   lldpcli      ←── 我们的容器读
```

LLDP 是**交换机固件原生实现**的标准协议(和 STP、LACP 一个层级),不是我们装上去的。交换机那头发不发,由网管配置决定 —— 数据中心开局通常统一打开,因为网管平台画拓扑图、排障时查"这个口接的哪台机器"都靠它。各厂商默认值还不一样:Cisco IOS 默认**关**(要 `lldp run` 全局开),Arista EOS 默认开,H3C Comware 一般一条 `lldp global enable`。

我们只提供**接收端**。这带来一个隐含的部署前提,而且仓库里没有任何地方写下来(代码和 chart 里都查不到):**网络侧必须开 LLDP**。交换机某个口关了 LLDP,我们这边什么都收不到,而且**不会有任何报错** —— 代码里那张卡就是静默消失。

**反过来,主机也在发。** lldpd 是个完整的 LLDP 实现,主机侧同样周期性地发自己的 `Chassis ID`(hostname)和 `Port ID`(网卡名),所以交换机那侧也能看到"我这个口接的是 XX 主机、对端网卡是 enp24s0np0"。LLDP 天生对称 —— 只是 Sky-Scheduler 不用这个方向,它只读主机侧的邻居表。

**一个真实样本。** 仓库里有份抓下来的 `lldp-demo.json`,关键字段:

```
{
  "lldp": { "interface": [ {
    "enp24s0np0": {                          // 主机上的这张网卡
      "age": "0 day, 00:03:01",              // 这条邻居记录的新鲜度
      "chassis": {
        "Leaf-A-S9825-02": {                 // 对端交换机自报的 system name
          "id": { "type": "mac", "value": "34:dc:99:59:6d:80" },   // 交换机机箱 MAC
          "descr": "... H3C S9825-64D ..."
        }
      },
      "port": {
        "id": { "type": "ifname", "value": "TwoHundredGigE1/0/10:2" },  // 交换机侧那个口
        "descr": "TO_hpc-065_Eth5_200G",                                // 网管给这个口写的备注
        "ttl": "121"
      }
    }
  } ] }
}
```

翻译成人话:

> 主机上的 `enp24s0np0` 这张卡,对面那台交换机自称 **Leaf-A-S9825-02**(机箱 MAC `34:dc:99:...`),我接在它的 **TwoHundredGigE1/0/10:2** 这个 200G 口上。

这里有**三个名字是三方各自起的,互相独立**:`enp24s0np0` 是主机内核起的网卡名;`Leaf-A-S9825-02` 是交换机管理员配的 system name;`TwoHundredGigE1/0/10:2` 是交换机侧的端口名。主机能看到后两个,交换机能看到第一个。**Sky-Scheduler 只关心中间那个** —— zone 就是按"交换机是谁"分池的。

顺带一提,`port.descr` 里那个 `TO_hpc-065_Eth5_200G` 明明白白写着对端主机名,但那是**交换机**邻居表里的信息,主机这侧收不到(主机只收到交换机发来的 chassis/port,收不到交换机自己记的 descr)。所以代码没解析它。

**代码里怎么拍平。** `roce/discover.go` 的 `switches()` 就是三层循环:

```go
for _, nics := range result.LLDP.Interface {
    for nicName, n := range nics {                    // "enp24s0np0"
        for switchName, neighbor := range n.Chassis { // "Leaf-A-S9825-02"
            nic2switch[nicName] = Switch{
                Name:       switchName,               // ← zone 的来源就是这里
                Attributes: map[string]string{},
            }
            if neighbor.ID.Type == "mac" {
                nic2switch[nicName].Attributes["mac"] = neighbor.ID.Value
            }
        }
    }
}
```

`Chassis` 是 map 而不是单值 —— 理论上一个口可能收到多个邻居的通告(比如中间串了个 hub),代码用最后遍历到的那个覆盖。结果:

```
nic2switch["enp24s0np0"] = {Name: "Leaf-A-S9825-02", Attributes: {"mac": "34:dc:99:..."}}
```

这个 `Name` 一路流下去:写进 CRD 的 `spec.net.roce[].switchName` → `zone = md5(排序后的交换机名)` → 调度器按 zone 分池。

**三个坑:**

- **对端关了 LLDP,或中间有不跑 LLDP 的透明设备**(某些光模块/中继)→ 收不到 → 这张卡从 `nic2switch` 里消失,代码**静默跳过不报错**。表现就是"这台节点莫名其妙没拓扑"。
- **lldpd 必须跑在宿主机的 network namespace 里**,还要 `NET_ADMIN` —— 收发二层帧要碰网卡。这就是那个 sidecar 的 `hostNetwork: true` + `capabilities: add: [NET_ADMIN]` 的来由。
- **`lldpcli` 只是个客户端**,真正干活的是 lldpd 这个 daemon,它把邻居表通过 unix socket 暴露出来。所以命令是 `lldpcli -u /share/lldpd.socket show neighbors -f json` —— 主容器和 sidecar 通过共享的 emptyDir 拿到同一个 socket。

**RoCE(RDMA over Converged Ethernet)——DaemonSet,每节点本地探:**

RoCE 走以太网,发现是**纯本地**操作:读自己节点的 Multus CNI 配置(哪些网卡是 macvlan master)、读 `/sys/class/net/*/bonding/slaves`(bond 展开成物理从卡)、读本节点 lldpd 的 LLDP 邻居表(网卡对端是哪个交换机)。这些信息每节点只有自己知道,所以**必须 DaemonSet 跑在每个节点上**:`hostNetwork: true` + lldpd sidecar + 挂 CNI 配置目录,10 秒一轮。

```
   节点 N1 上跑的 RoCE discovery:
   ┌─────────────────────────────────────┐
   │ Multus CNI 配置 → 候选网卡 enp24s0  │
   │ /sys/.../bonding/slaves → 展开bond  │
   │ lldpcli → enp24s0 对端是 Switch-S1  │
   │ rdma link → mlx5_1 = enp24s0        │
   │ ───────────────────────────────────│
   │ 结论: N1 的 enp24s0 在 S1 域       │
   └─────────────────────────────────────┘
```

**IB(InfiniBand)——单 Deployment,一个点看全网:**

IB fabric 是个"全局可枚举"的总线:一台有 HCA 的主机跑 `ibnetdiscover`,能列出整个子网的所有交换机和所有 HCA 端口。所以**单 Deployment `replicas:1` + Lease 选主**就够,请求 `rdma/hca:1` 经 nodeSelector 落到 IB 节点,10 分钟一轮,一个 collector 写所有节点的拓扑。

```
   IB discovery(单点):
   ┌───────────────────────────────────────┐
   │ ibnetdiscover -C mlx5_0               │
   │  → 枚举全网: Switch-S1, Switch-S2... │
   │  → 每个 HCA: switchName hostname nic  │
   │  → Go 侧 hostname→K8s Node 映射       │
   │ ─────────────────────────────────────│
   │ 结论: 一次性写所有节点的 IB 拓扑     │
   └───────────────────────────────────────┘
```

#### 数据源:一个靠"问邻居",一个靠"读花名册"

**RoCE 是四份本地数据拼出来的:**

```go
// roce/inspector.go
lldpcli -u <socket> show neighbors -f json   // ① 我的网卡对端是哪台交换机
libcni.ConfFiles("/etc/cni/multus/net.d")    // ② 哪些网卡是 macvlan 的 master(= RDMA Pod 真在用)
/sys/class/net/<nic>/bonding/slaves          // ③ bond 展开成物理从卡
rdma link -j                                 // ④ netdev → RDMA 设备名(mlx5_1)
```

四条合起来才是 `nic → switch`,缺任何一条这个节点就产不出拓扑:CNI 目录读不到 → 候选网卡为空(`Nics` 返回空切片 + 一条 warning);某张网卡 LLDP 没邻居 → 静默跳过;netdev 找不到 RDMA 设备名 → `continue`。

② 这条是 RoCE 独有的,它回答的不是"物理上这张卡插在哪",而是"逻辑上这张卡归不归我管"。宿主机上插了八张网卡,可能只有两张被 Multus 配成 macvlan master 给 RDMA Pod 用 —— 另外六张接在别的交换机上,跟调度无关,必须排除掉。这就是为什么非得挂宿主机 CNI 目录不可。

**IB 是一次扫描加一个解析器:**

```go
// infiniband/discover.go
rdma link -j                    // 挑一张 SubnetPrefix 非空、LINK_UP、ACTIVE 的 HCA
ibnetdiscover -C <ifname>       // 枚举整个子网
python3 -c <embedded script.py> // 解析成 "switch host nic" 三元组
cache.GetNodeByHostname(host)   // IB 主机名 → K8s Node(大小写不敏感)
```

`script.py` 用 `//go:embed` 嵌进二进制:按空行给 ibnetdiscover 的输出分组,认出节点块(第 5 行以 `Ca` 开头),取引号里的节点名,并且**要求名字里含 `mlx`**(只认 Mellanox 卡),再把后续以 `S-` 开头的行记成"连到这台交换机"。Go 侧要求每行**恰好三个字段**,然后拿 hostname 去 Node informer 里查,查不到就打 warning 跳过 —— 所以"IB 主机名必须和 K8s 节点 hostname 对得上"是个硬前提,对不上这张卡就丢了。

#### 两套实现,同一个出口

差异看着大,但收敛点只有一个:

- 同一个接口 `NodeTopologyDiscover`(`List(ctx) ([]NodeTopologyModifier, error)` + `Run(ctx) error`),两个实现各自满足;
- 同一个 cluster-scoped CRD `NodeTopology`,`spec.net.roce[]` 和 `spec.net.ib[]` 是两个并列的 NIC 列表,每个 NIC 带 `Name`(ifname)+ `SwitchName`(交换机名);RoCE 还多一个 `SwitchConfigs`(存交换机的 chassis MAC),IB 没有;
- 同一个 `zone` 标签,由 `zoneNameModifier` 统一算,而且**永远排在最后一个 modifier**(源码注释写得很直白:`zoneNamaeModifer must be the last modifer for each nodeTopology`);
- `--discover=roce,ib` 可以**同时开**,`mergedDiscovery.List` 按节点名把两边的 modifier 分桶合并。

所以"IB 和 RDMA 是两套实现"更准确的说法是:**一套接口、一套数据模型、两种采集器**。选哪个由 `--discover` 决定,不由代码分支决定:

```go
// provider.go:118
for _, name := range cfg.Discover {          // --discover=roce,ib
    switch name {
    case "roce": disco.add(roce.NewRoceDiscover(nodeName, ...))
    case "ib":   disco.add(infiniband.NewIBDiscover(infiniband.WithCache(cache)))
    }
}
```

有个细节能佐证这个分工:RoCE 的探针**必须知道自己的节点名**(`provider.go:119` 里 nodeName 为空直接 panic),IB 不需要 —— IB 一次扫出全 fabric,谁是"自己"不重要。

发现结果写进 CRD 后,scheduler 用 informer watch 它进 `cache.NodeTopos`。

### 3.3 Zone 怎么派生:同交换机 = 同 zone

每个节点算一个 `RDMATopologyKey`,是一条**四级**优先级链,从高到低:

```
   ① Node 对象注解       <api-group>/node-topology-rdma-zone   ← 运维手动覆盖(最常用)
   ② NodeTopology 注解   <api-group>/node-topology-rdma-zone
   ③ NodeTopology 标签   labels["zone"]                         ← 发现侧写的 md5
   ④ 现算                "<ib|roce>#<交换机名排序后拼接>"
```

① 打在**节点**上,②③ 打在 **NodeTopology 对象**上 —— 两级都能覆盖,但日常运维用 ① 就够了,不用去碰 CRD。

③ 是发现侧写的:`md5(排序后的交换机名)`。所以**交换机集合相同的节点,必然 hash 到同一个 zone**,即使交换机名的书写顺序不同。

④ 的自动生成就是"把该节点所有 NIC 的交换机名排序后拼起来",比如 `ib#sw1,sw2` 或 `roce#sw1,sw2`。这里有个细节:`genRDMAZoneName` **优先用 IB 网卡,没有 IB 才退回 RoCE** —— 一台同时插了 IB 和 RoCE 的节点,zone 由 IB 那侧决定。这也符合直觉,IB 是更"权威"的那张网。

```
   zone 派生:
   N1: NIC→{S1}        → zone = "roce#S1"
   N2: NIC→{S1}        → zone = "roce#S1"   ← 和 N1 同 zone
   N3: NIC→{S2}        → zone = "roce#S2"
   N4: NIC→{S1, S2}    → zone = "roce#S1,S2" ← 跨两台交换机的节点
```

Zone 就是"一组在同一个 RDMA 交换机域内的物理节点",当成**一个放置单元**(类似把几台物理机当一个"超节点")来调度。

### 3.4 调度侧:请求 RDMA 即开启,按 spec 分池,升序 index 落位

拓扑调度的启用门槛极低:**job 请求 `rdma/roce` 或 `rdma/hca` 资源,拓扑调度自动开启**(`NeedRDMA() == EnableTopologyScheduling()`),零配置。也支持注解 `enable-topology-scheduling`(强制严格 index 顺序)、`topology-affinity-key`(job 间 zone 亲和)覆盖。

两种算法按权重组合(默认 continuity=0、rdma=100):

- **namedzone(rdma)**:按 `RDMATopologyKey` 分 zone。`PredicateForTask` 找已绑定兄弟 task 的 zone,返回该 zone 内所有节点——"和兄弟待在同一交换机域"。反亲和分 = 1/zoneSize(zone 越大越不聚拢,分越低)。
- **continuity**:按节点 index 把空闲节点组成连续块,适合要紧凑物理放置的 job,反亲和分按空闲邻居数 1/0.5/0 避免碎片。

两种都包在 `IdenticalSpecTopologyAlgo` 里——**按 resource-spec(卡型)分别算 zone**。A100 节点和 H100 节点即使物理上同交换机,也不会被算进同一个 zone,因为它们 spec code 不同。这从机制上杜绝"快卡等慢卡"。

放置流程:

```
  ① 每个节点有整数 index(注解或节点名数字后缀)→ 物理顺序
  ② allocateZone: PredicateZone(job) → 拓扑插件返回 zone 内候选节点
  ③ quota 在 zone 内绑节点: selectBestNodeForQuota
     在 [preTaskNode, lastTaskNode] 范围选最小 index 节点
  ④ task 按升序 index 落位 → 保持跨节点物理 RDMA rank 顺序
```

为什么要"升序 index"?因为训练通信组对 rank 顺序敏感——GPU 0..7 在物理节点上从左到右排列,跨节点也要保持这个顺序,NCCL 才能高效建环。乱序落位会让通信模式错乱,性能塌方。

### 3.5 多 job 的 zone 亲和

多个 job 之间若想"挤在同一片 zone"(比如共享同一份预取数据),用 `<api-group>/topology-affinity-key` 注解。`ZoneAffinityTracker` 统计每个 zone 里同 key 的 task 数,`ZoneScore` 优先亲和 task 多的 zone——把相关 job 往同一个交换机域里赶。

### 3.6 拓扑感知功能全清单

前面讲的是主干。散在各处的拓扑相关能力汇总一下,一共十项:

**A. 两种算法,按权重组合**

| 算法名 | 默认权重 | 干什么 |
|---|---|---|
| `rdma`(namedzone) | **100** | 按 zone key 分池,兄弟 task 同 zone |
| `continuity` | 0 | 按节点 index 组连续块,紧凑物理放置 |

配置项 `topology.params.rdma.weight` / `topology.params.continuity.weight`。注意权重为 0 的算法**根本不会被实例化** —— 默认配置下 continuity 是关的。

**B. 按卡型分池(IdenticalSpecTopologyAlgo)**

两种算法都被一层泛型包装包住,按 **spec code** 分区 —— spec code 从节点的 NodeSelector 推出来。A100 节点和 H100 节点即使物理上接在同一台交换机,也**不会**被算进同一个 zone。这从机制上杜绝"快卡等慢卡"。

**C. Zone 打分**

`ZoneScore{AffinityCount, NodeCount, NOrderScore, forceTopology}`,比较顺序:

1. 先比 `AffinityCount`(亲和 task 数,越大越好)—— 这是第一关键字
2. 再看 `forceTopology`:强制模式比 `NodeCount` 升序 + `NOrderScore` 降序;非强制模式反过来

**D. 多 job zone 亲和**

PodGroup 注解 `<api-group>/topology-affinity-key`,值可以是**逗号分隔的多个 key**。`ZoneAffinityTracker` 维护 `zone → key → taskID → TaskInfo` 三级映射,`Count()` 数出候选 zone 里同 key 的已放置 task 数,喂给 `AffinityCount`,成为 zone 比较的第一关键字。

**E. 节点 index 与升序落位**

- index 来源:Node 注解 `<api-group>/node-topology-node-index` 优先,否则取**节点名尾部的数字串**
- `selectBestNodeForQuota` 在 `[前一个 task 的节点, 后一个 task 的节点]` 区间里选**最小** index
- `CompareIndex` 决定 task 的处理顺序

目的还是 NCCL 建环:rank 顺序乱掉,通信模式就乱,性能塌方。

**F. 两个强制开关**

| 注解 | 效果 |
|---|---|
| `<api-group>/enable-topology-scheduling` | 需同时 `NeedRDMA()` 为真。开启后**忽略其它插件的打分**,严格按 index 选节点 |
| `<api-group>/enable-force-node-order` | `QuotaAllocate` 提交前校验整个 job 的节点 index 单调,违反则报 `ForceNodeOrderFailed`,**整轮 quota 绑定回滚** |

**G. Spot 场景:方向相反的镜像打分**

普通路径 `QNFns.AddNOrderFn` 直接用 `AntiAffinityScore`(倾向小 zone / 紧凑);Spot 路径 `scoreSpotTask` 用 `1 - AntiAffinityScore`(倾向**大** zone),并取**最高** index 的节点。同一个分数,两个方向 —— 因为 Spot 是填空隙,不是聚拢。

这是**拓扑维度**上的方向反转。同源的另一个反转在**节点级资源堆叠维度**上,即 §2.6 讲的"异向 Binpack"——那个是把 Guarantee 与 Spot 的 binpack 分反着组合。两者是同一个设计哲学在两个维度上的实现。

**H. 零配置开启**

job 里任何一个 task 请求 `rdma/roce` 或 `rdma/hca`,`NeedRDMA()` 即为真,拓扑调度自动开启,不需要任何注解。资源名可以用 `topology.params.rdma.resources` 改。

**I. zone 成员资格**

`IsZoneMember` 要求节点同时满足:Ready、**没有被任何 quota 占用**、**没有 taint**。有污点的节点不进 zone —— 所以在拓扑节点上打 taint 要谨慎,那会直接把它从调度池里摘掉。

**J. 发现与调度解耦**

拓扑发现写 CRD,scheduler 用 informer watch 进 `cache.NodeTopos`,每轮调度从快照取(`ClusterInfo.NodeTopos` → `Session.NodeTopos`)。发现慢(IB 10 分钟一轮)不会挡住调度周期。诊断/模拟接口另有一份 `ClusterTopologyInfo{RdmaZones, Nodes}` 视图。

**没有做的事**:拓扑发现**不碰** NUMA、PCIe、NVLink、节点内 GPU 摆放。它只回答一个问题 —— 哪张 RDMA 网卡接在哪台交换机上。节点内的 GPU 互联拓扑交给 device-plugin 和 kubelet。

---

## 四、调度框架:Volcano 的骨架 + 三处升级

骨架照搬 Volcano:Action / Plugin / Session。

```go
type Action interface { Execute(ssn *Session) }       // 每周期跑的调度动作
type Plugin interface  { OnSessionOpen(ssn *Session)  // 注册回调
                         OnSessionClose(ssn *Session) }
```

每秒一个周期:`OpenSession` 快照 cache + 实例化所有 plugin → 顺序跑配置的 actions → `CloseSession`。变更经 `Statement` 事务 `Commit`(写回 cache)/`Discard`(回滚)。**一个周期一个 session,一个事务**。

三处升级:

**① 三对泛型 PluginFunction**——这是两跳调度的根。Session 持有三个 handler 包:

```
TQFns: Task   → Quota   (第一跳:task 选 quota)
QNFns: Quota  → Node    (第二跳:quota 选节点)
TNFns: Task   → Node    (spot 旁路:task 直接选节点)
```

每个包有 `selectFns/prePredicateFns/predicateFns/bestNFns/nOrderFns`。Volcano 只有 task→node 一对,这里三对——每一跳都能独立挂 predicate/order/bestN。

**② 表达式语言**——plugin 回调怎么组合(AND? INTERSECT? SUM?)可配置。`expr/expr.go` 实现了 `OpAnd/OpOr/OpIntersect/OpSum/OpMin/OpFirstNotPass` 等,默认组合如 `Preemptable = OpIntersect(所有插件的 preemptable)`、`JobReady = and(...)`、`NOrder = sum(...)`,可用配置覆盖。**不用改代码就能调"哪个插件参与哪个决策"**,这是 Volcano 没有的灵活度。

**③ ReconcilablePlugin**——插件可以自带 controller(`GetController(...)`)。Volcano 的插件只在 session 周期内活,Sky-Scheduler 的插件(如 jobqueue)能跑长生命周期 controller,跨 session 维护状态。

---

## 五、Actions:七步流水

默认配置的 action 序列:

```
allocateJob → allocateZone → allocateQuota → bind → reclaim → backfill → releaseQuota
```

| Action | 干什么 | 形象类比 |
|---|---|---|
| **allocateJob** | 排序队列/job,task 选 quota(四档优先级),`AllocateTaskToQuota` | 餐厅:给客人**分配桌号**(quota),还不指定坐哪把椅子 |
| **allocateZone** | job 全到 quota 后,拓扑插件圈 zone,quota 在 zone 内绑节点 | 再决定**坐哪个区**(靠窗/包间=zone) |
| **allocateQuota** | 通用 quota→node 绑定(无拓扑时),按 `node.QuotaIdle` 评分 | 给桌号**指定具体位置** |
| **bind** | quota 已绑节点,task 重验后 `Allocate`→pod 绑节点 | 客人**真的坐下** |
| **reclaim** | 抢占:在抢占者节点找 spot victim 驱逐 | 让**临时占座的人让位** |
| **backfill** | spot 专用:直接 task→node 填空隙 | 把**碎片时间**塞满 spot 任务 |
| **releaseQuota** | 不可调度的 job 回收 quota + 退避 | 取消订座,让位给下一拨 |

注意:**没有独立 preempt action**——Volcano 的抢占折进 `reclaim`,且 victim 只在抢占者自己的绑定节点上找 spot task(比 Volcano 的节点级启发式范围小、更可控)。`proportion` 逻辑被移除,由 quota 层替代。

---

## 六、Plugins:Volcano 继承八个 + 自研六个

继承自 Volcano:`priority` / `gang`(minAvailable + jobReady/jobPipelined/jobStarving)/ `conformance` / `drf` / `predicates`(封装 K8s 原生 NodeAffinity/Taints/PodAffinity)/ `nodeorder` / `binpack` / `backoff` / `rescheduling`。

六个自研 plugin 是核心,前面已展开 Quota 和拓扑,这里补另外四个:

### 6.1 sylas:Spot GPU 调度

spot-gpu 是"可被抢占的便宜 GPU"。每个节点按注解把它拆两个池:

```
   节点的 spot-gpu 资源:
   ┌─────────────────────────────────┐
   │ shared(lowpower)  │ exclusive(idle) │
   │ 多个低优 task 共享 │ 独占,要腾就得驱逐 │
   └─────────────────────────────────┘
```

评分时**预测**要腾出空间需驱逐哪些 exclusive-spot pod(`PredictEvictedPod`),按 PodGroup 分组,再按四策略加权:**优先级类**(低/中/高)、**驱逐 task 数**、**驱逐资源量**、**运行时长**(shortest/longest)。抢占由 `reclaim` 执行,`backfill` 填空隙。Spot RDMA job 还兼容拓扑调度(走同 zone 旁路)。

### 6.2 storage:存储感知

训练任务常要挂载大模型权重/数据集到特定路径。Pod 声明 `RequiredMountPoints`,节点以 **node condition `skyfs-<mpID>`** 上报挂载就绪。`checkMountPointsReady`:condition 必须 True 且心跳时间晚于节点 Ready 时间(兼容旧 daemon 90s 容忍)。挂三阶段 predicate,失败原因 `StorageNotReady`。

### 6.3 SpecResourcePool:多规格资源

节点 label 如 `spec-prefix: a100` / `spec-prefix: h100` 经 `GetResourceSpecFromNodeSelector`(最长 key 优先)转成 spec code。`SpecResourcePool` 按 spec 维度追踪 queue 的 allocatable/allocated/shadow,反映到 `queue.Status.SpecAllocated`。**拓扑算法也按 spec code 实例化**——A100 的 zone 和 H100 的 zone 各算各的,从机制上杜绝混卡。

### 6.4 jobqueue + 诊断

`JobQueue` CRD(用 `Spec.JobSelector` 选 job)是优先级子队列;job 的 `JobEnqueueable` 仅当匹配 JobQueue `Enqueueable()` 才放行,否则原因 `JobBlockedByJobQueue`。配合丰富的不可调度原因词表(`BlockedByJobQueue`/`InsufficientQuota`/`StorageNotReady`/`PodQuotaAffinityNotMatch`...)+ `FitAction` 阶梯,经 `/diagnose/job/:ns/:name` HTTP 接口暴露——**运维不用翻日志猜,直接查 API 知道为什么卡住**。

---

## 七、典型链路:一个 RDMA 训练 job 怎么被调度

把上面串起来,一个请求 `rdma/roce`+`rdma/hca` 的训练 job:

```
1. 提交 → PodGroup 创建 → cache(schedulerName 过滤)收 pod → job 进 Jobs

2. allocateJob:
   quota 四档排序 → TQFns 选 quota → AllocateTaskToQuota
   (task 进 AllocatedToQuota,还没绑节点)
   gang + quotapredicates 把关 → commit

3. allocateZone(全到 quota 后):
   PredicateZone(job) → 拓扑插件按 spec code 算 zone
   namedzone: 已绑兄弟 task 的交换机域
   → QNFns 在 zone 内选最小 index 节点绑 quota

4. bind:
   quota 已绑节点 → TNFns 重验 → Allocate → cache.Bind
   pod 落节点,按升序 index 保持物理 rank 顺序

5. 资源不足时:
   reclaim 在抢占者节点找 spot victim 驱逐
   backfill 填 spot 队列

6. 不可调度:
   /diagnose 返回 BlockedByJobQueue / InsufficientQuota / StorageNotReady ...
```

---

## 八、与 Volcano 差异一表

| 维度 | Volcano | Sky-Scheduler |
|---|---|---|
| 调度模型 | Pod→Node 一跳 | **Task→Quota→Node 两跳**(新增 `AllocatedToQuota`) |
| 抢占 | 独立 preempt(节点级) | 折进 reclaim,只在自己节点找 spot victim |
| 比例分配 | proportion 插件 | 移除,quota 层替代 |
| 拓扑 | 无原生 | **RDMA Zone**(RoCE/IB 发现 + namedzone/continuity) |
| Spot | 无 | **sylas**(shared/exclusive 池 + 四策略驱逐评分) |
| 存储 | 无原生 | **storage**(node condition 挂载点就绪) |
| 多规格 | 无 | **SpecResourcePool**(按 spec 分池,拓扑也按 spec) |
| 资源预留 | 无 | **ReservedTask + TTL**(重启回原位) |
| 准入 | queue 层 | **JobQueue CRD** + 优先级子队列 |
| 诊断 | 简单 | **FitAction 阶梯 + /diagnose API** |
| 框架 | session + plugin | 同 + **三对泛型 PluginFunction** + **表达式语言** + **Statement 事务** + **ReconcilablePlugin** |

---

## 九、读后感

写完这篇,几个设计让我反复回味:

1. **Quota 两跳 = 解耦**。最朴素的设计原则——"资源分配"和"节点选择"是两类问题,不该挤在一跳里。拆开后,quota 层管逻辑(亲和/预留/静态绑定/多规格),节点层管物理(拓扑/存储/亲和),每层复杂度可控。代价是状态机多了 `AllocatedToQuota` 中间态,但 `fixQuotaBinding` 自愈兜底,值得。

2. **拓扑 = Zone + 升序 index**。发现侧只做"NIC→交换机"一跳映射,简单到一眼看穿;调度侧用 namedzone 把同交换机域当一个放置单元,再按节点 index 升序落 task 保持物理 rank。没有花哨的算法,但精准命中"训练通信组要聚拢"的核心需求。

3. **请求即开启**。`NeedRDMA() == EnableTopologyScheduling()`——请求 RDMA 资源自动开拓扑调度,零配置。好的抽象应该让对的事自动发生,而不是逼用户记一堆开关。

4. **表达式语言**。plugin 回调组合可配置,这是 Volcano 没有的灵活度。生产调度器的需求千变万化,硬编码组合等于把策略焊死在代码里,可配置才是正道。

5. **诊断 API**。`/diagnose` 把"为什么不可调度"做成结构化输出——运维不用翻日志猜,直接查 API。这是把"可观测性"当一等公民的设计,很多调度器没做到。

它跟同日几篇形成完整图景:[多调度器共存](2026-08-23-Kubernetes多调度器共存实践指南.md)讲"能不能并存",[Volcano Queue 全流程](2026-08-23-Volcano-Queue全流程拆解.md)讲"Volcano 内部怎么分资源",本篇讲"在 Volcano 框架上怎么为 AI 训练做深度定制"——这是 Volcano 衍生调度器走向垂直纵深的一个实例。

---

### 参考
- 调度框架与 Gang 语义:Volcano 设计文档
- 多调度器共存机制:[一个集群,多个调度器:Kubernetes 多调度器共存实践指南](2026-08-23-Kubernetes多调度器共存实践指南.md)
- Volcano Queue 全流程:[Volcano Queue 全流程拆解](2026-08-23-Volcano-Queue全流程拆解.md)
- RDMA/RoCE/IB:InfiniBand Architecture、RoCE 规范、`ibnetdiscover`/`lldpcli` 文档
