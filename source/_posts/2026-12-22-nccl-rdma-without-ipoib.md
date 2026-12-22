---
title: "Pod 里没有 ib0，NCCL 怎么用 RDMA 传梯度？"
date: 2026-12-22 15:54:00
categories: AI Infra
tags: [NCCL, RDMA, InfiniBand, IPoIB, Kubernetes]
description: "跟踪两个训练 Pod 之间的一次连接，看看 NCCL 怎样用 eth0 交换连接参数、用原生 InfiniBand 传输张量，以及如何从日志验证实际的数据路径。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# Pod 里没有 ib0，NCCL 怎么用 RDMA 传梯度？

在两个节点上各启动一个训练 Pod。进入容器，执行 `ip -br addr`，只看到回环接口和一张普通网卡。

```text
lo     UNKNOWN    127.0.0.1/8
eth0   UP         10.244.1.11/24
```

再看 NCCL 日志，却发现同一行里出现了两张网卡的名字。下面是简化的示例。

```text
NET/IB : Using [0]mlx5_0:1/IB ... OOB eth0:10.244.1.11
```

梯度到底走哪张网卡？既然 Pod 连二网 IP 都没有，`mlx5_0` 又怎么知道该发给谁？

答案藏在 **OOB** 这三个字母里。OOB 是 Out-of-Band，意为带外通信。NCCL 可以先通过 `eth0` 上的 TCP 连接，让对端进程告诉自己 IB 端口和队列的编号。两边把这些编号配置进网卡，后续就能通过 InfiniBand 传输张量。

接下来，我们跟踪一次跨节点 AllReduce 中从 A 到 B 的一条连接。AllReduce 会把多个进程的张量按指定操作合并，并让每个进程得到相同结果。真实训练可能同时使用多个通道、网卡和队列，这里先看一条。

> **阅读范围**　本文按 PyTorch v2.7.0 和 NCCL v2.26.2-1 的源码讲解，假设两端位于同一原生 InfiniBand 子网，使用 NCCL 内置 IB 后端和默认 Socket Bootstrap。地址、日志和队列编号均为示例。RoCE、第三方网络插件以及使用 IP 寻址的 RDMA CM 应用需要单独分析。

## 1. 先分清两张网和两种接口

训练集群常把管理、业务使用的网络叫作“一网”，把额外建设的高速计算网络叫作“二网”。这两个名称由集群运维团队约定。本文假设普通 Pod 网络由主 CNI 插件配置，底层走以太网，二网采用 InfiniBand（IB）。

一张物理 IB 网卡也叫 HCA。Linux 提供两种常见方式使用它。

| 想做什么 | 应用使用的接口 | 常见名称 |
| --- | --- | --- |
| 用 SSH、HTTP 或普通 TCP 访问 IB 上的 IP 地址 | IP over InfiniBand，简称 IPoIB | Linux 网络接口 `ib0` |
| 让网卡访问已注册的内存，执行远程直接内存访问（RDMA） | 用户态 Verbs API，由 `libibverbs` 提供 | RDMA 设备 `mlx5_0`，字符设备如 `/dev/infiniband/uverbs0` |

```mermaid
flowchart TB
    A["普通 TCP 应用"] --> B["Socket 和 TCP/IP"]
    B --> C["IPoIB 接口 ib0"]
    C --> D["物理 IB 网卡"]
    E["NCCL 内置 IB 后端"] --> F["libibverbs"]
    F --> G["RDMA 设备 mlx5_0"]
    G --> D
```

`ip addr` 列出当前网络命名空间里的 IP 接口。要看 Verbs 能用哪些设备，可以执行 `ibv_devices`。两条命令回答的问题不同。

在 Linux RDMA 子系统使用 `shared` 模式时，多个网络命名空间可以看见同一个 RDMA 设备。管理员还需要通过设备插件等机制给容器分配相应的字符设备和访问权限，镜像里也要有匹配的用户态驱动。这样，即使宿主机的 `ib0` 留在宿主机网络命名空间，Pod 里的进程仍有机会打开 `mlx5_0`。

参考 [Linux IPoIB 驱动文档](https://docs.kernel.org/infiniband/ipoib.html)、[RDMA 网络命名空间手册](https://man7.org/linux/man-pages/man8/rdma-system.8.html)和 [RDMA Shared Device Plugin](https://github.com/Mellanox/k8s-rdma-shared-dev-plugin)。

## 2. 用两个 Pod 看懂三种编号

假设一个 Pod 运行一个训练进程。进程在通信组中的编号叫作 Rank。

| 信息 | Pod A | Pod B |
| --- | --- | --- |
| Rank | 0 | 1 |
| 普通 Pod IP | 10.244.1.11 | 10.244.2.12 |
| Pod 中的 IPoIB 接口 | 无 | 无 |
| 本机 RDMA 设备及端口 | mlx5_0 端口 1 | mlx5_0 端口 1 |
| IB 端口的 LID | 11 | 12 |
| 本次连接创建的 QPN | 1001 | 2001 |

注意两边都叫 `mlx5_0`。这个名字只在本机有意义。真正跨机器使用的是后两行。

- **LID（Local Identifier）** 由 IB 子网管理器分配。同一子网内，交换机根据目标 LID 将包转发到相应端口。
- **QP（Queue Pair）** 是网卡上的通信端点，包含发送队列和接收队列。一张网卡可以有很多 QP。
- **QPN（Queue Pair Number）** 标识一个 QP。数据到达目标网卡后，网卡根据目标 QPN 找到对应队列。

可以暂时把 LID 和 QPN 类比为 IP 和端口号。这个类比只帮助理解寻址，QP 还保存了可靠传输所需的状态。

```mermaid
flowchart TB
    subgraph A["节点 A"]
        PA["Rank 0"] --> EA["eth0 · 10.244.1.11"]
        PA --> QA["QP 1001 · LID 11"]
    end
    subgraph B["节点 B"]
        PB["Rank 1"] --> EB["eth0 · 10.244.2.12"]
        PB --> QB["QP 2001 · LID 12"]
    end
    EA <-->|TCP 交换连接参数| EB
    QA -->|IB 传输张量| QB
```

现在只剩一个关键问题。A 知道 B 的 Pod IP，凭什么知道 B 创建的是 QP 2001？**这个编号由 B 创建 QP 后主动发给 A，无法根据 Pod IP 计算出来。**

## 3. 源码追踪，从 Rank 1 到 QP 2001

下面按信息传递的先后顺序阅读源码。图中省略了异步轮询、代理线程和多设备协商。代码块中的赋值摘自对应版本，标为伪代码的部分用于串联调用关系。

```mermaid
sequenceDiagram
    participant A as Rank 0
    participant S as PyTorch Store
    participant B as Rank 1
    A->>S: 写入 ncclUniqueId
    B->>S: 读取 ncclUniqueId
    A->>B: Bootstrap 收集各 Rank 地址
    B->>B: IB 后端监听 TCP 端口
    B->>A: Bootstrap 传递监听地址
    A->>B: 连接 10.244.2.12 的握手端口
    A->>A: 创建 QP 1001
    A->>B: TCP 发送 LID 11 和 QPN 1001
    B->>B: 创建并配置 QP 2001
    B->>A: TCP 返回 LID 12 和 QPN 2001
    A->>A: 配置 QP 1001 并确认就绪
    B->>A: 通知可写入的接收缓冲区
    A->>B: 通过 IB 执行 RDMA Write
```

### 3.1 PyTorch 先让进程加入同一个通信组

在常见的单根初始化路径中，PyTorch 调用 `ncclGetUniqueId` 获取初始化标识，再通过 `broadcastUniqueNCCLID` 分发。使用 TCPStore 时，其他进程可以通过普通 Pod 网络读到这个值。

```cpp
// 伪代码，合并了两个调用位置
if (rank == 0) {
    ncclGetUniqueId(&id);
    store->set(key, serialize(id));
} else {
    id = deserialize(store->get(key));
}
```

源码见 [PyTorch 创建 ID](https://github.com/pytorch/pytorch/blob/v2.7.0/torch/csrc/distributed/c10d/ProcessGroupNCCL.cpp#L2814-L2819)和 [Store 的写入与读取](https://github.com/pytorch/pytorch/blob/v2.7.0/torch/csrc/distributed/c10d/ProcessGroupNCCL.cpp#L2483-L2516)。

接下来，NCCL 用这个 ID 启动 Bootstrap，也就是让各个 Rank 建立最初的联系。每个 Rank 创建监听 Socket，把自己的地址放入 `peerP2pAddresses[rank]`。随后 `ringAllInfo` 借助 `bootstrapAllGather` 收集所有 Rank 的地址。

源码见 [bootstrap.cc 的监听与地址收集](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/bootstrap.cc#L726-L751)和 [按 Rank 查找地址并连接](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/bootstrap.cc#L862-L885)。

**到这里，A 可以按 Rank 编号给 B 发控制消息。B 的 RDMA 队列号还没有传过来。**

### 3.2 NCCL 分开选择 IP 接口和 RDMA 设备

打开 [net_ib.cc 的设备发现逻辑](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L575-L620)，可以看到两组调用。

```cpp
// 伪代码，略去错误处理和设备遍历
ncclFindInterfaces(ncclIbIfName, &ncclIbIfAddr, MAX_IF_NAME_SIZE, 1);

wrap_ibv_get_device_list(&devices, &nIbDevs);
// 打开设备获得 context 后查询端口
wrap_ibv_query_port(context, port_num, &portAttr);
```

第一组找能开 Socket 的 IP 接口。第二组通过 Verbs 枚举设备、查询端口。变量名 `ncclIbIfAddr` 容易让人误以为它必须是 IB 二网地址。顺着赋值往回看，它来自 [IP 接口选择函数](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/misc/socket.cc#L353-L362)。

因此，可以在两个 Pod 中分别设置同样的环境变量。

```bash
export NCCL_SOCKET_IFNAME='=eth0'
export NCCL_IB_HCA='=mlx5_0:1'
```

前者选择 Socket 接口，后者筛选 HCA 和端口。值开头的 `=` 表示精确匹配。这里限定一个端口是为了方便观察，多网卡生产任务照抄可能损失带宽。

### 3.3 第一轮交换，B 告诉 A 去哪里握手

接收端 B 调用 [ncclIbListen](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L1171-L1185)。函数名里有 IB，内部却创建了 TCP 监听 Socket。

```cpp
// 伪代码
ncclSocketInit(&comm->sock, &ncclIbIfAddr, ...);
ncclSocketListen(&comm->sock);
ncclSocketGetAddr(&comm->sock, &handle->connectAddr);
```

假设 B 得到 `10.244.2.12:45678`。A 怎么知道这个临时端口？跟着 `handle` 看三个位置。

1. [net.cc](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net.cc#L675-L685) 调用后端的 `listen`，把包含监听地址的句柄写入响应缓冲区。
2. [transport.cc](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport.cc#L147-L172) 用 `bootstrapSend` 和 `bootstrapRecv` 在对应的 Rank 之间交换连接信息。
3. A 的 [ncclIbConnect](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L1215-L1225) 读取 `handle->connectAddr` 并发起 TCP 连接。B 调用 [ncclSocketAccept](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L1515-L1525) 接受连接。

这解释了一个常见故障。**能连通 TCPStore 的 29500 端口，只能说明 Store 可达。** NCCL 还会使用其他监听端口，Pod 之间的网络策略也需要允许这些连接。

### 3.4 第二轮交换，B 告诉 A 自己的队列编号

现在 A 和 B 已经有一条 TCP 连接。NCCL 创建可靠连接模式的 QP，类型为 `IBV_QPT_RC`。在 [net_ib.cc 构造连接元数据的代码](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L1281-L1308)里，可以看到这些赋值。

```cpp
meta.qpInfo[q].qpn = comm->base.qps[q].qp->qp_num;
devInfo->mtu = ibDev->portAttr.active_mtu;
devInfo->lid = ibDev->portAttr.lid;
devInfo->fifoRkey = commDev->fifoMr->rkey;
```

第一行读取新建的 QP 编号，第三行读取 IB 端口的 LID。元数据还包含全局标识 GID、最大传输单元 MTU 和控制队列的内存访问信息。

发送端把元数据放进缓冲区，再调用 [ncclSocketProgress](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L1350-L1366) 推进发送和接收。接收端也会[填入自己创建的 QPN 并发回元数据](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L1696-L1724)。

| A 在什么时刻 | A 已经知道什么 | 下一步能做什么 |
| --- | --- | --- |
| Bootstrap 完成 | Rank 1 的控制通信地址 | 向 Rank 1 交换连接句柄 |
| 收到 B 的句柄 | B 正监听 `10.244.2.12:45678` | 建立 TCP 握手连接 |
| 收到 B 的 IB 元数据 | B 的 LID 为 12，QPN 为 2001 | 配置本地 QP 的目标 |

这就是两轮交换各自解决的问题。第一轮找到能接电话的人，第二轮由接电话的人给出具体的收货地址。

### 3.5 把远端地址写入本地 QP

打开 [ncclIbRtrQp](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L1112-L1155)。对于同一原生 IB 子网，关键赋值如下。

```cpp
qpAttr.qp_state = IBV_QPS_RTR;
qpAttr.dest_qp_num = dest_qp_num;
// 同一 IB 子网分支
qpAttr.ah_attr.is_global = 0;
qpAttr.ah_attr.dlid = info->lid;
```

代入例子，A 把目标 QPN 设为 2001，把目标 LID 设为 12。NCCL 通过 Verbs 修改本地 QP 属性，并[依次调用 ncclIbRtrQp 和 ncclIbRtsQp](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L1413-L1416)。

```mermaid
stateDiagram-v2
    [*] --> RESET
    RESET --> INIT: 配置本地端口与权限
    INIT --> RTR: 写入目标 LID 与 QPN
    RTR --> RTS: 配置发送与重试参数
    RTS --> ERROR: 传输异常
    RTS --> [*]: 销毁队列
```

RTR 是 Ready to Receive，RTS 是 Ready to Send。两边完成配置并确认就绪后，A 的 QP 1001 已经记住 B 的 QP 2001。此后每次发送都能复用这份连接状态。

### 3.6 梯度写到哪里？

定位到 B 的 QP，还得知道 B 准备用哪块内存接收张量。接收方先注册内存，获得远程访问键 `rkey`。发送方执行 RDMA Write 时，需要同时给出目标地址和对应的 `rkey`，网卡据此检查访问权限。

这里有两类容易混淆的内存。握手时的 `fifoRkey` 用于访问 NCCL 内部的控制队列。具体接收缓冲区准备好后，B 再通过[控制队列通知 A](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L2110-L2182)本次可写入的地址和键。

回到 A，查看[构造并提交写请求的代码](https://github.com/NVIDIA/nccl/blob/v2.26.2-1/src/transport/net_ib.cc#L1910-L2008)。以下是分散在该段中的关键语句。

```cpp
wr->opcode = IBV_WR_RDMA_WRITE;
wr->wr.rdma.remote_addr = slots[r].addr;
comm->wrs[r].wr.rdma.rkey = slots[r].rkeys[qp->remDevIdx];
NCCLCHECK(wrap_ibv_post_send(qp->qp, comm->wrs, &bad_wr));
```

为什么最后一行看不到对端 IP，甚至连目标 LID 都没传？因为发送请求已经指定了本地 QP，而 RC QP 保存着目标端口和队列。写请求只需进一步描述本次传什么、往哪里写。NCCL 还会使用带立即数的写操作等机制通知对端。

若硬件拓扑和驱动支持并启用了 GPUDirect RDMA，网卡可以直接访问 GPU 显存。否则数据可能经主机内存中转。**确认使用 IB RDMA 和确认网卡直接读写显存，是两项不同的验证。**

## 4. 在两个 Pod 里做一次验证

选择位于不同物理节点的两个测试 Pod。两边都应获准使用 RDMA 设备，并安装相应驱动、`rdma-core` 工具和 `perftest`。以下假定 B 的 Pod IP 为 `10.244.2.12`，实际操作时请替换为自己的地址。

### 第一步，确认能打开设备

在两个 Pod 中分别执行以下命令。

```bash
ip -br addr
ls /dev/infiniband/
ibv_devices
ibv_devinfo -d mlx5_0 -i 1
```

重点看端口状态是否为 `PORT_ACTIVE`、链路层是否为 `InfiniBand`，以及 `port_lid`。若容器看不到设备，先核对 Pod 的设备资源申请、设备插件和用户态驱动。管理员还可在节点上用 `rdma system show` 查看命名空间模式。

### 第二步，用普通 Pod IP 发起 RDMA 测试

在 B 启动服务端。

```bash
ib_write_bw -d mlx5_0 -i 1 --report_gbits
```

在 A 启动客户端。

```bash
ib_write_bw -d mlx5_0 -i 1 --report_gbits 10.244.2.12
```

这里使用 [perftest](https://github.com/linux-rdma/perftest) 默认的 Socket 参数交换方式，不加 `-R` 或 `-z`。命令行中的 Pod IP 用于建立控制连接，带宽测试执行的是 RDMA Write。成功说明这对端口可以完成这类传输，仍需检查实际训练的后端选择。

### 第三步，检查训练任务实际走哪条路径

在两个训练进程启动前设置环境变量，再运行原本的跨节点训练任务。

```bash
export NCCL_SOCKET_IFNAME='=eth0'
export NCCL_IB_HCA='=mlx5_0:1'
export NCCL_DEBUG=INFO
export NCCL_DEBUG_SUBSYS=INIT,NET,BOOTSTRAP
```

查看各个 Rank 的日志。下面的命令假设 Pod 名为 `train-pod-a`，训练容器名为 `trainer`。

```bash
kubectl logs train-pod-a -c trainer | grep -E 'Bootstrap|NET/IB|NET/Socket|Using network|via NET'
```

| 观察结果 | 如何解读 |
| --- | --- |
| `Bootstrap : Using eth0` | 初始化使用 eth0，尚不能判断张量传输路径 |
| `NET/IB` 同时列出 HCA 和 `OOB eth0` | IB 后端发现了 HCA，并选用 eth0 交换控制信息 |
| `Using network IB` 且跨节点通道显示 `via NET/IB` | 相应跨节点通道选择了 IB 后端 |
| 跨节点通道显示 `via NET/Socket` | 该通道走 Socket，应检查后端选择、设备权限和前面的警告 |

还可以对比训练前后的物理端口计数器。如果容器无法读取，可在对应节点执行。

```bash
cat /sys/class/infiniband/mlx5_0/ports/1/counters/port_xmit_data
cat /sys/class/infiniband/mlx5_0/ports/1/counters/port_rcv_data
```

共享端口的计数包含其他任务流量。排查时优先使用空闲节点，并结合通道日志判断。单看 `eth0` 流量很低，也无法证明 RDMA 正在工作。

## 5. 既然这样，还需要 Multus 吗？

从训练平台的角度，可以先问一句，**除了 NCCL 的 Verbs 通信，还有哪个应用需要直接用 IP 访问 IB 网络？**

| 方案 | Pod 的网络空间 | IB 网络上的 IP | 适合的需求 |
| --- | --- | --- | --- |
| `hostNetwork` + RDMA | 与节点共享 | 可使用节点已有的 IPoIB 地址 | 整机独占，端口和节点网络访问易于管理 |
| 普通 CNI + 共享 RDMA | Pod 独立 | 可省略 | 需要独立端口空间，普通网络足以承担初始化，跨节点集合通信用原生 IB |
| Multus + IPoIB + 共享 RDMA | Pod 独立 | 可为 Pod 单独分配 | 除了 NCCL，还希望普通 TCP 应用通过 IB 网络通信 |

例如，一台八卡机器同时运行两个四卡任务，两个主进程都想监听 `0.0.0.0:29500`。共享宿主机网络时可能冲突。普通 Pod 已拥有独立的端口空间，足以解决这个问题。

如果两个任务还要通过 IPoIB 访问高速存储服务，就多了一个需求。此时可以用 Multus 调用 IPoIB CNI，为每个 Pod 添加辅助接口，再让应用选择正确的目标地址和路由。

独立二网 IP 不会自动切分物理带宽。共享 HCA 的多个 Pod 仍可能争用同一条链路，需要硬件级设备隔离时，可以进一步评估 SR-IOV 和相应的网络策略。不同方案的训练吞吐应在相同 GPU、网卡拓扑与任务配置下实测。

## 6. 回到开头那行日志

```text
NET/IB : Using [0]mlx5_0:1/IB ... OOB eth0:10.244.1.11
```

现在可以把它读成一句完整的话。NCCL 选中了 `mlx5_0` 的 1 号 IB 端口，并借用 `eth0` 的 IP 地址交换连接信息。

再沿着 A 发往 B 的一次写操作回想一遍，**Pod IP 找到对端进程，LID 找到 IB 端口，QPN 找到通信队列，远端地址和 rkey 指定可写入的内存。** 这条路径里没有一步要求把 B 的 Pod IP 转换成二网 IP。这正是 Pod 里没有 `ib0`，NCCL 仍然可以使用原生 IB RDMA 的原因。
