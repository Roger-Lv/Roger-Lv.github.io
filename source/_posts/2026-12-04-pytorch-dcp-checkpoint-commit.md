---
title: "旧 Checkpoint 为什么读出了新权重？两进程复现 PyTorch DCP 的提交边界"
date: 2026-12-04 09:00:00
categories: AI Infra
tags: [PyTorch, Checkpoint, 分布式存储]
description: "在同一个写入位置制造故障，比较独立目录与原地覆盖的恢复结果。沿 PyTorch 2.8.0 源码看清分片、.metadata 和训练平台的最新版本指针分别保证什么。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
---

第 410 步保存成功，第 420 步保存失败。重启后，加载器顺利读出权重。它读到的是哪一步？

我用两个 CPU 进程做了一个对照。每次保存都写两个分片，第二次都在文件写完、即将提交元数据时抛出异常。只改一个条件：两次保存写进不同目录，还是复用同一个目录。前者能找回第 410 步。后者连旧元数据的 SHA-256 都没变，读出的两个数却已经属于第 420 步。

之前那篇 Checkpoint 文章讨论了许多 rank 同时写盘时，怎样降低存储压力、缩短训练停顿。这次从重启程序往回看：一个目录里要留下什么证据，我们才敢从它继续训练？[上一篇关于 Checkpoint 存储风暴的文章](/2026/11/05/2026-11-05-分布式存储物理学对象存储并行文件系统与Checkpoint风暴/)

<!-- more -->

## 一次保存里，有两个值得分开看的时刻

实验使用 **PyTorch 2.8.0 的 Distributed Checkpoint（DCP）**，存储后端选择框架自带的 `FileSystemWriter` 和默认文件格式。两个 rank 各持有同一张量的一半。rank 0 写完自己的部分时，只能报告「我负责的数据写到了这里」。它还需要知道 rank 1 的结果，才能为整个张量建立索引。

在这一版源码中，每个 rank 都调用 `storage_writer.write_data()`，等待本地写入完成后上报结果。协调 rank 收齐结果，确认各 rank 都成功，才调用 `storage_writer.finish()`。这里的 `all_reduce("write", …)` 是 DCP 的内部封装：它汇集写入结果、在协调端执行收尾，再把成功或异常广播回去。传给协调端的是写入位置等记录，模型张量已经由各 rank 写进存储。[保存流程][saver] · [结果汇集和错误传播][collect]

```mermaid
sequenceDiagram
    participant A as rank 0（协调端）
    participant B as rank 1
    participant F as 检查点目录
    par 写本地分片
        A->>F: 写入分片 0
    and
        B->>F: 写入分片 1
    end
    B-->>A: 上报写入结果
    Note over A,F: 实验在这里让 finish 抛出异常
    A->>F: 正常路径写 .metadata.tmp
    A->>F: 改名为 .metadata
    A-->>B: 返回成功
```

`finish()` 会把逻辑数据项映射到分片文件的相对路径、偏移和长度，写入临时文件 `.metadata.tmp`，随后改名为 `.metadata`。恢复时，`FileSystemReader` 先打开正式的 `.metadata`，再按映射去各文件中读取所需区间。因此，在一份**独立且提交后不再改写**的目录里，正式元数据出现，是这次保存已走到提交步骤的证据。它能帮读者定位字节；日后分片损坏或遭到覆盖，仍需要另外检测。[文件布局与提交][finish] · [按索引读取分片][reader] · [读取正式元数据][readmeta]

## 两个 rank，同一个故障点

实验只保存名为 `weight` 的一个整数张量。第 410 步的完整值是 `[410, 411]`，第 420 步是 `[420, 421]`。步数是为了区分两版数据而起的名字。运行环境为单台 arm64 Mac、CPU、Gloo 和本地文件系统。每个 rank 负责一个元素，保存完成或失败后，再启动一次单进程加载，把数据读入新建的普通张量，检查完整的两个值。

为让两次对照都停在同一位置，第 420 步使用下面这个 writer。它继承原有的分片写入过程，只在协调端开始提交时抛出异常。这样可以单独观察进程报告写入完成后、正式元数据发布前的状态。断电耐久性和网络文件系统缓存要用其他实验验证。

```python
class StopBeforeMetadata(dcp.FileSystemWriter):
    def finish(self, metadata, results):
        raise OSError("stop before metadata commit")
```

下表是实际读回的结果。前两行来自使用独立目录的一轮实验，第三行来自全新的临时目录，在里面连续向同一路径保存两次。

| 重启时打开的目录 | 实际找到的分片 | 正式元数据 | 加载结果 |
| --- | ---: | --- | --- |
| 独立目录，第 410 步 | 2 | 第 410 步写入 | 成功，`[410, 411]` |
| 独立目录，第 420 步 | 2 | 缺失 | 加载失败，底层为 `FileNotFoundError` |
| 两步复用的同一目录 | 2 | 与第 410 步的哈希相同 | 成功，`[420, 421]` |

前两行说明了为什么数文件会误判。失败的目录连分片数量都和成功的一样，但读端缺少打开这版数据需要的索引。恢复程序可以跳过它，选择仍然完整的第 410 步。第三行更棘手：元数据在、文件在，加载也没有报错。

想自己核对这三个结果，可以下载脚本，在独立的 Python 3.12 环境里运行以下命令。脚本使用临时目录，打印分片数、正式元数据是否存在、实际读回的值，以及元数据是否仍与上次成功保存时相同。[下载完整实验脚本](/examples/pytorch-dcp-commit.py)

```bash
python -m pip install 'torch==2.8.0' numpy
python pytorch-dcp-commit.py
```

## 为什么旧索引还能读成功

在默认文件布局下，文件名由计划前缀和序号生成，例如 `__0_0.distcp`。这个名字里没有训练步数。在复用目录的实验中，两次保存的张量键、类型、形状和分片方式都相同，第二次写入再次打开相同的文件名。默认 writer 在这一版允许覆盖已有检查点，并会发出警告。[计划前缀和文件名][names] · [FileSystemWriter 默认参数][defaults]

按时间顺序读第三行就很清楚了。第一次提交的索引指向两个文件。第二次写入把两个文件的内容都换了，随后在 `finish()` 开头失败，旧索引留在原地。它所记录的两个位置依然能解析出整数张量，因此加载成功。**哈希校验覆盖了索引文件；实际改变的字节在索引指向的分片里。**

这次故障特意安排在所有分片写完之后，所以两个值都属于新一步。如果故障落在更早的写入阶段，哪些文件已被覆盖、旧索引是否仍能解释它们，还要看当时的布局。不能把表中的一组结果当成所有故障时刻的固定输出。源码还有一个容易忽视的细节：覆盖已有检查点时，正常的收尾流程会先删旧 `.metadata`，再把临时元数据改名。读者若要在训练过程中并发打开目录，也要考虑这个窗口。[覆盖时的收尾顺序][finish]

## 重启时，怎样选出可以继续训练的一步

对使用这个后端的平台，我会把恢复记录写成「运行标识、训练步、保存尝试标识、目录」。例如，同一作业的第 420 步第一次写到 `step-420/attempt-1/`，重试就写到 `step-420/attempt-2/`。这能让一次失败写入只影响它自己的目录。显式设置 `overwrite=False` 可以拦住覆盖已提交目录的请求；该版本通过检查正式元数据来判断是否已有检查点，所以还需用独立路径隔开**尚未提交**的两次尝试。[已有检查点的判断条件][names]

平台维护的 `latest` 可以只存一条指向已完成尝试的记录。同步保存成功返回，或这版 `async_save()` 返回的 Future 成功完成之后，再推进这条记录。若进程在提交完成后、更新指针之前退出，旧指针仍然可用；新目录可在核对运行标识、训练步和读取结果后补登记。有多个写者时，应由一个协调者推进，或用带版本条件的更新，避免较慢完成的旧尝试把指针倒拨。这里的 `latest` 是平台设计，DCP 的文件提交发生在各自的检查点目录内。[PyTorch 2.8 异步保存接口][async]

最后要问的是「用这份数据能把训练接回哪里」。实验只有一个权重张量；实际作业通常还要恢复优化器、训练步，以及作业需要的数据游标和随机数状态。可以把这些作为同一保存边界的一部分，并在恢复演练中读出指定参数、检查优化器步数、核对下一批样本的位置。若候选版本校验失败，让所有 rank 共同选回上一份已验证版本。这样，半途写出的两个分片只会占用一些待回收空间，第 410 步仍是一次可以实际启动的恢复选择。

[saver]: https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/state_dict_saver.py#L353-L379
[collect]: https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/utils.py#L222-L260
[finish]: https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L729-L750
[reader]: https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L819-L849
[readmeta]: https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L879-L887
[names]: https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L630-L676
[defaults]: https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/checkpoint/filesystem.py#L925-L958
[async]: https://docs.pytorch.org/docs/2.8/distributed.checkpoint.html#torch.distributed.checkpoint.state_dict_saver.async_save
