---
title: "GPU 内存体系与性能优化：从数据搬运到 Tiled GEMM"
date: 2026-12-07 13:34:57
updated: 2026-12-07 13:34:57
categories: AI Infra
tags: [CUDA, GPU]
description: "GPU 的计算单元能否持续工作，既取决于线程如何调度，也取决于数据能否以足够低的代价到达计算单元。理解 GPU 内存体系，就是理解数据存在哪里、由谁管理、怎样被复用，以及搬运成本如何限制性能。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# GPU 内存体系与性能优化：从数据搬运到 Tiled GEMM

> GPU 的计算单元能否持续工作，既取决于线程如何调度，也取决于数据能否以足够低的代价到达计算单元。理解 GPU 内存体系，就是理解数据存在哪里、由谁管理、怎样被复用，以及搬运成本如何限制性能。

在理解 Kernel、Block、Warp 和 SM 之后，一个自然的问题是：

**线程真正执行计算时，操作数究竟来自哪里？**

考虑一段简单代码：

```cpp
float a = A[idx];
float b = B[idx];
float c = a * b;
C[idx] = c;
```

这几行代码包含全局内存读取、寄存器中的计算和结果写回。它们在源码中相邻，执行代价却可能相差很大。

如果输入已经命中缓存，加载可能很快完成；如果必须等待设备显存，后续依赖这些数据的计算就需要等待。如果同一批数据能够被重复使用，计算效率又会明显不同。

本文从内存体系出发，解释 Shared Memory、Bank Conflict、Memory Coalescing、Occupancy 和 Roofline，最后用一个完整的 Tiled GEMM 将这些概念连接起来。

讨论以**离散式 NVIDIA GPU、普通 CUDA C++ Kernel 和 FP32 数据**为主。示例中的硬件容量与算力若未指定型号，均为教学假设；计算结果为模型推导，不代表实际设备跑分。

## 1. 首先分清：地址空间与硬件存储不是同一个概念

常见介绍会把以下概念排成一列：

- Registers
- Shared Memory
- L1 Cache
- L2 Cache
- Global Memory

这种表达容易形成误解：数据必须依次经过五层，才能进入计算单元。

实际上，这些名称属于不同维度。

**地址空间与访问语义**回答“数据归谁使用、通过什么方式访问”，例如线程私有的 Local Memory、Block 协作使用的 Shared Memory，以及全局可访问的 Global Memory。

**物理资源与缓存层次**回答“数据实际放在哪里、访问如何加速”，例如寄存器文件、片上 SRAM、L1/L2 Cache 和设备 DRAM。[CUDA Programming Guide](https://docs.nvidia.com/cuda/cuda-programming-guide/01-introduction/programming-model.html?utm_source=chatgpt.com)

| 名称 | 主要含义 | 常见物理位置 | 主要管理者 | 典型用途 |
|---|---|---|---|---|
| Registers | 线程使用的寄存器资源 | SM 内寄存器文件 | 编译器分配 | 操作数、索引、中间结果 |
| Local Memory | 线程私有地址空间 | 通常由设备 DRAM 支撑，可经过缓存 | 编译器 | 较大局部对象、部分溢出数据 |
| Shared Memory | 普通 Block 内共享的地址空间 | SM 内片上存储 | 程序显式组织 | 协作加载、复用、数据重排 |
| L1 Cache | 靠近 SM 的硬件缓存 | SM 内 | 硬件及访问策略 | 缓存部分 Global/Local 访问 |
| L2 Cache | 多个 SM 共享的缓存 | GPU 芯片内 | 硬件及访问策略 | 跨 SM 的缓存复用 |
| Global Memory | 全局地址空间 | 离散 GPU 上通常由 HBM/GDDR 等设备 DRAM 支撑 | 程序分配，硬件处理访问 | 大规模输入、输出和中间张量 |

因此：

- `A[idx]` 是 Global Memory 访问，并不意味着一定访问到了显存，它可能已经命中 L1 或 L2。
- Local Memory 的“Local”描述线程私有的作用域，不表示它位于线程旁边的高速片上存储。
- Shared Memory 通过程序显式读写参与计算，并非每次 Global Load 必经的中间层。

下面是普通加载的概念示意：

```mermaid
flowchart TD
    Q["Global / Local 加载请求"] --> L1{"L1 命中？"}
    L1 -->|"命中"|R["线程寄存器"]
    L1 -->|"未命中"|L2{"L2 命中？"}
    Q -.->|"访问策略绕过 L1"|L2
    L2 -->|"命中"|R
    L2 -->|"未命中"|D["设备 DRAM"]
    D -->|"返回数据"|R
    R -->|"显式写入"|S["Shared Memory"]
    S -->|"显式读取"|R
    R --> E["算术执行单元"]
    E -->|"计算结果"|R
```

图中省略了缓存填充、存储写回和架构细节，只强调两个关系：**缓存命中可以避免继续向下访问；Shared Memory 由程序显式组织。**

## 2. Registers：让计算反复使用已经拿到的数据

### 2.1 源码变量不等于物理寄存器

对于：

```cpp
float a = A[idx];
float b = a * 2.0f;
float c = b + 1.0f;
```

不能根据三个变量就断言使用了三个寄存器。

编译器可能：

- 复用不再同时存活的变量所占的寄存器；
- 折叠常量；
- 消除中间变量；
- 合并运算；
- 为较宽的数据类型分配多个寄存器。

因此，应关注**编译后的寄存器使用量，以及同一时刻需要保留多少数据**，而不是源码中声明了多少变量。[CUDA Programming Guide](https://docs.nvidia.com/cuda/cuda-programming-guide/02-basics/writing-cuda-kernels.html?utm_source=chatgpt.com)

寄存器中的数据能直接作为计算指令的操作数，避免重复发出内存加载。但这不意味着指令没有延迟。

例如：

```cpp
for (int i = 0; i < 1000; ++i) {
    x = x * a + b;
}
```

后一次计算依赖前一次计算出的 `x`。即使操作数都在寄存器中，这条依赖链仍可能限制吞吐量。

这也说明，“数据已经在寄存器里”和“计算单元已经充分利用”是两个不同判断。

### 2.2 寄存器用得越多，为什么可能减少驻留 Warp？

假设一个 SM 有 **65,536 个 32-bit 寄存器**。

这里的单位是“个”，对应容量为：

\[
65,536\times4=256\ \mathrm{KiB}
\]

如果每线程使用 64 个寄存器，一个 32 线程 Warp 需要：

\[
32\times64=2,048
\]

个寄存器。

仅考虑总容量，最多容纳：

\[
\frac{65,536}{2,048}=32
\]

个这样的 Warp。

如果每线程使用 128 个寄存器，该上限变为：

\[
\frac{65,536}{32\times128}=16
\]

个 Warp。

实际驻留数量还受 Block 大小、分配粒度、SM 内资源分区以及其他硬件限制影响。这里的算式只用于展示一种资源关系：

**给每个线程保留更多数据，可能提高单线程的数据复用，却减少同时驻留的线程数量。**

这就是寄存器使用与并行度之间的基本权衡。

### 2.3 Local Memory 与 Register Spilling

当寄存器需求超过编译器允许使用的数量时，编译器可能生成额外的保存与恢复操作，这称为 **Register Spilling**。

在常规编译路径中，溢出数据通常进入 Local Memory。Local 访问可能命中缓存，但仍然增加了访存指令、依赖和存储系统压力。

Local Memory 也不只来自 spilling。较大的局部数组、不能有效静态索引的数组等，同样可能被放入 Local Memory。

因此：

\[
\text{Local Memory 使用量}
\neq
\text{寄存器溢出量}
\]

此外，通常是编译器先决定寄存器需求，硬件再据此限制驻留数量。不能理解成“运行时多塞进一个 Warp，把其他 Warp 的寄存器挤到显存里”。[CUDA Programming Guide](https://docs.nvidia.com/cuda/cuda-programming-guide/02-basics/writing-cuda-kernels.html?utm_source=chatgpt.com)

> **版本补充：**CUDA 13.0 引入需要显式启用的 Shared Memory Register Spilling，可先利用 Shared Memory 保存部分溢出数据。因此，“所有 spilling 都必然进入 Local Memory”并不是无条件成立的说法。[NVIDIA Technical Blog](https://developer.nvidia.com/blog/how-to-improve-cuda-kernel-performance-with-shared-memory-register-spilling?utm_source=chatgpt.com)

## 3. Shared Memory：让一个 Block 合作管理数据

L1 Cache 由硬件管理；Shared Memory 允许程序明确安排：

- 加载哪些数据；
- 放在哪里；
- 由哪些线程使用；
- 在什么时刻覆盖。

典型使用过程是：

1. Block 内线程分工，从 Global Memory 读取一批数据。
2. 将数据写入该 Block 的 Shared Memory。
3. 同步，确保需要的数据已经准备好。
4. 多个线程复用这批数据。
5. 确认本轮读取结束后，覆盖为下一批数据。

这不仅能够减少重复读取，还能完成**数据重排**：先按有利于 Global Memory 的方式加载，再按有利于计算的方式读取。[NVIDIA Technical Blog](https://developer.nvidia.com/blog/using-shared-memory-cuda-cc/?utm_source=chatgpt.com)

### 3.1 Shared Memory 按 Block 分配

例如：

```cpp
__shared__ float tile[16][16];
```

该数组占用：

\[
16\times16\times4
=
1,024\ \mathrm{Bytes}
\]

每个 Block 都拥有自己的独立实例。两个 Block 即使驻留在同一个 SM，也不会因为变量名字相同而共享同一个数组。

本文讨论普通 Block。支持 Thread Block Cluster 的架构还提供 Distributed Shared Memory，但它有专门的访问和同步规则，不能套用普通 Block 的默认模型。[CUDA Programming Guide](https://docs.nvidia.com/cuda/cuda-programming-guide/01-introduction/programming-model.html?utm_source=chatgpt.com)

### 3.2 两次同步分别保护什么？

循环处理多个 Tile 时，经常会看到两次 `__syncthreads()`：

```cpp
// 协作填充本轮 Shared Memory
load_tile();
__syncthreads();

// 消费本轮数据
compute_tile();
__syncthreads();
```

这里是流程伪代码。

第一次同步保护**生产完成**：某个线程需要读取其他线程加载的数据，必须等它们写完。

第二次同步保护**消费完成**：较快的线程不能提前覆盖 Shared Memory，否则较慢的线程可能仍在读取上一轮 Tile。

因此，对这种整 Block 协作的算法，边界线程通常也必须参加加载与同步。

常见的正确写法是：

- 越界加载补零；
- 所有线程参与同步；
- 最终输出有条件写回。

不能简单地在循环前根据输出坐标提前 `return`。那些不负责有效输出的线程，仍可能承担其他线程需要的数据加载任务。[CUDA Programming Guide](https://docs.nvidia.com/cuda/cuda-programming-guide/03-advanced/advanced-kernel-programming.html?utm_source=chatgpt.com)

## 4. Bank Conflict：Shared Memory 也有并行访问约束

Shared Memory 是片上存储，但并不是任意访问模式都能获得同样的吞吐量。

为了并行服务请求，Shared Memory 被划分为多个 **Bank**。

理解 Bank Conflict 时，可以先限定为常见的简单模型：

- 32 个 Bank；
- 连续的 32-bit 字映射到连续 Bank；
- Warp 中每个线程执行一次标量 FP32 访问。

在这个模型下，若 \(i\) 为相对某个 Bank 对齐起点的 32-bit 字索引：

\[
bank(i)=i\bmod32
\]

### 4.1 为什么读取一列可能产生严重冲突？

设数组按 C/C++ 行优先排列：

```cpp
__shared__ float tile[32][32];
```

让 Warp 内第 `lane` 个线程读取：

```cpp
tile[lane][0]
```

相对数组起点的字偏移为：

\[
offset(lane)=32\times lane
\]

对应的相对 Bank 编号：

\[
bank(lane)
=
(32\times lane)\bmod32
=
0
\]

于是 32 个线程访问同一个 Bank 的不同位置。在该模型下，这是 **32 路 Bank Conflict**，需要拆成更多次无冲突访问。

### 4.2 为什么增加一列就能解决？

将数组改为：

```cpp
__shared__ float tile[32][33];
```

相同列访问对应：

\[
bank(lane)
=
(33\times lane)\bmod32
=
lane
\]

于是每个线程落入不同 Bank。

| Lane | 32 列时的字偏移 | 相对 Bank | 33 列时的字偏移 | 相对 Bank |
|---:|---:|---:|---:|---:|
| 0 | 0 | 0 | 0 | 0 |
| 1 | 32 | 0 | 33 | 1 |
| 2 | 64 | 0 | 66 | 2 |
| 3 | 96 | 0 | 99 | 3 |
| 31 | 992 | 0 | 1,023 | 31 |

如果数组起始 Bank 不是 0，所有编号整体平移，结论不变。

这就是经典矩阵转置代码使用 `tile[32][33]` 的原因：**Padding 改变的是地址到 Bank 的映射。**[NVIDIA Technical Blog](https://developer.nvidia.com/blog/efficient-matrix-transpose-cuda-cc/?utm_source=chatgpt.com)

还需要区分两种访问：

- 多线程读取**同一个字**，可以通过广播服务。
- 多线程访问**同一个 Bank 的不同字**，可能产生冲突。

多个线程无同步地写同一位置，则涉及数据竞争，不能拿读广播来解释。

上述公式也不应直接套到所有 64/128-bit 访问或矩阵加载指令上，还需要考虑实际指令如何拆分请求。

## 5. L1、L2 与 Global Memory：缓存怎样减少显存访问

### 5.1 L1 与 Shared Memory 是不同的管理方式

L1 Cache 根据访问自动缓存数据，Shared Memory 则由程序显式组织。它们可以服务于相似的局部性需求，但接口和使用方式不同。

在采用统一片上资源的 NVIDIA 架构中，L1 与 Shared Memory 还会共享部分物理容量。增大 Shared Memory 配置，可能改变可供 L1 使用的容量。

因此，Shared Memory 大小、缓存行为和驻留 Block 数量并非完全独立。[Ampere Tuning Guide 13.5 documentation](https://docs.nvidia.com/cuda/ampere-tuning-guide/index.html?utm_source=chatgpt.com)

这也意味着，“数据放入 Shared Memory 就一定更快”并不成立。

如果数据只读一次，额外的 Shared Memory 写入、读取和同步可能得不偿失；如果已有缓存复用很好，显式搬运的收益也可能很小。

### 5.2 L2 可以服务多个 SM 的复用

L2 是多个 SM 共享的缓存。一个 SM 请求的数据，如果仍在 L2 中，另一个 SM 后续访问就可能避免到达设备 DRAM。[CUDA Programming Guide](https://docs.nvidia.com/cuda/cuda-programming-guide/02-basics/writing-cuda-kernels.html?utm_source=chatgpt.com)

因此，评估一个 Kernel 的显存流量时，不能把源码中每次 Global Load 都当成一次 DRAM 读取。

### 5.3 普通搬运与异步搬运

普通代码：

```cpp
shared_tile[local_idx] = global_data[global_idx];
```

可以概念化为：

1. 从 Global Memory 加载到临时寄存器。
2. 把寄存器中的值写入 Shared Memory。

但这不是所有硬件路径的必要步骤。

支持硬件加速的 Global-to-Shared 异步复制，可以避免中间寄存器，并允许数据搬运与其他工作重叠。Ampere 是提供这种能力的典型架构。[Ampere Tuning Guide 13.5 documentation](https://docs.nvidia.com/cuda/ampere-tuning-guide/index.html?utm_source=chatgpt.com)

这也解释了高性能 GEMM 为什么经常使用多级缓冲：在计算当前 Tile 时，提前搬运下一组输入。

## 6. Memory Coalescing：搬回的数据究竟用了多少？

Bank Conflict 讨论 Shared Memory 的 Bank 分布；Memory Coalescing 讨论一个 Warp 的 Global Memory 访问如何合并。

以 Compute Capability 6.0 及之后架构常用的 **32-byte 访问段模型**为例，考虑同一个 Warp 的一条加载指令。

32 个线程各读取一个 FP32 元素，有效数据共：

\[
32\times4=128\ \mathrm{Bytes}
\]

若起始地址按 32 Bytes 对齐，且地址连续，就覆盖 4 个 32-byte 段。[docs.nvidia.com](https://docs.nvidia.com/cuda/cuda-c-best-practices-guide/?utm_source=chatgpt.com)

对比两种模式：

```cpp
// 连续访问，lane 范围为 0..31
float x = data[base + lane];

// 大跨度访问
float y = data[base + lane * 32];
```

在基址对齐的假设下：

| 模式 | 有效数据 | 覆盖的 32-byte 段数 | 段总字节数 | 有效字节占比 |
|---|---:|---:|---:|---:|
| 连续读取 32 个 float | 128 B | 4 | 128 B | 100% |
| 相邻线程相隔 32 个 float | 128 B | 32 | 1,024 B | 12.5% |

这说明，读取相同数量的有效元素，也可能给内存系统造成明显不同的压力。

但这里的“访问段”不能直接等同于最终的 HBM/GDDR 事务。缓存命中、下层合并和其他请求的复用，会改变实际 DRAM 流量。

另外，合并访问不要求 Lane 编号严格对应递增地址。如果地址顺序被打乱，但仍然覆盖相同的四个访问段，也可以保持良好合并。

**真正重要的是这条 Warp 访存指令覆盖了多少访问段，以及搬回的数据有多少被使用。**

## 7. 带宽与延迟：两种不同的内存瓶颈

“Kernel 在等待内存”至少可能对应两种不同情况。

| 情况 | 主要问题 | 常见优化方向 |
|---|---|---|
| 带宽受限 | 单位时间需要搬运的数据过多 | 减少流量、改善合并、提高复用 |
| 延迟隐藏不足 | 单次等待没有足够独立工作覆盖 | 增加可执行 Warp、提高指令并行度、流水化 |

一个 SM 可以驻留多个 Warp。某个 Warp 等待数据时，调度器可以发射其他就绪 Warp 的指令。

但是，如果所有驻留 Warp 都在等待依赖或同步，驻留数量再高，也不代表有足够的指令可发射。

因此要区分：

- **Resident / Active Warps**：已经占用驻留资源。
- **Eligible Warps**：当前具备发射条件。
- **Issued Warps**：调度器实际选择并发射了指令。

分析延迟隐藏时，应把这几个层次结合起来看。[NsightCompute](https://docs.nvidia.com/nsight-compute/ProfilingGuide/index.html?utm_source=chatgpt.com)

反过来，如果内存带宽已经充分利用，增加更多请求并不能突破带宽上限。此时应该重点考虑减少每单位有效计算需要搬运的字节数。

## 8. Roofline：从数据搬运量推导性能上界

### 8.1 算术强度必须说明统计层级

Arithmetic Intensity，简称 **AI**，表示每搬运一个 Byte，完成多少浮点运算：

\[
AI=\frac{FLOPs}{Bytes}
\]

这里：

- FLOPs 表示运算次数。
- FLOP/s 表示运算速度。

更严谨地，对于某一存储层级 \(\ell\)：

\[
AI_{\ell}=\frac{F}{Q_{\ell}}
\]

其中：

- \(F\)：运算量。
- \(Q_{\ell}\)：穿过该存储层级的数据量。

例如分析设备 DRAM 带宽时，应使用 DRAM 流量，不能直接使用源码中的加载字节总和。[NVIDIA Technical Blog](https://developer.nvidia.com/blog/accelerating-hpc-applications-with-nsight-compute-roofline-analysis/?utm_source=chatgpt.com)

### 8.2 从向量加法理解低算术强度

对 FP32 向量加法：

```cpp
C[i] = A[i] + B[i];
```

每个输出元素对应：

- 读取 A：4 Bytes；
- 读取 B：4 Bytes；
- 写入 C：4 Bytes；
- 执行 1 次加法。

因此逻辑算术强度为：

\[
AI_{\mathrm{logical}}
=
\frac{1}{12}
\approx0.0833\ \mathrm{FLOP/Byte}
\]

这个值说明，每完成很少的计算，就需要读取和写入一批数据。

只有进一步假定没有相关缓存复用、访问高效且额外流量可忽略时，才可以用这 12 Bytes 近似 DRAM 流量。

### 8.3 Roofline 是上界，不是实际性能等式

设：

- 计算峰值为 \(P_{\mathrm{peak}}\)；
- 分析层级的带宽上限为 \(BW_{\ell}\)；
- 执行时间为 \(t\)。

至少需要满足：

\[
t\ge
\max\left(
\frac{F}{P_{\mathrm{peak}}},
\frac{Q_{\ell}}{BW_{\ell}}
\right)
\]

因此：

\[
P_{\mathrm{achieved}}
=
\frac{F}{t}
\le
\min\left(
P_{\mathrm{peak}},
BW_{\ell}\times AI_{\ell}
\right)
\]

斜线上界来自带宽，水平上界来自计算能力。这就是 Roofline 的基本含义。[NVIDIA Technical Blog](https://developer.nvidia.com/blog/accelerating-hpc-applications-with-nsight-compute-roofline-analysis/?utm_source=chatgpt.com)

假设某设备对应计算路径的峰值为：

\[
60\ \mathrm{TFLOP/s}
\]

设备 DRAM 带宽为：

\[
1.5\ \mathrm{TB/s}
\]

那么转折点为：

\[
AI_{\mathrm{ridge}}
=
\frac{60}{1.5}
=
40\ \mathrm{FLOP/Byte}
\]

| DRAM 算术强度 | 带宽上界 | 计算峰值 | 简化 Roofline 上界 |
|---:|---:|---:|---:|
| 1/12 FLOP/B | 0.125 TFLOP/s | 60 TFLOP/s | 0.125 TFLOP/s |
| 4 FLOP/B | 6 TFLOP/s | 60 TFLOP/s | 6 TFLOP/s |
| 16 FLOP/B | 24 TFLOP/s | 60 TFLOP/s | 24 TFLOP/s |
| 40 FLOP/B | 60 TFLOP/s | 60 TFLOP/s | 60 TFLOP/s |
| 80 FLOP/B | 120 TFLOP/s | 60 TFLOP/s | 60 TFLOP/s |

这些数值是指定假设下的上界。实测性能可能远低于它们，原因包括依赖链、同步、指令发射、低并行度或其他存储层级的瓶颈。

因此，**AI 低于转折点，不等于实测 Kernel 已经跑满显存带宽。**

使用 Roofline 时，至少保持两种口径一致：

1. **带宽和流量属于同一存储层级。**
2. **峰值算力和 Kernel 使用相同的数据类型与计算路径。**

不能拿低精度 Tensor Core 峰值，评价一个普通 FP32 标量运算 Kernel 的利用率。

## 9. Tiled GEMM：把内存体系变成具体代码

考虑行优先存储的矩阵：

\[
A\in\mathbb{R}^{M\times K}
\]

\[
B\in\mathbb{R}^{K\times N}
\]

\[
C\in\mathbb{R}^{M\times N}
\]

计算：

\[
C=AB
\]

其中：

\[
C_{ij}
=
\sum_{k=0}^{K-1}A_{ik}B_{kj}
\]

本文实现采用 \(16\times16\) 的输出 Tile：一个 Block 有 256 个线程，每线程负责一个输出元素。

### 9.1 输入 Tile 与输出 Tile 的关系

一个 Block 固定负责 C 中的一块区域，再沿 K 方向分阶段累加：

\[
C_{\mathrm{tile}}
=
\sum_p
A_{\mathrm{tile},p}
B_{p,\mathrm{tile}}
\]

每个阶段协作加载一个 A Tile 和一个 B Tile：

- A 中的元素被多个输出列使用。
- B 中的元素被多个输出行使用。

这就是 Shared Memory 数据复用的来源。

这里的 Tile 是数据和计算的分块，Block 是线程集合。当前示例把二者建立对应关系，但并不要求所有实现都“一线程一个输出”。

### 9.2 完整 Kernel 与启动函数

下面代码计算 \(C=AB\)，不读取 C 的旧值，包含边界补零。

假定数组位于有效设备内存，尺寸在设备支持范围内，输出 C 不与输入 A/B 重叠。

```cpp
#include <cuda_runtime.h>
#include <cstddef>

constexpr int TILE = 16;

__global__ void tiled_gemm(
    const float* A,
    const float* B,
    float* C,
    int M,
    int N,
    int K
) {
    __shared__ float As[TILE][TILE];
    __shared__ float Bs[TILE][TILE];

    const int tx = threadIdx.x;
    const int ty = threadIdx.y;
    const int row = blockIdx.y * TILE + ty;
    const int col = blockIdx.x * TILE + tx;

    float acc = 0.0f;
    const int stages = K / TILE + (K % TILE != 0);

    for (int stage = 0; stage < stages; ++stage) {
        const int base = stage * TILE;
        const int a_col = base + tx;
        const int b_row = base + ty;

        As[ty][tx] = (row < M && a_col < K)
            ? A[static_cast<std::size_t>(row) * K + a_col]
            : 0.0f;

        Bs[ty][tx] = (b_row < K && col < N)
            ? B[static_cast<std::size_t>(b_row) * N + col]
            : 0.0f;

        // 等待本轮输入准备完成
        __syncthreads();

        for (int k = 0; k < TILE; ++k) {
            acc += As[ty][k] * Bs[k][tx];
        }

        // 等待所有线程读完，之后才能覆盖缓冲区
        __syncthreads();
    }

    if (row < M && col < N) {
        C[static_cast<std::size_t>(row) * N + col] = acc;
    }
}

cudaError_t launch_tiled_gemm(
    const float* A,
    const float* B,
    float* C,
    int M,
    int N,
    int K,
    cudaStream_t stream = nullptr
) {
    if (M < 0 || N < 0 || K < 0) {
        return cudaErrorInvalidValue;
    }
    if (M == 0 || N == 0) {
        return cudaSuccess;
    }

    const dim3 block(TILE, TILE);
    const dim3 grid(1 + (N - 1) / TILE, 1 + (M - 1) / TILE);

    tiled_gemm<<<grid, block, 0, stream>>>(A, B, C, M, N, K);
    return cudaGetLastError();
}
```

启动函数返回的是启动阶段的错误状态，不表示异步执行已经完成；调用者还需在同步或读取结果时检查执行错误。

该文件没有 `main`，可以编译为目标文件，后面会给出命令。

### 9.3 各种内存在哪里发挥作用？

| 代码或资源 | 承担的工作 |
|---|---|
| A、B、C 指向的数组 | Global Memory 中的输入输出 |
| `As`、`Bs` | Block 内共享、每阶段复用的输入 Tile |
| `acc` | 线程私有累加值，通常由编译器保存在寄存器中 |
| L1/L2 | 缓存 Global 访问，具体效果由实际访问决定 |
| 两次 `__syncthreads()` | 保护输入准备完成与缓冲区复用 |
| Block 内 8 个 Warp | 被 SM 调度，执行加载、计算和写回 |

两个共享数组共占：

\[
2\times16\times16\times4
=
2,048\ \mathrm{Bytes}
=
2\ \mathrm{KiB}
\]

这个实现使用普通线程级 FP32 运算，没有调用 Tensor Core 的矩阵运算接口。

### 9.4 一个 Warp 在二维 Block 中怎样分布？

线程的线性编号为：

\[
tid
=
threadIdx.y\times blockDim.x
+
threadIdx.x
\]

当 `blockDim.x=16` 时，一个 Warp 覆盖两行：

- 前 16 个 Lane 对应一行。
- 后 16 个 Lane 对应下一行。[CUDA Programming Guide](https://docs.nvidia.com/cuda/cuda-programming-guide/02-basics/writing-cuda-kernels.html?utm_source=chatgpt.com)

因此，一个 Warp 的 Global 访问不一定是一整段连续的 128 Bytes。

这里通常是两个连续的 64-byte 行片段；在两个行片段的起点满足对齐条件时，它们仍可以高效利用四个 32-byte 段。

Shared Memory 的内层计算也能用前面的规则解释：

- `As[ty][k]`：同一半 Warp 读取同一个字；两半 Warp 读取不同 Bank 的字。
- `Bs[k][tx]`：两半 Warp 对应的线程读取同一组 16 个字，可以使用读广播。

在本文限定的标量 FP32、32 Bank 模型下，这两种读取不会因为“多个线程读取同一位置”而产生 Bank Conflict。

## 10. Tiling 究竟节省了多少数据搬运？

为了明确计数，以下推导假设完整 Tile、K 能整除分块长度，并按一次乘加等于 2 FLOPs 计数。

### 10.1 单个阶段的输入流量模型

设输出 Tile 为 \(T\times T\)，K 方向阶段长度也为 \(T\)。

一阶段执行：

\[
F=2T^3
\]

次浮点运算。

只统计 A/B 的 FP32 输入有效载荷，需要：

\[
Q_{\mathrm{input}}
=
2T^2\times4
=
8T^2\ \mathrm{Bytes}
\]

因此：

\[
AI_{\mathrm{stage}}
=
\frac{2T^3}{8T^2}
=
\frac{T}{4}
\]

| T | 阶段 A/B 输入字节 | 运算量 | 输入流量算术强度 |
|---:|---:|---:|---:|
| 16 | 2,048 B | 8,192 FLOPs | 4 FLOP/B |
| 32 | 8,192 B | 65,536 FLOPs | 8 FLOP/B |
| 64 | 32,768 B | 524,288 FLOPs | 16 FLOP/B |

在这一理想模型中：

- 输入规模按 \(T^2\) 增长。
- 计算量按 \(T^3\) 增长。

所以增大 Tile 可以提高复用收益。

但这里仅统计输入有效载荷，没有包含输出写回、Shared Memory 流量或额外事务。

### 10.2 加上完整 K 维累加与输出写回

一个 \(T\times T\) 输出 Tile 计算完整 K 维：

\[
F=2T^2K
\]

输入逻辑流量：

\[
Q_{AB}=8TK
\]

最后写回 C：

\[
Q_C=4T^2
\]

于是：

\[
AI_{\mathrm{tile}}
=
\frac{2T^2K}{8TK+4T^2}
=
\frac{TK}{4K+2T}
\]

只有在：

\[
K\gg T
\]

时，这个值才趋近 \(T/4\)。

例如，\(T=16,K=16\) 时，计入输出后：

\[
AI_{\mathrm{tile}}
=
\frac{8192}{2048+1024}
\approx
2.67\ \mathrm{FLOP/Byte}
\]

而不是 4。

这些都属于**逻辑流量模型**。实际 DRAM 流量还受缓存复用、访问合并和边界处理影响，不能直接把该结果当成 profiler 测得的 DRAM 算术强度。

### 10.3 为什么不能无限增大 Tile？

更大的 Tile 需要更多片上资源，也可能减少输出 Block 的数量。

当矩阵尺寸较小时，Block 数过少，会使部分 SM 缺少工作；边界不足一个 Tile 时，还会增加无效计算。高性能 GEMM 因此需要同时考虑复用、资源消耗、矩阵形状和并行度。[NVIDIA CUTLASS Documentation](https://docs.nvidia.com/cutlass/latest/media/docs/cpp/efficient_gemm.html?utm_source=chatgpt.com)

本文的一线程一输出实现，若把 `TILE` 直接改为 64，就需要：

\[
64\times64=4,096
\]

个线程，超过通常的单 Block 线程上限。

因此，表中的 \(T=64\) 是复用模型，并不表示当前启动方式可以直接支持。

高性能 GEMM 会让一个线程计算多个输出元素，并把计算划分为：

- Block Tile；
- Warp Tile；
- Thread Tile。

这样，数据块大小就可以与线程数量解耦。[NVIDIA CUTLASS Documentation](https://docs.nvidia.com/cutlass/latest/media/docs/cpp/efficient_gemm.html?utm_source=chatgpt.com)

## 11. Tile、Registers 与 Occupancy 的共同约束

假设一个 SM 具有下列教学配置：

| 资源 | 假设容量 |
|---|---:|
| 32-bit 寄存器 | 65,536 个 |
| 当前可用 Shared Memory | 64 KiB |
| 最大驻留 Warp | 64 |
| 最大驻留线程 | 2,048 |

另有某个 Kernel：

- 每 Block 256 线程；
- 每线程 64 个寄存器；
- 每 Block 使用 24 KiB Shared Memory。

这个配置独立于前面的教学 GEMM，不是其编译结果。

忽略分配粒度，并假设其他限制不更紧，寄存器允许的 Block 数量为：

\[
B_R
=
\left\lfloor
\frac{65,536}{256\times64}
\right\rfloor
=
4
\]

Shared Memory 允许：

\[
B_S
=
\left\lfloor
\frac{64}{24}
\right\rfloor
=
2
\]

线程数量允许：

\[
B_T
=
\left\lfloor
\frac{2,048}{256}
\right\rfloor
=
8
\]

最终最多驻留：

\[
B_{\mathrm{resident}}
=
\min(4,2,8)
=
2
\]

个 Block，共：

\[
2\times\frac{256}{32}
=
16\ \mathrm{Warps}
\]

理论 Occupancy 为：

\[
\frac{16}{64}
=
25\%
\]

但 **25% 不能单独说明性能差**。

较大的寄存器或 Shared Memory 分配，也可能换来更多复用、更少加载和更好的流水化。

反过来，强制降低寄存器上限虽然可能增加驻留 Warp，却也可能增加 spilling 或重复计算。优化时必须比较实际耗时，不能把 Occupancy 当成最终目标。[NVIDIA Technical Blog](https://developer.nvidia.com/blog/cuda-pro-tip-occupancy-api-simplifies-launch-configuration/?utm_source=chatgpt.com)

还要区分：

- **理论 Occupancy**：资源允许的驻留上限。
- **实测 Occupancy**：运行期间实际达到的平均驻留水平。

Grid 大小、任务尾部和负载不均，都可能让实测值低于理论上限。需要精确分析时，可以使用 Occupancy API 或 Nsight Compute。

## 12. 用编译器与 Profiler 建立证据

### 12.1 先检查资源需求

把前面的 Kernel 和启动函数保存为 `tiled_gemm.cu`，可以编译为目标文件：

```bash
nvcc -O3 -lineinfo -Xptxas=-v -c tiled_gemm.cu -o tiled_gemm.o
```

其中：

- `-c`：只编译，不要求文件包含 `main`。
- `-lineinfo`：生成用于性能分析的行号信息。
- `-Xptxas=-v`：显示底层编译资源信息。

实际使用时，还应根据目标 GPU 配置 `-arch` 或 `-gencode`。

编译结果中的寄存器、Shared Memory、spill loads/stores 和 stack/local 信息，是资源分析的起点。[NVIDIA CUDA Compiler Driver 13.5 documentation](https://docs.nvidia.com/cuda/cuda-compiler-driver-nvcc/index.html?utm_source=chatgpt.com)

但编译器给出的静态信息不能替代运行时流量测量。例如，相同的一条 spill load 位于不同循环中，动态执行次数可能完全不同。

### 12.2 再检查运行时行为

将 Kernel 与负责分配数据、启动计算、校验结果的主机程序链接为 `gemm_demo` 后，可以分析其中一次目标 Kernel 启动：

```bash
ncu --kernel-name regex:tiled_gemm \
    --launch-count 1 \
    --set full \
    -o gemm_profile \
    ./gemm_demo
```

这是一条采集命令示例，`gemm_demo` 需要补充主机驱动程序生成。

`full` 可能进行多轮重放；日常定位也可以先查看较少的 section。[NsightCompute](https://docs.nvidia.com/nsight-compute/NsightComputeCli/index.html?utm_source=chatgpt.com)

| 观察内容 | 要回答的问题 |
|---|---|
| Kernel Duration | 改动是否真正缩短运行时间？ |
| Registers / Shared Memory | 哪种资源限制了驻留数量？ |
| Theoretical / Achieved Occupancy | 资源上限与实际驻留之间有多大差距？ |
| Eligible Warps / Issue Activity | 调度器是否经常找不到可发射的工作？ |
| DRAM 吞吐与流量 | 显存带宽是否饱和？实际搬了多少数据？ |
| L1/L2 行为 | 缓存复用是否有效？ |
| Shared Memory 冲突指标 | Bank 映射是否造成额外串行化？ |
| Warp Stall Reasons | 依赖、同步或执行资源在哪里阻塞？ |

例如，`long scoreboard` 较高，通常提示某些内存操作的结果尚未就绪，但不能仅据此判断 DRAM 带宽已经饱和。还应检查带宽利用率、Eligible Warps 和发射活动。

同样，某些 Warp 在等待，并不意味着整个 SM 都在空转。只有结合调度器是否还能持续发射指令，才能判断这些等待是否形成关键瓶颈。[NsightCompute](https://docs.nvidia.com/nsight-compute/ProfilingGuide/index.html?utm_source=chatgpt.com)

### 12.3 一次只验证一个明确假设

可以按以下流程进行优化：

1. **校验正确性**，包括非整 Tile 尺寸、边界和浮点误差。
2. **预热后测量基线**，单独记录 Kernel 时间与端到端时间。
3. **根据 profiler 提出假设**，例如 Global 访问分散或 Shared Memory 冲突。
4. **修改一个有针对性的因素**。
5. **比较耗时和对应指标**，再决定是否保留。

性能结论应来自同一设备、相近条件下的比较。

理论 AI 提高、Occupancy 提高或缓存命中率提高，本身都不能替代“任务是否更快”这个判断。

## 13. 从 GEMM 到 FlashAttention：共同的主题是数据复用

高性能 GEMM 会继续引入 Register Tiling、Warp 级协作和流水化。

例如，一个线程可以负责一个小型输出子块，让加载到寄存器中的输入参与多次运算；多级缓冲则允许下一批输入的搬运与当前计算重叠。[NVIDIA CUTLASS Documentation](https://docs.nvidia.com/cutlass/latest/media/docs/cpp/efficient_gemm.html?utm_source=chatgpt.com)

FlashAttention 将类似的思路应用到：

\[
O=
\operatorname{softmax}
\left(
\frac{QK^\top}{\sqrt d}
\right)V
\]

通过分块计算和在线维护 Softmax 所需的统计量，它避免把完整的注意力分数或概率矩阵作为中间结果写入设备 DRAM。

其核心收益来自减少 HBM 与片上存储之间的读写；标准稠密注意力的主要计算量仍具有二次序列长度依赖。[arxiv.org](https://arxiv.org/abs/2205.14135?utm_source=chatgpt.com)

这也解释了为什么理解 CUDA 算子时，不能只看数学公式或线程数量，还要追踪每一批数据的生命周期：

- 它从哪里加载？
- 在哪个层级被复用？
- 需要保留多久？
- 哪些线程合作使用它？
- 为此占用了多少寄存器和 Shared Memory？
- 数据搬运与计算能否重叠？

## 结语

GPU 内存优化涉及一组相互制约的选择。

缓存尽量把重复访问留在片上；Shared Memory 让线程显式协作；寄存器让计算反复使用已经拿到的数据。合并访问减少无效搬运，合理的 Bank 映射提高片上访问效率，而多个就绪 Warp 和流水化用来覆盖不可避免的等待。

这些优化最终都应落实到可测量的结果：**完成同样的有效计算，搬运更少的数据，或让计算与搬运更好地重叠。**

从这个角度阅读一个 GEMM 或 Attention Kernel，Tile 大小、线程组织、寄存器数量、两次同步乃至一列 Padding，就不再是零散的实现技巧，而是围绕数据流动做出的具体设计。

## 参考资料

1. [CUDA Programming Guide — Programming Model](https://docs.nvidia.com/cuda/cuda-programming-guide/01-introduction/programming-model.html)
2. [CUDA Programming Guide — Writing SIMT Kernels](https://docs.nvidia.com/cuda/cuda-programming-guide/02-basics/writing-cuda-kernels.html)
3. [CUDA C++ Best Practices Guide](https://docs.nvidia.com/cuda/cuda-c-best-practices-guide/)
4. [Using Shared Memory in CUDA C/C++](https://developer.nvidia.com/blog/using-shared-memory-cuda-cc/)
5. [An Efficient Matrix Transpose in CUDA C/C++](https://developer.nvidia.com/blog/efficient-matrix-transpose-cuda-cc/)
6. [Shared Memory Register Spilling](https://developer.nvidia.com/blog/how-to-improve-cuda-kernel-performance-with-shared-memory-register-spilling/)
7. [NVIDIA Ampere GPU Architecture Tuning Guide](https://docs.nvidia.com/cuda/ampere-tuning-guide/index.html)
8. [Nsight Compute Roofline Analysis](https://developer.nvidia.com/blog/accelerating-hpc-applications-with-nsight-compute-roofline-analysis/)
9. [Nsight Compute Profiling Guide](https://docs.nvidia.com/nsight-compute/ProfilingGuide/index.html)
10. [CUTLASS — Efficient GEMM in CUDA](https://docs.nvidia.com/cutlass/latest/media/docs/cpp/efficient_gemm.html)
11. [NVIDIA CUDA Compiler Driver NVCC](https://docs.nvidia.com/cuda/cuda-compiler-driver-nvcc/index.html)
12. [Nsight Compute CLI](https://docs.nvidia.com/nsight-compute/NsightComputeCli/index.html)
13. [FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness](https://arxiv.org/abs/2205.14135)
14. [CUDA Programming Guide — Advanced Kernel Programming](https://docs.nvidia.com/cuda/cuda-programming-guide/03-advanced/advanced-kernel-programming.html)