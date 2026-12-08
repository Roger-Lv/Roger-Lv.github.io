---
title: "从架构到恢复现场：读懂 DLRover 的故障诊断、弹性重启与 Checkpoint"
date: 2026-12-08 17:18:30
categories: AI Infra
tags: [PyTorch, 分布式训练, 容错]
description: "面向初学者的源码学习笔记。一次训练故障，怎样从“被发现”走到“继续有效训练”。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# 从架构到恢复现场：读懂 DLRover 的故障诊断、弹性重启与 Checkpoint

> 面向初学者的源码学习笔记  
> 主线：一次训练故障，怎样从“被发现”走到“继续有效训练”  
> 核对日期：2026-12-08

## 阅读说明

学习 DLRover 时，最容易遇到的困难，是同时看到 Master、Agent、诊断器、动作队列、Rendezvous、共享内存和 Checkpoint，却不知道这些模块怎样组成一条完整的恢复链路。

本文围绕一个问题展开：

**DLRover Agent 执行了一个动作之后，训练现场究竟发生了什么？**

我们会逐步追踪进程、通信和训练状态的变化，并把 DLRover Flash Checkpoint、PyTorch Distributed Checkpoint（DCP）、Megatron Core 的 `torch_dist` 放回各自负责的位置。

本文主要分析 **Kubernetes 上基于 PyTorch Elastic 的 DLRover 训练管理路径**。Ray、TensorFlow PS、动态数据切分和自动资源优化会放在架构边界中说明，不把不同模式拼成一条必经调用链。

源码分析以 DLRover 提交 [dbb84019b51b9dca0f8242123b49506efc80b84b][dlrover-version] 为基线；PyTorch Elastic 参考提交 [b335a5ca83de679e9faf780dbbf606e9e37d343f][torch-version]；Megatron-LM 参考提交 [2a234a8e6a8e70c3bb9015d74d493130eac9d075][megatron-version]。版本相关的函数、默认参数和适配行为，应与实际安装版本对照。

文中的流程图是对代码关系的概括；标注“伪代码”的片段用于讲解控制关系，不是可以直接部署的完整程序。

**建议阅读路线：** 第 1～4 节建立架构概念；第 5～9 节跟踪诊断、动作与重启；第 10～14 节理解状态保存和重分片；第 15～18 节通过案例、源码路线与练习检验理解。

---

## 1. DLRover 要解决什么问题？

设想一个训练任务使用 4 个节点，每个节点有 2 张 GPU，共启动 8 个训练进程。训练期间，一个进程异常退出，或者某个节点的通信长时间没有进展。

在同步分布式训练中，其他进程通常还要参加同一批集合通信。一个参与者出问题，影响往往会沿着通信依赖扩散。

恢复训练至少需要回答六个问题：

1. 故障发生在哪里，是进程退出、通信卡住，还是节点不可用？
2. 应该重启本地进程，还是申请重建训练节点？
3. 其他参与者怎样进入新一轮训练？
4. 新进程的 rank、world size 和通信入口是什么？
5. 从哪一个完整、可用的 Checkpoint 恢复？
6. 恢复后的优化器、学习率和数据进度是否仍然正确？

DLRover 的价值在于把诊断、进程管理、节点管理、弹性组网和 Checkpoint 协作连接起来。实际前向计算、反向传播、优化器更新，仍由训练代码及其框架执行。[项目概览][readme]

一个有助于分析性能的教学近似是：

$$
T_{\mathrm{recovery}}
\approx
T_{\mathrm{detect}}
+
T_{\mathrm{stop}}
+
T_{\mathrm{rendezvous}}
+
T_{\mathrm{start}}
+
T_{\mathrm{load}}
+
T_{\mathrm{replay}}
$$

分别表示发现故障、停止旧进程、重新组网、启动新进程、加载状态和重算丢失进度的时间。实际步骤可能重叠，因此这不是严格的性能公式。

这个分解解释了为什么“更快启动进程”还不够：如果每次都要从很旧的 Checkpoint 恢复，大量时间仍会消耗在重复计算上。

---

## 2. 先分清六个经常混用的概念

| 概念 | 表示什么 | 与其他概念的关系 |
| --- | --- | --- |
| 物理节点 / Kubernetes Node | 承载容器和设备的机器 | 一台机器可以承载多个 Pod |
| 训练 Pod | Kubernetes 管理的运行单元 | 通常在其中启动 Agent 和训练进程 |
| DLRover Agent | 管理本地训练进程的进程 | 负责启动、监控、停止和重启 |
| 训练 Worker | 执行训练入口的操作系统进程 | 常见配置是一进程使用一张 GPU |
| WorkerGroup | Agent 侧描述本地 workers 的管理对象 | 包含进程身份、状态和启动规格 |
| ProcessGroup | PyTorch 的分布式通信组 | 由训练进程初始化，可跨多个节点 |

还要注意，**操作系统进程组**是发送信号、管理进程的一类机制，与上表中的 WorkerGroup、ProcessGroup 不是同一个对象。

例如，一个 Agent 管理 8 个本地训练进程，这 8 个进程属于一个本地 WorkerGroup；但它们参加的 PyTorch ProcessGroup 可能包含整个作业的 64 个进程。模型并行训练还可能进一步建立 TP、PP、DP 等多个通信组。[PyTorch Agent 定义][torch-agent]

后文中的“节点”如果出现在 DLRover 的 `node_id`、NodeAction 等语境里，通常指作业管理中的训练节点实例，不应直接等同于物理机器。

---

## 3. 总体架构：控制、训练与状态保存怎样连接？

下面是本文主线的完整关系图。为方便阅读，多个同构训练 Pod 只展开一个。

```mermaid
flowchart TB
    U["训练代码与作业配置"] --> O["ElasticJob 与 Operator"]
    O --> M["Job Master"]

    subgraph CONTROL["控制面"]
        direction TB
        M --> J["节点管理与资源规划"]
        M --> D["诊断管理"]
        M --> R["Rendezvous 管理"]
        D --> Q["JobContext 动作队列"]
        J --> K["Scaler 与 Kubernetes API"]
    end

    K -->|"创建 Pod 后由容器入口启动"| A

    subgraph LOCAL["每个训练 Pod"]
        direction TB
        A["ElasticTrainingAgent"] --> W["本地 WorkerGroup"]
        A --> C["MasterClient"]
        L["本地诊断"] --> AQ["AgentContext 动作队列"]
        AQ --> A
        L -. "故障处理可直接执行" .-> A
        W --> T["训练进程与 GPU"]
        T -. "退出与运行信息" .-> L
    end

    C <-->|"心跳、成员与状态请求"| M
    Q -. "经心跳响应下发" .-> AQ
    R -. "本轮成员与轮次" .-> A

    subgraph CHECKPOINT["Checkpoint 路径"]
        direction TB
        E["训练侧 CheckpointEngine"] --> H["共享内存快照"]
        H --> S["Agent 侧异步 Saver"]
        S --> F["持久化存储"]
    end

    T --> E
    A -. "管理保存器生命周期" .-> S
    H -. "可用时恢复" .-> T
    F -. "从存储恢复" .-> T
    T <-->|"NCCL 等训练通信"| P["其他 Pod 的训练进程"]
```

这张图需要结合下面三个关系理解：

**第一，Master 管理作业层面的决策与协调。** 它维护节点状态、组织 Rendezvous、运行全局诊断，并通过相应的平台实现执行资源变更。

**第二，Agent 直接管理本地训练进程。** 当它执行 restart 时，受影响的是它持有的 WorkerGroup：旧进程结束，新进程启动。

**第三，Checkpoint 数据与梯度数据走各自的路径。** 状态由训练进程提供给 Checkpoint 组件；梯度和训练张量通过训练通信后端交换，不通过 Master 的心跳接口转发。

在该 Kubernetes 实现中，ElasticJob Operator 主要负责启动 Master Pod 和更新作业状态；训练 Worker Pod 由 Master 侧管理逻辑启动。把所有 Pod 的创建都归给 Operator，会模糊实际责任。[Operator 说明][operator]、[Master 实现][dist-master]

### 3.1 各模块的职责速查

| 层次 | 代表模块 | 主要责任 |
| --- | --- | --- |
| 作业入口 | ElasticJob、Operator、启动命令 | 表达作业、启动管理组件 |
| 作业管理 | DistributedJobMaster、DistributedJobManager、Scaler | 节点状态、恢复计划、资源变更 |
| 全局诊断 | DiagnosisMaster、Diagnostician、JobContext | 解释观测信号、产生和路由动作 |
| 本地管理 | ElasticTrainingAgent、DiagnosisAgent、AgentContext | 本地监控、动作执行、进程生命周期 |
| 成员协调 | MasterRendezvousHandler、ElasticTrainingRendezvousManager | 确定成员、分配身份、组织新一轮启动 |
| 训练执行 | PyTorch、Megatron 等训练框架 | 计算、集合通信、模型和优化器更新 |
| 状态保存 | CheckpointEngine、SharedMemoryHandler、AsyncCheckpointSaver | 快照、共享内存协调、持久化与加载 |

### 3.2 其他 DLRover 能力处在什么位置？

“全面理解架构”还需要知道哪些是可选能力，哪些属于另一种实现模式。

| 能力 | 位置与作用 | 使用边界 |
| --- | --- | --- |
| XPU Timer 集成 | 提供更细粒度的训练运行时观测 | 需要相应部署、端口和采集配置 |
| 集群监控、资源优化、Brain | 辅助生成资源配置和伸缩计划 | 不同部署模式使用不同组件 |
| TaskManager / 动态数据切分 | 向接入的数据客户端分配数据任务 | 需要启用并接入，不自动替代任意 DataLoader |
| ElasticPsService | 管理 PS 训练相关服务 | 属于 TensorFlow / PS 等训练分支 |
| Ray Unified 架构 | 以 actor 等计算实体组织工作负载 | 与本文基于 PyTorch Elastic 的路径分别理解 |
| ATorch、TFPlus | 相关训练框架扩展 | 不应把所有扩展都当作每次容错的必经模块 |

Ray 架构可以部署在 Kubernetes 上，但“Ray 的运行环境是 Kubernetes”和“内部走本文相同的 Agent 管理链”是两个问题。[架构设计][overview]

---

## 4. 训练怎样启动：Agent 启动进程，训练代码初始化计算

从训练 Pod 启动开始，可以把主过程分成两层。

### 4.1 Agent 完成启动准备

Agent 根据启动配置组织 Rendezvous，为本地 WorkerGroup 分配 rank 和 world size，确定通信入口，然后调用 PyTorch Elastic 的进程启动能力。

新进程会获得诸如以下环境变量：

| 环境变量 | 用途 |
| --- | --- |
| `LOCAL_RANK` | 本节点中的训练进程序号 |
| `RANK` | 本轮训练中的全局进程序号 |
| `WORLD_SIZE` | 本轮训练进程总数 |
| `MASTER_ADDR`、`MASTER_PORT` | 常见初始化路径中的通信协调入口 |
| `GROUP_RANK`、`GROUP_WORLD_SIZE` | Agent / 节点组层面的身份与规模 |

这些变量是**新进程的启动输入**。现有 ProcessGroup 不会因为某处把 `WORLD_SIZE` 改成了另一个值，就自动变成新的通信组。[进程启动实现][torch-local-agent]

### 4.2 训练代码完成状态初始化

新训练进程从训练入口重新执行。一个概念性的顺序是：

```python
# 教学伪代码：实际顺序由框架及并行方式决定。
select_local_device()
initialize_distributed_process_groups()
model, optimizer, scheduler = build_training_objects()
restore_checkpoint_if_available()
resume_data_pipeline()
run_training_loop()
```

使用 FSDP、Megatron 等框架时，并行包装、构建目标分片布局和加载状态的顺序会更复杂，但原则相同：

**Agent 让训练代码重新运行；训练代码或框架的恢复逻辑把保存的状态装回新对象。**

这也解释了为什么“进程成功启动”与“训练成功恢复”之间还隔着状态加载、通信初始化和首个有效训练 step。

---

## 5. 从监控到诊断：一个信号怎样变成一个动作？

诊断可以理解为三个连续步骤：

1. **采集事实**：进程退出码、心跳、日志、训练事件、设备指标。
2. **解释事实**：判断是否存在故障，是否需要进一步收集证据。
3. **提出动作**：重启、重建、采集现场、报告事件或终止作业。

不同位置看到的事实并不一样：

| 观察位置 | 可能获得的信息 | 不能直接推出什么 |
| --- | --- | --- |
| 本地 Agent | 子进程退出、失败信息、进程资源占用 | 不能单凭一个本地现象确定整个集群的根因 |
| Master | 节点心跳、节点事件、跨节点诊断信息 | 心跳正常不等于训练 step 正常推进 |
| 训练框架 / 运行时观测 | 训练事件、算子或通信进度 | 需要结合时间窗口和上下文解释 |
| 设备 / 集群监控，如接入的 DCGM | 设备利用率、内存、网络及硬件相关信息 | 低利用率本身不等于死锁 |

XPU Timer 与设备监控是不同来源的观测。DLRover 注册了某个 collector，也不代表它一定能获取数据：所核对的 XPU Timer collector 还会检查 endpoint 配置和端口状态。[XPU Timer 采集器][xpu-collector]

例如，DCGM 的 SM、Tensor 管线活动等指标描述设备在采样窗口中的活动情况，并不直接标识是哪一行代码或哪个 kernel 导致了当前数值。要判断训练是否有效推进，仍需把这些指标与训练吞吐、step 和运行时事件关联起来。[DCGM Profiling 文档][dcgm]

### 5.1 全局诊断与本地诊断可以并行存在

Master 可以根据全局信号产生动作，再下发给 Agent。

Agent 也可以在发现本地 workers 失败后，直接调用本地诊断逻辑，并立即执行产生的动作。这条故障处理路径不必先绕到 Master，也不必先经过本地动作队列。

此外，Agent 的周期性诊断任务可以把动作放入 AgentContext，随后由主循环消费。[本地诊断实现][diagnosis-agent]、[训练主循环][training]

因此，架构图里的“Master → Agent”只是动作来源之一。

---

## 6. 两级动作队列：诊断结论怎样到达执行者？

DLRover 的动作传递涉及两份独立的队列：

- **Master 进程中的 JobContext 队列**：等待 Master 自己处理，或等待目标 Agent 取走。
- **每个 Agent 进程中的 AgentContext 队列**：保存这个 Agent 准备执行的动作。

它们不是同一块跨机器共享内存。Master 通过心跳响应把动作内容传给 Agent，Agent 再重建动作对象。[JobContext][job-context]、[AgentContext][agent-context]

### 6.1 一次心跳下发的完整过程

```mermaid
sequenceDiagram
    participant D as Master 诊断器
    participant M as Master 与 JobContext
    participant H as Agent 心跳线程
    participant A as Agent 主循环
    participant W as 本地训练进程

    D->>M: 产生动作并进入对应分区
    H->>M: 上报当前节点心跳
    M->>M: 优先取该 node_id 的动作
    M-->>H: 返回动作类名与序列化内容
    H->>A: 放入本地 AgentContext
    A->>A: 取出可执行动作
    A->>W: 按动作停止、启动或采集现场
```

从源码追踪，可依次看：

`collect_node_heart_beat()`、`_report_heartbeat()`、`MasterClient.report_heart_beat()`、`DiagnosisAgent.send_heartbeat()`、`_check_and_process_diagnosis_action()`。

注意，**心跳返回动作，只说明进入了传递流程，不说明动作已经执行完毕**。[Master 节点管理][job-manager]、[RPC 服务端][servicer]、[MasterClient][master-client]

### 6.2 `instance` 决定动作由谁领取

| `instance` | 含义 | 消费方式 |
| --- | --- | --- |
| `MASTER_INSTANCE = -1` | 交给 Master | Master 自己的诊断消费循环 |
| `ANY_WORKER_INSTANCE = -2` | 交给任意一个 Agent | 某个 Agent 的心跳领取 |
| `LOCAL_INSTANCE = -3` | 当前实例本地动作 | 本地处理路径 |
| 具体 `node_id` | 交给指定节点实例的 Agent | 该节点的心跳领取 |

Master 处理心跳时，先查该 `node_id` 的分区，没有可执行动作再查 `ANY_WORKER` 分区。

Agent 主循环则依次检查 `LOCAL_INSTANCE`、`ANY_WORKER_INSTANCE` 和自身 `node_id` 分区。这两处顺序分别用于下发与本地消费，不能理解为整个系统共享一个严格的 FIFO 队列。

**ANY_WORKER 表示竞争领取，不表示广播。** 一个动作被某次心跳取走后，不会自然复制给所有 Agent。需要所有节点执行时，必须为各个目标安排动作，或者使用明确的广播实现。[动作队列][diagnosis-action]、[常量定义][diagnosis-constants]

`NodeAction.node_id` 与 `DiagnosisAction.instance` 也不应混用：前者是动作载荷里的节点信息，后者用于路由。Agent 执行 restart 时，实际操作的是自己的 `self._worker_group`。

### 6.3 这不是具备完整可靠性协议的消息中间件

所核对的 `DiagnosisActionQueue` 使用按 instance 分区的 deque 和线程锁：

- 可执行动作被取出后离开队列。
- 过期动作被丢弃。
- 尚未到执行时间的动作被保留。
- 每个分区有容量限制，当前常量为 1000；满容量后继续追加可能淘汰最早入队的动作。
- 去重规则覆盖特定动作条件，不能理解为任意动作的全局幂等保证。

据此不能推导出持久化、执行确认、可靠重投或 exactly-once 语义。分析故障时，应分别确认“动作产生”“动作下发”“动作被执行”这几个阶段。[队列实现][diagnosis-action]

---

## 7. 动作怎样真正影响训练现场？

核心入口是 `ElasticTrainingAgent._process_diagnosis_action()`。

| 动作 | Agent 实际执行 | 训练现场的变化 |
| --- | --- | --- |
| `RESTART_WORKER` | 调用 `_restart_workers(self._worker_group)` | 停止本地旧进程，启动新一代进程 |
| `RELAUNCH_WORKER` | 停止 workers，把 WorkerGroup 设为 FAILED | 当前本地训练被放弃，后续由退出与上层恢复路径处理 |
| `COLLECT_METRIC` | 调用 `_collect_metric()` | 收集进程和节点信息，默认写入 Agent 日志 |
| `DUMP_KERNEL` | 对本地训练 PID 执行 CUDA 调试器采集 | 获取 GPU 执行现场，并等待本次本地采集结束 |
| `EventAction` | 调用 `report_event()` | 向 Master 上报事件 |
| `JobAction` | 调用 `report_action()` | 把作业级动作交给 Master 后续处理 |

这张表揭示了 Agent 的三个主要作用点：**操作系统进程、下一轮启动输入、诊断和状态保存协作**。[动作执行源码][training]

### 7.1 RESTART 与 RELAUNCH 的责任边界

`RESTART_WORKER` 通常保留 Agent 和 Pod，只替换本地训练进程。

`RELAUNCH_WORKER` 在动作函数里做的是“停止 + 标记失败”。它本身没有调用 Kubernetes API 创建 Pod。在正常故障处理路径中，失败结果会推动退出及上层节点恢复；Master 再根据策略形成恢复计划，由 scaler 和平台执行。

“重建 Pod”也不意味着“一定换物理机器”。实际落点还受调度与故障隔离规则影响。[节点恢复实现][job-manager]

### 7.2 采集动作也有执行成本

`COLLECT_METRIC` 的默认参数是 `log_only=True`，因此不能把它概括为“采集后一定自动上报 Master”。

`DUMP_KERNEL` 会对本地训练进程调用 `cuda-gdb`，在当前实现中使用有上限的并发和超时。它会同步等待本次采集结束，从而阻塞当前 Agent 的后续动作处理，也可能影响被调试进程的运行时序。

**本地先 dump 再 restart，不等于全局所有节点 dump 完才允许任何节点 restart。** 不同 Agent 的心跳、分区取数和执行进度不同；普通动作队列没有提供这样的全局屏障。[采集实现][training]

### 7.3 Master 执行自己的动作

Master 的诊断消费循环对作业终止、作业重启分别调用对应的请求逻辑；其他动作再交给 JobManager。

JobManager 处理节点动作时，会把它转换成节点状态事件，并接入已有节点生命周期和恢复流程。理解这一层，有助于区分：

- 谁决定应该恢复；
- 谁管理本地进程；
- 谁向平台提交节点变更。

这些职责分散在不同模块，而不是集中在 Agent 的一个函数里。[Master 动作处理][dist-master]、[JobManager 动作处理][job-manager]

---

## 8. 一次 restart 的真实调用链

理解 Agent 如何影响训练现场，最值得读透的是以下三个方法：

| 方法 | 职责 |
| --- | --- |
| `_invoke_run()` | 管理整个运行过程，可能跨越多次 worker 重启 |
| `_initialize_workers()` | 为一组新 workers 完成 Rendezvous 和启动 |
| `_restart_workers()` | 停止旧 workers，再进入初始化流程 |

### 8.1 DLRover 怎样复用 PyTorch Elastic？

继承关系是：

**DLRover ElasticTrainingAgent → PyTorch LocalElasticAgent → PyTorch SimpleElasticAgent。**

其中，通用的 `_restart_workers()` 定义在 `SimpleElasticAgent`。

下面是保留控制关系的教学伪代码：

```python
class SimpleElasticAgent:
    def _restart_workers(self, group):
        self._stop_workers(group)
        group.state = STOPPED
        self._initialize_workers(group)


class ElasticTrainingAgent(LocalElasticAgent):
    def _restart_workers(self, group):
        update_restart_counters()
        prepare_checkpoint_saver_for_restart()
        super()._restart_workers(group)
```

关键是 **self 仍然指向 DLRover 的 Agent 实例**。因此，即使已经进入父类函数，`self._stop_workers()`、`self._initialize_workers()` 仍会分派到 DLRover 覆盖的方法。

这不是两套 Agent 在相互发送消息，而是同一个对象的继承和方法调用关系。[DLRover Agent][training]、[PyTorch 基类][torch-agent]

### 8.2 调用链展开以后，训练现场发生什么？

```mermaid
flowchart TB
    A["执行 RESTART_WORKER"] --> B["更新计数并重置 Saver 协调状态"]
    B --> C["进入 PyTorch 重启逻辑"]
    C --> D["停止本地旧训练进程"]
    D --> E["调用 DLRover 初始化逻辑"]
    E --> F{"启用网络检查"}
    F -->|"是"| G["执行网络检查"]
    F -->|"否"| H["完成 Rendezvous"]
    G --> H
    H --> I["分配身份并启动新进程"]
    I --> J["新训练入口执行恢复逻辑"]
```

从操作系统角度看，旧 PID 消失，新 PID 出现；旧进程持有的 Python 对象和设备上下文不会被原样继承。

停止过程会结合 PyTorch 的进程关闭能力和 DLRover 的补充清理、超时处理。具体信号和设备相关分支依赖平台与版本，不能把所有设备都概括成完全相同的停止流程。

### 8.3 reset_shared_memory 不是“把训练状态恢复了”

DLRover 的重启路径会调用 `AsyncCheckpointSaver.reset()`。它涉及停止旧提交过程、重置共享内存 handler 的创建状态、释放相应锁等协调工作。

这属于**跨训练进程生命周期管理共享资源**：

- 不等于把模型参数加载回 GPU；
- 也不能简单翻译成“把所有 Checkpoint 数据清空”。

新进程究竟能否读到旧快照，还要经过相应 CheckpointEngine 的有效性检查和加载逻辑。[Saver 生命周期实现][saver]

### 8.4 _invoke_run() 怎样把这些阶段串起来？

可以把其主线理解为：

1. 准备异步 Checkpoint 保存器。
2. 初始化并启动 workers。
3. 循环处理诊断动作、监控 workers。
4. 成功时处理退出协调和保存收尾。
5. 失败时按条件补存已有共享内存快照，执行本地诊断，再执行恢复动作。
6. 健康期间检查成员变化，必要时进入相应保存、协调和重启流程。

优雅退出、网络检查、UCP（Universal Checkpoint，通用 Checkpoint）转换等属于配置相关分支。本文所说的 UCP 路径，指开启相应模式后为后续恢复执行的 Checkpoint 转换流程，并非所有重启必然执行的步骤。[主循环实现][training]

还有一个容易忽略的细节：PyTorch 初始化完成后会先把 WorkerGroup **乐观地**标为 HEALTHY，再依靠后续监控确认状态。因此：

**HEALTHY 表示进程管理状态，并不能单独证明训练步数在增加。** [状态设置实现][torch-agent]

---

## 9. Rendezvous：重新决定“谁一起训练”

进程重启后，不能直接沿用旧通信组。新的训练成员需要重新确定身份和通信入口。

Rendezvous 可以理解为一次“集合与登记”：它决定参与本轮训练的节点、每个节点启动多少训练进程，以及怎样为这些进程分配身份。

### 9.1 两个容易放错位置的类

| 类 | 所在位置 | 作用 |
| --- | --- | --- |
| `MasterRendezvousHandler` | Agent 侧 | 向 Master 加入、查询 Rendezvous |
| `ElasticTrainingRendezvousManager` | Master 侧 | 管理等待成员、完成条件、轮次和本轮成员集合 |

`MasterRendezvousHandler` 名字中包含 Master，是因为它向 Master 请求服务；它并不因此运行在 Master 进程中。[Agent 侧实现][training]、[Master 侧实现][rdzv-manager]

### 9.2 什么时候能完成一轮 Rendezvous？

在所核对的实现中，Master 会处理退出节点，并检查前置条件。核心完成条件包括：

- 等待成员数达到 `max_nodes`；
- 或者达到 `min_nodes`，并且从**最后一次新成员加入**开始，已经等待足够时间。

还可能受到 `node_unit` 和可选前置检查的限制。例如，在等待窗口结束的分支中，人数会按 `node_unit` 向下取整，多余成员继续等待；某些 UCP 转换路径未完成时，前置检查会阻止本轮完成。

因此，Rendezvous 不能笼统理解为“永远等所有机器到齐”，也不能理解为“任意两台机器来了就马上继续”。它有明确的规模与等待规则。[完成条件][rdzv-manager]

```mermaid
flowchart TB
    A["Agent 加入等待集合"] --> B["检查退出成员和前置条件"]
    B --> C{"前置条件通过"}
    C -->|"否"| W["继续等待或处理超时"]
    C -->|"是"| D{"达到最大规模"}
    D -->|"是"| G["确定本轮成员"]
    D -->|"否"| E{"达到最小规模且等待窗口结束"}
    E -->|"否"| W
    E -->|"是"| F["按 node_unit 选择成员"]
    F --> G
    G --> H["返回有序 world 和轮次"]
    H --> I["Agent 确认自己被选中"]
    I --> J["分配训练进程 rank"]
```

Agent 查询到非空 world 还不够，自己的 `node_rank` 必须实际包含在这份 world 中，才能继续启动该轮训练。

### 9.3 node_id、node_rank 与 global rank

| 名称 | 含义 | 是否适合当永久训练身份 |
| --- | --- | --- |
| `node_id` | DLRover 管理的节点实例 ID，也用于动作路由 | 不是训练 GPU rank |
| `node_rank` | 节点加入 Rendezvous 时使用的逻辑标识，作为 world 的键 | 不保证等于本轮 group_rank |
| `group_rank` | 该节点在本轮有序 world 中的位置 | 本轮计算得到 |
| `local_rank` | 当前 Agent 内部训练进程序号 | 仅本地有意义 |
| `global rank / RANK` | 本轮所有训练进程中的序号 | 重启、伸缩后可能变化 |
| `WORLD_SIZE` | 本轮训练进程总数 | 不是节点数 |

举一个假设例子。Master 返回的有序 world 为：

```python
world = {
    3: 4,  # node_rank=3 的节点启动 4 个进程
    8: 4,  # node_rank=8 的节点启动 4 个进程
}
```

则分配结果为：

| node_rank | group_rank | local ranks | global ranks |
| --- | --- | --- | --- |
| 3 | 0 | 0、1、2、3 | 0、1、2、3 |
| 8 | 1 | 0、1、2、3 | 4、5、6、7 |

这里 `WORLD_SIZE=8`，节点组数量为 2。节点 8 没有成为 global rank 8；它的全局编号来自本轮有序成员中前面各节点的进程数累加。

这也是为什么恢复代码不能无条件假设“旧 rank 3 的状态文件，只能由新 rank 3 加载”。[rank 分配实现][training]、[world 返回逻辑][servicer]

### 9.4 其他健康节点为什么也会重启？

故障节点重新加入 Rendezvous 后，健康 Agent 可以通过成员变化查询，发现有等待参与的新一轮成员，从而启动本地重启。其他进程也可能先因通信失败而进入恢复路径。

这不是要求 Master 立即向所有进程广播一个 kill 信号，也不意味着各节点在同一时刻停止。恢复可以由不同节点上的不同观察触发，最终在新一轮 Rendezvous 汇合。[成员变化检测][training]、[等待成员查询][rdzv-manager]

### 9.5 MasterKVStore、训练 Store 与 NCCL 分别做什么？

| 机制 | 主要使用者 | 交换的内容 |
| --- | --- | --- |
| Agent 的 MasterKVStore / PrefixStore | Agent 侧协调逻辑 | 本轮启动和协调信息 |
| 训练进程使用的 c10d Store | 训练进程初始化逻辑 | 建立 ProcessGroup 所需的协调数据 |
| NCCL 等通信后端 | 训练进程与设备 | 梯度、参数或其他训练张量 |

Agent 通过 Master 协调出来的地址与端口，可以作为新训练进程的启动参数。在常见的 `env://` 路径中，训练进程再根据环境变量创建或连接相应的 TCPStore。

这里的 `MASTER_ADDR` 指训练通信初始化使用的入口，通常由本轮 `group_rank=0` 的 Agent 协调选定。它不能直接理解成 DLRover Job Master 的 RPC 地址。

不要据此推导为“训练进程直接继承 Agent 的 MasterKVStore 对象”，也不要把 Store 当作每一步梯度传输的通道。[PyTorch Rendezvous 接口][torch-rdzv-api]、[训练进程 Store 实现][torch-rdzv]

---

## 10. 训练恢复需要哪些状态？

重新组网解决的是“哪些进程一起运行”，Checkpoint 解决的是“这些进程从什么训练状态开始”。

一个完整恢复点通常涉及以下信息：

| 状态 | 恢复它的原因 |
| --- | --- |
| 模型参数与必要 buffer | 恢复模型数值状态 |
| 优化器状态 | 恢复 Adam 动量、方差、step 等更新历史 |
| 学习率调度器 | 继续原有调度进度 |
| 训练 step / consumed samples | 确定训练已完成到哪里 |
| 随机数状态 | 恢复 dropout、采样等相关随机过程 |
| DataLoader / sampler / 数据游标 | 确定接下来应消费哪些数据 |
| AMP scaler 等辅助状态 | 维持相应数值训练策略 |
| 并行布局和格式元数据 | 确定各分片对应哪些逻辑状态 |

这是一份**恢复设计清单**，不是 DLRover 会自动从任意训练代码中提取所有状态的承诺。训练框架和调用方必须把需要的状态纳入保存协议。[DCP 使用教程][dcp-tutorial]

只保存模型参数，往往足以进行推理；要续训，还需要判断优化器、调度器、数据进度等状态能否一致恢复。

### 10.1 什么叫“同一个训练时刻”？

假设模型参数来自 step 1200，Adam 状态来自 step 1190，scheduler 却已经走到 step 1250。

这些文件可能全部可以正常反序列化，但组合起来不代表训练过程中的一个一致恢复点。

所以，Checkpoint 正确性至少有三个层面：

1. 单个分片没有写到一半；
2. 需要组合的分片属于同一个逻辑保存时刻；
3. 模型、优化器与其他训练状态的含义相互匹配。

step 检查有助于发现第二类问题，但不能代替完整的数据、格式和成员关系校验。

### 10.2 副本与分片要先区分

普通 DDP 中，各 rank 通常各持有完整模型副本。FSDP 或模型并行训练中，不同 rank 可能只持有某个参数、优化器状态或模型层的一部分。

因此：

- 多个 rank 保存了相同模型副本，不代表模型被切成了多份；
- 某一个真正不同的 shard 缺失，可能使整个状态无法恢复；
- 即使模型参数是副本，rank-specific RNG、数据状态等也不能随意忽略。

这一区分会直接影响 `local_shard_num`、保存角色和弹性恢复方式。

---

## 11. Flash Checkpoint：把快照与慢速持久化分开

Flash Checkpoint 的核心思想，是让训练进程先形成可用的内存快照，再由 Agent 侧保存器完成耗时的持久化。

这里有三个重要对象：

| 对象 | 所在位置或角色 | 主要工作 |
| --- | --- | --- |
| `CheckpointEngine` 及框架适配器 | 训练进程侧 | 接收 state dict、组织快照、提供加载接口 |
| `SharedMemoryHandler` | 共享内存访问与元数据管理 | 协调数据布局、读写状态和共享资源 |
| `AsyncCheckpointSaver` 及子类 | Agent 侧 | 响应保存事件、写入存储、执行对应提交逻辑 |

旧设计文档中使用过 TrainCkptManager、AgentCkptManager 等概念名称。理解设计时可以参考，阅读当前源码时应对应到实际类。[Flash 设计][flash-design]、[CheckpointEngine][engine]、[Saver 实现][saver]

### 11.1 一次典型保存的时序

```mermaid
sequenceDiagram
    participant T as 训练进程
    participant H as 共享内存
    participant A as Agent Saver
    participant F as 持久化存储

    T->>T: 在一致边界组织训练状态
    T->>H: 获取协调权限并复制快照
    H-->>T: 快照复制完成
    T->>A: 发送保存事件
    par 继续训练
        T->>T: 执行后续训练步骤
    and 异步持久化
        A->>H: 读取已形成的快照
        A->>F: 写入相应分片
        A->>A: 按 Saver 协议检查完成条件
        A->>F: 执行对应完成标记或提交
    end
```

这是典型关系，具体保存角色、集体通信和提交顺序由 adapter 决定。

**异步持久化的前提，是已经得到不会随训练继续更新而变化的快照。** 不能把正在被 optimizer 修改的 tensor 引用交给后台线程，就认为自动获得了一致 Checkpoint。[快照实现][engine]、[DCP staging 说明][dcp-api]

### 11.2 为什么快照放在共享内存？

如果状态只保存在训练进程的私有内存中，训练进程退出后，后台任务很可能无法继续访问它。

共享内存让 Agent 与训练进程可以访问同一份状态缓冲。训练 Worker 退出后，只要 Agent、宿主机和相应共享资源仍可用，Agent 仍有机会保存这份**已经形成的快照**；新 Worker 也可能直接从内存加载。

这不意味着主机掉电后仍能从同一份内存恢复。内存快照的故障覆盖范围与持久化存储不同。实现中还有可选副本机制，但相关引擎的 `replica_count` 默认值为 0，不能假定已经配置了跨节点冗余。[引擎与副本配置][engine]

### 11.3 共享锁、writing_shm 与集体检查分别防什么？

| 机制 | 主要防止的问题 | 不能据此推导出的保证 |
| --- | --- | --- |
| 共享锁 | 训练进程写快照与 Saver 读快照相互干扰 | 不能单独证明跨节点 step 一致 |
| `writing_shm` | 把正在复制中的缓冲当作完整快照 | 不能校验整个训练语义 |
| `check_all_rank_ready()` | 保存组中的参与者就绪情况不一致 | 不是存储写入完成证明 |
| `verify_all_rank_step_consistent()` | 加载组中使用不同 step 的内存状态 | 不是 checksum 或完整成员校验 |

所核对的通用引擎会用 `all_reduce` 汇总保存就绪状态。如果有参与者拿不到共享锁，会跳过这次快照，让训练继续。

加载时使用 `all_gather` 检查相关进程组中的 step。这里的“所有 rank”指对应检查组中的参与者，不能不加区分地解释成整个作业的每一张 GPU。

这些 API 包含集体通信，调用方仍需保证参与者按兼容的方式进入调用；某些 rank 跳过调用、另一些 rank 等待集体操作，可能导致阻塞。[一致性检查实现][engine]、[共享内存读写][saver]

### 11.4 local_shard_num 为什么不总等于 GPU 数？

`local_shard_num` 描述当前节点的保存器需要处理多少份 Checkpoint shard。它与具体并行方式、保存角色有关。

| 引擎 | 本次核对的 shard 数规则 |
| --- | --- |
| FullCheckpointEngine | 默认 local=1、global=1，可以配置 |
| FsdpCheckpointEngine | local 为 local world size，global 为总 world size |
| MegatronCheckpointEngine | global 为 TP × PP，local 取本地进程数与 global 的较小值 |
| MegatronDistCheckpointEngine | global 为 world size，local 取本地进程数与 global 的较小值 |

这些是对应实现中的计数规则，不能直接等同于磁盘文件数量或共享内存副本总数。[Full 引擎][full-engine]、[FSDP 引擎][fsdp-engine]、[Megatron 引擎][megatron-engine]

例如，完整模型副本可以只选择部分 rank 负责保存；真正分片的状态则需要覆盖所有必要的不同部分。

### 11.5 故障时“补存”的究竟是什么？

`save_shm_to_storage()` 尝试保存的是故障前已经存在的共享内存快照。

它会检查本地必要分片是否存在、step 是否一致、锁是否占用、是否已有存储写入等条件。**只有传入 master_client 时**，才进入相应的跨节点同步检查。

所以：

- 它不能从已经消失的 GPU 进程里补造出当前 step；
- 不能保证每次故障都能成功补存；
- 不能把 Master 的 sync_checkpoint 画成所有正常保存都必经的步骤。

所核对的 Master `sync_ckpt_nodes()` 主要比较记录中的 step，以及记录数量和最近 Rendezvous 成员数量。这个函数没有完成“保存节点集合严格相等 + 轮次隔离 + 存储持久化校验”的完整事务验证。[故障补存][saver]、[Master 同步检查][rdzv-manager]

---

## 12. 文件写完、Checkpoint 提交、状态可恢复，是三个不同判断

对于分片 Checkpoint，某个 rank 写完文件，只能证明它自己的保存阶段取得了进展。

全局还需要判断其他必需 shard 是否完成，以及哪些元数据用于选择最新有效恢复点。

### 12.1 通用 Saver 的提交思路

在 `CommonDirCheckpointSaver` 的通用路径中：

1. 每份 shard 持久化后写相应 done 标记；
2. 协调方等待 done 数量达到 `global_shard_num`；
3. 更新 tracker；
4. 执行对应的 storage commit 逻辑。

`TempDirCheckpointSaver` 还包含临时目录到目标目录的移动过程。

两者不应混成“所有实现都先把所有数据写临时目录，再原子 rename”。CommonDir 路径可以直接写配置的 shard 文件位置。[不同 Saver 的实现][saver]

### 12.2 必须检查具体 adapter 的标记顺序

一个值得保留的源码细节是：本次核对的 `FsdpDcpSaver.persist_to_storage()` 在 rank 0 的相应本地 shard 写入后，会写 `.metadata` 和 tracker；随后才返回通用路径去写 done 标记。

因此，不能把通用 commit 设计扩展成以下无条件结论：

> 只要看见 tracker 或 .metadata，就一定说明所有 adapter 的所有分片都已经完成全局原子提交。

正确做法是查看**具体 Saver 与具体 reader 共同定义的完成条件**。这里指出的是保证的边界，不是在没有进一步验证时断言该路径必然产生损坏。[FsdpDcpSaver][saver]

同样，内存中的 `latest_step`、一个完成标记、底层文件系统的持久性，也不是同一层语义。是否调用 fsync、元数据何时可见、失败后是否保留部分数据，需要沿实际存储实现分析。

### 12.3 加载为什么通常先试内存，再回退存储？

以 `FullCheckpointEngine.load()` 为例，它先尝试获取内存状态；不可用时再从指定路径或 tracker 指向的存储位置加载。

但不同 adapter 的接口可能不同。例如，FSDP 引擎的 `load()` 可以返回一个 reader，由后续 DCP 加载路径使用，而不是直接返回完整 state dict。

因此，应该把“内存优先、存储回退”理解为具体实现中的恢复策略，同时继续追踪返回值如何进入模型和优化器。[Full 加载][full-engine]、[FSDP 加载][fsdp-engine]

---

## 13. DLRover Flash、DCP 与 Megatron torch_dist 是什么关系？

三个名字经常一起出现，但分别回答不同的问题。

| 组件 | 主要问题 | 主要输入与输出 |
| --- | --- | --- |
| DLRover 训练管理 | 训练进程或节点失败后怎样组织恢复？ | 观测、动作、成员变化、进程和节点生命周期 |
| Flash Checkpoint | 怎样降低快照与持久化对训练的影响，并配合恢复？ | 训练状态、共享内存、保存事件、存储 |
| PyTorch DCP | 怎样分布式保存、加载，并按支持的目标布局重新分片？ | 分布式 state dict、metadata、读写计划 |
| Megatron Core distributed checkpoint | 怎样表达模型并行与优化器状态的分片含义？ | 带全局张量语义的 sharded state dict |
| Megatron 的 torch_dist strategy | 怎样把 Megatron 的分片描述接到相应 PyTorch 保存与加载机制？ | Megatron 分片表示与 DCP 相关读写机制 |

Megatron Core 的 `torch_dist` 路径会转换其分片表示，并使用相应的 PyTorch distributed checkpoint 机制。DLRover 的进程管理可以从训练生命周期外侧协助恢复；Flash 是否进入这条状态保存链，则要核对具体 adapter。[Megatron torch strategy][mcore-torch]

### 13.1 DCP 本身就支持异步保存

PyTorch DCP 提供 `async_save()`，也有 staging 和保存完成相关的接口。因此不能把区别写成“DCP 是同步保存，Flash 才是异步保存”。

更有意义的比较是：

- 谁负责表达和重组分布式状态；
- 快照在哪个阶段与训练中的可变状态分离；
- 保存任务依附于哪个进程生命周期；
- Worker 退出后，谁还能访问快照并完成保存；
- 该实现怎样与训练重启路径衔接。

是否具备上述能力，需要查看实际版本和调用方式；仅看函数名不能判定故障覆盖范围。[DCP API][dcp-api]、[DCP 异步教程][dcp-async]

### 13.2 DLRover 的 megatron_dist_ckpt.py 不等于 MCore torch_dist

这是阅读源码时很容易踩到的命名陷阱。

在本文核对版本中，DLRover 的 `megatron_dist_ckpt.py` 使用对应的 Megatron CheckpointEngine，并包含基于 `torch.load` 的模型与分布式优化器文件恢复逻辑。不能仅凭文件名带有 “dist”，就把它认定为 Megatron Core `--ckpt-format torch_dist` 的适配实现。

与之相对，DLRover 的 FSDP adapter 确实有调用 DCP 并配合自定义共享内存 writer / reader 的实现。

**应以导入、调用和读写协议确认集成关系，而不是根据产品名称推导兼容性。** 本文对照这些源码，也不代表列出的三个仓库提交已经组成经过运行验证的兼容组合。[DLRover Megatron adapter][megatron-adapter]、[FSDP adapter][fsdp-engine]

---

## 14. Reshard：为什么可以用不同数量的进程加载？

Reshard 指按新的分布方式，重新安排状态由哪些进程持有。

它的基础是保存**逻辑张量与分片之间的关系**，而不是把文件名永久绑定到某个旧 rank。

### 14.1 一个 8 × 8 张量从 4 片变成 2 片

假设按第 0 维切分一个全局张量：

| 保存时的 rank | 保存的全局行区间 | 2-rank 加载时的归属 |
| --- | --- | --- |
| 0 | 第 0～1 行 | 新 rank 0 |
| 1 | 第 2～3 行 | 新 rank 0 |
| 2 | 第 4～5 行 | 新 rank 1 |
| 3 | 第 6～7 行 | 新 rank 1 |

新 rank 0 请求第 0～3 行，新 rank 1 请求第 4～7 行。加载器根据 metadata 和目标布局，规划读取哪些旧分片中的哪些区间。

```mermaid
flowchart TB
    subgraph SAVED["保存时的逻辑分片"]
        A["旧 rank 0：行 0～1"]
        B["旧 rank 1：行 2～3"]
        C["旧 rank 2：行 4～5"]
        D["旧 rank 3：行 6～7"]
    end

    subgraph TARGET["加载时的目标分片"]
        E["新 rank 0：行 0～3"]
        F["新 rank 1：行 4～7"]
    end

    A --> E
    B --> E
    C --> F
    D --> F
```

这个例子展示的是逻辑坐标映射，不意味着实际系统必须先把整个张量汇总到一个 rank。

DCP 支持其所覆盖分片表示的 load-time resharding。对于任意自定义对象或未描述的并行语义，不能假定它会自动理解。[DCP API][dcp-api]

### 14.2 DCP load 需要目标状态布局

DCP 的加载模型与简单的“返回一个全新 Python 对象”不同：调用方通常先构建目标模型、优化器及分布式状态结构，DCP 再向目标布局加载数据。

概念上可以写成：

```python
# 教学伪代码：辅助函数名称表示职责，不是 DCP 的真实 API。
target_state = build_target_distributed_state(model, optimizer)

dcp.load(
    state_dict=target_state,
    checkpoint_id=checkpoint_directory,
)

apply_loaded_state_to_training_objects(model, optimizer, target_state)
restore_scheduler_rng_and_data_progress_if_saved()
```

具体实现可能使用 `Stateful` 接口、`get_state_dict()` / `set_state_dict()`，或者框架提供的 adapter。直接加载到临时 state dict 后，仍需要确认状态是否已正确应用到实际训练对象。

优化器还有惰性初始化等问题，因此不要把“创建一个空 optimizer.state_dict()”当作适用于所有优化器的恢复模板。[DCP 入门教程][dcp-tutorial]

### 14.3 Megatron 用什么信息描述分片？

Megatron Core 的分片描述包括：

| 字段 | 表达的含义 |
| --- | --- |
| `key` | 全局状态或张量标识 |
| `global_shape` | 完整张量的形状 |
| `local_shape` | 当前分片的形状 |
| `global_offset` | 当前分片在全局张量中的位置 |
| `replica_id` | 区分等价副本 |
| 其他分片属性 | 描述轴切分、展平等布局信息 |

因此，同一个参数在保存时和加载时可以落到不同 rank，只要目标布局和加载策略能够正确解释这些元数据。[Megatron 分片映射][mcore-mapping]

### 14.4 TP、PP、DP 改变时，分别需要考虑什么？

在不引入 CP、EP 等额外维度的简化场景中：

$$
\mathrm{WORLD\_SIZE} = TP \times PP \times DP
$$

例如：

- 原配置：TP=2、PP=2、DP=2，共 8 个训练进程；
- 新配置：TP=2、PP=2、DP=1，共 4 个训练进程。

这个例子只改变了 DP 规模。对于普通模型副本和分布式优化器，其恢复含义并不相同：模型并行切分可以保持不变，而跨 DP 分片的优化器状态可能需要重排，单个 rank 持有的状态也可能增多。

如果修改 TP，张量切分方式可能变化；如果修改 PP，模型层的归属可能变化。所需的恢复能力因此超出简单的“换一个 world size”。

在所核对的 Megatron 分布式优化器实现中：

| 保存格式 | 主要边界 |
| --- | --- |
| `dp_reshardable` | 支持 DP 维度相关重分片，不应据此承诺 TP/PP 变化 |
| `fully_reshardable` | 通过与模型参数对应的状态表示提供更广的重分片能力，伴随额外转换、通信或内存成本 |
| 其他路径，如 `fsdp_dtensor` | 需按该路径的模型、状态格式和版本要求分析 |

模型权重能重新分片，不代表优化器、RNG、数据消费轨迹都会自动保持原语义。[Megatron 分布式优化器][mcore-optimizer]

### 14.5 恢复张量后，还要检查训练语义

对于普通数据并行，常见关系为：

$$
B_{\mathrm{global}}
=
B_{\mathrm{micro}}
\times
N_{\mathrm{accum}}
\times
N_{\mathrm{DP}}
$$

这里的 micro batch 指每个数据并行副本处理的样本数；TP、PP 并不直接作为额外的数据副本乘进这个式子。

例如，micro batch 为 2、累积 4 次、DP=2 时，全局 batch 为 16。若 DP 变为 1，而仍希望保持全局 batch 为 16，可以在满足模型与调度约束的前提下，把累积次数调整为 8。

还应检查：

- 学习率调度按 step、sample 还是 token 推进；
- sampler 是否依据新成员划分数据；
- 已消费数据的位置怎样恢复；
- RNG 如何对应新布局；
- 更少设备是否引入新的内存瓶颈。

这些属于训练语义和资源条件，不能由“Checkpoint 能读出来”自动保证。即使数值状态完整，拓扑与通信顺序改变后，也不应无条件承诺逐 bit 相同的后续轨迹。

---

## 15. 把所有模块串起来：一个故障恢复案例

下面是一个**用于推演的假设场景**，不是实测日志：

- 4 个训练节点，每节点 2 个训练进程，共 8 个进程；
- 各必要分片都有 step 1240 的完整内存快照；
- 最近一个可用的持久化 Checkpoint 是 step 1200；
- 训练进行到 step 1250 附近时，节点 B 的一个训练进程退出；
- Agent 和宿主机仍正常，后续 Rendezvous 仍选出原来的 4 个节点。

### 15.1 从故障到恢复的时间线

| 阶段 | 谁在工作 | 发生什么 | 应观察的证据 |
| --- | --- | --- | --- |
| 故障出现 | 训练进程 | 某个 worker 退出 | PID、退出码、失败信息 |
| 本地监控 | Agent | 发现 WorkerGroup 失败 | monitor 结果与失败记录 |
| 诊断与保存 | 本地诊断、Saver | 根据条件补存已有快照，选择恢复动作 | 动作类型、快照 step、保存结果 |
| 进程重启 | Agent / PyTorch Elastic | 停止本地旧 workers，进入初始化 | 旧 PID 结束，restart 计数变化 |
| 集群协调 | 其他 Agent、Master | 通过通信失败或成员变化进入新一轮集合 | join、等待成员、Rendezvous 轮次 |
| 重新启动 | 各 Agent | 分配本轮 rank，启动新 workers | 新 PID、rank、world size |
| 状态恢复 | 新训练进程与 adapter | 使用有效的 step 1240 内存快照，或回退存储 | 明确的加载来源与加载 step |
| 有效续训 | 训练代码 | 从恢复状态重新计算并推进 | step、数据进度、优化器与调度器状态 |

注意，这张表不是说所有 Agent 必须依次完成同一套本地步骤。现实中，不同节点可能先观察到不同故障信号，并行进入恢复。

如果本轮能使用 step 1240 的完整快照，恢复会重算其后丢失的进度；如果某个不可替代分片随节点消失，且没有可用副本，就不能把其他节点的 step 1240 片段拼成完整状态，可能需要回退到 step 1200。

### 15.2 哪些“成功”还不足以宣布训练恢复？

| 观察到的现象 | 已经证明的事情 | 还没有证明的事情 |
| --- | --- | --- |
| Pod Running | 容器运行条件基本满足 | 训练进程和训练状态正常 |
| Agent 心跳正常 | Agent 能与 Master 交互 | GPU 计算和集合通信有进展 |
| WorkerGroup HEALTHY | 进程管理未观察到相应失败 | 训练没有 hang |
| Rendezvous 返回 world | 本轮成员已被确定 | 新训练已经完成第一个 step |
| Checkpoint 文件存在 | 有数据或元数据被写出 | 所需状态完整、兼容、可恢复 |
| loss 又输出了一次 | 某次前向或日志路径有进展 | 优化器、数据进度、batch 语义都正确 |

因此，恢复验证应该继续跟踪**新的有效训练进度**，并核对关键状态，而不仅仅检查某个控制面状态。

---

## 16. 源码应该按什么顺序读？

从“训练现场被谁改变”反向阅读，比一开始遍历整个仓库更容易建立因果关系。

| 顺序 | 文件 | 优先看什么 |
| --- | --- | --- |
| 1 | [training.py][training] | `_process_diagnosis_action()`：动作对应哪些实际行为 |
| 2 | [PyTorch api.py][torch-agent]、[local_elastic_agent.py][torch-local-agent] | 停止、初始化、启动之间的继承和调用关系 |
| 3 | [diagnosis_action.py][diagnosis-action] | 路由分区、延迟、过期与取出语义 |
| 4 | [dist_job_manager.py][job-manager]、[servicer.py][servicer]、[master_client.py][master-client] | 一个动作怎样通过心跳到达 Agent |
| 5 | [rdzv_manager.py][rdzv-manager] 与 Agent handler | 成员怎样选择，rank 怎样计算 |
| 6 | [engine.py][engine]、[ckpt_saver.py][saver] | 快照、锁、保存事件、补存、提交与重置 |
| 7 | [full_ckpt_engine.py][full-engine]、[fsdp_engine.py][fsdp-engine] | 内存恢复和存储恢复的具体接口 |
| 8 | [Megatron mapping.py][mcore-mapping]、[strategies/torch.py][mcore-torch] | 逻辑张量分片怎样映射到 DCP |
| 9 | [distrib_optimizer.py][mcore-optimizer] | 优化器格式怎样限制弹性恢复 |

每读一个函数，建议记录四个问题：

1. 它在哪个进程中执行？
2. 它修改的是控制对象、操作系统进程、内存快照，还是训练张量？
3. 它依赖哪些前置条件？
4. 它返回成功时，精确保证了什么？

例如，读到 `_initialize_workers()` 返回，就应该记录“新进程已启动并进入监控”；不要直接写成“模型已经恢复并训练成功”。

---

## 17. 分阶段练习：让理解变得可验证

以下是建议的学习实验设计，**本文没有执行这些实验，也没有提供性能测试结论**。

### 练习一：观察一次本地 Worker 重启

使用固定的小训练任务，记录 Agent PID、各 Worker PID、rank 和训练 step。只对自己的测试 Worker 注入一次故障，再观察：

- Agent PID 是否保持不变；
- 哪些 Worker PID 被替换；
- 训练入口是否重新执行；
- 新进程是否真正加载了 Checkpoint。

这个练习验证的是进程生命周期和恢复接入。

### 练习二：验证状态恢复，而不只验证模型权重

在保存点记录模型、优化器、scheduler 和数据进度。重启后对照相同字段，并确认后续一次优化器更新使用的是恢复后的状态。

若比较恢复训练与连续训练，应控制随机性、输入和测试环境，再解释误差来源；不能只看 loss 数值“差不多”。

### 练习三：验证真正的 4-rank → 2-rank Reshard

可以先使用 CPU、Gloo 和 DTensor，把一个已知全局张量按 `Shard(0)` 分成 4 片保存，再用 2 个 rank 构建目标布局加载。

检查：

- 每个新 rank 的行区间；
- 合并后的全局值是否正确；
- metadata 与目标布局是否匹配。

**普通 DDP 的模型参数通常是完整副本。** 因此，DDP 从 4 个 rank 保存、2 个 rank 加载，可以验证规模变化和状态恢复，但不能单凭这个实验声称演示了模型张量从 4 片重组为 2 片。[DCP 的分片与加载机制][dcp-api]

### 练习四：再进入 FSDP / Megatron 的真实训练状态

在真实分片模型上重复保存与加载，并分别验证模型、optimizer、scheduler、数据与 batch 语义。

改变 TP/PP 前，先确认目标版本和优化器格式支持该变化。把“能否加载”和“恢复后训练是否符合预期”分别记录。

---

## 18. 自测：能否用证据解释这六个问题？

**问题 1：Agent 执行 RESTART_WORKER 后，模型参数立刻恢复了吗？**

没有。Agent 重建本地训练进程；参数恢复发生在新训练进程的加载逻辑中。

**问题 2：ANY_WORKER 动作会让所有 Agent 都执行一次吗？**

不会。它由某个 Agent 竞争领取；广播需要为多个目标安排执行。

**问题 3：Rendezvous 完成，是不是说明训练已经恢复？**

只说明本轮成员协调完成。后面还有启动、通信初始化、状态加载和实际训练推进。

**问题 4：reset_shared_memory 是否意味着 Checkpoint 被清空？**

不能这样推断。应查看具体实现中的 handler 标志、锁和提交生命周期；它也不负责把状态加载回模型。

**问题 5：存在 tracker 或 .metadata，是否足以证明所有实现都已全局原子提交？**

不能。要结合具体 Saver 的写入时机、reader 的完成条件和存储语义分析。

**问题 6：Checkpoint 支持 reshard，是否意味着任意 TP/PP/DP 都能自由变化？**

不能。状态表示、优化器格式、加载策略、版本与内存条件共同决定支持范围。

当你能把每个答案对应到具体调用、状态变化和可观察证据时，就已经建立了阅读 DLRover 容错源码所需的核心框架。

---

## 参考资料与版本

以下均为项目官方源码或官方文档。代码链接固定到本文使用的仓库提交；PyTorch 教程页面可能随官方文档更新。

### DLRover：架构、诊断与进程管理

- [项目 README][readme]
- [架构设计与不同运行模式][overview]
- [ElasticJob Operator][operator]
- [DistributedJobMaster][dist-master]
- [DistributedJobManager][job-manager]
- [训练 Agent 与 Rendezvous handler][training]
- [DiagnosisAction 与队列][diagnosis-action]
- [诊断常量][diagnosis-constants]
- [JobContext][job-context]
- [AgentContext][agent-context]
- [MasterServicer][servicer]
- [MasterClient][master-client]
- [DiagnosisAgent][diagnosis-agent]
- [XPU Timer 指标采集器][xpu-collector]
- [NVIDIA DCGM Profiling 文档][dcgm]

### PyTorch：进程管理与分布式 Checkpoint

- [SimpleElasticAgent][torch-agent]
- [LocalElasticAgent][torch-local-agent]
- [Elastic Rendezvous 接口][torch-rdzv-api]
- [训练进程 Rendezvous 与 Store][torch-rdzv]
- [DCP API：本文核对的 2.15 文档][dcp-api]
- [DCP 入门教程][dcp-tutorial]
- [DCP 异步保存教程][dcp-async]

### Flash Checkpoint 与 Megatron

- [Flash Checkpoint 设计文档][flash-design]
- [CheckpointEngine][engine]
- [共享内存与 Saver][saver]
- [FullCheckpointEngine][full-engine]
- [FSDP adapter][fsdp-engine]
- [DLRover Megatron adapter][megatron-adapter]
- [DLRover Megatron engines][megatron-engine]
- [Megatron Core 分片表示][mcore-mapping]
- [Megatron Core torch_dist strategy][mcore-torch]
- [Megatron 分布式优化器][mcore-optimizer]

[dlrover-version]: https://github.com/intelligent-machine-learning/dlrover/commit/dbb84019b51b9dca0f8242123b49506efc80b84b
[torch-version]: https://github.com/pytorch/pytorch/commit/b335a5ca83de679e9faf780dbbf606e9e37d343f
[megatron-version]: https://github.com/NVIDIA/Megatron-LM/commit/2a234a8e6a8e70c3bb9015d74d493130eac9d075
[readme]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/README.md
[overview]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/docs/design/dlrover-overview.md
[operator]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/go/elasticjob/README.md
[dist-master]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/master/dist_master.py
[job-manager]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/master/node/dist_job_manager.py
[training]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/elastic_agent/torch/training.py
[diagnosis-action]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/diagnosis/common/diagnosis_action.py
[diagnosis-constants]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/diagnosis/common/constants.py
[job-context]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/master/node/job_context.py
[agent-context]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/elastic_agent/context.py
[servicer]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/master/servicer.py
[master-client]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/elastic_agent/master_client.py
[diagnosis-agent]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/elastic_agent/diagnosis/diagnosis_agent.py
[xpu-collector]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/diagnosis/datacollector/xpu_timer_metric_collector.py
[torch-agent]: https://github.com/pytorch/pytorch/blob/b335a5ca83de679e9faf780dbbf606e9e37d343f/torch/distributed/elastic/agent/server/api.py
[torch-local-agent]: https://github.com/pytorch/pytorch/blob/b335a5ca83de679e9faf780dbbf606e9e37d343f/torch/distributed/elastic/agent/server/local_elastic_agent.py
[rdzv-manager]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/master/elastic_training/rdzv_manager.py
[torch-rdzv-api]: https://github.com/pytorch/pytorch/blob/b335a5ca83de679e9faf780dbbf606e9e37d343f/torch/distributed/elastic/rendezvous/api.py
[torch-rdzv]: https://github.com/pytorch/pytorch/blob/b335a5ca83de679e9faf780dbbf606e9e37d343f/torch/distributed/rendezvous.py
[flash-design]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/docs/design/async-checkpoint.md
[engine]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/trainer/torch/flash_checkpoint/engine.py
[saver]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/python/elastic_agent/torch/ckpt_saver.py
[full-engine]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/trainer/torch/flash_checkpoint/full_ckpt_engine.py
[fsdp-engine]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/trainer/torch/flash_checkpoint/fsdp_engine.py
[megatron-engine]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/trainer/torch/flash_checkpoint/megatron_engine.py
[megatron-adapter]: https://github.com/intelligent-machine-learning/dlrover/blob/dbb84019b51b9dca0f8242123b49506efc80b84b/dlrover/trainer/torch/flash_checkpoint/megatron_dist_ckpt.py
[dcp-api]: https://docs.pytorch.org/docs/2.15/distributed.checkpoint.html
[dcp-tutorial]: https://docs.pytorch.org/tutorials/recipes/distributed_checkpoint_recipe.html
[dcp-async]: https://docs.pytorch.org/tutorials/recipes/distributed_async_checkpoint_recipe.html
[mcore-torch]: https://github.com/NVIDIA/Megatron-LM/blob/2a234a8e6a8e70c3bb9015d74d493130eac9d075/megatron/core/dist_checkpointing/strategies/torch.py
[mcore-mapping]: https://github.com/NVIDIA/Megatron-LM/blob/2a234a8e6a8e70c3bb9015d74d493130eac9d075/megatron/core/dist_checkpointing/mapping.py
[mcore-optimizer]: https://github.com/NVIDIA/Megatron-LM/blob/2a234a8e6a8e70c3bb9015d74d493130eac9d075/megatron/core/optimizer/distrib_optimizer.py
[dcgm]: https://docs.nvidia.com/datacenter/dcgm/latest/learn/modules/profiling.html



