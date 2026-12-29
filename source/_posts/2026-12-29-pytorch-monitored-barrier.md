---
title: "PyTorch 训练超时，先查 rank 2 还是 3？"
title_break_after: "，"
date: 2026-12-29 10:14:00
categories: AI Infra
tags: [PyTorch, 分布式训练, 故障排查]
description: "四个进程都已建连，只让 rank 3 停在取数据这一步。用六组 PyTorch Gloo 实验，看懂 monitored_barrier 如何报告超时，以及怎样挪动检查位置，区分谁在等数据、谁在等队友。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
stack_tables: true
mermaid: true
quizzes:
  cause:
    type: 理解检查 · 1 / 2
    question: 把第二组的读者改成 rank 2。它取不到数据，rank 3 已经进入广播。四个人约在广播后集合，收集全部超时，谁会出现在名单里？
    choices:
      - answer: 只有 rank 2
        explanation: rank 2 确实没到。rank 3 也必须先等广播返回，才能执行下一行。
      - answer: rank 2 和 rank 3
        correct: true
        explanation: 这就是实验 E。两个人都没到集合点，一个在等输入，另一个在等广播。
      - answer: 只有 rank 3
        explanation: rank 3 进入了广播。负责提供数据的 rank 2 还停在更早的一步。
  meaning:
    type: 理解检查 · 2 / 2
    question: 四个进程都通过了广播前的检查，下一行广播还是卡住了。现在能确定什么？
    choices:
      - answer: 四个进程已经收到了同一份输入
        explanation: 这个检查发生在广播开始之前。接收方的缓冲区可能还是初始值。
      - answer: GPU 之间的网络肯定正常
        explanation: 检查使用的是 Gloo 的主机通信。GPU 作业后面的 NCCL 操作可能使用另一组设备和连接。
      - answer: 四个进程都参加并完成了这次主机端同步
        correct: true
        explanation: 这缩小了排查范围。接下来还要看每个进程进入广播时使用的组、源进程和张量信息。
---

四个进程一起训练，下一批数据迟迟没有送进模型。翻到第一条超时日志，里面写着 `Rank 2 failed to pass monitoredBarrier`。找到 2 号进程，它停在接收数据的那一行。该先查 2 号进程所在节点的网卡吗？

**这次应该先看 3 号进程。** 它负责读数据，再把数据发给 2 号。3 号没读完，2 号就收不到。两个进程都赶不上后面的集合，日志却先写出了 2 号的名字。

怎么从一条报错查到前面那个还没读完的进程？我们在同一段程序里移动一行检查代码，看看超时名单怎么变。

<!-- more -->

## 一、谁负责读，谁负责收？

把参加训练的进程依次编为 0、1、2、3。这个编号叫 **rank**。四个进程分成两组，每组只让一个进程读取输入，另一个进程接收副本。

用两个只有一个数字的小文件代替两批训练数据。第一组由 0 号读出 7，第二组由 3 号读出 14。组内调用一次 `broadcast`，也就是广播。提供数据的进程和接收数据的进程都要调用它。

```mermaid
%%{init: {"flowchart":{"diagramPadding":7,"nodeSpacing":24,"padding":9}}}%%
flowchart TB
    A["a.txt · 7"] --> B["0 号读到 7"]
    D["b.txt · 14"] --> E["3 号读到 14"]
    B -->|组内广播| C["0、1 号各有 7"]
    E -->|组内广播| F["2、3 号各有 14"]
    C --> G["四个进程集合"]
    F --> G
```

以第二组为例，2 号先准备一个值为 −1 的整数张量，给收到的数留位置。3 号把自己的张量填成 14。两个进程执行同一行代码。

```python
dist.broadcast(value, src=3, group=pair_b)
```

`pair_b` 指定参加广播的进程是 2 号和 3 号。`src=3` 用的是全局编号。正常返回后，2 号张量里的 −1 就变成了 14。按全局编号依次查看，四个值是 `[7, 7, 14, 14]`。[PyTorch 2.8.0 的广播参数](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/distributed_c10d.py#L2785-L2811)

之前的[两个进程怎样建立连接](/2026/12/07/2026-12-07-pytorch-gloo-store-and-peers/)讲过，能连到会合端口，还要检查进程之间传数据的连接。这次先让所有进程建好组，再通过一次全员同步。故障从下一批输入开始。

## 二、3 号还没读完，2 号停在哪里？

先把集合点放在广播之后。0 号和 1 号很快完成了自己的广播。2 号也执行了广播那一行，但它要等 3 号把 14 发过来，才能往下走。

要求组内所有进程到齐才能继续的同步操作叫**屏障**。PyTorch 提供了一个方便排查卡顿的版本 `monitored_barrier`。下面是每个进程都会执行的两步，`src` 和 `pair` 根据所在组选择。

```python
dist.broadcast(value, src=src, group=pair)
dist.monitored_barrier(timeout=timedelta(seconds=2))
```

注意两个调用的参加者。第一行只需要同组的两个人。第二行省略了 `group`，使用本实验由四个进程组成的默认组。只要有一组停住，已经拿到 7 的两个人也要等。

这时如果只看 2 号的调用栈，会看到它停在通信函数里。再找 3 号的日志，能看到它打印了「开始取数据」，却一直没有打印「准备广播」。**发送方还没有进入广播，接收方已经在等了。**

## 三、为什么日志先写了 2 号？

先看正常情况下这四个进程如何集合。实验用的是 Gloo，PyTorch 用它让几个 CPU 进程通信。0 号负责收齐其他三个进程发来的消息，然后逐一回复。图里每个箭头都属于这次检查，前面那两个数字已经传完了。

```mermaid
%%{init: {"sequence":{"actorMargin":20,"width":56,"height":36,"diagramMarginX":6,"actorFontSize":14,"messageFontSize":13,"messageMargin":24}}}%%
sequenceDiagram
    participant A as 0 号
    participant B as 1 号
    participant C as 2 号
    participant D as 3 号
    B->>A: 已到
    C->>A: 已到
    D->>A: 已到
    Note over A,D: 0 号收齐三条消息
    A-->>B: 继续
    A-->>C: 继续
    A-->>D: 继续
```

回到故障现场。0 号能收到 1 号发来的消息。2 号在等广播，3 号在等输入，两个人都没走到发消息的那一行。

PyTorch 2.8.0 的 Gloo 实现里，0 号先为其他进程分别提交接收请求，再按编号顺序检查这些请求。先检查 1 号，成功。再检查 2 号，等到超时。默认的 `wait_all_ranks=False` 遇到第一个失败就抛出异常。这个顺序足以解释为什么日志先写了 2 号。[0 号如何提交接收请求并检查结果](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/ProcessGroupGloo.cpp#L2487-L2534)

重新跑一轮，给这次检查加上一个参数，让 0 号继续检查剩下的请求。

```python
dist.monitored_barrier(
    timeout=timedelta(seconds=2),
    wait_all_ranks=True,
)
```

这次 0 号汇总出的名单里多了 3 号。

```text
[Rank 0]: Ranks 2, 3 failed to pass monitoredBarrier in 2000 ms
```

1 号也可能报错。它已经向 0 号报到，却迟迟收不到「继续」的回复。看到它提示 `successfully reached monitoredBarrier`，就去找同一轮 0 号的日志。[其他进程等待回复的逻辑](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/ProcessGroupGloo.cpp#L2465-L2486) · [汇总名单和回复的条件](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/ProcessGroupGloo.cpp#L2536-L2572)

## 四、把集合点往前挪一行

现在知道 2 号和 3 号都没到。要分清谁在等谁，可以让四个进程重新跑一次。保留相同的输入和故障，只把集合点挪到**读完文件之后、开始广播之前**。

```python
if rank == src:
    value[0] = read_one_number()

# 四个进程都执行，接收方可以直接走到这里
dist.monitored_barrier(
    timeout=timedelta(seconds=2),
    wait_all_ranks=True,
)
dist.broadcast(value, src=src, group=pair)
```

2 号不用读文件。原来它的第一件事是进入广播等 3 号，现在它的第一件事是向 0 号报到。于是名单只剩下 3 号。

这里有个容易忽略的细节。前移检查以后，第一组的广播也还没发生。0 号读到了 7，1 号的张量仍然是 −1。**插入一次全员同步，程序原本可以并行推进的部分也会互相等待。** 所以我把两种位置分开复现，每轮只留一个诊断点。

把第二组的分工对调，让 2 号负责读，3 号负责收。继续让读文件的那个进程等输入。下面是六次独立运行的结果。

| 实验 | 第二组输入 | 集合位置 | 0 号怎样检查 | 0 号报告的编号 |
| --- | --- | --- | --- | --- |
| A | 3 号正常读 | 广播后 | 收集全部 | 全部通过 |
| B | 3 号等输入 | 广播后 | 首次失败就返回 | 2 |
| C | 3 号等输入 | 广播后 | 收集全部 | 2、3 |
| D | 3 号等输入 | 广播前 | 收集全部 | 3 |
| E | 2 号等输入 | 广播后 | 收集全部 | 2、3 |
| F | 2 号等输入 | 广播前 | 收集全部 | 2 |

把 C 和 E 两行单独拿出来，连超时名单的顺序都一样。可这两次要找的读数据进程恰好相反。再看 D 和 F，集合点前移后，名单才跟着读数据的进程变了。

## 五、设了两秒，为什么等了四秒？

实验 C 的报错明明写着 `2000 ms`。我在 0 号进程里，从调用 `monitored_barrier` 前开始计时，捕获异常时停表，记下了 **4013.2 毫秒**。

![同一台机器单次实测。0 号等待诊断结果的时间，实验 B 为 2011.3 毫秒，C 为 4013.2 毫秒，D 为 2011.3 毫秒。](/figures/gloo-rank0-wait.svg)

0 号一开始就把接收请求都提交给了 Gloo。这里要区分「提交接收请求」和「等待这个请求给出结果」。

- **B** 在 2 号这里等了约两秒，第一次失败就结束。
- **C** 在 2 号这里等了约两秒，再检查 3 号时，3 号仍然没有消息，又等了约两秒。
- **D** 中，2 号已经报到，只在 3 号这里等了约两秒。

这个区别来自 2.8.0 的 `getRemainingTime`。默认模式会减去已经用掉的时间。开启收集全部失败的选项后，每次等待都可以用完整的超时时间。[等待时长的计算](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/ProcessGroupGloo.cpp#L47-L62) · [检查循环中的调用位置](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/ProcessGroupGloo.cpp#L2498-L2529)

如果 3 号的消息在等待 2 号期间就到了，轮到它时可以直接取结果。连接提前断开也可能更早返回。因此，不能拿失败人数乘两秒来预测总耗时。

这组数字是一次实测。第二次独立运行时，B、C、D 分别用了 2011.2、4015.5 和 2011.1 毫秒。实验用的是 macOS 上的 Python 3.12.11 和 PyTorch 2.8.0，四个 CPU 进程通过本机回环接口通信。图里只计 0 号这一次调用。建组、其他进程退出和下一轮启动都没有算进去。

## 六、怎样自己复现这次卡顿？

下载[四进程实验脚本](/examples/gloo-missing-ranks.py)，在装有 PyTorch 2.8.0 且支持 Gloo 的环境里执行。脚本会自行启动进程，创建临时文件，逐组检查结果。

```bash
python gloo-missing-ranks.py
```

为了让每次都能看到同一处等待，脚本给第二组的读者加了一个开关。它进入读取阶段后，先等开关放行，再真正读本地文件。0 号捕获超时，先记下四个进程各自最后进入的阶段，再打开开关让实验收尾。**输入延迟由脚本人为制造，广播、超时和名单都来自实际运行。** 这次没有测共享存储、跨机网络或 GPU。

下面节选 C、D 的输出。字母后面四列按 0 到 3 的顺序排列。`probe` 表示进入检查，`broadcast` 表示进入广播，`read` 表示正在取输入。

```text
C probe probe broadcast read
D probe probe probe     read
```

A 会核对四个数。B 到 F 故意触发超时，终端会出现 Gloo 的错误日志。脚本逐轮断言 0 号报告的名单和四列状态。每轮重新创建进程组，前一轮失败后不会拿同一个组继续训练。脚本给进程组设置了 8 秒超时。其他进程等不到回复时，可能比 0 号更晚退出。

## 七、放回训练集群，接下来查什么？

遇到类似的停顿，我会先把同一次作业尝试、同一步的日志排在一起。每条日志里带上全局 rank、所在节点、通信组成员和广播源。在读数据前后、广播前后各留一条记录，保留样本批次或分片编号。

| 现场记录 | 接下来核对 |
| --- | --- |
| 2 号进入广播，3 号只有读取开始 | 沿 3 号的分片编号查读取请求、重试和解码进度 |
| 2、3 号都打印了广播开始 | 对照两端实际使用的组、调用次序、源编号、张量元素数和类型，再查对应的通信路径 |
| 1 号已经报到，等不到回复 | 查同一轮 0 号的汇总日志，确认 0 号有没有退出 |
| 0 号连进入检查的记录都没有 | 先看 0 号的上一条记录和进程状态，此时可能根本没有人能汇总名单 |

实际日志只能证明哪些消息被观察到了。进程即使执行了检查，也可能因连接故障没把消息送到 0 号。诊断时要把两侧日志对上，再判断下一步查输入还是查通信。

如果训练用的是负责 GPU 通信的 NCCL，PyTorch 2.8 的 `monitored_barrier` 需要另外一个 Gloo 组。可以在初始化时让所有进程按同一顺序创建一次诊断组，再在约好的同一个训练步调用检查。

```python
# 默认训练组已初始化。所有进程在初始化阶段执行一次
debug_group = dist.new_group(backend="gloo")

# 在需要复现的那一步，组内所有进程按同一顺序执行
dist.monitored_barrier(
    group=debug_group,
    timeout=timedelta(seconds=30),
    wait_all_ranks=True,
)
```

这里的 30 秒是示意值。先确认各节点的 Gloo 连接可用，再结合正常批次的等待情况选择超时。通过这次检查，只说明主机上的进程完成了这次同步。GPU 上一次异步计算是否完成、接下来的 NCCL 广播能否成功，还要分别验证。[PyTorch 的主机端同步与超时设置](https://docs.pytorch.org/docs/2.8/distributed.html#torch.distributed.monitored_barrier) · [创建进程组的顺序要求](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/distributed_c10d.py#L5177-L5199)

回头看开头那条报错，最有用的线索是 2 号那行广播里的 `src=3`。顺着这个编号，才找到了还没拿到 14 的进程。

## 八、换个条件试试

{% self_check cause %}
{% self_check meaning %}
