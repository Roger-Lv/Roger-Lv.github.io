---
title: "训练进程在第 108 步退出，DLRover 从哪一步恢复？"
date: 2026-12-07 14:47:00
categories: AI Infra
tags: [PyTorch, 分布式训练, 容错]
description: "沿着两台机器上的 PyTorch 作业，拆解 DLRover 的 ElasticJob、成员会合和 Flash Checkpoint。用 v0.6.1 源码与 CPU 实验验证重新组队的条件，以及内存恢复和持久化恢复的差异。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  recovery:
    type: 理解检查
    question: 两个节点已经重新会合。持久存储确认到第 100 步，新节点无法取得第 105 步所需的完整内存状态，也没有可用的跨节点副本。按文中的 DDP 恢复路径，应先执行哪一步训练？
    choices:
      - answer: 第 109 步，因为故障前日志已经打印了 108
        explanation: 训练日志可以证明进程走到过哪里，无法重建那一步的权重、动量和数据位置。
      - answer: 第 106 步，因为旧节点曾经有过第 105 步的内存快照
        explanation: 恢复时还需要能读到适用于新组的完整状态。故障前存在过的快照不一定仍可用。
      - answer: 第 101 步，从已确认的第 100 步恢复之后继续
        correct: true
        explanation: 会合给出了本轮成员，持久化快照给出了训练进度。加载第 100 步的完整状态后，下一次更新是第 101 步。
---

> 用一个四进程作业理解 DLRover 如何换人组队，再用一段可以在笔记本上运行的训练，验证换人之后还能接着算哪一步。

假设两台机器各跑两个 PyTorch 训练进程。日志刚打印完第 108 步，一个进程就退出了。平台很快补齐了资源，四个进程又都开始运行。它们能直接算第 109 步吗？

我用 DLRover v0.6.1 做了一个小实验。模型同样跑到第 108 步退出，保留共享内存时，新进程先算第 **106** 步；清掉这份内存、只保留同一个 Checkpoint 目录时，新进程先算第 **101** 步。要解释这两个数字，需要分别找到两样东西：**可以一起训练的进程，以及这些进程能够共同恢复的训练状态。**

<!-- more -->

## 1. 一次失败，中断了什么？

两个节点分别叫 A 和 B，四个训练进程编号为 0 到 3。在 PyTorch 的分布式数据并行（DDP）中，每个进程保有一份模型，用自己的数据计算梯度，再共同执行 AllReduce，把梯度汇总起来更新参数。

假设 B 上的进程 3 在第 109 步同步梯度之前退出。余下三个进程仍属于原来的四人通信组。即使 A 上的两块 GPU 都正常，它们也无法独自完成这个四人操作。与此同时，进程 3 显存里的模型和优化器状态随进程消失了。补一个空的进程，只解决了人数问题的一部分。[PyTorch Elastic 对 worker 失败与成员变化的定义](https://docs.pytorch.org/docs/2.8/elastic/run.html#failure-modes)

DLRover 是一个开源分布式训练系统。经典的 Kubernetes 路径管理训练作业的成员、故障恢复与弹性伸缩；项目也包含面向推荐模型参数服务器的资源优化，以及基于 Ray、用来编排多种角色和程序的统一架构。阅读源码时要先选定路径。以下沿 **Kubernetes 上的 PyTorch DDP 作业**往下追，实验锁定官方标签 v0.6.1。[DLRover 项目与版本](https://github.com/intelligent-machine-learning/dlrover/releases/tag/v0.6.1) · [两种架构的设计说明](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/docs/design/dlrover-overview.md) · [DLRover-RM 原始论文](https://www.vldb.org/pvldb/vol17/p4130-tang.pdf)

## 2. 谁发现故障，谁有权补一个节点？

在 Kubernetes 里，用户提交一个叫 **ElasticJob** 的自定义资源，写明 worker 的模板和期望副本数。Operator 的控制器读取它，为这份作业创建 **Job Master**。这是作业级管理进程。worker Pod 中运行的 `dlrover-run` 则启动 **Elastic Agent**，由它管理本地的训练子进程。[ElasticJob 控制器](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/go/elasticjob/pkg/controllers/elasticjob_controller.go#L118-L186) · [官方 PyTorch 作业示例](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/examples/pytorch/mnist/elastic_job.yaml)

```mermaid
flowchart TB
    JOB["ElasticJob 与 Operator"] -->|"创建作业管理进程"| MASTER["Job Master"]
    MASTER ---|"成员、会合与故障报告"| A["节点 A · Elastic Agent"]
    MASTER ---|"成员、会合与故障报告"| B["节点 B · Elastic Agent"]
    A --> WA["训练进程 0、1"]
    B --> WB["训练进程 2、3"]
    WA <-->|"训练进程之间同步梯度"| WB
```

图中的两种连线承担不同的工作。Agent 向 Master 报告状态、取得本轮成员，训练进程之间传输梯度。Master 可以决定哪些节点参加下一轮，训练张量仍由 PyTorch 的通信后端传输。

回到 B 的故障。若只是训练子进程退出，B 的 Agent 仍在，就能监测到本地 worker 组进入失败状态，根据诊断结果与剩余重试预算决定是否重启。若 B 整机失联，它的 Agent 也无法继续工作。作业侧需要根据节点事件和重拉策略处理失效的 worker，并等待替代 Pod 真正拿到资源。一个新 Pod 已创建、还在 Pending，不能给下一轮训练贡献 GPU。[Agent 的失败处理循环](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/dlrover/python/elastic_agent/torch/training.py#L1198-L1284) · [Master 对节点重拉的判断与执行](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/dlrover/python/master/node/dist_job_manager.py#L931-L1054)

## 3. B 还没回来，A 可以先算吗？

DLRover 需要先形成一份新成员名单。这个过程叫 **rendezvous（会合）**。Agent 登记自己的节点信息和本地进程数；Master 形成新一轮名单后，Agent 再为训练进程分配这一轮的 rank 和 world size。这里有两个不同的数：一个节点可以只登记一次，同时带来两个训练进程。[Master 会合逻辑](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/dlrover/python/master/elastic_training/rdzv_manager.py#L162-L216) · [Agent 按成员分配 rank](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/dlrover/python/elastic_agent/torch/training.py#L666-L703)

我在本地直接调用该版本的 `ElasticTrainingRendezvousManager`。两组实验都设定最多两个节点、每节点报告两个进程；把额外等待时间设为零、节点数量单位设为一，只改变最少节点数。

| 会合条件 | 谁已经登记 | 实际返回的成员 | 对训练的含义 |
| --- | --- | --- | --- |
| 最少 2 个节点 | 只有 A | 空名单 | 即使已经等完额外等待时间，两个本地进程仍需等待 |
| 最少 2 个节点 | A 和接替 B 的新节点 | 节点 ID 为 0 和 2，各报告 2 个进程 | 可以按四进程规模建组 |
| 最少 1 个节点 | 只有 A | 只有节点 0，报告 2 个进程 | 本轮允许按两进程规模建组 |

在官方实现中，达到最大节点数即可形成名单；只达到最小节点数时，还要考虑额外等待时间与节点数量单位。上表实测的是 Master 内存中的组队决定，实验没有在这四个逻辑进程上跑 NCCL。[会合管理器实现](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/dlrover/python/master/elastic_training/rdzv_manager.py)

**允许两进程开跑，也是一个训练决策。** 假设每进程每步处理 8 个样本，原来四进程每次更新用 32 个样本，缩到两进程后只用 16 个。若要维持原来的有效批量，需要相应调整梯度累积等配置；若使用张量并行或流水线并行，还要先确认新的设备数能组成完整的并行组。会合成功只说明名单成立。

## 4. 为什么同一次退出，会有两个恢复点？

为了单独观察恢复点，我把模型缩成 CPU 上只有一个权重的线性层，用带动量的 SGD 训练。动量是优化器从前几步累积下来的更新方向。实验每步消费一个由序号决定的样本，快照同时保存权重、动量、已完成步数和样本位置。

这里使用 DLRover 自带的 **Flash Checkpoint**。在本文的 DDP 实现中，可以把状态复制到主机的共享内存，也可以要求保存到持久存储。后一条路径先暂存到内存，再由独立的 saver 异步写文件。训练仍需支付复制快照的成本；后台写文件期间，共享缓冲区也可能正被占用，因此应观察实际成功的保存步数。[Flash Checkpoint 设计](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/docs/blogs/flash_checkpoint.md) · [缓冲区加锁与写入](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/dlrover/trainer/torch/flash_checkpoint/engine.py#L340-L374)

实验的时间线如下。

| 已完成的训练步 | 操作 | 这时能确认什么 |
| --- | --- | --- |
| 100 | 调用 `save_checkpoint(..., storage_type=StorageType.DISK)` | 实验等到持久目录中的 `dlrover_latest.txt` 指向 100，才继续训练 |
| 105 | 调用 `save_checkpoint(..., storage_type=StorageType.MEMORY)` | 这一步存入共享内存，持久目录的记录仍停在 100 |
| 108 | 完成更新，让训练进程以退出码 17 退出 | 106 至 108 已经算过，但没有更新快照 |

**第一次恢复，保留原 saver 和共享内存。** 新的 Python 进程调用 `DdpCheckpointer.load_checkpoint()`。DDP 的完整状态引擎先检查内存里的快照，取回第 105 步的状态。程序从保存的游标取第 106 个样本，重新执行第 106 步。恢复到故障前的进度需要重算 3 步。

**第二次恢复，只保留相同的持久目录。** 关闭原 saver，使用新的共享内存命名空间启动读取进程，关闭跨节点副本。内存里没有可用快照，加载器读取目录里的进度文件，再打开 `100/rank_0.pt`。这一次先算第 101 步，需要重算 8 步。这个实验模拟本地内存不可取得的条件；生产中若要在换机后走这条路，持久目录必须能从新节点访问。[DDP 的内存优先与文件回退](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/dlrover/trainer/torch/flash_checkpoint/full_ckpt_engine.py#L147-L218)

这也是为什么不能把「进程退出」直接等同于「丢掉最近的快照」。训练子进程退出后，共享内存及其元数据可能仍由正常工作的 saver 保留；机器掉电会失去这台机器的易失状态。若启用了适用的副本机制，还要检查其他节点上有没有能恢复的副本。源码里也有故障时把共享内存补写到存储的分支，它要求 saver 存在并开启相应配置，而且机器得来得及完成写入。[故障补写触发条件](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/dlrover/python/elastic_agent/torch/training.py#L1345-L1355) · [内存副本恢复和步数检查](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/dlrover/trainer/torch/flash_checkpoint/engine.py#L375-L409)

## 5. 怎样证明训练真的接上了？

加载成功只能说明有东西可读。我另跑了一份从相同初值出发、使用相同样本顺序且不中断的训练，把恢复后的**第一次更新**与它逐值比较。

| 恢复方式 | 比较哪一步 | CPU 上的实测结果 |
| --- | --- | --- |
| 读取第 105 步的内存快照 | 第 106 步更新后 | 权重和 SGD 动量都与连续训练相等 |
| 读取第 100 步的文件 | 第 101 步更新后 | 权重和 SGD 动量都与连续训练相等 |
| 仍读同一份快照，只加载权重，优化器从空动量开始 | 两条路径各自的第一次更新后 | 两次得到的权重都与连续训练不同 |

第三行解释了为什么恢复代码也属于训练算法。它可以顺利跑出一个新 loss，却已经走上不同的参数轨迹。真实任务还可能有学习率调度器、混合精度缩放状态、随机数状态和跨 rank 的数据游标，各自要不要保存，取决于训练程序下一步会读什么。本文的逐值相等局限于这个确定性的 CPU 小模型。

完整脚本分两段运行：第一段直接测会合管理器；第二段使用 DLRover 的真实 DDP Checkpointer 和异步 saver，实际退出并另起训练进程。实验使用 Python 3.11、PyTorch 2.8.0 和 DLRover v0.6.1。下面的命令可在独立的虚拟环境中复现。[下载完整 CPU 实验](/examples/dlrover-recovery-lab.py)

```bash
python3.11 -m venv .venv
. .venv/bin/activate
python -m pip install 'torch==2.8.0' 'numpy<3' 'protobuf<6' \
  'dlrover[k8s] @ git+https://github.com/intelligent-machine-learning/dlrover.git@75644f4629bd9ab86ac1b5711b4d21117551dce4'
python dlrover-recovery-lab.py
```

## 6. 接入训练平台时，先验收哪一次恢复？

如果团队已经用 `torchrun` 监控和重启 worker，可以先问两个具体问题：坏节点迟迟回不来时，谁负责申请替代资源、决定是否缩容？最近一次持久化保存离故障太远时，训练代码能否利用幸存的内存快照？前一个问题决定是否需要作业级管理，后一个决定是否值得接入 Flash Checkpoint。两者可以分别验收。[PyTorch Elastic Agent 的职责](https://docs.pytorch.org/docs/2.8/elastic/agent.html) · [DLRover 的作业级故障恢复实践](https://github.com/intelligent-machine-learning/dlrover/blob/v0.6.1/docs/blogs/stabilize_llm_training_cn.md)

一次集群演练可以记录五个时刻：最后一个成功训练步、Agent 首次报告失败、新成员名单形成、快照加载完毕，以及**第一次超过故障前进度的参数更新**。本例最后一项对应第 109 步。补 Pod 用了多久、建组卡在哪里、加载和重算花了多少时间，都能从这条时间线里找到证据。随后只改变故障范围，再做一次失去本地内存的演练；只有第二次也能读到正确状态，换机恢复的链路才算走通。

{% self_check recovery %}
