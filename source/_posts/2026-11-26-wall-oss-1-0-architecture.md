---
title: 'WALL-OSS-1.0 架构解析：从离散动作 Token 到实时连续控制'
date: 2026-11-26 10:49:34
tags: [具身智能, VLA, WALL-OSS, Flow Matching, 推理优化]
categories: AI Infra
description: '以抓取红杯子为例，拆解 WALL-OSS-1.0 的原生 VLA 预训练、X-Tokenizer、连续动作专家、实时分块和多机器人推理。'
cover: /img/illustrations/motion-trace-small.webp
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
mathjax: false
katex: true
---

“把红杯子拿起来”，对机器人来说是一条带时间约束的指令。它需要先认出杯子，判断从哪里接近、怎样闭合夹爪，然后在手臂仍在运动时生成下一段控制指令。指令理解、连续轨迹生成和控制时序分别对应三个工程问题。

自变量机器人于 2026 年 11 月 23 日发布的 WALL-OSS-1.0，把这三个问题放进一套两阶段架构。Stage 1 从 Qwen3.5 起步，用离散动作 Token 联合训练视觉、语言与动作。Stage 2 加入 Flow Matching 动作专家，把共享的视觉语言上下文变成连续动作块。部署时，Real-Time Chunking（RTC）让下一块动作的推理与当前执行重叠。本文从一个抓取例子出发，沿这条链路看训练、生成和执行如何衔接。[WALL-OSS-1.0 官方技术报告][wall]

<!-- more -->

<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.css" integrity="sha384-5TcZemv2l/9On385z///+d7MSYlvIEw9FuZTIdZ14vJLqWphw7e7ZPuOiCHJcFCP" crossorigin="anonymous">

<style>
#article-container .katex-display {
  overflow-x: auto;
  overflow-y: hidden;
  padding: .2em 0;
}
#article-container .katex-display > .katex {
  min-width: 100%;
  width: max-content;
}
</style>

## 1. 两个阶段和两种动作表示

```mermaid
flowchart TD
    accTitle: WALL-OSS-1.0 两阶段架构
    accDescr: Stage 1 联合训练视觉、语言与离散动作。Stage 2 由动作专家生成连续动作，并通过 RTC 接入执行。
    traj["连续轨迹"] --> tok["X-Tokenizer"]
    obs["视觉语言与执行上下文"] --> backbone["Stage 1 · Qwen3.5"]
    tok -->|离散动作| backbone
    backbone -->|共享上下文| expert["Stage 2 · 动作专家"]
    expert -->|Flow Matching| chunk["连续动作块"]
    chunk --> rtc["RTC · 异步执行"]
    classDef core fill:#243e4e,stroke:#70899b,color:#f6f8fa
    classDef io fill:#e7edf1,stroke:#70899b,color:#17232e
    class backbone,expert core
    class traj,tok,obs,chunk,rtc io
```

图中箭头表示训练与执行阶段的信息流。离散动作词表是 Stage 1 的训练接口。在主模型的执行路径上，Action Expert 直接生成连续动作块。在从 Stage 1 权重延伸出来的 AR 变体中，离散编码才重新承担在线动作输出的角色。这个区别会改变推理系统的瓶颈，后文再看各自的执行方式。[两阶段架构与 AR 变体][wall]

## 2. Stage 1 如何让动作进入预训练

### 2.1 共享骨干和监督目标

这里的「原生」描述的是 WALL-OSS-1.0 自身的联合预训练。模型用已有的 Qwen3.5 权重初始化，图像和视频通过视觉编码器、投影接口进入共享表征，指令、机器人状态、执行历史和参考示范提供上下文。连续动作则经改进版 X-Tokenizer 编成序列。联合训练更新视觉编码器、投影接口和骨干网络，动作 Tokenizer 保持冻结，使同一段动作的离散监督在这一阶段保持稳定。[官方训练架构][wall]

Qwen3.5 的公开配置可用于理解基座的结构。例如，Transformers 文档中列出的稠密变体，每三个 Gated DeltaNet 层配一个全量 Gated Attention 层。WALL-OSS-1.0 报告确认了初始化来源，逐层连接和参数配置仍以它自己的披露为准。[Qwen3.5 架构文档][qwen]

在序列训练中，设 $x_i$ 为第 $i$ 个预测目标，$\mathcal M$ 为参与监督的位置，$c$ 为给定的视觉等条件。下一 Token 预测可写成：

$$
\mathcal L_{\mathrm{NTP}}
=-\sum_{i\in\mathcal M}\log p_\theta(x_i\mid x_{<i},c).
$$

同一种损失可以监督语言答案，也可以监督动作编码。任务变化体现在输入上下文和目标位置上。比如识别杯子时，目标可能是一段文字。给定观测和指令预测抓取轨迹时，目标是一段动作 Token。给定一条候选轨迹时，模型还可以学习描述、评价或纠正动作。

| 训练场景 | 条件 | 目标 |
| --- | --- | --- |
| 视觉问答 | 图像、问题 | 文本答案 |
| 动作预测 | 观测、指令或执行历史 | 动作 Token |
| 动作描述与识别 | 编码轨迹或视频 | 语言描述或动作语义 |
| 动作评价与纠正 | 观测、候选或受扰动轨迹 | 动作评价或修正后的动作 |
| 上下文学习 | 参考示范、当前场景 | 当前场景对应的动作 |

报告把训练数据分为通用视觉语言、动作预测和关联动作与语义的数据。按报告采用的八项 VLM 基准及相同模板，Stage 1 的主指标等权平均为 79.2%，基座为 79.4%。这组对照说明联合训练后，在该评测口径下保留了大部分通用能力。[训练任务与基准对照][wall]

### 2.2 X-Tokenizer 如何编码一段轨迹

把一段连续动作记为 $A\in\mathbb R^{T\times D}$，其中 $T$ 是动作帧数，$D$ 是每帧维度。编码器先沿时间轴压缩，再把短序列中的每个 latent 向量做残差向量量化。以一个向量 $z$ 为例，令初始残差 $r_0=z$，第 $j$ 层选出最接近当前残差的码本向量：

$$
q_j=\arg\min_k \left\|r_j-e_{j,k}\right\|_2^2,
\qquad r_{j+1}=r_j-e_{j,q_j}.
$$

四层码本的重建向量为 $\hat z=\sum_{j=0}^{3}e_{j,q_j}$。保存的是每层选中的索引 $q_j$，解码时再从码本查回向量并还原动作。每层只需处理上一层留下的误差，因此早期编码可以保留较粗的结构，后续编码继续补偿重建误差。

X-Tokenizer 将这一过程设计成 Semantic Residual Quantizer（SRQ）。训练结合视觉语言特征对齐、动作重建和下一帧 VLM 特征预测。粗层编码因此可承载更多动作意图，后续层补足运动学差异。比如双臂与单臂都可能出现接近杯子的动作语义，原地转腕的幅度和末端轨迹仍需要各自的运动细节。这种分工由训练形成，码本索引本身没有人工命名的动作标签。[X-Tokenizer 方法说明][xt-method]

| 公开 X-Tokenizer 模型卡配置 | 数值 |
| --- | --- |
| 时间压缩倍率 | 4 倍 |
| 残差量化层数 | 4 层 |
| 每层码本大小 | 2,048 个向量 |
| 统一动作布局 | 26 维，覆盖双臂末端、底盘、升降和头部 |
| 模型卡列出的机器人形态配置 | 18 种 |
| 推理支持的动作块长度 | 8–64 帧 |

在这个配置下，32 帧、26 维的轨迹有 832 个连续标量。时间轴压到 8 个 latent 位置，每个位置用 4 个量化索引，共 32 个离散索引。这里数的是表示元素，索引和连续标量的位宽、重建误差以及附加状态都需要另算。上述参数属于公开 X-Tokenizer checkpoint，WALL-OSS-1.0 使用的改进版以主模型接口披露为准。[X-Tokenizer 模型卡][xt-card] · [WALL-OSS-1.0 技术报告][wall]

## 3. Stage 2 如何生成连续动作块

<figure class="research-plate">
<a href="/img/illustrations/motion-trace.webp" data-fancybox="gallery"><img src="/img/illustrations/motion-trace.webp" srcset="/img/illustrations/motion-trace-small.webp 480w, /img/illustrations/motion-trace.webp 1320w" sizes="(max-width: 900px) 92vw, (max-width: 1250px) 68vw, 820px" width="1320" height="880" loading="lazy" decoding="async" alt="夹爪的几个位置沿一条蓝色弧线依次靠近红杯。"></a>
<figcaption>以抓杯为例，几个夹爪残影标出沿途的姿态，曲线表示接近杯口的一段运动。动作专家一次生成一段连续控制指令。</figcaption>
</figure>

### 3.1 MoT 和 Flow Matching 的分工

MoT（Mixture of Transformers）为不同处理路径提供专用 Transformer 参数，同时允许信息交互。作为对照，许多语言模型中的稀疏 MoE 主要是在 FFN 层把 Token 路由到专家。WALL-OSS-1.0 报告披露的接口是共享骨干向 Action Expert 提供视觉语言上下文，由专家生成连续控制轨迹。哪些层共享、QKV 怎么投影、具体注意力矩阵长什么样，公开报告未给出逐层配置。[MoT 论文][mot] · [WALL-OSS-1.0 技术报告][wall]

动作专家的目标是学习条件轨迹分布。用标准线性路径举例，给定训练轨迹 $A_1$，采样同形状的高斯噪声 $A_0$，再沿生成时间 $\tau\in[0,1]$ 插值。此时目标速度沿该样本路径为常数：

$$
A_\tau=(1-\tau)A_0+\tau A_1,
\qquad \frac{\mathrm d A_\tau}{\mathrm d\tau}=A_1-A_0.
$$

令 $c$ 表示视觉语言上下文，$s$ 表示可用的机器人状态。专家回归给定位置和条件的速度场：

$$
\mathcal L_{\mathrm{FM}}=
\mathbb E\left[\left\|v_\theta(A_\tau,\tau,c,s)-(A_1-A_0)\right\|_2^2\right].
$$

推理从噪声开始，沿学习到的速度场数值积分，得到一段连续动作。$\tau$ 走的是生成过程，动作块的 $H$ 个时间步走的是真机控制时钟。以 50 Hz、$H=50$ 为例，输出覆盖 1 秒的计划动作，机器人可以在收到下一次推理结果前执行其中一部分。这里的线性插值、控制频率和动作时域用于解释原理，主模型的积分器和步数未在报告中完整公开。[Flow Matching 论文][fm] · [动作专家官方说明][wall]

### 3.2 同一段轨迹里的状态与指令

控制命令和测得的运动是两条相互关联的数据流。命令可以要求夹爪移到指定位置，传感器记录的实际轨迹还会受到接触、负载、控制器和机械约束影响。将两条流分开，训练就可以改变哪些数据给模型当条件、哪些数据作为预测目标。模型还可以接收参考位姿、控制频率等硬件上下文。[官方轨迹建模说明][wall]

| 任务 | 典型条件 | 预测目标 |
| --- | --- | --- |
| 策略学习 | 观测、指令、历史状态 | 未来控制指令 |
| 状态预测 | 历史运动状态 | 未来运动状态 |
| 联合预测 | 观测和历史轨迹 | 未来状态及控制指令 |
| 正向动力学 | 当前状态、控制指令 | 指令作用后的状态 |
| 逆向动力学 | 当前状态、目标状态 | 达到目标的控制指令 |

UMI 用手持夹具采集示范，能带来更多运动轨迹。原始轨迹可以监督状态预测，经过对齐且具备可靠动作标签的数据亦可提供策略监督，真机轨迹则可直接记录控制命令。正向与逆向任务学习的是运动状态和控制之间的关系，其覆盖范围取决于实际提供给模型的状态变量。[UMI 论文][umi] · [官方轨迹建模说明][wall]

### 3.3 一次视觉语言前向，多份动作监督

一份图像和指令可以配多个轨迹训练块。每个块各自采样任务、历史长度、预测时域、动作前缀和 Flow Matching 噪声。模型只计算一次公共视觉语言上下文，并让多个块共享 Action Expert 权重。Attention Mask 允许各块读公共上下文，同时隔开不同块的轨迹 Token，避免某个块从另一个块的条件或目标里得到答案。[共享上下文训练][wall]

假设公共前向的成本为 $C_v$，每个动作块成本为 $C_a$，共有 $N$ 个训练块。这部分前向的粗略预算为：

$$
C_{\mathrm{independent}}=N(C_v+C_a),
\qquad C_{\mathrm{shared}}=C_v+NC_a.
$$

若 $N=4$、$C_v=80$、$C_a=20$，预算由 400 降至 160，理论上少算 60%，成本比为 2.5 倍。这只计算可复用的前向份额。实际训练还取决于块掩码能否被内核有效执行、激活显存、反向传播和通信。这个优化发生在同一训练前向中，复用对象是共享上下文；推理服务的 Prefix KV Cache 则复用历史计算得到的键值缓存。

## 4. RTC 如何让推理和控制并行

动作分块解决了高频控制下的推理调用频率。实际执行还有一个时序问题。假设机器人正在执行动作块 A，等 A 播完才开始算 B，控制队列可能断供。提前算 B 可以减少等待，但 B 也要从 A 在推理期间能到达的位置继续，才能减轻换块时的轨迹跳变。

WALL-OSS-1.0 训练时把长度可变的一段未来指令保留为无噪声前缀，Flow Matching 负责生成其后尚未确定的部分。部署时，以当前已经承诺执行的动作作为该前缀。模型计算后缀的同时，机器人继续消费旧队列里的指令。RTC 文献还讨论了推理阶段的动作补全和在训练阶段直接学习前缀条件两条路径。[WALL-OSS-1.0 的 RTC 说明][wall] · [推理期 RTC 论文][rtc] · [训练期动作条件论文][train-rtc]

```text
机器人执行  已提交的动作前缀 ──────────────► 接上新后缀
模型推理    读取观测和已提交前缀 ─► 生成后缀 ─┘
```

作为量级示例，若控制周期为 20 ms，而发起请求到控制器拿到结果用时约 100 ms，这段时间内大约要消费 5 个动作时间步。服务端排队、网络往返和控制器调度都会影响真正要覆盖的前缀长度。RTC 的收益来自让这段时间有动作可执行，部署时仍要测动作队列耗尽、超时和控制连续性。

## 5. Gen 和 AR 分别改了什么

### Gen 把更多视频纳入训练

第一视角视频能显示手怎样使用工具、接触后物体如何变化，通常无法直接提供适配目标机器人的精确控制标签。Gen 保留共享 VLM 和 Action Expert，再加入 Generation Expert。精确的机器人数据和对齐后的 UMI 仍提供直接的策略监督。生成分支根据数据质量利用动作和未来视觉状态，缺少动作标签的视频也能用于视觉预测。生成监督通过反向传播影响共享表征。官方报告说明，推理部署保留 VLM 和两个专家，外部生成模型 WAM 只在训练期间使用。[WALL-OSS-1.0-Gen][wall]

### AR 等一段编码就开始解码

AR 从 Stage 1 权重扩展，直接自回归输出残差编码，再由因果 Action Decoder 还原连续指令。它采用 `time_major` 顺序。第一个时间段的各层残差码先全部到齐，然后才进入第二段。因此解码器可以先交付第一段，机器人执行时模型继续生成后续 Token。模型与解码器各自维护缓存，RTC 再把解码输出接入异步动作队列。[WALL-OSS-1.0-AR][wall] · [公开 Tokenizer 的序列布局][xt-card]

```text
时间优先顺序    [t0 的 q0, q1, q2, q3] → [t1 的 q0, q1, q2, q3] → …
执行交付        └─ 解码并交付 t0        └─ 解码并交付 t1
```

图中四层码本沿用公开 Tokenizer 的例子。两条生成路线对应不同的服务指标。Flow Matching 路线需要关注整块动作和迭代计算的延迟；AR 路线还要同时看首段可执行动作延迟、后续段的供给速率和解码成本。文本模型常用的每秒 Token 数只覆盖其中一部分。

| 模型或训练产物 | 主要机制 | 用途 |
| --- | --- | --- |
| Stage 1 | Qwen3.5 与离散动作 Token 联合预训练 | 初始化连续动作主模型与 AR 路线 |
| WALL-OSS-1.0 | MoT 与 Flow Matching Action Expert | 通用连续动作生成 |
| Lite / Nano | 官方标称分别为 4B / 2B | 降低微调或部署的算力开销 |
| Gen | Action Expert、Generation Expert 与训练期 WAM | 引入第一视角视频等生成式监督 |
| AR | 自回归动作 Token、因果增量解码与 RTC | 流式交付可执行动作 |

## 6. 放进真实系统后，模型和服务各管什么

在 XR Harness 的分层里，System 2 根据观测和执行反馈规划、分解并修订任务。System 1 用 WALL-OSS-1.0 把当前子任务转成动作。System 0 用 RAP（Robot Agent Protocol）接传感器和控制器。比如原本计划从杯子外侧把勺子放进碗里，检测到遮挡之后，上层可发出新的绕行子任务，动作专家根据当前场景生成后续轨迹。[XR Harness 源码][harness] · [官方闭环案例][wall]

在多机器人场景里，请求的截止时间来自物理执行进度。两个请求即使同时到达，手上只剩一小段已提交动作的机器人也往往更急。视觉编码、骨干前向与动作生成对 GPU 的占用不同，把它们重叠执行既可能提高吞吐，也可能拖慢临近截止时间的请求。XInfer 论文从阶段级重叠、并发干扰和按时返回的有效容量衡量这个问题。[XInfer 论文][xinfer-paper] · [XInfer 源码][xinfer]

官方报告给出的案例是 WALL-OSS-1.0-Nano 在单张消费级 Blackwell GPU 上达到 18 台机器人的有效容量。XInfer 论文里的这项比较使用生产场景衍生工作负载和 95% SLO 达标口径，这个数字应当和模型、硬件、负载及服务目标一起读。部署评估时，同时观察端到端延迟分位数、截止时间达标率和动作队列余量，更容易看到控制端的停顿从哪里来。[模型家族报告][wall] · [XInfer 评测口径][xinfer-paper]

## 7. 公开评测能说明什么

| 评测 | 官方报告结果 | 口径 |
| --- | --- | --- |
| ManipArena 真机固定任务 | 1,101 / 1,500 分，成功率 50.67% | 15 项任务，每项 10 次。得分计入部分完成，成功率单独计算 |
| 开放式真机任务 | 55.1% 零样本成功率，平均 6.45 / 10 分 | 377 次评测按相同任务指令聚合为 312 个独立任务，模型未经任务专属微调 |
| RoboDojo 仿真 | Lite 总分 42.59 | 2026 年 11 月 5 日官方报告采用的榜单快照，在无 Agent 系统的策略组中居首 |

开放式真机评测关注任务覆盖，ManipArena 便于在固定协议下比较，RoboDojo 则是 Lite 的仿真结果。三组数字回答不同问题，也分别受任务选择、执行硬件和计分口径影响。理解 WALL-OSS-1.0 的价值，可以沿三个独立的问题读这些结果：离散监督是否改善了动作语义，连续专家是否给出可执行轨迹，整个控制链路能否准时把轨迹送到机器人。[WALL-OSS-1.0 官方评测][wall]

[wall]: https://x2robot.com/blogs/wall-oss-1/
[qwen]: https://huggingface.co/docs/transformers/model_doc/qwen3_5
[xt-method]: https://x-square-robot.github.io/X-Tokenizer_projectPage/
[xt-card]: https://huggingface.co/x-square-robot/X-Tokenizer
[mot]: https://arxiv.org/abs/2411.04996
[fm]: https://arxiv.org/abs/2210.02747
[umi]: https://arxiv.org/abs/2402.10329
[rtc]: https://arxiv.org/abs/2506.07339
[train-rtc]: https://arxiv.org/abs/2512.05964
[harness]: https://github.com/X-Square-Robot/xr-harness
[xinfer]: https://github.com/X-Square-Robot/XInfer
[xinfer-paper]: https://arxiv.org/abs/2611.14969
