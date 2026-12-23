---
title: "4 MiB 的权重拆成四片，为什么存出了 16 MiB？"
date: 2026-12-23 10:32:00
categories: AI Infra
tags: [PyTorch, Checkpoint, 分布式存储]
description: "每片只有 1 MiB，单独保存却带上了另外三片。用同一块权重实测 torch.save、contiguous、clone 和 PyTorch DCP 的写入量，再看怎样保留共享关系。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  contiguous:
    type: 理解检查 · 1 / 2
    question: 第 0 行的偏移量为 0，数据也连续。只把 w[0] 交给一次 torch.save，这条数据记录有多大？
    choices:
      - answer: 1 MiB，因为这行从最开头读
        explanation: 起点为 0 只能说明前面没有要跳过的元素。后面三行仍在同一块底层存储里。
      - answer: 4 MiB，因为这行还引用整块存储
        correct: true
        explanation: 四行的偏移量各不相同，引用的底层存储大小却相同。单独保存哪一行都会写入 4 MiB 数据。
      - answer: 16 MiB，因为权重被分成了四行
        explanation: 这里只调用了一次保存。分别把四行交给四次保存，才会累计到 16 MiB。
  overlap:
    type: 理解检查 · 2 / 2
    question: 只想留下第 0 行和它的前 5 个数。恢复后改写整行的第一个数，短张量也必须跟着变。哪种保存方式既满足要求，又能把数据记录缩到 1 MiB？
    choices:
      - answer: 分别复制整行和前 5 个数，一起保存
        explanation: 两份副本各自有一块存储。初值相同，后续修改却无法传递。
      - answer: 直接把 w[0] 和 w[0, :5] 放在一起保存
        explanation: 两者仍能共享，但都引用最初的 4 MiB 存储，还会多带上三行。
      - answer: 先复制第 0 行，再从副本切出前 5 个数，一起保存
        correct: true
        explanation: 新的底层存储只有一行。短张量引用这一行的开头，同一次保存只写一份数据，恢复后两者仍共享那 5 个数。
---

训练结束后，你准备把一张权重表分给四个推理进程。导出脚本很简单，每行存一个文件，进程启动时各读一行。原表只有 4 MiB，拆开后每个文件居然都有 4 MiB 多一点。把四个文件读回来拼在一起，所有数值又都对得上。

**切下一行时，PyTorch 仍让它引用整张表的内存。分别调用四次 `torch.save`，每次都会把这块内存完整保存一遍。** 最终每个进程只看到自己那一行，文件里却装着四行。

这个现象用一台电脑就能复现。我们把模型缩小到四行，看看多出来的 12 MiB 究竟写在了哪里。

<!-- more -->

[上次做检查点恢复实验](/2026/12/11/2026-12-11-pytorch-dcp-load-resharding/)时，两个进程保存、三个进程恢复，分片边界变了，同一条记录被重复读出。这次还没有启动恢复进程，文件就已经变大了。两次实验查的是读写两端不同的环节。

## 先给每个文件算一笔账

训练中途保存下来、供以后恢复的状态叫作 Checkpoint（检查点）。这次只取其中一张权重表，模拟把它拆成四个能独立加载的文件。先运行这几行。

```python
import torch

w = torch.arange(4 * 262144, dtype=torch.float32).reshape(4, 262144)
for i in range(4):
    torch.save(w[i], f"row-{i}.pt")
```

`float32` 的每个数占 4 字节。一行有 262,144 个数，正好是 1,048,576 字节，也就是 1 MiB。四行一共 4 MiB。

拿第 2 号文件看。编号从 0 开始，所以它装的应该是第三行。PyTorch 默认把这些数据放进一个 ZIP 归档。用 Python 自带的 `zipfile` 就能看里面每一项有多大。

```python
from zipfile import ZipFile

with ZipFile("row-2.pt") as z:
    for item in z.infolist():
        print(item.filename, item.file_size)
```

在 PyTorch 2.8.0 上，我看到一条记录就占了整张表的大小。

```text
row-2/data/0 4194304
```

`data/0` 是这个归档里第一块张量数据的编号，跟权重表的行号无关。光这一条就有 4,194,304 字节。即使把文件头、对齐填充和描述信息全去掉，多出来的三行依然在里面。[PyTorch 2.8 的归档格式](https://docs.pytorch.org/docs/2.8/notes/serialization.html#serialized-file-format-for-torch-save)

## 单独保存第 2 行，为什么连第 0 行也写了进去？

把四行连续排在内存里。PyTorch 把真正存放这些字节的那块空间叫作 **storage（底层存储）**。取出 `w[2]` 时，只需记住从哪里开始、取多少个数、相邻两个数隔多远，就能在原来的内存里读出这一行。这样得到的张量叫作**视图**。

可以直接问这个张量三个问题。

```python
row = w[2]
print(row.numel() * row.element_size())  # 1048576，能看到多少字节
print(row.storage_offset())              # 524288，开头跳过多少个元素
print(row.untyped_storage().nbytes())    # 4194304，底层一共有多少字节
```

第二行输出的单位容易读错。跳过 524,288 个数，每个数 4 字节，所以起点在整块内存的 2 MiB 处。从这里向后看 1 MiB，就得到了我们要的那一行。

保存时，PyTorch 把“怎么看这块内存”和“这块内存里的字节”分开记录。恢复时，它先拿回底层存储，再根据偏移量、形状和步长重建视图。这就解释了为什么加载后的形状完全正确，数据记录却大了四倍。[张量视图](https://docs.pytorch.org/docs/2.8/tensor_view.html) · [保存与恢复视图](https://docs.pytorch.org/docs/2.8/notes/serialization.html#saving-and-loading-tensors-preserves-views)

有人会先加一句 `row.contiguous()`。这个方法保证张量的内存布局符合指定的连续格式。我们的每一行本来就是连续的，因此下面两个判断都成立。

```python
assert row.is_contiguous()
assert row.contiguous() is row
```

它连张量对象都没有换，底层当然还是那 4 MiB。[`Tensor.contiguous` 的返回规则](https://docs.pytorch.org/docs/2.8/generated/torch.Tensor.contiguous.html)

{% self_check contiguous %}

## 只改保存那一行，结果会怎样？

同一份 `w`，同样四行。前三组各写四个文件，最后一组把四行放进列表，一次写完。每组都重新加载，按行拼回原表，逐元素比较。

<div role="group" aria-label="四种保存方法的张量数据记录总量，实测，单位 MiB" style="margin:1.6rem 0;padding:1.1rem 0;border-block:1px solid var(--site-rule);font-size:.95rem;line-height:1.5;font-variant-numeric:tabular-nums">
<strong>四行合计写入的张量数据 · MiB</strong>
<div style="display:grid;grid-template-columns:max-content minmax(0,1fr) 2.5ch;gap:.8rem .85rem;align-items:center;margin:1.15rem 0;text-align:right">
<span>逐行保存</span><span style="background:#508c84;height:1rem;width:100%"></span><b>16</b>
<span>逐行 contiguous</span><span style="background:#508c84;height:1rem;width:100%"></span><b>16</b>
<span>逐行 clone</span><span style="background:#508c84;height:1rem;width:25%"></span><b>4</b>
<span>四行一起保存</span><span style="background:#508c84;height:1rem;width:25%"></span><b>4</b>
</div>
<small>本机 CPU 实测。只加总各归档中 data/数字 记录的字节数，不计文件头与元数据。</small>
</div>

| 传给 `torch.save` 的内容 | 调用次数 | 数据记录数 | 文件合计大小（字节） |
| --- | ---: | ---: | ---: |
| 分别传 `w[i]` | 4 | 4 | 16,783,212 |
| 分别传 `w[i].contiguous()` | 4 | 4 | 16,783,212 |
| 分别传 `w[i].clone()` | 4 | 4 | 4,200,300 |
| 一次传 `[w[i] for i in range(4)]` | 1 | 1 | 4,195,988 |

表里的文件大小包含归档开销，文件名和版本也会影响尾数。图和表都没有测量磁盘实际写入量、网络流量或保存耗时。

最后两组都是 4 MiB，原因却不同。

**逐行复制**时，`clone()` 给这一行分配独立空间。第 2 行在新空间里从头开始，重新加载后偏移量也变成 0。每个文件装 1 MiB，保留了四个进程各读一份文件的能力。[`torch.clone` 文档](https://docs.pytorch.org/docs/2.8/generated/torch.clone.html)

**一起保存**时，四行仍引用同一块内存。PyTorch 在这一次保存里给底层存储编号，遇到后面三行就复用这个编号。最后只写一条 4 MiB 的数据记录，再写下四种取法。我把它们读回来，第 2 行的偏移量还是 524,288。

这里可以做一个更严格的对照。只打开**一个**文件，连续调用**四次** `torch.save`，并记下每次写完后文件里的位置。

```text
0 → 4,195,881 → 8,391,762 → 12,587,643 → 16,783,524 字节
```

文件只剩一个，数据还是写了四遍。每次进入 [`_save`](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/serialization.py#L1143-L1201)，都会新建一张存储编号表。写入时，程序遍历本次登记的存储，按 [`storage.nbytes()`](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/serialization.py#L1234-L1268) 取长度。把文件一直开着，无法让四次调用共用这张表。

这组实验把四个归档串在了一起。脚本保存了上面的边界，读取时每次只把一段交给 `torch.load`。如果需要一个可以直接加载的普通 `.pt` 文件，用上一组的列表写法就够了。

## 换成 PyTorch DCP，还会写出四份整表吗？

训练框架经常把写文件的工作交给 PyTorch Distributed Checkpoint，简称 DCP。它会把要保存的内容拆成写入任务。[前一篇跟过一次写入任务从哪里来](/2026/12/04/2026-12-04-pytorch-dcp-save-load-source/)。这里继续追一步，看看文件写入器最终把多大的一块内存交给 `torch.save`。

```mermaid
flowchart TD
    A["第 2 行 · 可见 1 MiB"] --> B["直接保存视图"]
    A --> C["DCP 串行 CPU 路径"]
    B --> D["原存储 · 4 MiB"]
    C --> E["发现底层比这一行大"]
    E --> F["复制这一行 · 1 MiB"]
    D --> G["数据记录 · 4 MiB"]
    F --> H["数据记录 · 1 MiB"]
```

我把四个视图分别命名为 `row_0` 到 `row_3`，交给同一个文件系统写入器。下面这段在一个新建的空目录中运行，沿用前面的 `w`。

```python
import torch.distributed.checkpoint as dcp

state = {f"row_{i}": w[i] for i in range(4)}
meta = dcp.save(state, storage_writer=dcp.FileSystemWriter("dcp"), no_dist=True)
print(sorted(x.length for x in meta.storage_data.values()))
```

数据文件 `__0_0.distcp` 共 **4,200,612 字节**，由四段各 1,050,153 字节的记录组成。另有一个单独的 `.metadata` 索引。脚本按索引切开这四段，检查出每段里面真正的张量数据都是 **1,048,576 字节**，再用 DCP 加载并逐行比对，全部相同。

为什么它能省下来？看 PyTorch 2.8.0 的 [CPU 加载器选择](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L379-L408)。这次在 CPU 上走到 [`_SerialCpuLoader.values`](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L116-L136)。它发现底层存储的元素数和当前张量的元素数不同，就先复制这一行。等到[写入器调用 `torch.save`](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L315-L343)，手里已经只有 1 MiB。

这里用 `no_dist=True` 隔离写入器的行为，四行都是普通 CPU 张量。多机任务还要看每个进程实际持有什么张量、写计划给了谁、使用哪种后端。如果某个进程拿到的本来就是独立的 1 MiB 分片，就没有另外三行可以跟着它写出去。[DCP 保存接口](https://docs.pytorch.org/docs/2.8/distributed.checkpoint.html#torch.distributed.checkpoint.state_dict_saver.save)

## 能给所有分片都加上 clone 吗？

先做一个只改一个数的实验。从同一张表里取第 0 行，再取这一行开头的 5 个数。把它们一起保存、加载，再把整行的第一个数从 0 改成 −1。短张量里的第一个数会跟着变吗？

| 保存前怎么准备 | 重新加载后修改整行 | 再读短张量的第一个数（实测） |
| --- | --- | ---: |
| 直接保存两个视图 | `row[0] = -1` | −1 |
| 分别复制两个视图 | `row[0] = -1` | 0 |

两组加载时都能通过数值检查。只有真的改动一次，才看得出第二组失去了共享关系。假如恢复代码依赖这两个张量互相可见，一律复制就改变了程序行为。

{% self_check overlap %}

## 在自己的导出脚本里怎么查？

我会先挑一个异常大的文件，顺着三个位置对账。

1. **切片之后**，同时打印 `numel() * element_size()` 和 `untyped_storage().nbytes()`。前者估算这一片的逻辑字节数，后者告诉你背后有多大一块存储。对本文的稠密浮点张量，两个数字相差四倍。
2. **写入之前**，数清楚有几次保存，共享关系需要保留到哪里。四个进程必须独立取文件时，可以在导出端逐片复制、写完就释放，避免把全部副本同时留在内存里。如果需要共同恢复多个视图，就考虑在一次调用中保存它们。
3. **加载之后**，把各片拼回去核对数值。对需要共享的部分，再像上面那样做一次受控修改，检查另一边能不能看到。用测试副本做这一步，别直接修改训练中的权重。

[下载完整实验脚本](/examples/checkpoint-view-storage.py)。实测环境为 macOS、Python 3.12.11、PyTorch 2.8.0，使用 CPU。脚本在临时目录里完成写入和读回，不需要模型文件。准备好 Python 3.12 后运行以下命令。

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install torch==2.8.0 numpy
.venv/bin/python checkpoint-view-storage.py
```

看到 `all checks passed`，说明四组导出、单文件多次写入、DCP 读回和共享关系实验都通过了。

回到开头的四个推理进程。假设每个进程只需要一行，并且不依赖行与行之间的共享关系，我会保留四个文件，在导出时把每一行单独复制出来。最后的验收条件很具体，**只读 `row-2.pt`，能还原第 2 行，归档里也确实只装了这一行。**
