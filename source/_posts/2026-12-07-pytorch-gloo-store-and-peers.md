---
title: "MASTER_PORT 明明能连，为什么两个训练进程还是加不出 1 + 2？"
date: 2026-12-07 10:19:00
categories: AI Infra
tags: [PyTorch, 分布式训练]
description: "用两个 CPU 进程区分 TCPStore 的会合连接和 Gloo 的张量连接。只改一边的网卡名，看为什么一边立即报错，另一边却在 8 秒后才超时。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  store:
    type: 理解检查
    question: 两个 rank 都读到了对方刚写入 Store 的值，但 rank 0 随后在建组时等待一个键超时。下一条最有区分度的证据是什么？
    choices:
      - answer: 在 rank 0 再测一遍 Store 端口能否建立 TCP 连接
        explanation: 双方交换当前运行的值已经验证了更多内容。再连一次端口，仍然不知道另一方是否成功创建了 Gloo 通信设备。
      - answer: 看 rank 1 在同一轮建组时的第一条错误，再对照两边选择的接口
        correct: true
        explanation: 如果 rank 1 在创建通信设备时已经失败，它就发不出后续建连信息。rank 0 等这个信息也会超时。
      - answer: 直接增加集合通信超时
        explanation: 延长时间可以容忍迟到的进程，但无法让一个不存在的网卡接口出现。
---

两个训练进程，一个拿着数字 1，一个拿着数字 2。它们都能连上 `MASTER_PORT`，甚至能通过这个端口读到对方刚写的值。现在让两边一起求和，为什么连这一步都可能走不到？

**两个进程能找到同一个会合点，只验证了启动过程的一段。** 在本文的 PyTorch Gloo 实验里，它们先借会合点交换信息，再建立彼此之间的连接。把其中一边的网卡名写错，前一步仍然成功，后一步就会停下来。整个实验用两颗数字和两个 CPU 进程就能看清。

<!-- more -->

## 两个进程怎样找到对方？

PyTorch 给同一次作业里的每个进程分配一个编号，叫 **rank**。这里一共两个进程，编号是 0 和 1。它们要做的 **AllReduce** 是一次集体求和：每个进程出一个数，算完后两个进程都拿到 3。负责在它们之间传输 CPU 张量的通信后端叫 **Gloo**。[PyTorch 2.8 集合通信文档](https://docs.pytorch.org/docs/2.8/distributed.html#torch.distributed.all_reduce)

先解决一个比加法更早的问题：rank 0 怎么知道去哪儿找 rank 1？PyTorch 提供 **TCPStore**，一个可以通过 TCP 读写的小型键值服务。在常见的环境变量初始化方式里，`MASTER_ADDR` 和 `MASTER_PORT` 给出会合的地址和端口。可以把 Store 想成大家事先约好的留言处。每个人都知道留言处在哪儿，却还不知道另一个人的联系方式。[PyTorch 2.8 环境变量初始化](https://docs.pytorch.org/docs/2.8/distributed.html#environment-variable-initialization) · [TCPStore 接口](https://docs.pytorch.org/docs/2.8/distributed.html#torch.distributed.TCPStore)

为了单独检查每一步，实验在父进程里启动一个 TCPStore，然后把同一地址交给两个子进程。这样即使某个 rank 建组失败，Store 仍在。两边先各写一个键，再读对方的键。下面是从完整脚本中抽出的三步。

```python
store.set(f"ready/{rank}", str(rank))
assert store.get(f"ready/{1 - rank}").decode() == str(1 - rank)

dist.init_process_group("gloo", store=store, rank=rank, world_size=2)
value = torch.tensor(rank + 1)  # rank 0 出 1，rank 1 出 2
dist.all_reduce(value)          # 成功时，两边的 value 都变成 3
```

第一步比测端口更有用。TCP 握手成功只能说明这个地址上有人接连接；读到另一进程在**本次运行**写的值，还能说明两个进程都执行到了这里，并且用的是同一个 Store 和键前缀。代码下一行才开始建立进程组。

## 正常运行时，加法走哪条连接？

在一台 macOS 机器上运行 PyTorch 2.8.0，两边都选本机回环接口 `lo0`。这个接口让本机进程用 TCP 通信。下图端口来自一次实际运行，再运行时系统可能选到别的端口。

```mermaid
flowchart TB
    S["父进程 · TCPStore · 52247"]
    R0["rank 0 · 张量 1"]
    R1["rank 1 · 张量 2"]
    R0 -->|"写自己的键、读对方的键"| S
    R1 -->|"写自己的键、读对方的键"| S
    R0 <-->|"Gloo 对等连接 · 52253 ↔ 52251"| R1
```

建组之前，脚本记录每个进程已建立的 TCP 连接。求和结束、进程组仍在时，再记录一次。在两边新增的连接里找同一对端口：如果这边的本地端口恰好是那边的远端端口，反过来也成立，就能把同一条连接的两端对上。本例所有端点都在回环地址。

| 在哪个进程看 | 交换准备信息时的 Store 端口 | 建组后观察到的对等连接（本地 → 对端） | 求和结果 |
| --- | ---: | --- | ---: |
| rank 0 | 52247 | 52253 → 52251 | 3 |
| rank 1 | 52247 | 52251 → 52253 | 3 |

为什么会有下面这条横线？PyTorch 2.8 的 Gloo 进程组把 Store 和所选通信设备交给 `connectFullMesh`。在本例走到的 Gloo 实现里，进程先把可连接的端点信息写进 Store，读取对方的信息，再对相应的地址调用 `connect`。Store 给双方提供了地址，张量集合通信有自己的连接可用。端口快照验证了连接的存在，快照本身并没有逐包记录张量内容。[PyTorch 2.8.0 进程组源码](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/csrc/distributed/c10d/ProcessGroupGloo.cpp#L584-L605) · [该版本 Gloo 的端点交换与连接](https://github.com/pytorch/gloo/blob/c7b7b022c124d9643957d9bd55f57ac59fce8fa2/gloo/transport/context.cc#L58-L88)

## 只改 rank 1 的网卡名，谁先报错？

第二轮仍用同一个 Store 端口、同样的两个进程编号、同样的输入，换一个键前缀以隔离两轮留言。唯一的故障条件是把 rank 1 的 `GLOO_SOCKET_IFNAME` 设为本机不存在的 `no_gloo_iface`。这个变量告诉 Gloo 用哪个网络接口建连。两个进程访问 Store 仍然用已知的回环地址。[PyTorch 网络接口选择](https://docs.pytorch.org/docs/2.8/distributed.html#choosing-the-network-interface-to-use)

| 观察顺序 | rank 0 | rank 1 |
| --- | --- | --- |
| 先交换准备信息 | 读到 rank 1 写的值 | 读到 rank 0 写的值 |
| 开始建立 Gloo 进程组 | 等待对方的建连信息 | 找不到指定网卡，报 `Unable to find address for: no_gloo_iface` |
| 本次运行的结局 | 等待 8 秒后报 `wait timeout after 8000ms` | 已退出建组，未进入求和 |

如果只收集 rank 0 的最后一行日志，会看到它在等 Store 里的一个键。可它早就通过同一端口读过 rank 1 的准备信息。**等不到的，是 rank 1 创建 Gloo 通信设备以后才有机会写下的信息。** rank 1 更早的网卡错误，恰好解释了 rank 0 更晚的超时。把 8 秒改成 80 秒，只会让这一次等待更久。[实验所用 Gloo 传输实现](https://github.com/pytorch/gloo/blob/c7b7b022c124d9643957d9bd55f57ac59fce8fa2/gloo/transport/uv/device.cc#L62-L107)

## 放回两个训练 Pod，该怎样查？

假设两个节点各运行一个训练 Pod。排查时，我会在训练进程的日志里分别标出「开始建组」「建组成功」「第一次小张量求和成功」，附上 rank、主机名和时间。这样 rank 0 报超时时，可以直接去看 rank 1 最后走到了哪一行。

| 拿到的证据 | 接下来检查什么 |
| --- | --- |
| 一个 rank 连准备信息都没写出 | 看该进程有没有启动、解析到哪个 Store 地址、实际使用哪个端口和作业前缀。先让两个 rank 读到对方本轮写的值。 |
| 准备信息交换成功，其中一个 rank 报接口不存在 | 在**该训练容器内**核对接口名和地址。宿主机有这个名字，不保证容器内也有。跨节点时应选对端可达的接口。 |
| 两边都有接口，日志却报对端地址建连失败 | 对照进程实际公布的 Pod 地址、对端路由以及这两个作业成员之间的网络策略。只放行到 Store 的端口，不能证明图中的横线可走。 |
| 建组和首次求和都成功，训练后半段才停 | 对齐各 rank 的批次和集合通信调用顺序。站内的[双进程 DDP 实验](/2026/12/05/2026-12-05-pytorch-ddp-uneven-inputs/)展示过另一种等待：一个 rank 已经读完数据，另一个还要同步最后一批。 |

这里测的是单机 CPU Gloo，使用默认的建连方式。PyTorch 也提供按需建连选项，受支持的传输实现可能到第一次用某条路径时才暴露错误。跨机验证要把两个进程放在两个目标节点上，用各自对外可达的地址；如果生产作业用 NCCL 和 GPU，还要在同样的部署上验证那条张量路径。站内[《一张 RDMA 网卡怎么区分不同的训练任务》](/2026/11/24/2026-11-24-RDMA%E7%BD%91%E5%8D%A1%E5%A6%82%E4%BD%95%E5%8C%BA%E5%88%86%E4%B8%8D%E5%90%8C%E8%AE%AD%E7%BB%83%E4%BB%BB%E5%8A%A1/)讲过成员会合与 RDMA 连接的分工，这次的两个端口和两份错误日志给了判断这个分界的实验证据。[PyTorch 按需初始化说明](https://docs.pytorch.org/docs/2.8/distributed.html#improving-initialization-time)

## 自己复验

在支持 Gloo 的 PyTorch 2.8.0 环境中运行脚本，系统需提供 `lsof`。实测环境为 macOS，脚本也提供了 Linux 的回环接口名 `lo`。它只在本机运行，自动选择 Store 端口，并依次执行正常组和故障组。正常组会核对双方的端口是否互为对端，故障组会核对两边是否都在建组阶段失败。[下载双进程实验脚本](/examples/pytorch-gloo-store-and-peers.py)

```bash
python pytorch-gloo-store-and-peers.py
```

{% self_check store %}
