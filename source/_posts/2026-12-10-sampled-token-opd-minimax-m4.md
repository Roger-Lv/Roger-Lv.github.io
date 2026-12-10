---
date: 2026-12-10 16:43:06
tags:
- LLM
- On-Policy Distillation
- OPD
- MOPD
- Reverse KL
- CISPO
- MiniMax M4
title: Sampled-token OPD 深入解析：从 Student 自采样、Teacher 逐 Token
  评分到 MiniMax M4 的 MOPD
categories: 大模型
description: "沿一次 Student 采样解释 Teacher 如何逐 Token 打分、LogProb 差如何成为训练信号，以及 Reverse KL、CISPO 和多教师蒸馏的联系。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
manuscript_soft_wrap: true
pandoc_tables: true
pandoc_tex_fragments: true
manuscript_chapters: true
---

# Sampled-token OPD 深入解析：从 Student 自采样、Teacher 逐 Token 评分到 MiniMax M4 的 MOPD

## 引言

在理解 SFT、RL、OPD 和 MiniMax M4 的训练路线之后，一个自然的问题是：

> OPD 为什么要让 Student 在自己的生成分布上学习？Student
> 生成一段文本后，Teacher 究竟如何给它打分？只评价 Student
> 已经采样出来的 Token，为什么能够改变 Student 的整体生成策略？

这几个问题看起来是算法细节，实际上决定了我们能否真正理解 On-Policy
Distillation（在线策略蒸馏）。

本文从一次最小的 Student Rollout 开始，逐步拆解：

1.  为什么直接模仿 Teacher 的离线轨迹会有分布错位。
2.  On-Policy 到底是什么意思，是否要求 Student 采样到 Teacher 会生成的
    Token。
3.  为什么 Student 通常需要一个具备通用能力的初始化模型。
4.  Student 生成 (n) 个 Token 后，Teacher 如何逐 Token 计算条件概率。
5.  Sampled-token LogProb Gap 如何转化为 Advantage-like Signal。
6.  OPD 与 Reverse KL、Forward KL 的关系。
7.  Teacher 为什么更像一个冻结的策略教师，而不是传统 Actor-Critic 中的
    Critic。
8.  M4 如何把 OPD 与 CISPO 结合，并扩展为 MOPD。
9.  Agent 多轮轨迹、Context Drift、长上下文训练和工程实现。
10. Sampled-token OPD 的能力边界、失败模式和改进方向。

先给出全文最重要的结论：

**OPD 不是让 Student 复现 Teacher 曾经生成过的答案，而是让 Student
先暴露自己的行为分布，再由 Teacher 在 Student 实际访问到的上下文中，对
Student 已经采样的 Token 提供条件概率监督。Student
根据这些差异更新自己的策略，并在下一轮用更新后的策略重新生成轨迹。**

------------------------------------------------------------------------

# 一、为什么需要 On-Policy Distillation？

## 1.1 传统蒸馏：Student 学习 Teacher 生成的轨迹

先设定两个模型：

-   Teacher：能力较强的教师模型。
-   Student：需要学习教师能力的学生模型。

输入一个任务：

``` text
实现一个 LRU Cache，要求 get 和 put 操作的时间复杂度为 O(1)。
```

Teacher 可能生成这样的解题过程：

``` text
1. 使用 HashMap 实现 O(1) 查找。
2. 使用双向链表维护访问顺序。
3. HashMap 保存 key 到链表节点的映射。
4. 每次访问节点时，将其移动到链表头部。
5. 容量超出时，删除链表尾部节点。
```

一种直接的知识蒸馏方式是：

``` text
输入任务
   |
   v
Teacher 生成完整回答
   |
   v
构造训练样本：
Prompt + Teacher Response
   |
   v
Student 对 Teacher Response 做监督学习
```

这本质上仍然是一种监督学习：Teacher 先生成示范，Student 再学习示范中的
Token。

它很有效，但存在一个潜在问题：**Teacher
生成示范时访问到的上下文，不一定是 Student 实际生成时访问到的上下文。**

## 1.2 一个具体的分布错位例子

假设 Teacher 选择了：

``` python
cache = {}
```

Student 却选择了：

``` python
cache = []
```

后续 Teacher 的轨迹可能是：

``` python
cache[key] = value
```

而 Student 的轨迹可能是：

``` python
cache.append((key, value))
```

两者从这里开始进入不同的上下文。

如果 Student 始终只在 Teacher 的轨迹上训练，那么它看到的是：

``` text
Teacher 的正确数据结构
    |
    v
Teacher 的后续代码
    |
    v
Teacher 的完整解题过程
```

但真正推理时，Student
可能先生成一个不理想的数据结构，再在这个错误选择的基础上继续生成。

于是出现：

-   训练时：Student 主要学习 Teacher 访问过的上下文。
-   推理时：Student 实际访问的是自己生成的上下文。

这与模仿学习中的 Covariate Shift（协变量偏移）和 Exposure
Bias（暴露偏差）有相似之处。

这里需要注意，离线蒸馏并不必然失败。高质量的 Teacher
轨迹仍然可以显著提升 Student。问题在于：只学习 Teacher
的固定轨迹，未必能充分覆盖 Student 自己实际会进入的状态。

## 1.3 OPD 的改变：先让 Student 自己做，再让 Teacher 指导

OPD 的核心变化是：

``` text
传统离线蒸馏：

Teacher Rollout
      |
      v
固定的 Teacher 轨迹
      |
      v
Student 学习


On-Policy Distillation：

Student Rollout
      |
      v
Student 自己生成的轨迹
      |
      v
Teacher 对 Student 的行为评分
      |
      v
Student 根据评分更新
      |
      v
Student 使用新策略重新 Rollout
```

OPD 不要求 Student 一开始就走出 Teacher 的正确路径。

它允许 Student 先暴露自己的错误、偏差和不成熟行为，然后让 Teacher
在这些实际出现的上下文中提供指导。

因此，OPD 的核心不是"老师生成答案、学生背答案"，而是：

**学生访问什么状态，教师就尽可能在这些状态上提供策略监督。**

------------------------------------------------------------------------

# 二、On-Policy 到底是什么意思？

## 2.1 先定义自回归生成过程

给定一个 Prompt：

\[ x=(x_1,x_2,`\ldots`{=tex},x_m) \]

Student 需要生成：

\[ y=(y_1,y_2,`\ldots`{=tex},y_n) \]

自回归模型每次只预测下一个 Token：

\[
y_t`\sim `{=tex}`\pi`{=tex}*{`\mathrm{roll}`{=tex}}(`\cdot`{=tex}`\mid `{=tex}x,y*{\<t})
\]

其中：

-   (x)：输入 Prompt。
-   (y_t)：第 (t) 个生成 Token。
-   (y\_{\<t})：此前 Student 已经生成的 Token。
-   (`\pi`{=tex}\_{`\mathrm{roll}`{=tex}})：负责生成这条轨迹的策略。

为了简化记号，可以定义当前上下文：

\[ s_t=(x,y\_{\<t}) \]

于是：

\[
y_t`\sim`{=tex}`\pi`{=tex}\_{`\mathrm{roll}`{=tex}}(`\cdot`{=tex}`\mid `{=tex}s_t)
\]

一条轨迹就是：

\[ `\tau`{=tex}=(s_1,y_1,s_2,y_2,`\ldots`{=tex},s_n,y_n) \]

这里的状态不仅包含文本，还可以包含多轮 Agent
交互中的工具结果、环境观察和历史动作。

## 2.2 On-Policy 的含义

On-Policy 的重点是：训练轨迹来自当前正在优化的 Student
策略，或者来自与当前 Student 足够接近、并且能够被正确记录和校正的
Rollout 策略。

严格同步的训练中：

\[
`\pi`{=tex}*{`\mathrm{roll}`{=tex}}`\approx`{=tex}`\pi`{=tex}*`\theta`{=tex}
\]

其中 (`\pi`{=tex}\_`\theta`{=tex}) 是当前 Student 策略。

但实际的大规模训练中，Rollout 与 Trainer 可能存在时间差：

-   Rollout 节点先生成一批轨迹。
-   Trainer 再对这批轨迹进行训练。
-   在这段时间里，Student 参数可能已经更新。

因此，M4 的目标函数显式区分：

-   (`\pi`{=tex}\_{`\mathrm{roll}`{=tex}})：生成轨迹时的行为策略。
-   (`\pi`{=tex}\_`\theta`{=tex})：当前训练时的策略。

这两个概率不能随意混为一谈。

## 2.3 OPD 不要求 Teacher 和 Student 采样出相同 Token

这是一个非常容易误解的地方。

假设当前上下文是：

``` python
cache = []
```

Student 和 Teacher 的概率分布如下：

  Token      Student 概率   Teacher 概率
  -------- -------------- --------------
  append              70%             5%
  dict                20%            80%
  list                10%            15%

Student 实际采样：

``` python
cache.append(...)
```

Teacher 不需要重新采样，也不需要生成自己的完整答案。

它只需要计算：

\[ P_T(`\text{append}`{=tex}`\mid `{=tex}s)=0.05 \]

Student 在 Rollout 时已经记录：

\[ P\_{`\mathrm{roll}`{=tex}}(`\text{append}`{=tex}`\mid `{=tex}s)=0.70
\]

于是：

\[ `\Delta`{=tex} = `\log 0.05`{=tex}-`\log 0.70`{=tex} \<0 \]

这是一个负向信号。

即使 Teacher 自己最可能生成的是 `dict`，它仍然可以评价 Student
实际生成的 `append`。

因此：

-   Student 采样什么，Teacher 就评价什么。
-   Teacher 不需要采样出相同的 Token。
-   Teacher 不需要与 Student 的独立 Rollout 做轨迹对齐。
-   Teacher 只需要在 Student 的上下文中计算对应 Token 的条件概率。

这正是 sampled-token OPD 的基本工作方式。

------------------------------------------------------------------------

# 三、Student 和 Teacher 需要多大的分布重叠？

这是 sampled-token OPD 能否有效工作的关键问题。

## 3.1 数学上的 Support 与实际的有效覆盖不是一回事

如果模型使用标准 Softmax：

\[ P(y_t=v`\mid `{=tex}s_t) = `\frac{\exp(z_v)}`{=tex}
{`\sum`{=tex}\_{u`\in `{=tex}V}`\exp`{=tex}(z_u)} \]

那么只要 Logit 是有限值，词表中绝大多数 Token 都具有非零概率。

从严格的数学意义上说，Student 和 Teacher
的概率支持集可能都覆盖整个词表。

但这并不代表它们在实际训练中具有足够的有效重叠。

例如：

\[ P_S(`\text{dict}`{=tex}`\mid `{=tex}s)=10\^{-8} \]

\[ P_T(`\text{dict}`{=tex}`\mid `{=tex}s)=0.9 \]

虽然 Student 理论上可以生成 `dict`，但在有限 Rollout
数量下，它几乎不可能采样到。

如果训练只评价 Student 实际采样的 Token，那么 Student 就很难直接获得关于
`dict` 的正向监督。

所以真正重要的是：

**Teacher 的高价值行为，是否处于 Student 能够有效探索和采样的区域。**

可以把它称为 Effective Support Overlap（有效概率支持重叠）。

## 3.2 为什么 sampled-token OPD 会遇到模式覆盖问题？

假设：

  Token      Student   Teacher
  ------- ---------- ---------
  A         99.9999%      0.1%
  B          0.0001%     99.9%

Student 几乎每次都会生成 A。

Teacher 则认为 B 才是更合理的选择。

如果只进行 Student Rollout：

1.  Student 大部分时间生成 A。
2.  Teacher 反复对 A 给出负向信号。
3.  Student 的策略可能逐渐降低 A 的概率。
4.  但由于 B 原本极少被采样，Student 直接得到 B 正向信号的机会仍然很少。

负向梯度可以通过 Softmax 参数化间接改变其他 Token
的概率，但这不等于直接学习了 B 的具体生成行为。

尤其当 Student 使用 Top-k 或 Top-p 采样时，如果 B
被截断在采样支持集之外，它可能根本无法被采样。

这时，仅依赖 sampled-token OPD 就会受到明显限制。

## 3.3 为什么 M4 先使用一个有通用能力的 SFT 底座？

你的直觉是对的。

一个完全没有基本语言和任务能力的随机初始化模型，不适合作为这类 OPD
的直接起点。

Student 至少需要具备：

1.  基本语言建模能力。
2.  基本指令遵循能力。
3.  对目标任务的初步理解。
4.  一定的推理和行动模式。
5.  能够产生有意义的上下文和 Rollout。

这样 Teacher 才能在 Student 实际访问的上下文中提供有效监督。

MiniMax M4 的公开路线是：

\[ `\text{Shared SFT Checkpoint}`{=tex} `\rightarrow`{=tex}
`\text{Domain Expert Training}`{=tex} `\rightarrow`{=tex}
`\text{MOPD}`{=tex} \]

所有领域专家从共同的 SFT Checkpoint 出发，之后独立训练，再通过 MOPD
合入统一 Student。

这里要区分两个概念：

-   **M4 的工程设计**：公开采用共同 SFT 起点培养领域专家。
-   **OPD 的理论要求**：并不强制要求 Student 必须来自某个特定 SFT
    流程，但需要足够有效的生成能力和状态覆盖。

## 3.4 OPD 成功还需要什么条件？

2026 年的研究 *Rethinking On-Policy Distillation of Large Language
Models: Phenomenology, Mechanism, and Recipe* 对 OPD
的训练机制进行了系统分析。

研究提出两个值得关注的条件：

1.  Student 与 Teacher 应当具有兼容的思维模式（Compatible Thinking
    Patterns）。
2.  Teacher 必须提供 Student
    尚未掌握的新能力，而不只是一个分数更高、但行为分布几乎相同的模型。

研究还发现，在成功的 OPD 过程中，Student 访问状态上的一小部分共享高概率
Token，就可能承载 Student 和 Teacher
绝大部分的概率质量；论文报告的相关实验中，这个集合覆盖了约 97%--99%
的概率质量。

这说明有效的 OPD 并不要求两边所有 Token
的概率都相似，而是需要在关键行为区域存在足够的可学习重叠。

论文还提出了两种缓解 OPD 失败的策略：

-   Off-policy Cold Start：先利用教师轨迹或其他数据建立初步能力，再转入
    On-Policy 蒸馏。
-   Teacher-aligned Prompt Selection：选择更适合教师能力迁移的任务和
    Prompt。

参考：[Rethinking On-Policy Distillation of Large Language
Models](https://arxiv.org/abs/2604.13016)。

------------------------------------------------------------------------

# 四、Student 生成 n 个 Token，Teacher 到底如何逐 Token 评分？

现在回答一个非常具体的问题：

Student 生成了：

``` text
I like apple
```

Teacher 是否会分别计算 `I`、`like`、`apple` 的条件概率？

答案是：**是的。通常 Response 中每一个参与训练的 Token
都会得到一个对应的 Teacher LogProb。**

## 4.1 先把文本抽象成 Token 序列

暂时假设：

``` text
I like apple
```

恰好被切分成三个 Token：

\[ y_1=`\text{I}`{=tex} \]

\[ y_2=`\text{like}`{=tex} \]

\[ y_3=`\text{apple}`{=tex} \]

真实的大语言模型使用 BPE、SentencePiece 等
Tokenizer，一个英文单词可能对应一个或多个 Token。

因此，后面使用"单词"只是为了便于理解，实际训练粒度是
Token，而不是自然语言单词。

## 4.2 Student 的自回归生成过程

假设 Prompt 为：

``` text
Complete this sentence:
```

Student 生成第一个 Token：

\[ P_S(`\text{I}`{=tex}`\mid `{=tex}Prompt) \]

采样得到：

``` text
I
```

接着生成第二个 Token：

\[ P_S(`\text{like}`{=tex}`\mid `{=tex}Prompt,`\text{I}`{=tex}) \]

采样得到：

``` text
like
```

接着生成第三个 Token：

\[
P_S(`\text{apple}`{=tex}`\mid `{=tex}Prompt,`\text{I}`{=tex},`\text{like}`{=tex})
\]

最终得到：

``` text
I like apple
```

注意，每一步的条件上下文都不同。

## 4.3 Teacher 对同一条 Student 轨迹进行评分

现在把 Student 的完整轨迹交给 Teacher：

``` text
Prompt:
Complete this sentence:

Student Response:
I like apple
```

Teacher 分别计算：

\[ `\log `{=tex}P_T(`\text{I}`{=tex}`\mid `{=tex}Prompt) \]

\[
`\log `{=tex}P_T(`\text{like}`{=tex}`\mid `{=tex}Prompt,`\text{I}`{=tex})
\]

\[
`\log `{=tex}P_T(`\text{apple}`{=tex}`\mid `{=tex}Prompt,`\text{I}`{=tex},`\text{like}`{=tex})
\]

因此，Student 生成三个 Response Token，就通常会对应三个 Teacher 条件
LogProb。

如果 Response 长度是 (n)，那么通常有：

\[ `\underbrace{
\log P_T(y_1\mid x)
}`{=tex}*{`\text{Token 1}`{=tex}} ,`\ldots`{=tex}, `\underbrace{
\log P_T(y_n\mid x,y_{<n})
}`{=tex}*{`\text{Token n}`{=tex}} \]

这就是 Token-level Distillation。

## 4.4 Prompt Token 与 Response Token 的区别

需要特别注意：

Teacher 通常不会把 Prompt 中的每个 Token 都当成 Student 的蒸馏目标。

例如：

``` text
Prompt:  Complete this sentence:
Response: I like apple
```

一般只对 Response 中的 Token 计算蒸馏损失：

  Token      是否作为蒸馏目标
  ---------- ----------------------
  Complete   否，属于 Prompt
  this       否，属于 Prompt
  sentence   否，属于 Prompt
  I          是
  like       是
  apple      是
  EOS        视具体训练 Mask 而定

Prompt 提供条件上下文，Response 是 Student 需要学习的行为。

## 4.5 为什么 Teacher 可以一次 Prefill 就算出全部 Token 概率？

这是一个非常重要的 Transformer 工程细节。

自回归模型在生成时需要逐 Token Decode：

``` text
输入 Prompt
   |
   v
生成 I
   |
   v
生成 like
   |
   v
生成 apple
```

但是 Teacher 不需要重新逐 Token 生成。

它可以将完整序列拼接：

``` text
[Prompt Tokens] + [Response Tokens]
```

然后执行一次 Batched Prefill。

Transformer 的因果注意力机制保证：

-   预测 `I` 的位置只能看到 Prompt。
-   预测 `like` 的位置只能看到 Prompt 和 `I`。
-   预测 `apple` 的位置只能看到 Prompt、`I` 和 `like`。

即使 Teacher 一次性处理整条序列，它也不会在预测 `like` 时看到未来的
`apple`。

这是 Causal Mask 的作用。

假设 Prompt 长度为 (m)，Response 长度为 (n)，拼接后的位置如下：

``` text
位置：
0  1  2  ...  m-1 | m   m+1  m+2
                    |     |    |
                    I    like apple
```

Causal LM 的 logits 对齐关系是：

\[ `\text{logits}`{=tex}\[m-1\]`\rightarrow `{=tex}y_1 \]

\[ `\text{logits}`{=tex}\[m\]`\rightarrow `{=tex}y_2 \]

\[ `\text{logits}`{=tex}\[m+1\]`\rightarrow `{=tex}y_3 \]

也就是说，位置 (j) 的 Logits 用于预测位置 (j+1) 的 Token。

因此，如果你在代码里看到：

``` python
logits[:, :-1]
labels[:, 1:]
```

它就是在做自回归 next-token 对齐。

这也是为什么 Teacher 可以一次 Prefill，得到整段 Response 中所有目标
Token 的 LogProb。

------------------------------------------------------------------------

# 五、Teacher 的概率如何变成 Student 的训练信号？

现在我们已经有了：

-   Student 生成的 Token。
-   Student 在生成时记录的 LogProb。
-   Teacher 对相同 Token 计算的 LogProb。

接下来就是 OPD 的核心计算。

## 5.1 Teacher-Student LogProb Gap

对于 Student 生成的第 (t) 个 Token：

\[ y_t \]

Student 的概率：

\[ `\log`{=tex}`\pi`{=tex}\_{`\mathrm{roll}`{=tex}}(y_t`\mid `{=tex}s_t)
\]

Teacher 的概率：

\[ `\log`{=tex}`\pi`{=tex}\_T(y_t`\mid `{=tex}s_t) \]

两者相减：

\[ `\boxed{
\Delta_t=
\log\pi_T(y_t\mid s_t)
-
\log\pi_{\mathrm{roll}}(y_t\mid s_t)
}`{=tex} \]

这就是 LogProb Gap。

举个例子：

  Token     Student 概率   Teacher 概率
  ------- -------------- --------------
  I                  0.8            0.9
  like               0.6            0.8
  apple              0.2            0.7

对应的 LogProb Gap：

\[ `\Delta`{=tex}\_1=`\log0.9`{=tex}-`\log0.8`{=tex} \]

\[ `\Delta`{=tex}\_2=`\log0.8`{=tex}-`\log0.6`{=tex} \]

\[ `\Delta`{=tex}\_3=`\log0.7`{=tex}-`\log0.2`{=tex} \]

三个 Token 都是正向信号。

Student 对 `apple` 的概率明显低于 Teacher，因此这里的正向信号更强。

## 5.2 正向和负向信号

可以总结为：

  条件                       LogProb Gap   训练方向
  -------------------------- ------------- -------------------
  Teacher 概率高于 Student   正数          提高该 Token 概率
  Teacher 概率低于 Student   负数          降低该 Token 概率
  两者接近                   接近 0        更新信号较弱

但这里有一个特别重要的细节：

**LogProb Gap 表示 Teacher 相对于 Student 对该 Token
的认可程度，而不是该 Token 在客观世界中的正确性。**

例如：

\[ P_T(y_t`\mid `{=tex}s_t)=0.01 \]

\[ P_S(y_t`\mid `{=tex}s_t)=0.001 \]

虽然 Teacher 认为这个 Token 的绝对概率只有 1%，但它仍然比 Student
的概率高十倍。

因此：

\[ `\Delta`{=tex}\_t=`\log10`{=tex}\>0 \]

它仍然会产生正向信号。

反过来，即使 Teacher 给某个 Token 0.8 的概率，只要 Student 给了
0.9，LogProb Gap 依然是负数。

所以 OPD 学习的是相对的策略分布，而不是直接判断 Token 是否正确。

## 5.3 为什么要 Clip Advantage？

如果某个 Token 的概率差异非常大：

\[ `\Delta`{=tex}\_t=-15 \]

那么它可能对整个训练过程产生过强影响。

因此，M4 在 MOPD 中对 LogProb Gap 进行裁剪：

\[ A_t= `\operatorname{clip}`{=tex} `\left`{=tex}( `\Delta`{=tex}\_t,
-c_A\^-, c_A\^+ `\right`{=tex}) \]

其中：

-   (c_A\^-)：负向优势的裁剪幅度。
-   (c_A\^+)：正向优势的裁剪幅度。

这样可以限制极端 Token 的训练权重。

------------------------------------------------------------------------

# 六、OPD 与 Reverse KL：为什么 Student 自己采样是合理的？

现在进入更深一层的数学原理。

OPD 通常与 Reverse KL（反向 KL）联系在一起。

## 6.1 KL 散度

给定 Student 分布：

\[ P_S(y) \]

以及 Teacher 分布：

\[ P_T(y) \]

Reverse KL 定义为：

\[ D\_{KL}(P_S\|P_T) = `\sum`{=tex}\_y P_S(y)
`\log`{=tex}`\frac{P_S(y)}{P_T(y)}`{=tex} \]

也可以写成期望：

\[ D\_{KL}(P_S\|P_T) = `\mathbb `{=tex}E\_{y`\sim `{=tex}P_S} `\left[
\log P_S(y)-\log P_T(y)
\right]`{=tex}\]

整理得到：

\[ D\_{KL}(P_S\|P_T) = -`\mathbb `{=tex}E\_{y`\sim `{=tex}P_S} `\left[
\log P_T(y)-\log P_S(y)
\right]`{=tex}\]

注意这个式子：

\[ `\log `{=tex}P_T(y)-`\log `{=tex}P_S(y) \]

正好就是 OPD 中的 LogProb Gap。

因此，在固定上下文下：

\[ `\boxed{
D_{KL}(P_S\|P_T)
=
-\mathbb E_{y\sim P_S}[\Delta(y)]
}`{=tex} \]

这说明：

如果希望最小化 Student 到 Teacher 的 Reverse KL，就可以让 Student
在自己的分布下采样，再利用 Teacher 与 Student 的概率差异构造训练信号。

## 6.2 为什么叫 Reverse KL？

因为 KL 的方向是：

\[ D\_{KL}(`\text{Student}`{=tex}\|`\text{Teacher}`{=tex}) \]

而不是：

\[ D\_{KL}(`\text{Teacher}`{=tex}\|`\text{Student}`{=tex}) \]

两者优化行为不一样。

### Reverse KL：更倾向于 Mode Seeking

Student 从自己的分布中采样，并重点优化自己已经访问到的区域。

如果 Teacher 有多个合理答案，Student 可能集中学习其中一部分高概率模式。

这种性质有利于学习确定、稳定的行为，但可能降低生成多样性。

### Forward KL：更倾向于 Mode Covering

\[ D\_{KL}(P_T\|P_S) \]

Forward KL 更关注 Teacher 有概率质量、而 Student 没有覆盖到的区域。

它有助于覆盖 Teacher 的多种可能行为，但需要获得 Teacher
分布更完整的信息，或者采用相应的估计方法。

因此，两种 KL 的差异可以直观理解为：

  目标         更关注什么
  ------------ ---------------------------------------------
  Reverse KL   Student 已经访问到的行为是否符合 Teacher
  Forward KL   Teacher 认为合理的行为是否都被 Student 覆盖

这也解释了 sampled-token OPD 为什么可能存在教师偏好模式覆盖不足的问题。

## 6.3 一个重要的数学边界

上面的 KL 关系首先是在固定上下文 (s_t) 下成立的条件分布关系：

\[ D\_{KL} `\left`{=tex}( `\pi`{=tex}\_S(`\cdot`{=tex}`\mid `{=tex}s_t)
\| `\pi`{=tex}\_T(`\cdot`{=tex}`\mid `{=tex}s_t) `\right`{=tex}) \]

对于完整自回归序列，在固定 Prompt 下，序列级 KL 可以分解为各个前缀条件
KL 的期望：

\[
D\_{KL}(`\pi`{=tex}\_S(y`\mid `{=tex}x)\|`\pi`{=tex}*T(y`\mid `{=tex}x))
= `\sum`{=tex}*t `\mathbb `{=tex}E*{s_t`\sim `{=tex}d*{`\pi`{=tex}\_S}}
`\left[
D_{KL}
\left(
\pi_S(\cdot\mid s_t)
\|
\pi_T(\cdot\mid s_t)
\right)
\right]`{=tex}\]

其中：

\[ d\_{`\pi`{=tex}\_S} \]

表示 Student 访问到的上下文分布。

这正好体现了 OPD 的两个特点：

1.  在每个上下文中，Student 向 Teacher 的条件概率分布学习。
2.  这些上下文本身来自 Student 的生成过程。

实际的 OPD 训练通常会将这些局部条件分布差异转化成可优化的 Token
级代理目标。具体算法还可能加入重要性权重、截断、基线和异步校正，因此不能把所有实现都简单等同于无修正的
KL 最小化。

------------------------------------------------------------------------

# 七、Teacher 到底算不算 Critic？

你之前提出了一个很好的问题：Teacher 是否相当于一个 Critic？

答案是：**它具有评价行为的作用，但不是经典 Actor-Critic 里的 Critic。**

## 7.1 经典 Actor-Critic

在强化学习中：

-   Actor：负责选择动作。
-   Critic：估计状态价值或动作价值。

Critic 通常估计：

\[ V(s) \]

或者：

\[ Q(s,a) \]

再与实际 Reward 或 Bootstrap Target 比较，形成 Advantage：

\[ A(s,a)=Q(s,a)-V(s) \]

Critic 关注的是：

> 在当前状态采取这个动作，未来能获得多少回报？

## 7.2 OPD Teacher

OPD Teacher 计算：

\[ `\log`{=tex}`\pi`{=tex}\_T(y_t`\mid `{=tex}s_t) \]

它关注的是：

> 在当前上下文中，Teacher 自己有多倾向于生成这个 Token？

Student 的相应概率是：

\[ `\log`{=tex}`\pi`{=tex}\_S(y_t`\mid `{=tex}s_t) \]

两者差异形成：

\[ A_t\^{OPD} = `\log`{=tex}`\pi`{=tex}\_T(y_t`\mid `{=tex}s_t) -
`\log`{=tex}`\pi`{=tex}\_S(y_t`\mid `{=tex}s_t) \]

因此：

  角色            评价内容                          结果
  --------------- --------------------------------- -------------
  RL Critic       未来累计回报                      Value / Q
  Reward Model    整个回答的偏好或质量              Reward
  OPD Teacher     当前上下文中的 Token 条件概率     LogProb
  OPD Advantage   Teacher 与 Student 的相对概率差   LogProb Gap

OPD Teacher 更准确的身份是：

**冻结的策略教师（Frozen Policy Teacher），而不是传统的 Value Critic。**

它提供的是行为分布监督，而不是未来奖励预测。

------------------------------------------------------------------------

# 八、接近实际工程的 OPD 训练伪代码

前面已经理解了数学原理，现在把它转化为代码数据流。

这里用一个简化的 PyTorch 风格伪代码说明。

## 8.1 Rollout 阶段

Student 负责生成轨迹，并记录生成时的 LogProb：

``` python
def rollout(student, prompts):
    trajectories = []

    for prompt in prompts:
        response, rollout_logprobs = student.generate(
            prompt,
            return_logprobs=True,
        )

        trajectories.append({
            "prompt": prompt,
            "response": response,
            "rollout_logprobs": rollout_logprobs,
        })

    return trajectories
```

这里有一个关键点：

`rollout_logprobs` 必须对应生成这条轨迹时的行为策略。

如果采样过程使用了 Temperature、Top-k 或 Top-p，工程实现需要明确所记录的
LogProb
对应哪一个有效采样策略，不能随意将原始模型分布和实际采样分布混用。

## 8.2 Teacher Scoring 阶段

Teacher 接收完整的 Student 轨迹：

``` python
def teacher_score(teacher, prompt_ids, response_ids):
    input_ids = concat(prompt_ids, response_ids)

    logits = teacher(input_ids).logits

    # logits[:, j] 预测 input_ids[:, j + 1]
    shifted_logits = logits[:, :-1]

    shifted_labels = input_ids[:, 1:]

    log_probs = log_softmax(shifted_logits, dim=-1)

    token_logprobs = gather(
        log_probs,
        index=shifted_labels,
    )

    # 只保留 Response 对应的 Token
    response_logprobs = apply_response_mask(
        token_logprobs,
        prompt_ids,
        response_ids,
    )

    return response_logprobs
```

实际代码通常会使用更高效的 fused LogProb 计算、Packed Sequence、Padding
Mask 和分布式并行。

这里展示的是逻辑，而不是某个具体训练框架的源码。

## 8.3 Advantage 计算

``` python
def compute_opd_advantage(
    teacher_logprobs,
    rollout_logprobs,
    lower_bound,
    upper_bound,
):
    gap = teacher_logprobs - rollout_logprobs

    advantages = clip(
        gap,
        min=-lower_bound,
        max=upper_bound,
    )

    return advantages
```

注意：

\[ A_t\^{OPD} = `\operatorname{clip}`{=tex} `\left`{=tex}(
`\log`{=tex}`\pi`{=tex}*T(y_t`\mid `{=tex}s_t) -
`\log`{=tex}`\pi`{=tex}*{`\mathrm{roll}`{=tex}}(y_t`\mid `{=tex}s_t),
-c_A\^-, c_A\^+ `\right`{=tex}) \]

这里使用的是 Rollout 时记录的 Student LogProb，而不是当前 Student
参数重新计算出来的 LogProb。

## 8.4 Student Update 阶段

M4 使用 CISPO 形式的目标。

先计算：

\[ r_t(`\theta`{=tex}) = `\frac{\pi_\theta(y_t\mid s_t)}`{=tex}
{`\pi`{=tex}\_{`\mathrm{roll}`{=tex}}(y_t`\mid `{=tex}s_t)} \]

然后：

\[ w_t= `\operatorname{sg}`{=tex} `\left[
\min(r_t(\theta),c)
\right]`{=tex}\]

最终最大化：

\[ J(`\theta`{=tex}) = `\frac{1}{N}`{=tex} `\sum`{=tex}*t w_t A_t\^{OPD}
`\log`{=tex}`\pi`{=tex}*`\theta`{=tex}(y_t`\mid `{=tex}s_t) \]

对应的概念性代码：

``` python
def opd_train_step(
    student,
    batch,
    teacher_logprobs,
    upper_ratio_clip,
):
    current_logprobs = student.logprobs(
        batch["prompt_ids"],
        batch["response_ids"],
    )

    rollout_logprobs = batch["rollout_logprobs"]

    advantages = compute_opd_advantage(
        teacher_logprobs=teacher_logprobs,
        rollout_logprobs=rollout_logprobs,
        lower_bound=2.0,
        upper_bound=2.0,
    )

    ratio = exp(
        current_logprobs - rollout_logprobs
    )

    weights = minimum(
        ratio,
        upper_ratio_clip,
    ).detach()

    objective = (
        weights
        * advantages.detach()
        * current_logprobs
        * batch["response_mask"]
    )

    loss = -objective.sum() / batch["response_mask"].sum()

    loss.backward()
    optimizer.step()
```

这里的 `lower_bound`、`upper_bound` 和 `upper_ratio_clip`
只是示例参数，不是 MiniMax 公开的具体超参数。

这个伪代码展示了 M4 公开目标的核心逻辑：

-   Teacher LogProb：提供专家评分。
-   Rollout LogProb：记录行为策略。
-   Current LogProb：当前 Student 的可训练策略。
-   Importance Ratio：处理 Rollout 策略与当前策略之间的差异。
-   Advantage：决定每个 Token 的更新方向和相对强度。

------------------------------------------------------------------------

# 九、为什么 M4 将 OPD 与 CISPO 结合？

MiniMax M4 的 MOPD 阶段并不是另起一套完全独立的优化框架。

官方披露，MOPD 直接复用 Expert RL 阶段的 CISPO 目标，只替换 Advantage
的来源。

## 9.1 Expert RL

在领域专家 RL 阶段：

\[ A\_{i,t}=A\_{i,t}\^{RL} \]

优势信号来自任务 Reward 和组内比较等奖励估计过程。

## 9.2 MOPD

在 MOPD 阶段：

\[ A\_{i,t}=A\_{i,t}\^{OPD} \]

其中：

\[ A\_{i,t}\^{OPD} = `\operatorname{clip}`{=tex} `\left`{=tex}(
`\log`{=tex}`\pi`{=tex}*{E_d}(y*{i,t}`\mid `{=tex}x,y\_{i,\<t}) -
`\log`{=tex}`\pi`{=tex}*{`\mathrm{roll}`{=tex}}(y*{i,t}`\mid `{=tex}x,y\_{i,\<t}),
-c_A^-,c_A^+ `\right`{=tex}) \]

这里：

-   (E_d)：当前任务领域对应的冻结专家。
-   (`\pi`{=tex}\_{`\mathrm{roll}`{=tex}})：Student 的行为策略。
-   (`\pi`{=tex}\_`\theta`{=tex})：当前正在优化的 Student。
-   (r\_{i,t})：当前策略与行为策略之间的重要性采样比率。

因此，两种训练的核心区别是：

  训练阶段    Advantage 来源
  ----------- -----------------------------
  Expert RL   环境奖励
  MOPD        Teacher-Student LogProb Gap

两者可以共享策略更新框架，而不必为 MOPD 再设计一套完全不同的优化器逻辑。

## 9.3 为什么需要 Importance Sampling Ratio？

在理想同步训练中：

\[ `\pi`{=tex}*`\theta`{=tex}=`\pi`{=tex}*{`\mathrm{roll}`{=tex}} \]

此时：

\[ r_t=1 \]

但在实际训练中，轨迹生成和模型更新可能不是严格同步的。

例如：

``` text
Student V1
   |
   v
Rollout 生成轨迹
   |
   v
保存 Rollout LogProb
   |
   v
Trainer 开始更新
   |
   v
Student 参数发生变化
   |
   v
得到 Student V2
```

现在，训练时的当前策略已经不是生成轨迹时的策略。

因此需要：

\[ r_t= `\frac{\pi_\theta(y_t\mid s_t)}`{=tex}
{`\pi`{=tex}\_{`\mathrm{roll}`{=tex}}(y_t`\mid `{=tex}s_t)} \]

来衡量当前策略与行为策略之间的差异。

CISPO 使用单侧截断的权重：

\[ w_t= `\operatorname{sg}`{=tex}\[`\min`{=tex}(r_t,c)\] \]

并对权重 Stop Gradient。

这样，重要性权重主要负责缩放策略梯度，而不通过权重本身额外反向传播。

这对于 M4 的 Semi-Async 训练尤其重要。

------------------------------------------------------------------------

# 十、OPD 在多轮 Agent 任务中是什么样的？

上面的 `I like apple` 是单轮文本生成。

但 M4 的重要应用场景之一是长程 Agent。

Agent 不仅生成文本，还会调用工具、接收环境观察、继续行动。

## 10.1 Agent 轨迹的数据结构

假设任务是：

``` text
找到项目中负责 JWT 鉴权的代码，
分析校验流程，并修复一个权限漏洞。
```

Student 的执行过程：

``` text
User Task
   |
   v
Student: search_files("jwt")
   |
   v
Environment:
auth/jwt.go
middleware/auth.go
   |
   v
Student: read_file("auth/jwt.go")
   |
   v
Environment:
返回代码内容
   |
   v
Student: search("VerifyToken usage")
   |
   v
Environment:
返回调用位置
   |
   v
Student: 分析并生成修复
```

这里需要区分：

1.  Student 生成的文本、工具调用和动作。
2.  Environment 返回的工具结果和状态观察。

前者属于 Student 策略产生的行为，通常是 OPD 进行 Token 级评分的对象。

后者属于外部环境观察，是后续生成的上下文。

## 10.2 Teacher 如何评分？

Teacher 看到的是 Student 实际走过的完整上下文：

``` text
User Task
   |
   v
Student Tool Call 1
   |
   v
Tool Result 1
   |
   v
Student Tool Call 2
   |
   v
Tool Result 2
   |
   v
Student Reasoning
```

Teacher 可以在这个上下文中计算：

\[ `\pi`{=tex}\_T(y_t`\mid`{=tex} `\text{Task}`{=tex},
`\text{历史动作}`{=tex}, `\text{工具返回}`{=tex},
`\text{历史文本}`{=tex}) \]

它不需要重新执行工具，也不需要重新运行整个 Agent。

## 10.3 为什么 OPD 有助于学习错误恢复？

假设 Student 第一轮调用工具失败：

``` text
Student:
read_file("src/auth.go")

Environment:
File not found.
```

下一步 Student 可能继续尝试错误路径。

Teacher 可以直接在这个失败状态的上下文中，对 Student 的下一步 Token
进行评分。

例如 Teacher 更倾向于：

``` text
search_files("auth")
```

那么 Student
就可以学习如何在自己实际遇到的失败状态下采取更合适的下一步行动。

这与经典 DAgger（Dataset Aggregation）有相似之处：

-   行为克隆：主要学习专家访问过的状态。
-   DAgger：让学习者自己执行，专家对学习者访问的状态提供标注。
-   OPD：让 Student 自己生成，Teacher 在 Student
    访问的上下文中提供概率监督。

区别在于，经典 DAgger 通常使用专家动作标签，而 OPD
使用教师策略的条件概率信息。

## 10.4 Agent 中哪些 Token 应该被评分？

需要区分：

  内容                         是否通常参与 OPD
  ---------------------------- ------------------
  Student 的自然语言推理文本   是
  Student 生成的工具调用       是
  Student 生成的代码           是
  Environment 返回的工具结果   否，作为上下文
  外部系统生成的错误信息       否，作为上下文
  Student 的最终回答           是

如果工具调用被序列化成 JSON 或专用结构 Token，那么这些 Token 也属于
Student 的策略输出。

因此，OPD 可以直接学习工具选择、参数生成、错误恢复和最终回答等行为。

------------------------------------------------------------------------

# 十一、为什么长程 Agent OPD 会出现 Context Drift？

这是 M4 公开技术博客中一个非常重要的工程问题。

## 11.1 轨迹越长，Student 和 Teacher 的上下文越可能分化

假设 Teacher 和 Student 正在执行一个长程 Agent 任务。

``` text
Teacher:
第 1 轮：正确调用工具
第 2 轮：正确理解结果
第 3 轮：完成关键操作
第 4 轮：验证结果
第 5 轮：结束任务

Student:
第 1 轮：出现微小偏差
第 2 轮：工具返回不同结果
第 3 轮：进入不同状态
第 4 轮：后续决策进一步偏离
第 5 轮：已经处于不同的上下文
```

Student 的早期选择会影响后续工具返回和状态。

这就是 Context Drift。

严格来说，OPD 的 Teacher 并不是在 Student 的轨迹之外重新生成一条 Teacher
轨迹，而是在 Student 的上下文中进行评分。

因此，Context Drift 的核心问题不是 Teacher 和 Student 两条轨迹无法逐
Token 对齐，而是：

**Student 可能进入 Teacher 不熟悉、无法提供高质量指导的上下文区域。**

## 11.2 M4 的 Staged Horizon Expansion

M4 采用分阶段扩展上下文长度：

1.  先在较短的上下文窗口中进行 MOPD，例如 32K。
2.  先学习大部分核心领域能力。
3.  对需要长程行为的任务，再扩展到 64K 或 128K。
4.  进一步学习后半程验证、收尾和长程交互行为。

官方披露：

-   部分专家能够处理 192K 甚至 512K 上下文。
-   短前缀阶段可以先弥合 80% 以上的专家差距。
-   相关实验中，短前缀阶段只使用完整长度训练约 10%--15% 的加速卡时。
-   进一步扩展上下文后，使用不到 40% 的算力即可追平或略超专家。

这些是 MiniMax
针对其公开基准和训练设置报告的结果，不应直接推广成所有模型、所有任务都能达到的比例。

------------------------------------------------------------------------

# 十二、Sampled-token OPD 的局限与改进方向

OPD 的优势是训练信号密集、Teacher 不必生成完整答案、可以在 Student
自己访问的上下文中学习。

但它也存在一些边界。

## 12.1 Student 无法覆盖 Teacher 的高价值模式

如果 Teacher 认为某些 Token 非常重要，但 Student 几乎不会采样到，那么
sampled-token OPD 很难直接学习这些 Token。

可能的缓解方案：

-   先使用 SFT 或 Off-policy Cold Start 建立初步能力。
-   选择更适合 Teacher 能力的 Prompt。
-   调整采样温度和探索策略。
-   对关键位置引入 Top-k Logit Matching 或其他补充监督。

## 12.2 Teacher 和 Student 的思维模式不兼容

如果 Student 与 Teacher 使用完全不同的推理结构，Teacher 在 Student
的上下文中给出的概率不一定能提供有效的学习方向。

因此，教师模型不仅要在 Benchmark 上更强，还需要在 Student
实际访问的上下文中能够提供有效指导。

## 12.3 Reverse KL 可能降低生成多样性

Reverse KL 的 Mode-Seeking 特性可能让 Student 更集中于 Teacher
的部分高概率行为。

这有助于提高行为一致性，但可能降低 Pass@k 和生成多样性。

2026 年 ICML 论文 *Entropy-Aware On-Policy Distillation of Language
Models* 就研究了这个问题。

论文指出：

-   当 Teacher 分布熵较高时，标准 Reverse KL 可能产生不稳定的训练信号。
-   纯 Reverse KL 可能减少生成多样性。
-   在 Teacher 熵较高的位置引入 Forward KL，可以更好地覆盖 Teacher
    的多种合理输出。

论文提出 Entropy-Aware OPD，在六个数学推理基准上，相较基线 OPD
方法取得了 Pass@8 的提升。

这说明 OPD 的研究方向不仅是提高 Student 对 Teacher
的模仿程度，也包括如何保留多样性和探索能力。

参考：[Entropy-Aware On-Policy Distillation of Language Models, ICML
2026](https://proceedings.mlr.press/v306/jin26e.html)。

## 12.4 Teacher 自身也可能有错误

OPD 并不会自动判断 Teacher 的行为是否正确。

如果 Teacher 在某些领域存在系统性错误，Student 也可能学习这些错误。

因此需要：

-   专家模型质量评估。
-   多领域交叉验证。
-   难例和失败模式分析。
-   必要时引入环境 Reward 或外部验证器。

## 12.5 Tokenizer 与概率空间必须兼容

逐 Token 比较：

\[ `\log`{=tex}`\pi`{=tex}\_T(y_t`\mid `{=tex}s_t) \]

和：

\[ `\log`{=tex}`\pi`{=tex}\_S(y_t`\mid `{=tex}s_t) \]

通常要求 Teacher 和 Student 使用可直接对齐的 Token 定义和词表。

如果两个模型 Tokenizer 不同，那么同一段文本可能被切成不同的 Token
序列，不能直接将两边的第 (t) 个 Token 概率相减。

此时需要额外的 Token 对齐、公共表示或其他蒸馏方案。

## 12.6 Rollout 和 Trainer 数值不一致

如果 Rollout 和 Trainer 的前向计算存在明显数值差异，那么：

\[ `\pi`{=tex}\_{`\mathrm{roll}`{=tex}} \]

和训练时重新计算的策略概率可能不一致。

这会影响重要性采样比率，也可能给训练引入额外噪声。

MiniMax 在 Forge V2.0 中强调 Rollout--Training
Alignment，通过算子、Kernel、量化和数值路径对齐来提高训练正确性。

------------------------------------------------------------------------

# 十三、M4 的 MOPD：从一个 Teacher 扩展到多个领域专家

前面的内容主要讲单教师 OPD。

M4 进一步采用 MOPD（Multi-Teacher On-Policy Distillation）。

假设已经训练出：

-   Coding Expert
-   Mathematics Expert
-   Agent Expert
-   Computer Use Expert
-   其他领域专家

它们都从共同的 SFT 底座出发，但在不同领域独立训练。

现在要让一个 Student 学习这些专家。

## 13.1 MOPD 的训练流程

``` mermaid
flowchart TB
    A[Shared SFT Checkpoint]

    A --> B[Coding Expert RL]
    A --> C[Math Expert RL]
    A --> D[Agent Expert RL]
    A --> E[Other Domain Training]

    B --> F[Frozen Domain Experts]
    C --> F
    D --> F
    E --> F

    G[Unified Student Rollout] --> H[Task Domain Selection]
    H --> I[Corresponding Teacher Scoring]
    F --> I

    I --> J[Token LogProb Gap]
    J --> K[CISPO Update]
    K --> G
    K --> L[Unified Model]
```

核心步骤：

1.  Student 根据任务生成自己的轨迹。
2.  系统识别当前任务对应的领域。
3.  选择对应的冻结专家。
4.  Teacher 对 Student 采样的 Token 执行 Batched Prefill。
5.  计算 Teacher-Student LogProb Gap。
6.  使用 CISPO 更新 Student。

最终得到一个统一模型。

## 13.2 为什么不直接平均 28 个专家的权重？

假设：

\[ `\theta`{=tex}\_A=`\theta`{=tex}\_0+`\Delta`{=tex}\_A \]

\[ `\theta`{=tex}\_B=`\theta`{=tex}\_0+`\Delta`{=tex}\_B \]

参数平均可能是：

\[ `\theta`{=tex}\_{`\mathrm{merge}`{=tex}} =
`\theta`{=tex}\_0+`\alpha`{=tex}`\Delta`{=tex}\_A+`\beta`{=tex}`\Delta`{=tex}\_B
\]

但不同领域的参数增量可能发生冲突。

MOPD 则是：

\[ {E_1,E_2,`\ldots`{=tex},E_n} `\xrightarrow{\mathrm{MOPD}}`{=tex} S \]

它通过 Student 的训练，将多个专家的行为能力迁移到统一模型。

这不是一次性的参数平均，而是一个持续优化过程。

## 13.3 M4 的领域专家与 MoE 内部专家不是一回事

还需要区分：

-   Domain Expert：独立训练的领域模型，作为 MOPD Teacher。
-   MoE Expert：单个 MoE 模型内部的专家子网络，由 Router 动态选择。

两者所属层次不同。

MOPD 中的领域专家在训练期间提供监督；最终部署的 M4
则是统一模型，其内部仍然可以采用 MoE 架构。

因此：

**MOPD 的多领域 Teacher，不等于 M4 推理时动态调用的 MoE 内部专家。**

------------------------------------------------------------------------

# 十四、M4 为什么需要专家热切换？

MOPD 中可能同时存在大量领域专家。

MiniMax 在 Forge V2.0 中披露，单个 MOPD 训练运行可能有 40
多个领域专家参与轨迹评分。

如果每个专家都永久占用独立推理实例，资源利用率会很低。

例如：

-   Coding 请求很多时，Coding Expert 很忙。
-   Mathematics 请求较少时，Math Expert 可能空闲。
-   不同领域的请求量随训练批次动态变化。

因此，Forge 使用专家热切换。

## 14.1 Checkpoint Service

整体流程：

``` text
专家权重
   |
   v
文件存储
   |
   v
预加载到分布式内存池
   |
   v
Expert Scheduler 决定切换
   |
   v
目标实例通过 RDMA 获取权重分片
   |
   v
加载对应 Teacher
   |
   v
对 Student 轨迹进行评分
```

## 14.2 Delta-Based Expert Hot-Switching

由于不同领域专家都从共同底座微调而来，可以预先计算权重差异：

\[ `\Delta`{=tex}\_{A`\rightarrow `{=tex}B} =
`\theta`{=tex}\_B-`\theta`{=tex}\_A \]

切换专家时，不必总是重新传输完整模型权重。

MiniMax 披露：

-   压缩后的权重 Delta 约占完整 Checkpoint 的 1%--10%。
-   3T 模型专家切换时间被压到 10 秒以内。

这使得多个领域专家可以时分复用同一批推理资源。

需要强调：专家热切换解决的是 Teacher 评分资源的组织和效率问题，并不是
Student 的模型合并算法。

------------------------------------------------------------------------

# 十五、最后总结：从一个 Token 看懂 OPD

把整篇文章压缩成一次训练过程：

假设 Student 生成了：

``` text
I like apple
```

Student 在生成时记录：

\[ `\log `{=tex}P_S(`\text{I}`{=tex}`\mid `{=tex}x) \]

\[ `\log `{=tex}P_S(`\text{like}`{=tex}`\mid `{=tex}x,`\text{I}`{=tex})
\]

\[
`\log `{=tex}P_S(`\text{apple}`{=tex}`\mid `{=tex}x,`\text{I}`{=tex},`\text{like}`{=tex})
\]

Teacher 接收相同上下文，通过 Batched Prefill 计算：

\[ `\log `{=tex}P_T(`\text{I}`{=tex}`\mid `{=tex}x) \]

\[ `\log `{=tex}P_T(`\text{like}`{=tex}`\mid `{=tex}x,`\text{I}`{=tex})
\]

\[
`\log `{=tex}P_T(`\text{apple}`{=tex}`\mid `{=tex}x,`\text{I}`{=tex},`\text{like}`{=tex})
\]

逐 Token 相减：

\[ A_t= `\log `{=tex}P_T(y_t`\mid `{=tex}s_t) -
`\log `{=tex}P_S(y_t`\mid `{=tex}s_t) \]

再经过裁剪和 CISPO 更新 Student。

更新后的 Student 重新生成下一批轨迹。

整个过程就是：

``` text
Student 自己探索
      |
      v
生成 n 个 Token
      |
      v
Teacher 对 n 个 Token 逐一评分
      |
      v
得到 n 个 LogProb Gap
      |
      v
形成 Token-level Advantage
      |
      v
更新 Student 参数
      |
      v
Student 使用新策略重新探索
```

## 最重要的六个结论

1.  **On-Policy 不要求 Teacher 和 Student 生成相同 Token。** Student
    生成什么，Teacher 就在相同上下文中评价什么。

2.  **Student 需要足够的有效生成能力。** 如果 Student 几乎无法采样到
    Teacher 偏好的行为，纯 sampled-token OPD 就很难直接迁移这些能力。

3.  **Student 生成 n 个 Response Token，通常就有 n 个对应的 Teacher 条件
    LogProb。** Prompt 是上下文，Response Token 是主要蒸馏目标。

4.  **Teacher 更像冻结的策略教师，而不是传统 Critic。** 它提供的是 Token
    条件概率，不是未来累计 Reward。

5.  **OPD 的核心是改变 Student 的条件生成分布。** 它不是简单复制 Teacher
    的答案，而是根据 Teacher 与 Student 的概率差异更新策略。

6.  **MOPD 将这一过程扩展到多个领域专家。**
    每个专家提供对应领域的监督，统一 Student 通过参数更新吸收这些能力。

我认为 OPD 最值得记住的心智模型是：

> Student 负责产生真实的行为分布，Teacher
> 负责在这些行为发生的上下文中提供指导，优化器负责把教师的指导转化为学生策略的变化。

从这个角度看，M4 的 MOPD
并不是把多个模型简单拼接起来，而是通过多教师在线策略蒸馏，让一个统一模型逐步吸收多个领域专家的能力。

------------------------------------------------------------------------

## 参考资料

1.  [SFT 专攻 Pass@k，RL 强化
    Pass@1？](https://roger-lv.github.io/2025/08/21/2025-08-21-SFT%E4%B8%93%E6%94%BBPass@k%EF%BC%8CRL%E5%BC%BA%E5%8C%96Pass@1/)
    ------ 关于 SFT、RL 与探索机制的背景。
2.  [Forge V2.0: Cluster-Scale Agentic RL Systems and Algorithms Behind
    MiniMax M4](https://www.minimax.io/blog/forge-v2) ------ MiniMax
    官方技术博客，包含 Expert RL、MOPD、CISPO、Context Drift、Staged
    Horizon Expansion 和专家热切换。
3.  [Rethinking On-Policy Distillation of Large Language Models:
    Phenomenology, Mechanism, and
    Recipe](https://arxiv.org/abs/2604.13016) ------ 关于 OPD
    成功条件、有效 Token 重叠和训练配方的研究。
4.  [Entropy-Aware On-Policy Distillation of Language
    Models](https://proceedings.mlr.press/v306/jin26e.html) ------ ICML
    2026，研究 Reverse KL、多样性和熵感知蒸馏。
## 附录：把 Teacher 的 logits 错开一行，打分会差多少？

用两个微型因果模型验证第 4.5 节和第 8.2 节。词表只有 A 到 F，Prompt 固定为 `A B`。Student 和 Teacher 各有一组固定随机权重，包含一层带因果掩码的注意力和一个输出层。在 CPU 上用 PyTorch 2.8.0、float64 运行，Student 用固定随机种子逐个采到了 `B E B`，并在每一步记录当时的 LogProb。两个模型均未经过训练，这里检验的是打分位置和计算结果。

同一条轨迹交给 Teacher，分别用两种方式打分。第一种每次只给它目标 Token **之前的前缀**，从最后一行取出该 Token 的对数概率。第二种把完整序列 `A B B E B` 一次送入 Teacher，按因果掩码计算所有行。按从 0 开始的下标，三个 Response Token 在位置 2、3、4，所以要取第 **1、2、3 行**，并从每行取出实际采样 Token 对应的词表列。Prompt 内部的 `A → B` 不参与计分。前缀打分和整段打分在这次运行中逐项一致。

| Response 位置 / Token | Student 采样时 | Teacher 逐前缀 | Teacher 整段，正确行 | Teacher 整段，晚取一行 |
| --- | ---: | ---: | ---: | ---: |
| 2 / B | −2.360916 | −2.929785 | −2.929785 | −2.958340 |
| 3 / E | −1.565517 | −2.660975 | −2.660975 | −1.399107 |
| 4 / B | −1.203492 | −1.732060 | −1.732060 | −2.937908 |

看中间的 E。它前面的前缀是 `A B B`，正确的 Teacher–Student 差值约为 **−1.09546**。如果晚取一行，Teacher 已经看过 `A B B E`；此时读到的是接下来**再出现一个 E** 的对数概率。把这个值与原来的 Student 记录相减得到 **+0.16641**。张量的形状仍然相同，训练信号的方向却反了。

脚本会将三个位置的整段结果逐项与逐前缀结果比较，并断言错行版本确实产生偏差。装有 PyTorch 后运行 `python sampled-opd-token-alignment.py` 即可复现。这组数字只验证一个固定轨迹的对齐关系；MiniMax M4 的训练配置和效果见正文所引 Forge V2.0 报告。[下载实验脚本](/examples/sampled-opd-token-alignment.py) · [上一篇：从 SFT、RL 到多专家合入](/2026/12/10/2026-12-10-sft-rl-opd-mopd-minimax-m4/)
