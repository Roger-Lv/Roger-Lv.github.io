---
layout: post
title: "一条命令如何在沙箱里运行？从 E2B 协议读到 envd 源码"
date: 2026-12-23 17:09:00
categories: [AI Infra]
tags: [Agent, E2B, Sandbox, Linux, Go, Connect RPC]
mermaid: true
description: "跟着一条 commands.run() 请求，从控制面创建沙箱，到 envd 启动进程、读取两条 Linux 管道，再到 Python 回调收到实时输出。"
title_break_after: "？"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---

# 一条命令如何在沙箱里运行？从 E2B 协议读到 envd 源码

一个编程 Agent 把脚本放到远程沙箱里，调用 `sandbox.commands.run()`。脚本要运行两秒，函数也要两秒后才返回，可是第一行日志几乎立刻就出现在了界面上。

**既然函数还没返回，这行日志是怎么到达客户端的？**

答案藏在两次不同的“返回”里。远端进程每写出一段数据，沙箱里的守护进程 `envd` 就有机会把它发给客户端。Python SDK 在等待命令结束的过程中，一边读这些消息，一边调用你的回调。直到收齐退出信息、流正常结束，`run()` 才把最终结果交给调用者。

下面用一个会跳过坏数据的小程序，跟踪一行日志从 Linux 文件描述符到 Python 回调的全过程。

> 本文分析 [Python SDK 2.68.0](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/pyproject.toml) 和 [envd 0.14.0](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/pkg/version.go) 两份源码快照。主线是普通 Shell 命令，未启用伪终端（PTY）。链接固定到具体提交，便于对照。云上模板实际携带的 `envd` 版本可能不同。

## 1. 先跑一条能看见时间差的命令

假设要把 `18`、`bad`、`24` 三行数据相加。脚本会跳过无效值，把提示写进标准错误，把结果 `42` 写进文件。中间的两次 `sleep` 让我们有时间观察输出。

本机需要 Python 3.11 或更高版本。安装 SDK，并在运行环境中按[官方说明](https://docs.e2b.dev/api-key)设置 `E2B_API_KEY`。下面的示例会创建真实云沙箱，运行时可能产生费用。沙箱模板需要提供 Bash 和 `python3`。只想在本机观察缓冲现象，可以直接看第 7 节。

```bash
python3 -m pip install "e2b==2.68.0"
```

把下面的代码保存为 `demo.py`。外层 Python 在本机运行，字符串 `job` 里的 Python 在沙箱运行。

```python
from time import monotonic
from e2b import CommandExitException, Sandbox

job = """\
import sys
import time
from pathlib import Path

print("start")
time.sleep(1)
total = 0
for row in ["18", "bad", "24"]:
    try:
        total += int(row)
    except ValueError:
        print(f"skip: {row}", file=sys.stderr)
time.sleep(1)
Path(__file__).with_name("result.txt").write_text(str(total))
print(f"sum={total}")
"""

sbx = Sandbox.create(template="base", timeout=300)
try:
    sbx.files.write("/tmp/job.py", job)
    t0 = monotonic()

    def show(channel, chunk):
        print(f"{monotonic() - t0:5.2f}s {channel} {chunk!r}", flush=True)

    result = sbx.commands.run(
        "python3 -u /tmp/job.py",
        timeout=15,
        on_stdout=lambda chunk: show("stdout", chunk),
        on_stderr=lambda chunk: show("stderr", chunk),
    )
    print("exit_code =", result.exit_code)
    print("file =", sbx.files.read("/tmp/result.txt"))
except CommandExitException as exc:
    print("命令失败", exc.exit_code, repr(exc.stderr))
    raise
finally:
    sbx.kill()
```

运行 `python3 demo.py`。把相邻且属于同一行的片段合并后，一次典型的输出可能如下。时间只用于展示先后关系。

```text
 0.10s stdout 'start\n'
 1.10s stderr 'skip: bad\n'
 2.10s stdout 'sum=42\n'
exit_code = 0
file = 42
```

这里有三个容易忽略的细节。

- `-u` 作用在远端 Python 上，尽快把输出写入管道。外层 `flush=True` 作用在本机，尽快把回调收到的内容显示出来。
- `stderr` 里有一条警告，退出码依然为 `0`。程序自己决定跳过坏行后能否继续，不应仅凭 `stderr` 是否为空判断成败。
- `result.stdout` 默认还会保留 `"start\nsum=42\n"`。示例只打印退出码和结果文件，避免把回调已显示的内容再打印一遍。

## 2. 同一个 Sandbox 对象，背后有两条请求路径

通常说的 **E2B 协议**，指 E2B SDK 与沙箱平台约定的一组接口和行为。生命周期管理用 HTTP 和 JSON，文件内容有专门的 HTTP 接口，命令执行则使用支持流式响应的 Connect RPC。兼容平台可以选用不同的隔离技术。

如果模型提出“执行这个脚本”，通常由 Agent 程序里的工具函数调用 SDK。SDK 先向平台申请一个环境，再把脚本和命令送到这个环境。按这两类操作划分，就得到了控制面和数据面。

```mermaid
flowchart TD
    A["Agent 的工具函数"] --> S["E2B SDK"]
    S -->|"创建、连接、销毁"| C["控制面 API"]
    S -->|"文件、命令、终端"| P["数据面入口 client-proxy"]
    C --> O["节点上的 Orchestrator"]
    P --> G["节点上的沙箱代理"]
    subgraph VM["目标沙箱"]
        E["envd · 默认端口 49983"]
        E --> F["文件系统"]
        E --> R["用户进程"]
    end
    O -.->|"准备环境并初始化"| E
    G -->|"转发请求和响应流"| E
```

两条路径在图中都通向 `envd`。创建时，节点上的 Orchestrator 要确认它能工作。执行命令时，代理把请求转发给它。两者目的不同，日常输出无须逐条交给生命周期 API 处理。

| 示例里的调用 | 去哪里 | 关键接口 | 完成时拿到了什么 |
|---|---|---|---|
| `Sandbox.create()` | 控制面 | `POST /v2/sandboxes` | 沙箱 ID、域名和访问凭证等 |
| `sbx.files.write()` | 数据面 | `POST /files` | 远端文件写入结果 |
| `sbx.commands.run()` | 数据面 | `POST /process.Process/Start` | 启动、输出和退出事件组成的流 |
| `sbx.files.read()` | 数据面 | `GET /files` | 文件内容 |
| `sbx.kill()` | 控制面 | `DELETE /sandboxes/{sandboxID}` | 沙箱销毁结果 |

文件上传使用 `multipart/form-data`。列目录、查看属性等操作走文件系统 RPC。示例中的 `/tmp/job.py` 和 `/tmp/result.txt` 都在同一个沙箱中，所以后续命令能直接看到先前上传的文件。要带走结果，记得在销毁前读出来。

可对照[创建接口](https://docs.e2b.dev/api-reference/sandboxes/create-sandbox-v2)、[文件读写实现](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/sandbox_sync/filesystem/filesystem.py)、[进程启动接口](https://docs.e2b.dev/api-reference/process/start)和[销毁接口](https://docs.e2b.dev/api-reference/sandboxes/delete-sandbox)。

## 3. 控制面如何让一个沙箱变得可用

`Sandbox.create()` 里的 `template="base"` 指定起始环境。想象一下，用同一份模板创建两次，会得到两个独立实例。**模板决定起点，`sandboxID` 确定这次操作的是哪一个实例。**

在 [SDK 的创建逻辑](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/sandbox_sync/sandbox_api.py#L246-L313)中，SDK 把参数装入 `NewSandboxV2`，调用 `post_v2_sandboxes.sync_detailed()`。略去默认字段，发给平台的请求可以写成这样。

```http
POST /v2/sandboxes HTTP/1.1
Host: api.e2b.app
X-API-Key: <项目 API Key>
Content-Type: application/json

{"templateID":"base","timeout":300}
```

在 [E2B 开源运行时的典型创建路径](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/docs/ARCHITECTURE.md#sandbox-creation)中，平台找到模板对应的构建产物，选择计算节点，再让该节点上的 Orchestrator 准备环境。下面画的是从带内存的模板快照恢复 Firecracker microVM 的路径。

```mermaid
sequenceDiagram
    participant S as SDK
    participant A as 平台 API
    participant O as Orchestrator
    participant V as 沙箱虚拟机
    participant E as envd
    S->>A: 申请 base 模板的实例
    A->>A: 鉴权、查模板、选节点
    A->>O: 请求创建沙箱
    O->>V: 准备磁盘与网络，恢复快照
    O->>E: 调用内部 /init
    E-->>O: 初始化完成
    O-->>A: 实例就绪
    A-->>S: 201，返回实例信息和凭证
```

为什么要等 `/init`？虚拟机可以已经开始运行，里面的服务却还没有准备好。节点需要把本次实例的配置交给 `envd`，并等它确认。这样，上一节才可以在 `create()` 返回后紧接着写文件。这个内部初始化接口由运行时调用。

创建响应中有几项信息会直接影响下一次请求。

| 字段 | 后续用途 |
|---|---|
| `sandboxID` | 代理用它定位实例 |
| `domain` | SDK 用来构造沙箱访问地址 |
| `envdAccessToken` | SDK 用它向目标沙箱的服务证明访问权限 |
| `envdVersion` | SDK 据此判断某些能力是否可用，例如能否显式关闭标准输入 |

[SDK 构造沙箱请求头的代码](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/sandbox_sync/main.py#L1340-L1383)把这些信息保存在本地对象和连接配置中。此时本机的 `sbx` 是访问远程实例的句柄。删掉本机变量不会主动销毁远端环境，所以示例把 `kill()` 放在 `finally` 中。

## 4. 数据面如何把命令送到正确的沙箱

### 4.1 从 Python 字符串到进程启动请求

看 [`Commands.run()` 和 `_start()`](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/sandbox_sync/commands/command.py#L397-L477)。SDK 先调用 [`shell_command()`](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/sandbox/commands/main.py#L44-L62)，默认把命令交给 Bash。`-l` 表示按登录 Shell 启动，`-c` 表示把下一个参数当作命令字符串执行。

下面用简化的 Python 代码还原这一步，省略鉴权、版本判断和异常处理。

```python
# 源码逻辑示意，依赖 SDK 内部类型
executable, args = shell_command(None, "python3 -u /tmp/job.py")
config = ProcessConfig(cmd=executable, args=args)
events = rpc.start(StartRequest(process=config, stdin=False))
```

把请求消息展开，就能看到远端需要的参数。`cmd` 是可执行文件，`args` 是传给它的参数。还可以用 `cwd` 指定工作目录、用 `envs` 设置本次命令的环境变量。

```json
{
  "process": {
    "cmd": "/bin/bash",
    "args": ["-l", "-c", "python3 -u /tmp/job.py"]
  },
  "stdin": false
}
```

这里的 `-u` 属于内层 `python3`。Bash 收到完整的命令字符串后再解析它。因此，若命令中有来自外部的文件名或文本，要考虑 Shell 引号和展开规则。示例把脚本作为文件上传，让命令字符串保持固定。

### 4.2 为什么每个沙箱都能用 49983 端口

不同沙箱有各自的网络环境。同一个端口号可以反复使用，代理需要同时知道**哪台沙箱**和**沙箱里的哪个服务**。以官方共享域名为例，请求头的关键部分如下。

```http
POST /process.Process/Start HTTP/1.1
Host: sandbox.e2b.app
Content-Type: application/connect+json
Connect-Protocol-Version: 1
E2b-Sandbox-Id: <创建时返回的 sandboxID>
E2b-Sandbox-Port: 49983
X-Access-Token: <创建时返回的 envdAccessToken>
```

- `E2b-Sandbox-Id` 指定目标实例。入口代理 `client-proxy` 根据路由记录找到承载它的节点。
- `E2b-Sandbox-Port` 指定实例内的服务。节点代理把这次请求转给对应沙箱的 `envd`。SDK 通过 HTTPS 访问公网入口，开发机无须直连虚拟机的 49983 端口。
- `X-Access-Token` 携带沙箱访问凭证。项目 API Key 留给控制面使用。实例 ID 负责寻址，不能代替访问凭证。

[代理实现说明](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/docs/ARCHITECTURE.md#L952-L969)和 [SDK 地址选择逻辑](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/connection_config.py#L343-L387)还给出了另一种形式，即用 `<port>-<sandboxID>.<domain>` 标识目标。如果在日志中看到这种域名，仍可以从中读出同样的两项路由信息。

### 4.3 为什么只发一条请求就能收到多条消息

RPC 是远程过程调用。这里把“启动进程”视为一次远程函数调用。打开 [`process.proto`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/spec/process/process.proto#L5-L21)，重点看下面两条方法声明。

```protobuf
rpc Start(StartRequest) returns (stream StartResponse);
rpc Connect(ConnectRequest) returns (stream ConnectResponse);
```

`Start` 启动一个进程，`Connect` 订阅已有进程。返回类型里的 `stream` 表明服务端能在同一次调用中连续返回多条响应。客户端无需每隔一秒查询日志。

这里有三层约定，分别解决不同问题。

| 层次 | 负责什么 | 本例 |
|---|---|---|
| Protobuf 定义 | 消息有哪些字段、值是什么类型 | `ProcessConfig`、`StartRequest`、`ProcessEvent` |
| 消息编码 | 每条消息怎样变为字节 | [这个版本的 Python 客户端](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/envd/client_sync/__init__.py#L56-L90)选用 JSON 编码 |
| Connect 流式传输 | 一条消息在哪里结束，下一条从哪里开始 | 每条消息前有标志位和长度，结束时还有终止帧 |

上面的 JSON 是**解码后的消息内容**。在 `application/connect+json` 模式下，一条未压缩的普通消息由 1 字节标志位 `0`、4 字节大端长度和指定长度的 UTF-8 JSON 组成。“大端”表示高位字节先放，长度按字节计算。响应也按帧读取，流末尾用标志位 `2` 标记终止帧。

这解释了两个常见现象。直接把 JSON 文本发给 `Start` 会少掉帧头。把响应交给按行读取 `data:` 的 SSE 客户端也会读错边界。想亲手解码，可以看[官方 Start 示例](https://docs.e2b.dev/api-reference/process/start)和 [Connect 流式协议](https://connectrpc.com/docs/protocol/#streaming-rpcs)。

## 5. 深入 envd，谁在另一端执行命令

`envd` 是运行在沙箱内部的 Go 守护进程。在 [`main.go`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/main.go#L218-L256) 里，文件服务和进程服务被挂到同一个 HTTP 路由器上。[进程服务的注册函数](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/service.go#L136-L145)调用生成的 `NewProcessHandler`。请求到达 `/process.Process/Start` 后，最终进入 `Service.Start` 和 `handleStart`。

到这里，网络请求第一次和 Linux 进程发生了直接联系。

### 5.1 一条命令配一个 Handler

[`handleStart`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/start.go#L23-L85) 先取得执行用户，读取超时设置，再用 `handler.New` 创建本次命令的处理对象。这个对象保存要启动的命令、管道、PID 和事件通道。`envd` 可以常驻，同一个沙箱里的多条命令各有自己的处理对象。

[`handler.New`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/handler.go#L184-L257) 会解析工作目录，确认路径存在，并合并用户环境、沙箱默认环境和本次请求指定的环境变量。若 `cwd` 指向不存在的目录，启动过程可以在获得 PID 之前就失败。

普通命令随后按下面的顺序启动。图里省略了失败清理分支。

```mermaid
flowchart TD
    A["handleStart 读取用户与超时"] --> B["handler.New 准备命令和管道"]
    B --> C["订阅 DataEvent 和 EndEvent"]
    C --> D["proc.Start 启动子进程"]
    D --> E["按 PID 登记进程"]
    E --> F["发送 start 事件"]
    E --> G["另一个协程调用 proc.Wait"]
    F --> H["发送输出，空闲时可发送心跳"]
    H --> I["数据通道关闭后取出退出事件"]
    G -->|"提供退出信息"| I
    I --> J["发送进程结束事件"]
```

读 Go 源码时，先认识两个词。**goroutine（协程）** 是可以独立执行一段代码的轻量任务。**channel（通道）** 让一个协程把消息交给另一个协程。这里负责读取管道的协程只管生产事件，负责发送的协程再把它们写入同一条 RPC 响应流。

还有个容易看错的函数名。下面两行摘自 `handleStart`。

```go
data, dataCancel := proc.DataEvent.Fork()
end, endCancel := proc.EndEvent.Fork()
```

这里的 [`Fork()`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/multiplex.go#L101-L132) 是给当前 RPC 新建一个订阅通道，返回值分别是接收事件的通道和取消订阅的函数。它与 Linux 创建子进程的 `fork()` 系统调用没有关系。真正启动普通命令的是后面的 `proc.Start()`。

有两处顺序值得留意。第一，普通命令在启动前就已订阅输出。即使 `echo` 一启动就写完并退出，接收方也已经准备好了。第二，[发送协程](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/start.go#L87-L174)会先等 `start`，再消费数据通道。即使读取协程已经拿到首批字节，客户端正常收到的第一条进程事件仍然带着 PID。

### 5.2 两条 Linux 管道如何接住输出

Linux 进程通常会用到三个文件描述符。`0` 对应标准输入，`1` 对应标准输出，`2` 对应标准错误。平时在终端执行脚本，输出会显示在终端里。远程执行时，`envd` 把子进程的 `1` 和 `2` 分别接到两条管道的写端，自己保留读端。

```mermaid
flowchart TD
    subgraph Child["沙箱内的命令"]
        A["print 写正常结果"] --> B["fd 1 · stdout"]
        C["print 写跳过提示"] --> D["fd 2 · stderr"]
    end
    B --> P["标准输出管道"]
    D --> Q["标准错误管道"]
    subgraph Daemon["envd 进程"]
        P --> R["协程读取 stdout"]
        Q --> T["协程读取 stderr"]
        R -->|"标记为 stdout"| U["DataEvent 分发"]
        T -->|"标记为 stderr"| U
        U --> V["当前 RPC 的发送协程"]
    end
```

把 [`newChildPipes`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/handler.go#L691-L733) 和[管道绑定](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/handler.go#L323-L350)放在一起，关键操作可简化成这几行 Go 代码。这里省略了错误处理和资源释放。

```go
// 原理示意。每个 os.Pipe() 依次返回读端、写端和错误。
stdoutR, stdoutW, _ := os.Pipe()
stderrR, stderrW, _ := os.Pipe()
cmd.Stdout = stdoutW
cmd.Stderr = stderrW
// envd 的两个读取协程分别持有 stdoutR 和 stderrR。
```

`print("start")` 写入第一条管道。`print("skip: bad", file=sys.stderr)` 写入第二条。上层回调之所以能区分它们，是因为从子进程开始，这两路数据就保持独立。

**为什么要同时读两条管道？** 管道容量有限。如果父进程先读完 stdout 才去读 stderr，子进程有可能先把 stderr 填满，阻塞在下一次写入。此时父进程还在等 stdout 结束，双方就可能一直等下去。两个读取协程让两路输出都能持续被取走。

### 5.3 从字节到事件，为什么回调不一定收到完整的一行

[两个读取循环](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/handler.go#L350-L433)每次从对应管道读取一块字节。以 stdout 为例，当读取到 `n > 0` 个字节且存在订阅者时，处理逻辑可简写为下面这样。

```go
// 原理示意。publishStdout 代表封装事件并写入分发通道的步骤。
n, err := stdout.Read(buf)
if n > 0 && outMultiplex.HasSubscribers() {
    data := slices.Clone(buf[:n])
    publishStdout(data)
}
// 处理完本次读出的字节，再判断 err 或 EOF。
```

为什么要复制？因为下一次 `Read` 会复用同一块缓冲区，而发送协程可能还没消费上一次的内容。复制后，排队等待发送的数据不会被下一次读取覆盖。

这份实现为每路读取准备了 32 KiB 缓冲区。它是一次读取的容量上限，读取不必等到装满。Linux [管道](https://man7.org/linux/man-pages/man7/pipe.7.html)传递的是字节流，没有“这是一次 `print`”这样的边界。

因此，一次回调可能带来两行，也可能只带来半行。两条管道的读取又彼此独立，紧挨着写出的 stdout 和 stderr 也可能以不同顺序到达。按行解析日志时，应分别维护两路缓冲区，遇到换行才交付完整行，结束后再处理余下的内容。

### 5.4 为什么必须关闭写端

[`Handler.Start`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/handler.go#L536-L558) 调用 `cmd.Start` 启动普通进程，随后执行 `closeChildIO()`。子进程还在运行，为什么现在就要关文件？

因为子进程已经继承了写端，`envd` 手里还留着自己的副本。只要任意进程仍持有某条管道的写端，读端在读完现有数据后就还不能认定数据彻底结束。即使脚本退出了，多留一个写端也可能让读取协程一直等不到 EOF。

正常退出时，两个读取协程结束，`outWg.Wait()` 返回，数据源关闭。[`Handler.Wait`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/handler.go#L627-L675) 在输出完成或被取消后调用 `cmd.Wait()` 回收子进程，取得退出状态并发布 `end` 事件。[发送端](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/start.go#L131-L174)先读完数据通道，再取出退出事件发送。这样，已经进入分发通道的最后一段输出能排在退出信息前面。

> **这里有两个不同的 Wait。** 沙箱里的 Go `cmd.Wait()` 负责回收本地子进程。开发机上的 Python `CommandHandle.wait()` 负责读取远程事件并得到结果。它们运行在不同机器上，中间靠响应流联系。

如果改用 PTY，进程连接到伪终端，`envd` 从终端主端读取 `pty` 数据。它适合交互式 Shell 和需要终端控制的程序。要单独分析 stdout 和 stderr，应像本文一样使用普通命令模式。

## 6. 一行日志怎样变成 Python 回调

现在沿着返回方向看。先把网络代理合并成一个转发环节，图中的响应都经由它原路返回。时间线从 `commands.run()` 开始，此时沙箱已创建好，脚本也已上传。

```mermaid
sequenceDiagram
    participant A as Agent
    participant S as Python SDK
    participant E as envd
    participant P as 远端命令
    A->>S: run，传入两个回调
    S->>E: Process.Start
    E->>P: 启动，连接两条管道
    E-->>S: start，携带 PID
    S->>S: 构造句柄，开始 wait
    P-->>E: stdout 写入 start
    E-->>S: data，来源为 stdout
    S-->>A: on_stdout 收到 start
    P-->>E: stderr 写入 skip 提示
    E-->>S: data，来源为 stderr
    S-->>A: on_stderr 收到 skip 提示
    P->>P: 写入 result.txt
    P-->>E: stdout 写入 sum=42
    E-->>S: data，来源为 stdout
    S-->>A: on_stdout 收到 sum=42
    P-->>E: 退出，管道到达 EOF
    E-->>S: end，退出码为 0
    E-->>S: Connect 流正常结束
    S-->>A: run 返回 CommandResult
```

注意图中两个同名的 `start`。第一个是 `envd` 告知 SDK “进程已经启动”的事件。第二个是示例脚本自己打印的五个字母，属于 stdout 数据。删掉第一条 `print`，启动事件仍然存在。

### 6.1 进程事件如何编码

在 [`ProcessEvent` 的定义](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/spec/process/process.proto#L69-L105)中，`oneof` 表示一条事件在这些类别里至多选择一种。

| 进程事件 | 主要内容 | SDK 用它做什么 |
|---|---|---|
| `start` | `pid` | 建立命令句柄 |
| `data` | `stdout`、`stderr` 或 `pty` 三者之一的字节 | 解码并交给对应回调 |
| `keepalive` | 心跳 | 维持空闲连接，不产生用户日志 |
| `end` | 退出码、退出状态、可选的错误信息 | 构造执行结果 |

拿第一行 `start\n` 举例。它在 Protobuf 中是 `bytes`。用 [ProtoJSON](https://protobuf.dev/programming-guides/json/) 表达时，字节字段用 Base64 编码。去掉 Connect 帧头后，一条包含完整首行的消息可以长这样。

```json
{"event":{"data":{"stdout":"c3RhcnQK"}}}
```

SDK 先按消息类型还原字节，再把字节解码为文本。回调拿到的是 `"start\n"`，无须自己处理 Base64。若一个中文字符的 UTF-8 字节恰好跨了两条消息，该怎么办？[`CommandHandle`](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/sandbox_sync/commands/command_handle.py#L54-L146) 为 stdout 和 stderr 各维护一个增量解码器。第一块结尾不完整的字节可以留到下一块继续解码。

### 6.2 为什么同步调用也能实时输出

答案就在 [`_create_handle()`](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/sandbox_sync/commands/command.py#L542-L566) 和 [`wait()`](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/sandbox_sync/commands/command_handle.py#L171-L217) 这两个函数中。

`_create_handle()` 先从事件迭代器取出启动事件，提取 PID，再把**同一个迭代器的剩余部分**保存在 `CommandHandle` 里。接下来的行为由 `background` 决定。

```mermaid
flowchart TD
    A["收到 start 和 PID"] --> B["创建 CommandHandle"]
    B --> C{"background 是否为 True"}
    C -->|"是"| D["先把句柄交给调用者"]
    C -->|"否"| E["SDK 立即调用 wait"]
    D -->|"调用者随后执行 wait"| F["逐条读取剩余事件"]
    E --> F
    F --> G{"收到什么"}
    G -->|"data"| H["解码并调用输出回调"]
    H --> F
    G -->|"keepalive"| F
    G -->|"end"| I["记录结果，继续确认流正常结束"]
    I --> J{"退出码为 0 吗"}
    J -->|"是"| K["返回 CommandResult"]
    J -->|"否"| L["抛出 CommandExitException"]
```

图中画的是能正常收齐事件的路径。前台执行时，`wait()` 在循环中拿到一块文本就调用一次回调。**同步只意味着调用方要等最终结果，等待期间照样可以处理消息。** 因为回调在读取循环里执行，回调本身如果很慢，也会拖延下一块数据的处理。

想先拿到 PID，可以在第 1 节中用下面的代码替换原来的 `result = sbx.commands.run(...)`，保留它在 `try` 中的缩进。

```python
handle = sbx.commands.run(
    "python3 -u /tmp/job.py",
    background=True,
    timeout=15,
)
print("pid =", handle.pid)
result = handle.wait(
    on_stdout=lambda chunk: show("stdout", chunk),
    on_stderr=lambda chunk: show("stderr", chunk),
)
```

后台模式让调用方自己决定何时等待。在这份同步 SDK 中，要持续处理输出，就需要消费句柄里的事件，例如调用上面的 `wait()`。长任务若只需转发日志，可在 `run()` 中加 `retain_output=False`。回调仍会执行，最终 `result.stdout` 和 `result.stderr` 为 `None`，避免在本机保存完整输出。

### 6.3 为何 HTTP 200 仍可能失败

需要分清三个不同层次的信号。

| 信号 | 可以确认什么 | 还要看什么 |
|---|---|---|
| HTTP 200 | 服务端已经开始返回流式响应 | 后续仍可能出现 RPC 错误 |
| 进程的 `end` 事件 | 拿到了进程的退出状态 | 退出码是否符合预期，流是否完整结束 |
| Connect 终止帧 | RPC 流以何种状态结束 | 即使 RPC 正常，命令本身仍可能失败 |

例如，在脚本末尾加上 `sys.exit(7)`。此时 `sum=42` 可能已经被打印，文件也已生成，RPC 也可以正常结束，但 Python SDK 的 `wait()` 仍会抛出 `CommandExitException`，其中 `exit_code` 为 `7`。

反过来，如果接收中途断线，没有读到 `end`，客户端就缺少可靠的退出状态。即使最后一条日志看上去像“任务完成”，也无法据此宣布成功。官方 [Start 接口](https://docs.e2b.dev/api-reference/process/start)还给出了 HTTP 200 中包含终止错误的例子。

## 7. 本地实验，日志为什么攒到最后才出现

假设已经传入 `on_stdout`，运行中却只看到 `skip: bad`。两秒后，`start` 和 `sum=42` 一起出现。除了网络问题，还有一个更容易验证的解释。

**远端 Python 可能一直把 stdout 留在自己的缓冲区里。** 程序连到终端时，stdout 通常按行缓冲。连到管道时，stdout 通常按块缓冲。即使字符串带换行，字节也可能尚未写进管道，`envd` 自然读不到它们。具体行为见 [Python 标准流说明](https://docs.python.org/3/library/sys.html#sys.stdout)。

可以先做一个只用 Python 标准库的实验。父进程通过管道读取子进程的 stdout，比较加不加 `-u` 的区别。运行时请保持环境变量 `PYTHONUNBUFFERED` 未设置。

```python
import subprocess
import sys
import time

source = 'import time; print("start"); time.sleep(2); print("done")'

for flags in ([], ["-u"]):
    start = time.monotonic()
    with subprocess.Popen(
        [sys.executable, *flags, "-c", source],
        stdout=subprocess.PIPE,
        text=True,
    ) as child:
        for line in child.stdout:
            dt = time.monotonic() - start
            print(f"{flags!s:7} {dt:.2f}s {line.rstrip()}", flush=True)
```

在默认缓冲下，两行通常都在约两秒时出现。加上 `-u`，第一行会几乎立刻出现。这个实验刻意按行读取，便于看时间差。`envd` 的实现按字节块读取，两者的分块方式不同。

再把第 1 节里的完整 `job.py` 放到本地 Linux 子进程中，用两条管道分别捕获输出。下面是一次实际测量，计时从启动 Bash 前开始，测量范围只包含本机进程和管道。

| 启动方式 | 第一次读到 stdout | 第一次读到 stderr | 结束时的结果 |
|---|---|---|---|
| `python3 -u job.py` | 0.069 秒，`start` | 1.070 秒，`skip: bad` | 2.071 秒读到 `sum=42`，退出码 0 |
| `python3 job.py` | 2.066 秒，`start` 和 `sum=42` 一起出现 | 1.066 秒，`skip: bad` | 文件内容同为 42，退出码 0 |

程序中 `print("start")` 明明写在最前面，第二次实验却先读到了警告。两次执行的代码逻辑完全相同，改变的是写入管道的时机。这也是排查日志延迟时，先确认程序是否刷新输出的原因。

### 从现象定位到具体环节

| 观察到的现象 | 优先做的检查 |
|---|---|
| `create()` 就失败 | 查项目凭证、模板、资源配额和控制面返回的错误。此时还没开始执行脚本 |
| 创建成功，但写文件和执行命令都失败 | 核对数据面域名、目标实例、访问凭证和 `envd` 就绪状态 |
| 文件读写正常，启动命令没有拿到 PID | 查执行用户、工作目录、Shell，以及代理是否支持 Connect 流式请求 |
| stderr 很快到达，stdout 总在最后出现 | 先用 `python3 -u` 或远端 `print(..., flush=True)` 做对照 |
| 两路输出都延迟 | 在 SDK 回调入口打时间戳，检查响应代理是否缓冲、回调是否阻塞、界面是否批量刷新 |
| 已经看到最后一行，命令却没结束 | 查进程是否仍在运行，或有没有后代进程继承管道写端，导致读端等不到 EOF |

## 8. 断线之后，应该重新连接谁

现在假设网络在第 1 秒中断。重新创建一个沙箱、重新执行脚本、重新订阅原进程，分别会发生什么？

| 调用 | 对象 | 含义 |
|---|---|---|
| `Sandbox.create()` | 新沙箱 | 从模板再创建一个实例 |
| `Sandbox.connect(sandbox_id)` | 已有沙箱 | 重新获得该实例的访问句柄，按平台能力恢复已暂停的实例 |
| `sbx.commands.run(cmd)` | 新进程 | 在目标沙箱里再执行一次命令 |
| `sbx.commands.connect(pid)` | 已有进程 | 在这个沙箱内重新订阅对应进程的事件 |

[`handleStart`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/start.go#L34-L44) 为进程单独创建了执行上下文。网络连接断开时，远端命令有可能继续运行。命令自己的超时和沙箱的生命周期仍然有效。示例中的 `timeout=15` 约束这次命令，`timeout=300` 约束整个环境。第 1 节的演示会在 `finally` 里销毁沙箱。要做重连实验，需让沙箱保持运行，保存实例 ID 和命令 PID，等实验结束后再销毁。

重连还有一个限制。[事件分发代码](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/multiplex.go#L53-L85)把新事件交给当前订阅者。[`Process.Connect`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/connect.go) 有机会返回最近结束进程的退出状态，但这不意味着平台保存了断线期间的全部日志。需要完整记录时，应在执行端保存日志或写到持久存储。会产生外部副作用的任务，重试前还应先核对原任务的状态。

对自研 Kubernetes 沙箱平台来说，这也是验收 E2B 兼容性时很实用的一组测试。除了确认能创建 Pod，还要验证一次命令能否及时返回首段输出、能否区分两路日志、非零退出码如何上报，以及重连后是否仍是原进程。仅恢复工作目录不能让原来的 PID 和内存状态一起回来。可以对照 [E2B 的暂停与恢复说明](https://docs.e2b.dev/sandbox/persistence)理解两种恢复方式。

## 9. 回到开头的那行日志

现在可以从任意一段输出反向追踪它的来源。页面上的 `start` 来自 Python 回调，回调拿到的是 SDK 解码后的 `data.stdout`，事件里的字节来自 `envd` 读取的管道，管道的另一端连着远端程序的文件描述符 `1`。

**控制面先让执行环境可用，数据面把请求送进这个环境，`envd` 把进程的输出和退出状态变成事件，SDK 边消费事件边等待最终结果。** 理解这条路径，就能分别判断环境是否就绪、命令是否启动、日志是否流动，以及任务是否真的成功。

### 继续读源码

建议按下面的顺序打开源码。每次只追一个问题，先跳过版本兼容和异常清理分支。

| 问题 | 源码入口 |
|---|---|
| SDK 在何处选择前台或后台运行？ | [`Commands.run`](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/sandbox_sync/commands/command.py#L397-L441) |
| 客户端和服务端如何约定事件？ | [`process.proto`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/spec/process/process.proto#L69-L105) |
| 为什么第一个返回的是 PID？ | [`Service.handleStart`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/start.go#L75-L224) |
| 两路输出如何被读取和分发？ | [`handler.New`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/handler.go#L323-L433) 与 [`MultiplexedChannel.run`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/multiplex.go#L53-L85) |
| 哪一步读取退出码，哪一步抛出异常？ | [Go 的 `Handler.Wait`](https://github.com/e2b-dev/runtime/blob/304090c7c45ed3076af8276a95a363ced9c078e5/packages/envd/internal/services/process/handler/handler.go#L627-L675) 与 [Python 的 `CommandHandle.wait`](https://github.com/e2b-dev/E2B/blob/3740c6686fa2710fba329972d697659077358537/packages/python-sdk/e2b/sandbox_sync/commands/command_handle.py#L171-L217) |
