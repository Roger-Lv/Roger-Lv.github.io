---
title: "四个 token、两个 rank，为什么 DDP 算出了零梯度？"
date: 2026-12-10 09:15:00
categories: AI Infra
tags: [PyTorch, DDP, 分布式训练]
description: "同样四个有效 token，单进程算出 0.25 的梯度，双进程却得到 0。用一次真实的 PyTorch DDP 更新，找出序列补齐后容易算错的分母。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  repartition:
    type: 理解检查 · 1 / 2
    question: 四个有效标签原来按 1＋3 分给两个 rank。只换成 2＋2，仍让每个 rank 先算自己的平均损失，梯度会是多少？
    choices:
      - answer: 0，因为两边仍各做了一次 backward
        explanation: 两边参与的次数相同，只能确定通信能配对。现在每边各有两个有效位置，每个 token 在最终结果里的权重都是四分之一。
      - answer: 0.25，与单进程一致
        correct: true
        explanation: 第一组的 B 和 A 梯度抵消，局部均值为 0。第二组的两个 A 局部均值为 0.5。两个 rank 再平均得到 0.25。
  empty-rank:
    type: 理解检查 · 2 / 2
    question: 只有 rank 0 的标签全是 -100，rank 1 有三个 A。两边已经完成本步前向传播，接下来怎么做？
    choices:
      - answer: rank 0 求和损失为零，仍和 rank 1 一起反向传播
        correct: true
        explanation: 全组有三个有效位置。rank 0 的零损失仍连着计算图，两边一起参与梯度归约，得到与单进程相同的 0.5。
      - answer: rank 0 跳过 backward，让 rank 1 单独更新
        explanation: rank 1 的梯度通信需要同组进程参与。这里没有启用处理提前退出的协议，单边跳过会让另一边等待。
---

四个训练标签里，三个答案是 A，一个是 B。模型起初给 A、B 各 50% 的概率。用单进程训练一步，模型开始偏向 A；把同样的四个标签交给两个进程，两个进程都跑完了，参数却纹丝不动。更奇怪的是，两次日志里的损失都是 **0.693147**。

差别出在分母。第一个进程只拿到一个有效标签，第二个拿到三个。如果各自先求平均，PyTorch 的分布式数据并行（DDP）再平均两边的梯度，那一个标签就占了整步的一半。**要让四个 token 各占四分之一，必须按这一步全组的有效标签数归一化。**

<!-- more -->

## 两行一样长的输入，实际贡献了几个标签？

把一个训练进程叫作一个 **rank**。两个 rank 各持有相同的模型，各读一行长度为 3 的标签。第一个进程的数据较短，补齐后形状也和第二个相同。这里用 PyTorch 交叉熵默认的忽略值 `-100` 标出不参与训练的位置。我们把每个参与预测的标签位置称为一个有效 token。[PyTorch 2.8 交叉熵的忽略规则](https://docs.pytorch.org/docs/2.8/generated/torch.nn.CrossEntropyLoss.html)

| 进程 | 位置 1 | 位置 2 | 位置 3 | 有效 token 数 |
| --- | --- | --- | --- | ---: |
| rank 0 | B | 忽略 | 忽略 | 1 |
| rank 1 | A | A | A | 3 |

为了能手算，只给模型留下一个参数 `w`。A 的分数固定为 0，B 的分数为 `w`。增大 `w` 会让模型更偏向 B。初始 `w = 0`，两个答案等可能，每个有效位置的交叉熵都是 `−ln(0.5) ≈ 0.693147`。此时无论怎样平均这四个相同的损失，日志都一样。

梯度却有方向。对于 B 的分数，交叉熵的导数等于“模型给 B 的概率，减去标签要求的 B 概率”。遇到 B，梯度是 `0.5 − 1 = −0.5`；遇到 A，梯度是 `0.5 − 0 = +0.5`。优化器沿梯度的反方向更新，所以看到三个 A、一个 B，合起来应当调低 `w`。

## 零是在哪一步算出来的？

把四个有效 token 放在一个进程里，平均梯度是 `(−0.5 + 0.5 + 0.5 + 0.5) / 4 = 0.25`。现在把它们按表格分开，在每个 rank 上使用默认的 `reduction="mean"`。走一遍反向传播：

```mermaid
flowchart TD
    A["rank 0：一个 B，梯度和 −0.5"] --> C["除以本地有效数 1，得到 −0.5"]
    B["rank 1：三个 A，梯度和 +1.5"] --> D["除以本地有效数 3，得到 +0.5"]
    C --> E["DDP 对两个 rank 等权平均"]
    D --> E
    E --> F["同步后的梯度为 0"]
```

单独看两个进程，它们都算对了自己的均值。合在一起，B 的权重变成 `1/2`，每个 A 的权重变成 `1/6`，三个 A 加起来刚好抵消一个 B。固定两个 rank、使用默认通信逻辑时，DDP 知道进程组大小为 2；传给交叉熵的标签和掩码由训练代码持有。[PyTorch 2.8 的 DDP 梯度平均约定](https://docs.pytorch.org/docs/2.8/generated/torch.nn.parallel.DistributedDataParallel.html) · [v2.8.0 Reducer 设置除数的源码](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/reducer.cpp#L535-L552)

## 把分母换成全组的四个 token

每个 rank 先算本地的**损失和**，保留每个有效 token 的一份贡献。两个 rank 再把本地有效数相加，拿到相同的总数 4。由于默认 DDP 随后还会除以 2，每边送入反向传播的标量应为 `本地损失和 × 2 / 4`。

现在沿原路再算一次。rank 0 贡献 `−0.5 × 2 / 4 = −0.25`，rank 1 贡献 `1.5 × 2 / 4 = 0.75`。DDP 求平均得到 `(−0.25 + 0.75) / 2 = 0.25`，与单进程逐项求和的结果一致。

下面是一次更新的核心代码。假设使用同一个固定的数据并行组、无类别权重，每步只反传一次。这里的 `labels` 是最终送入损失函数的目标；做下一 token 预测时，应先把预测和标签错开一位并应用训练掩码，再统计有效数。

```python
# 每个 rank 在前向传播前，用同一个数据并行组汇总计数。
group = ddp_model.process_group
total = labels.ne(-100).sum()
dist.all_reduce(total, op=dist.ReduceOp.SUM, group=group)

if total.item() > 0:  # 所有 rank 都看到相同的值
    optimizer.zero_grad(set_to_none=True)
    logits = ddp_model(inputs)
    loss_sum = F.cross_entropy(
        logits.reshape(-1, logits.size(-1)), labels.reshape(-1),
        ignore_index=-100, reduction="sum",
    )
    loss = loss_sum * dist.get_world_size(group) / total
    loss.backward()
    optimizer.step()
```

求和计数时传输的是一个整数。`all_reduce` 完成后，每个参与者都得到同一个总数。如果某个 rank 的标签全是 `-100`，但全组还有有效标签，该 rank 的损失和为零，仍随其余 rank 一起反传。只有全组计数为零，大家才一起跳过这次更新。使用带动量或权重衰减的优化器时，这也避免了空批次推进优化器状态。[PyTorch 2.8 的 all_reduce](https://docs.pytorch.org/docs/2.8/distributed.html#torch.distributed.all_reduce)

## 真正运行一次，两个 rank 和单进程能对齐吗？

本地用 PyTorch 2.8.0、两个 CPU 进程和 Gloo 通信后端跑了三轮。每组从 `w = 0` 重新开始，用学习率 0.4 的普通 SGD 更新一次。脚本在两个 rank 上分别检查同步后的梯度，再将所有标签交给独立的单进程模型计算参考值。下表是实测；有有效标签的各组，更新前的全局 token 平均损失均为 0.693147。

| 两边的有效数 | 反向传播使用的分母 | DDP 梯度 | 单进程梯度 | 更新后的 w |
| --- | --- | ---: | ---: | ---: |
| 1＋3 | 各自的有效数 | 0 | 0.25 | 0 |
| 1＋3 | 全组有效数，补偿 DDP 的平均 | 0.25 | 0.25 | −0.10 |
| 2＋2 | 各自的有效数 | 0.25 | 0.25 | −0.10 |
| 0＋3 | 全组有效数，补偿 DDP 的平均 | 0.50 | 0.50 | −0.20 |
| 0＋0 | 全组跳过 | — | — | 0 |

第三行仍然是那四个标签，只把一个 A 移到 B 旁边。两边现在各有两个有效位置，本地平均再按进程平均，恰好让每个 token 占四分之一。因此，**如果验证集里每个 rank 总是拿到同样多的有效 token，写错的分母也可能通过测试。** 在装有 PyTorch 2.8 的环境下载脚本，执行 `python ddp-token-mean.py` 即可复现，无需 GPU。[下载双进程实验脚本](/examples/ddp-token-mean.py)

## 放回训练集群，怎样验证自己的实现？

先选定训练目标。有的任务有意让每条序列或每个样本等权；本文对齐的是**每个有效目标 token 等权**。如果给类别设置了权重，交叉熵的均值分母还要考虑有效目标的类别权重之和。[PyTorch 交叉熵的加权均值定义](https://docs.pytorch.org/docs/2.8/generated/torch.nn.CrossEntropyLoss.html)

再做一个能暴露错误的小测试。固定同一组标签和初始权重，关闭随机失活，先用单进程保存一个参数的梯度。然后用两个 rank 跑相同样本，故意做出 1＋3 的有效数分布，同时记录各自的有效数、未归一化损失和、同步后梯度。训练日志里的全局 token loss 应用“各 rank 的损失和相加，再除以总有效数”计算。本例即使这个日志值完全正确，反传仍可能用错分母，所以要直接比一次梯度。

最后确认“一步”的范围。若一次更新累积多个微批，分母要覆盖整个更新窗口以及同一数据并行组；如果框架已按这个分母归一化，再乘除一次就会改变梯度。混合并行时，张量并行的进程可能持有相同标签，直接用全作业进程数会重复计数。Hugging Face 维护者曾用按 token 求和后按整个累积窗口归一化，修正逐微批均值造成的偏差。[Hugging Face 对梯度累积的修正说明](https://huggingface.co/blog/gradient_accumulation)

之前的《最后一批数据，DDP 在等谁？》讨论一个进程读完、另一个还要反传时，怎样让集合通信配对。这里两个进程始终同时到场，四个标签也一个没丢。排查这两类问题时，可以分别查两个数：每个 rank 执行了几次反传，这次反传里又各有几个有效目标。[站内前文《最后一批数据，DDP 在等谁？》](/2026/12/05/2026-12-05-pytorch-ddp-uneven-inputs/)

{% self_check repartition %}

{% self_check empty-rank %}
