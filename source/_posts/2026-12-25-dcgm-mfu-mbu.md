---
layout: post
title: "一张 H100 怎么算出了 11.2 TB/s？从 DCGM 看懂 MFU 和 MBU"
title_break_after: "？"
date: 2026-12-25 17:14:12
categories: [AI Infra]
tags: [GPU, DCGM, MFU, NVIDIA, KV Cache, 大模型推理]
description: "一张 H100 SXM 每秒生成 800 个 token，按权重大小估算的带宽却超过峰值三倍。用 7B 模型和三张交互图，拆开权重复用、KV Cache 读取和算力利用率。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
stack_tables: true
gpu_metrics_labs: true
---
# 一张 H100 怎么算出了 11.2 TB/s？从 DCGM 看懂 MFU 和 MBU

假设你在给推理服务做监控。单张 H100 SXM 跑一个 7B 稠密模型，权重用 BF16 存，大小约 14 GB。服务每秒生成 800 个 token。想知道用了多少显存带宽，顺手把两个数相乘，得到 **11.2 TB/s**。

翻一下 [H100 的规格表](https://www.nvidia.com/en-us/data-center/h100/)，这张卡的显存峰值带宽只有 3.35 TB/s。再看监控，GPU Util 接近 100%，DRAM Active 在 70% 左右。三个数看起来对不上。

问题出在“每秒 800 个 token”里。服务每秒做了多少次前向计算？每次为几条请求生成了 token？把这两个数拆开，就能解释那条高达硬件峰值 3.34 倍的曲线。

下文用同一个 7B 模型做推演。吞吐、耗时和监控读数都是为方便复算设定的示例值，硬件峰值取 H100 SXM 80 GB 的公开规格。GB、TB 用十进制，KiB、MiB 用二进制。

## 800 个 token，权重读了多少遍

看一段稳定的解码（Decode）过程。引擎每次把 8 条请求组成一批，跑一次前向计算，每条请求各生成一个 token。每步耗时 10 ms，一秒跑 100 步，整批吞吐正好是 800 tokens/s。对其中任意一个用户来说，生成速度仍是每秒 100 个 token。

看模型里的一层线性变换，就能知道批处理省在哪里。只处理一条请求时，输入是一个向量。把 8 条请求放在一起，输入就变成有 8 行的矩阵。GPU 把一块权重从显存搬进来，可以用它算完这 8 行对应的结果，再去读下一块权重。

按每步完整读取一遍权重、批内充分复用来算，每秒的权重读取量是 **14 GB × 100 步 = 1.4 TB**。开头的算法给每条请求都算了一整份权重，多算了 7 份。实际硬件究竟读了几遍，还要看算子实现和缓存命中情况。

这也解释了为什么把请求攒成一批，可以显著提高机器的总吞吐，而单个用户看到的出字速度可能原地不动。

## 上下文越长，第二笔开销越大

解码时，新 token 还要和历史 token 做注意力计算。引擎把各层已经算好的 Key 和 Value 存进 KV Cache。假设这 8 条请求没有共享前缀，每条历史都得单独读。

给这个 7B 模型指定一组配置。共 32 层，使用分组查询注意力（GQA），每层有 8 个 KV 头，每个头 128 维，KV 也用 BF16。一个历史 token 在所有层合计留下 128 KiB 的数据。

```text
2（K 和 V）× 32 层 × 8 个 KV 头 × 128 维 × 2 字节 = 128 KiB
```

每条请求有 4,096 个历史 token 时，一条要读 512 MiB，8 条合计 4 GiB，约 4.295 GB。加上 14 GB 权重，每步的模型读取量约为 **18.295 GB**。这里用的是这一步注意力实际覆盖的历史长度，显存池里预留给未来请求的空块不计入。[Transformer 推理中的权重复用与 KV Cache 计算](https://jax-ml.github.io/scaling-book/inference/)

Databricks 在[大模型推理性能分析](https://www.databricks.com/blog/llm-inference-performance-engineering-best-practices)中把模型所需带宽占硬件峰值带宽的比例称为 MBU（Model Bandwidth Utilization）。对这个单卡、每条请求每步生成一个 token 的例子，可以写成

```text
每步模型读取量 ≈ 权重字节数 + 每个历史 token 的 KV 字节数 × 各请求历史长度之和
MBU ≈ 每步模型读取量 ÷ 每步耗时 ÷ 显存峰值带宽
    ≈ 18.295 GB ÷ 0.010 s ÷ 3,350 GB/s
    ≈ 54.6%
```

换个读法更直观。以峰值带宽读完这批数据，理想情况下需要 5.46 ms。实际一步花了 10 ms，两者相除也是 54.6%。余下的 4.54 ms 不能直接归给某一项开销，计算和访存可以重叠，实际带宽也会波动。

| 每步请求数 | 每条历史长度 | 每步耗时 | 每步模型读取量 | 整批吞吐 | MBU |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 4,096 | 10 ms | 14.537 GB | 100 tokens/s | 43.4% |
| 8 | 4,096 | 10 ms | 18.295 GB | 800 tokens/s | 54.6% |
| 8 | 4,096 | 20 ms | 18.295 GB | 400 tokens/s | 27.3% |
| 8 | 32,768 | 25 ms | 48.360 GB | 320 tokens/s | 57.7% |

最后一行最值得看。上下文从 4K 增加到 32K，MBU 从 54.6% 提高到 57.7%，每秒生成的 token 却从 800 降到了 320。现在每步光是读 KV 就要 34.36 GB，超过权重的两倍。**带宽用得更充分，每个 token 也变得更贵了。**

还可以算出一个有用的分界点。8 条等长请求下，每条历史达到约 13,350 个 token，读 KV 和读权重的字节数就差不多了。假如只把权重从 BF16 压到 8 位，忽略量化元数据，4K 时每步能省约 38% 的读取量，32K 时只能省约 14%。如果服务以长对话为主，可以再测一组降低 KV 精度的实验。这两个百分比描述的是字节节省量，实际延迟收益还要测。

[打开交互式 MBU 计算器](./DCGM_MFU_MBU_BLOG.html#decode-mbu)，调整批量、历史长度和每步耗时，复算上表。

## DRAM Active 有 70%，为什么 MBU 只有 54.6%

NVIDIA 的 Data Center GPU Manager（DCGM）可以在节点上采集 GPU 的硬件活动。经由 DCGM Exporter，Prometheus 能持续抓取这些数据。排查开头的曲线时，先区分三个量。

| 量 | 分子来自哪里 | 这个例子里能知道什么 |
| --- | --- | --- |
| DRAM Active | 显存接口收发数据的活跃周期 | 假设采样值为 70% |
| 实际 HBM 带宽 | 高带宽显存（HBM）实际读写的字节数 | 需要读取硬件字节计数器 |
| MBU | 约定的模型必要搬运量 | 由模型配置、批次和耗时估出 54.6% |

[DCGM 的 1005 号字段](https://docs.nvidia.com/datacenter/dcgm/latest/learn/modules/profiling.html)记录显存接口活跃程度，常见字段名为 `DCGM_FI_PROF_DRAM_ACTIVE`，新版也叫 `DCGM_FI_PROF_DRAM_UTIL_RATIO`。它可以帮助判断显存接口忙不忙。只凭这个比例，无法知道其中多少流量来自权重、多少来自 KV，又有多少是中间结果的读写。

举个例子，两个相邻算子分别执行时，前一个可能把中间张量写回显存，后一个再读回来。融合两个算子，有机会省掉这次往返。模型权重、上下文和输出 token 数都没变，硬件搬运的字节却少了。于是完全可能看到 DRAM Active 下降、每步耗时缩短、MBU 上升。

如果怀疑有这类多余流量，可以挑一小段稳定解码，测量所选范围内的 `dram__bytes_read.sum` 和 `dram__bytes_write.sum`，求和后除以同一范围的实际耗时。再按每步或每个输出 token 比较优化前后的读写量。[NVIDIA CUPTI 的字节计数器](https://docs.nvidia.com/cupti/main/main.html)

**只靠 DCGM，适合画 DRAM Active 的趋势线。** 把它乘以标称带宽，至多得到需要实测校准的硬件带宽估计。拿 70% 减去 54.6% 就宣布浪费了 15.4 个百分点，缺少依据。

## GPU Util 接近 100%，又有多少算力在工作

在 CUDA 计算任务中，GPU Util 统计采样窗口内至少有一个 kernel 在执行的时间占比。假设一张简化的 GPU 有 8 个流式多处理器（SM）。一个小的核函数（kernel）在整个采样窗口里只用到 2 个 SM。另一个 kernel 能铺满 8 个 SM，但只跑了四分之一的时间。两者的 SM Active 都是 25%，GPU Util 却分别是 100% 和 25%。

前一种情况值得看线程块数量够不够，后一种情况值得找两次 kernel 之间的空档。一个平均数对应了两个完全不同的排查方向。[nvidia-smi 对 GPU Util 的定义](https://docs.nvidia.com/deploy/nvidia-smi/index.html) · [DCGM 硬件计数器定义](https://docs.nvidia.com/datacenter/dcgm/latest/dcgm-api/dcgm-api-field-ids.html)

再放大到一个 SM。CUDA 把同一线程块中的线程按 32 个一组组织成 Warp。一个 Warp 发出显存读取后，可以留在 SM 上等结果，调度器则去寻找其他已经就绪的 Warp。这个区别决定了如何理解下面三个数。

- **SM Active** 统计有至少一个 Warp 驻留的 SM 周期占比，再对所有 SM 取平均。等待数据也能计入。
- **SM Occupancy** 看驻留的 Warp 数相对于硬件上限有多少。假设每个 SM 都一直驻留 16 个 Warp，上限为 64，SM Active 可以是 100%，Occupancy 则是 25%。
- **Tensor Active** 看矩阵计算管线的活跃程度。它已经包含空闲 SM 和空闲周期的影响。再乘一次 SM Active 会重复扣减。

[GPU Util 与 SM Active 交互图](./DCGM_MFU_MBU_BLOG.html#sm-activity-lab)　切换“少量线程块”和“间歇提交”，看看相同的 25% SM Active 怎样分布在不同的时间和 SM 上。再拖动 Warp 滑块，观察哪一项指标跟着改变。

如果 Warp 驻留得很多，计算管线却不忙，可以用 Nsight Compute 的 Scheduler Statistics 查看有多少 Warp 已经就绪、多少真正发射了指令。[CUDA 线程组织](https://docs.nvidia.com/cuda/cuda-programming-guide/01-introduction/programming-model.html) · [Nsight Compute 调度器统计](https://docs.nvidia.com/nsight-compute/ProfilingGuide/index.html)

在已启用 DCGM 的节点上，可以先查 GPU 0 支持的计数器组，再采集 SM Active、SM Occupancy、Tensor Active、DRAM Active 和 SM 时钟。单卡排查时，把这几列和同一时间段的引擎日志放在一起看。

```bash
dcgmi profile -l -i 0
dcgmi dmon -i 0 -e 1002,1003,1004,1005,100
```

如果某些计数器需要轮流采样，就别把两列数据当成同一个瞬间的精确读数。秒级采样也无法单独还原一次 10 ms 的解码，适合比对稳定运行的一段时间。[DCGM 采样与计数器复用](https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/feature-overview.html#profiling-metrics)

## 用同一个模型算一次 MFU

[PaLM 论文附录 B](https://arxiv.org/pdf/2204.02311#page=66)给出了模型算力利用率 MFU（Model FLOPs Utilization）的计算方法。分子只计模型完成有效工作所需的浮点运算，分母用同一段时间内参与任务的全部 GPU 能提供的峰值算力。

```text
MFU = 每个 token 的模型 FLOPs × 全局有效 tokens/s ÷ 所有参与 GPU 的峰值 FLOP/s 之和
```

对参数量为 N 的稠密 Transformer，先只算参数矩阵乘法。一次乘加算两次浮点运算，前向约为 2N，反向计算输入梯度和权重梯度再花约 4N，训练合计约 6N。长上下文要另加注意力计算，MoE 要按实际经过的层和专家计算。

沿用 7B 模型，H100 SXM 的 BF16 稠密峰值取 [989.4 TFLOP/s](https://arxiv.org/pdf/2605.20799#page=6)。只算参数矩阵乘法，得到以下三个估计值。

| 场景 | 每个 token 的计算量 | 全局吞吐 | 模型有效算力 | MFU |
| --- | ---: | ---: | ---: | ---: |
| 单卡解码，1 条请求 | 14 GFLOPs | 100 tokens/s | 1.4 TFLOP/s | 0.14% |
| 单卡解码，8 条请求 | 14 GFLOPs | 800 tokens/s | 11.2 TFLOP/s | 1.13% |
| 8 卡训练 | 42 GFLOPs | 80,000 tokens/s | 3,360 TFLOP/s | 42.45% |

开头的 11.2 又出现了，这次单位是 **TFLOP/s**。8 条请求共享同一份权重，每条请求仍要用自己的输入做乘加。所以计算量可以乘以 800，权重读取量却只能按每秒 100 步来估。

## 没有训练日志时，DCGM 能估到哪一步

集群管理员通常能看到 GPU 指标，却拿不到每个模型的结构和有效 token 数。对于以 Tensor Core 矩阵计算为主的任务，可以按 [NVIDIA 的 TFU（Tensor FLOP Utilization）方法](https://developer.nvidia.com/blog/measure-gpu-compute-efficiency-at-scale-with-nvidia-tensor-flop-utilization)估算 Tensor Core 吞吐相对峰值的比例。管线活跃度按周期统计，降频后每秒能执行的周期变少，所以还要看实际频率。

```text
单个采样点的 TFU = Tensor Active × min(SM 实际频率 ÷ 参考频率, 1)
H100 SXM 示例     = 50% × 1,650 MHz ÷ 1,830 MHz ≈ 45.08%
```

1,830 MHz 是这组 H100 峰值算力对应的参考频率。按 GPU 和时间对齐样本，先逐点计算，再对同一任务的所有卡和整个观测窗口求平均。真实空闲要保留，采集缺失要单独标记。Exporter 版本不同，SM 频率可能用 MHz 或 Hz，分子分母的单位要一致。

假设 8 卡训练开启激活重计算后，Tensor Active 和频率保持不变，全局有效吞吐从 80,000 降到 60,000 tokens/s。TFU 仍是 45.08%，MFU 却从 42.45% 降到 31.84%。为了省显存而重做的前向乘法让 Tensor Core 保持忙碌，这部分乘法不会增加有效 token 数。

[MFU 与 TFU 交互图](./DCGM_MFU_MBU_BLOG.html#mfu-tfu-lab)　在“8 卡训练”和“8 卡训练＋重计算”之间切换，先看吞吐量变化对 MFU 的影响。再单独调低 SM 频率，看看 TFU 会怎么变。三个滑块可独立调节，用于演示计算公式。

在 [608 个 H100 训练任务的研究](https://arxiv.org/pdf/2605.20799#page=7)中，应用上报的 MFU 和硬件估算的 TFU 均值分别为 25.1% 和 25.0%，逐任务平均绝对差却有 6.2 个百分点。研究者顺着差距排查，还找出了部分模型 FLOPs 统计错误。平台可以借 TFU 发现值得复查的任务，给单个任务下结论时还要核对应用的计数方式。

## 给推理引擎补三个数

回到那张带宽图。GPU 监控已经有了，解码引擎只要再记录每步耗时、参与的请求数、这些请求参与注意力的历史长度之和，就能复算本文的单卡例子。下面这段 Python 只依赖标准库，输入每一步的耗时和各条请求的历史长度。

```python
WEIGHTS = 7_000_000_000 * 2
KV_PER_TOKEN = 2 * 32 * 8 * 128 * 2
PEAK_BW = 3.35e12

def decode_window(steps):
    elapsed = model_bytes = tokens = 0
    for step_ms, lengths in steps:
        elapsed += step_ms / 1000
        model_bytes += WEIGHTS + KV_PER_TOKEN * sum(lengths)
        tokens += len(lengths)
    return tokens / elapsed, model_bytes / (PEAK_BW * elapsed)

for batch, history, ms in [(1, 4096, 10), (8, 4096, 10),
                           (8, 4096, 20), (8, 32768, 25)]:
    rate, mbu = decode_window([(ms, [history] * batch)])
    print(f"{rate:.0f} tokens/s, MBU {mbu:.1%}")
```

连续批处理会在每一步换入和移出请求。把同一段纯解码窗口里的步骤一起传给 `decode_window`，先累加字节和耗时，再相除。假设两步都处理 8 条 4K 请求，分别耗时 10 ms 和 20 ms，窗口 MBU 约为 **36.4%**。直接对两步的百分比做算术平均会得到 41.0%，因为耗时较长的那一步被低估了。

这段代码只计权重和历史 KV 的读取，略去新增 KV 的写入、激活值和临时缓冲区。它假设单卡、全量注意力、每步非空且每条请求正好生成一个 token。混合预填充和解码时要分开核算工作量，投机解码需要记录实际接受的 token 数，多卡推理还要按权重、KV 的切分和复制方式核算各卡流量。要报告整段服务的利用率，分母还应包括两步之间的空闲时间。

下次再看到一张卡的带宽曲线超过硬件峰值，先从引擎日志取一秒，数数做了多少次前向、输出了多少个 token。前一个数决定权重要算几遍，后一个数决定用户总共收到了多少结果。把它们分开，11.2 TB/s 的疑问就解开了。
