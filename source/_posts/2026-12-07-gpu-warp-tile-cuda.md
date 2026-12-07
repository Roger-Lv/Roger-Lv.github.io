---
title: "从 Warp 到 Tile：深入理解 GPU 并行执行模型与 CUDA 性能优化"
date: 2026-12-07 11:26:44
updated: 2026-12-07 11:26:44
categories: AI Infra
tags: [CUDA, GPU]
description: "从 CPU 与 GPU 的架构差异出发，理解 SM、Warp、Block、Kernel、Tile、Occupancy 和 Memory Coalescing，建立 GPU 并行计算与性能优化的完整知识体系。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# 从 Warp 到 Tile：深入理解 GPU 并行执行模型与 CUDA 性能优化

> 从 CPU 与 GPU 的架构差异出发，理解 SM、Warp、Block、Kernel、Tile、Occupancy 和 Memory Coalescing，建立 GPU 并行计算与性能优化的完整知识体系。

## 1. 引言

在学习 CUDA、GPU 编程以及大模型训练框架时，经常会遇到一系列概念：

- SM（Streaming Multiprocessor）
- Warp
- Thread / Block / Grid
- Kernel
- Tile
- Occupancy
- Memory Coalescing
- Shared Memory / Registers

这些概念看起来相互独立，但实际上构成了 GPU 并行计算的完整执行体系。

例如，在阅读 GEMM（General Matrix Multiplication）或者 FlashAttention 的 CUDA 实现时，经常会看到类似的执行结构：

```text
Kernel
  |
  v
Grid
  |
  v
Block
  |
  v
Thread
  |
  v
Warp
  |
  v
SM
  |
  v
CUDA Cores / Tensor Cores
```

与此同时，Kernel 内部又会通过 Tile 将矩阵拆分成多个数据块，利用 Shared Memory 和 Registers 提高数据复用率。

理解这些概念之间的关系，是掌握 GPU 性能优化的基础。

本文将从 CPU 和 GPU 的架构差异开始，逐步分析 GPU 的执行模型、线程调度、内存访问和分块计算机制。

---

## 2. 为什么 GPU 需要 Warp，而 CPU 不需要？

理解 Warp，首先需要理解 CPU 和 GPU 的设计目标。

### 2.1 CPU：以降低单任务延迟为目标

CPU（Central Processing Unit）通常采用少量高性能核心。

一个现代 CPU 核心内部可能包含：

- Branch Prediction：分支预测
- Out-of-Order Execution：乱序执行
- Superscalar：超标量执行
- Reorder Buffer：重排序缓冲区
- Cache：多级缓存
- SIMD：单指令多数据

CPU 的核心设计思想是：尽可能提高单个线程的执行效率。

例如：

```cpp
if (condition) {
    result = a + b;
} else {
    result = a - b;
}
```

CPU 可以利用分支预测和推测执行，提前预测程序的执行路径，减少流水线停顿。

当一条指令等待数据时，CPU 还可以利用乱序执行机制，寻找其他不依赖该数据的指令执行。

因此，CPU 在单线程执行效率、复杂控制逻辑和低延迟任务方面具有优势。

### 2.2 GPU：以提高整体吞吐量为目标

GPU（Graphics Processing Unit）采用不同的设计思路。

它通常具有：

- 大量并行执行单元
- 大规模线程管理能力
- 相对简化的控制逻辑
- 更强调数据并行
- 通过线程切换隐藏内存访问延迟

假设需要处理一个包含 100 万个元素的数组。

CPU 可以将任务分配给多个核心，每个核心处理一部分数据。

GPU 则可以启动大量线程，让不同线程处理不同的数据元素。

两者的设计目标不同：

| 对比 | CPU | GPU |
|---|---|---|
| 核心数量 | 相对较少 | 大量计算单元 |
| 单核心复杂度 | 较高 | 更强调并行吞吐 |
| 优化目标 | 单任务延迟 | 整体吞吐量 |
| 控制逻辑 | 复杂 | 相对简化 |
| 并行方式 | 多线程、SIMD、乱序执行 | 大规模 SIMT |
| 延迟隐藏 | 缓存、乱序执行等 | 大量驻留 Warp |

需要注意，GPU 并不是没有复杂的调度逻辑，CPU 也不是不能进行大规模数据并行。两者只是采用了不同的硬件资源分配策略。

### 2.3 Warp：GPU 的基本调度与执行组织单位

以 NVIDIA GPU 为例，Warp 通常由 32 个线程组成。

Warp 是 GPU 硬件调度和执行的重要单位。

GPU 不需要为每个线程都配置一套完全独立的复杂指令调度逻辑，而是将多个线程组织成 Warp，通过硬件调度器管理这些线程的执行。

例如：

```cpp
__global__ void vector_add(
    float* A,
    float* B,
    float* C
) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;

    C[idx] = A[idx] + B[idx];
}
```

一个 Warp 中的 32 个线程可以同时执行：

```text
Thread 0:  C[0]  = A[0]  + B[0]
Thread 1:  C[1]  = A[1]  + B[1]
Thread 2:  C[2]  = A[2]  + B[2]
...
Thread 31: C[31] = A[31] + B[31]
```

这些线程执行相同的指令，但操作不同的数据。

这种执行方式被称为 SIMT（Single Instruction, Multiple Threads）。

SIMT 和 SIMD 很相似，但并不完全相同：

- SIMD：一条向量指令直接操作多个数据元素。
- SIMT：程序员编写多个逻辑线程，硬件将其组织为 Warp 执行。

Warp 让 GPU 能够以较低的控制开销管理大量线程。

---

## 3. CUDA 的执行模型：Kernel、Grid、Block、Thread

CUDA 将 GPU 程序的执行组织成一套层次结构。

首先需要区分两个视角：

1. 软件执行模型：Kernel、Grid、Block、Thread。
2. 硬件执行模型：GPU、SM、Warp、执行单元。

它们相互关联，但不是简单的一一对应关系。

### 3.1 Kernel：GPU 执行的函数

Kernel 是一段由 CPU 发起、交由 GPU 执行的函数。

例如：

```cpp
__global__ void vector_add(
    float* A,
    float* B,
    float* C
) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;

    C[idx] = A[idx] + B[idx];
}
```

其中：

- `__global__`：声明一个 GPU Kernel。
- `blockIdx`：当前 Block 的索引。
- `blockDim`：Block 的线程维度。
- `threadIdx`：当前线程在 Block 中的索引。

CPU 可以通过以下方式启动 Kernel：

```cpp
vector_add<<<100, 256>>>(A, B, C);
```

CUDA 启动语法：

```cpp
kernel<<<GridSize, BlockSize>>>();
```

这里：

- GridSize = 100
- BlockSize = 256

因此总线程数为：

\[
100\times256=25600
\]

Kernel 是程序执行入口，而不是一个线程或者一个 Block。

一次 Kernel 启动会产生一个 Grid，Grid 中包含多个 Block。

### 3.2 Grid：一次 Kernel 启动产生的 Block 集合

Grid 是一次 Kernel 启动对应的逻辑执行空间。

例如：

```cpp
vector_add<<<100, 256>>>(A, B, C);
```

可以理解为：

```text
Grid
 |
 +-- Block 0
 +-- Block 1
 +-- Block 2
 ...
 +-- Block 99
```

Grid 可以是一维、二维或者三维结构。

例如：

```cpp
dim3 grid(16, 16);
```

表示一个二维 Grid。

这种设计在图像处理和矩阵计算中非常常见。

### 3.3 Block：线程协作的基本组织单位

Block 是 CUDA 中非常重要的线程组织单位。

一个 Block 内部包含多个 Thread，这些线程可以：

- 通过 Shared Memory 共享数据。
- 通过同步原语进行协作。
- 使用 `__syncthreads()` 建立 Block 内的同步点。

例如：

```cpp
__global__ void example() {
    __shared__ float shared_data[256];

    int tid = threadIdx.x;

    shared_data[tid] = tid;

    __syncthreads();

    // 后续线程可以读取其他线程写入的数据
}
```

这里所有线程都属于同一个 Block，因此可以使用同一块 Shared Memory。

需要注意：

**普通 CUDA Block 内的线程可以进行 Block 级同步，但不同 Block 之间默认不能直接使用 `__syncthreads()` 同步。**

不同 Block 通常可以独立执行，也可能在不同时间、不同 SM 上运行。

### 3.4 Thread：执行 Kernel 的逻辑线程

Thread 是 CUDA 编程模型中的基本执行线程。

每个 Thread 都拥有自己的：

- `threadIdx`
- 寄存器状态
- 局部变量
- 程序执行位置

例如：

```cpp
int idx = blockIdx.x * blockDim.x + threadIdx.x;
```

这段代码计算当前线程对应的数据索引。

其中：

\[
idx=blockIdx.x\times blockDim.x+threadIdx.x
\]

这种方式能够让大量线程分别处理不同的数据元素。

### 3.5 一个完整的执行示例

假设：

```cpp
vector_add<<<4, 256>>>(A, B, C);
```

则：

| 参数 | 数值 |
|---|---:|
| Grid 中的 Block 数量 | 4 |
| 每个 Block 的 Thread 数量 | 256 |
| 总 Thread 数量 | 1024 |
| Warp 大小 | 32 |
| 每个 Block 的 Warp 数量 | 8 |
| 总 Warp 数量 | 32 |

计算：

\[
N_{\text{warps}}=\frac{256}{32}=8
\]

\[
N_{\text{total warps}}=4\times8=32
\]

可以得到：

```text
Kernel
  |
  v
Grid（4 Blocks）
  |
  +-- Block 0（256 Threads）
  |      +-- Warp 0
  |      +-- Warp 1
  |      ...
  |      +-- Warp 7
  |
  +-- Block 1（256 Threads）
  |      +-- 8 Warps
  |
  +-- Block 2（256 Threads）
  |      +-- 8 Warps
  |
  +-- Block 3（256 Threads）
         +-- 8 Warps
```

这就是 CUDA 的基本逻辑执行模型。

---

## 4. SM：GPU 的物理计算与调度单元

前面介绍的 Grid、Block、Thread 是软件层面的逻辑组织。

真正执行这些任务的是 GPU 内部的硬件资源。

其中一个非常重要的组件就是 SM（Streaming Multiprocessor）。

### 4.1 SM 内部包含什么？

以 NVIDIA GPU 为例，一个 SM 通常包含：

- CUDA Cores
- Warp Schedulers
- Register File
- Shared Memory
- Load/Store Units
- Special Function Units
- 其他架构相关的执行资源

可以把 SM 理解为一个并行计算工厂。

```text
GPU
 |
 +-- SM 0
 |     |
 |     +-- Warp Scheduler
 |     +-- Register File
 |     +-- Shared Memory
 |     +-- CUDA Cores
 |     +-- Load/Store Units
 |
 +-- SM 1
 |     |
 |     +-- Warp Scheduler
 |     +-- Register File
 |     +-- Shared Memory
 |     +-- CUDA Cores
 |
 +-- SM 2
       |
       +-- ...
```

不同 GPU 架构的 SM 内部结构可能存在差异，不能把某一代 GPU 的具体配置直接套用到所有 NVIDIA GPU。

### 4.2 Block 如何分配给 SM？

CUDA Runtime 和硬件调度机制会将 Grid 中的 Block 分配到可用 SM。

一个 Block 只能在一个 SM 上执行，但一个 SM 可以同时驻留多个 Block。

例如，假设 GPU 有 4 个 SM，启动 8 个 Block：

```text
GPU
 |
 +-- SM 0
 |     +-- Block 0
 |     +-- Block 4
 |
 +-- SM 1
 |     +-- Block 1
 |     +-- Block 5
 |
 +-- SM 2
 |     +-- Block 2
 |     +-- Block 6
 |
 +-- SM 3
       +-- Block 3
       +-- Block 7
```

这只是示意分配，不代表真实硬件一定采用这种顺序。

实际能否同时驻留多个 Block，取决于 SM 的寄存器、Shared Memory、线程数量以及硬件驻留上限。

### 4.3 Warp Scheduler 的作用

Block 分配到 SM 后，其内部的线程会按照 Warp 组织。

Warp Scheduler 负责选择已经具备执行条件的 Warp，向相应执行单元发射指令。

需要注意：

Warp Scheduler 并不是简单地按照 Warp 编号轮流执行，而是根据指令依赖、资源可用性等条件选择就绪 Warp。

因此：

**SM 负责承载 Block，Warp Scheduler 负责调度 Warp，执行单元负责完成具体计算。**

---

## 5. 为什么一个 SM 需要同时驻留多个 Warp？

这是 GPU 能够实现高吞吐量的重要原因之一。

核心思想是：Latency Hiding（延迟隐藏）。

### 5.1 GPU 的内存访问存在较高延迟

考虑下面的代码：

```cpp
float x = data[idx];
float y = x * 2.0f;
```

线程需要先读取数据，再执行乘法。

如果数据尚未从内存返回，乘法就无法开始。

假设一个 SM 只有一个 Warp：

```text
Warp 0
   |
   v
发起 Global Memory 读取
   |
   v
等待数据返回
   |
   v
执行乘法
```

等待期间，计算资源可能处于闲置状态。

### 5.2 同时驻留多个 Warp

现在假设一个 SM 同时驻留多个 Warp：

```text
SM
 |
 +-- Warp 0：等待 Global Memory
 |
 +-- Warp 1：执行计算
 |
 +-- Warp 2：执行计算
 |
 +-- Warp 3：等待数据
 |
 +-- Warp 4：执行计算
 |
 +-- Warp 5：准备执行
```

当 Warp 0 等待数据时，Warp Scheduler 可以选择其他就绪 Warp 执行。

例如：

```text
周期 1：Warp 0 发起内存请求
周期 2：Warp 1 执行计算
周期 3：Warp 2 执行计算
周期 4：Warp 3 发起内存请求
周期 5：Warp 1 执行下一条指令
...
```

这样，某个 Warp 的等待时间就可以被其他 Warp 的计算工作部分隐藏。

这就是 Latency Hiding。

### 5.3 为什么 Warp 切换成本很低？

CPU 的操作系统线程切换通常涉及较复杂的上下文管理。

GPU 的情况不同。

GPU 会在硬件资源中维护大量驻留线程的执行状态。

当一个 Warp 暂时无法执行时，调度器可以直接选择另一个已经驻留且就绪的 Warp。

这通常不需要像操作系统线程那样进行完整的上下文保存和恢复。

因此，大量驻留 Warp 是 GPU 隐藏内存访问延迟的重要基础。

---

## 6. Occupancy：为什么 Warp 不是越多越好？

既然多个 Warp 可以隐藏延迟，那么是否应该尽可能增加 Warp 数量？

答案是否定的。

因为 SM 的硬件资源有限。

主要限制包括：

1. Registers。
2. Shared Memory。
3. 最大驻留线程数。
4. 最大驻留 Warp 数。
5. 最大驻留 Block 数。

### 6.1 Register：寄存器限制

Register 是线程使用的高速存储资源。

每个线程可以使用自己的寄存器保存局部变量、中间计算结果等。

假设某个 SM 拥有 65536 个 32-bit Registers。

某个 Kernel 每个线程需要 64 个寄存器。

一个 Warp 有 32 个线程，因此：

\[
R_{\text{warp}}=32\times64=2048
\]

那么寄存器理论上最多支持：

\[
N_{\text{warps}}=\frac{65536}{2048}=32
\]

个 Warp。

如果每个线程需要 128 个寄存器：

\[
N_{\text{warps}}=\frac{65536}{32\times128}=16
\]

可以发现：

**每个线程使用的寄存器越多，SM 能同时驻留的 Warp 数量就可能越少。**

实际计算还需要考虑寄存器分配粒度、Block 粒度的分配规则和架构限制，因此这个公式主要用于理解资源约束。

### 6.2 Shared Memory：共享内存限制

Shared Memory 是 SM 内部的重要片上存储资源。

同一个 Block 内的线程可以访问其所属 SM 上分配的 Shared Memory。

假设一个 SM 有 100 KB 可用于当前 Kernel 的 Shared Memory。

每个 Block 使用 32 KB：

\[
N_{\text{blocks}}=
\left\lfloor\frac{100}{32}\right\rfloor=3
\]

那么最多只能同时驻留 3 个这样的 Block。

即使寄存器还有大量剩余，也无法突破 Shared Memory 的限制。

### 6.3 最大线程数与 Warp 数限制

SM 还存在硬件层面的驻留上限。

例如，假设：

- 最大驻留线程数：2048。
- 最大驻留 Warp 数：64。
- Warp 大小：32。

那么：

\[
2048/32=64
\]

最大驻留 Warp 数为 64。

这些资源限制共同决定一个 SM 最终可以同时驻留多少线程和 Warp。

### 6.4 Occupancy 的定义

Occupancy（占用率）表示：

实际驻留在 SM 上的 Warp 数量，占 SM 最大允许驻留 Warp 数量的比例。

公式：

\[
Occupancy=
\frac{N_{\text{resident warps}}}
{N_{\text{max resident warps}}}
\]

假设 SM 最多支持 64 个驻留 Warp：

| 驻留 Warp | Occupancy |
|---:|---:|
| 16 | 25% |
| 32 | 50% |
| 48 | 75% |
| 64 | 100% |

需要特别注意：

**Occupancy 不等于 GPU 利用率，也不等于 CUDA Core 利用率。**

Occupancy 衡量的是线程驻留资源的占用比例。

一个 Kernel 即使 Occupancy 达到 100%，也可能因为大量内存等待而无法充分利用计算单元。

反过来，一个 Occupancy 只有 50% 的 Kernel，也可能已经达到很高的计算吞吐量。

### 6.5 为什么高 Occupancy 不一定意味着高性能？

主要有三个原因。

**原因一：Kernel 本身可能不需要更多 Warp。**

如果 Kernel 主要执行计算密集型任务，且指令之间具有足够的独立性，那么较少的 Warp 也可能让计算单元保持繁忙。

**原因二：为了提高 Occupancy，可能牺牲寄存器效率。**

当寄存器不足时，编译器可能将部分线程数据放入 Local Memory。

Local Memory 虽然名字带有 Local，但它通常位于设备内存空间，实际访问需要经过内存层级，而不是像寄存器一样直接访问。

这会产生额外的访存成本。

```text
减少寄存器使用
       |
       v
增加驻留 Warp
       |
       v
Occupancy 提高
       |
       v
可能发生 Register Spilling
       |
       v
额外内存访问
       |
       v
性能可能下降
```

**原因三：执行资源不会随 Warp 数量增加。**

假设一个 SM 的执行资源是固定的。

从 32 个 Warp 增加到 64 个 Warp，并不会增加 CUDA Core 的数量。

当已经有足够多的就绪 Warp 填满执行流水线时，继续增加 Warp 的收益就会逐渐降低。

因此：

优化目标不是让 Occupancy 尽可能接近 100%，而是让实际执行吞吐量最大化。

---

## 7. Tile：GPU 为什么需要分块计算？

前面介绍了线程组织与硬件调度。

接下来要解决另一个问题：

GPU 如何组织数据，才能减少内存访问？

这就涉及 Tile。

Tile 通常翻译为分块，是一种算法与数据组织方式。

它不是 CUDA 硬件执行层级，而是程序员设计 Kernel 时采用的计算策略。

### 7.1 什么是 Tile？

假设有一个 4096 × 4096 的矩阵。

可以将其拆分成多个较小的矩阵块：

```text
+---------+---------+---------+---------+
| Tile 00 | Tile 01 | Tile 02 | Tile 03 |
+---------+---------+---------+---------+
| Tile 10 | Tile 11 | Tile 12 | Tile 13 |
+---------+---------+---------+---------+
| Tile 20 | Tile 21 | Tile 22 | Tile 23 |
+---------+---------+---------+---------+
| Tile 30 | Tile 31 | Tile 32 | Tile 33 |
+---------+---------+---------+---------+
```

例如，每个 Tile 可以是：

- 16 × 16
- 32 × 32
- 64 × 64

具体大小取决于算法、数据类型、GPU 架构和资源约束。

### 7.2 Tile 与 Block 的区别

这两个概念经常同时出现，但不能混淆。

| 概念 | 本质 | 所属层面 |
|---|---|---|
| Tile | 数据或计算任务的分块 | 算法设计 |
| Block | 一组协作执行的线程 | CUDA 执行模型 |

两者可以建立对应关系。

例如：

一个 Block 包含 256 个线程，负责计算输出矩阵中的一个 16 × 16 Tile。

因为：

\[
16\times16=256
\]

所以每个线程可以负责一个输出元素。

```text
Block 0
  |
  +-- Thread 0   -> C[0][0]
  +-- Thread 1   -> C[0][1]
  ...
  +-- Thread 255 -> C[15][15]
```

但 Tile 和 Block 并不总是一一对应。

一个 Block 可以计算多个 Tile，也可能由多个线程组协作处理一个 Tile。

具体取决于 Kernel 的设计。

---

## 8. Tiled GEMM：通过数据复用减少显存访问

Tile 在矩阵乘法中尤其重要。

假设：

\[
C=A\times B
\]

其中：

- A 是 M × K 矩阵。
- B 是 K × N 矩阵。
- C 是 M × N 矩阵。

矩阵乘法可以展开为：

\[
C_{ij}=\sum_{k=0}^{K-1}A_{ik}B_{kj}
\]

如果每个线程直接从 Global Memory 读取 A 和 B 中的数据，可能会产生大量重复访问。

因为同一个 A 元素可能被多个输出元素重复使用，同一个 B 元素也一样。

### 8.1 朴素矩阵乘法

一个简单实现：

```cpp
__global__ void naive_gemm(
    float* A,
    float* B,
    float* C,
    int M,
    int N,
    int K
) {
    int row = blockIdx.y * blockDim.y + threadIdx.y;
    int col = blockIdx.x * blockDim.x + threadIdx.x;

    if (row < M && col < N) {
        float sum = 0.0f;

        for (int k = 0; k < K; ++k) {
            sum += A[row * K + k] *
                   B[k * N + col];
        }

        C[row * N + col] = sum;
    }
}
```

每个线程计算一个 C 元素。

这种方法简单，但数据复用效率不够理想。

### 8.2 Tiled GEMM

可以将矩阵拆分为多个 Tile，利用 Shared Memory 保存当前计算需要的数据。

计算流程：

1. 从 Global Memory 加载 A 的一个 Tile。
2. 从 Global Memory 加载 B 的一个 Tile。
3. 将数据写入 Shared Memory。
4. 同一个 Block 内的线程协作计算。
5. 累加部分结果。
6. 加载下一组 Tile。
7. 完成后写回 Global Memory。

示意：

```text
Global Memory
     |
     v
Load A Tile + B Tile
     |
     v
Shared Memory
     |
     v
Threads Cooperatively Compute
     |
     v
Registers Accumulate Results
     |
     v
Load Next Tile
     |
     v
Write Result to Global Memory
```

一个典型的 CUDA 分块矩阵乘法实现：

```cpp
#define TILE_SIZE 16

__global__ void tiled_gemm(
    const float* A,
    const float* B,
    float* C,
    int M,
    int N,
    int K
) {
    __shared__ float tileA[TILE_SIZE][TILE_SIZE];
    __shared__ float tileB[TILE_SIZE][TILE_SIZE];

    int row = blockIdx.y * TILE_SIZE + threadIdx.y;
    int col = blockIdx.x * TILE_SIZE + threadIdx.x;

    float sum = 0.0f;

    int num_tiles = (K + TILE_SIZE - 1) / TILE_SIZE;

    for (int t = 0; t < num_tiles; ++t) {

        int a_col = t * TILE_SIZE + threadIdx.x;
        int b_row = t * TILE_SIZE + threadIdx.y;

        if (row < M && a_col < K) {
            tileA[threadIdx.y][threadIdx.x] =
                A[row * K + a_col];
        } else {
            tileA[threadIdx.y][threadIdx.x] = 0.0f;
        }

        if (b_row < K && col < N) {
            tileB[threadIdx.y][threadIdx.x] =
                B[b_row * N + col];
        } else {
            tileB[threadIdx.y][threadIdx.x] = 0.0f;
        }

        __syncthreads();

        for (int k = 0; k < TILE_SIZE; ++k) {
            sum += tileA[threadIdx.y][k] *
                   tileB[k][threadIdx.x];
        }

        __syncthreads();
    }

    if (row < M && col < N) {
        C[row * N + col] = sum;
    }
}
```

这里每个 Block 负责一个 TILE_SIZE × TILE_SIZE 的输出 Tile。

线程通过 Shared Memory 复用数据。

注意：

这个实现用于解释基本分块原理，实际生产级 GEMM 还会进一步考虑：

- 更高效的加载方式。
- 向量化内存访问。
- 双缓冲和异步数据搬运。
- Warp 级协作。
- Tensor Core。
- Register Tiling。
- Shared Memory Bank Conflict。

### 8.3 为什么 Tile 能提高性能？

核心是 Data Reuse（数据复用）。

如果一个 Tile 中的 A、B 数据被多次使用，就不必每次都重新访问 Global Memory。

例如，一个 16 × 16 的矩阵乘法 Tile：

需要读取：

- A：16 × 16 个元素。
- B：16 × 16 个元素。

可以完成：

\[
16\times16\times16=4096
\]

次乘加操作。

而 A 和 B 中的每个元素都能够参与多次计算。

这种方式提高了数据复用率，降低了对 Global Memory 的访问压力。

---

## 9. GPU 内存访问优化：Memory Coalescing

即使使用了 Tile，如果线程的内存访问模式不合理，仍然可能产生大量内存事务。

这就涉及 Memory Coalescing（内存访问合并）。

### 9.1 Warp 内线程如何访问内存？

假设一个 Warp 有 32 个线程，每个线程读取一个 float。

一个 float 为 4 Bytes。

如果访问连续地址：

| Thread | 地址偏移 | 数据大小 |
|---|---:|---:|
| T0 | 0 | 4 B |
| T1 | 4 | 4 B |
| T2 | 8 | 4 B |
| T3 | 12 | 4 B |
| ... | ... | ... |
| T31 | 124 | 4 B |

总数据量：

\[
32\times4=128\text{ Bytes}
\]

这些访问连续且对齐时，硬件通常能够将其合并成较少的内存事务。

这就是 Memory Coalescing。

### 9.2 非连续访问的问题

例如：

```cpp
float x = data[idx * 32];
```

假设一个 Warp 中线程的 idx 连续递增：

```text
Thread 0  -> data[0]
Thread 1  -> data[32]
Thread 2  -> data[64]
Thread 3  -> data[96]
...
Thread 31 -> data[992]
```

每个线程访问的地址相隔较远。

这会使内存访问分散到多个区域，可能需要更多内存事务。

结果是：

- 内存带宽利用率下降。
- 访存效率降低。
- Kernel 性能受到影响。

需要注意，实际事务数量取决于 GPU 架构、缓存层级、对齐方式以及访问粒度，不能简单地将每个线程的访问等同于一次独立的显存事务。

### 9.3 为什么 Warp 是 Memory Coalescing 的关键？

因为硬件可以根据同一个 Warp 中线程的内存访问地址，判断哪些访问能够合并。

因此，GPU 编程需要关注：

- Warp 内线程的访问地址。
- 数据在内存中的布局。
- 是否连续访问。
- 是否对齐。
- 是否存在较大的 Stride。

特别是在矩阵转置、矩阵乘法和深度学习算子中，内存访问模式经常决定 Kernel 的实际性能。

---

## 10. Warp Divergence：分支发散

Warp 使用 SIMT 方式执行，因此还存在一个重要问题：Warp Divergence。

例如：

```cpp
if (idx % 2 == 0) {
    data[idx] = 1;
} else {
    data[idx] = 2;
}
```

一个 Warp 中：

- 偶数线程执行 if 分支。
- 奇数线程执行 else 分支。

这就产生了分支发散。

对于这种情况，硬件通常需要分别处理两个执行路径，并通过活动线程掩码控制哪些线程参与执行。

示意：

```text
第一阶段：if 分支

T0  T1  T2  T3  T4  T5
✓   ×   ✓   ×   ✓   ×

第二阶段：else 分支

T0  T1  T2  T3  T4  T5
×   ✓   ×   ✓   ×   ✓
```

原本希望所有线程同时执行一个路径，但现在需要执行多个路径。

这可能降低有效执行效率。

因此 GPU Kernel 优化通常会关注：

- 减少不必要的分支。
- 避免 Warp 内线程执行路径高度分化。
- 尽可能让相邻线程执行相似的工作。

需要注意，分支发散的实际代价取决于分支结构、编译器优化和硬件架构，并不是所有条件判断都会导致严重性能问题。

---

## 11. 将所有概念串联起来

现在可以把 GPU 的执行模型、调度机制和数据组织方式统一起来。

### 11.1 执行模型

```text
CPU
 |
 | Launch Kernel
 v
Kernel
 |
 v
Grid
 |
 +-- Block 0
 |     |
 |     +-- Thread 0
 |     +-- Thread 1
 |     +-- ...
 |     +-- Thread 255
 |
 +-- Block 1
 |
 +-- Block 2
 |
 +-- ...
```

### 11.2 硬件执行模型

```text
GPU
 |
 +-- SM 0
 |     |
 |     +-- Warp Scheduler
 |     +-- Warp 0
 |     +-- Warp 1
 |     +-- Warp 2
 |     +-- Register File
 |     +-- Shared Memory
 |     +-- CUDA Cores
 |
 +-- SM 1
 |
 +-- SM 2
 |
 +-- ...
```

### 11.3 数据组织与性能优化

```text
Global Memory
      |
      v
Memory Coalescing
      |
      v
Load Data
      |
      v
Shared Memory
      |
      v
Tile-Based Computation
      |
      v
Registers
      |
      v
CUDA Cores / Tensor Cores
      |
      v
Store Result
```

### 11.4 核心概念总结

| 概念 | 所属层面 | 核心作用 |
|---|---|---|
| Kernel | 编程模型 | GPU 执行的函数 |
| Grid | 执行模型 | 一次 Kernel 启动的 Block 集合 |
| Block | 执行模型 | 线程协作与同步单位 |
| Thread | 执行模型 | 执行 Kernel 代码的逻辑线程 |
| SM | 硬件架构 | GPU 的主要计算与调度单元 |
| Warp | 硬件执行模型 | 通常由 32 个线程组成的调度组 |
| Warp Scheduler | 硬件调度 | 选择就绪 Warp 执行 |
| Tile | 算法设计 | 数据和计算的分块 |
| Registers | 存储体系 | 线程使用的高速存储 |
| Shared Memory | 存储体系 | Block 内线程共享的片上存储 |
| Occupancy | 性能指标 | 驻留 Warp 相对于最大容量的比例 |
| Coalescing | 内存访问机制 | 合并 Warp 内线程的内存访问 |
| Warp Divergence | 执行效率问题 | Warp 内线程执行路径分化 |
| Register Spilling | 存储与性能问题 | 寄存器不足导致数据溢出 |

---

## 12. 与大模型训练和 FlashAttention 的关系

理解以上内容后，就能够解释为什么大模型训练框架如此关注 GPU Kernel 的实现。

以 GEMM 为例，矩阵乘法的计算量非常大，但如果大量数据需要反复从 Global Memory 加载，计算单元就可能受到内存带宽限制。

因此，高性能 GEMM 会通过：

- Tiling。
- Shared Memory。
- Register Tiling。
- Warp 级协作。
- Tensor Core。
- 高效的内存访问模式。

尽可能提高数据复用率和计算吞吐量。

FlashAttention 则进一步将这些思想应用于 Attention 计算。

传统 Attention 的核心计算可以表示为：

\[
Attention(Q,K,V)=
Softmax\left(\frac{QK^T}{\sqrt{d}}\right)V
\]

如果直接物化完整的注意力矩阵，可能产生大量中间数据和显存读写。

FlashAttention 采用分块计算与 Online Softmax 等技术：

1. 将 Query、Key、Value 分成 Tile。
2. 分块加载数据。
3. 在片上存储中完成部分计算。
4. 使用 Online Softmax 更新归一化结果。
5. 避免物化完整的注意力矩阵。
6. 最终写回输出。

它的关键不是单纯减少乘法次数，而是优化数据在 HBM 与片上高速存储之间的搬运。

这也说明了为什么理解 Warp、Tile、Shared Memory、Registers 和 Occupancy 对阅读 FlashAttention 源码非常重要。

---

## 13. 结语

GPU 性能优化不是简单地增加线程数量，也不是单纯追求更高的 Occupancy。

它本质上是在有限硬件资源下，协调计算、调度和数据搬运。

可以将整个 GPU 编程体系归纳成三个问题：

**第一，如何组织计算？**

Kernel、Grid、Block、Thread 定义了程序的逻辑执行结构。

**第二，如何调度计算？**

SM、Warp、Warp Scheduler 和 Occupancy 决定了线程如何被硬件承载和调度。

**第三，如何组织数据？**

Tile、Registers、Shared Memory、Memory Coalescing 决定了数据如何被加载、复用和访问。

最终，GPU 性能优化的核心目标是：

- 尽可能提高计算单元的有效工作时间。
- 尽可能减少不必要的数据搬运。
- 尽可能提高数据复用率。
- 合理控制寄存器和共享内存消耗。
- 在并行度与资源使用之间取得平衡。

从这些基础概念出发，再去理解 GEMM、FlashAttention、Fused Kernel 和大模型训练中的算子优化，就会有一条清晰的技术主线。

---

## 14. 参考资料

1. [CUDA C++ Programming Guide](https://docs.nvidia.com/cuda/cuda-c-programming-guide/)
2. [CUDA C++ Best Practices Guide](https://docs.nvidia.com/cuda/cuda-c-best-practices-guide/)
3. [NVIDIA Ampere GPU Architecture Whitepaper](https://www.nvidia.com/en-us/data-center/ampere-architecture/)
4. [FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness](https://arxiv.org/abs/2205.14135)
5. [FlashAttention-2: Faster Attention with Better Parallelism and Work Partitioning](https://arxiv.org/abs/2307.08691)

*本文以 NVIDIA CUDA 编程模型为主要讨论对象。具体 Warp 大小、SM 资源容量、调度机制和内存事务行为需要结合目标 GPU 架构确认。*