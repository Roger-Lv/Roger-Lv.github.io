---
layout: post
title: "GPU Time-Slicing 切了什么？从一张 RTX 5090 跑两个 Isaac Sim 说起"
date: 2026-12-24
categories: [AI Infra]
tags: [GPU复用, CUDA, Kubernetes, DevicePlugin, NVIDIA, IsaacSim]
description: "两个 Pod 共享一张 RTX 5090。A 停下计算，B 为什么还会显存不足？从 CUDA 上下文切换和 NVIDIA 设备插件源码，追踪共享名额、GPU 执行时间与显存的分配过程。"
mermaid: true
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# GPU Time-Slicing 切了什么？从一张 RTX 5090 跑两个 Isaac Sim 说起

假设一个 Kubernetes 节点只有一张 [RTX 5090](https://www.nvidia.com/en-us/geforce/graphics-cards/50-series/rtx-5090/)，管理员把 NVIDIA 设备插件的共享配置设成 `replicas: 4`。Pod A 和 Pod B 各申请一个共享名额。启动后，它们看到的 GPU UUID（物理设备的唯一标识）完全相同，显示的显存总量也都是 32 GB。随后，A 停下来等下一批机器人动作，B 却在创建相机时报告显存不足。

GPU Time-Slicing（时间片共享）让多个任务轮流使用同一张 GPU 的执行资源。要理解为什么 A 已经闲下来，B 还是拿不到足够显存，得把三个问题分开看。

**Kubernetes 分配的是访问同一张卡的名额，GPU 调度的是待执行的工作，已分配的显存则有自己的生命周期。**

A 停止计算，B 有机会更早执行。只要 A 还持有场景、纹理和缓冲区，B 就用不上这部分容量。

本文从两个进程出发，先看 Linux 怎样调度 CPU 线程，再跟踪 GPU 怎样切换 CUDA Context（上下文）。读完驱动和 NVIDIA Device Plugin 的源码后，我们用一个双 Pod 实验验证同卡共享，最后回到 Isaac Sim 的相机渲染场景。

> **阅读范围**　假设 Linux 节点只有一张可用的整卡，使用经典 Kubernetes Device Plugin 接口，未开启 MIG、MPS 或其他计算分区机制。源码分别选用 Linux `v6.12`、NVIDIA 开源内核模块 `580.65.06`、Device Plugin `v0.17.4` 和 Kubernetes `v1.33.2`。版本用于定位代码。开头的故障、文中的时间顺序和显存数字都是教学示例，未经真机压测。

## 1. 如果没有 Kubernetes，两份程序能共用一张卡吗？

可以。在允许多进程访问 GPU 的默认计算模式下，直接在宿主机上启动两份 CUDA 程序，它们就可以使用同一张卡。Kubernetes 需要额外解决一个问题。默认上报一张 GPU 时，调度器把唯一的名额分给 A 之后，即使 A 经常在等网络，申请同一资源的 B 也要等名额释放。

要看清共享发生在哪一层，先把容器拿掉。假设 A 和 B 各有一个进程，各自向 GPU 提交计算工作。

```mermaid
flowchart TD
    A["进程 A"] --> CA["CUDA Context A"]
    B["进程 B"] --> CB["CUDA Context B"]
    CA --> QA["A 的计算队列"]
    CB --> QB["B 的计算队列"]
    subgraph Card["同一张物理 GPU"]
        S["GPU 调度器"] --> SM["SM 计算单元"]
        VA["A 持有的显存"]
        VB["B 持有的显存"]
    end
    QA --> S
    QB --> S
    CA -.-> VA
    CB -.-> VB
```

图 1　实线表示计算工作如何到达执行单元，虚线表示分配关系。两份显存分配都来自同一张卡，图中的方框没有预留容量。

先认识四个术语，后面看源码就容易多了。

| 术语 | 在这个例子里做什么 |
|---|---|
| Kernel，核函数 | 程序交给 GPU 执行的一段计算，例如更新一批物体的位置。这里的 Kernel 指 GPU 函数，与 Linux 内核无关。 |
| SM，流式多处理器 | GPU 上执行大量线程的计算单元。一张卡上有很多个 SM。 |
| Stream，流 | 应用按顺序提交操作的一条逻辑队列。同一流中的普通操作有先后关系，独立流上的工作有机会重叠。 |
| CUDA Context，上下文 | 为一组 GPU 工作提供执行环境，管理地址空间、已加载的代码、流和相关资源。一个上下文可以有多条流。 |

常见的 CUDA Runtime 程序会在一个进程内，为用到的每台设备使用一个主上下文（Primary Context）。同一进程的多个 CPU 线程可以共享它。两个独立进程通常各有各的主上下文。应用也可以通过 Driver API 创建额外上下文。

所以，一个 Pod 可以包含多个进程，一个进程也可以管理多个上下文。**Pod 数、上下文数和流的数量，分别由不同的机制决定。**

可对照 [CUDA 编程指南中的初始化](https://docs.nvidia.com/cuda/archive/12.9.1/cuda-c-programming-guide/index.html#initialization) 和 [CUDA 流的执行顺序](https://docs.nvidia.com/cuda/cuda-programming-guide/02-basics/asynchronous-execution.html)。

## 2. GPU 从 A 切到 B，具体切换了什么？

### 2.1 两个程序同时运行，GPU 怎样让它们都往前走？

假设 A 和 B 各提交了一串计算任务。两个进程的运行时间可以重叠，GPU 上的计算任务则可以交替执行。

在本文的普通多进程 CUDA 模型下，同一个上下文中相互独立的 Kernel 有机会并发执行。来自不同上下文的 Kernel 通过分时调度轮流推进。以下只观察一条计算执行时间线，不把复制引擎、Vulkan 图形队列和视频引擎都算进去。

```mermaid
gantt
    title 两个 CUDA 上下文轮流执行的示意
    dateFormat HH:mm:ss
    axisFormat %S
    tickInterval 1second
    section 上下文 A
    A1 执行前半段 :a1, 00:00:00, 3s
    A1 继续执行 :a2, 00:00:05, 2s
    section 上下文 B
    B1 执行 :b1, 00:00:03, 2s
    B2 执行 :b2, 00:00:07, 4s
```

图 2　横轴数字只表示先后和相对长度，省略了切换开销。这里假设 A1 可以被抢占。A1 完成后，A 去等待新动作，B2 可以继续运行。图中没有设定真实的秒数、毫秒数或固定轮转周期。

如果 A 一直等网络，B 有机会用上原本空闲的计算资源。如果 A 和 B 单独运行时都能持续占满 GPU，加在一起就会互相等待，还要承担上下文切换开销。**让更多任务同时启动，不保证每秒完成更多仿真步。**

参考 [CUDA 并发 Kernel 的执行条件](https://docs.nvidia.com/cuda/archive/12.9.1/cuda-c-programming-guide/index.html#concurrent-kernel-execution) 和 [NVIDIA MPS 文档中的普通多进程调度图](https://docs.nvidia.com/deploy/mps/latest/architecture.html)。

### 2.2 A 的 Kernel 还没执行完，就能换到 B 吗？

先分两种情况。如果 A 的工作已经结束，只需要保留它的上下文，等它下次提交工作。如果 A 还在执行，又需要让 B 获得机会，设备就可能用到**抢占**。抢占允许一个正在执行的任务暂时停下来，以后再从保留的进度继续。

```mermaid
flowchart TD
    A["A 正在执行，B 已就绪"] --> Q{"切换时 A 的计算已结束吗？"}
    Q -->|已结束| I["保留 A 的上下文和分配"]
    Q -->|仍在执行| P["到达设备支持的抢占点"]
    P --> X["保存继续执行 A 所需的状态"]
    X --> B["选择 B 的执行环境，运行 B"]
    I --> B
    B --> R{"再次轮到 A 时有未完成工作吗？"}
    R -->|有| U["恢复执行状态，继续 A"]
    R -->|无| W["等待或执行 A 的新工作"]
```

图 3　一次可能的切换。实际设备选择下一个任务的策略、抢占粒度和保存方式取决于架构、驱动和工作类型。

这里最容易混淆的是两类状态。

| 状态 | 例子 | 切换时发生什么 |
|---|---|---|
| 正在执行的线程所需的状态 | 算到一半的中间值、寄存器、线程块共享内存 | 如果在执行中被抢占，需要保留足够的信息，以便稍后恢复 |
| 程序长期持有的设备内存 | 模型权重、场景几何、仿真状态、图像缓冲区 | 正常切换不会触发应用释放这些对象，也无需把全部内容复制回 CPU |

[Pascal 调优指南的 Compute Preemption 一节](https://docs.nvidia.com/cuda/pascal-tuning-guide/) 给出了一个具体例子。GP100 支持指令级计算抢占，寄存器和线程块共享内存等执行状态可以暂存到 GPU 显存中。这里的“共享内存”是同一线程块内使用的片上存储，与多个 Pod 共同消耗的整卡显存是两个概念。这个例子说明了保存和恢复的原理。要知道 RTX 4090 或 5090 上发生了多少次切换、每次耗时多久，还需要在目标平台上观测。

还有一个名字相近的 API，叫 [`cuCtxSetCurrent()`](https://docs.nvidia.com/cuda/archive/12.9.1/cuda-driver-api/group__CUDA__CTX.html)。它给**调用它的 CPU 线程**绑定当前上下文，决定之后的驱动调用使用哪个环境。CPU 线程切换当前上下文，并不等于 GPU 会立刻抢占正在运行的任务。两个进程也无须互相调用这个 API 来让出 GPU。

### 2.3 Linux 把 CPU 从 A 切给 B，GPU 也要跟着切吗？

**两个切换可以独立发生。** 把两个沙箱中负责提交计算的 CPU 线程分别称为 A、B。假设 A 通过 [CUDA 异步调用](https://docs.nvidia.com/cuda/archive/12.9.1/cuda-c-programming-guide/index.html#concurrent-execution-between-host-and-device) 提交了一次物理计算，接着阻塞等待网络消息。Linux 可以把这个 CPU 核分给已就绪的 B。此时 GPU 仍可能在算 A 提交的任务，甚至可能还没开始算。

```mermaid
sequenceDiagram
    participant A as 线程 A
    participant L as Linux 调度器
    participant B as 线程 B
    participant G as GPU
    A->>G: 通过驱动异步提交 A1
    A->>L: 等待网络消息，进入阻塞
    L->>B: 选中 B 使用这个 CPU 核
    par CPU 继续工作
        B->>B: 准备下一批输入
    and GPU 独立推进
        G->>G: 执行已提交的 A1
    end
    B->>G: 通过驱动提交 B1
    G->>G: 到达切换点后执行 B1
```

图 4　为了看清两个调度器的区别，这里只画一个 CPU 核。B 获得 CPU 时，连 B1 的输入都还没准备好，GPU 自然无法跟着切到 B1。

看一眼 [Linux v6.12 的 `__schedule()`](https://github.com/torvalds/linux/blob/v6.12/kernel/sched/core.c#L6641-L6694)。下面保留了选择任务与切换线程的两处调用，省略了锁和统计相关的代码。

```c
next = pick_next_task(rq, prev, &rf);
/* 中间代码省略。只有选中不同的任务才需要切换。 */
if (likely(prev != next)) {
    /* ... */
    rq = context_switch(rq, prev, next, &rf);
}
```

这里的 `rq` 是 CPU 的运行队列，`prev` 和 `next` 是 Linux 任务。即使 NVIDIA 驱动的一部分也运行在 Linux 内核里，这段代码选中的依然是要占用 CPU 的线程。顺着一次提交往下看，各层的分工就清楚了。

| 组件 | 在这个例子中负责什么 |
|---|---|
| Linux CPU 调度器 | 决定 A 或 B 何时能在 CPU 上准备数据、调用驱动。限制 [`cpu.max`](https://docs.kernel.org/admin-guide/cgroup-v2.html) 可能让提交变慢，无法据此给 GPU 设定同等比例的配额。 |
| NVIDIA 用户态与内核态驱动 | 用户态驱动将 CUDA 流映射到设备工作队列。内核态驱动管理通道、通道组和调度参数，并与设备侧通信。 |
| GPU 管理固件 | 在采用 [GSP 固件](https://download.nvidia.com/XFree86/Linux-x86_64/580.65.06/README/gsp.html) 的平台，GPU 上的系统处理器（GPU System Processor）承担部分初始化和资源管理。 |
| GPU 调度硬件和执行引擎 | 调度硬件从已就绪的工作中进行选择，执行引擎推进计算，需要时配合完成抢占和恢复。 |

### 2.4 Channel、TSG、Runlist 如何配合？

图 1 把每个进程的提交路径简化成了一条队列。现在把 A 的路径展开。假设驱动为 A 准备了通道 7 和 8，为 B 准备了通道 12。

- **Channel（通道）回答“去哪里取命令”。** 应用把工作提交到 CUDA Stream，驱动再映射到设备队列。以一种常见的提交方式为例，命令放入缓冲区，通道的 GPFIFO 队列条目记录去哪里取这批命令、要取多长。
- **TSG（Time Slice Group，时间片组）回答“哪些通道共用一份时间”。** 假设通道 7 和 8 属于同一个 TSG，它们就共同消耗 A 组本轮的时间片。
- **Runlist（运行列表）回答“这个引擎可以调度哪些组和通道”。** 其中列出组头和通道条目。提交新计算时，通常只需向已有通道追加工作，无须为每次 Kernel 调用重建列表。

```mermaid
flowchart TD
    subgraph Setup["建立调度关系"]
        D["驱动创建通道并分组"] --> A["TSG A，含两个通道"]
        D --> B["TSG B，含一个通道"]
        A --> R["同一个 Runlist"]
        B --> R
    end
    subgraph Submit["应用持续提交工作"]
        U["进程 A"] --> QA["通道 7 和 8 的命令队列"]
        V["进程 B"] --> QB["通道 12 的命令队列"]
    end
    R -->|候选组与时间片配置| H["GPU 调度与取命令"]
    QA -->|有待执行的命令| H
    QB -->|有待执行的命令| H
    H --> E["执行引擎"]
```

图 5　Runlist 给出可参与调度的组，通道队列提供待执行的命令。CUDA Stream、CUDA Context、TSG 与 Pod 之间没有固定的一一对应关系。

**GPU 怎样知道哪些通道属于 A 组？** NVIDIA 公开了 [Ampere GA100 的 Runlist 条目格式](https://github.com/NVIDIA/open-gpu-doc/blob/master/manuals/ampere/ga100/dev_ram.ref.txt#L692-L726)。以此为例，把图 5 的关系写成一张简化的表，按条目顺序往下读。

| 位置 | 条目 | 硬件从中读到什么 |
|---|---|---|
| 0 | TSG A 组头 | `TSG_LENGTH = 2`，后面两个通道属于 A，组头还带有时间片参数 |
| 1 | 通道 7 | 属于 A 组 |
| 2 | 通道 8 | A 组的第二个通道，到此结束 |
| 3 | TSG B 组头 | `TSG_LENGTH = 1`，后面一个通道属于 B |
| 4 | 通道 12 | 属于 B 组 |

假设 GPU 正在执行通道 7 上的计算，通道 8 和 12 也有工作。A 组的时间片用完后，即使通道 8 还有命令，它也不会因此单独获得一个新时间片。若设备接下来选中 B 组，就可以在完成必要的状态切换后，从通道 12 取命令。等再次轮到 A 组，设备才继续推进这组的工作。

**`TSG_LENGTH` 让硬件知道接下来要读几个通道条目。** 在 GA100 的格式中，单次时间片的长度由组头里的 `TIMESLICE_TIMEOUT` 和 `TIMESLICE_SCALE` 决定。A 组有两个通道，推不出它能拿到 B 组两倍的计算时间。

> **读硬件手册时留意两个细节。** 这份手册中的 [Host](https://github.com/NVIDIA/open-gpu-doc/blob/master/manuals/ampere/ga100/dev_ram.ref.txt#L54-L60) 指 GPU 内部负责取命令的硬件模块。在 [Blackwell GB202 的公开寄存器定义](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/common/inc/swref/published/blackwell/gb202/dev_runlist.h#L74-L86) 中，也能看到按 TSG 和按 Runlist 抢占的两种类型。这些字段不足以确定 RTX 5090 的默认时间片或实际轮转顺序。

### 2.5 沿着驱动源码验证，时间片到底设在哪里？

在 NVIDIA 开源驱动 `580.65.06` 中，可以分别追踪**通道组的建立**和**后续命令的提交**。先顺着图 5 中建立调度关系的过程看。

**第一步，初始化 TSG。** [`kchangrpInit_IMPL`](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/nvidia/src/kernel/gpu/fifo/kernel_channel_group.c#L151-L185) 根据引擎类型选取初始 Runlist，分配组 ID，读取默认时间片，并创建用于保存成员通道的列表。下面保留了其中两条赋值语句。

```c
pKernelChannelGroup->runlistId = kfifoGetDefaultRunlist_HAL(
    pGpu, pKernelFifo, pKernelChannelGroup->engineType);
/* ... */
pKernelChannelGroup->timesliceUs =
    kfifoChannelGroupGetDefaultTimeslice_HAL(pKernelFifo);
```

`timesliceUs` 以微秒为单位，保存在组对象上。接下来的 [`kfifoChannelGroupSetTimeslice_IMPL`](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/nvidia/src/kernel/gpu/fifo/kernel_fifo.c#L1668-L1705) 检查最小值，记录参数，然后调用 `kfifoChannelGroupSetTimesliceSched`。

这里值得多追一层。在这个版本的开源模块中，[宏定义](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/nvidia/generated/g_kernel_fifo_nvoc.h#L1066-L1073) 指向的[内联函数](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/nvidia/generated/g_kernel_fifo_nvoc.h#L1797-L1799) 直接返回 `NV_OK`。到这里能确认驱动已经记录了参数。若想看**显式修改时间片**时的设备通信，要另看 [`kchangrpapiCtrlCmdSetTimeslice_IMPL`](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/nvidia/src/kernel/gpu/fifo/kernel_channel_group_api.c#L1320-L1356)。在 GSP 客户端分支中，驱动通过 `NV_RM_RPC_CONTROL` 向固件发起远程过程调用（RPC），成功后更新本地记录。

**第二步，把 Channel 加入组。** [`kernel_channel.c`](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/nvidia/src/kernel/gpu/fifo/kernel_channel.c#L870-L889) 调用 [`kchangrpAddChannel_IMPL`](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/nvidia/src/kernel/gpu/fifo/kernel_channel_group.c#L537-L579)。如果通道已绑定 Runlist，驱动会检查它与组的 `runlistId` 是否一致。检查通过后，`kfifoChannelListAppend` 把通道加入 `pChanList`。驱动随即递增 `chanCount`。

**第三步，让这组通道参与调度。** [`kchangrpapiCtrlCmdGpFifoSchedule_IMPL`](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/nvidia/src/kernel/gpu/fifo/kernel_channel_group_api.c#L1103-L1205) 遍历组中通道，检查能否调度及 Runlist 是否一致，再为尚未绑定的通道补上同一个 `runlistId`。在 GSP 客户端路径下，组调度请求随后通过 RPC 发往设备侧。组被允许参与调度后，具体哪一刻轮到它，要看设备当时的执行状态。

**最后看一次普通提交。** 图 5 中持续提交工作的部分，可以对照 NVIDIA 开源的 `nvidia-push` 实现。[`FillGpEntry`](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/common/unix/nvidia-push/src/nvidia-push.c#L203-L218) 把命令缓冲区的地址与长度编码到条目中，[`nvWriteGpEntry`](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/580.65.06/src/common/unix/nvidia-push/src/nvidia-push.c#L382-L424) 写入队列并通知设备。这里用公开实现说明队列如何更新，具体 CUDA 版本的内部调用路径可能不同。

现在已经看到两个独立的量，`chanCount` 记录组内通道数，`timesliceUs` 记录组的时间片参数。Kubernetes 配置里的 `replicas: 4` 又是在数什么？

## 3. Kubernetes 怎样让一张卡分给四个容器？

### 3.1 先看配置里的数字

假设节点原来只上报 `nvidia.com/gpu: 1`。下面是 **Device Plugin 的配置文件内容**，由已部署的插件通过配置文件或 ConfigMap 加载。它与 Pod 清单的格式不同，不能单独交给 `kubectl apply`。

```yaml
version: v1
sharing:
  timeSlicing:
    renameByDefault: true
    failRequestsGreaterThanOne: true
    resources:
      - name: nvidia.com/gpu
        replicas: 4
```

| 配置 | 对这个单卡节点的影响 |
|---|---|
| `replicas: 4` | 插件为同一个物理 GPU 生成 4 个可独立分配的逻辑设备 ID |
| `renameByDefault: true` | 将这一类共享资源命名为 `nvidia.com/gpu.shared`，让使用者能明确申请共享资源 |
| `failRequestsGreaterThanOne: true` | 单个容器一次申请多个共享名额时，插件在分配阶段拒绝该请求 |

插件加载配置并重新上报后，节点会显示 `nvidia.com/gpu.shared: 4`。原有的独占名额已经换成四个共享名额，这张卡不会再额外提供一个独占名额。

每个工作容器只需要在自己的 `resources` 下申请一份。

```yaml
resources:
  limits:
    nvidia.com/gpu.shared: 1
```

Kubernetes 仍然按整数扣减名额。四个容器各申请一份，第四个获批后，第五个就要等某个名额释放，即便此刻 GPU 利用率为零。反过来，只有一个容器运行时，它也可能用上远超四分之一的算力。配置从未给它规定每轮只能运行多长时间。

### 3.2 从插件注册到 Pod 启动

```mermaid
sequenceDiagram
    participant P as NVIDIA 插件
    participant K as 节点 kubelet
    participant C as API Server
    participant S as 调度器
    participant R as 容器运行时
    P->>K: Register 注册共享资源名
    K->>P: ListAndWatch 订阅清单
    P-->>K: 返回 4 个逻辑 ID 和健康状态
    K->>C: 更新节点可分配容量为 4
    S->>C: 为申请 1 份资源的 Pod 绑定节点
    C-->>K: 通知该节点启动 Pod
    K->>K: 选择空闲逻辑 ID
    K->>P: Allocate 传入选中的 ID
    P-->>K: 返回物理 GPU 的注入信息
    K->>R: 携带设备配置创建容器
```

图 6　调度器选择节点，节点上的 kubelet 选择设备 ID，插件把这个 ID 解释成容器运行时能使用的设备信息。应用每次提交 Kernel 时都无须重新走一遍这个流程。

沿着这张图看 [Kubernetes Device Plugin 接口](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/)，最值得追的是两个方向相反的操作。**上报时把一个物理 ID 展开，分配时再把逻辑 ID 还原。**

### 3.3 源码第一步，给物理 UUID 加上副本编号

在 [`replicas.go`](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.4/api/config/v1/replicas.go#L165-L255) 中，插件解析共享配置，处理默认重命名和副本数。进入 [`device_map.go` 的 `updateDeviceMapWithReplicas`](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.4/internal/rm/device_map.go#L282-L336) 后，它遍历每个需要共享的设备。下面是等价伪代码，省略了未参与共享的设备和错误分支。

```go
// 伪代码。physical 是一张物理卡的设备描述。
for i := 0; i < replicas; i++ {
    logical := *physical
    logical.ID = string(NewAnnotatedID(physical.ID, i))
    logical.Replicas = replicas
    devices.insert(sharedName, &logical)
}
```

这里拷贝的是一个 Go 结构体。`replicas` 控制循环次数，既不创建 TSG，也不改写 `timesliceUs`。打开 [`devices.go` 的 `NewAnnotatedID`](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.4/internal/rm/devices.go#L241-L266)，可以看到真正的 ID 格式。

```go
return AnnotatedID(fmt.Sprintf("%s::%d", id, replica))
```

把物理 UUID 简写成 `GPU-abc`，就得到如下映射。表中分配顺序只是示例。

| kubelet 看到的 ID | 示例分配状态 | 解析回的物理 UUID |
|---|---|---|
| `GPU-abc::0` | Pod A 使用 | `GPU-abc` |
| `GPU-abc::1` | Pod B 使用 | `GPU-abc` |
| `GPU-abc::2` | 空闲 | `GPU-abc` |
| `GPU-abc::3` | 空闲 | `GPU-abc` |

接下来，[`Register` 和 `ListAndWatch`](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.4/internal/plugin/server.go#L226-L282) 分别负责注册资源名称、向 kubelet 持续上报设备列表及健康状态。调度器通过节点状态看到资源总量，无须理解 `::1` 的含义。

### 3.4 源码第二步，谁选中了 `GPU-abc::1`？

假设 Pod B 已绑定到这个节点。打开 kubelet 的 [`allocateContainerResources`](https://github.com/kubernetes/kubernetes/blob/v1.33.2/pkg/kubelet/cm/devicemanager/manager.go#L827-L887)，可以看到它读取容器的资源需求，通过 `devicesToAllocate` 选择可用 ID。插件可以提供推荐分配结果，具体分配仍由 kubelet 的设备管理器负责。

当 kubelet 选中 `GPU-abc::1` 时，[`endpoint.go`](https://github.com/kubernetes/kubernetes/blob/v1.33.2/pkg/kubelet/cm/devicemanager/endpoint.go#L101-L111) 把这个 ID 放入 `ContainerAllocateRequest.DevicesIDs`，再调用插件的 `Allocate`。这时才轮到插件把逻辑 ID 换回实际设备。

### 3.5 源码第三步，为什么容器看到相同的 UUID？

从 [`server.go` 的 `Allocate`](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.4/internal/plugin/server.go#L303-L359) 出发，以默认的 UUID 标识和环境变量传递策略为例。

| 函数 | 传入什么，得到什么 |
|---|---|
| [`ValidateRequest`](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.4/internal/rm/rm.go#L64-L95) | 验证 ID 是否存在，并按配置检查单个容器是否申请了多份共享资源 |
| [`deviceIDsFromAnnotatedDeviceIDs`](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.4/internal/plugin/server.go#L453-L462) | UUID 策略调用 [`AnnotatedIDs.GetIDs()`](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.4/internal/rm/devices.go#L278-L285)，将 `GPU-abc::1` 还原为 `GPU-abc` |
| [`updateResponseForDeviceListEnvVar`](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.4/internal/plugin/server.go#L468-L471) | 将真实设备标识写入分配响应，形成 `NVIDIA_VISIBLE_DEVICES=GPU-abc` |

运行时与 NVIDIA Container Toolkit 再把选中的设备及所需驱动组件提供给容器。若走 CDI（容器设备接口），运行时可以通过 CDI 设备描述接收注入信息，排查时无需强求出现同名环境变量。两种方式在此例中都指向同一张物理卡。

现在可以回答两个常见问题。

- **两个 Pod 里都写着 `cuda:0`，就能证明共享吗？** 不能。它表示进程可见设备中的第一个。两台独立机器上的两张卡也都可以叫 `cuda:0`。要对比同时运行的实例选中了哪一个物理 UUID。
- **给 A 两份资源，能获得 B 的两倍算力吗？** 示例配置会在 `Allocate` 校验阶段拒绝这个请求。即使放开校验，两个名额也没有对应的算力权重。一个 Pod 还可能运行多个进程，不能把 GPU 上的执行机会简单折算成每个 Pod 的固定百分比。

部署方式参见 [Device Plugin 版本对应的配置示例](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.4/README.md#single-config-file-example) 和 [GPU Operator 的共享配置说明](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html)。已经由 Operator 管理的节点，应在现有部署中配置插件，避免再启动一套插件重复注册。

## 4. 名额还剩两个，为什么显存已经不够了？

回到开头的单卡节点。为方便心算，假设整卡可用容量恰好为 32 GB，暂时忽略系统和驱动开销。A 持有 14 GB，B 持有 12 GB。A 正在等下一批动作，B 要为新相机增加 8 GB 的本地显存分配。

```mermaid
pie showData
    title 两个进程的显存占用示例，单位 GB
    "A 等待动作时仍持有" : 14
    "B 已持有" : 12
    "尚未分配" : 6
```

图 7　还有两个共享名额空闲，整卡可用显存只剩 6 GB。即使 GPU 此刻完全空闲，B 这笔需要 8 GB 可用显存的分配仍可能失败。

显存问题可以拆成三问。

| 问题 | 例子中的答案 |
|---|---|
| A 能拿自己的普通设备指针随意读取 B 的数据吗？ | [独立 CUDA 上下文](https://docs.nvidia.com/cuda/archive/12.9.1/cuda-c-programming-guide/index.html#context)有各自的地址空间。跨进程共享数据需要显式机制，例如 CUDA IPC。 |
| A 有权一直占用超过 8 GB 吗？ | 原生 Time-Slicing 没有按副本设置容量上限。只要设备还能满足分配，A 就可能继续申请。 |
| A 触发故障会让 B 一起退出吗？ | 普通分配失败或进程退出通常只影响自身。若故障需要复位整卡，同卡其他上下文也可能失效。 |

如果 A 使用 PyTorch，即使删掉了某个张量，框架也可能保留这块内存，等待下次分配。`memory_allocated()` 统计活跃张量，`memory_reserved()` 统计缓存分配器管理的总量。`empty_cache()` 只能归还未使用的缓存，释放不了仍被引用的张量，更管不到 Isaac Sim 渲染器自己分配的图形资源。详见 [PyTorch 显存管理说明](https://docs.pytorch.org/docs/stable/notes/cuda.html#memory-management)。

## 5. 做个双 Pod 实验，分别验证共享和切换

先把 Isaac Sim 换成一小段 PyTorch。这样即使实验失败，也能先排除场景文件、渲染器和相机的影响。实验在普通 GPU 容器中进行，下一节再接入 gVisor。

### 5.1 确认测试节点

选择一台空闲、只装有一张 GPU 的测试节点，确认插件已加载第 3 节的配置，当前命名空间能创建 Job。节点需具备与示例 CUDA 12.8 镜像匹配的驱动、NVIDIA 容器运行时和镜像拉取条件。若集群通过 RuntimeClass 启用 NVIDIA 运行时，在 Job 的 `spec.template.spec` 中补上集群已登记的 `runtimeClassName`。

```bash
kubectl get nodes -L kubernetes.io/hostname
kubectl describe node gpu-lab-01
```

把命令中的 `gpu-lab-01` 换成节点名，清单中则填对应的 `kubernetes.io/hostname` 标签值。查看 `Capacity`、`Allocatable` 和 `Allocated resources`。健康单卡配置四份时，前两项中的共享资源通常都为 4。`Allocatable` 表示可用于调度的总量，已被请求的份数要到第三项查看。运行两个 Pod 后，前两项不会自动减成 2。

### 5.2 让两个进程先计算，再保留张量休眠

把下面的清单保存为 `ts-probe.yaml`。使用 [Kubernetes Job](https://kubernetes.io/docs/concepts/workloads/controllers/job/) 启动两份相同的程序，目标是让它们的计算窗口重叠。每份程序创建一个 8192 × 8192 的 FP32 张量，每个元素占 4 字节，共 256 MiB。矩阵乘法的输出张量再占 256 MiB。上下文和库还会使用额外显存。

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  generateName: ts-probe-
spec:
  parallelism: 2
  completions: 2
  backoffLimit: 0
  ttlSecondsAfterFinished: 900
  template:
    spec:
      restartPolicy: Never
      nodeSelector:
        kubernetes.io/hostname: gpu-lab-01
      containers:
        - name: probe
          image: pytorch/pytorch:2.7.1-cuda12.8-cudnn9-runtime
          resources:
            limits:
              nvidia.com/gpu.shared: 1
          command: ["python", "-u", "-c"]
          args:
            - |
              import subprocess
              import time
              import torch

              uuids = subprocess.check_output(
                  ["nvidia-smi", "--query-gpu=uuid", "--format=csv,noheader"],
                  text=True
              ).splitlines()
              assert len(uuids) == torch.cuda.device_count() == 1, uuids
              x = torch.ones((8192, 8192), dtype=torch.float32, device="cuda")
              y = torch.empty_like(x)
              torch.mm(x, x, out=y)
              torch.cuda.synchronize()
              print("GPU", uuids[0], "busy_start", time.time())
              stop = time.monotonic() + 20
              while time.monotonic() < stop:
                  torch.mm(x, x, out=y)
                  torch.cuda.synchronize()
              print("hold_start", time.time(), "live_MiB",
                    torch.cuda.memory_allocated() // 2**20)
              time.sleep(20)
              print("hold_end", time.time(), "value", y[0, 0].item())
```

对照图 4，单独调用 `time.sleep(20)` 只能说明主机线程睡着了。这里在每轮乘法后调用 `torch.cuda.synchronize()`，确保记录 `hold_start` 时该进程先前提交的计算已经完成。醒来后程序还会读取 `y`，可以确认张量在休眠期间一直有效。

### 5.3 一边看 GPU，一边看 Pod 日志

先在测试节点的宿主机上启动采样。它会每秒输出一次整卡数据，按 `Ctrl+C` 停止。

```bash
nvidia-smi --query-gpu=timestamp,uuid,utilization.gpu,memory.used,memory.total \
  --format=csv -l 1
```

在有集群访问权限的另一个终端中执行下面的命令。等两个 Pod 完成后再对照时间戳，避免只看到先启动的那一个。

```bash
job=$(kubectl create -f ts-probe.yaml -o jsonpath='{.metadata.name}')
kubectl get pods -l "job-name=$job" -o wide
kubectl wait --for=condition=complete "job/$job" --timeout=10m
kubectl logs -l "job-name=$job" --prefix --tail=-1
```

| 观察结果 | 可以得出什么结论 |
|---|---|
| 两个 Pod 同节点、UUID 相同，且两个 `busy_start` 到 `hold_start` 的区间重叠 | 两个独立计算进程在同一时段使用同一张物理卡。只看到 UUID 相同，还要排除先后复用。 |
| 两个进程都进入 `hold` 后，计算利用率降低，整卡显存仍明显高于实验前 | 暂停提交计算没有释放仍然存活的张量。进程退出后，再看显存是否回落。 |
| 两个 Pod 先后完成，计算区间没有交集 | 这轮没有验证并发共享。检查可用名额和镜像拉取记录，预热镜像或延长计算窗口后重试。 |
| Pod 一直处于 `Pending`，或仅有一个启动 | 用 `kubectl describe pod -l "job-name=$job"` 查看事件，检查主机名标签、资源名、已申请份数和污点。若已分配节点，再看镜像、插件分配及运行时错误。 |

### 5.4 如何直接看到上下文切换？

上面的实验能验证同卡使用和显存保留。每秒一次的 `nvidia-smi` 采样无法告诉你 A 和 B 具体在哪个时刻切换。要看切换事件，可以在支持该能力、已安装 Nsight Systems 的专用测试节点上，趁两个进程都在计算时运行短时采集。

```bash
nsys profile --trace=none --gpuctxsw=true --duration=10 --output=ts-switch
```

在 Nsight Systems 中打开报告，展开 GPU 下的上下文切换轨道，检查同一设备上不同上下文的活动区间，再用宿主机上的进程 ID 与测试进程对应。采集权限会影响跨用户进程的 PID、上下文 ID 和时间戳精度。看不到有效 ID 时，先确认平台、权限和采集窗口，不能直接推断 GPU 没有发生切换。参见 [Nsight Systems 的 GPU Context Switch 说明](https://docs.nvidia.com/nsight-systems/UserGuide/#gpu-context-switch)。

> **这个实验的边界**　程序刻意在每次乘法后同步，用于区分计算和等待。它不适合评估峰值吞吐量，两个 Pod 各执行了多少次乘法也不能当作固定的算力配额。

## 6. 把 PyTorch 换成 Isaac Sim，哪些环节要重新验证？

一个典型的具身智能任务可以把策略推理和仿真分开。远端策略服务根据观测生成机器人动作。沙箱收到动作，推进物理仿真，再通过相机生成下一帧观测，发回策略服务。对这类任务，两个沙箱等待策略服务的时间如果彼此错开，同卡共享就有可能提高总吞吐。

但计算实验证明不了相机能正常出图。启用 GPU 物理计算时，沙箱会涉及 CUDA 等计算路径。Linux 上的 RTX 相机渲染还会使用 Vulkan 等图形能力。即使没有打开窗口，只要任务需要图像观测，渲染资源仍然要创建和使用。

### 6.1 两个 gVisor 沙箱怎样访问同一张卡？

```mermaid
flowchart TD
    P["远端策略服务"] -->|动作 A| A
    P -->|动作 B| B
    subgraph SA["Pod A 的 gVisor 沙箱"]
        A["Isaac Sim A"] --> NA["Sentry 内的 nvproxy A"]
    end
    subgraph SB["Pod B 的 gVisor 沙箱"]
        B["Isaac Sim B"] --> NB["Sentry 内的 nvproxy B"]
    end
    NA -->|允许的设备请求| D["宿主机 NVIDIA 内核驱动"]
    NB -->|允许的设备请求| D
    D --> G["同一张 RTX 5090"]
    G -.-> M["宿主机采集显存与利用率"]
    V["只读场景与数据集"] -.-> A
    V -.-> B
```

图 8　实线突出应用和驱动请求，虚线表示数据挂载或监控。图中省去了返回观测和设备初始化的细节。第 3 节的插件在容器启动时完成设备分配，运行时的 GPU 请求不经过它。

这里有两种不同的隔离。**gVisor 的 Sentry 在用户态实现应用所需的内核接口，nvproxy 校验和转发支持的 NVIDIA 设备请求。** 两个沙箱各有自己的应用内核，但最终仍依赖同一个宿主机 NVIDIA 驱动和物理设备。若需求明确要求独立的 Linux 客户机内核，或要求一方引发整卡复位时另一方继续运行，这套组合无法单独满足。

### 6.2 从能看见 GPU 到能生成有效图像

建议把同一个最小场景依次放到普通容器和 gVisor 沙箱中验证。遇到故障时，逐项确认下表中的现象。

| 检查项 | 操作与通过条件 | 失败时优先检查 |
|---|---|---|
| 设备分配 | 查看 Pod 请求、所在节点和 GPU UUID，确认拿到目标卡 | 资源名、插件配置、设备注入方式 |
| CUDA 计算 | 在目标运行时复用第 5 节的单进程计算，确认乘法结果为 8192 | 驱动版本、CUDA 运行库和 `nvproxy` 支持情况 |
| Vulkan 枚举 | 若镜像提供 `vulkaninfo`，用 `vulkaninfo --summary` 确认列出目标 NVIDIA GPU | 图形驱动库、Vulkan ICD 驱动描述文件、允许的驱动能力，排除软件渲染器 |
| 仿真与出图 | 固定场景、相机和随机种子，移动一个彩色物体，预热后保存移动前后的 RGB 与深度帧 | 相机是否持续更新、深度是否有效、渲染日志和未支持的设备请求 |
| 两实例并发 | 两个沙箱执行不同动作，确认各自画面对应自己的动作，记录显存峰值和每步耗时 | 同步启动峰值、渲染资源竞争、缓存目录是否冲突 |

对常见的环境变量注入路径，容器可请求 `NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics`。其中 `utility` 提供 NVML 和 `nvidia-smi` 相关能力，`compute` 面向 CUDA，`graphics` 用于 Vulkan 等图形应用。gVisor 侧还需启用 `--nvproxy`，并在 `--nvproxy-allowed-driver-capabilities` 里允许所需能力。默认只允许 `compute,utility`。只修改容器环境变量无法突破运行时的允许范围。

先在节点上用 `runsc nvproxy list-supported-drivers` 核对该版本支持的驱动，再按所用镜像版本运行 Isaac Sim 的兼容性检查。例如，提供下述脚本的容器可以在安装目录执行以下命令。

```bash
./isaac-sim.compatibility_check.sh --/app/quitAfter=10 --no-window
```

兼容性检查通过后，仍要做表中的相机实验。**能运行 `nvidia-smi`、能完成一次矩阵乘法、能渲染连续有效的观测帧，是三个不同的验收结果。**

相关文档见 [gVisor GPU 支持和限制](https://gvisor.dev/docs/user_guide/gpu/)、[NVIDIA 容器驱动能力](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/docker-specialized.html)、[Isaac Sim 容器检查](https://docs.isaacsim.omniverse.nvidia.com/latest/installation/install_container.html) 和 [相机渲染模式](https://docs.isaacsim.omniverse.nvidia.com/latest/reference_material/rendering_modes.html)。

### 6.3 宿主机发现某个沙箱显存超额，再停掉它，来得及吗？

假设采样周期为 1 秒。上一次采样时 A 占了 10 GB，离约定的 12 GB 上限还有 2 GB。接下来发生了三件事。

1. 第 100 毫秒，A 加载新场景，额外申请 6 GB 成功。
2. 第 200 毫秒，B 为相机申请新的图像缓冲区，此时整卡剩余容量不足，分配失败。
3. 第 1000 毫秒，监控程序才看到 A 已经超额。

即使监控程序立刻终止 A，也无法撤销 B 刚刚发生的分配失败。缩短采样周期可以减少发现延迟。**硬上限要求在越界分配生效前拒绝它。** 要声称具备这个能力，还要验证 CUDA、Vulkan 和多进程路径能否统一计量和执行限制。

宿主机侧做监控时，还有两个容易踩坑的细节。

- **先确认用量属于谁。** [NVML](https://docs.nvidia.com/deploy/nvml-api/620/api/group__nvmlDeviceQueries.html) 分别提供计算进程和图形进程查询。只看 `--query-compute-apps` 可能漏掉图形进程。同一进程出现在两类结果时，不能将其用量简单相加。使用 nvproxy 时，需实测驱动记录的宿主机 PID 如何对应 Sentry 和 Pod，不能直接拿容器内 PID 对账。
- **先检查监控的粒度。** [NVIDIA GPU Operator 文档](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html#limitations) 标明，启用该插件的 Time-Slicing 后，DCGM Exporter 无法把指标关联到容器。整卡曲线适合发现峰值，无法单凭这条曲线断言某个 Pod 超额。

数据集只读则是独立的存储问题。在容器的 `volumeMounts` 中设置 `readOnly: true`，同时限制后端写权限，将着色器缓存、日志和轨迹输出放到每个沙箱独立的可写目录。验证时既要确认数据集路径拒绝写入，又要确认正常缓存和结果可以保存。存在子挂载时，另查 [Kubernetes 递归只读挂载的条件](https://kubernetes.io/docs/concepts/storage/volumes/#read-only-mounts)。

## 7. 一张卡到底应该放几个仿真实例？

先看目标。若希望用一个沙箱等待远端推理的空隙推进另一个沙箱，时间片共享值得测试。若希望每个沙箱始终独占 8 GB 容量、稳定获得四分之一算力，就要另外寻找能执行这些约束的机制。

| 机制 | 它主要解决什么问题 | 放到 Isaac Sim 前要确认什么 |
|---|---|---|
| Time-Slicing | 多个任务分时使用整卡，插件提供共享名额 | 同卡显存峰值、尾延迟、设备故障影响范围 |
| [MPS](https://docs.nvidia.com/deploy/mps/latest/architecture.html) | 允许多个 CUDA 客户端的工作在资源允许时重叠执行 | CUDA 侧的资源控制不能直接推导出 Vulkan 渲染的限制 |
| [MIG](https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/supported-gpus.html) | 在受支持的 GPU 上划分硬件实例 | GeForce RTX 4090、5090 不在该支持列表中。其他型号还要确认实例的图形能力 |
| [HAMi-core](https://github.com/Project-HAMi/HAMi-core) | 通过用户态拦截控制覆盖到的 GPU 调用 | 逐版本验证实际走到的 CUDA、Vulkan 分配路径和多进程合计用量 |

### 7.1 先测显存，再测吞吐

先运行一个完整实例，取场景加载、相机初始化、稳定运行和环境重置四个阶段的最高增量。把节点空闲时的用量与额外安全余量分别留出，再用剩余容量除以单实例峰值，向下取整，作为**初步的显存预算**。

例如按统一的 GB 口径，假设容量为 32，节点基础用量为 2，额外预留 4，单实例峰值增量为 12。初筛结果为 `floor((32 - 2 - 4) / 12) = 2`。如果一个实例需要 15 GB，相同预算下就只适合先跑一个。这里的每个数字都是算例，实际测量要统一 GB 与 GiB 的单位。

多个实例可能同时重置，也可能因缓存而改变用量。预算只能帮忙选择从哪里开始试。官方的 [Isaac Sim 硬件要求](https://docs.isaacsim.omniverse.nvidia.com/latest/installation/requirements.html) 也特别提醒，多传感器和高分辨率场景会对显存提出更高要求。

### 7.2 用四组对照判断共享值不值得

保持镜像、驱动、场景、相机分辨率、每步渲染频率和动作来源一致。先预热，再用相同的实际时长统计完成的有效仿真步数。额外安排一轮同时冷启动和同时重置，单独记录峰值。

| 组别 | 运行时和实例数 | 核心问题 |
|---|---|---|
| A | runc，单实例 | 作为基线，每秒能产出多少有效观测？ |
| B | gVisor，单实例 | 对比 A，沙箱兼容性与运行开销如何？ |
| C | runc，同卡双实例 | 对比 A，单靠共享能提高总吞吐吗？ |
| D | gVisor，同卡双实例 | 对比 B 和 C，最终方案的总吞吐、尾延迟与峰值显存能否接受？ |

举个算例。B 组每秒完成 40 步。D 组两个沙箱分别完成 25 和 23 步，同卡总吞吐为 48 步每秒，提升 20%。但两个实例各自都变慢了。如果策略端必须等一批环境都返回，最慢的实例还可能拖住整批任务。因此要同时记录每个沙箱的 P95 步延迟、超时率、有效相机帧比例和显存峰值。P95 表示 95% 的步耗时不超过该数值。

**回到开头，A 等动作时，B 可以得到更多执行机会，却不会自动得到 A 正在占用的显存。** 这就是为什么要先确认 UUID 和计算窗口，再看显存曲线，最后用有效仿真步数决定并发度。`replicas` 应当记录验证后允许的共享名额，不能代替这次验证。
