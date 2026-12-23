---
layout: post
title: "从一次代码执行看懂 Agent 沙箱的三种架构"
date: 2026-12-23 15:20:01
categories: [AI Infra]
tags: [Agent, Kubernetes, gVisor, Kata Containers, Firecracker, Rollout]
mermaid: true
description: "为什么模型用 GPU，执行代码的沙箱却只要 CPU？沿着一次工具调用，拆解 Agent Sandbox、AgentENV 与 OpenSandbox / Fast Sandbox 的隔离、调度和快照机制。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---

# 从一次代码执行看懂 Agent 沙箱的三种架构

假设一个编程 Agent 要修复一个 Python 函数。模型先写出补丁，测试报错。模型读完错误信息，改了两行代码，测试终于通过。现在把同一道题交给模型独立尝试 100 次。

这时有三个很实际的问题。100 份代码放在哪儿，才能互不覆盖？每次都要等 Kubernetes 新建一个 Pod 吗？训练大模型明明用了 GPU，为什么执行这 100 次尝试的沙箱可以全用 CPU？

**先看一次尝试需要在哪儿做哪些计算，再决定用什么隔离它、如何批量创建它。** 先用 E2B 看懂一条命令的执行过程，再比较三种组织环境的方式。Agent Sandbox 管理独立 Pod，AgentENV 直接调度轻量虚拟机，OpenSandbox 则能在常规容器和 Fast Sandbox 的虚拟机后端之间分配请求。

| 读这篇文章时可以带着的问题 | 负责回答它的技术 |
|---|---|
| 谁在沙箱里启动命令、返回结果？ | E2B 的 `envd`、OpenSandbox 的 `execd` |
| 谁处理程序的系统调用，隔离边界在哪儿？ | runc、gVisor、Kata Containers、Firecracker |
| 来了 100 个请求，谁把它们放到机器上？ | Agent Sandbox、AgentENV、OpenSandbox 与 Fast Sandbox |
| 想让第二次尝试更快，可以复用什么？ | 预热池、虚拟机快照、按需加载、写时复制 |

## 01　一次 rollout 到底在哪儿运行

在强化学习中，策略根据观察选择动作，环境执行动作并返回新的观察，直到任务结束。**采集这段交互轨迹的过程叫一次 rollout**。一条轨迹可以包含多次模型推理和多次工具调用。

在一些大模型训练框架里，负责生成 token 的进程也叫 `rollout worker`。这个进程如果加载了大模型，通常需要 GPU。下文的“CPU rollout 沙箱”特指**轨迹中负责执行工具或推进环境的那一部分**。两处用词相同，资源需求却可能完全不同。

### 让模型修一个有边界条件的函数

题目要求实现 `clamp(x, lo, hi)`，把数字限制在给定区间内。输入 12，范围是 0 到 10，正确答案应该是 10。先假设模型在独立的 GPU 服务上，Agent 控制程序负责在模型和 CPU 沙箱之间传递消息。

```mermaid
sequenceDiagram
    participant A as Agent 控制程序
    participant M as GPU 推理服务
    participant S as CPU 沙箱
    A->>M: 提交题目和初始代码
    M-->>A: 动作一，写入第一版函数
    A->>S: 写文件并执行测试
    S-->>A: 预期 10，实际得到 12
    A->>M: 发回失败用例
    M-->>A: 动作二，补上上界判断
    A->>S: 更新同一文件，再跑测试
    S-->>A: 测试通过
    A->>A: 保存轨迹和最终得分
```

*图 1　一次 rollout 里有两次模型生成。测试进程只需要 Python 和 CPU，模型权重没有进入沙箱。*

这类分工在 [verl 的 Agentic RL 架构](https://verl.readthedocs.io/en/latest/start/agentic_rl.html)中就能看到。模型服务可以把多条轨迹的生成请求合并处理。轨迹 A 等测试结果时，模型服务还可以为轨迹 B 生成下一步动作。100 个并发环境可以共享一个推理集群，无须为每个环境单独放一份模型。

把刚才的**环境部分**抽出来，只用 Python 标准库就能复现。以下两个候选函数是手写的，用来模拟模型先后两次给出的答案。

```python
def first_try(x, lo, hi):
    return max(lo, x)

def second_try(x, lo, hi):
    return min(hi, max(lo, x))

def check(fn):
    cases = [(-2, 0), (4, 4), (12, 10)]
    for x, expected in cases:
        got = fn(x, 0, 10)
        if got != expected:
            return f"x={x}, expected={expected}, got={got}"
    return "passed"

for candidate in (first_try, second_try):
    print(check(candidate))
```

运行结果如下。

```text
x=12, expected=10, got=12
passed
```

这里没有模型推理、CUDA 或图形渲染。Firecracker 提供一台有虚拟 CPU、内存、磁盘和网络的轻量虚拟机，里面的 Linux 和 Python 就足以执行这段测试。**换成其他能提供相同环境的后端也可以。** 选择 Firecracker 的理由是需要独立内核、快速复制环境和批量回收。如果沙箱里的测试直接调用了 ˋtorch.cudaˋ，普通 CPU 微虚拟机就无法满足要求。

控制程序可以把失败信息当作下一轮观察，再把最终测试是否通过转换成奖励，例如失败记 0、通过记 1。收集这条轨迹和用它更新模型参数是两道可独立执行的工序。

真实评测还要防止候选代码篡改评分逻辑。上面的同进程示例只演示反馈过程。评测平台可以在受控环境中保管隐藏用例和最终判分逻辑，把候选程序的输出当作待验证数据。

### 为什么机器人 rollout 还得用 GPU

把动作从“写代码”换成“让机械臂移动 5 厘米”。如果下一次观察是一张相机图像，仿真器需要更新物体位置，再从相机视角渲染新画面。这个计算发生在环境侧。即使模型部署在另一台机器上，运行 Isaac 渲染的环境仍然要访问 GPU。

| 执行位置 | 代码修复 rollout | 带视觉的机器人 rollout |
|---|---|---|
| 策略模型 | 在外部生成补丁，通常用 GPU | 在外部生成机器人动作，通常用 GPU |
| 沙箱环境 | 写文件、跑普通单测，CPU 足够 | 执行指定的 Vulkan / RTX 渲染，需要图形能力 |
| 评分环节 | 检验输出，CPU 可完成 | 按场景状态判定成功，或调用额外模型 |
| 训练环节 | 收集轨迹后，训练进程更新参数 | 同样可以由独立的训练进程更新参数 |

> 可以做个回放试验。把模型服务暂时移出流程，只回放已经录好的动作，沙箱还能在纯 CPU 上产生下一次观察吗？普通单测可以。需要 GPU 渲染的相机环境、CUDA 算子测试或在沙箱内加载大模型的任务，就得重新评估 GPU 需求。

无窗口运行（headless）只说明不需要显示器。只要机器人依赖摄像头画面，仍要生成图像。反过来，只有关节角、坐标等状态量的环境可能跳过渲染，具体还取决于物理引擎的计算后端。[NVIDIA 对仿真时间与渲染的说明](https://docs.nvidia.com/learning/physical-ai/getting-started-with-isaac-sim/latest/robot-simulation-fundamentals/02-simulating-behavior-and-time.html)把这两件事分得很清楚。

## 02　隔离边界在哪里

沙箱是一份受到约束的执行环境。它给程序提供文件、进程、资源和网络视图，同时限制程序能影响的范围。理解 Linux 上的几种方案，可以从同一行 Python 入手。

```python
with open("/workspace/answer.py", "r") as f:
    source = f.read()
```

Python 需要通过 `openat`、`read` 等系统调用请求操作系统提供服务。三种执行方式的关键区别在于，**谁先处理这些系统调用**。

```mermaid
flowchart TD
    A["应用打开文件"] --> R["普通容器"]
    A --> G["gVisor 沙箱"]
    A --> K["Kata 虚拟机内容器"]
    R --> H["宿主机 Linux 内核"]
    G --> S["Sentry 用户态内核"]
    K --> L["Guest Linux 内核"]
    S --> F["受控文件访问"]
    L --> V["需要磁盘时访问虚拟设备"]
```

*图 2　从系统调用看隔离边界。图中只画到各自的处理层和部分 I/O 路径，三种方式最终都需要宿主机资源。*

**普通容器。** runc 在启动时配置命名空间（Namespace）、资源控制组（cgroup）等机制。命名空间决定进程能看到什么，cgroup 限制和统计资源使用。启动以后，业务进程直接使用宿主机内核，runc 不会逐次转发系统调用。

**gVisor。** `runsc` 负责启动沙箱，Sentry 在用户态实现大量 Linux 系统调用语义。读取真实文件时，它可以通过 Gofer 文件代理，或通过 Directfs 使用授权目录的文件描述符访问文件。默认的 Systrap 方式不需要硬件虚拟化。gVisor 也能用 KVM 辅助隔离，此时仍由 Sentry 提供系统调用语义。评估它时要实测依赖安装、Git 操作、大量小文件访问和特殊系统调用。

**Kata Containers。** Kubernetes 中典型的 Kata 配置会为一个 Pod 建一台轻量虚拟机。虚拟机内部的 Linux 内核称为 Guest Kernel，`kata-agent` 在里面管理容器。一次 `getpid()` 或命中页缓存的读取可以在 Guest 内完成。只有某些 I/O 等操作需要跨过虚拟化边界。同一 Pod 的多个容器通常共享这一台 VM，因此互不信任的任务应分到不同隔离单元。

**Firecracker。** 它和 QEMU 同属虚拟机监控器（VMM），在常见 Linux 部署中借助 KVM 运行虚拟机。Firecracker 精简了虚拟设备，适合大量小型虚拟机。Kata 可以选择它作为虚拟化后端，E2B 等平台也可以直接管理它。

```mermaid
flowchart TD
    C["containerd"] --> G["gVisor · runsc"]
    C --> K["Kata Shim"]
    G --> S["Sentry"]
    K --> Q["QEMU"]
    K --> F["Firecracker"]
    E["E2B 节点管理服务"] --> F
    Q --> V["Linux KVM"]
    F --> V
```

*图 3　箭头表示管理或使用关系。Kata 和 gVisor 是容器运行时选项，Firecracker 和 QEMU 是虚拟化后端选项。这里省略了 gVisor 可选的 KVM 路径。*

要继续深挖，可以对照 [gVisor 的系统调用模型](https://gvisor.dev/docs/)、[文件访问机制](https://gvisor.dev/docs/user_guide/filesystem/)、[Kata 虚拟化架构](https://github.com/kata-containers/kata-containers/blob/main/docs/design/virtualization.md)和 [Firecracker 的设备设计](https://firecracker-microvm.github.io/)。

## 03　E2B 如何把一台虚拟机变成可调用的沙箱

虚拟机启动后，Agent 还需要找到它、写入代码、启动进程并收回输出。用 E2B 的 Python SDK 写一个最小例子，就能看到这两类请求。

```python
from e2b import Sandbox

with Sandbox.create() as box:
    box.files.write("/tmp/answer.py", "print(min(10, max(0, 12)))")
    result = box.commands.run("python3 /tmp/answer.py")
    print(result.stdout.strip())  # 10
```

这个例子需要安装 `e2b`、配置 `E2B_API_KEY`，且沙箱模板中要有 Python 3。它会创建远程资源，可能产生费用。离线理解流程只需要运行第 1 节的本地示例。

```mermaid
flowchart TD
    SDK["Agent 里的 SDK"] -->|"创建、暂停、销毁"| API["控制面 API"]
    API --> O["节点 Orchestrator"]
    O -->|"恢复快照"| VM["Firecracker MicroVM"]
    T["模板与快照存储"] --> O
    SDK -->|"写文件、执行命令"| P["入口与节点代理"]
    P --> D["虚拟机内的 envd"]
    VM -->|"运行"| D
    D --> W["Python 子进程"]
```

*图 4　E2B 的两条请求路径。控制面安排环境，数据面负责实际的文件、命令和输出。*

`Sandbox.create()` 让控制面选择节点，由节点上的 Orchestrator 配置网络、磁盘和虚拟机。`commands.run()` 则通过代理找到虚拟机中的 `envd`，由它启动进程并收集标准输出、标准错误和退出码。大量日志无须经过负责调度的 API。

同一沙箱里的两次 `commands.run("python3 ...")` 能看到同一个文件，却通常启动两个不同的解释器。第一次的 Python 变量不会自动出现在第二次。需要复用变量时，可以使用 [E2B Code Interpreter](https://docs.e2b.dev/) 中的同一个解释器上下文。

[E2B Runtime](https://github.com/e2b-dev/runtime) 还把已经启动的虚拟机保存成模板。恢复时，部分内存页可以等首次访问触发缺页后，再通过 Linux 的 `userfaultfd` 通知用户态处理程序补回。这样可以较早地接收第一条命令，随后访问冷数据时仍可能等待 I/O。


## 04　用 Agent Sandbox 管理独立工作区

现在把视角从一台虚拟机拉到一个集群。[Kubernetes SIG Apps 的 Agent Sandbox](https://github.com/kubernetes-sigs/agent-sandbox) 用一个 Kubernetes 自定义资源描述一个独立、有稳定身份的工作区。它适合解决“用户明天再来，还能找到昨天的目录吗”这类问题。

Kubernetes 里的 **Pod** 是一起调度的一组容器。**CRD** 让你能定义新的资源类型，**控制器**则持续检查实际状态，根据需要创建或修复资源。比如你声明“我要一个沙箱”，控制器会维护相应的 Pod，并按配置接入网络和存储。

```mermaid
flowchart TD
    U["平台提交 Sandbox"] --> A["Kubernetes API"]
    A --> C["Sandbox 控制器"]
    C --> P["一个工作区 Pod"]
    C --> N["稳定的网络身份"]
    C --> V["可选持久卷 PVC"]
    P -->|"RuntimeClass"| R["Kata 或 gVisor"]
    V --> D["工作目录数据"]
```

*图 5　一个运行中的 Sandbox 通常对应一个 Pod。隔离由集群已配置的运行时提供，存储由卷系统负责。*

如果工作区挂载了持久卷，Pod 重建后可以重新读到 `/workspace/answer.py`。至于 Python 进程当时的局部变量，单靠重新挂载磁盘无法找回。稳定的服务名称也不保证旧的 TCP 连接继续存活。

### 预热池怎样缩短等待时间

[预热池扩展](https://agent-sandbox.sigs.k8s.io/docs/use-cases/examples/warmpool-quickstart/)围绕四个对象工作。

| 对象 | 可以把它理解成 | 例子 |
|---|---|---|
| `SandboxTemplate` | 一份环境配置 | Python 3.12、测试工具、运行时与资源限制 |
| `SandboxWarmPool` | 提前准备的空闲实例集合 | 维持 20 个可用的 Python 环境 |
| `SandboxClaim` | 一次申请 | 申请该池中的一个工作区 |
| `Sandbox` | 实际使用的环境 | 某条轨迹得到的具体实例 |

```mermaid
flowchart TD
    T["模板定义 Python 环境"] --> W["预热池维持就绪实例"]
    W --> S["空闲 Sandbox"]
    U["评测任务"] --> C["提交 SandboxClaim"]
    C --> A["控制器匹配申请与实例"]
    S --> A
    A --> B["任务获得独立工作区"]
    A --> R["控制器补充池中容量"]
```

*图 6　预热命中时，请求直接获得已准备好的实例。补充容量仍要走正常的创建路径。*

下面是一个精简的 [SandboxClaim 示例](https://github.com/kubernetes-sigs/agent-sandbox/blob/main/examples/warmpool-quickstart/sandbox-claim.yaml)。它假定已经安装对应版本的 CRD 和控制器，且同一命名空间存在 `python-pool`。

```yaml
apiVersion: extensions.agents.x-k8s.io/v1beta1
kind: SandboxClaim
metadata:
  name: trial-001
  namespace: default
spec:
  warmPoolRef:
    name: python-pool
```

假设 100 个任务同时到达，池里只有 20 个匹配且空闲的实例。在没有任务提前结束或新容量到达的瞬间，最多 20 个请求能立即命中。其余请求仍要等待可用容量，实际行为取决于控制器配置和资源情况。

这也解释了为什么“100 道题共享一种 Python 环境”和“100 道题各用一种镜像”差别很大。即使空闲实例总数一样，第二种情况的模板匹配率也可能低得多。

## 05　AgentENV 如何从同一起点派生多个环境

[kvcache-ai/AgentENV](https://github.com/kvcache-ai/AgentENV)（简称 AENV）把重点放在大量不同执行环境的创建、暂停和派生上。每个沙箱有独立的 Firecracker MicroVM。它既可以单机运行，也可以将运行服务部署到 Kubernetes 集群。

### 谁来决定一台虚拟机放在哪儿

在官方的 [Kubernetes 多节点部署](https://kvcache-ai.github.io/AgentENV/latest/deployment/kubernetes.html)中，网关接收请求，AENV 调度器选择节点并记录绑定。每台参与运行的工作节点上有一个常驻的 `agentenv-node` Pod，由 Kubernetes 的 DaemonSet 管理。运行服务在节点上管理多台 VM。

```mermaid
flowchart TD
    A["训练或评测客户端"] --> G["AENV Gateway"]
    G --> S["AENV Scheduler"]
    S --> N1["节点 A 的运行服务"]
    S --> N2["节点 B 的运行服务"]
    N1 --> V1["MicroVM 1"]
    N1 --> V2["MicroVM 2"]
    N2 --> V3["MicroVM 3"]
    N1 --> D["共享镜像与快照存储"]
    N2 --> D
```

*图 7　Kubernetes 负责运行节点服务，AENV 再决定每个沙箱的位置。新建一台 VM 通常不需要再申请一个 Pod。*

这项设计把一部分运维责任交给运行服务。它需要知道节点还能接收多少任务、如何回收退出的 VM，以及如何在节点故障后找到快照。标准部署还需要工作节点提供 KVM 等底层能力，官方示例中的运行服务使用特权 Pod。评估时要先确认集群能提供这些条件。

### 大量镜像怎样放进有限的磁盘

普通容器镜像可以先理解为一组按层组织的文件。OCI 是常用的镜像规范。AENV 支持通过 OCI 镜像冷启动，也能提前从镜像或 Dockerfile 构建模板，后续从模板快照启动。

它使用 OverlayBD 组织分层块设备，通过 Linux 的 `ublk` 让用户态程序处理块 I/O。Guest 看到的是虚拟磁盘。举例来说，Python 只需要读取某几个库文件时，底层可以按需取回相应的数据块，并缓存到本机。

```mermaid
flowchart TD
    A["Guest 读取虚拟磁盘"] --> B["分层块设备"]
    B --> C{"本实例写过该块吗"}
    C -->|"写过"| D["读取私有写入层"]
    C -->|"没有"| E{"只读基础块在缓存中吗"}
    E -->|"命中"| F["读取本地缓存"]
    E -->|"未命中"| G["取回远端数据块并缓存"]
```

*图 8　写时复制与按需读取的简化逻辑。各实例读取相同的基础数据，写入自己的修改。图中省略了内核页缓存等细节。*

如果一份 15 GB 的镜像只会访问少量文件，按需加载能减少第一次命令前的传输量。如果启动脚本马上遍历全部文件，等待大多会转移到第一次业务操作上。两种情况应分开压测。

### 暂停、快照和 Fork 分别解决什么问题

回到最初的编程题。假设安装依赖需要 40 秒，而每个候选补丁只要 2 秒就能测完。最合适的分叉点往往在**依赖安装完成、第一份候选补丁写入之前**。

```mermaid
flowchart TD
    B["准备仓库和测试依赖"] --> P["捕获共同起点"]
    P --> A["独立 VM A"]
    P --> C["独立 VM B"]
    P --> D["独立 VM C"]
    A --> R1["补丁 A · 单测失败"]
    C --> R2["补丁 B · 单测通过"]
    D --> R3["补丁 C · 执行超时"]
    R1 --> J["收集三条轨迹"]
    R2 --> J
    R3 --> J
```

*图 9　在同一检查点上并行探索。每个分支的本地修改互相独立，外部数据库、对象存储等仍可能共享。*

| 需求 | 应该保留什么 | 对应机制 |
|---|---|---|
| 明天继续修改同一份代码 | 目录和文件 | 持久卷 |
| 等模型返回时暂时释放计算资源 | 当前环境的运行状态 | 暂停后恢复同一个沙箱 |
| 反复从“刚装好依赖”开始 | 可复用的内存、磁盘和机器状态 | 完整快照 |
| 同时探索多个修复方案 | 共享起点和各自的私有改动 | Fork 或从快照创建多个实例 |

[AENV 的快照](https://kvcache-ai.github.io/AgentENV/latest/concepts/snapshots/index.html)可以包含运行中的进程和文件系统状态。这里的 Fork 作用于整个环境，Linux `fork()` 则创建子进程。两者的复制范围不同。

快照也有边界。暂停一台 VM 无法暂停远端数据库或外部计时器，之前建立的网络连接可能需要重连。制作共享模板前，还应检查环境变量、磁盘和内存中是否留有用户凭证。多个分支若共用同一外部写入路径，也可能相互覆盖结果。

## 06　OpenSandbox 如何接入 Fast Sandbox

[OpenSandbox](https://github.com/opensandbox-group/OpenSandbox) 对应用提供创建、命令执行、文件操作、网络访问和回收等接口。[Fast Sandbox](https://github.com/opensandbox-group/fast-sandbox) 则为它提供基于 Kubernetes 和 Firecracker 的后端。理解两者关系，先看请求里带的是什么。

```mermaid
flowchart TD
    A["Agent 或评测框架"] --> O["OpenSandbox Server"]
    O --> D["本地 Docker 后端"]
    O --> K["Kubernetes 部署"]
    K -->|"按镜像创建"| B["BatchSandbox 或 Agent Sandbox"]
    K -->|"按已构建模板创建"| F["Fast Sandbox"]
    B --> P["工作负载 Pod"]
    F --> V["Firecracker MicroVM"]
    P --> E["环境内由 execd 执行命令"]
    V --> E
```

*图 10　OpenSandbox 的典型后端关系。容器侧可配置 Agent Sandbox。启用 Fast Sandbox 后，模板请求可以走 MicroVM 路径。最下方表示各环境分别运行自己的执行服务。*

这解释了为什么可以同时看到 OpenSandbox 和 Agent Sandbox。前者提供应用接口，后者可以作为它的 Kubernetes 工作负载提供方。走 Pod 路径时，还能通过集群配置选用 [gVisor 或 Kata](https://open-sandbox.ai/guides/secure-container)。

### Fast Sandbox 预热的是哪一层

在 [Fast Sandbox 的设计](https://open-sandbox.ai/architecture/fast-sandbox/)里，`SandboxPool` 维护一批已启动的 Fastlet Pod。一个 Fastlet 可以接纳多个沙箱。节点上的 Runtime Agent 负责对接具体虚拟机运行操作。模板构建阶段已经准备好根磁盘、内核、执行服务和初始状态。

```mermaid
sequenceDiagram
    participant O as OpenSandbox
    participant F as Fast-Path
    participant K as Kubernetes API
    participant L as Fastlet
    participant R as 节点运行服务
    O->>F: 用模板申请沙箱
    F->>K: 写入沙箱期望状态
    F->>L: 选择已有容量并请求创建
    L->>L: 再检查本地剩余容量
    L->>R: 请求从模板恢复 MicroVM
    R-->>L: 返回运行结果
    L-->>F: 报告实例状态
    F-->>O: 返回创建结果
```

*图 11　简化的创建时序。Kubernetes 仍保存期望状态，控制器在后台核对实际结果。图中省略重试、路由发布和应用就绪探测。*

为什么调度器选了节点，Fastlet 还要再看一次容量？假设某节点只剩最后一个位置，两个创建请求同时读到了这条信息。本地必须把“确认有位置”和“占用这个位置”作为一个不可分割的操作完成，才能避免两个请求一起挤进去。另一个请求需要重新选位置或等容量释放。

这条路径节省了每个请求重新调度 Pod、启动容器和准备部分网络资源的时间。代价是需要提前决定哪些环境值得做模板。按[官方模板约束](https://open-sandbox.ai/architecture/fast-sandbox/templates)，使用 `templateId` 创建时不能再临时覆盖 `image`、`entrypoint` 或 `volumes`。

举个例子，500 次尝试只换一段 Python 代码，可以通过文件接口把每段代码送进去。500 道题各有一份镜像，还要求临时挂载不同的数据卷，就应该先验证常规 Pod 路径，或把模板准备时间纳入总耗时。


## 07　五类任务如何选后端

用五种典型需求检查前面的结论。表中是方案评估的起点，最终选择还要结合实际硬件、驱动、镜像和信任边界。

| 场景 | 任务的关键约束 | 优先验证的方案 | 第一个验收指标 |
|---|---|---|---|
| S1　Isaac 仿真与视觉 rollout | Vulkan 渲染、一卡多实例、只读数据集、10 GB 以上镜像 | 支持图形栈的 GPU Pod，可由 Agent Sandbox 等编排 | 多实例并发时，每张卡每分钟完成的有效轨迹数 |
| S2　Harbor 批量代码评测 | 每题可能有独立镜像，几十到几百并发，要读已有数据集 | OpenSandbox 或 Agent Sandbox 的 Pod 路径，配合 Kata 或 gVisor | 新镜像下首条测试成功率与耗时 |
| S3　高并发 CPU rollout | 几百并发，几秒到几分钟，不依赖动态目录挂载 | AENV 或 OpenSandbox + Fast Sandbox | 从申请到首条工具结果的 P99，持续完成量 |
| S4　不完全可信的 CUDA 计算 | 整卡、无需渲染，隔离要求高 | 在已验证驱动组合上评估 gVisor + nvproxy | 目标 CUDA 程序通过率及未授权设备访问是否受限 |
| S5　常驻 Agent | 需要持久目录、Secret、HTTP 入口和异常重启 | Agent Sandbox + Kata，按需要接入 OpenSandbox | 重建后工作目录、会话与服务恢复情况 |

把三种架构放在同一批 100 个任务上，更容易看出区别。下表假定每个任务都要求独立环境，且有足够的机器容量。

| 方案 | 100 个任务如何落到机器上 | 需要提前准备什么 |
|---|---|---|
| Agent Sandbox | 通常由 100 个 Pod 承载，已预热的可以直接分配 | 对应模板的就绪实例，或可供冷启动的节点资源 |
| AgentENV | 运行服务在多台工作节点上管理 100 台 MicroVM | 能运行虚拟机的节点、镜像数据或已有快照 |
| OpenSandbox + Fast Sandbox | 若干 Fastlet Pod 共同接纳 100 台 MicroVM | Fastlet 的可用容量和已构建模板 |

### S1 和 S4 都用 GPU，先测什么

S1 最容易误判的检查是只跑 `nvidia-smi` 或 `torch.cuda.is_available()`。它们无法证明相机成功渲染。应让真实场景加载资产，渲染并读取一帧图像，再增加同卡实例数，观察显存峰值、帧耗时和失败率。普通容器共享宿主机内核，是否采用这条路径还要看任务来源是否可信。

“一张卡分四份”也要问清楚份额的含义。例如 [NVIDIA 的时间片共享](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/25.3.4/gpu-sharing.html)允许多个工作负载轮流使用 GPU，不能据此承诺每个沙箱拥有四分之一的独立显存或故障隔离。

S4 关心未知代码能够接触哪些宿主机驱动接口。[gVisor 的 nvproxy](https://gvisor.dev/docs/user_guide/gpu/) 会转换并转发支持的 NVIDIA 设备请求给宿主机驱动。它也支持部分图形工作负载，选型时仍要实测具体驱动版本和目标程序。整卡分配能减少同卡竞争，宿主机驱动仍然在信任边界内。

### S2 和 S3 都跑代码，为什么会走不同的路

[Harbor 的一个任务](https://docs.harborframework.com/tasks/overview)通常包含题目、环境和测试。S2 的主要难题可能是环境差异。某道题要编译 Go，下一道要启动数据库，再下一道要挂载一份已有的数据集。若镜像很多且远程块存储合适，也可以评估 AENV 的按需加载。

S3 的典型题型则更像开头的 `clamp`。可以让很多任务共享同一份准备好的 Python 环境，只替换代码和输入。每次都重新初始化解释器、网络和依赖会很贵。相同模板多次恢复、同一起点并行分叉，才有机会把准备成本摊薄。

### S5 的“恢复成功”至少要检查三件事

先让一个工作区写文件、记录会话进度并启动 HTTP 服务，再在测试环境中重建 Pod。检查文件是否还在、上层 Agent 是否知道上一轮执行到了哪里、客户端能否重连。持久卷、会话存储、控制器和网络入口分别负责其中的一部分。仅看到 Pod 再次变为 `Running`，无法回答这三个问题。

## 08　如何公平比较三种方案

假设你有 100 个并发名额，每个任务实际执行 5 秒。如果从占用名额到能运行任务平均还要 5 秒，且忽略排队和回收，理想完成率约为 `100 ÷ (5 + 5) = 10` 个任务每秒。若准备只需 0.2 秒，则约为 `100 ÷ (5 + 0.2) ≈ 19.2` 个任务每秒。

以上数字用于演算。若外部模型服务每秒只产生足够 6 个任务使用的动作，继续把沙箱启动时间压低，整个系统仍可能每秒只完成约 6 个任务。排查时需要把模型服务和执行环境分开计时。

```mermaid
flowchart TD
    A["开始压测"] --> B{"输入是否包含模型生成"}
    B -->|"回放固定动作"| C["只测沙箱环境"]
    B -->|"在线调用模型"| D["测完整 rollout"]
    C --> E["记录首条工具结果"]
    D --> F["分别记录推理与工具等待"]
    E --> G["比较延迟、吞吐量和失败率"]
    F --> G
```

*图 12　先回放同一批动作，再接回真实推理服务。两轮之间的差异能帮助定位瓶颈。*

建议对每次请求记录以下时间点，使用同一客户端的单调时钟，减少不同机器时钟偏差带来的误差。

| 时间点 | 观测事件 | 它能说明什么 |
|---|---|---|
| t0 | 发出申请 | 开始计时 |
| t1 | 创建接口返回 | 平台已返回创建结果，具体语义依 API 而定 |
| t2 | 沙箱内第一条探测命令返回 | 命令通道可用 |
| t3 | 第一个真实业务结果返回 | 例如第一组测试输出或首帧图像已经可用 |
| t4 | 任务结束，开始清理 | 可以计算实际任务耗时 |
| t5 | 资源重新可分配 | 可以检查回收是否拖慢下一批任务 |

比较启动体验时看 `t3 − t0`。将结果从小到大排列，P50 代表中位数，P99 反映最慢约 1% 的请求边界。单独列失败数和超时数，避免慢请求因超时被排除后，延迟数字反而显得更好。

实际压测可以从三组输入开始。

1. **相同模板、缓存已热。** 固定任务内容，逐步增加并发，观察预热池耗尽和节点容量不足时的表现。
2. **大量不同镜像、节点缓存冷。** 记录镜像准备耗时、远程读取量和首次业务访问。需要预构建的模板单独计入准备成本。
3. **持续创建和销毁。** 连续运行多轮，检查成功任务数、内存与磁盘占用、未回收实例和回收延迟。

[Fast Sandbox 的性能说明](https://github.com/opensandbox-group/fast-sandbox/blob/main/docs/guides/performance.md)专门区分了创建、运行时就绪和数据面就绪。看项目公布的“几十毫秒”时，先找它的计时终点，再决定能否横向比较。

## 09　回到开头的 100 次尝试

假设所有尝试都只运行普通 Python 测试，推理由外部 GPU 服务承担。现在可以给出一个具体方案。

- **每个尝试保留什么？** 同一条轨迹的几轮修改共用自己的工作区。不同轨迹从干净的共同起点派生，各自写文件。
- **一定要创建 100 个新 Pod 吗？** Agent Sandbox 可以预先准备匹配的 Pod。AENV 和 Fast Sandbox 可以在已有运行节点或 Fastlet 容量上创建多台 MicroVM。
- **需要给每个沙箱分配 GPU 吗？** 这个例子不需要。把测试改成验证 CUDA 内核或生成机器人相机画面，就要重新考虑环境侧的 GPU。

给项目做技术选型时，我会先画出第一张图，再把“写文件并执行测试”换成真实的业务动作。只要知道这一步需要什么硬件、能复用哪些状态、失败后要恢复到哪里，就能判断该把工程精力放在 GPU 兼容、Pod 编排、镜像加载，还是虚拟机快照上。

### 源码阅读路线

| 想追的问题 | 建议从这里开始 |
|---|---|
| 一次远程命令如何进入虚拟机？ | [E2B Runtime 的架构与组件](https://github.com/e2b-dev/runtime#how-it-fits-together) |
| 一个申请如何拿到预热实例？ | [Agent Sandbox 的预热池申请示例](https://github.com/kubernetes-sigs/agent-sandbox/blob/main/examples/warmpool-quickstart/sandbox-claim.yaml) |
| 一份镜像如何变成可复制的运行环境？ | [AgentENV 的环境与请求流程](https://github.com/kvcache-ai/AgentENV/blob/main/docs/src/concepts/overview.md) |
| 一套接口如何选择多个后端？ | [OpenSandbox 配置与工作负载提供方](https://open-sandbox.ai/getting-started/configuration) |
| 哪些工作需要同步完成，哪些可以留给控制器？ | [Fast Sandbox 的架构与职责划分](https://github.com/opensandbox-group/fast-sandbox#architecture-and-scope-boundary) |

*文档核对日期为 2026 年 12 月 23 日。架构图和流程图按公开文档简化，数字示例用于演算，未在同一集群实测各项目的性能。*
