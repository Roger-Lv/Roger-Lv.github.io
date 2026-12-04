---
title: "一次 Checkpoint 到底怎样写完？沿 PyTorch DCP 源码走一遍"
date: 2026-12-04 12:26:00
categories: AI Infra
tags: [PyTorch, Checkpoint, 分布式存储]
description: "跟着两个进程保存 410 和 411，看 PyTorch DCP 怎样分配任务、记录每个分片的实际位置，再由 finish() 提交供恢复使用的索引。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  rank-failure:
    type: 源码自测 · 1 / 4
    question: Rank 0 写入成功，Rank 1 上报写入失败。协调端接下来会做什么？
    choices:
      - answer: 只用 Rank 0 的结果发布正式索引
        explanation: 这样缺了第二个分片，索引无法描述这次完整的保存。
      - answer: 传播失败，跳过这次提交
        correct: true
        explanation: 协调端先检查各个 rank 的结果。只要有写入异常，就会走错误分支，已经写出的文件可以留在磁盘上。
      - answer: 按计划填好 Rank 1 的文件名，等恢复时再补写
        explanation: 计划只能说明谁应该写，无法证明文件已经包含可读的数据。
  planner-writer:
    type: 源码自测 · 2 / 4
    question: 为什么让 Planner 规划要保存的数据，再让 StorageWriter 去写？
    choices:
      - answer: 让不同存储后端复用同一套模型规划逻辑
        correct: true
        explanation: 同一个 WriteItem 可以代表同一块张量；文件系统 Writer 和其他后端可以各自决定如何写、怎样记录位置。
      - answer: 让训练可以少用一张 GPU
        explanation: 这里拆分的是保存流程的职责，不会改变模型训练需要的 GPU 数量。
      - answer: 这样恢复时就不再需要元数据
        explanation: 恢复仍要把张量里的逻辑位置对应到存储里的实际位置。
  version-check:
    type: 源码自测 · 3 / 4
    question: 旧索引记录的路径和偏移都有效，但该位置已经写入了新权重。Reader 一定能发现吗？
    choices:
      - answer: 能，索引文件留在磁盘上就能保护旧内容
        explanation: 索引给出了读取位置；另一次写入仍可能改掉那个位置的字节。
      - answer: 不一定，相同的位置可以读出另一版有效数据
        correct: true
        explanation: 两轮实验中张量的键、形状和布局相同，旧位置仍能解码，读出来的数值却变了。
      - answer: 能，Reader 会自动拿训练步数校验每个分片
        explanation: 这个例子只保存了 weight，读取端没有一份外部训练步记录可供逐片比对。
  staging:
    type: 源码自测 · 4 / 4
    question: 异步保存已经完成 staging。平台可以立刻把 latest 指向新目录吗？
    choices:
      - answer: 可以，训练状态已经有了一份副本
        explanation: 即使训练可以继续，后台写入和元数据提交仍可能失败。
      - answer: 要等后台保存成功完成，再推进恢复入口
        correct: true
        explanation: 暂存回答的是后台将要写哪份数据，保存完成才回答恢复程序能否打开这一次写入。
      - answer: 只要 CPU 内存足够就可以
        explanation: 内存容量只影响暂存条件，不能说明分片和索引已经写入目标存储。
---

两个训练进程分别写完了 `410` 和 `411`。第一个进程知道自己写进了哪个文件，却没有打开过第二个进程的文件。那它怎么知道另一半权重该去哪里读？谁有资格宣布“整个模型已经保存好了”？

答案藏在两张清单里。**写之前，协调进程收齐的是计划**，上面记着每个进程负责哪个参数的哪一段。**写之后，它收齐的是写入结果**，上面才有实际文件名、偏移和长度。协调进程在 `finish()` 里把两张清单对上，发布恢复时要用的索引。

上一篇用两个目录复现了“保存失败，加载却读到新权重”。这次还用同一对数字，跟着 PyTorch **2.8.0** 的默认文件系统实现，从 `dcp.save()` 走到 `dcp.load()`。[上一篇：旧 Checkpoint 为什么读出了新权重？](/2026/12/04/2026-12-04-pytorch-dcp-checkpoint-commit/)

<!-- more -->

## 一、先认清源码里的四个角色

假设模型只有一项要保存，叫 `weight`，完整的张量是 `[410, 411]`。两个训练进程的编号分别是 rank 0 和 rank 1，每个进程只持有一个数。PyTorch 把“把这份分散的状态保存下来、以后再恢复”的功能称为 Distributed Checkpoint，简称 DCP。

| 读到的名字 | 用这个例子理解 |
| --- | --- |
| `SavePlanner` | 规划“谁保存 `weight` 的哪一段”。默认实现叫 `DefaultSavePlanner`，写入时还能按计划取出那段张量。 |
| `StorageWriter` | 规定存储后端要提供哪些操作，例如写数据、上报位置、提交索引。 |
| `FileSystemWriter` | 上述接口的一种实现。在指定目录里创建分片文件，最后写出 `.metadata`。多机使用这条路径时，要让所需文件对读写进程可见。 |
| `FileSystemReader` | 恢复时先读 `.metadata`，再按其中的位置打开分片、读出张量。 |

如果以后把保存位置从共享文件系统换成由 fsspec 访问的存储，可以选择相应的 Writer。模型里依然有一项叫 `weight`；改变的是存储端怎样写、怎样把位置报告回来。[PyTorch 存储与规划接口](https://docs.pytorch.org/docs/2.8/distributed.checkpoint.html) · [FsspecWriter 实现](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/_fsspec_filesystem.py)

## 二、进入 save()，先问每个进程手里有什么

调用 `dcp.save()` 后，主要的协作逻辑在 `state_dict_saver.py` 的 `_save_state_dict()`。第一轮要解决的是模型怎么拼。rank 0 的 `create_local_plan()` 看到自己手里的数据，为它开出一个写入任务（`WriteItem`）。rank 1 同样开出自己的任务。把这两张本地计划翻成白话，就是：

| 进程 | 参数名 | 在完整张量里的起点 | 本地持有 |
| --- | --- | ---: | --- |
| rank 0 | `weight` | 第 0 个元素 | `[410]` |
| rank 1 | `weight` | 第 1 个元素 | `[411]` |

两张表合到一起，协调进程才看见全貌：`weight` 长度为 2，前后两段各有归属。`create_global_plan()` 整合这些任务并生成描述张量布局的元数据。文件系统 Writer 也参与计划准备，给每份计划分配文件名前缀。此时已经知道“谁写哪段”，磁盘上还没有因此多出一份完整的检查点。[默认 Planner](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/default_planner.py) · [文件名前缀与分配](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L644-L679)

源码里把这轮协作叫作 `distW.reduce_scatter("plan", …)`。这里传的是 Python 计划对象：每个进程生成本地计划，协调端收集并整理，再把各自该执行的计划发回去。看到 `reduce_scatter`，不要误以为保存前要把全部模型权重搬到 rank 0 做一次求和。两个数会由持有它们的进程各自写入。[保存调用链](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/state_dict_saver.py#L325-L379) · [计划对象的收集与分发](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/utils.py#L174-L222)

## 三、write_data() 怎样把一条任务变成磁盘上的字节？

看 rank 1。它收到的任务写着“保存 `weight` 从第 1 个元素开始的分片”。Writer 要写的是实际张量，于是通过 `planner.resolve_data(write_item)` 找到 `[411]`，再把它序列化，写进分片文件。

这里有两个“偏移”，单位不同。**张量偏移**回答“这是模型的第几个元素”；**文件偏移**回答“打开这个文件以后，从第几个字节开始读”。我在两个 CPU 进程的实验里打印了传给协调端的实际写入结果：

| 张量中的位置 | Writer 返回的文件名 | 文件内起点 | 这次写入的长度 |
| --- | --- | ---: | ---: |
| `weight[0]` | `__0_0.distcp` | 0 字节 | 1577 字节 |
| `weight[1]` | `__1_0.distcp` | 0 字节 | 1577 字节 |

第二行尤其值得看。虽然 `411` 是张量里的第二个数，它在**自己的文件**里仍从第 0 字节开始读。1577 也是本次 PyTorch 2.8.0 环境中序列化后的长度；一个 `int64` 数值本身只占 8 字节。写入结果（`WriteResult`）把逻辑位置与实际存储位置连在了一起。[Writer 怎样生成 WriteResult](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L315-L363)

## 四、wait() 等到了什么？还差谁的确认？

每个进程调用 `storage_writer.write_data(...)`，得到一个 Future，可以把它理解为“一组写入操作的结果”。`all_writes.wait()` 等的是**当前进程**的写入。即便 rank 0 已经等到了自己的文件，rank 1 仍可能因为磁盘已满而写失败。

还有一个容易从函数名猜错的细节：这个版本的 `FileSystemWriter` 会先等待它启动的写入线程结束，再返回已经填好结果的 Future。接口允许用 Future 表达完成状态；仅凭看见 `wait()`，还推不出训练和磁盘写入已经在后台并行。这里讨论的是同步入口 `save()`。面向训练循环的 `async_save()` 在后面单独看。[Writer 返回 Future 的位置](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L703-L727)

## 五、finish() 为什么需要计划和写入结果两份输入？

回到协调进程。它已经知道 `weight` 由两段组成，也知道每一段**实际**写到了哪里。此时 `finish(metadata, results)` 才能做收尾：按逻辑数据项整理各个 `WriteResult`，把文件位置映射放进元数据，写入临时文件 `.metadata.tmp`，最后改名为读端会打开的 `.metadata`。

```mermaid
sequenceDiagram
    participant A as rank 0（协调端）
    participant B as rank 1
    participant D as 检查点目录
    A->>D: 写 410，得到第一个文件的位置
    B->>D: 写 411，得到第二个文件的位置
    B-->>A: 上报写入结果或异常
    alt 两边写入均成功
        A->>D: 用实际位置生成 .metadata.tmp
        A->>D: 发布正式 .metadata
        A-->>B: 返回保存结果
    else 有进程报告写入失败
        A-->>B: 返回异常，跳过本次提交
    end
```

如果 rank 1 能上报异常，协调端就会在调用 `finish()` 之前发现失败。rank 0 已经写出的文件可能留在磁盘上。也正因如此，上篇把故障放在 `finish()` 的入口：再早一点，分片可能还没写完；在这里抛错，则恰好能观察到“新分片已写完，正式索引尚未更新”。

可以把发布正式索引理解为一次提交。它的保证要结合存储实现来读。例如，2.8.0 的文件系统 Writer 在覆盖已有检查点时，会先删除旧索引，再将临时文件改名；`sync_files` 则控制写入中的同步操作。即使索引成功发布，也无法把先前已被覆盖的分片变回原来的字节。[写入失败怎样传播](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/utils.py#L222-L260) · [文件系统的提交顺序](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L729-L750)

## 六、load() 怎样沿着索引找回两个数？

假设现在用单个进程把完整的 `weight` 读回来。程序先准备一个形状为 `[2]` 的目标张量，再调用 `dcp.load()`：

1. `FileSystemReader.read_metadata()` 打开正式的 `.metadata`。其中既有张量的分片布局，也有每段数据所在的文件位置。
2. `LoadPlanner` 把“当前进程需要哪些元素”和“磁盘上有哪些分片”对上。这里需要两个元素，于是两份分片都要读。
3. `FileSystemReader.read_data()` 根据读取计划找到文件，按字节偏移和长度取出序列化的数据，再把所需元素复制到目标张量。

现在可以从源码解释上一篇的现象了。旧索引说“第一个数去 `__0_0.distcp` 的起点读”。如果另一次保存已经在同一位置写入 `420`，而文件格式、形状都能正常解析，读端就可能成功填入 `420`。位置检查通过，仍然需要另外的证据才能确认它属于第 410 步。[读取正式元数据](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L879-L891) · [按计划读取并填充张量](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L819-L878)

## 七、换成 async_save()，什么时候能更新 latest？

把完整链路串起来：规划分片 → 各进程写数据 → 汇集实际位置 → 协调端提交索引。异步保存还要解决前面的一件事：**如果训练继续改变权重，后台究竟在保存哪一刻的数据？**

为此，先把本次要保存的状态暂存起来，常见做法是复制到 CPU 内存。这一步叫 **staging**。然后后台执行保存，把这份状态写到目标存储。两件事之间可能隔着很久。暂存顺利结束时，目标目录甚至可能还没有正式索引。

| PyTorch 版本 | 调用方能等到什么 |
| --- | --- |
| 2.8.0，本文实验版本 | `async_save()` 对外返回一个 Future。调用它的 `.result()` 等待后台保存成功或取得异常。 |
| 2.9.0，使用返回 Future 的异步 stager | 这条路径可返回 `AsyncSaveResponse`，分开提供 `staging_completion` 与 `upload_completion`。使用其他暂存路径仍可能直接返回保存 Future。 |

如果平台用 `latest` 标记最近可恢复的版本，应当等**保存成功完成**才推进它。在双 Future 的路径上，对应的是 `upload_completion.result()`。这里的 upload 指写到目标存储，目标也可以是文件系统。[2.8.0 异步保存](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/state_dict_saver.py#L186-L294) · [2.9.0 两种返回路径](https://github.com/pytorch/pytorch/blob/v2.9.0/torch/distributed/checkpoint/state_dict_saver.py#L308-L346)

## 八、动手跑一次：先正常覆盖，再看故障注入

先做一个只需要 CPU 的对照。下面的代码使用临时目录，不会碰到已有的训练文件。两次保存都正常返回。运行前可以先猜一下，最后应该读出哪个数。

```python
from tempfile import TemporaryDirectory

import torch
import torch.distributed.checkpoint as dcp

with TemporaryDirectory() as path:
    for value in (410, 420):
        dcp.save({"weight": torch.tensor([value])}, checkpoint_id=path)

    loaded = {"weight": torch.zeros(1, dtype=torch.int64)}
    dcp.load(loaded, checkpoint_id=path)
    print(loaded["weight"])
```

在 PyTorch 2.8.0 下输出 `tensor([420])`。这是预期的正常覆盖：第二次的数据和索引都写完了。要弄明白它和故障有什么区别，再运行上篇的两进程脚本。脚本在第 420 步让 `finish()` 抛出异常，其他写分片的代码照常运行。[下载两进程故障实验](/examples/pytorch-dcp-commit.py)

| 第二次保存 | 恢复时打开哪里 | 实际读回 |
| --- | --- | --- |
| 单进程，同一目录，保存成功 | 刚写过的目录 | `[420]` |
| 两进程，独立目录，提交前失败 | 旧目录 / 新目录 | 旧目录为 `[410, 411]`；新目录缺少正式索引，加载失败 |
| 两进程，同一目录，提交前失败 | 两次共用的目录 | `[420, 421]`，旧索引的哈希值没变 |

第一行和第三行都读到了新值。真正区分它们的是：第一行里，协调端成功发布了指向新数据的索引；第三行里，加载器拿着旧索引碰巧读到了同一位置的新数据。恢复程序只看“加载成功”这一个信号，分不出两者。

## 九、用四道题检查这条调用链

{% self_check rank-failure %}

{% self_check planner-writer %}

{% self_check version-check %}

{% self_check staging %}

再往下读 JuiceFS、CephFS 或 S3 的实现时，可以带着同一个问题：如果所有分片都写完了，最后一步却失败了，另一个进程此刻能看见哪个版本？先弄清后端怎样发布索引、怎样处理覆盖，再决定训练平台何时更新 `latest`。
