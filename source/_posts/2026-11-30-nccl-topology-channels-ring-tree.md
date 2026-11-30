---
title: "NCCL 怎么搬一桶梯度？从 GPU 拓扑读懂通信参数"
lead_title_break_after: "？"
date: 2026-11-30 10:20:00
updated: 2026-11-30 11:50:12
categories: AI Infra
tags: [NCCL, GPU, RDMA, 分布式训练]
description: "跟踪两台机器、四张 GPU 上的一桶 96 MiB 梯度，读懂拓扑矩阵，算清 Ring 的六轮收发，再看换网卡、加通道和调缓冲区分别会改变什么。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  bandwidth:
    type: 随堂判断
    question: 单看 900 GB/s 和 400 Gb/s 两个标称值，就能预测这桶梯度跨机会慢 18 倍。
    choices:
      - answer: 成立
        explanation: 900 GB/s 合计了单张 GPU 的收发两个方向，400 Gb/s 是一个端口的单向线速。相除前还差一步，把两者换成同一方向、同一单位。
      - answer: 不成立
        correct: true
        explanation: 统一到单向是约 450 GB/s 对 50 GB/s。两者的比值只比较硬件上限，实际梯度耗时还取决于分片、使用的端口和并发流量。
  ring-bytes:
    type: 随堂单选
    question: 四张卡各有 96 MiB 输入。经典均匀 Ring AllReduce 完成后，只看 rank 1 的发送方向，一共搬了多少？
    choices:
      - answer: 96 MiB
        explanation: 这是应用交给每个 rank 的输入大小。试着把它分成四片，再分别数归约和分发各发出几片。
      - answer: 144 MiB
        correct: true
        explanation: 每片 24 MiB。归约发三片，分发再发三片，六次共发 144 MiB。另有 144 MiB 从接收方向进入。
      - answer: 288 MiB
        explanation: 你把两个方向加在了一起。288 MiB 是这个 rank 的发送量与接收量之和，题目只数发出的字节。
  nic-evidence:
    type: 随堂单选
    question: 日志里同时出现引导接口 eth0 和 RDMA 端口 mlx5_0:1。要验证这桶梯度经过哪个出口，哪组证据最直接？
    choices:
      - answer: 只看初始化时第一个出现的接口名
        explanation: 建立通信组时，进程会先交换连接信息。这条记录可以解释进程怎样找到对端，却不能单独定位梯度经过的端口。
      - answer: 在隔离的测试窗口里，对照数据通道所用后端及相应端口的收发字节增量
        correct: true
        explanation: 通道记录给出候选路径，同时段的计数增量验证端口上确有流量。隔离背景流量后，才有依据把增量归到这次测试。
      - answer: 找 topo 矩阵里离 GPU 最近的网卡
        explanation: 矩阵能说明哪条物理路径较近，仍需核实作业是否选择了它，以及一段测试期间它是否真的在收发数据。
  cta-tradeoff:
    type: 随堂判断
    question: 提高 CTA 下限后，通信单测的 busbw 上升，就足以把这个设置写进训练配置。
    choices:
      - answer: 足以
        explanation: 单测里只有通信在争取 GPU 资源。训练时还要让出线程块可以使用的执行资源给计算算子，关键依赖可能更晚才完成。
      - answer: 还要看训练 step
        correct: true
        explanation: 固定并行组、梯度桶和负载，对比通信与计算重叠的时间线、实际 step 耗时和波动。单测收益能在训练里复现，才有保留设置的依据。
---

两台服务器，各选两张 GPU。每张卡算出了 96 MiB 梯度，接下来要做一次求和 AllReduce，让四张卡都拿到同一份结果。有人建议多开几个 NCCL channel，有人想换网卡，还有人想把通信缓冲区翻倍。**如果瓶颈是 A 到 B 共用的一个 400 Gb/s 出口，哪项改动能让出口多出一倍带宽？**

要回答它，可以顺着一份数据问三件事：**走哪条路，派几组搬运工，每次搬多大一件。** 网卡选择改变可用的路，channel 让多组工作并行推进，而真正发出的分片有多大，还取决于算法、协议和调度。下面沿同一桶梯度，把这三件事拆开看。

<!-- more -->

## 先把带宽换成同一种单位

一次跨机传输可以连续走几段路。发送 GPU 的显存接到本机网卡，网卡把数据发给对端，对端网卡再写入接收 GPU 的显存。如果任务先在机内归约，同一份梯度在到达网卡以前，还可能经过 NVLink。

| 要走的路 | 一组可对照的规格 | 对这桶梯度意味着什么 |
| --- | --- | --- |
| 机内 GPU ↔ GPU，经 NVLink / NVSwitch | H100 SXM 有 18 条第四代 NVLink，每 GPU 收发合计峰值 900 GB/s | 统一看发送方向约为 450 GB/s，多条链路共用这个预算 |
| 机内 GPU ↔ GPU 或 GPU ↔ 网卡，经 PCIe | PCIe 4.0 x16、5.0 x16 单向理论带宽约 32、64 GB/s | 实际还取决于协商宽度、交换机上联和争用，GPU 到网卡这一段也值得单独查 |
| 跨机，经 InfiniBand 或 RoCE | 单个 400 Gb/s 端口单向线速折合 50 GB/s | 启用 GPUDirect RDMA 时，网卡可直接访问已注册的 GPU 缓冲区；协议开销会占用部分线速 |
| 跨机，经 TCP Socket | 若走 10 Gb/s 网口，单向线速为 1.25 GB/s；若走 100 Gb/s 网口，则为 12.5 GB/s | TCP 的吞吐取决于实际网口、主机协议栈和负载，一条 TCP 路径也可以接在高速网卡上 |

拿 900 除以 50 会得到 18，却把 GPU 的双向汇总值与单端口的单向值放在了一起。改成同一方向，450 除以 50 约为 9；这个 9 仍然只比较两个硬件上限。服务器有几个端口、并行组如何放置、其他作业是否共享上联，都会改变这次 AllReduce 的耗时。[NVIDIA Hopper 互联规格][hopper] · [GPUDirect RDMA 文档][gdr]

这也是张量并行（TP）通常优先放在高速互联域内的原因。很多模型的 TP 在一层中就要交换结果，后续算子要等它完成。数据并行（DP）的梯度可以分桶，让先准备好的桶与后面的反向计算重叠。放置策略要看**哪次通信挡住了下一个算子**。测时延也要保留这个口径：两个端口间的小包往返、四个 rank 的集合操作、训练 step 中暴露出来的等待，各自回答不同的问题。[NCCL 的调度依据][tuning] · [站内案例：把慢掉的 80 毫秒定位到具体阶段][slow]

{% self_check bandwidth %}

## 读拓扑矩阵时，沿 GPU 行读两遍

先在每台机器上运行下面的命令。第一行看设备之间怎样连接，后两行分别核对 GPU 之间的 P2P 读、写能力。[nvidia-smi 拓扑命令][smi]

```bash
nvidia-smi topo -m
nvidia-smi topo -p2p r
nvidia-smi topo -p2p w
```

假设 A、B 都是八卡 H100 SXM 服务器，各选 GPU0 和 GPU4。下面是为了讲解构造的**单机矩阵节选**；两块网卡分别靠近两个 NUMA 节点。实际机器以自己的矩阵和 NIC Legend 为准。

```text
        GPU0  GPU4  NIC0  NIC1
GPU0      X   NV18   PIX   SYS
GPU4    NV18    X    SYS   PIX

NIC0 = mlx5_0     NIC1 = mlx5_1
```

**第一遍横着看 GPU。** GPU0 到 GPU4 的 `NV18` 表示路径使用 18 条聚合 NVLink，在 NVSwitch 平台上可以经过交换芯片。`NV12` 的读法相同，数字表示链路条数。两项标签都无法告诉你训练期间还剩多少可用带宽。

**第二遍用同一行找出口。** GPU0 到 NIC0 是 `PIX`，GPU4 到同一块 NIC0 却是 `SYS`。这就给出了可以验证的假设：如果两块卡的流量都挤向 NIC0，要在日志里确认实际使用的出口、中继 GPU 和通道，再查对应端口的字节计数。仅有一个 `PIX` 无法证明 GPUDirect RDMA 已经启用。[GPU 与网卡之间的数据路径][local-gdr]

| 矩阵标签 | 路径经过什么 |
| --- | --- |
| `PIX` / `PXB` | 一处 PCIe 交换层级 / 多个 PCIe 交换层级，PXB 路径不经 PCIe Host Bridge |
| `PHB` | 经过 PCIe Host Bridge，通常位于 CPU |
| `NODE` | 在同一 NUMA 节点内跨 PCIe Host Bridge |
| `SYS` | 还要经过 NUMA 节点之间的互联，例如双路 Intel 主机上的 UPI |

经过 CPU 根桥不等于数据一定要复制进主机内存。拓扑标签描述连接关系；P2P 是否可用、NCCL 实际选了哪种传输、并发时能跑多快，需要分别核实。

## 沿 Ring 跟住一个分片

给 A 的两张卡编号为 rank 0、1，B 的两张卡编号为 rank 2、3，一个 rank 对应一个训练进程。选一条示意环 `0 → 1 → 2 → 3 → 0`。每张卡把 96 MiB 分成四个 24 MiB 的分片。给四个分片依次标上 **a、b、c、d**，各挑一个元素画在格子里。两列虚线框分别代表主机 A、B；跨列箭头经过两端网卡。**箭头旁写本轮发出的值，GPU 格子里写本轮结束后的值**，描边标出刚收到并更新的格子。

看第一轮，可以把眼睛放在 rank 1 上。它从 rank 0 收到 a 的 1，把本地的 2 加成 3。就在同一轮，它还把另一个分片 b 的 3 发给了 rank 2。四条边都有东西在传，每条边传的是一个 24 MiB 分片；图上的小数字让我们看清其中一次加法。

前三轮是 **ReduceScatter**。沿 a 看，部分和依次为 3、7、15，最后停在 rank 3。暂停在第三轮，再看另外三张卡：rank 0 拿到 b＝19，rank 1 拿到 c＝23，rank 2 拿到 d＝27。后三轮是 **AllGather**。沿同一组箭头，四张卡转发已经求完和的分片，直到每张卡都能从左到右读出 **15、19、23、27**。

这样就能自己推导传输量。每个 rank 每轮发 24 MiB、同时收 24 MiB，六轮总计**发送 144 MiB，也接收 144 MiB**。一般地，若每个 rank 的输入为 S，经典均匀 Ring AllReduce 的每 rank 发送量为 `2 × (N − 1) / N × S`。这里的六轮是逻辑通信轮次；从 A 到 B 的一条逻辑边，沿途可能经过多台交换机。要核对某个物理端口转了多少数据，得看环怎样映射到端口，以及同一端口还承载了哪些通道。[nccl-tests 的 AllReduce 带宽推导][perf]

{% self_check ring-bytes %}

## 换成 Tree 后同一个分片怎样走

保留两台主机和四张 GPU 的位置，只取环图中 a 的四个贡献（1、2、4、8）放到一棵树里，选 rank 0 做根，rank 2 做 B 上的分支。第一步两台机器可以同时做本地加法。停在这一步，A 上只有 3，B 上只有 12，任何一方都还不能使用最终梯度。然后 B 把 12 发给 A，A 得到 15，再沿树将结果送回。

这幅图只画一棵树的一个分片。平衡树的上下行深度随 rank 数按对数增长，短消息往往受益于较少的串行轮次。NCCL 还使用**互补双二叉树**，把数据分给两棵树，让一棵树里的内部节点在另一棵树里尽量充当叶子，分摊转发工作。因此，“大消息偏向 Ring、小消息可以试 Tree”适合作为实验假设。具体交叉点还取决于拓扑、协议、rank 数和卸载能力。[NVIDIA 对双二叉树的说明][tree] · [NCCL 调优模型][tuning]

## 搬运工在哪里，箱子有多大

一个 **channel** 可以理解为并行推进一部分数据的逻辑通道。在常见的 GPU 集合通信内核路径中，一个活跃 channel 对应一个 CUDA 线程块（CTA）。GPU 把线程块调度到流式多处理器（SM）上，一个 SM 可以容纳多个满足资源条件的线程块。物理网口、网络连接上的 QP、GPU 上的 channel 和 SM 分属不同层，同一个 400 Gb/s 端口可以承载多个 channel 的流量。[NCCL 调优指南][tuning] · [线程块与通道参数][workers]

把四个分片想成四件待送的货，就容易区别几种“大小”。96 MiB 是应用给每个 rank 的梯度桶，24 MiB 是上面纸面例子里按 rank 数均分的分片。实际 NCCL 还可以把工作分给多个通道并继续切小，让流水线同时收发。`NCCL_BUFFSIZE` 管的是 GPU 对之间通信使用的缓冲区容量，默认 4 MiB；这个数不能直接换算成每个网络包的大小、某个 SM 的片上存储，或一次 AllReduce 一共发几次。[通信缓冲区定义][buff]

| 如果想改变…… | 对应变量 | 具体会改变什么 |
| --- | --- | --- |
| GPU 直接互访 | `NCCL_P2P_DISABLE` | 设为 1 排除 NCCL 的 GPU P2P 传输，包括通过 NVLink 或 PCIe 的直接互访。可用于对照某对 GPU 的异常，后续路径取决于可用传输。 |
| 经主机内存中转 | `NCCL_SHM_DISABLE` | 设为 1 排除共享内存传输。如果一对 GPU 也无法 P2P，NCCL 可以改用网络。 |
| 跨机用哪个 RDMA 端口 | `NCCL_IB_HCA` | 筛选 IB/RoCE 的 HCA 和端口。若本机设备名吻合，shell 中的 `NCCL_IB_HCA='=mlx5_0:1'` 精确选中该设备的 1 号端口。 |
| Socket 走哪张网 | `NCCL_SOCKET_IFNAME` | 筛选 IP 接口，可影响默认 socket 引导连接，也影响使用 Socket 传输时的数据路径。初始化日志里出现某个以太网口，梯度仍可能走 RDMA。 |
| 一条 RDMA 连接用几个队列对 | `NCCL_IB_QPS_PER_CONNECTION` | 多个 QP 可给多路径网络提供更多可区分的流。能否分散到不同上联，要看路由散列和流量怎样分给这些 QP。 |
| RoCE 用本地 GID 表的哪一项 | `NCCL_IB_GID_INDEX` | 索引由本机端口的 GID 表决定。NCCL 2.21 起可动态选择，通常留空。旧版用 `show_gids` 核对 RoCE 版本、地址和端口，不能把数字 3 当成 RoCEv2 的标准。 |
| 分片沿什么逻辑图流转 | `NCCL_ALGO` | 限定候选算法，例如 Ring 或 Tree。具备相应平台和插件能力时，还可能有 CollNet、NVLS 等候选；交换机是否参与归约需核对实际配置。 |
| 通道怎样传递数据和完成信号 | `NCCL_PROTO` | Simple、LL 和 LL128 在延迟、吞吐和平台支持上有差异。通常交给 NCCL 选择；在不支持的平台强制 LL128 有数据损坏风险。 |
| GPU 通信工作的并行度 | `NCCL_MIN_CTAS`、`NCCL_MAX_CTAS` | NCCL 2.17 起用它们代替已弃用的 `NCCL_MIN_NCHANNELS`、`NCCL_MAX_NCHANNELS`。更多线程块可能填满空闲链路，也可能挤占计算资源。很小的消息实际使用的通道还可能少于设定下限。 |
| 每组搬运工派多少线程 | `NCCL_NTHREADS` | 设置每个通信线程块的 CUDA 线程数，支持 64、128、256、512。线程数和线程块数可以分别影响 GPU 资源占用。 |
| 通信缓冲区留多大 | `NCCL_BUFFSIZE` | 单位是字节。要验证调大缓冲是否值得，应同时记录通信时间、显存占用和训练吞吐。 |

对照自己安装的 NCCL 版本使用这张表。尤其要区分两类设置：平台确实需要固定的接口名可以随作业配置保存；为了定位问题临时限定的算法、协议和并行度，实验结束后应恢复自动选择。[NCCL 环境变量手册][env] · [NVIDIA 的 RoCE GID 排查说明][gid]

{% self_check nic-evidence %}

## 用两台机器验证一次选路

建通信组时，NCCL 发现 GPU、PCIe 和网卡的拓扑，建立候选通信图。提交具体集合操作时，再结合操作类型、消息大小、rank 数等选择算法、协议及工作划分，随后提交 GPU 端及所需的网络工作。一次训练可以复用同一个通信组处理许多大小不同的梯度桶。需要留档拓扑时可显式设置 `NCCL_TOPO_DUMP_FILE`。[初始化与逐次操作的调度][tuning] · [NCCL 拓扑导出选项][dump]

在一套已用 MPI 构建 `nccl-tests` 的 Open MPI 环境里，假设两机名称是 `node-a`、`node-b`，各自的 GPU 0 和 4 均已分配给本作业，测试程序在两机相同位置。下面启动四个进程，每个进程使用一张 GPU。先用默认选择跑一组大小，再单独测本文的 96 MiB 梯度桶。命令给出复现实验的条件，文中的轮次和传输量来自算例推导。[nccl-tests 运行说明][tests]

```bash
# 在两台机器各自核对 topo -m 的 GPU 与 NIC，然后从启动节点运行
export CUDA_VISIBLE_DEVICES=0,4
export NCCL_DEBUG=INFO
export NCCL_DEBUG_SUBSYS=INIT,GRAPH,NET
export NCCL_DEBUG_FILE='/tmp/nccl.%h.%p.log'

run_four_ranks() {
  mpirun -np 4 --host node-a:2,node-b:2 --map-by ppr:2:node \
    -x CUDA_VISIBLE_DEVICES -x NCCL_DEBUG -x NCCL_DEBUG_SUBSYS -x NCCL_DEBUG_FILE \
    "$@" ./build/all_reduce_perf -g 1 -b 8K -e 128M -f 2 -w 5 -n 20
}
run_four_ranks
# 只改变候选算法，沿用相同的消息分布
run_four_ranks -x NCCL_ALGO=Ring
run_four_ranks -x NCCL_ALGO=Tree
```

按 2 倍增长的扫描会从 64 MiB 跳到 128 MiB。要命中 **96 MiB**，把函数里的大小范围改为 `-b 96M -e 96M`，再各跑一遍。保留每轮的结果和两台机器各自的日志。先看正确性列 `#wrong` 是否为零，再比较小消息的完成时间和大消息的算法带宽。四个 rank 时，`nccl-tests` 的 AllReduce `busbw` 是 `algbw` 的 1.5 倍，恰好对应前面 144 / 96 的系数。验证 NIC0 是否吃满时，应另取同一窗口内该端口的收发字节增量。[性能指标定义][perf]

回到开头的 400 Gb/s 出口。多开 channel 可能把**尚未用满**的端口喂饱，却无法提高它的线速。若端口已接近上限，值得试的是另一条具备独立容量的路径；若端口仍有余量，而增加 CTA 只让通信单测变快、训练 step 变慢，就该沿 GPU 时间线看通信挤占了哪个计算算子。**最终要缩短的是训练里等这桶梯度的时间。** 这比记住某一组环境变量更能指导下一次调参。

{% self_check cta-tradeoff %}

[hopper]: https://developer.nvidia.com/blog/nvidia-hopper-architecture-in-depth/
[gdr]: https://docs.nvidia.com/cuda/gpudirect-rdma/
[smi]: https://docs.nvidia.com/deploy/nvidia-smi/index.html
[tuning]: https://developer.nvidia.com/blog/understanding-nccl-tuning-to-accelerate-gpu-to-gpu-communication/
[tree]: https://developer.nvidia.com/blog/massively-scale-deep-learning-training-nccl-2-4/
[env]: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html
[workers]: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html#nccl-nthreads
[buff]: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html#nccl-buffsize
[dump]: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/env.html#nccl-topo-dump-file
[gid]: https://docs.nvidia.com/deeplearning/nccl/archives/nccl_2297/user-guide/docs/troubleshooting.html#rdma-over-converged-ethernet-roce
[tests]: https://github.com/NVIDIA/nccl-tests
[perf]: https://github.com/NVIDIA/nccl-tests/blob/master/doc/PERFORMANCE.md
[local-gdr]: /2026/11/20/2026-11-20-gpudirect-rdma-numa-topology/
[slow]: /2026/11/28/2026-11-28-allreduce-training-network/
