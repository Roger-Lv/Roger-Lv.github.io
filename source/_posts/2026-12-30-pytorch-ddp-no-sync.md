---
title: "DDP 只更新一次，为什么同步了四次？"
title_break_after: "，"
date: 2026-12-30 09:06:00
categories: AI Infra
tags: [PyTorch, DDP, 分布式训练]
description: "把四个微批攒成一步，两个进程最后都把权重从 20 改成了 12。用八组 PyTorch 实验逐轮查看梯度和 AllReduce，找出 no_sync 应该包住哪几行，以及日志里多出来的四次通信。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
stack_tables: true
mermaid: true
quizzes:
  scope:
    type: 理解检查 · 1 / 2
    question: 四个微批只更新一次。前三次都在 no_sync 外算好模型输出，再进去计算损失和反传。这个单桶模型会同步几次梯度？
    choices:
      - answer: 一次
        explanation: 只推迟优化器更新还不够。DDP 在前三次前向返回前已经安排了本轮同步。
      - answer: 四次
        correct: true
        explanation: 四次调用模型时都允许同步。要把前三次的模型调用也放进 no_sync。
      - answer: 零次
        explanation: 即使前三次都正确关闭同步，最后一次正常的前向和反向仍会触发同步。
  trace:
    type: 理解检查 · 2 / 2
    question: 两个进程都记录到五次 AllReduce，反传里一次，指标里四次。只关心整步平均损失时，可以怎样减少调用？
    choices:
      - answer: 把第 4 次反传也放进 no_sync
        explanation: 这样会跳过仅剩的梯度同步。D 组两个进程把同一个权重分别更新成了 16 和 8。
      - answer: 让 0 号单独调用一次全组 AllReduce
        explanation: 同一通信组的所有进程都要按约定参加。只让 0 号打印日志，其他进程仍需参加归约。
      - answer: 每个进程先累加本地指标，最后共同归约一次
        correct: true
        explanation: F 组保留一次梯度同步和一次指标归约。整步平均损失仍是 40，代价是不能逐个微批看到全局指标。
---

显存只够放一小批数据。于是把训练循环改成连续做四次反向传播，最后才调用一次 `optimizer.step()`。打开性能跟踪，发现每次反向传播里都有一次 AllReduce。明明只更新了一次权重，为什么还要通信四次？

**PyTorch DDP 在反向传播期间同步梯度。把更新权重的代码挪到循环外，前面四次反传仍然会各自同步。** 要把同步留到最后一次，前三次的模型前向计算和反向传播都要放进 `no_sync()`。

实验里的模型只有一个权重。每轮同步和最后才同步都能把权重从 20 更新到 12。只看这个结果，分不出哪一种多做了三次通信。

<!-- more -->

## 一、先看一次反向传播

假设两台机器各运行一个训练进程，分别编号为 0 和 1。这个编号叫 **rank**。每个进程都有一份相同的模型，读取不同的训练样本。这种训练方式叫分布式数据并行，简称 DDP。

模型只有一个权重 `w`，输入固定为 1，所以预测值就是 `w`。初始值为 20。0 号进程拿到的目标值是 16，1 号拿到的是 8。

前向计算负责算出预测值和损失。这里用一个简单的损失函数，预测值和目标值相差越大，损失越高。

```text
损失 = (w − 目标值)² / 2
梯度 = w − 目标值
```

第二行是第一行对 `w` 求导的结果。反向传播负责算出这个梯度。0 号算出 `20 − 16 = 4`，1 号算出 `20 − 8 = 12`。如果各自按这个数去改权重，模型很快就不一样了。

假设想用八个样本算一次平均梯度。每个进程分到四个样本，但一次只能放下一个，于是要分四轮处理。每轮送进模型的那一小批数据叫作**微批**。为方便手算，0 号的四个目标值都是 16，1 号的都是 8。\n\n八个样本的平均可以分两步算。每个进程负责四个样本，每轮的损失先除以 4，梯度也跟着除以 4。两个进程之间再取一次平均。第一轮，两个进程分别贡献 1 和 3。

```mermaid
%%{init: {"flowchart":{"diagramPadding":6,"nodeSpacing":18,"rankSpacing":32,"padding":8}}}%%
flowchart TB
    A["0 号 · 目标 16"] --> C["4 ÷ 4 = 1"]
    B["1 号 · 目标 8"] --> D["12 ÷ 4 = 3"]
    C --> E["取平均 · 得到 2"]
    D --> E
    E --> F["0 号梯度 2"]
    E --> G["1 号梯度 2"]
```

**AllReduce** 让一组进程共同做一次计算，并让每个进程都拿到结果。在这个例子里，DDP 结合除法和求和，让两个进程都拿到平均梯度 `(1 + 3) / 2 = 2`。图中间表示一次共同计算，无需额外的服务器。

`backward()` 会把新梯度累加到参数的 `.grad` 里。只在第一轮开始前清零，四轮结束时，两边的 `.grad` 都依次经历 `2 → 4 → 6 → 8`。这就是**梯度累积**。[PyTorch 对 backward 累加行为的说明](https://docs.pytorch.org/docs/2.8/generated/torch.Tensor.backward.html)

最后调用一次 `optimizer.step()`。这里使用学习率为 1、没有动量的随机梯度下降法（SGD），所以新权重是 `20 − 8 = 12`。

## 二、前三轮各算各的，最后还能得到 8 吗？

现在只改同步时机。前三轮各自在本地累积，第四轮再一起算。拖动下图的进度条，注意第三轮结束时两边的梯度差了多少。

第三轮结束，0 号攒了 3，1 号攒了 9。此时两边的权重仍然都是 20，第四轮算出来的新增梯度依旧是 1 和 3。

于是第四次反传里，参加同步的两个数分别是 `3 + 1 = 4` 和 `9 + 3 = 12`。取平均后，每边都是 8。最后一次同步把前三次攒下的梯度一起算进去了。

```text
每轮同步    (1 + 3) / 2 × 4 = 8
最后同步    (4 + 12) / 2    = 8
```

两次计算都把八个样本的梯度加起来除以 8，只是做加法的顺序不同。四轮期间权重保持不变，每个样本所占的比重也相同。实际模型使用浮点数计算，求和次序变化时，末几位可能略有不同。

## 三、no_sync 应该放在哪一行？

很自然的写法是找到调用 `backward()` 的地方，把它包起来。下面是前三轮里的一轮。

```python
output = model(x)
loss = 0.5 * (output - target).square().mean() / 4
with model.no_sync():
    loss.backward()
```

在 PyTorch 2.8.0 的普通 DDP 训练中，这里仍然会发起梯度同步。关键的一步发生在第一行。

```mermaid
%%{init: {"sequence":{"actorMargin":15,"width":54,"height":34,"diagramMarginX":4,"actorFontSize":14,"messageFontSize":13,"messageMargin":23}}}%%
sequenceDiagram
    participant T as 训练循环
    participant D as DDP
    participant R as Reducer
    T->>D: 调用模型
    D->>R: 准备同步
    D-->>T: 返回输出
    T->>D: 切换开关
    T->>R: 反传产生梯度
    R-->>T: 已同步
```

DDP 内部有一个负责组织梯度同步的组件，叫 **Reducer**。它把若干参数的梯度放到一组，这一组叫作**桶**。同一个桶里的梯度都算好后，Reducer 就可以发起这个桶的 AllReduce。

在本例中，`model(x)` 即将返回时，DDP 会检查本轮是否需要同步梯度。此时开关还开着，Reducer 已经为这次反传做了准备。等拿到输出再进入 `no_sync()`，开关虽然关了，先前的准备仍然有效。

把前向计算也移进去。假设 `model` 已经由 DDP 包装，`window` 是本次更新要处理的几个微批，各微批样本数相同。

```python
from contextlib import nullcontext

optimizer.zero_grad(set_to_none=True)
k = len(window)
for i, (x, target) in enumerate(window):
    last = i == k - 1
    context = nullcontext() if last else model.no_sync()
    with context:
        output = model(x)
        loss = 0.5 * (output - target).square().mean() / k
        loss.backward()
optimizer.step()
```

`nullcontext()` 让最后一轮按普通方式执行。退出前三轮的 `no_sync()` 时，只会恢复同步开关。真正同步发生在第四轮的反传期间。

对照 [PyTorch 2.8 的 no_sync 文档](https://docs.pytorch.org/docs/2.8/generated/torch.nn.parallel.DistributedDataParallel.html#torch.nn.parallel.DistributedDataParallel.no_sync)，可以沿三处源码核实这个顺序。

1. [进入和退出 no_sync](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/nn/parallel/distributed.py#L1423-L1450) 时，DDP 修改和恢复 `require_backward_grad_sync`。
2. [前向计算即将结束](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/nn/parallel/distributed.py#L1573-L1597) 时，DDP 据此决定是否调用 `prepare_for_backward`。
3. [Reducer 准备本次反传](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/reducer.cpp#L1482-L1498) 后，会响应梯度就绪的通知。跳过准备时，[本例的处理函数会提前返回](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/reducer.cpp#L683-L687)，梯度继续留在本地累积。

## 四、两个进程各自记录到了什么？

上面的例子假设两台机器各跑一个进程。为了方便复现，实测用 PyTorch 2.8.0 在同一台机器上启动两个 CPU 进程，通过 Gloo 通信。每组都从 20 开始，记录每次 `backward()` 返回时的梯度，最后只更新一次。另用一个进程把八个样本一起算，参考梯度是 8，参考权重是 12。

下表是实测值。同步次数按**单个进程、一次权重更新**统计。两个进程共同参加一次 AllReduce，各自都会记录到一次。

| 做法 | 0 号的梯度 | 1 号的梯度 | 梯度同步次数 | 两边的新权重 |
| --- | --- | --- | --- | --- |
| A · 每轮正常反传 | 2、4、6、8 | 2、4、6、8 | 4 | 12、12 |
| B · 前三轮只包反传 | 2、4、6、8 | 2、4、6、8 | 4 | 12、12 |
| C · 前三轮包住前向和反传 | 1、2、3、8 | 3、6、9、8 | 1 | 12、12 |
| D · 四轮都包住 | 1、2、3、4 | 3、6、9、12 | 0 | 16、8 |

B 和 C 的区别，翻到第一轮就能看见。B 的两个梯度都是 2，C 的两个梯度分别是 1 和 3。等到第四轮，两组的梯度又都变成了 8。

再看 D。第四次反传结束后，0 号拿着 4，1 号拿着 12。两边各自调用 `step()`，权重分别变成 `20 − 4 = 16` 和 `20 − 12 = 8`。**优化器不会替 DDP 补做一次梯度同步。**

## 五、为什么改对以后，跟踪里反而有五次通信？

现在给 C 组加一项日志。每个微批结束后，记录两个进程合起来的损失。程序在每轮反传后又做了一次求和。

```python
value = loss.detach().clone()
dist.all_reduce(value)
contribution = value.item() / dist.get_world_size()
```

这里的 `loss` 已经除过 4。0 号贡献 `4² / 2 / 4 = 2`，1 号贡献 `12² / 2 / 4 = 18`。两边求和再除以进程数 2，得到 10。这是这一轮对整步平均损失的贡献。四轮加起来是 40。

这次通信由日志代码显式调用 [dist.all_reduce](https://docs.pytorch.org/docs/2.8/distributed.html#torch.distributed.all_reduce)。即使写在 `no_sync()` 里面，各个进程仍然会参加。下面把反传和日志分别标记，逐个微批统计调用。

![每个进程在四个微批中发起的 AllReduce。实测 E 组有 1 次梯度同步和 4 次指标汇总，F 组分别为 1 次和 1 次。](/figures/ddp-no-sync-calls.svg)

E 组记录到五次调用。假设日志只展示整步平均损失，可以先把四次贡献加在各自的进程里。0 号攒到 8，1 号攒到 72，最后再一起求和，得到 `(8 + 72) / 2 = 40`。这就是 F 组。

这项改动把每个进程的指标通信从四次减到一次。相应地，也要等整步完成才看得到全局值。即使日志只由 0 号打印，其他进程也要参加同一次归约。

还要看每次传输了多少数据。这里的梯度和指标各只有一个数。大模型的一个梯度桶可能包含很多参数，日志指标可能仍然只有一个数。**调用次数能告诉我们通信从哪里发起，还不能据此推算训练提速多少。**

## 六、最后只剩两个微批怎么办？

训练到一轮数据的末尾，假设两个进程都只剩两个微批，准备把它们单独用来更新一次。仍从 `w = 20` 开始，第二个微批正常同步。只改变算损失时用的除数。

| 实测组别 | 每次损失除以 | 同步前两边各自的梯度和 | 同步后的梯度 | 两边的新权重 |
| --- | --- | --- | --- | --- |
| G · 按实际微批数 | 2 | 4、12 | 8 | 12、12 |
| H · 沿用原计划 | 4 | 2、6 | 4 | 16、16 |

表中同步前的和由本地梯度推算，反传返回后的梯度和权重由脚本读取。两组的通信次数完全相同，权重却相差 4。H 组只算进了应有梯度的一半。

这正是示例代码先取 `len(window)` 的原因。实际接入时，可以只预先确定本次更新包含多少个微批，再逐个送入设备，无需把四批数据同时放进显存。

这里有两个前提。

- 同一次更新里，各微批的有效样本数相同。如果按有效 token 求平均，各微批长度又不同，需要重新核对整步的分母。[《四个 token、两个 rank，为什么 DDP 算出了零梯度？》](/2026/12/10/2026-12-10-ddp-token-mean/)演示了怎样算这个分母。本文让每个样本占相同的比重，单独观察同步时机。
- 两个进程都能走到约定的最后一次同步。如果一个进程先读完，另一个还要反传，就要检查双方接下来的通信能否配对。[《最后一批数据，DDP 在等谁？》](/2026/12/05/2026-12-05-pytorch-ddp-uneven-inputs/)里用两个进程复现了这种情况。

## 七、在自己的训练循环里怎么查？

先挑一次完整的参数更新，从清空梯度开始，跟到 `step()` 结束。按微批给反传和指标代码分别加上标签，再看 AllReduce 落在哪个标签下。

```python
from torch.profiler import record_function

with record_function(f"backward_{i}"):
    loss.backward()

with record_function(f"metric_{i}"):
    dist.all_reduce(value)
```

[下载完整的八组实验脚本](/examples/ddp-no-sync.py)。在安装了 Python 3.12、支持 CPU 性能分析和 Gloo 的环境里，将文件保存为 `ddp-no-sync.py` 后运行。

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install torch==2.8.0
.venv/bin/python ddp-no-sync.py
```

脚本通过 [PyTorch Profiler](https://docs.pytorch.org/docs/2.8/profiler.html) 记录 CPU 事件。找到名为 `c10d::allreduce_` 的调用后，沿父事件查到对应的反传或指标标签。只计发起调用的这层，避免又把同一次调用在 Gloo 内部的执行记一遍。两个进程分别统计，并核对结果。下面摘出三组输出中的调用次数，四个位置依次代表四个微批。

```text
B  grad_calls=[1, 1, 1, 1]  metric_calls=[0, 0, 0, 0]
E  grad_calls=[0, 0, 0, 1]  metric_calls=[1, 1, 1, 1]
F  grad_calls=[0, 0, 0, 1]  metric_calls=[0, 0, 0, 1]
```

把这个方法用到实际训练中，先确定三个数。

1. **每次更新有几个微批？** 确认清零和更新各发生一次，最后一个微批确实执行了正常的前向和反传。
2. **一次正常反传有几个梯度桶？** 本文只有一个参数、一个桶。对更大的模型，先观察预热后一次普通反传的调用数量。若每轮都稳定归约 6 个桶，四轮逐次同步预计调用 24 次，保留最后一轮预计调用 6 次。这是按桶数推算的例子。[DDP 梯度分桶与通信顺序](https://docs.pytorch.org/docs/2.8/notes/ddp.html)
3. **还有几次通信来自其他代码？** 对照调用位置，把日志、评测等显式通信分开看。其他版本或后端的事件名称可能不同，先在已知调用上确认。实际使用 GPU 集群时，再结合设备时间线和整步耗时判断收益。

回到最初的问题。把 `step()` 放在循环外，决定的是权重何时更新。把前三轮的模型调用也放进 `no_sync()`，才改变了这些梯度何时交给其他进程。

## 八、理解检查

{% self_check scope %}
{% self_check trace %}
