---
title: "权重和梯度都对，为什么 PyTorch 续训第一步就走偏了？"
title_break_after: "，"
date: 2026-12-26 09:15:00
categories: AI Infra
tags: [PyTorch, Checkpoint, DDP, 分布式训练]
description: "同一份检查点，同一批数据，两个进程都把本该更新到 8 的权重算成了 5。用 PyTorch 2.8 和 Gloo 复现动量错配，看看为什么连 param_names 都能骗过一次检查。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
mermaid: true
stack_tables: true
quizzes:
  order:
    type: 理解检查 · 1 / 2
    question: 文件里第一个参数的动量是 2。恢复时，优化器收到的第一个参数变成了 right。默认加载后，这份动量归谁？
    choices:
      - answer: 归 left，文件里有它的名字
        explanation: 名字可以供我们检查。这个版本的普通优化器默认用位置配对，加载时不会按名字查找参数。
      - answer: 归 right，它排在当前参数组的第一位
        correct: true
        explanation: 旧编号 0 对应当前的第一个参数对象 right。它拿到 2，第二个参数 left 拿到 8。
      - answer: 两边都拿不到，加载时会报错
        explanation: 这里组数相同，每组参数个数也相同。两个动量都是标量，连下一步计算也能顺利完成。
  check:
    type: 理解检查 · 2 / 2
    question: 两个进程读了同一份文件，下一步都得到 (5, 18)。再做哪项检查最能发现这次错误？
    choices:
      - answer: 比较两个进程的权重校验和
        explanation: 两边都以相同的顺序装错了动量。校验和会一致。
      - answer: 对比更新前这一批的损失
        explanation: 前向计算只用到了当前的模型参数和输入。这个例子里两条路径算出的损失都是 2。
      - answer: 用同一批数据跑一次不中断的对照，按参数名比较更新量
        correct: true
        explanation: 连续训练时 left 减去 2，续训时却减去 5。往前查一步，就能发现它读到的旧动量从 2 变成了 8。
---

训练跑到第 1 步，存一份检查点。让任务继续跑，下一步参数 `left` 从 10 变成了 8。换成从这份文件重启，喂给它完全相同的数据，`left` 却从 10 变成了 5。

恢复时没报错。两个进程的权重相同，损失都是 2，同步后的梯度也一样。**为什么两个进程一起算错了？**

**重启后，优化器收到的两个参数换了顺序。** PyTorch 2.8.0 的普通优化器默认按位置把保存的历史交给当前参数。原来属于 `right` 的动量 8，落到了 `left` 身上。两个进程都这样加载，也就一起走偏了。

<!-- more -->

在[《最后一批数据，DDP 在等谁？》](/2026/12/05/2026-12-05-pytorch-ddp-uneven-inputs/)里，一个进程少跑了一步，两个进程各自记住的动量不同。这次两边一步都没少跑，甚至读的是同一个文件。要发现这次错误，得留一份**从未中断的训练结果**做对照。

## 文件里为什么还要存两个数

先把模型缩小到只有两个可训练的数，叫 `left` 和 `right`。每次给模型一张卡片，上面标着「左」或「右」。模型只需报出相应的数。报错得越多，损失越大。

用两个进程做数据并行训练。每个进程都有一份完整的模型，各读一张卡片。PyTorch 的 DistributedDataParallel，简称 DDP，会在反向传播时同步梯度。本例每个进程各有一个样本，按默认方式取两个进程梯度的平均值。[DDP 的梯度同步约定](https://docs.pytorch.org/docs/2.8/generated/torch.nn.parallel.DistributedDataParallel.html)

初始参数是 `(12, 28)`。进程 0 拿到左卡，正确答案是 8。进程 1 拿到右卡，正确答案是 12。规定损失等于「预测值与正确答案之差的平方，再除以 2」。对预测值求导，恰好就剩下这两个数的差。

进程 0 报了 12，比答案多 4，所以 `left` 的梯度是 4。右边的数在这张卡上的系数为 0，`right` 的梯度是 0。进程 1 同理，得到 `(0, 16)`。下文每对数字都按 **左、右** 排列。

```mermaid
flowchart TB
    A["进程 0 · 左卡<br/>12 − 8 = 4"] --> B["本地梯度<br/>(4, 0)"]
    C["进程 1 · 右卡<br/>28 − 12 = 16"] --> D["本地梯度<br/>(0, 16)"]
    B --> E["DDP 逐项取平均<br/>(2, 8)"]
    D --> E
    E --> F["两边各自更新<br/>(12, 28) → (10, 20)"]
```

拿到梯度后，轮到**优化器**决定权重要改多少。这里用带动量的随机梯度下降法（SGD）。动量可以理解成每个参数各自记下的上一次更新方向和大小。把学习率设为 1，动量系数设为 0.5，其余设置沿用默认值，更新规则就只剩两行。

```text
本次动量 = 上次动量 × 0.5 + 本次梯度
新权重   = 旧权重 − 本次动量
```

第一步还没有历史，PyTorch 直接用这次的梯度初始化动量。于是 `left` 减去 2，`right` 减去 8。进程 0 在更新后保存检查点，文件里要保留的四个数就都有了。[PyTorch 2.8 的 SGD 公式](https://docs.pytorch.org/docs/2.8/generated/torch.optim.SGD.html) · [首次创建动量缓冲区的代码](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/optim/sgd.py#L348-L375)

| 参数 | 存入模型的权重 | 存入优化器的动量 |
| --- | --- | --- |
| left | 12 − 2 = 10 | 2 |
| right | 28 − 8 = 20 | 8 |

现在换两张卡，左边的答案是 8，右边是 18。两边都比答案多 2，损失都是 `2² ÷ 2 = 2`。本地梯度分别为 `(2, 0)` 和 `(0, 2)`，同步后变成 `(1, 1)`。

接着训练，左边减去 `2 × 0.5 + 1 = 2`，右边减去 `8 × 0.5 + 1 = 5`。所以连续训练的第 2 步应该得到 **(8, 15)**。这个结果待会儿要用。

## 文件里明明有名字，动量怎么会装反

假设重构训练代码时，把收集参数的顺序改了。模型本身始终先注册 `left`，再注册 `right`。为了把这个变化单独拎出来，实验只在重启时反转传给优化器的列表。

```python
# model 已从检查点加载权重，仍按 left、right 注册
named = list(model.named_parameters())
named.reverse()  # 只改交给优化器的顺序
opt = torch.optim.SGD(named, lr=1.0, momentum=0.5, foreach=False)
opt.load_state_dict(ckpt["optimizer"])
```

这里特意把名字也传给了 SGD。打开第 1 步保存的文件，把张量简写成数字，能看到参数编号、名字和每个编号对应的动量。

```text
param_groups[0]["params"]       = [0, 1]
param_groups[0]["param_names"]  = ["left", "right"]
state[0]["momentum_buffer"]     = 2
state[1]["momentum_buffer"]     = 8
```

`param_groups` 是参数组，组内的参数共用学习率等配置。`state` 存每个参数自己的历史。文件中的 0 和 1 是把这两部分连起来的编号。保存时，编号 0 确实属于 `left`。[优化器状态的文件结构](https://docs.pytorch.org/docs/2.8/generated/torch.optim.Optimizer.state_dict.html)

关键在于读取。模型用 `load_state_dict(strict=True)` 核对权重的名字。普通优化器走另一段代码，先检查参数组数、每组参数个数，再用 `zip` 把旧编号和当前参数按先后顺序一对一配好。这里只有一组，前后都恰好有两个参数，检查顺利通过。[模型加载时的键名检查](https://docs.pytorch.org/docs/2.8/generated/torch.nn.Module.html#torch.nn.Module.load_state_dict) · [优化器建立映射的源码](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/optim/optimizer.py#L919-L948)

```mermaid
flowchart TB
    A["旧编号 0<br/>来自 left"] --> B["第 1 位<br/>right 拿到 2"]
    C["旧编号 1<br/>来自 right"] --> D["第 2 位<br/>left 拿到 8"]
    B --> E["right 减 2<br/>20 → 18"]
    D --> F["left 减 5<br/>10 → 5"]
```

所以 `left` 现在减去的是 `8 × 0.5 + 1 = 5`。两个参数都是同一种类型的标量，运算完全合法。到这里，开头那个 5 就有了来处。

还有一个容易踩的坑。**加载后再打印 `param_names`，看到的仍然可能是文件里的旧顺序。** 加载器沿用当前的参数对象，同时把文件里的名字带了回来。要看谁真正拿到了哪份动量，可以直接用模型的参数对象去查。[加载文档中的名字处理规则](https://docs.pytorch.org/docs/2.8/generated/torch.optim.Optimizer.load_state_dict.html) · [参数组更新代码](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/optim/optimizer.py#L971-L994)

```python
group = opt.param_groups[0]
names = {id(p): name for name, p in model.named_parameters()}
print(group["param_names"])                   # ['left', 'right']
print([names[id(p)] for p in group["params"]])  # ['right', 'left']
for name, p in model.named_parameters():
    print(name, opt.state[p]["momentum_buffer"].item())
# left 8.0
# right 2.0
```

## 把历史的影响调小一点

只盯着 `left`，固定旧权重 10、当前梯度 1。下面四步换一换动量系数，看看同一份错配能把权重推开多远。每一步都从 10 出发，先减去梯度 1，再减去旧动量乘以系数。图中上、下两路显示更新后的权重，最右边是两者之差。数值由公式推导。

两条路径的旧动量差了 `8 − 2 = 6`，所以这一步的权重差恰好是 **6 × 动量系数**。系数取 0，错配暂时看不出来。取实验中的 0.5，差距就是 3。如果只测没有动量的 SGD，这个恢复测试会一直通过。

## 两个进程一起跑，能发现问题吗

我用 Python 3.12、PyTorch 2.8.0，在本机 CPU 上启动两个进程，用 Gloo 做进程间通信。第一对进程写完文件，继续跑出第 2 步的对照结果。然后退出，重新启动两个进程。每次对照都重新读同一个文件，重新构造模型和优化器。

下表是**本机实测**。动量一栏按参数对象读取，记录在第 2 步更新之前。四次运行的损失都是 2，同步梯度都是 `(1, 1)`。

| 第 2 步怎么跑 | 更新前的动量 | 进程 0 更新后 | 进程 1 更新后 |
| --- | --- | --- | --- |
| 连续训练 | (2, 8) | (8, 15) | (8, 15) |
| 原顺序恢复 | (2, 8) | (8, 15) | (8, 15) |
| 反序恢复 | (8, 2) | (5, 18) | (5, 18) |
| 恢复前按旧名单重排 | (2, 8) | (8, 15) | (8, 15) |

DDP 在这里完成了它要做的梯度同步。之后每个进程独立执行 `opt.step()`，用的又是同样装反的动量。即使在更新之后再比较两边的权重，也只能证明两个进程彼此一致。**表里的第三行和第一行一比，错误才暴露出来。**

可以下载[双进程复现实验](/examples/ddp-optimizer-order.py)，在装有 PyTorch 2.8.0 的环境中执行 `python ddp-optimizer-order.py`。脚本会创建临时检查点，逐行校验两个进程的结果，退出时清理文件。这个实验检验的是参数归属，不涉及 GPU 通信性能。

## 怎样给训练任务加一道恢复检查

我会把表里的第一行留在回归测试里。固定下一批数据，固定随机数状态，在保存之后多跑一步，按名字记下更新前后的参数。再让新版本的程序读这份检查点，比较同一步的结果。把这个对照放在改动参数分组、冻结层或优化器构造代码的那次提交里，通常只要跑一个很小的模型。

```mermaid
flowchart TB
    A["固定下一批数据"] --> B{"权重相同？"}
    B -->|否| C["查模型版本<br/>和权重文件"]
    B -->|是| D{"梯度相同？"}
    D -->|是| F{"更新相同？"}
    D -->|否| E["查输入和<br/>随机状态"]
    F -->|否| G["查动量归属<br/>和学习率"]
    F -->|是| H["这一批通过"]
```

具体到本例，**在调用优化器的加载函数之前**，先看文件里的有序名单，再核对当前参数对象的名字。若约定模型结构和参数分组都没变，顺序意外变化就应当停止加载。确认只有顺序变了，才能像表中最后一行那样，先按旧名单重排，再创建优化器。

```python
saved = ckpt["optimizer"]
# in_saved_order 的完整实现见复现实验，仅适用本例的单组 SGD
named = in_saved_order(list(model.named_parameters()), saved)
opt = torch.optim.SGD(named, lr=1.0, momentum=0.5, foreach=False)
opt.load_state_dict(saved)
```

脚本要求这一组恰好覆盖整个模型，核对名字和编号是否唯一、名字集合是否一致，并逐个检查动量的形状和数据类型。这样做有个前提，旧名单确实记录了保存时的参数顺序。如果之前已经错配过，又把旧名字原样存了回去，这些检查也救不回那份历史。若文件没存名字，又找不到原训练代码或可信的顺序记录，仅凭两个同形状的标量也无法认出归属。

有多个参数组时，还要保留各组的边界、顺序和配置。确实要改名或换组，可以用 PyTorch 提供的[加载前钩子](https://docs.pytorch.org/docs/2.8/generated/torch.optim.Optimizer.register_load_state_dict_pre_hook.html)明确迁移规则，再做上面的单步对照。这个例子限定在每个进程都有完整优化器状态的普通 DDP。用了分片优化器或分布式检查点，需要按实际保存和恢复接口检查映射。

测试数据怎么选也很重要。如果第一步让两个参数都记住了 2，交换以后仍然是 `(2, 2)`。刻意让两个形状相同的参数记住**不同的历史**，这次测试才有机会抓住那个从 8 变成 5 的瞬间。

{% self_check order %}

{% self_check check %}
