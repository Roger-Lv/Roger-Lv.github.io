---
title: "最后一批数据，DDP 在等谁？"
date: 2026-12-05 09:11:00
categories: AI Infra
tags: [PyTorch, DDP, 分布式训练]
description: "一个进程读到两批，另一个读到三批。用 PyTorch 双进程实验追踪最后一次梯度同步，算清 DDP join 的分母，再检查继续训练时容易漏掉的优化器状态。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  gradient:
    type: 理解检查 · 1 / 2
    question: 最后一批只有 rank 1 读到，算出的本地梯度是 8。默认 join 设置下，它拿到的同步梯度是多少？
    choices:
      - answer: "4"
        correct: true
        explanation: rank 0 补上同形状的零，梯度和为 8。默认仍除以启动时的进程数 2。
      - answer: "8"
        explanation: 将 divide_by_initial_world_size 设为 False 才会得到 8，因为这时分母是仍在训练的 1 个进程。
      - answer: "0"
        explanation: 一个进程贡献零，只会让加法多一个零。rank 1 读到的最后一批仍然对权重有贡献。
  resume:
    type: 理解检查 · 2 / 2
    question: 本例开启动量后，退出 join 的两边权重都是 −0.5。准备恢复训练，还要核对什么？
    choices:
      - answer: 任选一个进程保存，权重相同就够了
        explanation: rank 0 的动量停在 3，rank 1 已更新到 5.5。下次即使拿到同一个梯度，更新量也会不同。
      - answer: 核对优化器状态和训练步是否属于同一次更新
        correct: true
        explanation: 本例最后一步由 rank 1 完成。除了权重，还要拿到对应的动量和步数，才能从这个点继续训练。
---

两张卡跑同一个训练作业。第一张卡打印「本轮数据读完」，第二张卡还在最后一次 `backward()` 里等。前两步好好的，怎么只剩一批数据的时候，训练反而走不动了？

**第二张卡在等第一张卡参加同一次梯度同步。** 第一张卡已经走出了训练循环，再等一会儿也不会补上这次调用。PyTorch 的 `DDP.join()` 能让先读完数据的进程继续参加通信，让另一边用完剩下的样本。最后这批数据会让权重改多少，取决于梯度还要除以几。

<!-- more -->

## 两个进程，五个样本

数据并行的做法是给每个训练进程一份相同的模型，让它们各读一部分样本。PyTorch 的 **DistributedDataParallel（DDP）** 会在反向传播时把各进程算出的梯度汇总。每个进程都有一个编号，叫作 **rank**。下面的实验在一台机器上用两个 CPU 进程和 Gloo 通信后端运行，可以在没有 GPU 的电脑上复验。[PyTorch 2.8 的 DDP 文档](https://docs.pytorch.org/docs/2.8/generated/torch.nn.parallel.DistributedDataParallel.html)

让 rank 0 依次读到 `[2, 2]`，让 rank 1 读到 `[2, 2, 8]`，每个数就是一批。模型只有一个权重 `w`，初值为 10。为了让读者能手算，取损失 `loss = w × x`，它对 `w` 的梯度恰好是输入 `x`。先用最简单的随机梯度下降（SGD），学习率为 1。一次更新就是从当前权重里减去同步后的梯度。

| 第几批 | rank 0 的本地梯度 | rank 1 的本地梯度 | 两边各自执行的更新 |
| --- | ---: | ---: | --- |
| 1 | 2 | 2 | 平均梯度为 2，权重从 10 变为 8 |
| 2 | 2 | 2 | 平均梯度为 2，权重从 8 变为 6 |
| 3 | 已经读完 | 8 | rank 1 发起同步，此时缺一个参与者 |

这个汇总梯度的操作叫 **AllReduce**。同一通信组里的所有进程都得按相同的顺序参加。前两批，两边各调用两次反向传播；第三批，只有 rank 1 调用。在 PyTorch 2.8.0 的一次实测里，rank 0 打印权重 6 并结束训练，rank 1 在我们设置的 20 秒期限后收到 Gloo 发送超时。换个后端或退出时机，也可能先收到对端连接关闭的错误。

之前的文章追过一次多花 80 毫秒的 AllReduce，当时两个进程最终都参加了同一轮通信。遇到这一次，最先要查的日志是另一端到底有没有取到第三批。加长通信超时，只会把发现它缺席的时间推迟。[站内旧文《AllReduce 为什么多了 80 毫秒？》](/2026/11/28/2026-11-28-allreduce-training-network/)

## 读完的人还能做什么？

在两个进程的训练循环外各包一层 `with model.join():`。rank 0 读完第二批后走到上下文的出口，此时进程仍然活着。DDP 让它按照对端需要的顺序补上通信。轮到同步梯度时，rank 0 拿出一组形状匹配、内容全为零的张量。rank 1 的最后一批有了通信对端，也就能完成更新。[PyTorch 2.8.0 生成零梯度桶的源码](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/nn/parallel/distributed.py#L1720-L1742)

```mermaid
sequenceDiagram
    participant A as rank 0（两批）
    participant B as rank 1（三批）
    Note over A,B: 前两批完成，两边权重都是 6
    A->>A: 读完，进入 join 收尾
    B->>B: 读到 8，开始反向传播
    Note over A,B: 同一次梯度同步
    A-->>B: 贡献 0（示意）
    B->>B: 梯度 (0 + 8) / 2 = 4
    B->>B: 权重从 6 更新到 2
    B-->>A: 收尾时同步最终模型
    Note over A,B: 两边权重都是 2
```

图中的箭头只表示两边各贡献了什么，实际传输由通信后端完成。rank 0 在第三批没有执行用户循环里的 `optimizer.step()`。它最后能拿到 2，是因为所有进程都读完后，DDP 把最后参与训练的进程的模型同步给大家。[DDP.join 的收尾约定](https://docs.pytorch.org/docs/2.8/generated/torch.nn.parallel.DistributedDataParallel.html#torch.nn.parallel.DistributedDataParallel.join)

## 同一个 8，为什么有时把权重改成了 −2？

现在只改 `divide_by_initial_world_size`。这个开关决定把梯度和除以**启动时的进程数**，还是除以**这一批仍在训练的进程数**。第三批以前，两边的权重都是 6。

| 设置 | 第三批怎样算 | rank 1 更新后的权重 | 退出 join 后 rank 0 的权重 |
| --- | --- | ---: | ---: |
| `True`（默认） | (0 + 8) / 2 = 4 | 6 − 4 = 2 | 2 |
| `False` | (0 + 8) / 1 = 8 | 6 − 8 = −2 | −2 |

这两行都是实验跑出的结果。怎么选，可以从样本本身出发。前两批每个样本的梯度都乘了 1/2，默认设置让最后一个样本也乘 1/2。若希望最后这一步按实际读到的一个样本取平均，分母就应当是 1。本例每个 rank 每步只有一个样本；如果各 rank 的批大小或有效 token 数也不同，就得按实际训练目标核对损失的归一化方式。这个开关只知道有几个进程还有输入。[PyTorch 对两个分母的定义](https://docs.pytorch.org/docs/2.8/generated/torch.nn.parallel.DistributedDataParallel.html#torch.nn.parallel.DistributedDataParallel.join)

## 权重都一样了，为什么续训还会分叉？

沿用完全相同的数据和默认分母，只给 SGD 加上 0.5 的**动量**。优化器会记住上次的更新方向，下次用「上次动量 × 0.5 + 这次梯度」算出新的更新量。现在，训练状态里就多出了一个值得核对的数。[PyTorch 2.8 的 SGD 更新规则](https://docs.pytorch.org/docs/2.8/generated/torch.optim.SGD.html)

前两批，两边的动量依次是 2、3，权重依次是 8、5。第三批只有 rank 1 更新，它的梯度是 4，新动量就是 `0.5 × 3 + 4 = 5.5`，最终权重是 `5 − 5.5 = −0.5`。退出 join 后打印两个进程的状态，能看到一个容易忽略的差别。

| 退出 join 后的实测值 | rank 0 | rank 1 |
| --- | ---: | ---: |
| 模型权重 | −0.5 | −0.5 |
| SGD 的动量缓冲区 | 3 | 5.5 |
| 实际执行的优化器步数 | 2 | 3 |

假设下一批同步后的梯度恰好为 2。照手上的状态继续，rank 0 会减去 `0.5 × 3 + 2 = 3.5`，rank 1 会减去 `0.5 × 5.5 + 2 = 4.75`。这是由上表推导出的下一步。**要从这一轮继续训练，仅比较模型权重会漏掉已经分叉的优化器状态。** 本例由 rank 1 完成最后一步，可以从它保存配套的权重、优化器状态和步数，供两边恢复。生产中如有学习率调度器、分片优化器或各自的数据读取位置，也要按各自的归属保存和恢复。[DDP 2.8.0 最终同步的对象](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/nn/parallel/distributed.py#L1704-L1719)

## 在作业里先查哪三件事？

1. **查各进程实际拿到了几批。** 给每个 rank 单独记录「取到批次」「反向传播完成」「读到末尾」三个事件，带上轮次和批序号。看到 rank 0 在第二批正常读完、rank 1 已取到第三批，就有了可验证的解释。如果 rank 0 的进程已经崩溃，进程无法再代为通信，应走作业的故障恢复流程。
2. **决定尾批是否应该存在。** 对长度固定、可以按下标取样的数据集，`DistributedSampler` 能通过补齐下标或丢掉尾部，使每个进程拿到相同数量的样本。补齐可能重复样本，丢尾会少看样本。流式数据或分片后的局部过滤可能改变各 rank 的实际批数，应在过滤和组批之后计数。[PyTorch 2.8 的 DistributedSampler](https://docs.pytorch.org/docs/2.8/data.html#torch.utils.data.distributed.DistributedSampler)
3. **盘点循环里还有谁在做集合通信。** 例如使用跨进程同步统计量的 `SyncBatchNorm`，或者每批手动调用 `dist.all_reduce()` 汇总指标，这些操作也要等其他进程。DDP 的 join 只替自己的通信配对。此时应按官方约定设置 `throw_on_early_termination=True`，让各 rank 在有人读完时一起抛错，再由训练代码决定怎样处理。本例开启后，两边都在完成两步后报告输入提前耗尽。[DDP 对额外集合通信的说明](https://docs.pytorch.org/docs/2.8/generated/torch.nn.parallel.DistributedDataParallel.html#torch.nn.parallel.DistributedDataParallel.join)

### 自己跑一遍

下载脚本后，在装有 PyTorch 2.8.0 且支持 Gloo 的 Python 环境中运行。五次运行使用同样的五个输入。脚本会打印两个进程的结果，同时用断言核对预期状态；第一项刻意复现通信失败，可能要等 20 秒。[下载完整双进程实验](/examples/pytorch-ddp-uneven-inputs.py)

```bash
python pytorch-ddp-uneven-inputs.py plain     # 没有 join，观察第三批缺席
python pytorch-ddp-uneven-inputs.py initial   # 默认分母，两边权重都是 2
python pytorch-ddp-uneven-inputs.py active    # 按活跃进程数平均，两边都是 -2
python pytorch-ddp-uneven-inputs.py stop      # 有进程读完时一起报错
python pytorch-ddp-uneven-inputs.py momentum  # 权重相同，再比一次动量
```

这五组实测验证了单机 CPU 上的通信配对、梯度和训练状态。多机 GPU 作业可以沿用同样的批次日志来判断谁缺席，具体超时消息和耗时要以现场后端为准。

{% self_check gradient %}

{% self_check resume %}
