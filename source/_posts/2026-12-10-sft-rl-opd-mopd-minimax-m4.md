---
date: 2026-12-10 16:18:40
tags:
- LLM
- SFT
- RL
- OPD
- MOPD
- MiniMax M4
title: 从 SFT 到 RL，再到 MOPD：以 MiniMax M4
  为例理解大模型能力培养与多专家合入
categories: 大模型
description: "从共享 SFT 起点、领域专家 RL 到多教师在线蒸馏，沿 MiniMax M4 的训练路线理解一条 Student 轨迹如何获得逐 Token 的教师反馈。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
manuscript_soft_wrap: true
pandoc_tables: true
pandoc_tex_fragments: true
---

# 从 SFT 到 RL，再到 MOPD：以 MiniMax M4 为例理解大模型能力培养与多专家合入

## 引言：大模型后训练不是一个算法，而是一套能力工程

讨论大模型训练时，我们经常把
SFT、RL、OPD、模型合并放在一起，但它们解决的并不是同一个问题：

-   **SFT（Supervised
    Fine-Tuning）**：让模型从高质量示范中学习"应该怎样做"。
-   **RL（Reinforcement
    Learning）**：让模型在环境反馈或奖励信号下，逐步提高高价值行为出现的概率。
-   **OPD（On-Policy
    Distillation）**：让学生模型在自己的生成分布上，向教师模型学习。
-   **MOPD（Multi-Teacher On-Policy
    Distillation）**：让一个学生模型同时向多个领域专家学习，将分散在不同专家模型中的能力迁移到统一模型。
-   **模型合并（Model Merging /
    Consolidation）**：这是更宽泛的模型整合概念，既可能指参数空间中的权重组合，也可能指通过蒸馏训练得到统一模型。

这些技术可以组成一条训练流水线，但不能简单地理解为"先 SFT、再
RL、最后做一次模型合并"。更准确的理解是：**先建立共同的能力底座，再针对不同领域培养专家，最后通过在线蒸馏把专家能力迁移到一个统一的学生模型中。**

MiniMax M4 的公开训练路线很好地展示了这种思路。其 Forge V2.0
技术博客披露，M4 后训练采用"领域专家 RL +
多专家在线蒸馏（MOPD）"的两阶段路线：各领域从同一个 SFT
起点并行训练专家，随后由 MOPD 将专家能力合入统一模型。\[2\]

本文围绕这条路线，依次解释 SFT、RL、OPD/MOPD 的作用，拆解 M4
的训练数据流，并讨论这种方法与传统参数合并、MoE 架构之间的区别。

------------------------------------------------------------------------

## 一、先从 Pass@1 和 Pass@k 理解 SFT 与 RL 的差异

### 1.1 Pass@1 与 Pass@k 衡量的是什么？

假设模型需要解决一道数学题：

-   **Pass@1**：模型只回答一次，答案正确才算通过。
-   **Pass@k**：模型有 (k) 次独立尝试，只要至少有一次正确，就算通过。

如果每次采样成功的概率都是 (p)，并暂时假设各次采样相互独立，那么：

\[ `\operatorname{Pass@1}`{=tex}=p \]

\[ `\operatorname{Pass@k}`{=tex}=1-(1-p)\^k \]

例如，模型单次答对概率为 20%，那么：

\[ `\operatorname{Pass@1}`{=tex}=20% \]

\[ `\operatorname{Pass@8}`{=tex}=1-(1-0.2)\^8`\approx83.2`{=tex}% \]

这说明两个指标关注的侧面不同：

-   Pass@1 更关注模型第一次生成时能否稳定地选中正确路径。
-   Pass@k 更关注在多次采样下，模型是否存在找到正确答案的路径。

因此，Pass@k
可以作为模型可探索能力和解空间覆盖情况的一个实用指标，但它并不等于模型全部的"潜在能力边界"。采样温度、采样策略、候选之间的相关性和
(k) 的大小都会影响结果。

### 1.2 "SFT 专攻 Pass@k，RL 强化 Pass@1"从何而来？

这句话来自对论文 *From Trial-and-Error to Improvement: A Systematic
Analysis of LLM Exploration Mechanisms in RLVR* 的解读。\[1\]

该研究比较了三个模型阶段：

1.  Base：Qwen2.5-Math-7B。
2.  SFT：DeepSeek-R1-Distill-Qwen-7B。
3.  RL：在 SFT 模型基础上进一步进行 RL 训练得到的 Skywork-OR1-Math-7B。

研究观察到：

-   SFT 显著提高了
    Pass@k，说明高质量外部示范能够让模型学到新的推理模式，扩大在多次采样下能够找到正确答案的范围。
-   后续 RL 更明显地提高了 Pass@1，但 Pass@k
    基本没有同步提升，甚至在部分实验中略有下降。
-   RL 模型的答案多样性和 Rollout Branching Factor
    也出现下降，表现出更强的策略集中趋势。

这可以用"探索（Exploration）"与"利用（Exploitation）"来理解：

-   SFT
    从外部数据中引入新的行为模式，可能让模型拥有更多可生成的推理路径。
-   RL
    根据奖励信号提高高回报行为的概率，让模型更稳定地选择已经验证有效的路径。

因此，可以把这项研究的核心观察概括为：

> SFT 更容易拓宽可探索的解空间，RL
> 更容易提高已有解空间中高价值路径的利用效率。

但这不是一条普遍成立的定律。原研究也指出，SFT 和 RL
都可能让能力边界发生双向变化：一些原本可解的问题可能变得不可解，另一些问题则可能变得可解。训练并不只是单向增加能力，而是在重新配置模型的行为分布。

此外：

-   低质量、低多样性的 SFT 数据同样可能导致过拟合和能力收窄。
-   带有探索奖励、工具交互或其他探索机制的
    RL，也可能拓展模型的能力边界。
-   外部工具本身就可能引入新的解题路径，显著改变 Pass@k。

所以，"SFT 拓宽、RL
挖深"适合作为理解典型训练行为的直觉，而不应被当成不可违反的算法定律。

### 1.3 为什么要同时看 Pass@1、Pass@k 和熵？

只看 Pass@1，可能会忽略模型是否失去了其他正确解法；只看
Pass@k，也可能无法判断模型能否稳定地给出首选答案。

因此，评估训练效果时，最好同时观察：

  指标                       主要关注点
  -------------------------- --------------------------------
  Pass@1                     单次生成的成功率
  Pass@k                     多次采样下找到正确答案的能力
  Policy Entropy             Token 概率分布的不确定性
  Rollout Branching Factor   每个生成位置的有效候选分支数量
  Reward / Task Success      在目标环境中的实际任务表现

熵越高，不代表模型一定越聪明；熵越低，也不代表模型一定更好。真正重要的是：模型是否在关键决策位置保留足够的有效选择，同时能够把正确路径稳定地转化为最终答案。

原研究还讨论了 RFT（Rejection Sampling
Fine-Tuning）。其思路是先采样多个候选答案，再用验证器筛选正确答案进行微调。研究发现，通过选择高熵、高
Rollout Branching Factor
的样本，甚至适量混入负样本，可以在一定程度上保留 Pass@k。这说明 SFT、RFT
和 RL 的数据选择策略都会影响探索能力，而不只是训练算法名称本身。\[1\]

------------------------------------------------------------------------

## 二、SFT：建立共同的能力底座

### 2.1 SFT 的基本训练方式

SFT 本质上是监督学习。

给定输入 (x) 和目标回答
(y=(y_1,y_2,`\ldots`{=tex},y_T))，模型学习在给定上下文下预测下一个
Token：

\[ `\mathcal{L}`{=tex}*{`\mathrm{SFT}`{=tex}}(`\theta`{=tex}) =
-`\sum`{=tex}*{t=1}\^{T}
`\log `{=tex}`\pi`{=tex}*`\theta`{=tex}(y_t`\mid `{=tex}x,y*{\<t}) \]

其中：

-   (x)：用户问题或任务输入。
-   (y_t)：示范答案中的第 (t) 个 Token。
-   (y\_{\<t})：此前已经出现的 Token。
-   (`\pi`{=tex}\_`\theta`{=tex})：当前模型的生成策略。

训练目标是让模型生成示范数据中的目标 Token。

例如，给模型一组高质量代码示范：

``` text
输入：实现一个 LRU Cache。

示范：
1. 使用哈希表保存 key 到节点的映射。
2. 使用双向链表维护访问顺序。
3. 访问节点时将其移动到链表头部。
4. 容量超出时删除链表尾部节点。
```

模型通过大量类似示范，逐渐学习代码组织方式、算法模式、推理表达和任务处理流程。

### 2.2 SFT 在整套体系中的作用

SFT 不只是让模型"记住答案"，更重要的是为模型提供高质量的行为初始化：

1.  学会基本的任务格式和交互协议。
2.  学会此前不容易自行生成的推理模式。
3.  学会使用工具、调用接口和遵循约束。
4.  为后续 RL 提供更稳定的初始策略。
5.  为不同领域的专家提供统一的模型起点。

需要注意，SFT
的效果高度依赖数据质量。示范数据覆盖不足、错误率过高或分布过于单一，都可能限制模型后续的探索和泛化能力。

在 MiniMax M4 的路线中，共同的 SFT Checkpoint
是领域专家训练的初始化点。各领域从同一底座出发，而不是从互不相关的模型开始训练。\[2\]

------------------------------------------------------------------------

## 三、RL：在任务环境中强化高价值行为

### 3.1 从监督信号到奖励信号

SFT 的监督信号来自示范答案，而 RL 的核心信号来自奖励。

以 RLVR（Reinforcement Learning with Verifiable Rewards）为例：

1.  给模型一个任务。
2.  模型通过 Rollout 生成一个或多个候选轨迹。
3.  将轨迹提交给验证器或任务环境。
4.  根据正确性、任务完成情况等得到 Reward。
5.  根据 Reward 更新模型策略。

例如代码任务：

``` text
输入：实现一个 LRU Cache。

模型生成代码
      |
      v
编译与单元测试
      |
      +---- 测试通过 ----> 正奖励
      |
      +---- 测试失败 ----> 负奖励
      |
      v
根据奖励更新模型策略
```

与 SFT 相比，RL
不要求每一步都存在人工提供的标准答案。只要环境能够提供有效反馈，模型就可以通过反复试错来优化行为。

### 3.2 RLVR 为什么可能提高 Pass@1？

假设模型面对一道题，有三条潜在路径：

  路径           RL 前概率   RL 后概率（示意）
  ------------ ----------- -------------------
  正确路径 A           20%                 70%
  正确路径 B           10%                 20%
  错误路径 C           70%                 10%

RL 通过奖励信号提高成功路径的概率，降低错误路径的概率。

因此，模型第一次采样就选择正确路径的概率提高了。

但如果训练持续强化少数高奖励路径，模型可能减少其他路径的采样概率，导致熵和答案多样性下降。这也是前述研究观察到的典型现象。

### 3.3 为什么 M4 要做 Domain-specific RL？

不同领域的任务具有不同的奖励机制、执行环境和轨迹分布。

例如：

  领域           可能的反馈方式             典型训练环境
  -------------- -------------------------- -----------------
  Coding         编译、单元测试、隐藏测试   代码沙箱
  Mathematics    最终答案、数学验证器       数学题评测环境
  Agent          任务完成率、工具调用结果   多轮 Agent 环境
  Computer Use   页面状态、操作结果         虚拟桌面
  3D Modeling    几何约束、渲染或结构检查   3D 软件环境

这些任务不仅奖励尺度不同，生成长度和交互轮数也可能相差很大。

如果把所有任务直接混合到一个 RL 训练任务中，可能出现：

-   不同奖励尺度之间相互干扰。
-   长轨迹和短轨迹的训练吞吐差异过大。
-   不同沙箱和工具环境难以统一管理。
-   不同领域的迭代周期相互耦合。

因此，M4 选择先分领域培养专家，再统一整合。

这里要强调：M4 并不是所有领域都只使用
RL。官方披露的路线中，部分垂直领域还结合了 RFT 或 SFT。\[2\]

### 3.4 M4 Expert RL 使用 CISPO

M4 的领域专家 RL 使用 CISPO（Clipped Importance Sampling Policy
Optimization）。

官方公开的目标函数为：

\[ `\mathcal{J}`{=tex}*{`\mathrm{CISPO}`{=tex}}(`\theta`{=tex}) =
`\mathbb{E}`{=tex} `\left[
\frac{1}{\sum_i |y_i|}
\sum_i\sum_t
\operatorname{sg}
\left[
\min(r_{i,t}(\theta),c)
\right]`{=tex}A*{i,t}
`\log`{=tex}`\pi`{=tex}*`\theta`{=tex}(y*{i,t}`\mid `{=tex}x,y\_{i,\<t})
`\right`{=tex}\] \]

其中：

\[ r\_{i,t}(`\theta`{=tex}) =
`\frac{\pi_\theta(y_{i,t}\mid x,y_{i,<t})}`{=tex}
{`\pi`{=tex}*{`\mathrm{roll}`{=tex}}(y*{i,t}`\mid `{=tex}x,y\_{i,\<t})}
\]

可以从几个部分理解：

-   (`\pi`{=tex}\_{`\mathrm{roll}`{=tex}})：生成训练轨迹时使用的 Rollout
    策略。
-   (`\pi`{=tex}\_`\theta`{=tex})：当前正在优化的策略。
-   (r\_{i,t})：当前策略与 Rollout 策略在采样 Token 上的重要性采样比率。
-   (A\_{i,t})：来自奖励和优势估计的训练信号。
-   (c)：重要性权重的截断上限。
-   (`\operatorname{sg}`{=tex})：Stop
    Gradient，表示该权重只用于缩放策略梯度，不对其自身反向传播。

M4 还对组内 Token 数进行归一化，以适应不同长度的生成轨迹。

这里不必把 CISPO
理解成另一种完全不同的训练范式。它仍然属于策略优化：模型生成轨迹、计算优势，再根据优势更新策略。它的具体目标设计服务于大规模训练中的稳定性和数值正确性。\[2\]

------------------------------------------------------------------------

## 四、OPD：让学生在自己的轨迹上向教师学习

### 4.1 传统离线蒸馏的问题

知识蒸馏（Knowledge Distillation）通常是让一个 Student 学习 Teacher
的输出。

例如：

``` text
问题
 |
 +----> Teacher 生成回答
 |
 v
Student 学习 Teacher 的回答
```

这种方式很直接，但存在一个值得注意的问题：

Teacher 生成的上下文分布，与 Student 实际生成时的上下文分布可能不同。

假设 Teacher 在第三步选择了正确的数据结构，而 Student
在第三步选择了另一种结构，那么后续生成上下文就已经发生变化。

如果 Student 只在 Teacher
的轨迹上学习，训练分布和实际推理分布之间可能存在差异。

### 4.2 On-Policy Distillation 的关键变化

OPD 全称是 On-Policy Distillation，即在线策略蒸馏。

核心思路是：

**让 Student 自己生成轨迹，再让 Teacher 在 Student
实际访问到的上下文中提供指导。**

基本流程如下：

``` text
                输入任务
                   |
                   v
             Student Rollout
                   |
             生成自己的轨迹
                   |
                   v
           收集 Student Token
                   |
                   v
       Teacher 在相同上下文中打分
                   |
                   v
       计算 Teacher / Student 差异
                   |
                   v
          Distillation Objective
                   |
                   v
             更新 Student
                   |
                   +------> 下一轮 Rollout
```

与传统离线蒸馏相比，OPD
的重要区别是：训练所使用的上下文来自学生自己的策略。

这样，教师就能在学生实际会访问的状态分布上提供监督。

### 4.3 Teacher 不一定要重新生成一份完整答案

这是理解 OPD 时非常重要的细节。

假设 Student 已经生成：

``` python
def lru_cache(capacity):
    cache = {}
```

Student 接下来生成了一个 Token。

Teacher 可以在同样的上下文下，计算 Student 所生成 Token 的条件概率：

\[ `\log `{=tex}`\pi`{=tex}*E(y_t`\mid `{=tex}x,y*{\<t}) \]

Student 自己对应的概率是：

\[ `\log `{=tex}`\pi`{=tex}*S(y_t`\mid `{=tex}x,y*{\<t}) \]

二者之间的差异就可以形成蒸馏信号。

这意味着 OPD 并不一定需要 Teacher 重新生成一份完整回答。它可以直接对
Student 已经生成的 Token 进行评分。

具体采用什么概率匹配目标，取决于 OPD 的实现方式。M4 使用的是一种与 CISPO
结合的 Token 级优势信号，而不是简单地把 Teacher 的完整答案复制给
Student。

------------------------------------------------------------------------

## 五、MOPD：从一个 Teacher 扩展到多个领域专家

### 5.1 为什么需要 Multi-Teacher？

假设已经有多个领域专家：

-   Coding Expert
-   Math Expert
-   Agent Expert
-   Computer Use Expert
-   其他专业领域专家

每个专家都在自己的领域经过了专门训练。

现在的问题是：

如何让一个统一模型拥有这些专家的能力？

最直接的想法是把所有专家的参数直接平均，但这不一定能得到有效结果。

不同专家的参数更新可能存在冲突，参数空间中的简单组合也不保证模型行为能够正确组合。

MOPD 采用另一条路线：

让一个 Student
在不同领域的任务上生成自己的轨迹，再由对应的领域专家提供监督。

### 5.2 MOPD 的整体流程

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

    F --> G[Multi-Teacher On-Policy Distillation]
    H[Unified Student Rollout] --> G
    G --> I[Teacher Token Scoring]
    I --> J[CISPO-style Update]
    J --> H
    J --> K[Unified Model]
```

具体过程可以拆成六步：

1.  从共同的 SFT Checkpoint 初始化多个领域专家。
2.  各领域独立训练，得到专门的 Expert Checkpoint。
3.  冻结这些专家，作为 MOPD 阶段的 Teacher。
4.  Student 根据任务在真实环境中进行 On-Policy Rollout。
5.  根据任务领域选择对应 Teacher，对 Student 采样的 Token 进行评分。
6.  根据教师与学生之间的概率差异更新 Student。

最终，Student 通过参数更新学习多个领域专家的行为。

这里的核心是：**专家负责提供监督，学生负责生成轨迹并吸收能力。**

### 5.3 M4 的 MOPD 目标函数

M4 的一个关键设计是：MOPD 阶段直接复用 Expert RL 阶段的 CISPO
优化目标，只替换 Advantage 信号。

Expert RL 中，优势信号来自任务奖励。

MOPD 中，优势信号来自领域专家和 Student 对同一个 Token 的概率判断差异：

\[ A\_{i,t}\^{(d)} = `\operatorname{clip}`{=tex} `\left`{=tex}(
`\log`{=tex}`\pi`{=tex}*{E_d}(y*{i,t}`\mid `{=tex}x,y\_{i,\<t}) -
`\log`{=tex}`\pi`{=tex}*{`\mathrm{roll}`{=tex}}(y*{i,t}`\mid `{=tex}x,y\_{i,\<t}),
-c_A^-,c_A^+ `\right`{=tex}) \]

其中：

-   (E_d)：领域 (d) 对应的冻结专家。
-   (`\pi`{=tex}\_{`\mathrm{roll}`{=tex}})：生成当前轨迹的 Student
    策略。
-   (y\_{i,t})：Student 实际采样的 Token。
-   (c_A^-)、(c_A^+)：优势信号的裁剪边界。

直观理解：

  Teacher 与 Student 的概率差异   含义
  ------------------------------- -------------------------------------
  Teacher 给该 Token 更高概率     专家认为该行为更符合自己的策略
  二者概率接近                    Student 与专家在该 Token 上判断接近
  Teacher 给该 Token 更低概率     专家认为该行为不如自己的策略典型

随后，这个优势信号被放入 CISPO 目标函数，参与 Student 的策略更新。

因此，MOPD 并不是简单的 KL 蒸馏，也不是把 Teacher 的完整 logits
直接复制给 Student，而是将教师与学生在采样 Token
上的对数概率差异转化为策略优化信号。

### 5.4 为什么只计算 Student 采样 Token 就够了？

在大模型规模下，计算和传输完整词表的 logits 代价很高。

假设词表大小约为 200,000，那么每个 Token
位置都计算、传输完整词表分布，会带来非常大的开销。

M4 的做法是：

1.  Student 先生成实际采样的 Token。
2.  Teacher 在相同上下文下进行一次 batched prefill。
3.  只计算这些已采样 Token 的对数概率。
4.  用概率差异构造 Advantage。
5.  更新 Student。

这避免了传输完整词表 logits 的巨大成本。

MiniMax 官方披露，在 M4 的 3T 规模训练中，仅使用 sampled-token
级别的监督就足以让 Student 达到专家水平；引入 top-k logit
matching、advantage normalization 等额外 OPD
改动，在其消融实验中收益有限。

此外，MOPD 阶段不需要像 RLVR 一样对每条 Rollout 轨迹执行任务级 Reward
验证。只要在线轨迹没有触发 error，就可以进入训练。据官方披露，超过 97%
的生成 Token 都能转化为有效梯度更新。\[2\]

这也是 MOPD
在大规模专家合入中非常有价值的一点：它把专家能力转化成了密集的 Token
级训练信号。

------------------------------------------------------------------------

## 六、MiniMax M4 的完整训练过程

现在把前面的概念放到 M4 的实际流程中。

### 6.1 第一阶段：共同 SFT 起点

M4 首先有一个共同的 SFT Checkpoint。

所有领域专家都从这个起点出发。

共同初始化的意义在于：

-   模型架构一致。
-   参数具有相同的初始来源。
-   不同领域的训练可以独立推进。
-   后续专家切换和权重差异管理更容易实现。

### 6.2 第二阶段：并行培养领域专家

各个领域独立开展训练：

``` text
                  Shared SFT
                      |
          +-----------+-----------+
          |           |           |
          v           v           v
      Coding RL    Math RL     Agent RL
          |           |           |
          v           v           v
      Coding E     Math E      Agent E
          |           |           |
          +-----------+-----------+
                      |
                Other Experts
```

各领域可以使用不同的任务数据、奖励函数、验证器和执行环境。

M4 官方披露，最终交付集合包含 28
个领域专家，但在研发过程中，实际训练、迭代、替换和合入的专家数量更多。

这意味着 28 并不是训练期间所有专家的总数，而是最终交付集合中的专家数量。

### 6.3 第三阶段：MOPD 统一合入

专家模型训练完成后，冻结专家参数，开始统一 Student 的训练。

一次典型的 MOPD 迭代可以理解为：

``` text
任务输入
   |
   v
Student 在任务环境中 Rollout
   |
   v
记录 Student 的生成轨迹
   |
   v
根据任务领域选择 Teacher
   |
   v
Teacher 对 Student 采样 Token 计算 LogProb
   |
   v
计算 Teacher - Student LogProb Gap
   |
   v
构造 Advantage
   |
   v
CISPO 更新 Student
   |
   v
进入下一轮 Rollout
```

注意：Student 并不是在推理时同时调用所有 Teacher。

Teacher
只在训练过程中提供监督。最终部署时，目标是得到一个统一模型，而不是把 28
个领域专家全部放在推理链路中。

### 6.4 第四阶段：持续迭代

M4 这套方法还有一个很重要的特点：专家可以独立迭代。

例如：

-   Coding Expert 训练出更强版本，可以替换旧专家。
-   Math 领域发现新的训练方法，可以独立更新。
-   新增一个领域时，可以训练新专家，再加入下一轮 MOPD。
-   合入后的 Unified Model 又可以作为下一轮专家训练的更强起点。

因此，整个体系形成了一个循环：

``` mermaid
flowchart TD
    A[Unified Model V1]
    A --> B[发现能力短板]
    B --> C[训练或更新领域专家]
    C --> D[MOPD 合入]
    D --> E[Unified Model V2]
    E --> F[评估与发现新短板]
    F --> C
```

这使模型研发从一次性的训练任务，转变为持续迭代的能力工程。

------------------------------------------------------------------------

## 七、MOPD 与模型合并到底有什么区别？

"模型合并"容易被理解成把多个模型的权重直接拼在一起，但实际有几种不同的技术路线。

### 7.1 参数空间合并：Weight Merging

假设有两个模型，它们都从共同底座 (`\theta`{=tex}\_0) 出发：

\[ `\theta`{=tex}\_A=`\theta`{=tex}\_0+`\Delta`{=tex}\_A \]

\[ `\theta`{=tex}\_B=`\theta`{=tex}\_0+`\Delta`{=tex}\_B \]

一种简单的参数合并方式是：

\[ `\theta`{=tex}\_{`\mathrm{merge}`{=tex}} =
`\theta`{=tex}\_0+`\alpha`{=tex}`\Delta`{=tex}\_A+`\beta`{=tex}`\Delta`{=tex}\_B
\]

其中：

-   (`\Delta`{=tex}\_A)：模型 A 的参数增量。
-   (`\Delta`{=tex}\_B)：模型 B 的参数增量。
-   (`\alpha`{=tex},`\beta`{=tex})：不同模型增量的组合权重。

这类方法直接在参数空间中组合能力。

优点是可能不需要重新进行完整的蒸馏训练；缺点是不同任务的参数更新可能发生冲突，简单线性组合也不保证模型行为能够正确组合。

### 7.2 行为层面的合入：MOPD Consolidation

MOPD 不直接平均专家参数。

它让专家提供行为监督，由 Student 通过训练吸收专家能力：

\[ {E_1,E_2,`\ldots`{=tex},E_n} `\xrightarrow{\mathrm{MOPD}}`{=tex} S \]

这里：

-   (E_i)：领域专家模型。
-   (S)：统一 Student。

因此，MOPD 更准确地说是一种基于多教师在线蒸馏的模型能力整合方法。

它不是一次性的参数操作，而是一个持续优化学生参数的训练过程。

### 7.3 M4 的 MoE 专家与领域专家不是一回事

还有一个非常容易混淆的概念：

**M4 本身是一个 MoE 模型，但 MOPD 中的 Domain Experts 不等于 MoE 内部的
Experts。**

两者的区别：

  概念                   Domain Expert                   MoE Expert
  ---------------------- ------------------------------- ---------------------------
  所属层次               独立训练的领域模型              单个模型内部的子网络
  主要职责               在特定领域提供教师监督          参与模型内部计算
  训练方式               可独立进行领域 RL / SFT / RFT   作为 MoE 架构的一部分训练
  使用时机               MOPD 训练阶段                   模型推理和训练阶段
  最终是否必须单独部署   不一定                          由模型架构决定

M4 的公开模型信息显示，其架构为 MoE，总参数量约 2.74T，每 Token
激活参数约 66B，上下文窗口为 1M Token。\[3\]

因此，M4 同时涉及两种不同层次的专家：

1.  MOPD 中作为教师的领域专家模型。
2.  M4 自身 MoE 架构内部的路由专家网络。

不能因为二者都叫 Expert，就认为它们是同一种东西。

------------------------------------------------------------------------

## 八、为什么 M4 的 MOPD 还需要长上下文分阶段训练？

MOPD 有一个很实际的问题：长轨迹上的 Context Drift。

假设领域专家能够处理 512K Token 的任务。

如果从训练第一天开始，就让 Student 直接模仿完整的 512K
轨迹，会发生什么？

``` text
Teacher:
正确决策 -> 正确工具调用 -> 正确观察 -> 正确收尾

Student:
微小偏差 -> 状态变化 -> 后续偏差累积 -> 分布漂移
```

在多轮 Agent 任务中，前面某个动作的微小差异可能改变后续工具返回结果。

轨迹越长，Student 与 Teacher 的状态分布可能越不一致。

这就是 Context Drift。

如果直接对完整轨迹进行
MOPD，后半段可能已经偏离专家熟悉的状态分布，导致教师信号质量下降。

### 8.1 Staged Horizon Expansion

M4 使用分阶段扩展上下文长度的策略：

1.  先在 32K 等短窗口训练。
2.  让 Student 先学会专家的核心行为。
3.  再根据领域需求扩展到 64K 或 128K。
4.  补充长程任务后半段的验证和收尾能力。

为什么这样有效？

因为 OPD 在 Token 级别提供密集监督，Student
不需要一开始就接触完整长轨迹，才能学习专家的条件概率分布。

MiniMax 官方披露：

-   在 DeepSWE v1.1、ProgramBench 和 AutomationBench
    上，短前缀阶段使用完整长度训练约 10%--15% 的加速卡时，就能弥合 80%
    以上的专家差距。
-   进一步扩展上下文后，使用不到 40% 的算力即可追平或略超专家。
-   相比之下，从一开始就进行全长度训练的方案，即使消耗超过 2.5
    倍算力，仍未追平。\[2\]

这说明 MOPD
不仅仅是一个损失函数问题，还涉及轨迹生成、上下文长度、Rollout
调度和训练吞吐。

------------------------------------------------------------------------

## 九、为什么 M4 需要 Forge 这样的大规模训练基础设施？

如果只看算法，可能会认为 M4 的训练过程就是：

``` text
Rollout -> Teacher Scoring -> Loss -> Backward
```

但在 3T 规模、长上下文、多轮 Agent
交互和多专家并行的情况下，真正的瓶颈远不止反向传播。

Forge V2.0 的技术博客披露，M4 的研发涉及 10,000
加速器规模，日常并行运行数十组 Domain-Expert RL 与 MOPD 实验。\[2\]

这里有几个关键基础设施设计。

### 9.1 AFlow：统一管理 Agent 和任务环境

不同领域使用的 Agent Harness 和 Sandbox 不一样。

例如：

-   Coding 需要代码执行环境。
-   Computer Use 需要虚拟桌面。
-   3D Modeling 需要图形软件环境。
-   Agent 任务需要多轮工具交互。

AFlow 将 Agent 执行与环境管理从 Forge
中拆分出来，通过统一的网关和任务描述接入不同 Harness、Sandbox
和判分服务。

这样，不同领域可以独立迭代任务定义，而不必把所有环境逻辑耦合到训练框架中。

### 9.2 Predictive Rollout Scheduling：提前预测推理负载

Agent Rollout 的长度差异非常大：

-   有些任务很快结束。
-   有些任务需要多轮工具调用。
-   有些任务会生成很长的上下文。
-   有些任务会因为沙箱执行而长时间等待。

如果采用固定的 Prefill / Decode
资源比例，很容易出现部分资源空闲、另一部分资源拥塞的问题。

Forge 通过 AFlow 维护 Session
状态，并预测工具调用耗时、输出长度和剩余轮数，再由全局 Scheduler 调整
Prefill / Decode 的资源配比。

官方披露，该方案在 M4 上实现了 5--10 秒的原地 P/D 热切换，并提高了
Rollout 阶段的有效吞吐。\[2\]

### 9.3 Semi-Async 与 Fast MegaEngine：处理长尾轨迹

传统训推共卡模式在进入训练阶段后，通常需要暂停未完成的轨迹。

但长程 Agent 任务可能仍然在执行工具调用。

完全异步虽然能继续生成轨迹，却会带来更难控制的 Off-policy 偏差。

Forge 使用 Semi-Async：

-   大部分节点仍然在 Rollout 和 Trainer 角色之间切换。
-   保留少量算力继续执行未完成的长尾轨迹。
-   使用 Fast MegaEngine 加速长尾推理。
-   尽可能减少等待和训练窗口阻塞。

这对于 MOPD 尤其重要，因为 Student 的 Rollout 和多个 Teacher
的评分需要相互配合。

### 9.4 Checkpoint Service：让多个专家快速切换

一个 MOPD 实验可能同时有 40 多个领域专家参与 Student 轨迹评分。

如果每个专家都独占一组推理实例，会导致资源利用率很低：

-   Coding 任务多时，Coding Expert 很忙。
-   Math 任务少时，Math Expert 的实例可能大量空闲。
-   不同领域的请求量还会随训练进程变化。

因此，Forge 使用专家热切换，让多个专家时分复用同一批实例。

其流程大致是：

``` text
专家权重
   |
   v
文件存储
   |
   v
预加载到分布式存储池
   |
   v
Expert Scheduler 发出切换指令
   |
   v
通过 RDMA 拉取对应权重分片
   |
   v
目标推理实例加载新专家
   |
   v
为 Student 轨迹计算 LogProb
```

进一步地，因为不同领域专家都从同一个基座模型微调而来，可以预先计算它们之间的权重差异（Delta）。

切换时只需要传输压缩后的权重差异，而不必每次都传输完整模型。

MiniMax 披露，压缩后的权重 Delta 约为完整权重的 1%--10%，3T
模型的专家切换时间被压缩到 10 秒以内。\[2\]

这使得多专家并行评分不必为每个 Teacher 永久预留一套完整推理资源。

------------------------------------------------------------------------

## 十、这套体系的局限与值得继续研究的问题

SFT、RL、OPD 和 MOPD 组合起来很强，但它们并不会自动解决所有问题。

### 10.1 多个专家之间可能存在能力冲突

例如：

-   Coding Expert 偏向一种代码组织方式。
-   Agent Expert 更关注工具调用效率。
-   General Expert 更倾向于保守回答。

这些行为在某些任务中可能并不一致。

即使它们都来自同一个 SFT
底座，训练后的参数和行为分布也可能发生较大变化。

需要进一步研究：

-   如何判断多个 Teacher 的指导是否冲突？
-   是否需要按领域动态调整教师权重？
-   是否需要在跨领域任务中引入额外的统一监督？

### 10.2 MOPD 不保证保留专家的全部探索能力

如果 Teacher 本身具有较高的 Pass@k，而 Student 主要学习 Teacher
最常见的高概率行为，那么 Student 未必能完整保留 Teacher 的多样性。

因此，不能只看 MOPD 后 Student 的 Pass@1 是否追平专家。

还需要评估：

-   Pass@k 是否下降？
-   Policy Entropy 是否明显降低？
-   Rollout Branching Factor 是否发生变化？
-   Student 是否能够生成专家之外的新解法？
-   跨领域任务的泛化能力是否保留？

### 10.3 Teacher 的能力上限也会成为 Student 的限制

OPD 能够迁移 Teacher 的行为能力，但 Teacher 的盲点也可能被带入 Student。

如果一个领域专家在某类任务上存在系统性错误，Student
可能会学习到这些错误。

因此，专家模型不能只根据单一 benchmark
选择，还应考察任务覆盖、稳定性和失败模式。

### 10.4 Student 的容量和遗忘问题

多个领域的能力被压缩到一个 Student 中，可能出现：

-   领域 A 的训练损害领域 B 的能力。
-   新专家合入后旧能力发生退化。
-   Student 无法在有限参数容量下完整表示所有专家的行为。
-   领域边界不清晰，导致 Teacher 路由错误。

因此，合入之后仍然需要跨领域评测、回归测试和遗忘检测。

------------------------------------------------------------------------

## 十一、总结：把四种技术放到同一张图里

可以把整个体系理解为四个层次：

  技术   主要解决的问题             监督信号              作用
  ------ -------------------------- --------------------- --------------
  SFT    模型应该怎样做？           高质量示范            建立能力底座
  RL     怎样获得更高任务回报？     Reward / Advantage    强化领域能力
  OPD    怎样向更强的模型学习？     Teacher 的行为分布    迁移能力
  MOPD   怎样向多个领域专家学习？   多个 Teacher 的监督   统一模型合入

最终可以概括成下面这条路线：

``` mermaid
flowchart TD
    A[Base Model / Mid-training]
    A --> B[Shared SFT Checkpoint]

    B --> C1[Coding Expert]
    B --> C2[Math Expert]
    B --> C3[Agent Expert]
    B --> C4[Other Experts]

    C1 --> D[Frozen Domain Teachers]
    C2 --> D
    C3 --> D
    C4 --> D

    E[Student On-Policy Rollout] --> F[Teacher Token Scoring]
    D --> F
    F --> G[MOPD / CISPO Update]
    G --> E
    G --> H[Unified Model]

    H --> I[Cross-domain Evaluation]
    I --> J[New Expert Training]
    J --> D
```

我的核心理解是：

1.  **SFT 负责建立能力底座。**
    它通过外部示范让模型学会新的行为和推理模式。
2.  **RL 负责强化领域能力。**
    它通过环境反馈，让模型更稳定地执行高回报行为。
3.  **OPD 负责能力迁移。** 它让 Student 在自己的生成分布上向 Teacher
    学习。
4.  **MOPD 负责多专家整合。** 它将多个领域专家的行为监督汇聚到一个统一
    Student 中。
5.  **模型合入是持续训练过程，而不只是参数平均。**
    专家可以独立迭代，统一模型也可以成为下一轮专家训练的新起点。

MiniMax M4 值得关注的地方，不只是它采用了某个 RL
算法，而是把领域专家训练、在线策略蒸馏、长上下文扩展、专家热切换和大规模训推基础设施组合成了一套可持续迭代的能力工程。

从这个角度看，后训练正在从"用一种方法把一个模型训得更强"，逐渐演进为：

**并行培养多个专业能力，再通过在线蒸馏把它们持续整合进统一模型。**

------------------------------------------------------------------------

## 参考资料

1.  [SFT 专攻 Pass@k，RL 强化 Pass@1？------深挖 RLVR
    探索机制](https://roger-lv.github.io/2025/08/21/2025-08-21-SFT%E4%B8%93%E6%94%BBPass@k%EF%BC%8CRL%E5%BC%BA%E5%8C%96Pass@1/)
2.  [Forge V2.0：支撑 MiniMax M4 的万卡 Agent RL
    系统与算法](https://www.minimax.cn/blog/forge-v2)
3.  [MiniMax-M4 GitHub
    Repository](https://github.com/MiniMax-AI/MiniMax-M4)
4.  [From Trial-and-Error to Improvement: A Systematic Analysis of LLM
    Exploration Mechanisms in RLVR](https://arxiv.org/abs/2508.07534)
## 附录：同一个 Token，换一位 Teacher 再更新一次

在同一个前缀后，假设词表只有 A、B，Student 的初始概率各为 0.5。这次已经采到了 A。固定这条轨迹，做两次独立实验；每次都从相同的 Student 开始，只换给 A 打分的 Teacher。这里手工设置 Teacher 概率，用两个可训练的 logits 表示 Student，直接观察一次梯度更新的效果。

实验在 CPU 上用 PyTorch 2.8.0、双精度运行。先算 `log P(Teacher 选 A) − log P(Rollout 选 A)`，再把优势裁剪到 [−0.5, 0.5]。只更新一次，当前策略与采样策略相同，重要性比率为 1。将权重和优势视为常量，用学习率 0.2 对两个 logits 做一次梯度下降。表中是脚本输出。

| Teacher 给 A 的概率 | 对数概率差 | 裁剪后的优势 | 更新后 Student 给 A 的概率 |
| ---: | ---: | ---: | ---: |
| 0.80 | +0.470004 | +0.470004 | 0.523483 |
| 0.20 | −0.916291 | −0.500000 | 0.475021 |

第一组中，Teacher 比 Student 更偏好已经出现的 A，更新后 Student 在同一前缀下选择 A 的概率上升。第二组的轨迹和 Token 完全相同，换一位打分的 Teacher，梯度方向就反过来。负向优势还触及了裁剪下限，所以实际参与更新的是 −0.5。

这是对正文第 5.3 节中**单个采样位置的监督信号**做的小规模验证。两组独立起步，表中数值来自手工指定的教师分布；这里没有运行 MiniMax M4，也没有测量多领域训练后的能力或吞吐。在装有 PyTorch 的环境中运行 `python mopd-token-feedback.py` 可以重算结果，脚本还会用解析解核对两次更新。[下载实验脚本](/examples/mopd-token-feedback.py)
