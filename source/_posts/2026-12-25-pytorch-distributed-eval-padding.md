---
title: "验证集只有五题，PyTorch 怎么算出了 83.33%？"
date: 2026-12-25 09:06:19
categories: AI Infra
tags: [PyTorch, 分布式训练, DataLoader]
description: "五道题答对四道，换成两个进程评测，准确率却变成 83.33%。用 PyTorch 和 Gloo 复现第六份答案，拆开两个 drop_last，再把每道题的分数算准。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
mermaid: true
quizzes:
  count:
    type: 理解检查 · 1 / 2
    question: 进程 0 收到 A、C、E，进程 1 收到 B、D、A。只在每个进程内部按题号去重，最后会算几份？
    choices:
      - answer: 5 份，两个进程都能认出 A
        explanation: 两边都见过 A，但各自只见过一次。本地集合里找不到第二个 A。
      - answer: 6 份，每个进程内部的三个题号都不同
        correct: true
        explanation: 重复发生在两个进程之间。需要借助全局位置标记补位，或者合并题号后再核对。
      - answer: 4 份，两个 A 都会被删掉
        explanation: 两边各自去重时都会留下自己的 A。即使拿到全局清单，原来的 A 也应该保留一份。
  position:
    type: 理解检查 · 2 / 2
    question: 仍然是 5 道题，改用 3 个进程，不打乱顺序。进程 2 拿到 C、A。它的第二条记录应该计分吗？
    choices:
      - answer: 应该，A 是原题
        explanation: 要看这次出现的位置。原来的 A 已经在进程 0，进程 2 看到的是补出来的副本。
      - answer: 两条都不计，因为进程 2 最后领题
        explanation: 第一条 C 位于全局位置 2。它属于原来的五道题，少算它就会漏题。
      - answer: 只计 C，第二条在全局位置 5
        correct: true
        explanation: 本地序号从 0 开始，第二条的序号是 1。全局位置为 2 + 3 × 1 = 5，已经超出原始范围 0 到 4。
---

五道判断题，每题一分。模型答对了 A、B、C、D，答错了 E。单进程评测的准确率是 80%。把同一份答卷分给两个进程并行打分，屏幕上出现了 **83.33%**。

五道题，每多答对一道，准确率就增加 20 个百分点。这个分数怎么可能出现？

**A 被算了两次。** 为了让两个进程各拿到三道题，PyTorch 的分布式采样器在队尾补了一份 A。打分程序收到了六份答案，其中五份正确，算出来的正好是 5/6。

如果重复的是唯一答错的 E，分数又会变成多少？

<!-- more -->

## 第六份答案从哪里来

先给两个进程编号，分别叫 rank 0 和 rank 1。每个进程都有一份相同的题目清单。负责告诉它「这次读哪几题」的组件叫**采样器**。这里用的是 PyTorch 2.8.0 的 `DistributedSampler`，适用于长度固定、能按下标取样、各进程看到的顺序也相同的数据集。

先关掉随机打乱，按 A 到 E 的顺序发题。如果每人只领两道，最后一道 E 就没人做。要保留所有题、又让两份清单一样长，最少得给每人分三道。

采样器把第一个下标复制到末尾，生成 A、B、C、D、E、A。两个进程各自在本地生成这张长表，从自己的编号开始，每次向后走两个位置。下表的星号是我加的，方便认出副本。

| 第几次取题 | rank 0 取偶数位置 | rank 1 取奇数位置 |
| --- | --- | --- |
| 第一次 | 0 → A，答对 | 1 → B，答对 |
| 第二次 | 2 → C，答对 | 3 → D，答对 |
| 第三次 | 4 → E，答错 | 5 → A*，答对 |

注意最后一格。采样器交给读取程序的仍是 A 的下标 `0`，没有星号，也没有额外的「这是补位」标记。[采样器的参数约定](https://docs.pytorch.org/docs/2.8/data.html#torch.utils.data.distributed.DistributedSampler) · [PyTorch 2.8.0 补齐与切分下标的代码](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/utils/data/distributed.py#L94-L134)

两个进程分别报出一对数，按「答对数、计入题数」排列。rank 0 报 `[2, 3]`，rank 1 报 `[3, 3]`。把对应位置相加，让每个进程都收到结果，这个通信操作叫 [AllReduce](https://docs.pytorch.org/docs/2.8/distributed.html#torch.distributed.all_reduce)。两边都收到了 `[5, 6]`，加法完全正确。

[上次两科成绩串了位](/2026/12/15/2026-12-15-pytorch-allreduce-metric-order/)，问题出在两个进程给同一列填了不同科目的数字。这次两列的含义完全一致，**在通信开始之前，A 就已经得了两分。**

{% self_check count %}

## 连模型都没换，分数怎么涨了近 17 个百分点？

把每道题的预测固定下来，只改变发题顺序。打开 `shuffle=True`，让两个进程使用相同的随机种子 `seed=0`。每轮开始前调用 `sampler.set_epoch(epoch)`，告诉采样器这是第几轮。

我用两个本地 CPU 进程跑了两轮。从它们各自领到的题，按位置交错排回去，就能看到下面的顺序。先看每一列的第一题，再看末尾补的是谁。

```mermaid
flowchart TB
    A["第 0 轮 · E A B D C"] --> B["队尾补 E · 答错"]
    B --> C["答对 4 份 / 共 6 份"]
    C --> D["66.67%"]
    E["第 1 轮 · A E C D B"] --> F["队尾补 A · 答对"]
    F --> G["答对 5 份 / 共 6 份"]
    G --> H["83.33%"]
```

第 0 轮开头是 E，错题多算一次。第 1 轮开头是 A，对题多算一次。两轮相差 1/6，约 **16.67 个百分点**。如果训练平台用验证准确率最高的那一轮挑选模型，它会更喜欢第二轮。可这五道题里，没有一道从错变对。

这两轮用的是 [PyTorch 2.8.0 的乱序生成逻辑](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/utils/data/distributed.py#L107-L131)。默认参数是 `shuffle=True`。验证时显式设 `shuffle=False` 可以固定顺序，分数就会稳定在开头那个错误的 83.33%。

这个例子只有五道题，影响被放大了。换成 1,001 道题和 8 个进程，每人领 126 道，总共 1,008 份，多出 7 份。固定每道题的预测，改变顺序最多只能让这 7 份从全错变成全对。因此两轮分数最多相差 7 ÷ 1,008，约 **0.69 个百分点**。这是按题数推导的上限。如果这样的任务波动了 2 个百分点，只查采样补齐还解释不了全部差异。

## 两个 drop_last，分别扔掉了什么？

回到 A、B、C、D、E 的固定顺序。评测程序里常能看到两处同名参数。

```python
sampler = DistributedSampler(dataset, shuffle=False, drop_last=False)
loader = DataLoader(dataset, sampler=sampler, batch_size=2, drop_last=False)
```

第一行决定**每个人领哪些题**。第二行的 `DataLoader` 负责按清单读数据，默认组批方式下，`batch_size=2` 表示一次交给模型两道题。第二个开关决定**每个人手里最后凑不够一批的题，要不要交出去**。

只打开第一个开关，采样器先把五道题裁成能平分的四道。只打开第二个开关，两个进程都先拿到三道题，每人最后各剩一道。

```mermaid
flowchart TB
    S["原题 A B C D E"] --> L["采样器丢尾"]
    S --> R["读取时丢尾 · 每批 2 题"]
    L --> L1["先去掉 E"]
    L1 --> L2["进程 0 领 A C<br/>进程 1 领 B D"]
    R --> R1["进程 0 领 A C E<br/>进程 1 领 B D A*"]
    R1 --> R2["丢掉单独成批的 E 和 A*"]
    L2 --> T["只剩 A B C D · 全对"]
    R2 --> T
```

两条路都得到 **100%**。唯一的错题 E 消失了。

再做一次对照，读数据时仍然丢尾，只把一批从两题改成三题。现在每人手里的三道题刚好凑满一批，谁也没被丢掉，第二份 A 又回来了。

| 实测设置 | rank 0 实际交卷 | rank 1 实际交卷 | 两边合计 |
| --- | --- | --- | --- |
| 都不丢，每批 2 题 | AC、E | BD、A* | 5/6 |
| 采样器丢尾，每批 2 题 | AC | BD | 4/4 |
| 读取时丢尾，每批 2 题 | AC | BD | 4/4 |
| 读取时丢尾，每批 3 题 | ACE | BDA* | 5/6 |

代码里也能看到这两步的先后关系。[DataLoader 把采样器交给 BatchSampler](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/utils/data/dataloader.py#L389-L400)，后者[按本地批大小决定是否保留最后一批](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/utils/data/sampler.py#L326-L338)。它只知道这一批有几条，分不出哪条是补位。

## 保持两边步数一致，怎样只给原题计分？

如果让 rank 0 直接领三题，rank 1 只领两题，每批两题时，前者要跑两次模型，后者只跑一次。如果各进程独立推理，只在最后汇总，直接分成三题和两题就能省下一次重复计算。但如果前向计算里有跨进程通信，多出来的那次调用可能等不到对端。PyTorch 的分布式数据并行封装（DDP）就可能在前向时同步模型里的缓冲区。[DDP 文档列出的同步点](https://docs.pytorch.org/docs/2.8/generated/torch.nn.parallel.DistributedDataParallel.html)和[之前的尾批实验](/2026/12/05/2026-12-05-pytorch-ddp-uneven-inputs/)讲过这个风险。

这里保留两边相同的批数。两个 `drop_last` 都关掉，六份答案照常算。计分时给每一份加一个标记，表示「这次出现应不应该计分」。这种逐条决定取舍的标记叫**掩码**。

看最后一批。两个人都拿到本地的第三题，序号从 0 起，所以本地序号都是 2。把它放回发题时的长队，就能看出区别。

```mermaid
flowchart TB
    A["进程 0 的第 3 题 · E"] --> B["全局位置 0 + 2 × 2 = 4"]
    C["进程 1 的第 3 题 · A*"] --> D["全局位置 1 + 2 × 2 = 5"]
    B --> E["4 小于 5 · 计入错题"]
    D --> F["5 不小于 5 · 跳过副本"]
    E --> G["答对数加 0<br/>总题数加 1"]
    F --> H["答对数加 0<br/>总题数加 0"]
```

一般地，**全局位置 = 采样器里的进程编号 + 进程数 × 本地序号**。前五个位置 0 到 4 是原题。后面的位置才是补出来的。即使打乱，补位仍然发生在队尾，所以公式照用。

这里最容易写错的是拿题号去比较。A 的下标两次都是 0。只有第二次出现的**位置**是 5。

实验里每个进程这样累计。`offset` 是本轮在这个进程里已经读了多少条，跨批次连续递增。`pred` 和 `target` 分别是每题一个预测值和标准答案。

```python
offset = 0
counts = torch.zeros(2, dtype=torch.int64)
for ids, pred, target in loader:
    j = torch.arange(offset, offset + len(ids))
    offset += len(ids)
    position = sampler.rank + sampler.num_replicas * j
    valid = position < len(dataset)
    counts[0] += (pred.eq(target) & valid).sum()
    counts[1] += valid.sum()

dist.all_reduce(counts, op=dist.ReduceOp.SUM)
correct, total = counts.tolist()
assert total == len(dataset) and total > 0
accuracy = correct / total
```

这次 rank 0 报 `[2, 3]`，rank 1 报 `[2, 2]`，合起来正好 `[4, 5]`。如果只把原来 5/6 的分母改成 5，就会得到 5/5。**一条记录不计分时，答对数和总题数都要跳过它。**

这段代码用 CPU 张量，两个进程构成整个数据并行组。换到 GPU 上，要让预测、掩码和计数在合适的设备上，并在负责这份数据的进程组内求和。公式依赖这里的交错分配顺序。如果中途过滤坏样本、打乱返回顺序或改用另一种采样器，就应在分配下标时把有效标记和样本绑在一起，随数据传递。

还有一个前提，每道题可以独立打分。如果同批样本会互相影响预测，计分时跳过副本也消不掉它对其他答案的影响。

{% self_check position %}

## 怎样验证每一道题都只算了一次？

[下载完整实验脚本](/examples/distributed-eval-padding.py)。我在 Python 3.12.11、PyTorch 2.8.0 下用两个本地 CPU 进程运行，进程间用 Gloo 做求和通信。五道题的预测和标签是预先给定的示例数据。采样、组批和汇总都实际执行了，不需要下载模型或使用 GPU。

```bash
python distributed-eval-padding.py
```

脚本会打印每个进程的领题顺序和实际分批。下面摘出三次保留全部输入的汇总行。`counts` 从左到右对应 A 到 E 各自出现的次数，`masked` 是排除补位后的成绩。

```text
ordered       global=5/6 (83.33%) counts=[2, 1, 1, 1, 1] masked=4/5
shuffle-0     global=4/6 (66.67%) counts=[1, 1, 1, 1, 2] masked=4/5
shuffle-1     global=5/6 (83.33%) counts=[2, 1, 1, 1, 1] masked=4/5
```

我还单独检查了这条位置公式。样本数从 1 到 16，进程数从 1 到 8，每批从 1 到 4 条，再分别打开和关闭乱序，共 **1,024 种组合**。这一步在单个进程里逐个模拟各个 rank，用真实采样器和 DataLoader 取数。每组留下的下标排序后，都恰好等于原始清单，连「进程比样本还多」的情况也覆盖了。

在评测平台上，我会把下面三项放进发布前的回归测试。

1. **留一份分不匀的小验证集。** 固定预测，让唯一的错题放在末尾。换进程数、改批大小，结果都应与单进程逐题计分相同。
2. **核对每条记录的唯一编号。** 如果结果是 A、A、B、C、D，总数仍然是 5。只有把计分后的编号与原始清单逐项比较，才能同时发现多出的 A 和丢失的 E。这里用的是记录编号，两道题文字相同也可以是两条独立记录。
3. **把答对数和计入题数一起写进日志。** 正式跑大验证集时，常规汇总只需要两个计数。看到 83.33% 很难判断哪里出了问题，看到「五道题，答对 5 份，共计 6 份」，就知道该先把发题清单打印出来了。
