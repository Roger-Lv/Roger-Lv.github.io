---
title: "PyTorch 续训后，谁的随机数状态丢了？"
title_break_after: "，"
date: 2026-12-31 09:10:20
categories: AI Infra
tags: [PyTorch, Checkpoint, 分布式训练]
description: "两个进程各自保存了随机数状态，重启后却从同一列像素开始裁图。用六组 CPU 实验追踪 PyTorch DCP 的写入计划，看看调换字典顺序为什么会让两个 21 变成两个 47。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
stack_tables: true
mermaid: true
quizzes:
  owner:
    type: 理解检查 · 1 / 2
    question: 两个进程的随机数状态不同。保存时让编号最小的进程负责写入同名的普通张量，能让两边都接着原来的位置抽数吗？
    choices:
      - answer: 能，写入进程会自动把两份状态拼起来
        explanation: 选择谁来写不会改变张量的内容。拼出两行是 D 组在保存之前做的事。
      - answer: 不能，仍然只写入了一份本地状态
        correct: true
        explanation: C 组由 0 号写入。1 号再读同一个键，也只能拿到 0 号的那份状态。
      - answer: 能，加载器会按当前进程编号跳到相应位置
        explanation: 普通一维张量没有进程这一维，加载器不知道还应该有第二行。
  extra:
    type: 理解检查 · 2 / 2
    question: 两边取出的状态逐字节正确。续训后 1 号却从 87、79、88 开始抽，原本应该是 47、87、79、88。先查哪里？
    choices:
      - answer: 调换 step 和 rng 在字典里的顺序
        explanation: 状态已经正确读回，写入任务的分配顺序解释不了后续的错位。
      - answer: 把两个进程都重新设成种子 7
        explanation: 从种子 7 重新开始，本次实验里两边抽到的第一个数都会是 15。
      - answer: 查设回状态之后、裁图之前是否有人先抽了一次
        correct: true
        explanation: 后三个数依次提前了一位。F 组只在裁图前多抽一次，便复现了这个现象。可以在两处分别比较生成器状态。
---

在一次双进程的续训实验里，我把训练步数设为 410，让两个进程各自提交随机数状态。不停机时，0 号进程从第 21 列开始裁图，1 号从第 47 列开始裁。退出进程，读回刚才的检查点，两边却都从第 21 列开始裁。保存和加载全程没有报错。

**两个进程都把自己的状态放在了同一个 `rng` 键下。PyTorch 2.8 分布式检查点的默认规划器把这两个普通张量当作同一份数据的副本，只安排了一个进程写入。** 这次留下的是 0 号的状态，1 号的那份没有写进文件。

我只调换了字典里两个键的顺序，又跑了一遍。两个 21 变成了两个 47。

<!-- more -->

## 一、种子相同，进度不同

先把一张图简化成一行像素。整行宽 199，列号从 0 到 198。每次连续截取 100 列，起点最小是 0，最大是 99。我们用一次抽数决定从哪里开始裁。

```python
import torch

pixels = torch.arange(199)
x = torch.randint(0, 100, (1,)).item()
crop = pixels[x:x + 100]
```

训练进程在通信组里的编号叫 **rank**。实验里只有 0 号和 1 号。每个进程都有自己的随机数生成器（Random Number Generator，简称 RNG），负责按照一定的规则依次产生数字。把起始设置称为**种子**，把生成器运行到此刻、足以让它接着产生数字的内部信息称为**状态**。

为了让读者能直接数出两个进程走到了哪里，我让它们都从种子 7 开始。到保存时，0 号已经调用了两次上面的抽数操作，1 号调用了五次。可以想象有些图片已经裁好，只有剩下的图片需要临时决定起点。两次和五次是实验设定，下面的数字是实际运行结果。

![两个进程从种子 7 出发，0 号已用两个数，接下来裁取第 21 到 120 列。1 号已用五个数，接下来裁取第 47 到 146 列。](/figures/dcp-rng-state-crops.svg)

现在有三种不同的要求。

- **从头重来。** 两边重新设置种子 7，下一次都得到 15。
- **接着 0 号跑。** 跳过已经用过的 15 和 92，下一次得到 21。
- **接着 1 号跑。** 前五个数都用过了，下一次应该得到 47。

这里让两个进程用相同的种子，方便对照。实际训练如果需要彼此独立的随机序列，应当分别初始化。

程序不必从头重抽。调用 [`torch.get_rng_state()`](https://docs.pytorch.org/docs/2.8/generated/torch.get_rng_state.html) 就能取出当前进程默认的 CPU 随机数生成器状态。这台机器上，每份是一维的字节张量，长度都是 5,056，内容却不同。它也不等同于一个简单的调用计数。这里每次都用同一个函数抽一个整数，才方便用次数说明位置。

## 二、哪一份状态进了文件？

PyTorch 的 Distributed Checkpoint（DCP，分布式检查点）允许多个进程一起保存一份训练快照。先只交给它两样东西。`step` 记录共同完成的步数 410，`rng` 记录各自的随机数状态。下图可以逐步切换两次保存和读回的过程。

A 组里，两个进程都执行下面这段代码。`path` 是它们共同访问的新目录。

```python
import torch.distributed.checkpoint as dcp

state = torch.get_rng_state()
step = torch.tensor([410], dtype=torch.int64)
dcp.save({"rng": state, "step": step}, checkpoint_id=path)
```

保存进程退出后，启动两个新进程。先准备好接收数据的空间，再把读到的字节交给 [`torch.set_rng_state()`](https://docs.pytorch.org/docs/2.8/generated/torch.set_rng_state.html)。只把状态读进字典，生成器还不会自行切换。

```python
target = {
    "step": torch.empty(1, dtype=torch.int64),
    "rng": torch.empty_like(torch.get_rng_state()),
}
dcp.load(target, checkpoint_id=path)
torch.set_rng_state(target["rng"])
```

B 组只改保存时的字典顺序，写入另一个新目录。读回代码完全相同。

```python
dcp.save({"step": step, "rng": state}, checkpoint_id=other_path)
```

写入之前，DCP 会做一次分工，负责分工的组件叫规划器。我从默认规划器里取出了 `global_plan`。它是所有进程最终分到的写入任务清单。下表每个结果中的两个数字都按 0 号、1 号排列。

| 保存方式 | 0 号写入 | 1 号写入 | 重启后各自抽到 |
| --- | --- | --- | --- |
| A · 先放 `rng` | `rng` | `step` | 21、21 |
| B · 先放 `step` | `step` | `rng` | 47、47 |
| C · 沿用 B，重复项交给最小编号 | `step` 和 `rng` | 无 | 21、21 |

三组都读回了第 410 步。两边的 `step` 本来就相同，选谁写都行。**两边的 `rng` 各有用途，少写哪一份都会让一个进程接错位置。**

## 三、字节不同，DCP 为什么会去重？

想象两个人一起保存一张大表。一个人负责从第 0 行开始的上半张，另一个人负责从第 100 行开始的下半张。即便两人都把表叫作 `weight`，光看起点就知道这两段都得保留。

回到实验。两个进程都交出一个完整的一维普通张量，都叫 `rng`，也都从它的第 0 个元素开始写。写入计划里出现了两张一样的任务单。

```mermaid
flowchart TD
    W["同一张表的两段"] --> P["weight · 起点 0"]
    W --> Q["weight · 起点 100"]
    P --> U["起点不同，保留两项"]
    Q --> U
    U ~~~ R
    R["两份本地状态"] --> I["rng · 起点 0"]
    R --> J["rng · 起点 0"]
    I --> S["索引相同，只留一项"]
    J --> S
```

这个判断在读写文件之前就发生了。沿着 PyTorch 2.8.0 的源码，可以看到三个决定。

1. **写什么位置。** [普通张量的写入任务](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/planner_helpers.py#L205-L216)把每一维的起点都填成 0。用来区分任务的 [`MetadataIndex`](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/metadata.py#L152-L172)比较完整名称和起点。进程编号没有出现在里面。
2. **保留几份。** [默认规划器](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/default_planner.py#L129-L144)汇总本地任务后调用[去重函数](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/_dedup_save_plans.py#L24-L54)。它按这个索引分组，没去逐字节比较两个进程的内容。
3. **交给谁写。** 默认按[任务出现的顺序](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/default_planner.py#L518-L532)分工，优先选择目前分到的写入字节数更少的候选进程。B 组先分配 `step`，本次平局由 0 号先拿到这 8 字节。轮到 `rng` 时，1 号手里还是空的，于是它拿到了 5,056 字节的任务。A 组先分配 `rng`，结果正好反过来。

平局时谁先拿到任务，只是这次运行观察到的结果。C 组显式设置了 `DefaultSavePlanner(dedup_save_to_lowest_rank=True)`，它能指定重复项由最小编号的候选进程写，留下的仍然只有一份。另一个容易误用的参数 `dedup_replicated_tensors=False` 在这个版本里[已经不起作用](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/default_planner.py#L76-L90)。

[《恢复 12 个权重，为什么 PyTorch 解出了 24 个数？》](/2026/12/11/2026-12-11-pytorch-dcp-load-resharding/)讨论过两个读进程需要同一个分片时，加载器怎样重复解码。这里丢失的那份状态根本没写进快照。即使把磁盘上所有分片再读一遍，也找不回它。

## 四、怎样让两个进程都接着跑？

D 组保留 B 组的写入顺序，只改变 `rng` 代表的内容。让两个进程先交换各自的状态，按编号排成一张两行的表。第 0 行对应 0 号，第 1 行对应 1 号。现在双方交给 DCP 的表就真的相同了。

```mermaid
sequenceDiagram
    participant A as 0 号
    participant B as 1 号
    participant S as 检查点
    A->>B: 送出第 0 行
    B->>A: 送出第 1 行
    Note over A,B: 双方各有一张完整的表
    B->>S: 写一次，保留两行
    Note over A,B: 退出，启动两个新进程
    S->>A: 读全表，取第 0 行
    S->>B: 读全表，取第 1 行
```

图中把一次集体通信拆成两条箭头，表示数据的去向。实际代码里，所有进程共同调用一次 [`all_gather`](https://docs.pytorch.org/docs/2.8/distributed.html#torch.distributed.all_gather)，每个进程都收到全组的结果。实验用 Gloo 这个通信后端传递 CPU 张量，两个进程的状态长度相同。

```python
import torch.distributed as dist

state = torch.get_rng_state()
rows = [torch.empty_like(state) for _ in range(dist.get_world_size())]
dist.all_gather(rows, state)
dcp.save({"step": step, "rng": torch.stack(rows)}, checkpoint_id=path_d)
```

恢复时，每个进程都按同样的形状准备接收空间。在这个固定分工的实验里，进程编号也就是它要接手的行号。

```python
n = torch.get_rng_state().numel()
target = {
    "step": torch.empty(1, dtype=torch.int64),
    "rng": torch.empty((dist.get_world_size(), n), dtype=torch.uint8),
}
dcp.load(target, checkpoint_id=path_d)
torch.set_rng_state(target["rng"][dist.get_rank()].clone())
```

我又查看了快照的索引。B 和 D 都是 1 号写 `rng`，索引里也都只有一个数据块。区别在于 B 的形状是 `[5056]`，D 是 `[2, 5056]`。**同样只写一次，这次保住了两行。** 0 号恢复后截取第 21 到 120 列，1 号截取第 47 到 146 列，与不停机的结果分别一致。

直接让 0 号只读 `rng_0`、1 号只读 `rng_1` 有个隐患。[DCP 的加载接口](https://docs.pytorch.org/docs/2.8/distributed.checkpoint.html#torch.distributed.checkpoint.state_dict_loader.load)要求各进程提供相同的键集合。两行表让两个进程都加载 `step` 和 `rng`，取哪一行留给应用决定。

## 五、状态正确，裁图还会错吗？

会。假设在恢复状态后、真正裁图前，调试代码先调用了一次随机函数。即使把那次结果丢掉，生成器也已经往前走了。

我用同一份 D 组检查点又做了两个对照。E 组改用种子 7 重新开始，F 组先设回正确的状态，再额外抽一次。表里记录的是随后准备拿来裁图的四个起点，单位为像素列号。

| 做法 | 0 号连续四次 | 1 号连续四次 |
| --- | --- | --- |
| 不停机 | 21、86、83、47 | 47、87、79、88 |
| D · 按行恢复 | 21、86、83、47 | 47、87、79、88 |
| E · 重新播种 | 15、92、21、86 | 15、92、21、86 |
| F · 恢复后多抽一次 | 86、83、47、87 | 87、79、88、61 |

对照不停机的结果，F 组有个很显眼的规律。原来 1 号的第二个数是 87，现在它成了第一个，后面的 79 和 88 也一起提前了。此时我会在两个地方取状态，一处紧跟 `set_rng_state`，另一处贴着裁图操作。前者正确、后者变化，就把中间的调用逐个查过去。

实际排查时，有一个地方容易漏掉。创建多进程 DataLoader 的迭代器时，PyTorch 要为工作进程生成基础种子。如果没有另给一个生成器，这一步会[消耗主进程的随机数](https://docs.pytorch.org/docs/2.8/data.html#randomness-in-multi-process-data-loading)。因此要对照两条执行路径，看恢复时是否额外创建了一次迭代器。F 组用一次显式抽数演示错位，具体偏移量不能直接套给 DataLoader。

[《恢复训练后，第 9 条样本怎么变成了第 25 条？》](/2026/12/16/2026-12-16-pytorch-dataloader-prefetch-resume/)追的是数据读取位置。即使这次成功找回了第 9 张图片，还得确认送进模型的是它的哪一块。

## 六、把这项检查放进训练平台

[下载六组实验脚本](/examples/dcp-rng-state.py)。我在 macOS arm64、Python 3.12.11、PyTorch 2.8.0 上运行，用 Gloo 连接本机两个 CPU 进程。脚本会创建临时目录，让第一对进程保存后退出，再启动第二对进程加载。抽数、写盘、重启、切取模拟像素和比对都实际执行了。第 410 步是人为设定的标记，没有训练图像模型。

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install torch==2.8.0
.venv/bin/python dcp-rng-state.py
```

脚本单独留了一份供测试对照的状态，恢复进程不会用它初始化生成器。最后按进程编号比较裁图前的全部状态字节，再核对后面四次抽数和第一幅裁剪结果。两个进程偶尔抽到同一个数很正常，单看两个 21 不能判定恢复失败。下面摘出 A、B、D 三组的前两项输出。`same` 表示该进程的状态字节是否与不停机时完全一致，`next` 是接下来的第一个数。

```text
A same=[True, False] next=[21, 21]
B same=[False, True] next=[47, 47]
D same=[True, True] next=[21, 47]
```

把实验搬进实际作业，我会先确认三个条件。

**谁在抽数？** 本文用的是训练主进程的 CPU 生成器。如果裁图在 DataLoader 的工作进程里执行，主进程的状态覆盖不到它。GPU 上的随机操作还要看对应设备的 [CUDA 状态读取](https://docs.pytorch.org/docs/2.8/generated/torch.cuda.get_rng_state.html)和[恢复接口](https://docs.pytorch.org/docs/2.8/generated/torch.cuda.set_rng_state.html)。独立的生成器、Python 和 NumPy 也要按实际调用分别检查。[PyTorch 可复现性说明](https://docs.pytorch.org/docs/2.8/notes/randomness.html)

**重启后谁接手原来的工作？** 本例进程总数和数据分工都没变。[弹性启动器可能重新分配 rank](https://docs.pytorch.org/docs/2.8/elastic/run.html#important-notices)。如果原来 1 号的数据流改由新 0 号处理，应先按数据流身份找到旧行。若工作已重新切分，要求每个样本仍裁到同一处，可以考虑从训练轮次、稳定的样本编号和本轮出现次数生成该次变换的种子。

**这张表要有多大？** 按本机的 5,056 字节推算，8,192 个进程拼起来，一张表约 39.5 MiB。每个进程都收齐，`stack` 还会再分配一张表。这是内存量推算，没有在这个规模跑通信。若要保存的是大块数据缓存，可以按稳定的分片编号分别写入，把各片位置和版本汇总到同一份清单，再[验证整份快照能否恢复](/2026/12/04/2026-12-04-pytorch-dcp-checkpoint-commit/)。

最后，我会用下一次裁图来验收。固定输入和运行环境，让每条数据流从保存点继续跑一次，再从检查点重跑一次。对 1 号来说，两次都读到第 410 步只是开头，两次都取到第 47 到 146 列，才验证了这一步。

## 七、理解检查

{% self_check owner %}
{% self_check extra %}
