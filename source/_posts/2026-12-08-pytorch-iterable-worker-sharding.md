---
title: "8 条样本，DataLoader 为什么读出了 16 条？"
date: 2026-12-08 09:08:00
categories: AI Infra
tags: [PyTorch, 分布式训练]
description: "同样的 8 个文件、两个训练进程，只把每个进程的 DataLoader worker 从 0 调到 2，每条样本就出现了两次。用 CPU 实验追踪样本 0，找出流式数据集该在哪一层分片。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  ownership:
    type: 理解检查
    question: 两个 rank 仍各读 4 个文件。如果只给 rank 0 的两个 worker 分好工，rank 1 的两个 worker 仍各读完整清单，一轮会交付多少条记录？
    choices:
      - answer: 8 条
        explanation: rank 0 的 4 个文件都只读一次，但 rank 1 的 4 个文件仍各读两次。
      - answer: 12 条
        correct: true
        explanation: rank 0 交付 4 条，rank 1 交付 8 条。合计 12 条记录，仍然只有 8 个不同的样本 ID。
      - answer: 16 条
        explanation: 两边都重复读才会得到 16 条。现在偶数编号的文件已经各有唯一的读取者。
---

训练集只有 8 个文件，每个文件放一条样本。两个训练进程已经分好工，一个读偶数号，另一个读奇数号。为了让读盘快一点，把每个进程的 `num_workers` 从 0 调到 2。跑完一轮，日志里竟然有 **16 条记录，样本 0 到 7 各出现了两次**。是哪一步把数据读重了？

答案藏在每个训练进程内部。对于这里自定义的流式数据集，PyTorch 的两个读取进程各有一份数据集副本。如果副本拿到同一份文件清单，又都从头读，它们就会各交付一遍。要让每条样本只出现一次，先按训练进程分文件，再把各自手里的文件分给读取进程。[PyTorch 2.8 数据加载文档](https://docs.pytorch.org/docs/2.8/data.html#multi-process-data-loading)

<!-- more -->

## 跟着样本 0 找到第二个读取者

先把两个角色分清。**rank** 是训练进程在组里的编号。这里有两个数据并行副本，编号为 0 和 1。**worker** 是一个训练进程通过 DataLoader 启动的读取进程。`num_workers=2` 表示每个 rank 各请两个读取者，整份作业一共有四个。两个 rank 下面都可以有自己的 worker 0。

假设清单按文件名排序，`shard-00.txt` 里只有数字 0，依此类推。rank 0 先领到 `[0, 2, 4, 6]`。当 `num_workers=0` 时，rank 0 自己遍历清单，只会打开一次 0 号文件。

换成两个 worker 后，rank 0 会从两个独立的迭代器取数据。我们写的 `IterableDataset`（按顺序逐条产出样本的数据集）告诉每个副本“打开清单上的每个文件”。于是两份清单的第一项都是 0。下面这张图只画 rank 0，箭头末端的数字是各 worker 实际交付的样本 ID。

```mermaid
flowchart TD
    R["rank 0 领到 0、2、4、6"]
    R --> A["每个副本遍历整份清单"]
    R --> B["先按 worker 分清单"]
    A --> A0["worker 0 读 0、2、4、6"]
    A --> A1["worker 1 读 0、2、4、6"]
    B --> B0["worker 0 读 0、4"]
    B --> B1["worker 1 读 2、6"]
```

源码里可以找到这个分岔。worker 启动时，PyTorch 把本地编号、worker 总数和数据集副本放进 `WorkerInfo`。负责取流式数据的代码随后执行 `iter(dataset)`，每次取样时推进自己的迭代器。PyTorch 负责把数据送回训练进程，应用定义的 `__iter__` 决定这个副本打开哪些文件。[worker 初始化](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/utils/data/_utils/worker.py#L267-L292) · [流式数据的取样代码](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/utils/data/_utils/fetch.py#L19-L43)

## 在打开文件之前分清单

两级分工都可以用 Python 切片表达。`items[start::step]` 表示从编号为 `start` 的位置起，每隔 `step` 个位置取一项。下面是实验脚本中的读取逻辑，`self.files` 是两个 rank 看到的同一份有序文件清单。

```python
def __iter__(self):
    files = self.files[self.rank::self.ranks]
    info = get_worker_info()
    if info is not None:
        files = files[info.id::info.num_workers]

    for path in files:
        with path.open() as stream:
            for line in stream:
                yield int(line)
```

第一次切片给 rank 0 留下 `[0, 2, 4, 6]`。第二次切片按这份短清单里的**位置**取数。worker 0 取位置 0 和 2，得到文件 0 和 4；worker 1 取位置 1 和 3，得到文件 2 和 6。没有子进程时，`get_worker_info()` 返回 `None`，训练进程自己读完第一次切片的结果。[get_worker_info 的定义](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/utils/data/_utils/worker.py#L101-L128)

为什么在 `open()` 之前切？如果两个 worker 都下载并解压同一批文件，最后才按样本 ID 过滤，模型可以收到正确的样本，存储端却可能已经服务了两份读取。对于能独立打开的归档分片，先分文件就能把重复的读取也一起去掉。单个不可切分的压缩流要单独考虑，给它多配一个 worker 并不会凭空多出一个独立起点。

## 两个 rank 跑一次，核对每个 ID

我在单机 CPU 上用 PyTorch 2.8.0 创建了 8 个真实文本文件，启动两个独立进程充当 rank。每个进程记录自己收到的 `(rank, worker, sample_id)`。实验只测输入链路，没有启动 GPU 或执行梯度同步。下表是实际输出；“交付条数”统计 DataLoader 产出的记录，与操作系统执行了几次物理读盘是两个指标。

| 设置 | 两个 rank 合计交付 | 不同 ID 数 | 每个 ID 出现次数 |
| --- | ---: | ---: | ---: |
| 各 rank 自己读（0 个 worker） | 8 | 8 | 1 |
| 各开 2 个 worker，只按 rank 分文件 | 16 | 8 | 2 |
| 各开 2 个 worker，再按 worker 分文件 | 8 | 8 | 1 |

第二行到第三行只改了 worker 内的那次切片。修好后，rank 1 的两个读取者分别交付了 `[1, 5]` 和 `[3, 7]`。把四份输出拼起来，0 到 7 恰好各占一个位置。只看“不同 ID 数”会错过这个故障，因为三次实验的这个数字都是 8。

脚本会创建临时目录、跑完三组对照，并逐个断言每个 ID 的出现次数。在装有 PyTorch 2.8.0 的环境中执行下面的命令即可复验。[下载完整实验脚本](/examples/iterable-shard-ownership.py)

```bash
python iterable-shard-ownership.py
```

## 回到集群，怎样验收一轮数据？

先拿一份已知的小清单做端到端检查。在训练进程**收到 batch 之后**记录样本 ID，而不只看 worker 打印的“已打开文件”。worker 可能提前读取下一批，训练进程也可能提前结束这一轮。对期望“每轮恰好一次”的作业，把收到的 ID 做成频次表，和清单逐个比较。比如 0 出现两次而 7 缺失时，记录总数仍可能正好是 8。

再核对编号属于哪个并行组。本文每个训练进程都是独立的数据并行副本。若框架要求同一张量并行组共享一个 batch，分清单时就要使用数据并行副本的编号和数量。也要先查训练框架有没有替数据源分过片，两层各自再切一次，可能跳过原本该读的文件。对于按索引读取的普通数据集，可以用 `DistributedSampler` 给不同 rank 分配索引；这里的自定义 `IterableDataset` 则自己决定迭代顺序。DDP 的梯度同步不会替它完成这项分工。[DDP 的输入约定](https://docs.pytorch.org/docs/2.8/generated/torch.nn.parallel.DistributedDataParallel.html) · [DataLoader 对流式数据集 sampler 的处理](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/utils/data/dataloader.py#L304-L354)

最后把“样本有没有重复”和“各 rank 能不能同时结束”分开验收。8 个文件各有唯一的读取者，只证明了归属正确。如果文件里的记录数差异很大，两个 rank 仍可能凑出不同数量的 batch。站内《最后一批数据，DDP 在等谁？》用双进程实验追到了少一批数据后阻塞的那次梯度同步；本文的频次表检查的是更早一步，进入训练循环的究竟是哪几条样本。[阅读 DDP 批次不齐实验](/2026/12/05/2026-12-05-pytorch-ddp-uneven-inputs/)

{% self_check ownership %}
