---
title: "Megatron-LM 分布式训练源码：从 Rank 13 的通信组追到 ncclAllReduce"
date: 2026-12-01 16:09:00
categories: AI Infra
tags: [Megatron, PyTorch, NCCL, 分布式训练]
description: "用 16 张 GPU 手算 TP、DP、PP 通信组，读懂 Dense 和 Expert 的 rank 网格，再沿 PyTorch c10d 追到 NCCL 建连、AllReduce、CUDA 流依赖和训练排障。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
katex: true
---

16 张 GPU，TP=2、DP=4、PP=2。全局 rank 13 与 12 一起做张量并行，却要与 9、11、15 同步同一份 Dense 参数的梯度。等到 NCCL 为 `[12, 13]` 建通信器，rank 13 传给 `ncclCommInitRankConfig` 的编号又变成了 1。这三件事共用一套 GPU，为什么用的是不同的数字？

把问题拆到源码里，Megatron 先决定哪些进程应当一起通信，PyTorch c10d 再建立通信组并分派操作，NCCL 把通信提交到 CUDA 流。沿着 rank 13 往下走，最后还能解释一次常见的训练超时：为什么最先报错的 rank 往往只是等得最久的那一个。

<!-- more -->

<style>
#article-container .katex:not(.katex-show) { display: inline; }
#article-container .katex:not(.katex-show) > .katex-html { display: none; }
#article-container .katex:not(.katex-show) > .katex-mathml { position: static; clip: auto; overflow: visible; }
#article-container .katex-display math { font-size: 1em; }
</style>

本文以 Megatron-LM **`ffd1cf91b3782f37b56a05ecba6862c56081a21b`** 和 PyTorch **`dda1c907ad430a353606c7dfcd98e61c7b763f49`** 为准。学习笔记中的 PyTorch **`b5406c716423a21a50582d93cc7fc9ad7c863682`** 也有这里讨论的 `nccl2` 核心文件。文中的 rank 和 GPU 布局都是用于读源码的例子。本文由 Natura-1 的架构讨论引出，源码分析采用公开的 Megatron-LM 实现。 [Megatron 固定提交][m-commit] · [PyTorch 主读提交][p-commit] · [前文引用的 PyTorch 提交][p-earlier]

## 一张卡同时属于哪些通信组

这里假设一进程一 GPU，并分别看每条并行轴对**数据归属、模型归属和通信**的影响。

| 并行维度 | 每个组内的 rank 有什么分工 | 典型通信 |
| --- | --- | --- |
| DP，Data Parallel | 处理不同样本或 microbatch，持有对应模型分片的副本 | 梯度 AllReduce，或分布式优化器的梯度 ReduceScatter 与参数 AllGather |
| TP，Tensor Parallel | 按隐藏维等维度分割层内权重和计算，例如列切或行切线性层 | AllReduce、AllGather、ReduceScatter，位置由算子和张量布局决定 |
| PP，Pipeline Parallel | 持有不同层的 stage，分时处理 microbatch | 相邻 stage 正向发送激活、反向发送输入梯度，通常是 P2P send/recv |
| CP，Context Parallel | 对同一样本分割 token，跨 attention、MLP 等模块保留这份序列分工 | Attention 需要交换其他序列分片的 KV 或等价数据，具体可用 P2P、AllGather、All-to-All 等路径 |
| EP，Expert Parallel | 持有不同专家，路由结果决定 token 要交给哪个专家 | 常见 MoE dispatcher 会 All-to-All 分发 token，再把专家输出送回 |
| ETP，Expert Tensor Parallel | 协同计算同一个专家的不同张量分片 | 专家内的 TP 通信，具体取决于专家算子和布局 |
| EDP，Expert Data Parallel | 持有同一专家权重分片的副本，各自处理分到的 token | 专家梯度归约，使用专家对应的数据并行组 |
| SP，Sequence Parallel | 在已有 TP 组内沿序列切分激活，让 LayerNorm、Dropout 等逐 token 操作分摊激活开销 | TP 组内在需要完整或分片激活的边界做 AllGather、ReduceScatter |

CP 的序列分片贯穿 Attention 的上下文归属。SP 复用 TP 组，在层内按需要切换激活布局，因此没有独立的 world-size 因子。举例说，行并行线性层会在各 TP rank 上产生局部和。如果下一段需要完整输出，可以 AllReduce；如果下一段继续按序列分片，可以直接 ReduceScatter 得到各 rank 需要的那份结果。源码中可以从 `_reduce(input_, group)` 和 `reduce_scatter_to_sequence_parallel_region` 对照这两条路径。 [TP 通信映射][m-mappings] · [Megatron CP 文档][m-cp] · [MoE token dispatcher][m-moe]

## RankGenerator 如何把坐标变成全局 rank

`RankGenerator` 把字符串 `order` 变成有序轴列表，由轴名查得 `ordered_size`。尺寸大于 1 的轴必须出现在顺序里，省略的单位轴可由构造器补上。随后 `get_mask(order, token)` 按轴名标记要变化的维度，例如 `get_ranks("tp-dp")` 会让 TP 和 DP 一起变化。接着，`generate_masked_orthogonal_rank_groups(world_size, ordered_size, mask)` 枚举各组。生成完成后，若 `rank_offset > 0`，它还会给结果中的每个 rank 加同一个偏移；下文用偏移 0。 [RankGenerator][m-rank]

### Shape、stride 与逆向分解

设轴大小依次为 $s_0,s_1,\ldots,s_{n-1}$，坐标为 $x_0,x_1,\ldots,x_{n-1}$。Megatron 这里让 `order` 的第一轴变化最快。其混合进制编码为

$$
d_i = \prod_{j < i}s_j,\qquad
r = \sum_{i=0}^{n-1}x_i d_i,\qquad
x_i = \left\lfloor \frac{r}{d_i}\right\rfloor \bmod s_i.
$$

以 `shape=[2, 4, 2]` 为例，`prefix_product(shape)` 得到 `[1, 2, 8, 16]`。前三项是各轴步长，最后的 16 是整个空间的大小。DP 的 **shape 是 4**，表示 DP 坐标有四种取值。DP 的 **stride 是 2**，表示在其余坐标固定时，DP 坐标每加 1，全局 rank 加 2。源码的 `decompose` 对每一轴做整除再取模，还把坐标乘回 stride 做一次校验。 [分组函数与 decompose][m-generate]

### Mask 为什么需要两套步长

`mask=True` 的轴在同组内扫描，`mask=False` 的轴在同组内固定。以 DP 为例：

| 变量 | DP 组的值 | 用途 |
| --- | --- | --- |
| `mask` | `[False, True, False]` | TP、PP 固定，DP 变化 |
| `masked_shape` / `unmasked_shape` | `[4]` / `[2, 2]` | 分别解码组内编号和组编号 |
| `masked_stride` / `unmasked_stride` | `[2]` / `[1, 8]` | 用原始网格的权重还原全局 rank |
| `group_size` / `num_of_group` | 4 / 4 | DP 轴有四个坐标，固定坐标有四种组合 |

外层 `group_index` 遍历 `unmasked_shape`，内层 `rank_in_group` 遍历 `masked_shape`。**先用各自压紧后的进制拆编号，再用全局步长把坐标放回原网格。** 对 DP 组，固定轴 `[tp, pp]` 的紧凑步长是 `[1, 2]`，原始步长却是 `[1, 8]`。组编号 3 解成 `(tp, pp)=(1, 1)`，回到全局网格的基址是 $1\times1+1\times8=9$，内层加上 $0,2,4,6$ 就得到 `[9, 11, 13, 15]`。两组坐标的点积相加，等价于按原轴顺序拼好坐标后做一次完整编码。 [双循环实现][m-generate]

下面可以直接用 Python 运行。为看清两次解码，代码将上游的两个点积分开写成固定部分与变化部分。

```python
from itertools import accumulate
from math import prod


def strides(shape):
    return list(accumulate(shape, initial=1, func=lambda a, b: a * b))[:-1]


def decompose(index, shape):
    return [(index // d) % size for size, d in zip(shape, strides(shape))]


def rank_groups(shape, mask):
    moving = [i for i, take in enumerate(mask) if take]
    fixed = [i for i, take in enumerate(mask) if not take]
    moving_shape = [shape[i] for i in moving]
    fixed_shape = [shape[i] for i in fixed]
    global_stride = strides(shape)
    groups = []
    for group_index in range(prod(fixed_shape)):
        fixed_coords = decompose(group_index, fixed_shape)
        base = sum(coord * global_stride[i] for i, coord in zip(fixed, fixed_coords))
        group = []
        for rank_in_group in range(prod(moving_shape)):
            moving_coords = decompose(rank_in_group, moving_shape)
            offset = sum(coord * global_stride[i] for i, coord in zip(moving, moving_coords))
            group.append(base + offset)
        groups.append(group)
    return groups


shape = [2, 4, 2]
assert rank_groups(shape, [True, False, False])[6] == [12, 13]
assert rank_groups(shape, [False, True, False])[3] == [9, 11, 13, 15]
assert rank_groups(shape, [False, False, True])[4] == [4, 12]
assert rank_groups(shape, [False, False, True])[5] == [5, 13]
```

### 16 张卡上手算 rank 13

令 CP、EP 和额外 remat 因子均为 1，忽略单位轴后，顺序为 `tp-dp-pp`。这时 $r=t+2d+8p$，所以 rank 13 的坐标是 `(tp, dp, pp)=(1, 2, 1)`。

```text
                       dp=0      dp=1      dp=2      dp=3
PP stage 0 (pp=0)     [0,1]     [2,3]     [4,5]     [6,7]
                         |         |         |         |
PP stage 1 (pp=1)     [8,9]    [10,11]   [12,13]   [14,15]

[左,右] 表示同一 TP 组，分别是 tp=0 和 tp=1
同一行里取每格的同一侧，得到 DP 组
上下相连的两格取同一侧，得到 PP 组
```

| 组 | 固定坐标 | rank 13 所在组 | rank 13 的组内编号 |
| --- | --- | --- | --- |
| TP | `dp=2, pp=1` | `[12, 13]` | 1 |
| DP | `tp=1, pp=1` | `[9, 11, 13, 15]` | 2 |
| PP | `tp=1, dp=2` | `[5, 13]` | 1 |

**rank 12 的 PP 组是 `[4, 12]`**。把它的 `(tp,dp)=(0,2)` 固定，PP 轴从 0 变到 1，跨距为 8。`[12,14]` 只是同一个 DP 组 `[8,10,12,14]` 中的两个成员，把它当作 PP 组会让后面的通信推导用错队友。

## Dense 和 Expert 在同一批 rank 上采用两套坐标

在普通布局下，Dense 的 `token_rank_generator` 使用 `ep=1`，Expert 的 `expert_decoder_rank_generator` 使用 `cp=1`，其中专家生成器的 `tp` 参数表示 ETP，`dp` 参数表示 EDP。源码给单个 `RankGenerator` 加了约束 `ep == 1 or cp == 1`，并断言两张网格生成的 **PP 组列表相同**，使同一 pipeline 的 stage 在 Attention 和 MoE 层之间仍然对齐。ETP 未指定时从 Dense TP 取默认值，EDP 则从 world size 和专家侧其他轴反推。 [Dense 与 Expert 初始化][m-layout]

在常规布局且两个 remat 因子均为 1 时，同一个 world size $W$ 满足

$$
W=TP\cdot CP\cdot DP\cdot PP
 =ETP\cdot EP\cdot EDP\cdot PP.
$$

例如仍用 16 张卡，将 Dense 改为 `TP=2, CP=2, DP=2, PP=2`，并给专家设置 `ETP=1, EP=4, EDP=2, PP=2`。每个 stage 都有 8 个 rank。在按默认顺序压掉单位轴后，rank 13 的 Dense 坐标 `(tp,cp,dp,pp)` 是 `(1,0,1,1)`，Expert 坐标 `(etp,ep,edp,pp)` 是 `(0,1,1,1)`。它所在的 Dense 权重副本组 `dp-cp` 是 `[9,11,13,15]`，EP 组是 `[12,13,14,15]`，EDP 组是 `[9,13]`，两侧 PP 组都是 `[5,13]`。CP 与 EP 可以在同一作业中同时打开，world size 要分别按两张网格计算。固定提交还包含 GTP/EGTP remat 因子和可分离 token/weight 布局的 `GTPParallelLayout` 分支，研究这些配置时应从对应分支重算坐标。 [Dense 尺寸计算][m-dense] · [专家网格与消费者][m-expert]

## 从 rank 列表到本进程的 ProcessGroup

`RankGenerator` 的输出只是整数列表。`initialize_model_parallel` 以 TP 为例，遍历所有 TP rank 列表，逐组调用 `create_group`。这个包装器转调 `torch.distributed.new_group`，兼容旧版关键字参数，并为当前成员登记句柄。TP 初始化里的 `if rank in ranks` 负责保存本进程属于的那个 TP 组，分支位于 `create_group` **之后**。DP、CP、PP 和 Expert 也通过各自的成员列表建组，部分 DP 组还有用于 CPU 操作的 Gloo 镜像；因此要在日志里核对具体 group 描述与 backend。 [create_group][m-create] · [TP 与 PP 创建循环][m-tp] · [DP 与 Gloo 组][m-dp]

在默认 `use_local_synchronization=False` 下，world 中的进程都应按相同顺序调用 `new_group`。所有 16 个 rank 都调用 `new_group([12, 13])`，只有 12 和 13 得到该组的 ProcessGroup；例如 rank 0 和 rank 14 得到 `GroupMember.NON_GROUP_MEMBER`。它们参与一致的建组调用顺序，成员名单仍是 `[12, 13]`。打开 `use_local_synchronization=True` 时，组外进程可以跳过该调用且不参与组内同步；若主动调用也会在这里提前得到非成员标记。重叠子组依然需要一致的创建顺序。固定 PyTorch 提交的 `sort_ranks=True` 是默认值；设置为 False 时要为参与者提供一致的 rank 列表顺序。 [PyTorch new_group 契约与实现][p-new]

应用层可以在初始化边界接住组集合，并向下传递调用方自己的组句柄。固定 Megatron 提交的 `initialize_model_parallel` 会返回 `ProcessGroupCollection`。它在 bootstrap 处用 `use_mpu_process_groups()` 从原有全局状态取组，之后模型、DDP、梯度收尾等组件可以显式接收同一个集合。

```python
from megatron.core import parallel_state

# 进入这里之前，所有 rank 已按约定初始化 torch.distributed。
pgs = parallel_state.initialize_model_parallel(
    tensor_model_parallel_size=2,
    pipeline_model_parallel_size=2,
)
tp_group = pgs.tp
pp_group = pgs.pp
# 组件构造时从调用方接收 pg_collection=pgs。
# MoE 消费者可取 pgs.ep、pgs.expt_tp、pgs.expt_dp 等对应句柄。
```

显式传递让组的所有权和模块契约可检查，也让不同模型可以接收各自的组。兼容方法 `use_mpu_process_groups()` 仍然读同一套全局 MPU 状态，适合旧调用的过渡边界。需要不同网格时，由调用方实际创建对应的组，再提供集合。 [初始化返回值][m-collection-return] · [ProcessGroupCollection][m-collection] · [迁移说明][m-migration]

## PyTorch 如何把 ProcessGroup 接到 NCCL

`torch.distributed` 的 Python c10d 层维护组的元数据、global rank 到 group rank 的映射和 Store。C++ `ProcessGroup` 提供统一通信接口，并管理设备类型到 `Backend` 实例的注册。具体后端理解 CUDA 或 CPU tensor，生成相应 Work。NCCL communicator 则绑定一组设备、一份成员次序以及本进程在其中的编号，承载该组的 GPU 通信。 [c10d 子组创建][p-create] · [C++ ProcessGroup][p-pg] · [Backend 接口][p-backend]

这里要先确认 PyTorch 的版本和实际后端。主读提交的 Python 公共 `nccl` 注册默认选 `nccl2` 实现，构建包含 legacy 时可用 `TORCH_DIST_USE_NCCL2=0` 走 legacy。源码还定义了显式 `nccl2` 和 `nccl-lazy` 注册路径。C++ `c10d::nccl2::ProcessGroupNCCL` 暴露给 Python 的名字是 `ProcessGroupNCCL2`；兼容名称如何绑定，同样受构建影响。排查时记录 `torch.__version__`、`torch.version.git_version`、后端和运行时 NCCL 版本；`nccl2` 是 PyTorch 实现名，NCCL 库版本需单独查。 [后端注册与环境开关][p-register] · [C++ Python 绑定][p-bind]

### Rank 13 建连时传 1

对于普通的 `[12,13]` TP 组，PyTorch 创建后端时传 `group_rank` 和 `group_size`。在这条 `nccl2` 建连路径上，它们会成为 NCCL 的 `rank` 和 `nranks`：全局 rank 12 对应组内 0，全局 rank 13 对应组内 1，两者的 `nranks` 都是 2。设备编号由绑定的 CUDA device 决定，通常基于 launcher 的 `LOCAL_RANK` 或显式 `device_id`；它是节点上的另一套编号，`CUDA_VISIBLE_DEVICES` 也会影响可见编号。 [后端构造与设备选择][p-backend-create] · [NCCL communicator 文档][n-comms]

```text
global rank 12 / group rank 0       global rank 13 / group rank 1
        | ncclGetUniqueId()                    |
        | store.set(key, ID)                   |
        v                                      v
                 PrefixStore 中的同一份 ID
        | wait + multiGet                      | wait + multiGet
        v                                      v
  commInitRankConfig(2, ID, 0)           commInitRankConfig(2, ID, 1)
```

图中省略了输出 communicator 指针和配置参数。单根路径里，组内 0 号用 `ncclGetUniqueId` 生成 ID，写到作用域化的 Store；参与者等待键就绪并取出同样的字节，再经 `NcclApi::commInitRankConfig` 调 NCCL C API。源码也支持分布式多根的 `commInitRankScalable` 路径。Store 用于交换 rendezvous 元数据，后续的训练张量在 NCCL 的数据通道上传输。默认 `nccl2` 路径可在建组时选定设备并初始化；legacy 的普通未绑定路径可以延迟到首次 collective，已绑定设备可触发 eager connect。由现有 communicator 分裂出的子组还可能走 split 路径。判断报错阶段时，要以实际版本、后端、设备绑定及日志为准。 [NCCLBootstrap][p-bootstrap] · [nccl2 初始化][p-comm-init] · [旧版 communicator 初始化][p-old-init]

## Collective 一致性从组内延伸到跨组

**组内匹配的是同一 communicator 上的调用序列。** 对于同一个 AllReduce，各成员要按同一顺序发起操作，并匹配元素个数、dtype 和归约类型等协议参数；有 root 的操作要对齐 root 的语义，P2P 则配对 sender、receiver 和消息参数。应用可进一步检查 shape 和 split size 是否符合该算子的约定。例如 rank 12 在 `[12,13]` 上发 AllReduce，而 rank 13 在同组同一位置发 AllGather，两者在协议层无法配对，可能报错、超时或挂住。 [NCCL collective 契约][n-collectives]

分成两个通信组时，同一步可以有不同的算子。沿用原始网格，TP 组 `[12,13]` 可让 12 与 13 做 AllReduce，PP 组 `[4,12]` 可让 4 与 12 做 AllGather。这里的 PP AllGather 用于演示通信组语义，正常 pipeline 的激活与梯度交接多走 P2P。下面是一个顺序明确的写法，省略了各自按规格分配的 CUDA 张量。

```python
# world 中的所有进程按相同顺序建组。
tp_group = dist.new_group([12, 13], backend="nccl")
pp_group = dist.new_group([4, 12], backend="nccl")

rank = dist.get_rank()
if rank in (12, 13):
    work = dist.all_reduce(tp_tensor, group=tp_group, async_op=True)
    work.wait()
if rank in (4, 12):
    dist.all_gather_into_tensor(pp_output, pp_input, group=pp_group)
```

**跨组仍要遵循全局一致的发起顺序，并建立必要的流依赖。** 本例两组只交于 rank 12，按固定的 TP 在前、PP 在后发布。更常见的死锁形状是两个 rank 都属于 A、B 两个 communicator，一方先在 A 上排通信并依赖其完成，另一方先在 B 上做同样的事，双方的下一步都被前一步卡住。对多个线程发起通信，要用同步把发布次序固定下来。PyTorch 的 `new_group` 文档还要求在异步通信后切换进程组前用 Work 建立所需的流同步。NCCL 2.26 引入的可选隐式发起排序也依赖所有设备上的 host 发起顺序一致。 [PyTorch 多通信组约定][p-new] · [NCCL 多 communicator 排序][n-order]

## 从 all_reduce 追到 ncclAllReduce

对 SUM AllReduce，若组内第 $k$ 个 rank 提供张量 $x_k$，组里每个 rank 最终都拿到 $y=\sum_k x_k$。例如 `[12,13]` 两个成员分别提供 `[1,2]` 和 `[10,20]`，两者的原缓冲区都会更新为 `[11,22]`。

以普通、稠密的原地 AllReduce 为例，Megatron 的 `_reduce` 在组大小为 1 时直接返回，其余情况将 Tensor 和组交给 `dist.all_reduce`。从这行起，可沿下面的调用链逐层断点。

```text
Megatron tensor_parallel/mappings.py
  -> torch.distributed.all_reduce(tensor, group=...)
  -> C++ ProcessGroup::allreduce
  -> c10d::allreduce_ dispatcher / getBackend(CUDA)
  -> nccl2::ProcessGroupNCCL::allreduce
  -> nccl2::ProcessGroupNCCL::all_reduce
  -> NcclApi::allReduce / DefaultNcclApi::allReduce
  -> ncclAllReduce(..., comm, stream)
```

1. **Python API。** 检查输入和组成员身份，把 `reduceOp`、`asyncOp` 等写入 `AllreduceOptions`，调用 `group.allreduce([tensor], opts)`。异步调用返回 Work；同步调用在后端返回 Work 时执行 `work.wait()`，同步接口最终返回 `None`。 [Python all_reduce][p-allreduce]
2. **C++ ProcessGroup 和 Backend。** `ProcessGroup::allreduce` 调用 `c10d::allreduce_`；设备 dispatcher 取出相应 backend，再调用 backend 的 `allreduce`。在 GPU NCCL 的这条路径，入口接受一个 Tensor，按需将受支持的复数归约转换为实数视图，递增 `sequence_number_`，将转换后的参数交给内部 `all_reduce`，再设置 Work 的输出。序号适合在同组内对日志，分析跨组顺序时要同时看组标识。 [ProcessGroup::allreduce][p-pg] · [Ops.cpp][p-ops] · [NCCL backend 入口][p-nccl-entry]
3. **内部 all_reduce。** 检查 communicator 的状态、设备和张量布局，决定 CUDA 流，创建 Work，记录开始位置，并把归约请求交给 `nccl_api_->allReduce`。处理 NCCL 返回状态后，在流上记录完成位置并注册 Work。内部 `waitForNcclOperation` 处理 NCCL 调用的返回状态，包括可能的 `ncclInProgress`；设备上通信完成由后续事件和 Work 状态判断。 [内部 AllReduce][p-nccl-allreduce] · [NCCL 返回状态处理][p-enqueue]
4. **NCCL C API。** 传入设备地址、`tensor.numel()`、NCCL dtype、reduce op、communicator 和流。输入与输出两次传入同一个 `tensor.data_ptr()`，因此是原地归约。通常经 `DefaultNcclApi` 调 `ncclAllReduce`；编译支持 `NCCL2_HAS_COLL_CONFIG` 且传入非空 per-collective 配置时，可以走 `ncclAllReduceConfig`，未编译该能力却传配置会报错。NCCL 根据其拓扑、消息大小和配置选择实际算法及传输路径。 [DefaultNcclApi::allReduce][p-nccl-api] · [NCCL 算法及调优选项][n-env]

早期代码可用 PyTorch `v2.8.0` 对照。它的 `torch/csrc/distributed/c10d/ProcessGroupNCCL.cpp` 把普通路径写在 `allreduce` → `allreduce_impl` → `collective` 中，`allreduce_impl` 在回调里直接调用 `ncclAllReduce`。通信器创建在 `initNCCLComm`。该版本的 `collective` 在同步模式走当前流，在异步模式借助专用 NCCL 流与 `syncStream` 建立生产依赖。把这个版本的文件路径、流选择和新版 `nccl2` 一一对照，比按函数名在两个版本间跳转更容易定位。 [旧版 AllReduce][p-old-ar] · [旧版通信流][p-old-stream]

## CUDA Event、WorkNCCL 与通信计算重叠

在固定提交的 `nccl2` 实现里，常规非图捕获路径的流选择如下。同步的 `async_op=False` 在调用者的 **当前 CUDA 流**上提交。异步的 `async_op=True` 在当前流上记录生产依赖 Event，让内部通信流等待，然后把 NCCL 操作交给内部流。Work 记录完成 Event。调用 `work.wait()` 时，如果通信尚未完成，Work 会给**等待时的当前流**加一条依赖，排在后面的消费者因此等到通信完成才读数据。它还管理超时与错误、完成查询和异步路径中所需的张量引用。 [流选择][p-stream] · [WorkNCCL 等待][p-work]

```text
计算流：  写 x --> ready Event --> 计算独立的 y -----> 等 done --> 读新 x
                        |                                 ^
                        v                                 |
通信流：           等 ready --> NCCL AllReduce(x) --> done Event
```

```python
# x 已在调用时的当前 CUDA 流上生产，z 与 x 无数据或存储别名依赖。
work = dist.all_reduce(x, group=tp_group, async_op=True)
y = model_layer(z)
work.wait()
output = next_layer(x)
```

`model_layer(z)` 可以与通信重叠，因为它只要求计算流自身的前序操作完成；GPU 是否真的同时执行仍取决于 kernel 的资源占用、GPU 调度、通信时间以及发起开销。`next_layer(x)` 读取原地更新后的结果，必须排在完成依赖之后。若改在另一条流消费结果，就在那条流上做 `wait()` 或显式传递等价的 Event 依赖。提前等待、提前改写输入缓冲或过早读结果，分别会缩短重叠窗口或引入数据竞争。 [流选择][p-stream] · [WorkNCCL 等待][p-work]

**同步 CUDA collective 表达调用与设备结果的顺序约定。** `async_op=False` 没有可供调用者稍后等待的 Work 返回值，同一条 CUDA 流上的后续算子仍有正确顺序。CPU 可以在 GPU 完成前继续执行 Python；显式 `Work.wait(timeout=...)`、`TORCH_NCCL_BLOCKING_WAIT=1`、特定同步 barrier 等情形会按各自的语义发生主机侧等待。NCCL API 接收请求、CUDA kernel 执行完成和 CPU 线程等待完成，是三个不同的观察点。 [同步和异步语义][p-distributed] · [WorkNCCL 阻塞分支][p-work]

映射到训练时，可以在梯度桶就绪后提交它的 AllReduce 或 ReduceScatter，让反向计算继续生成其他桶。优化器消费对应梯度前再汇合。分布式优化器还可能在后续算子读到参数前调度参数 AllGather。观察收益时，读 GPU trace 上的**暴露通信时间**和 step 时长，再看桶大小、提交时点与算子争抢；一条较短的单次 AllReduce 内核记录无法直接解释整步吞吐。 [Megatron DDP 与 overlap][m-ddp]

## 遇到 hang、数值异常和慢步，从哪一层查

| 看到的现象 | 先拿哪份证据 | 接下来核对 |
| --- | --- | --- |
| `init_process_group`、`new_group` 或首个 collective 卡住 | 每个 rank 的初始化阶段、组成员列表、建组序号、设备绑定及最早异常 | launcher 的 `RANK/WORLD_SIZE/LOCAL_RANK`、默认组和子组创建顺序、Store 可达性、每进程是否绑定预期 CUDA 设备。区分 Store 在等 ID 与 NCCL 已取到 ID 正在建连 |
| 固定迭代的某次 collective 超时 | 按组汇总各 rank 最早分叉的序号、操作、shape/dtype、reduce op、root 或 split sizes | 数据尾批、rank 条件分支、前序 CUDA 错误或 OOM、交叉使用多个组的顺序。超时的 rank 可能在等先前未到的同伴 |
| 异步后偶现数值异常 | 消费者所在流、CUDA Event/Work 依赖、buffer 的别名和复用时点 | 原地通信完成之前是否读写了同一存储；另一条计算流是否接住完成依赖。缩小成一个桶和两条流 |
| 通信完成但 step 慢 | 最早和最晚梯度就绪时间、NCCL kernel 时间线、各 rank 的 step 暴露时间 | 先查迟到者的计算和取数，再查 NVLink/PCIe、网卡选择、IB/RoCE 计数及并行作业竞争。做同节点和跨节点的 `nccl-tests` 对照 |

优先为每个进程保留时间、主机、global rank、group desc、group rank、通信序号和最早异常。复现期间可以打开 `NCCL_DEBUG=INFO`，用 `NCCL_DEBUG_SUBSYS=INIT,COLL,NET` 聚焦对应阶段。PyTorch 侧按所用版本与 backend 选择 `TORCH_DISTRIBUTED_DEBUG=DETAIL` 或 Flight Recorder（例如设 `TORCH_NCCL_TRACE_BUFFER_SIZE=2000` 与 `TORCH_NCCL_DUMP_ON_TIMEOUT=1`，并收集各 rank 的转储）。先对齐组与序号，再用 GPU 时间线区分晚到和通信执行慢；需要查传输时，把实际数据通道日志与端口计数放在同一个采样窗口里。 [PyTorch Flight Recorder][p-fr] · [NCCL 调试环境变量][n-env] · [NVIDIA nccl-tests][n-tests]

[m-commit]: https://github.com/NVIDIA/Megatron-LM/commit/ffd1cf91b3782f37b56a05ecba6862c56081a21b
[p-commit]: https://github.com/pytorch/pytorch/commit/dda1c907ad430a353606c7dfcd98e61c7b763f49
[p-earlier]: https://github.com/pytorch/pytorch/commit/b5406c716423a21a50582d93cc7fc9ad7c863682
[m-rank]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/parallel_state.py#L527-L611
[m-generate]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/parallel_state.py#L306-L412
[m-mappings]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/tensor_parallel/mappings.py
[m-cp]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/docs/user-guide/features/context_parallel.md
[m-moe]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/transformer/moe/token_dispatcher.py#L710-L742
[m-layout]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/parallel_state.py#L976-L1040
[m-dense]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/parallel_state.py#L921-L949
[m-expert]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/parallel_state.py#L1555-L1669
[m-create]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/parallel_state.py#L269-L303
[m-tp]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/parallel_state.py#L1357-L1454
[m-dp]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/parallel_state.py#L1092-L1112
[m-collection-return]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/parallel_state.py#L1798-L1814
[m-collection]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/process_groups_config.py#L86-L327
[m-migration]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/docs/developer/parallel-state-deprecation.md
[m-ddp]: https://github.com/NVIDIA/Megatron-LM/blob/ffd1cf91b3782f37b56a05ecba6862c56081a21b/megatron/core/distributed/distributed_data_parallel.py#L88-L167
[p-new]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/distributed/distributed_c10d.py#L6954-L7195
[p-create]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/distributed/distributed_c10d.py#L2737-L2997
[p-register]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/distributed/distributed_c10d.py#L770-L840
[p-backend-create]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/distributed/distributed_c10d.py#L618-L685
[p-pg]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/ProcessGroup.hpp#L258-L289
[p-backend]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/Backend.hpp
[p-bind]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/init.cpp#L4388-L4417
[p-bootstrap]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/NCCLBootstrap.cpp
[p-comm-init]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/ProcessGroupNCCL.cpp#L258-L306
[p-allreduce]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/distributed/distributed_c10d.py#L3867-L3976
[p-ops]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/Ops.cpp#L214-L241
[p-nccl-entry]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/ProcessGroupNCCLBackend.cpp#L554-L577
[p-nccl-allreduce]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/ProcessGroupNCCL.cpp#L1073-L1116
[p-enqueue]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/ProcessGroupNCCL.cpp#L177-L210
[p-nccl-api]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/NcclApi.cpp#L375-L403
[p-stream]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/ProcessGroupNCCLUtils.cpp#L600-L650
[p-work]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/WorkNCCL.cpp#L397-L485
[p-old-init]: https://github.com/pytorch/pytorch/blob/ba56102387ef21a3b04b357e5b183d48f0afefc7/torch/csrc/distributed/c10d/ProcessGroupNCCL.cpp#L2903-L3112
[p-old-ar]: https://github.com/pytorch/pytorch/blob/ba56102387ef21a3b04b357e5b183d48f0afefc7/torch/csrc/distributed/c10d/ProcessGroupNCCL.cpp#L4316-L4390
[p-old-stream]: https://github.com/pytorch/pytorch/blob/ba56102387ef21a3b04b357e5b183d48f0afefc7/torch/csrc/distributed/c10d/ProcessGroupNCCL.cpp#L3556-L3620
[p-distributed]: https://docs.pytorch.org/docs/2.15/distributed.html#synchronous-and-asynchronous-collective-operations
[p-fr]: https://docs.pytorch.org/tutorials/unstable/flight_recorder_tutorial.html
[n-comms]: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/usage/communicators.html
[n-order]: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/usage/communicators.html#using-multiple-nccl-communicators-concurrently
[n-collectives]: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/usage/collectives.html
[n-env]: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html
[n-tests]: https://github.com/NVIDIA/nccl-tests
