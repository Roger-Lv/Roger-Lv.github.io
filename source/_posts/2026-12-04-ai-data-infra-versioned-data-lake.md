---
title: "从工作流编排到版本化数据湖：理解 AI Data-Infra 的核心架构"
date: 2026-12-04 17:52:00
categories: AI Infra
tags: [Lance, 分布式存储, 多模态]
description: "从 Prefect、Ray、资产投影、Outbox Pattern 到 Lance，理解一套面向机器人及多模态 AI 数据的基础设施如何组织计算、管理数据和保证一致性。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# 从工作流编排到版本化数据湖：理解 AI Data-Infra 的核心架构

> 从 Prefect、Ray、资产投影、Outbox Pattern 到 Lance，理解一套面向机器人及多模态 AI 数据的基础设施如何组织计算、管理数据和保证一致性。

## 1. 引言

随着机器人、具身智能和多模态模型的发展，数据基础设施正在变得越来越复杂。

以机器人数据为例，一次采集任务可能产生视频、动作序列、关节状态、时间戳、轨迹以及任务描述等多种数据。这些原始数据通常不能直接用于模型训练，还需要经过解析、后处理、质量检查、语义标注、筛选和归档。

如果仅仅使用数据库、消息队列和几个 Python 脚本，很快就会遇到一系列问题：

- 大量数据如何并行处理？
- 多个处理步骤之间如何组织依赖关系？
- 算法执行失败后如何恢复？
- 数据库更新成功，但消息发送失败怎么办？
- 不同业务系统中的数据如何形成统一资产视图？
- 数据不断更新时，如何保证训练任务读取的数据版本一致？
- 如何追溯某次训练究竟使用了哪一批数据？

这些问题涉及工作流编排、分布式计算、数据建模、消息可靠投递以及数据湖版本管理。

本文围绕这些问题，介绍一套典型 AI Data-Infra 的核心技术架构。

## 2. 整体架构：从业务控制到数据消费

一套完整的数据基础设施，可以按照职责划分为以下几个层次：

1. 业务控制层：维护数据对象、业务状态和任务生命周期。
2. 工作流编排层：组织处理步骤，管理任务运行。
3. 分布式计算层：将计算任务分发到多台机器。
4. 文件交付层：负责处理结果的校验、物化和发布。
5. 资产管理层：将分散的业务数据转换为统一资产模型。
6. 数据湖层：构建版本化数据集，提供稳定的数据读取能力。

典型架构如下：

```text
                 数据接入
                    |
                    v
              业务控制服务
                    |
              PostgreSQL
                    |
                    v
             工作流编排系统
                    |
           Prefect / Worker
                    |
                    v
             流水线执行框架
                    |
                    v
               Ray Cluster
                    |
                算法执行
                    |
                    v
              产物发布服务
                    |
              OSS / 文件系统
                    |
                    v
                资产投影
                    |
              Kafka / CDC
                    |
                    v
               数据湖构建
                    |
                  Lance
                    |
                    v
                模型训练
```

这里需要强调一个核心设计原则：

**业务状态、任务运行状态、算法计算结果和文件发布状态应该分别管理。**

例如，一个计算任务执行成功，并不意味着业务结果已经被接纳，更不意味着相关文件已经发布成功。

不同组件负责不同的状态边界，通过事件、回调、任务身份和版本信息连接起来。

## 3. Prefect：工作流编排

### 3.1 为什么需要工作流编排？

假设需要对一批机器人数据执行以下操作：

```text
视频解析
   |
   v
轨迹处理
   |
   v
智能质检
   |
   v
语义标注
   |
   v
结果发布
```

最初可能只是一个简单的 Python 函数：

```python
def process_episode(episode):
    video = parse_video(episode)
    trajectory = process_trajectory(video)
    qc = run_qc(trajectory)
    caption = generate_caption(video)
    publish(qc, caption)
```

但当任务规模扩大到数十万甚至数百万条数据时，单纯的函数调用已经不够用了。

需要进一步解决：

- 任务并发执行。
- 步骤依赖管理。
- 失败重试。
- 执行状态记录。
- Worker 调度。
- 任务暂停和恢复。
- 运行日志与监控。

这就是工作流编排系统的价值。

### 3.2 Prefect 的核心概念

Prefect 是一个基于 Python 的工作流编排框架。

主要概念包括：

| 概念 | 作用 |
|---|---|
| Flow | 定义一个完整工作流 |
| Task | 工作流中的一个执行步骤 |
| Deployment | 工作流的部署配置 |
| Work Pool | Worker 所属的资源池 |
| Work Queue | 待执行任务队列 |
| Worker | 实际执行工作流的进程 |
| Flow Run | 一次工作流运行实例 |
| Task Run | 一次任务步骤运行实例 |

一个简单示例：

```python
from prefect import flow, task

@task(retries=3)
def parse_video(episode_id):
    print("Parsing:", episode_id)

@task(retries=2)
def run_qc(episode_id):
    print("Running QC:", episode_id)

@flow
def process_episode(episode_id):
    parse_video(episode_id)
    run_qc(episode_id)

process_episode("episode_001")
```

这里通过 `@task` 定义执行步骤，通过 `@flow` 将多个步骤组织为工作流。

生产环境中，Prefect Server 负责管理 Deployment、Flow Run、Queue 等运行信息，Worker 负责实际执行工作流。

### 3.3 Prefect 不等于算法执行引擎

这是一个非常重要的边界。

例如，用户发起一次质检请求：

```text
用户请求
   |
   v
业务控制服务
   |
   | 判断是否允许执行
   | 冻结输入与配置
   v
Prefect
   |
   | 创建 Flow Run
   v
Worker
   |
   v
算法执行
```

业务控制服务决定任务是否可以执行，Prefect 管理工作流运行，算法执行层完成真正的计算。

Prefect 不负责判断一条机器人数据在业务上是否合格。

它主要关心工作流执行到了哪个步骤、是否成功、是否需要重试。

## 4. Ray：分布式计算框架

### 4.1 为什么需要 Ray？

假设有 10 万条 Episode，每条需要进行视频解析和轨迹计算。

如果每条数据需要处理 10 秒，串行处理的总耗时为：

\[
100000 \times 10 = 1000000 \text{秒}
\]

约为 11.6 天。

显然，单机串行处理很难满足生产需求。

可以先考虑 Python 多进程：

```python
from multiprocessing import Pool

with Pool(8) as pool:
    results = pool.map(process_episode, episodes)
```

但多进程主要解决单机并行问题。

如果计算资源分布在几十甚至上百台机器上，就需要一个能够管理分布式计算的系统。

Ray 正是为此设计的。

### 4.2 Ray 的核心概念

Ray 是一个分布式计算框架，提供统一的 Python 编程接口，将计算任务分发到集群中的不同节点。

它最重要的三个抽象是 Task、Actor 和 Object。

**Task：远程计算任务**

```python
import ray

ray.init()

@ray.remote
def process_episode(episode_id):
    return {
        "episode_id": episode_id,
        "status": "success"
    }

refs = [
    process_episode.remote("ep001"),
    process_episode.remote("ep002"),
    process_episode.remote("ep003")
]

results = ray.get(refs)
```

与普通函数调用不同，`.remote()` 提交的是远程任务，返回 ObjectRef。

调用 `ray.get()` 时，程序等待并获取计算结果。

因此可以先提交大量任务，再统一获取结果。

**Actor：有状态的远程计算对象**

Task 适合独立计算，但某些场景需要长期保留计算状态。

例如，视频推理需要反复使用同一个大型模型。如果每次推理都重新加载模型，会产生很大开销。

可以使用 Actor：

```python
@ray.remote(num_gpus=1)
class VisionModel:
    def __init__(self):
        self.model = load_model()

    def infer(self, video):
        return self.model(video)

model = VisionModel.remote()

result = ray.get(model.infer.remote(video))
```

Actor 可以持有模型、缓存和其他状态，适合长期运行的计算服务。

**Object：分布式对象存储**

Ray 通过 ObjectRef 引用分布式对象。

例如：

```python
obj_ref = ray.put(large_result)
```

其他远程任务可以通过对象引用获取计算结果。

需要注意，Ray Object Store 主要服务于计算过程中的数据共享，并不是 OSS、JuiceFS 等长期文件存储的替代品。

### 4.3 Ray 的集群架构

Ray 集群通常由 Head Node 和 Worker Node 组成。

主要组件包括：

| 组件 | 职责 |
|---|---|
| Driver | 提交计算任务 |
| GCS | 管理集群级别的控制元数据 |
| Raylet | 节点本地资源管理和任务调度 |
| Worker | 实际执行 Python 任务 |
| Object Store | 保存计算过程中的对象 |
| Dashboard | 展示集群状态和任务信息 |

典型执行过程：

```text
Python Driver
     |
     v
Ray 集群
     |
     v
资源调度
     |
     +----------+----------+
     |          |          |
     v          v          v
  Worker 1   Worker 2   Worker 3
     |          |          |
     v          v          v
  Task A     Task B     Task C
     |          |          |
     +----------+----------+
                |
                v
            结果收集
```

Ray 还提供 Ray Data、Ray Train、Ray Tune 和 Ray Serve 等上层能力，分别面向分布式数据处理、模型训练、超参数搜索和模型服务。

### 4.4 Ray 和 Kubernetes 的区别

两者经常同时出现在 AI 基础设施中，但职责不同。

| Kubernetes | Ray |
|---|---|
| 管理容器和 Pod | 管理分布式计算任务 |
| 管理容器生命周期 | 管理 Task 和 Actor |
| 提供 CPU、内存等资源申请 | 在 Ray 集群内进一步调度计算 |
| 管理集群基础设施 | 提供分布式计算抽象 |

可以理解为：

```text
Kubernetes
    |
    v
RayCluster
    |
    v
Ray Worker
    |
    v
Task / Actor
```

Kubernetes 可以负责运行和管理 Ray 集群，而 Ray 负责集群内部的分布式计算。

### 4.5 分布式计算中的不确定性

生产环境中最棘手的问题之一是任务提交后的不确定性。

例如：

```text
提交 Ray Job
     |
     v
计算执行完成
     |
     v
返回结果时网络超时
```

调用方无法确定任务究竟有没有完成。

如果直接重新提交，可能产生重复计算。

因此需要在业务层建立稳定的任务身份，例如：

- submission_id：标识一次逻辑作业提交。
- generation：区分不同派发代次。
- batch_id：关联业务批次。
- lease：约束当前任务处理者。

恢复时，优先通过原始作业身份查询状态，而不是盲目创建新任务。

这体现了一个重要原则：

**分布式计算框架负责执行任务，业务系统负责维护任务身份和结果归属。**

## 5. 资产投影：从业务数据到统一资产模型

### 5.1 为什么需要资产投影？

在复杂的数据平台中，数据通常分散在多个业务模块中。

例如：

```text
设备信息
采集批次
数据记录
质检结果
语义标注
任务指令
数据标签
文件产物
```

一个 Episode 的完整信息可能需要关联多个业务对象才能得到。

如果每个下游系统都自行关联这些数据，会产生很多问题：

- 重复实现业务逻辑。
- 各系统对数据状态的理解不一致。
- 上游数据结构变化影响大量下游。
- 难以形成统一的数据检索和数据湖模型。

因此，需要建立统一的资产模型。

### 5.2 什么是资产投影？

资产投影（Asset Projection）是将分散在业务领域中的事实，按照统一资产模型重新组织，形成适合下游使用的数据视图。

例如：

```json
{
  "asset_id": "asset_001",
  "source_type": "episode",
  "source_id": "episode_001",
  "content_hash": "abc123",
  "status": "ready"
}
```

其中：

- `asset_id`：稳定的资产身份。
- `source_id`：原始业务对象标识。
- `content_hash`：当前内容摘要。
- `status`：资产当前状态。

资产身份与内容版本需要分开理解。

假设：

```text
第一次：

asset_id = asset_001
content_hash = abc123

第二次：

asset_id = asset_001
content_hash = def456
```

这表示逻辑资产没有改变，但资产内容发生了变化。

### 5.3 资产投影的实现

一种典型实现是通过 Kafka 事件驱动资产刷新。

```text
业务数据库
    |
    v
领域事件
    |
    v
Kafka dirty topic
    |
    v
资产投影 Worker
    |
    v
回读业务数据库当前事实
    |
    v
更新统一资产模型
```

这里有一个值得注意的设计：

Kafka 消息只负责通知某个资产可能需要刷新，Worker 不一定直接使用消息中的业务数据，而是根据稳定的来源 ID 回读业务数据库当前事实。

为什么？

因为消息可能重复、延迟或者乱序。

例如：

```text
事件 A：Episode 变成 ready
事件 B：Episode 的 QC 变成 passed
```

如果 B 先到，A 后到，直接按照事件内容更新就可能出现旧状态覆盖新状态。

回读当前业务事实，可以降低这种乱序事件造成的不一致问题。

这种设计与 CQRS 中的 Projection 思想相近：业务写模型负责维护事实，下游投影负责构建适合查询的读模型。

### 5.4 资产投影不等于数据湖

两者的职责不同：

- 资产投影：将业务事实整理成统一资产身份和元数据。
- 数据湖：将资产及其相关数据组织成版本化数据集。

因此，资产投影通常是数据湖构建的上游基础。

## 6. Outbox Pattern：保证数据库与消息队列之间的可靠通信

### 6.1 双写问题

假设业务代码需要同时更新 PostgreSQL 和发送 Kafka 消息：

```go
func UpdateQC(episodeID string) error {
    err := db.UpdateQC(episodeID, "passed")
    if err != nil {
        return err
    }

    err = kafka.Publish("episode_updated", episodeID)
    if err != nil {
        return err
    }

    return nil
}
```

这里存在一个问题：

数据库和 Kafka 是两个独立系统，普通数据库事务无法保证它们同时成功。

可能发生：

```text
PostgreSQL 更新成功
        |
        v
Kafka 发送失败
```

最终数据库已经变更，但下游系统不知道。

这就是典型的双写一致性问题（Dual Write Problem）。

### 6.2 Outbox Pattern 的核心思想

Outbox Pattern 的思路是：

**将业务数据更新和待发送事件记录放入同一个数据库事务。**

例如，设计一张通用的 Outbox 事件表：

```sql
CREATE TABLE outbox_events (
    id BIGSERIAL PRIMARY KEY,
    event_type VARCHAR(100) NOT NULL,
    aggregate_id VARCHAR(100) NOT NULL,
    payload JSONB NOT NULL,
    status VARCHAR(20) DEFAULT 'pending',
    created_at TIMESTAMP DEFAULT NOW(),
    published_at TIMESTAMP
);
```

业务处理过程：

```text
BEGIN;

更新业务数据；

插入待发送事件；

COMMIT;
```

因为业务数据与 Outbox 事件在同一个事务中：

- 事务提交，两者一起成功。
- 事务回滚，两者一起失败。

这样就避免了业务数据已经提交，但事件记录完全丢失的问题。

### 6.3 Outbox Relay 是什么？

Outbox 只负责保存待发送事件，还需要一个后台程序将事件发送给 Kafka。

这个程序就是 Outbox Relay。

它主要负责：

1. 扫描尚未发送的 Outbox 记录。
2. 获取待发送事件。
3. 发送到 Kafka。
4. 确认消息发送结果。
5. 更新投递状态。
6. 对失败事件进行重试。

```text
PostgreSQL
    |
    v
Outbox Event Store
    |
    v
Outbox Relay
    |
    v
Kafka
    |
    v
Consumer
```

### 6.4 为什么 Outbox 不能保证绝对不重复？

考虑以下场景：

```text
1. Relay 读取事件
2. Kafka 成功接收
3. Relay 宕机
4. Outbox 状态还没更新
5. Relay 恢复
6. 再次发送相同事件
```

Kafka 可能收到两条相同消息。

因此，Outbox Pattern 通常与至少一次投递（At-least-once）和消费端幂等结合使用。

消费者可以记录已经处理的 event_id：

```text
收到 Event 101
     |
     v
检查是否处理过
     |
     +---- 已处理：跳过
     |
     +---- 未处理：执行业务更新
                  |
                  v
              记录已处理
```

消费记录和业务更新应当处于可靠的事务边界内。

### 6.5 多个 Relay 如何并发工作？

可以通过 PostgreSQL 的行锁实现任务领取：

```sql
SELECT *
FROM outbox_events
WHERE status = 'pending'
ORDER BY id
LIMIT 100
FOR UPDATE SKIP LOCKED;
```

`SKIP LOCKED` 可以让多个 Relay 实例跳过已经被其他事务锁定的记录，从而领取不同的事件。

它是数据库并发控制的一种常见实现方式。

## 7. Lance：面向 AI 的版本化数据湖

### 7.1 为什么需要专门的数据湖？

机器人数据与普通业务数据有很大区别。

除了结构化元数据，还包含：

- 视频和图像。
- 动作序列。
- 轨迹和时序信号。
- 质检结果。
- 文本标注。
- 多模态文件引用。

PostgreSQL 很适合管理业务状态和事务，但不一定适合作为大规模训练数据集的统一存储和读取层。

因此需要面向 AI 数据访问模式设计的数据存储技术。

Lance 就是其中一种选择。

Lance 不只是一个文件扩展名，而是面向 AI 工作负载的数据格式及表格式技术，提供列式存储、随机访问、版本管理和索引等能力。

### 7.2 Lance 与 Parquet

Parquet 是非常成熟的列式存储格式。

例如一张 Episode 表：

| episode_id | device | qc_status | duration |
|---|---|---|---|
| ep001 | robot_A | passed | 10 |
| ep002 | robot_B | failed | 15 |
| ep003 | robot_A | passed | 12 |

如果只需要查询 `qc_status`，列式存储不需要读取所有字段。

但 AI 场景还存在随机读取、增量更新、多模态访问和版本管理等需求。

Lance 针对这些工作负载提供了专门能力。

两者并不是简单的替代关系：

| 对比 | Parquet | Lance |
|---|---|---|
| 定位 | 列式文件格式 | AI 数据格式及表格式 |
| 批量分析 | 非常成熟 | 支持 |
| 随机访问 | 有一定支持 | 重点优化方向 |
| 版本管理 | 通常依赖外部表格式 | 原生提供版本化能力 |
| 多模态场景 | 可以存储相关数据 | 针对 AI 访问模式设计 |
| 更新能力 | 通常需要重写文件或借助外部机制 | 支持版本化更新 |

### 7.3 Lance 的核心数据结构

理解 Lance，首先要认识三个概念。

**Dataset：数据集**

Dataset 是一个逻辑上的数据集，可以类比数据库中的表。

**Fragment：数据分片**

一个 Dataset 可以包含多个 Fragment，每个 Fragment 包含一定范围的数据行。

```text
episodes.lance
    |
    +-- Fragment 0
    |      +-- Data File
    |
    +-- Fragment 1
    |      +-- Data File
    |
    +-- Fragment 2
           +-- Data File
```

Fragment 是逻辑数据分片，不等于一台机器，也不等于单条记录。

**Manifest：版本清单**

Manifest 记录某个 Dataset 版本对应的数据组织信息和元数据。

可以简单记忆：

- Dataset：逻辑数据集。
- Fragment：数据分片。
- Manifest：某个版本的数据清单。

### 7.4 MVCC 与 Time Travel

Lance 的一个重要能力是数据版本管理。

假设数据集经历了以下变化：

```text
Version 1：1000 条数据
Version 2：1200 条数据
Version 3：1500 条数据
```

训练任务 A 在 Version 2 启动。

之后数据平台发布 Version 3。

如果训练任务 A 每次读取时都自动切换到最新版本，就可能在同一轮训练中使用不同的数据集。

Lance 的版本管理允许读取者固定使用特定版本。

这与 MVCC（Multi-Version Concurrency Control，多版本并发控制）的思想有关。

例如：

```text
Training Job A
    |
    +---- 读取 Version 2

Training Job B
    |
    +---- 读取 Version 3
```

两个训练任务可以使用不同版本的数据，而不必因为新版本发布就中断旧任务。

这对于模型训练的可复现性非常重要。

## 8. Arrow：数据处理中的内存交换格式

在数据湖构建过程中，Arrow 也扮演重要角色。

Apache Arrow 是一种内存中的列式数据表示和数据交换技术。

例如：

```python
import pyarrow as pa

table = pa.table({
    "episode_id": ["ep001", "ep002"],
    "qc_status": ["passed", "failed"],
    "duration": [10, 15]
})
```

这里的 `table` 就是一个 Arrow Table。

可以将三者的职责理解为：

| 技术 | 作用 |
|---|---|
| PostgreSQL | 持久化业务数据 |
| Apache Arrow | 在内存中高效组织和交换结构化数据 |
| Lance | 持久化版本化数据集 |

在数据构建过程中，可以先读取源数据，转换成 Arrow，再构建或更新 Lance Dataset。

## 9. 多表 Snapshot：如何保证数据湖的一致性？

在真实业务中，数据湖往往不止一张表。

例如，一个机器人数据湖可能包含资产身份、文件索引、标签、采集批次、数据记录、轨迹、质检和文本标注等多个逻辑数据集。

如果这些数据集分别更新，下游读者可能遇到：

```text
资产身份：新版本
数据记录：旧版本
质检结果：另一个版本
```

这会造成数据不一致。

因此，需要在数据湖之上建立多表 Snapshot 机制。

### 9.1 Snapshot 是什么？

Snapshot 是一组已经发布的数据表版本清单。

例如：

```json
{
  "snapshot_id": "snapshot_100",
  "datasets": {
    "dataset_A": 10,
    "dataset_B": 12,
    "dataset_C": 8
  }
}
```

这里的名称仅用于说明多数据集版本组合，不代表任何内部数据表。

再通过一个当前版本指针：

```text
current.json
      |
      v
snapshot_100
```

让读者知道当前应该读取哪一组数据集版本。

### 9.2 为什么需要发布锁？

假设两个数据湖构建实例同时构建数据：

```text
Builder A                  Builder B
    |                          |
    v                          v
准备数据 A                  准备数据 B
    |                          |
    +------------+-------------+
                 |
                 v
            发布 Snapshot
```

如果两者同时发布，可能产生覆盖或丢失更新的问题。

因此，可以采用：

- 锁外并行读取和准备数据。
- 最终发布阶段通过发布锁协调。
- 发布前校验当前版本。
- 原子切换当前 Snapshot 指针。

这样既可以提高数据准备阶段的并行度，又能保持最终发布顺序。

### 9.3 失败恢复

如果新 Snapshot 尚未完整准备好就发生故障，当前发布指针不应该提前切换。

因此：

```text
发布前：
current.json → Snapshot 100

构建 Snapshot 101
       |
       v
构建失败
       |
       v
current.json 仍然指向 Snapshot 100
```

只有在数据准备、版本校验和发布条件满足后，才切换到新 Snapshot。

需要区分两个层次：

- Lance 自身的版本机制：管理单个 Dataset 的历史版本。
- 多表 Snapshot：管理多个 Dataset 之间的版本组合。

这也是为什么复杂的数据湖系统需要专门的构建服务，而不只是简单调用数据写入 API。

## 10. 将所有技术串起来：一条完整的数据链路

现在可以把这些组件组合成一个完整的工程场景。

假设需要对一批机器人数据进行后处理，并交付给训练平台。

```text
                 用户发起请求
                      |
                      v
                业务控制服务
                      |
                      | 创建任务
                      v
                   Prefect
                      |
                      | 调度工作流
                      v
                流水线执行框架
                      |
                      | 提交计算
                      v
                    Ray
                      |
                分布式并行计算
                      |
                      v
                 算法处理完成
                      |
                      v
                产物发布服务
                      |
                 OSS / JuiceFS
                      |
                      v
                 文件发布成功
                      |
                      v
                  业务结果回写
                      |
                      v
                 Outbox Pattern
                      |
                 Outbox Relay
                      |
                      v
                    Kafka
                      |
                      v
                  资产投影
                      |
                 第二级 Outbox
                      |
                      v
                 Kafka 数据湖事件
                      |
                      v
                 数据湖构建服务
                      |
                 Arrow 数据构建
                      |
                      v
                    Lance
                      |
                      v
                Snapshot 发布
                      |
                      v
                 训练数据消费
```

其中，各组件的核心职责可以总结为：

| 技术或模块 | 解决的问题 |
|---|---|
| Prefect | 工作流如何组织、调度和跟踪 |
| 流水线执行框架 | 具体业务处理步骤如何定义和执行 |
| Ray | 计算任务如何分布式执行 |
| 产物发布服务 | 计算结果如何可靠发布为文件 |
| Outbox Relay | 数据库事件如何可靠投递 |
| 资产投影 | 分散的业务数据如何统一建模 |
| Arrow | 结构化数据如何在内存中高效交换 |
| Lance | 数据集如何存储、更新和版本化 |
| Snapshot | 多张表如何作为一个完整版本发布 |

## 11. 设计这类系统时值得关注的工程原则

从上述技术组合中，可以总结出几个重要原则。

### 11.1 业务状态和执行状态分离

业务系统决定任务是否满足执行条件，工作流系统负责执行过程。

不要用工作流成功状态直接代替业务成功状态。

### 11.2 计算与文件发布分离

算法计算成功不等于文件已经交付。

文件发布需要独立的校验、物化、回执和恢复机制。

### 11.3 业务事实与读模型分离

PostgreSQL 维护业务事实，资产投影负责形成统一的下游读模型。

这样可以避免所有系统直接依赖复杂的业务数据结构。

### 11.4 异步事件需要可靠投递

数据库与消息队列之间的双写问题可以通过 Outbox Pattern 缓解。

但仍然需要考虑重复投递、消费幂等、乱序和故障恢复。

### 11.5 数据身份与数据版本分离

稳定的资产身份标识逻辑对象，内容摘要和版本标识实际数据状态。

这样可以同时支持资产追踪和历史版本管理。

### 11.6 计算并行与数据发布协调分离

计算和数据准备阶段可以并行，但最终发布需要明确的协调机制。

这是兼顾吞吐量和数据一致性的重要设计。

## 12. 总结

AI Data-Infra 并不是简单地将若干数据库、计算框架和消息队列拼在一起，而是围绕数据的完整生命周期建立的一套分层系统。

其中：

- Prefect 解决工作流编排问题。
- Ray 解决分布式计算问题。
- 资产投影解决统一数据建模问题。
- Outbox Pattern 解决数据库与消息队列之间的可靠通信问题。
- Arrow 解决内存中的高效数据交换问题。
- Lance 解决 AI 数据集的存储和版本管理问题。
- Snapshot 解决多表数据的一致性发布问题。

最终，这些能力共同构成一条从原始数据接入、计算处理、质量验证、文件发布，到统一资产管理和训练数据消费的完整链路。

**理解这类架构，关键不在于记住多少技术名词，而在于明确每个组件负责什么、与谁交互、状态存在哪里，以及发生故障时如何恢复。**

这也是从理解单个技术组件，走向理解完整分布式数据系统的关键一步。

---

### 参考资料

- Prefect Documentation：https://docs.prefect.io/
- Ray Documentation：https://docs.ray.io/
- Lance Documentation：https://lancedb.github.io/lance/
- Apache Arrow Documentation：https://arrow.apache.org/docs/
- Apache Kafka Documentation：https://kafka.apache.org/documentation/
- PostgreSQL Documentation：https://www.postgresql.org/docs/
