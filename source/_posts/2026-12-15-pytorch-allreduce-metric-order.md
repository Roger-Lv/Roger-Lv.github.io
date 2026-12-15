---
title: "两次 AllReduce 都成功了，数学题怎么多答对了 3 道？"
date: 2026-12-15 09:03:00
categories: AI Infra
tags: [PyTorch, 分布式训练]
description: "同一份评测，数学题从答对 9 道变成 12 道，总分却一分没变。用两个 Gloo 进程复现指标错配，看看 PyTorch 的 DETAIL 检查能发现什么。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  swapped:
    type: 理解检查 · 1 / 2
    question: 保留错序的两个字典，把两次求和之间的等待时间拉长，能让数学题重新得到 9 吗？
    choices:
      - answer: 能，等两边都算完再发就行
        explanation: 四个计数在实验开始前就已经确定。等待再久，第一次提交的仍然是数学 8 和代码 4。
      - answer: 不能，要让同一次求和的两边都提交数学题计数
        correct: true
        explanation: 两边先提交数学 8 和数学 1，第一次才会得到 9。早到或晚到不会给张量补上科目名。
  missing:
    type: 理解检查 · 2 / 2
    question: 两边约好按数学、代码的顺序汇总答对数。rank 1 本轮确实没分到数学题，只答对了 4 道代码题，该提交什么？
    choices:
      - answer: 只提交一个数 4
        explanation: 另一边提交两列。删掉空列会改变张量形状，也会让代码题占据数学题的位置。
      - answer: 提交两列，第一列填 4，第二列填 0
        explanation: 形状已经相同，但第一列代表数学。这样又会把 4 道代码题算进数学。
      - answer: 提交两列，第一列填 0，第二列填 4
        correct: true
        explanation: 对答对数求和时，零表示这一边没有贡献。若还要计算正确率，对应的数学题总数也应贡献零。
---

同一个模型，同一批题。单进程评测时，数学答对 9 道，代码答对 7 道。分给两个进程评测后，日志里变成了数学 12 道，代码 4 道。两次求和都成功，总数也对，数学多出来的 3 道从哪儿来？

**第一次求和时，一个进程交了数学成绩，另一个交了代码成绩。** 后者原本答对了 1 道数学题，却交上来 4 道代码题。差的正好是 3 道。

这个错误可以在一台电脑上复现。我们固定四个答对数，只改一个进程遍历字典的顺序。

<!-- more -->

## 先算一遍正确答案

假设有 20 道数学题和 20 道代码题，两个进程各负责每科的 10 道，题目互不重复。每个进程有一个编号，叫 **rank**。实验直接输入下表的计数，省去模型推理，方便把问题限定在最后的成绩汇总。

| 答对数 | rank 0 | rank 1 | 正确合计 |
|---|---:|---:|---:|
| 数学 | 8 | 1 | 9 |
| 代码 | 3 | 4 | 7 |
| 两科合计 | 11 | 5 | 16 |

两个进程怎样都拿到数学成绩？各自准备一个只装一个整数的数组。PyTorch 把这种数组叫作**张量**。两个进程一起调用 `all_reduce`，默认按位置相加，再把结果写回每个进程原来的张量。这种让一组进程共同参与的操作叫**集合通信**。

第一轮，两边分别交出 8 和 1，返回时两边的数组里都是 9。第二轮交出 3 和 4，两边都拿到 7。[PyTorch 2.8 的 all_reduce 接口说明](https://docs.pytorch.org/docs/2.8/distributed.html#torch.distributed.all_reduce)

## 一个字典，怎么把两科成绩换了？

评测程序可以边读结果边建字典。先读到数学题就先创建 `math`，先读到代码题就先创建 `code`。下面这段循环在两个进程上完全相同。

```python
# rank 0 的 row 是 {"math": 8, "code": 3}
# rank 1 的 row 是 {"code": 4, "math": 1}
totals = {}
for name, value in row.items():
    count = torch.tensor([value], dtype=torch.int64)
    dist.all_reduce(count)
    totals[name] = count.item()
```

看最后两行。调用 `all_reduce` 时，传进去的只有装着数字的 `count`。等结果回来，程序才用自己手里的 `name` 给结果贴上科目名。

```mermaid
flowchart TB
  subgraph one["第一次求和"]
    direction TB
    A["0 号<br/>数学 8"] --> C["8 + 4 = 12"]
    B["1 号<br/>代码 4"] --> C
    C --> D["0 号记为<br/>数学 12"]
    C --> E["1 号记为<br/>代码 12"]
  end
  subgraph two["第二次求和"]
    direction TB
    F["0 号<br/>代码 3"] --> H["3 + 1 = 4"]
    G["1 号<br/>数学 1"] --> H
    H --> I["0 号记为<br/>代码 4"]
    H --> J["1 号记为<br/>数学 4"]
  end
  one ~~~ two
```

现在问两个进程“第一次拿到了多少”，它们都会说 12。换个问法，“数学答对了多少”，一个说 12，另一个说 4。**两边对数字完全一致，对这个数字代表哪一科却有分歧。**

如果只有 rank 0 写报表，读者看到的数学正确率就从 9 ÷ 20 = 45% 变成了 12 ÷ 20 = 60%。两科合起来还是 16 ÷ 40 = 40%。这四个数各用了一次，换一种配对加起来，总和当然不变。只盯总分就会漏掉这个错误。

## 为什么调试模式也放行了？

[之前的双进程 DDP 实验](/2026/12/05/2026-12-05-pytorch-ddp-uneven-inputs/)里，一个进程提前读完数据，另一个还在等人参加最后一次通信。这一次，两个进程都来了，连每次提交的数组长度也相同。

我用 PyTorch 2.8.0 的 CPU 通信后端 Gloo 跑了上面的例子，并打开 `TORCH_DISTRIBUTED_DEBUG=DETAIL`。错序时没有报错。随后单独做一次对照，让 rank 0 发送一个整数，rank 1 发送两个整数。两个进程都收到了形状不匹配的错误。

为什么能查出长度不同，却查不出科目不同？沿着一次调用往下看，有两处决定了结果。

1. **调试层检查两边提交的操作。** 它把调用序号、操作类型、张量数量、数据类型、设备类型和形状等信息整理成一份“指纹”。第一次求和时，两边都是对一个长度为 1 的 CPU 整数张量做 AllReduce。这份指纹里没有 `math` 或 `code`。[PyTorch 调试文档](https://docs.pytorch.org/docs/2.8/distributed.html#torch-distributed-debug) · [v2.8.0 指纹字段](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/ProcessGroupWrapper.cpp#L23-L51) · [一致性检查](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/ProcessGroupWrapper.cpp#L577-L604)
2. **Gloo 给这次通信分配编号。** 在本例同一个进程组里，每边依次取出本地计数器的下一个值，作为通信标签。两边的第一次调用拿到相同标签，第二次也一样。先到的一边多等一会儿，仍然会和对方同一轮的数字相加。[v2.8.0 的 nextTag](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/ProcessGroupGloo.cpp#L649-L655) · [AllReduce 创建通信任务的位置](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/ProcessGroupGloo.cpp#L916-L925)

## 合成一次求和，够了吗？

先试一个看起来很自然的改法。每边把自己字典里的两个数字放进同一个数组，只调用一次 AllReduce。

rank 0 按自己的顺序装入 `[8, 3]`，rank 1 按自己的顺序装入 `[4, 1]`。第一列加第一列，第二列加第二列，结果仍然是 `[12, 4]`。原来是两次调用的顺序错了，现在是同一次调用里两列的顺序错了。

再改一处。保留两个字典原本的插入顺序，但让每个进程都拿着同一张列名表来装数、读数。

```python
columns = ("math", "code")
counts = torch.tensor([row[k] for k in columns], dtype=torch.int64)
dist.all_reduce(counts)
totals = dict(zip(columns, counts.tolist()))
```

这次 rank 1 先按名字取出数学的 1，再取代码的 4。两边相加得到 `[8, 3] + [1, 4] = [9, 7]`。如果希望保留两次独立求和，也可以直接循环遍历同一份 `columns`。

下面是本机 **macOS、PyTorch 2.8.0、两个 CPU 进程**的实测结果。表里每一对数都按“数学、代码”展示。题目和答对数是示例，通信和结果检查实际运行过。实验没有使用 GPU 或跨机网络。

| 实验 | rank 0 记录 | rank 1 记录 | 两科合计 |
|---|---:|---:|---:|
| 两边都先算数学 | 9，7 | 9，7 | 16 |
| 仅 rank 1 先算代码 | 12，4 | 4，12 | 16 |
| 各按本地顺序打包 | 12，4 | 4，12 | 16 |
| 按统一列名表打包 | 9，7 | 9，7 | 16 |

[下载双进程复现脚本](/examples/allreduce-metric-order.py)。在装有 Python 3.12 的 macOS 或 Linux 环境中运行下面三行。脚本自行启动两个进程，最后会捕获并核对预期的形状错误。

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install torch==2.8.0 numpy
.venv/bin/python allreduce-metric-order.py
```

## 评测平台该在哪里加检查？

**报表异常时，先看求和之前的记录。** 只在 rank 0 打印全局结果，已经看不到另一边交了什么。复现时让每个进程记录评测轮次、进程组、组内编号、本轮第几次汇总、指标名和本地计数。把同一轮的日志排在一起，第一处差异就很明显。下面是按实验输入整理的排查示例。

```text
eval=42 group=eval rank=0 call=1 key=math value=8
eval=42 group=eval rank=1 call=1 key=code value=4
```

**把科目清单写进评测配置。** 所有进程启动时核对完整的有序列名表。只比较列数，甚至只比较列名集合，都会漏掉顺序颠倒。若某个进程确实没分到数学题，它在数学列贡献 0 道答对、0 道参评。若它本该有成绩却读文件失败，就应报告数据缺失，不能也填成零。

**用每科的基准答案做回归测试。** 在测试里故意反转一个进程的字典插入顺序，要求两个进程都得到数学 9、代码 7。再用一组某科缺席的样本检查空列。计算正确率时分别汇总每科的答对数和参评数，最后再相除。全组都没做过的科目应标记为未评测。

下次看到某一科突然涨了 15 个百分点，另一科恰好跌了 15 个百分点，可以先问一句：**第一次相加的两个数，各自是哪一科的？**

{% self_check swapped %}

{% self_check missing %}
