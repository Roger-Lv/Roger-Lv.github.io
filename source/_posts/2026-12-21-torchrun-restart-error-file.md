---
title: "torchrun 返回了 0，第一次失败的报错去哪了？"
date: 2026-12-21 10:42:00
categories: AI Infra
tags: [PyTorch, 分布式训练]
description: "同一份训练数据少了一个字段，进程报错、作业成功，两件事可以同时发生。用两个本地进程做五组对照，沿着 attempt 目录找回第一次异常，看看 @record 究竟多记了什么。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  attempt:
    type: 理解检查 · 1 / 2
    question: 作业允许重启一次，两次都读到了坏数据。最终的错误摘要指向 attempt_1。想确认第一次也缺少 text，先读哪个文件？
    choices:
      - answer: attempt_1/1/error.json
        explanation: 它记录了重启后 1 号进程的异常。两轮可能在不同的地方失败。
      - answer: attempt_0/1/stderr.log
        correct: true
        explanation: 目录中的 0 代表初次启动，后面的 1 代表本机 1 号进程。实验把标准错误重定向到了这个文件。
      - answer: attempt_0/0/stdout.log
        explanation: 它能证明 0 号进程启动并完成了自己的检查。读取出错分片的是 1 号进程。
  exit:
    type: 理解检查 · 2 / 2
    question: 启动器报告本机 1 号进程以 17 退出，错误文件一栏却是空的。仅凭这两条信息能确定什么？
    choices:
      - answer: 子进程以非零状态退出，摘要里没有可用的错误文件
        correct: true
        explanation: 还要查进程输出和退出路径。实验中显式退出就能产生这组现象。
      - answer: 程序一定漏加了 @record
        explanation: 实验中的 exit17 已经加了装饰器。非零 SystemExit 会继续向外抛出，绕过普通异常的记录逻辑。
      - answer: 启动器一定也返回 17
        explanation: 这两个数字属于不同进程。这里子进程返回 17，外层启动器返回 1。
---

训练平台显示任务成功。你翻到日志中间，却看见一行 `failed (exitcode: 1) local_rank: 1`。再查启动命令的退出码，确实是 `0`。那台机器上的 1 号进程到底有没有失败？

**它失败过。`torchrun` 允许整组进程重新启动，重启后全组成功，启动命令就能返回 0。要找第一次报错，先翻到 `attempt_0`，再找出错进程的编号。**

这次实验里，答案就在 `attempt_0/1/stderr.log` 的最后一行。训练数据的第 2 条记录少了一个字段。

<!-- more -->

## 一条坏数据，两个退出码

先把训练任务缩小到读取输入这一步。用 `torchrun` 在同一台机器上启动两个 Python 进程。负责干活的进程叫 worker，`LOCAL_RANK` 是它在这台机器上的编号，分别为 0 和 1。

0 号进程很快就做完了自己的检查。1 号进程打开数据分片 `shard-037.jsonl`。这种文件每一行都是一条独立的 JSON 记录，程序要求每条都有 `text` 字段。

```jsonl
{"id": 1, "text": "A"}
{"id": 2}
```

程序顺利地把第 2 行解析成了一个字典。等程序检查正文字段时，才发现只有编号，没有文字。示例程序在这里抛出异常。

```text
ValueError: shard-037.jsonl line 2: missing text
```

现在允许启动器重试一次，即 `--max-restarts=1`。我提前准备了另一份同名文件，唯一的改动是把第 2 行补成 `{"id": 2, "text": "B"}`。让程序在重启后改读这份文件，看看会发生什么。

```mermaid
flowchart TB
  A["初次启动 · attempt_0"] --> B["1 号读到缺少 text 的记录"]
  B --> C["1 号退出，退出码为 1"]
  C --> D["还可重启一次"]
  D --> E["整组重启 · attempt_1"]
  E --> F["1 号改读修复版，全组通过"]
  F --> G["torchrun 返回 0"]
```

我特意在两个进程的入口各打印了一行。下面摘自 0 号进程的两份标准输出，按启动顺序排列。

```text
attempt=0 local_rank=0 start
rank 0 finished its input check
attempt=1 local_rank=0 start
rank 0 finished its input check
```

0 号第一次就做完了，为什么还要再做一次？因为启动器按组重启。它用掉一次重试机会，重新启动了包括 0 号在内的两个进程。假如 0 号在入口处还会往同一个文件追加一条记录，那条记录也可能被写两次。

这里换文件是实验程序刻意安排的。`torchrun` 只负责重新启动进程。让第二次继续读原文件，1 号就会在相同的地方再次失败，启动命令最终返回 `1`。

这两个判断可以沿着 PyTorch 2.8.0 的源码分开看。[管理进程检查剩余重试次数](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/elastic/agent/server/api.py#L884-L912)，决定是否再启动一组进程。等它交回最终结果，[启动器检查这一组是否失败](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/launcher/api.py#L269-L282)，失败时抛出 `ChildFailedError`。在刚才的例子里，第一次失败时还有一次机会，管理进程就没有把那次失败当作最终结果交出去。

## 先找哪一轮，再找哪个进程

假如只收集了最后一轮的日志，1 号进程告诉我们的只有两条记录都通过了检查。想知道它第一次读了什么，需要把两轮的目录放在一起看。

下面是这次成功重试留下的文件。我省略了目录名中的随机后缀，也折叠了 0 号进程的输出。

```text
repair/
├── launcher.log
└── logs/
    └── repair_<随机后缀>/
        ├── attempt_0/
        │   ├── 0/
        │   └── 1/
        │       ├── stdout.log
        │       ├── stderr.log
        │       └── error.json
        └── attempt_1/
            ├── 0/
            └── 1/
                ├── stdout.log
                └── stderr.log
```

`launcher.log` 是实验脚本在最外层保存的启动器输出。里面有失败进程的编号和退出码，搜不到 `missing text`。要还原这次失败，往下读三个文件就够了。

| 文件 | 这次实际读到了什么 |
| --- | --- |
| `attempt_0/1/stdout.log` | `input=broken/shard-037.jsonl`，确认第一次打开了哪份数据 |
| `attempt_0/1/stderr.log` | Python 调用栈的最后一行指出第 2 行缺少 `text` |
| `attempt_1/1/stdout.log` | `input=fixed/shard-037.jsonl`，随后两条记录都通过检查 |

标准输出 `stdout` 留下了程序主动打印的信息。标准错误 `stderr` 里有 Python 打印的调用栈，可以沿着它找到触发异常的那行代码。

保存这两份输出时，我给启动命令加了 `--log-dir ./logs --redirects 3`。前一个参数指定日志根目录，后一个参数把每个进程的标准输出和标准错误分别写入文件。如果只指定目录，就算程序在终端打印了完整的调用栈，目录里也可能没有 `stderr.log`。

在 PyTorch 2.8.0 的默认日志实现里，`TORCHELASTIC_RESTART_COUNT` 决定 [`attempt_` 后面的数字](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/elastic/multiprocessing/api.py#L274-L313)，[下一层目录用的是本机进程编号](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/elastic/multiprocessing/api.py#L342-L385)。两台机器都可能有 `attempt_0/1`。把日志集中到一个地方时，还得保留机器或 Pod 的身份。

{% self_check attempt %}

## 已经有 stderr，为什么还要加 @record？

把重试次数改成 0，让第一次失败直接传给启动器。两次都读同一份坏文件，只改一个条件，看有没有在工作进程的入口加上 `@record`。

```python
from torch.distributed.elastic.multiprocessing.errors import record

@record
def main():
    check_input()  # 在第 2 行抛出 ValueError

if __name__ == "__main__":
    main()
```

这是训练脚本的入口示意。`@record` 给 `main` 包了一层异常处理。启动器事先通过环境变量 `TORCHELASTIC_ERROR_FILE` 告诉每个子进程，出错时应该把报告写到哪儿。`ValueError` 一路抛出到这一层时，`@record` 把异常信息和调用栈写入指定的 JSON 文件，再把异常抛出去。

先看没加装饰器时，启动器的失败摘要里有什么。

```text
error_file: <N/A>
traceback : To enable traceback see: https://pytorch.org/docs/stable/elastic/errors.html
```

再看加上之后的同一段摘要。这里缩短了本机路径，省略了中间几行调用栈。

```text
error_file: .../attempt_0/1/error.json
traceback : Traceback (most recent call last):
  ...
  ValueError: shard-037.jsonl line 2: missing text
```

两次的 `stderr.log` 都有那句 `ValueError`，两次启动命令都返回了 `1`。差别在于，第二次启动器有了一份能读取的报告，可以把子进程的异常原文放进自己的摘要里。

回头再看开头那次成功的任务。第一轮已经写好了 `error.json`，第二轮成功后，启动器没有再抛出 `ChildFailedError`。所以，**只在最终失败摘要里搜索异常，会漏掉重试成功的那批任务。**

这里讨论的是 [`torchrun train.py` 启动脚本的方式](https://docs.pytorch.org/docs/2.8/elastic/run.html)。直接给 `start_processes` 传 Python 函数时，框架会自动包装函数入口，细节见 [PyTorch 多进程文档](https://docs.pytorch.org/docs/2.8/elastic/multiprocessing.html) 和 [错误传播说明](https://docs.pytorch.org/docs/2.8/elastic/errors.html)。

## 进程退出了，为什么还可能没有 error.json？

保留 `@record`，关掉重试，把 1 号进程抛出 `ValueError` 的动作换成显式退出。

```python
raise SystemExit(17)
```

这次启动器的摘要里写着 `exitcode: 17`，错误文件一栏又变成了 `<N/A>`。从外面等整条命令结束，拿到的却是 `1`。

`17` 是子进程主动选择的退出码。PyTorch 2.8.0 的 [`record` 实现](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/elastic/multiprocessing/errors/__init__.py#L351-L381) 单独处理 `SystemExit`，遇到非零状态就继续抛出，跳过了后面写普通异常报告的代码。外层启动器发现这组进程失败，抛出 `ChildFailedError`，本次实验里启动器以 `1` 退出。

如果现场只剩下一句 `error_file: <N/A>`，还不能据此判定是漏加了装饰器、进程主动退出，还是操作系统终止了进程。先找子进程的退出码、信号和最后几行输出，再和相同时间的容器终止记录对照。

{% self_check exit %}

## 在自己的机器上复现五组结果

[下载实验脚本 torchrun-attempts.py](/examples/torchrun-attempts.py)。在脚本所在目录运行下面的命令。每次执行都会新建一个 `torchrun-lab-` 开头的目录，首行打印完整路径。

```bash
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install torch==2.8.0 numpy
python torchrun-attempts.py
```

脚本通过 `python -m torch.distributed.run` 调用当前环境里的 `torchrun`。每组都检查启动命令的退出码、两个进程的启动记录、错误文件数量和异常内容。下面是 macOS、Python 3.12.11、PyTorch 2.8.0 上的本地实测，整套连续运行三次，五组结果一致。

| 组别 | 1 号进程的行为 | 启动次数 | 错误文件数 | 启动器退出码 |
| --- | --- | ---: | ---: | ---: |
| `plain` | 读坏文件，未加装饰器 | 1 | 0 | 1 |
| `record` | 读坏文件，加装饰器 | 1 | 1 | 1 |
| `repair` | 第一次读坏文件，重启后读修复版 | 2 | 1 | 0 |
| `repeat` | 两次都读坏文件 | 2 | 2 | 1 |
| `exit17` | 主动以 17 退出 | 1 | 0 | 1 |

后四组都加了 `@record`。只有 `repair` 和 `repeat` 允许重启一次。进入脚本首行打印的目录，试着把这两组的错误文件都列出来。

```bash
find repair/logs repeat/logs -name error.json | sort
grep -H 'ValueError:' repair/logs/*/attempt_0/*/stderr.log
grep 'error_file:' repeat/launcher.log
```

最后一条命令尤其值得看。`repeat` 有两份错误文件，启动器最终摘要指向 `attempt_1/1/error.json`。如果两轮失败原因不同，照着这条路径查下去，看到的就是第二轮。

实验只运行了单机双进程的输入检查，没有初始化分布式通信组，也没有使用 GPU 或加载模型。脚本里的 `--master-port=0` 只用于这项本地实验。macOS 上我还看到了重定向支持的警告，这里启动外部 Python 脚本时，[子进程直接接收打开的日志文件](https://github.com/pytorch/pytorch/blob/v2.8.0/torch/distributed/elastic/multiprocessing/subprocess_handler/subprocess_handler.py#L43-L65)，脚本逐个读回了两种输出。

## 训练平台该留住哪些信息？

[前一篇 DLRover 进程管理实验](/2026/12/09/2026-12-09-dlrover-process-management-shared-memory/)里，父进程通过退出状态知道子进程已经结束。现在多了自动重启，平台还需要能回答两个问题。**这份日志属于哪次启动？当时这台机器读到了哪份数据？**

如果要把上面的例子接进训练平台，我会做三件事。

1. **把两种结果分开记录。** 作业列表保留最终状态，旁边加一列重启次数。这样能直接筛出“成功、重启过一次”的任务。发生失败时，另外记下子进程的退出码或信号。
2. **按启动轮次保存原始输出。** 日志里保留作业编号、Pod 身份、启动轮次、本机编号和全局编号。把 `stdout.log`、`stderr.log` 和存在的 `error.json` 一起收走。容器随时可能被替换，采集要赶在临时目录消失之前。
3. **在打开分片时留下版本。** 这里两轮打开的文件都叫 `shard-037.jsonl`。如果日志只有文件名，就看不出输入换过。记下数据版本、分片名和出错行号，排查时就能找到原始记录，也用不着把训练文本整行写进日志。

最后做一次验收。先跑 `repair`，等平台显示成功，再从这个成功任务的页面往回找。如果能读到 `broken/shard-037.jsonl` 第 2 行缺少 `text`，还能确认下一轮读了 `fixed`，这套日志才算经得住一次自动重启。

至于新进程从哪个训练步接着算，还要看保存下来的训练状态。[训练进程在第 108 步退出，DLRover 从哪一步恢复？](/2026/12/07/2026-12-07-dlrover-elastic-training-recovery/) 用同一次故障比较了两份不同进度的检查点。
