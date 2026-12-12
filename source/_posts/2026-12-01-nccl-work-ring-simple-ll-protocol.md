---
title: "深入 NCCL 源码：从异步通信、Ring AllReduce 到 GPU 端 Simple / LL Protocol"
date: 2026-12-01 17:22:00
categories: AI Infra
tags: [PyTorch, NCCL, CUDA, 分布式训练]
description: "沿 PyTorch WorkNCCL 的 CUDA 事件追到 NCCL GPU 内核，手算四卡 Ring AllReduce，再拆解 Simple 的 head/tail 流控与 LL 的行内标记。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
katex: true
---

一次异步 AllReduce 提交后，CPU 什么时候能继续？GPU 上的下一个算子什么时候能读结果？在 Ring 上，正在转发一块数据的 GPU 又凭什么知道接收缓冲区可以复用？三个问题对应三种不同的进度：主机侧 Work 的完成状态、CUDA 流上的执行依赖，以及 GPU 通信连接的 slot 与数据就绪信号。

上一篇从 Megatron 的 rank 分组追到了 `ncclAllReduce`。这一篇从调用返回的 Work 开始，下钻到四卡 Ring 的每一次传输，最后读到 Simple 和 LL 的设备端收发。没有读过上一篇也可以跟下来。 [Megatron-LM 分布式训练源码][previous]

<!-- more -->

<style>
#article-container .katex:not(.katex-show) { display: inline; }
#article-container .katex:not(.katex-show) > .katex-html { display: none; }
#article-container .katex:not(.katex-show) > .katex-mathml { position: static; clip: auto; overflow: visible; }
#article-container .katex-display math { font-size: 1em; }
</style>

源码固定到 PyTorch 的 `dda1c907ad430a353606c7dfcd98e61c7b763f49`（`c10d/nccl2` 路径）和 NCCL 的 `351f33fd087e0c4d0cfb99f1c61dc13da7996c28`。两处是各自的阅读快照。运行时以实际启用的后端和加载的 NCCL 版本为准。下文标为「教学示意」的代码和数字用于推导。 [PyTorch 固定提交][pytorch] · [NCCL 固定提交][nccl]

## WorkNCCL 如何知道通信结束

### 提交、开始和完成

在这个版本的 `allreduceImpl()` 里，调用顺序是 `getOperationStream()` → 创建 Work → `recordStart()` → 调 NCCL AllReduce → `recordEnd()` → `enqueueWork()`。`recordStart()` 和 `recordEnd()` 将 CUDA event 排进本次操作所在的流。GPU 执行到这些标记之后，CPU 查询 event 才能看到对应进度。CPU profiler 的 `RecordFunction` 区间覆盖的是提交阶段。NCCL 调用如果返回 `ncclInProgress`，这个版本也可能在提交过程中等待库报告发起成功或失败。 [ProcessGroupNCCL.cpp][p-allreduce] · [WorkNCCL.cpp][p-record]

| Work 状态 | `checkStatus()` 如何判定 |
| --- | --- |
| `NOT_STARTED` | 初始状态，尚未观测到 start event 完成 |
| `INPROGRESS` | start event 已完成，后续查询可能在同一次调用里继续检查 end event |
| `COMPLETED` | end event 已完成 |
| `TIMEDOUT` | 通信器已报告超时，或从 Work 创建起计的时间到了、仍未观测到完成 |
| `ERROR` | 通信器进入错误状态，或 event 查询抛出 CUDA 异常等 |

`State::checkStatus()` 先读取已有终态，再查通信器错误，然后查询 event 和检查超时。start event 完成只表示流已通过该标记。正常转移是 `NOT_STARTED → INPROGRESS → COMPLETED`，两个非终态都可能转入错误或超时。终态只提交一次，`isCompleted()` 对三种终态都会返回 true，成功与异常需要结合状态或 `wait()` 的结果判断。 [WorkNCCL.hpp][p-state] · [WorkNCCL.cpp][p-status]

常规非 capture 路径下，`WorkNCCLQueue` 按 CUDA stream 分设 FIFO。它从每条流的队首检查，弹出已成功完成的项，遇到未完成项就暂时停查该流，遇到错误或超时则返回给调用方。Work 的状态和张量引用由队列持有，终态通知在队列锁外发布，以免回调阻塞后续入队。超时 Watchdog 定期调用队列检查，同时查询通信器的 NCCL 异步错误。失败后会按配置触发诊断和通信器处理。启用 blocking wait 的路径由等待线程检查失败和回收队列。CUDA Graph capture 另行保留 Work 状态与 event。 [WorkNCCLQueue.cpp][p-queue] · [Watchdog、入队与流选择][p-utils]

### `async_op`、`wait()` 和 host blocking

在固定提交的 `nccl2` 实现中，`async_op=False` 选择调用时的当前 CUDA stream。对普通 CUDA AllReduce，同流后续算子自然排在通信之后。传 `async_op=True` 时，后端把依赖 event 记到调用流上，让内部 NCCL 流等它，然后在内流上提交通信。这条边保护输入。消费结果的流还需要反向的一条边，由在那条流上调用的 `work.wait()` 建立。 [流选择][p-stream] · [等待路径][p-wait]

教学示意，`wait()` 由当前计算流调用，计算 B 与 `x` 没有数据依赖。

```text
当前流   生产 x ── 输入 event ── 独立计算 B ── 等待 end event ── 消费 x
                         │                         ▲
NCCL 流               等输入 event ── start ── AllReduce ── end event
```

```python
# 教学示意。已初始化 NCCL 进程组，每个 rank 以相同顺序执行 collective。
work = dist.all_reduce(x, async_op=True)
z = y.square()         # y 和 x 不共享存储，也不依赖 x 的结果
work.wait()            # 在将要消费 x 的当前流上建立顺序
out = x + z
```

默认的 CUDA Work 等待路径会让当前流等待 end event，然后查一次状态。若 GPU 还在执行，CPU 可以先返回，流上的后续消费仍然有序。启用了 blocking wait 或指定了有限的 Work 等待超时，主机线程会轮询到终态。同步 `barrier()` 在适用条件下有单独的 host blocking 路径，会同步当前流。若换一条流消费 `x`，应在那条流上建立依赖。立刻把 `wait()` 放在计算 B 之前，会让同一流上的 B 也排到通信之后。把等待推迟到首次消费前才为重叠留出窗口，实际是否重叠还受输入就绪、GPU 资源与链路竞争影响，可通过时间线验证。 [WorkNCCL::wait 与 synchronizeInternal][p-wait] · [同步 barrier 的设置][p-barrier]

训练里要先确认张量的语义。DP 组里同一参数分片的副本可做梯度 AllReduce，分布式优化器也常用 ReduceScatter。TP 组成员通常持有不同权重分片，各自对应的权重梯度保留在所属分片。典型的 TP AllReduce 归约的是共同输出位置上的部分和，例如行切线性层前向的输出，或列切线性层反向的输入梯度。是否使用 AllReduce、ReduceScatter 或 AllGather 还取决于算子与张量布局。 [上一篇的通信组算例][previous]

## 四卡 Ring AllReduce，数据每轮去了哪里

取一条 channel，设它的环内索引等于示例 GPU 编号，`G0 → G1 → G2 → G3 → G0`。每个 rank 的输入均匀分为四片 `C0…C3`，用每片一个数演示 SUM。真实 ring 的 `ring->index` 由该 channel 的环顺序决定。固定提交的 `runRing()` 让环内索引为 `i` 的 rank 从 `(i + N - 1) % N` 号 chunk 开始发送，最后在本地完成 `Ci` 的归约。 [runRing][n-ring] · [ncclRing 定义][n-device]

| 本地输入 | C0 | C1 | C2 | C3 |
| --- | ---: | ---: | ---: | ---: |
| G0 | 1 | 10 | 100 | 1000 |
| G1 | 2 | 20 | 200 | 2000 |
| G2 | 3 | 30 | 300 | 3000 |
| G3 | 4 | 40 | 400 | 4000 |
| 全局 SUM | 10 | 100 | 1000 | 10000 |

下表每列是一条有向边，单元格给出该轮发送的 `chunk=值`。同一行四条边都在传输。ReduceScatter 阶段每个接收方把本地同号 chunk 加到收到的部分和里，形成下一轮的发送值。AllGather 阶段只传播已经完成归约的值。

| 逻辑轮次 | G0 → G1 | G1 → G2 | G2 → G3 | G3 → G0 |
| --- | --- | --- | --- | --- |
| 1 · ReduceScatter | C3=1000 | C0=2 | C1=30 | C2=400 |
| 2 · ReduceScatter | C2=500 | C3=3000 | C0=5 | C1=70 |
| 3 · ReduceScatter | C1=80 | C2=700 | C3=6000 | C0=9 |
| 4 · AllGather | C0=10 | C1=100 | C2=1000 | C3=10000 |
| 5 · AllGather | C3=10000 | C0=10 | C1=100 | C2=1000 |
| 6 · AllGather | C2=1000 | C3=10000 | C0=10 | C1=100 |

沿 `C0` 读一遍，G1 先把 2 给 G2，G2 加到 5 后给 G3，G3 加到 9 后给 G0。G0 加自己的 1，得到 10，接着把 10 沿 G1、G2、G3 传播。第 3 轮接收并归约后，G0、G1、G2、G3 分别拥有最终的 `C0、C1、C2、C3`。第 4 轮结束时，四卡分别拥有 `{C0,C3}、{C0,C1}、{C1,C2}、{C2,C3}`，第 5 轮分别补上 C2、C3、C0、C1，第 6 轮分别补上 C1、C2、C3、C0，最终四卡都持有 `[10,100,1000,10000]`。

源码把两个阶段融合在同一个 `runRing()` 循环里。四卡情形下，原语调用为 `directSend` → 两次 `directRecvReduceDirectSend` → `directRecvReduceCopyDirectSend` → 两次 `directRecvCopyDirectSend` → `directRecv`。中间那次 `RecvReduceCopyDirectSend` 接住第 3 轮、加完最后一个操作数、写本地输出，并发起第 4 轮。最后一次 `directRecv` 接完第 6 轮。表格按链路传输分轮，真实实现可以把不同 chunk、slice 和 channel 流水起来。 [runRing 内的原语顺序][n-ring]

每 rank 在均匀逻辑环上发送 $2(N-1)$ 次、接收同样次数。设单 rank 输入有 $S$ 字节，每次发送 $S/N$ 字节，则单 rank 发送的有效数据量为

$$
V_{\mathrm{send}} = 2(N-1)\,\frac{S}{N} = \frac{2(N-1)}{N}\,S.
$$

四卡时每 rank 发送 $1.5S$，也接收 $1.5S$。例如输入 96 MiB，发送和接收各 144 MiB。这里的次数按每组 $N$ 个逻辑 chunk 计算，体积是聚合的 payload。真实 kernel 会继续切分工作，物理流量还会包含协议标记、链路开销或额外转发。 [nccl-tests 的 AllReduce 带宽定义][tests-perf]

## Tree 的上行和下行如何调度

把同样的归约放到一棵示意树上。令 G0 为根，G1、G2 是 G0 的孩子，G3 是 G1 的孩子。

```text
上行 Reduce                     下行 Broadcast
G3 ──→ G1 ──→ G0 ←── G2         G3 ←── G1 ←── G0 ──→ G2
       加本地值    汇总                      复制并转发
```

若只看 C0，G3 送 4 给 G1，G1 加 2 后送 6 给 G0。G2 送 3 给 G0。根加 1 得到 10，再把 10 广播给 G1、G2，由 G1 转发给 G3。

| 设备端路径 | 如何组织工作 |
| --- | --- |
| `runTreeUpDown()` | 先跑上行 Reduce，再跑下行 Broadcast。叶子分别发送与接收，中间节点接收并归约转发、再接收并复制转发，根完成归约后从输出发送。 |
| `runTreeSplit()` | 非根节点在同一 block 内分配不同线程组处理两个方向，以便对不同 chunk 流水。根用 `directRecvReduceCopyDirectSend`，对每个 chunk 归约后就写出并下发。 |

这个提交里，Tree + Simple 在特定 CUDA 版本和 GPU 架构的编译条件下走 UpDown，其余走 Split。Tree + LL、Tree + LL128 都走 Split。固定代码中的 LL 系线程分组将约七成线程分给上行归约，再按 warp 对齐。 [Tree 内核与协议特化][n-tree] · [LL 和 LL128 的 Tree 特化][n-tree-ll]

延迟和带宽需要分别估算。若每轮固定开销为 $\alpha$、环上每 rank 能持续以 $B$ 字节/秒发出消息，在链路均匀且收发可重叠的简化模型里，

$$
T_{\mathrm{ring}} \approx 2(N-1)\alpha + \frac{2(N-1)}{N}\frac{S}{B}.
$$

平衡树深度为 $h=O(\log N)$，上行加下行的关键路径大约有 $2h$ 跳。小消息下，较少的串行依赖常让 Tree 占优。未流水的单树每条边要上传和下发完整消息，内部节点还可能同时处理多条边。如果每层串行搬动整条消息、同层边可并行，带宽项可粗算成 $2hS/B_{\mathrm{edge}}$。它只描述这个简化调度。分片流水、互补树或多 channel 会改变瓶颈。大消息下 Ring 常能摊平每卡流量，但 GPU 与 NIC 的映射、跨节点带宽、交换机拥塞、通道数、协议与并发通信都会改变胜负。NCCL 会按支持能力和代价选择候选，NVLS 需要相应硬件与运行条件，具备 NVSwitch 的机器也要核验实际选中的算法。 [拓扑搜索][n-graph] · [固定提交的 tuning 入口][n-tuning]

## Channel、Protocol 和实际数据路径

| 层次 | 要回答的问题 | 例子 |
| --- | --- | --- |
| Algorithm | 数据经哪些 rank、按什么规则归约和传播？ | Ring、Tree、NVLS |
| Channel | 这份工作沿哪些逻辑通道分摊？ | 每个 channel 可有自己的 ring 邻接、tree 父子节点与数据区间 |
| Protocol | GPU 以什么粒度传数据、何时确认可读？ | Simple、LL、LL128 |
| Transport | NCCL 如何实现这对 peer 的连接？ | P2P、SHM、NET |
| Hardware link | 字节实际经过什么链路？ | NVLink、PCIe、InfiniBand 或承载 RoCE 的以太网 |

NCCL 的拓扑搜索考虑 GPU、PCIe 路径和网卡位置，并为不同图样评估节点内外路径、估计带宽和可用 channel。多个 channel 可能共享一段 PCIe 上行、一张 NIC 或一个交换机端口。在源码里，`runRing()` 读取当前 channel 的 ring，并通过 `ncclCollCbdPart()` 得到自己的数据范围。 [拓扑搜索][n-graph] · [当前 channel 的 Ring 数据范围][n-ring] · [通道结构][n-device]

同节点的 **P2P** 可用 CUDA 对等访问读写另一张卡映射的内存，实际路径随机器拓扑走 NVLink 或可用的 PCIe 对等路径。**SHM** 利用主机可共享的内存建立节点内通信，通常用在直接 P2P 不可用的情形。**NET** 通过 NCCL 的网络层推进传输，可用 IB 或 RoCE 的 RDMA 路径，也可能使用 Socket 等后端。GPUDirect RDMA 可让 NIC 直接 DMA 访问经过注册的 GPU 内存，减少 payload 在主机内存中的中转。**host proxy** 是 CPU 侧推进某些 transport 操作的角色，是否参与推进与 payload 是否经过主机内存是两回事。GPU 看到的 `buffs`、`head`、`tail` 和可选的 `connFifo` 由 transport 接好，选了某个 protocol 并不能单凭名称推断 buffer 落在哪。 [P2P transport][n-p2p] · [NET transport 与 GDR][n-net]

用 `nccl-tests` 可以把「选了什么」和「跑得多快」分开核对。下面是假设已构建工具、节点内有四张已分配 GPU 的单机命令。跨机器时要以实际训练的 rank 布局和网卡路径再测，单机结果只覆盖节点内条件。

```bash
NCCL_DEBUG=INFO NCCL_DEBUG_SUBSYS=INIT,GRAPH,NET,TUNING \
  NCCL_DEBUG_FILE='nccl-%h-%p.log' \
  ./build/all_reduce_perf -b 8 -e 256M -f 2 -g 4
```

先保留默认算法和协议的结果，用日志核对 channel、邻接和 transport，结合当前版本的调优输出或 profiler 确认单次 collective 实际采用的路径。INIT 中列出某个候选图并不代表这次操作选中了它。再用 `NCCL_ALGO=Ring` 与 `NCCL_ALGO=Tree` 做受控对比，每次保持环境和消息区间一致。先检查 `#wrong`，再看小消息耗时和大消息 `algbw`。AllReduce 的 `busbw` 对 `algbw = S/t` 乘以 $2(N-1)/N$，它是归一化的估计。某个 NIC 端口利用率要看对应窗口的端口计数。 [NCCL 环境变量][n-env] · [nccl-tests][tests] · [性能列定义][tests-perf]

## Simple Primitives 如何等待、计算和归还 slot

`runRing()` 把 `ring->prev`、`ring->next` 作为 `recvPeers`、`sendPeers` 交给 `Primitives`。树把父、子列表按收发方向传入。Simple 构造函数按 `Fan` 的上限和 `-1` 终止值统计邻居，给线程分配角色，并从当前 channel 的 peer 表选择连接索引。此时网络或 P2P 连接已由 transport 建好。 [Ring 与 Tree 构造调用][n-ring] · [Simple 构造与连接装载][n-simple-ctor]

| 角色 | 使用的连接字段 | 职责 |
| --- | --- | --- |
| `RoleWaitRecv` | `recv[connIndex].tail` | 等待对端发布当前 slice，准备读取地址 |
| `RoleWaitSend` | `send[connIndex].head` | 等待可复用空间，准备写入地址 |
| `RolePostSend` | `send[connIndex].tail` | 发布发送进度 |
| `RolePostRecv` | `recv[connIndex].head` | 发布消费进度，归还 slot credit |

`loadRecvConn()` 和 `loadSendConn()` 负责装载这些指针，带入连接上已有的 `step`，按 chunk 粒度对齐，并按角色缓存 buffer 与可选 FIFO 元数据。默认路径把等待角色放在较小的线程编号，发布角色放在尾部。workers 按 `tid < nworkers` 划分，等待角色中的线程也可以参与数据处理。符合条件的发送分支预留尾部一个 warp，使 fence 与别的 slice 的数据处理有机会交叠。 [连接装载与分工][n-simple-conn] · [Simple 构造函数][n-simple-ctor]

常规 buffered slice 的流程为 `waitPeer → subBarrier → reduceCopy → barrier → postPeer`。`waitPeer()` 检查进度、设置共享的源与目标指针。worker 子组同步后，`reduceCopy()` 按模板组合执行复制、归约、写用户输出或继续发送。全组 `barrier()` 将数据处理和发布线程协调起来。发送角色在写过数据或启用连接 FIFO 的路径上执行 `fence_acq_rel_sys()`，随后推进发布指针，使其他 GPU 或代理看到该进度时可以按协议消费。真实 `genericOp()` 还处理直写或直读用户缓冲区、网络注册缓冲区、设备侧解包和空 slice。 [waitPeer 与 postPeer][n-simple-wait] · [genericOp][n-simple-op]

### 两个计数器如何阻止提前覆盖

在常规循环 FIFO 上，`step` 是按逻辑进度增长的计数，`step % NCCL_STEPS` 才是物理 slot。一次 slice 可消耗 `StepPerSlice` 个 step 单位。接收方等 `tail >= step + StepPerSlice`，确认这一段已发布。发送方等 `head + NCCL_STEPS >= step + StepPerSlice`，确认随后的发送仍落在能安全使用的窗口里。这里的 head 与 tail 表示逻辑消费者和生产者的进度。Transport 可以将 GPU 接到代理端点，连接字段具体映射到哪里由 transport 决定。 [设备连接结构][n-device] · [Simple 的等待条件][n-simple-wait]

教学示意取 `NCCL_STEPS=4`、`StepPerSlice=1`。指定提交中实际常量是 8。

| 发送方当前进度 | 消费者 head | 可发送判断 | slot 0 的状态 |
| --- | ---: | --- | --- |
| `step=4` | 0 | `0 + 4 < 4 + 1`，等待 | 仍保留逻辑 step 0 的数据 |
| `step=4` | 1 | `1 + 4 >= 4 + 1`，可发送 | 逻辑 step 0 已消费，复用 `4 % 4 = 0` |

这是 NCCL 连接上的 buffer credit。InfiniBand 链路 credit 管的是链路接收端的缓冲额度，NIC doorbell 是通知设备处理已提交队列工作的机制。三者分别发生在不同层次。 [`NCCL_STEPS` 定义][n-steps] · [等待条件][n-simple-wait]

## LLGenericOp 如何把就绪信号放进数据行

### 16 字节 line 与两种等待

`ncclLLFifoLine` 是 16 字节，顺序为 `data1 | flag1 | data2 | flag2`，各字段 4 字节。两段 data 合起来是一个 64-bit payload，两段 flag 使用同一预期值。LL GPU 接收方轮询行内 flag 来知道数据何时就绪，发送方仍要用连接级 head 保护循环 slot。 [LL line 定义][n-lltypes] · [LL 收发原语][n-ll-wire]

按源码注释，flag 跟在对应 data 后面，正确性依赖连续的网络写入，或对应 8 字节写的原子性，避免部分网络写入先暴露 flag。接收方用 `ld.volatile.global.v4.u32` 重读四个 32-bit 字段，发送方的 `storeLL()` 用 `st.volatile.global.v4.u32` 以这个布局写出四个字段。这里的向量宽度描述一次指令处理的数据布局，本身没有提供跨设备的 16 字节全局原子性保证。 [LL 布局注释][n-lltypes] · [读写 PTX 与 flag 检查][n-ll-wire]

有效数据每行 8 字节，所以 `EltPerLine = 8 / sizeof(T)`。FP64 每行 1 个，FP32 每行 2 个，FP16/BF16 每行 4 个，INT8 每行 8 个。线程 `tid` 从第 `tid` 行开始，每次将 line offset 加 `nthreads`，将元素位置推进 `nthreads * EltPerLine`。例如 FP32、128 个线程时，线程 5 的前两条 line 是 5 和 133，对应元素 10、11 和 266、267。最后一行可以只有一部分元素，`eltInLine` 限定本地读写范围。 [LLGenericOp 的线程步长][n-ll-op] · [DataLoader 与 storeData][n-ll-loader]

### 从本地加载读到转发

模板参数 `RECV`、`SEND` 控制是否收发，`SrcBuf`、`DstBuf` 指定是否读取或写回用户缓冲区。`LLGenericOp<1,1,Input,-1>` 读取本地输入、接收并归约，再转发结果。`LLGenericOp<1,0,-1,Output>` 读取 peer 的数据并写本地输出。以下按源码执行顺序展开。 [LLGenericOp][n-ll-op] · [原语与模板实例][n-ll-wrappers]

1. **先预留发送 slot。** 先将负的 `nelem` 视为 0。发送路径以 `divUp(nelem, EltPerLine) * sizeof(ncclLLFifoLine)` 作为 `waitSend()` 的参数。负责 head 的线程等待 credit，必要时给连接 FIFO 写本次字节数，然后用组内 barrier 让其他线程继续。即便 payload 为 0，也可能要预留 slot 以进行 cleanup。
2. **发起本地读与其他 peer 的预读。** 有本地源时，`DataLoader.loadBegin()` 开始加载当前行所需的元素。有接收时，`readLLBeginAll<1>()` 对 peer 1 及之后的活跃来源先取一份 data/flag 快照，然后 `readLL(offset, 0)` 读取第一个 peer。单入边 Ring 没有后续 peer 可供这一步预读。
3. **等待对应代次的行。** 接收地址来自 `(recvStep[i] % NCCL_STEPS) * stepLines + offset`，期望 flag 是 `NCCL_LL_FLAG(recvStep[i] + 1)`。正常路径下两个 flag 都匹配才接受 payload。后续 peer 的 `readLLFinish()` 先检查预读值，只在 flag 未达到预期时继续重读。轮询另有 abort 检查。
4. **整理本地数据并计算。** `loadFinish()` 返回打包后的 64-bit 数据，小元素路径会用 funnel shift 整理非对齐的加载结果。仅来自本地 `Input` 的数据应用 `applyPreOp`。随后用 `applyReduce` 累加各来源，有 `postOp` 时才应用 `applyPostOp`。例如 Ring 最后一次归约把 `postOp` 设为 true。提前发起读为遮蔽内存延迟留下空间，实际交叠取决于生成指令、内存和对端到达时间。
5. **写下一跳与本地输出。** 对发送 peer 调 `storeLL()`，使用该连接的 `sendFlag(i)`，也就是 `NCCL_LL_FLAG(sendStep[i] + 1)`。若有本地目标，再用 `storeData()` 写入有效元素。每个线程按前面的 stride 进入下一行。

处理完这个范围后，接收端推进 `recvStep`，`postRecv()` 先做组内 barrier，再推进 head，把 credit 还给生产者。发送端通过 `incSend()` 推进 `sendStep`。命中 `NCCL_LL_CLEAN_MASK` 时，它还会用当前 flag 补写这次未覆盖的行，连接 FIFO 按相应路径给出整 slot 大小。flag 位宽有限，会循环复用；cleanup 防止冷区残留的旧 flag 在日后回绕时被误判为新数据。 [LL 的 credit、读写和 cleanup][n-ll-wire] · [LLGenericOp 主循环][n-ll-op] · [flag 常量][n-lltypes]

### Simple、LL 与 LL128 的取舍

| Protocol | 接收端的就绪依据 | 数据布局与代价 |
| --- | --- | --- |
| Simple | 常规路径检查连接的 tail，发送方检查 head | payload 按 slice 处理，发送端按路径做发布前 fence，无逐行 flag 开销 |
| LL | 等待 16 字节行里两个 flag 达到预期，发送方仍检查 head | 8 B payload 加 8 B flag。通过行内信号缩小数据就绪粒度，标记占行宽的一半 |
| LL128 | 按 LL128 的行内 flag 与 warp 协作方式检查 | 固定提交的常规 line 为 128 **字节**，由 15 个 64-bit 数据字与 1 个 64-bit flag 组成，即 120 B + 8 B |

以上是 GPU 侧协议语义。实际指针映射、缓冲区所在的内存及网络路径是否要经过代理随 transport 变化，协议也要符合平台的可见性和选用条件。读内核时间线时，可以先从 Work 的 start/end event 判断通信流处在哪，再从 channel 与拓扑定位承载路径，最后区分正在等的是数据就绪还是可写空间。下一篇可以沿 NET 连接继续看，GPU 已经发布进度后，host proxy 怎样把这份工作交给网络设备。 [Simple 原语][n-simple-op] · [LL128 原语][n-ll128] · [LL128 line 常量][n-ll128types] · [NET transport][n-net]

[previous]: /2026/12/01/2026-12-01-megatron-rank-groups-pytorch-nccl-allreduce/
[pytorch]: https://github.com/pytorch/pytorch/commit/dda1c907ad430a353606c7dfcd98e61c7b763f49
[nccl]: https://github.com/NVIDIA/nccl/commit/351f33fd087e0c4d0cfb99f1c61dc13da7996c28
[p-allreduce]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/ProcessGroupNCCL.cpp#L1073-L1116
[p-record]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/WorkNCCL.cpp#L154-L191
[p-state]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/WorkNCCL.hpp
[p-status]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/WorkNCCL.cpp#L315-L395
[p-queue]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/WorkNCCLQueue.cpp
[p-utils]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/ProcessGroupNCCLUtils.cpp
[p-stream]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/ProcessGroupNCCLUtils.cpp#L600-L621
[p-wait]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/WorkNCCL.cpp#L397-L485
[p-barrier]: https://github.com/pytorch/pytorch/blob/dda1c907ad430a353606c7dfcd98e61c7b763f49/torch/csrc/distributed/c10d/nccl2/ProcessGroupNCCL.cpp#L1803-L1854
[n-ring]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/all_reduce.h#L14-L83
[n-tree]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/all_reduce.h#L86-L246
[n-tree-ll]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/all_reduce.h#L761-L788
[n-device]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/include/device.h
[n-steps]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/include/device.h#L26
[n-graph]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/graph/search.cc
[n-tuning]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/tuning/tuning.cc
[n-net]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/transport/net.cc
[n-p2p]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/transport/p2p.cc
[n-simple-ctor]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/prims_simple.h#L620-L705
[n-simple-conn]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/prims_simple.h#L483-L576
[n-simple-wait]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/prims_simple.h#L99-L176
[n-simple-op]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/prims_simple.h#L178-L305
[n-lltypes]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/include/nccl_device/impl/ll__types.h
[n-ll-wire]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/prims_ll.h#L38-L154
[n-ll-loader]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/prims_ll.h#L186-L237
[n-ll-op]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/prims_ll.h#L238-L311
[n-ll-wrappers]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/prims_ll.h#L387-L410
[n-ll128]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/device/prims_ll128.h
[n-ll128types]: https://github.com/NVIDIA/nccl/blob/351f33fd087e0c4d0cfb99f1c61dc13da7996c28/src/include/nccl_device/impl/ll128__types.h
[n-env]: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html
[tests]: https://github.com/NVIDIA/nccl-tests
[tests-perf]: https://github.com/NVIDIA/nccl-tests/blob/master/doc/PERFORMANCE.md
