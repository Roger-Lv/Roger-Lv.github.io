---
title: "训练 Pod 卡在 Terminating，为什么 8 张 GPU 迟迟分不出去？"
date: 2026-12-16 14:43:00
categories: AI Infra
tags: [GPU, Kubernetes, 故障排查, JuiceFS]
description: "训练任务被抢占半小时，8 张卡利用率接近零，新任务却还在排队。从调度事件、GPU 进程和线程栈入手，区分训练进程阻塞与存储辅助容器清理延迟。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# 训练 Pod 卡在 Terminating，为什么 8 张 GPU 迟迟分不出去？

一台 8 卡服务器上，低优先级训练任务 A 被抢占了。半小时后，任务 B 还在排队。登录节点看，8 张卡的利用率几乎都是 0%。再看 Kubernetes，A 的 Pod 还挂着一个 `Terminating`。

这时候，最有用的下一条命令是什么？

我会先看 **B 的调度事件**。如果 B 根本没在等 GPU，围着 A 的存储日志查半天，就走错了方向。确认 B 确实缺卡后，再去看显卡上有没有 A 的进程。两条命令，就能把一个看似笼统的“卡没释放”拆成几个可以验证的问题。

这篇文章从两条故障反馈讲起。一条提到 Pod 被抢占后，JuiceFS 的 FUSE 辅助容器迟迟没有退出。另一条提到 GPFS 访问卡住，训练进程在删除任务时无法退出。两条反馈都缺少完整的节点日志和内核栈，无法判定根因相同。下文用一个虚构的 8 卡任务演示排查方法，所有时间、PID 和命令输出均为教学示例。

## 1. 先弄清楚，谁在等谁

假设这台服务器是唯一满足任务 B 其他调度条件的节点。A 和 B 都需要 8 张整卡，B 的优先级更高。Kubernetes 调度器发现资源不足，选中 A 作为抢占对象，并请求删除它。

**抢占决定了谁先让出资源。真正让出资源还需要时间。** 被抢占的 Pod 通常也有优雅退出的机会。对于训练任务，这段时间常常用来保存模型参数、优化器状态和训练步数，方便之后从检查点（Checkpoint）恢复。[Kubernetes 抢占机制](https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption/)

假设 A 的训练容器有下面这段配置。

```yaml
# 训练容器的配置片段
resources:
  limits:
    nvidia.com/gpu: 8
volumeMounts:
  - name: training-data
    mountPath: /data
```

这里有两个彼此独立的观察角度。

| 观察位置 | 能回答的问题 | 不能单独证明的事 |
| --- | --- | --- |
| 调度器、Pod 资源请求与节点分配记录 | 这台节点还能接下多少张卡的请求？ | 哪个进程此刻在 GPU 上运行 |
| 节点上的 NVIDIA 驱动与 `nvidia-smi` | 采样期间 GPU 是否在计算？哪些可见进程占用了显存？ | 调度器是否已经允许另一个 Pod 使用这些卡 |

在常见的 Device Plugin 整卡模式下，Pod 只填写 GPU 的 `limits` 时，Kubernetes 会把它当作相同数量的资源请求。只要 A 的 8 张卡仍计入该节点的已分配请求，调度器看到的余量就是 **8 − 8 = 0**。它不会根据某一秒的 GPU 利用率给 B 腾出 8 张卡。[Kubernetes GPU 调度](https://kubernetes.io/docs/tasks/manage-gpus/scheduling-gpus/)

反过来，假如训练进程已经退出，存储辅助容器还在清理，显存可能已经空了，旧 Pod 的资源请求却仍在记账。**一个没有申请 GPU 的辅助容器，也可能间接拖延整个 Pod 的资源交接。**

## 2. 删除 Pod 的 30 秒里发生了什么

用户点击停止训练，或者调度器发起抢占，都会让我们关心同一个问题：节点上的容器什么时候能停下来？

```mermaid
sequenceDiagram
    participant A as API Server
    participant K as 节点 kubelet
    participant C as 容器运行时
    participant P as 训练容器主进程
    A->>A: 记录删除时间戳和宽限期
    A-->>K: kubelet 观察到删除请求
    K->>K: 执行已配置的 preStop
    K->>C: 请求停止容器
    C->>P: 通常发送 SIGTERM
    alt 进程按时退出
        P-->>C: 退出完成
    else 宽限期耗尽且仍有进程
        C->>P: 发送 SIGKILL
        Note over C,P: 仍要等待内核完成退出
    end
    C-->>K: 确认容器已停止后返回
```

这里的 kubelet 是每个节点上负责管理 Pod 的服务。它通过容器运行时接口（CRI）请求 containerd 等运行时停止容器。图中只画了单个训练容器的正常通信路径，实际调用也可能超时或重试。

有三个细节容易忽略。

- **`Terminating` 是 kubectl 展示的删除中状态。** API Server 已经记录了 `metadata.deletionTimestamp`，此时 `status.phase` 仍可能是 `Running`。它描述不了哪个线程卡在什么地方。
- **`preStop` 也消耗宽限期。** 默认 `terminationGracePeriodSeconds` 为 30 秒。假设钩子用了 25 秒，应用收到停止信号后通常只剩约 5 秒。钩子超时有一次很短的延长机会，不能把它当作应用额外的保存时间。
- **宽限期结束后，运行时会尝试强制终止剩余进程。** 30 秒是开始强制处理的重要时间点，无法保证 30 秒内所有进程、挂载和 API 对象都已清理完毕。

完整流程见 [Kubernetes Pod 终止文档](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/)。

### 为什么训练退出时反而更依赖存储？

假设训练程序在收到 `SIGTERM` 后设置一个标志，等当前训练步完成，再保存最后一个检查点。下面用单进程伪代码表示，省略了分布式训练中的进程协调。

```python
stop_requested = False

def on_term(signum, frame):
    global stop_requested
    stop_requested = True

signal.signal(signal.SIGTERM, on_term)

for batch in loader:
    train_step(batch)
    if stop_requested:
        save_checkpoint("/data/checkpoints/last.pt")
        break
```

这里至少有两个停顿位置。数据加载卡住时，训练循环可能迟迟走不到 `if`。如果已经进入 `save_checkpoint()`，写入数据或同步文件时又可能等待存储。即使训练逻辑支持优雅退出，负责保存的文件系统依然需要正常工作。

如果这是一个多卡训练任务，某个训练进程（Rank）停在文件读取上，其他 Rank 可能已经进入梯度同步，正在等它参加集合通信。后续看到的 NCCL 超时可能是连锁反应。排查时值得把**第一条存储异常**与**第一条通信超时**放在同一条时间线上。

## 3. 从 Python 的一次读取，走到 JuiceFS Sidecar

对训练程序来说，读取远端数据集和读取本地文件看起来几乎一样。

```python
with open("/data/shard-001.bin", "rb") as f:
    block = f.read(4096)
```

假设这次读取没有命中缓存，而且 `/data` 采用 JuiceFS Sidecar 模式挂载。下面是简化后的数据路径。

```mermaid
flowchart TD
    subgraph N["GPU 节点"]
        A["训练容器中的 Python 进程"] -->|"文件系统调用"| B["Linux VFS"]
        B --> C["内核 FUSE 模块"]
        C <-->|"/dev/fuse"| D["同一 Pod 的 JuiceFS 客户端"]
        A -->|"CUDA 调用"| G["GPU 驱动与显存"]
    end
    D -->|"查询文件和数据块信息"| E["元数据服务"]
    D -->|"读取数据块"| F["对象存储"]
```

- **VFS** 是 Linux 的虚拟文件系统层。它为应用提供统一的文件操作接口，并根据挂载点把请求交给具体文件系统。
- **FUSE** 允许用户态程序参与实现文件系统。内核通过 `/dev/fuse` 与客户端交换请求和响应。
- **Sidecar** 是和业务容器放在同一个 Pod 里的辅助容器。这里运行的是 JuiceFS 客户端，它负责处理文件请求。JuiceFS CSI 也支持独立的 Mount Pod，排查前要确认部署方式。[JuiceFS CSI 工作原理](https://juicefs.com/docs/zh/csi/introduction/)

沿着图看，训练进程同时连着两条路径。它可以先通过 CUDA 把模型放进显存，再通过文件系统加载下一批数据。如果后一次读取停住，进程仍可能持有之前分配的显存。此时看到的现象就是**计算停了，显存还在**。

### 谁应该先退出？

如果训练程序还要写最后一个检查点，理想顺序是训练程序写完并退出，然后 JuiceFS 客户端退出。能否依赖 Kubernetes 保证这个顺序，要看 Pod 的实际配置。

| 实际 Pod 中的声明 | 正常优雅退出时的行为 |
| --- | --- |
| 训练和辅助容器都在 `spec.containers` 中 | 普通容器之间没有默认的停止顺序保证 |
| 辅助容器在 `spec.initContainers` 中，且自身 `restartPolicy: Always` | 属于 Kubernetes 原生 Sidecar，kubelet 通常等主容器都退出后才向它发送 TERM |

因此，**看见 Sidecar 还活着，先看看主容器退出了没有。** 如果主容器没有退出，原生 Sidecar 仍在运行可能完全符合预期。如果主容器已经退出，才更值得追查辅助容器的清理过程。宽限期耗尽后，正常的退出顺序也可能被强制终止打断。[Sidecar 终止顺序](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/#pod-shutdown-and-sidecar-containers)

## 4. 为什么发了 `kill -9`，进程还在？

`kill -9` 发送的是 `SIGKILL`。应用无法捕获、屏蔽或忽略这个信号。但从“内核收到了终止请求”到“最后一个线程完成退出”，中间仍然可能有等待。

先认识 `ps` 里常见的几个字母。

| 状态 | 线程在做什么 | 排查时的含义 |
| --- | --- | --- |
| `R` | 正在运行，或者等待获得 CPU | 可能在计算，也可能在忙等 |
| `S` | 处于可中断睡眠 | 等消息、定时器等都很常见 |
| `D` | 处在通常称为不可中断睡眠的一类等待中 | 常与 I/O 有关，需要继续看内核等待点 |
| `Z` | 已经退出，父进程尚未回收其退出状态 | 和仍然阻塞在内核中的活线程有本质区别 |

假设内核已经将一个请求交给用户态文件系统，客户端可能正在使用相关缓冲区。现在进程收到了致命信号，内核必须协调请求的取消、完成和资源回收。直接丢弃仍在使用的请求，可能让另一方在稍后访问已经失效的内存。

### 看一小段 Linux FUSE 等待逻辑

打开 [Linux 内核 fs/fuse/dev.c 的请求等待逻辑](https://codebrowser.dev/linux/linux/fs/fuse/dev.c.html#568)，可以看到两种不同的等待。下面是便于阅读的伪代码，合并了分支、标记检查和加锁细节。

```c
// 这一阶段，致命信号可以唤醒等待线程
err = wait_event_killable(queue, finished(req));
if (err == 0)
    return;  // 请求已完成

// 还在待取队列里，就尝试撤回
if (remove_pending(req))
    return;

// 走到这一分支时，请求可能已被用户态接手
wait_event(queue, finished(req));
```

第一处 `wait_event_killable()` 会在条件满足或收到致命信号时返回。若请求还没有被取走，内核有机会撤回它。如果请求已经交给用户态，某些路径会走到最后的 `wait_event()`，这段等待不会单纯因为又来了一个 `SIGKILL` 就结束。

请求仍可能因为客户端回复、返回错误或连接终止而结束。Linux 的 [FUSE 文档](https://docs.kernel.org/filesystems/fuse/fuse.html) 还描述了中断请求如何送往用户态，以及客户端可能怎样处理它。

这也解释了一个容易误判的细节。Linux 的 [TASK_KILLABLE 定义](https://codebrowser.dev/linux/linux/include/linux/sched.h.html#135) 包含不可中断状态位，同时允许致命信号唤醒。`ps` 可能把不同等待都显示为 `D`。**单次看到 D，既不能证明死锁，也不能证明 SIGKILL 永远无效。** 更有价值的证据是同一线程持续多久没有进展、内核栈停在哪里、对应的存储请求有没有完成。

### 那 GPFS 呢？

GPFS 是 IBM Storage Scale 的并行文件系统。它有自己的客户端、内核模块和分布式协调机制。前面那段 FUSE 源码只用来解释 JuiceFS 的一种可能路径，不能直接拿来解释 GPFS 的现场。

想象两个线程，甲持有锁 A，等待乙释放锁 B。乙持有锁 B，又在等甲释放锁 A。这个环路才是典型的死锁。如果甲仅仅在等一台响应缓慢的存储节点，乙排在甲后面，外部看起来也像“全部卡死”，但恢复方式可能完全不同。

在装有相应管理工具且有权限的 GPFS 节点上，可分别观察长时间等待和系统检测到的死锁线索。

```bash
mmdiag --waiters
mmdiag --deadlock
```

IBM 的[自动死锁检测说明](https://www.ibm.com/docs/en/storage-scale/6.0.0?topic=deadlocks-automated-deadlock-detection)明确区分了这两类信息。若等待涉及远端节点、设备 I/O 或内核状态，重启本机用户态服务未必能让等待结束。即使重启整台机器后恢复，也不能据此推断原来一定发生了死锁。

## 5. 两组现场，分别应该追哪条线？

下面假设你有相应的只读权限。先在配置了 `kubectl` 的终端检查集群，再到对应的 Linux 节点检查进程。示例中的命名空间、Pod 名和 PID 需要替换为现场值。

### 第一步，先看等卡的 B，再看正在退出的 A

```bash
ns=training
old=train-a
new=train-b

kubectl describe pod -n "$ns" "$new"
kubectl get pod -n "$ns" "$old" -o wide
kubectl describe pod -n "$ns" "$old"
kubectl get pod -n "$ns" "$old" -o yaml
```

假设在 B 最近的 Events 里看到了下面这行。

```text
Warning  FailedScheduling  0/1 nodes are available: 1 Insufficient nvidia.com/gpu.
```

这说明最近一次调度尝试确实遇到了 GPU 请求无法满足的问题。若看到的是节点亲和性不匹配、存在无法容忍的污点，或者 B 已绑定节点、正在拉镜像，就要先沿那些线索排查。

接着记录 A 的 `metadata.uid` 和 `spec.nodeName`。同名 Pod 可能被重建，UID 才能区分前后两个实例。查看以下信息。

| 字段或事件 | 要核对的问题 |
| --- | --- |
| `metadata.deletionTimestamp`、`spec.terminationGracePeriodSeconds` | 删除是否已经发起，当前是否明显超出宽限期？ |
| `status.containerStatuses`、`status.initContainerStatuses` | 训练容器和辅助容器，分别还在运行还是已经终止？ |
| `metadata.finalizers` | 是否有控制器仍须完成清理？仅有字段不足以确定它阻塞了删除 |
| `FailedKillPod`、`FailedUnmount` 等事件 | kubelet 报错集中在停止进程，还是卸载卷？ |

再核对节点的 `Allocated resources` 和已分配 Pod 列表。

```bash
node=$(kubectl get pod -n "$ns" "$old" -o jsonpath='{.spec.nodeName}')
kubectl describe node "$node"
```

`Allocatable` 表示节点可供 Pod 使用的资源总量，不能把它直接当成当前空闲量。节点描述也只是辅助核对，平台队列配额和自研调度器可能另有记录。

### 第二步，去 A 所在节点看物理占用

下面两条命令要在对应的 GPU 节点执行。

```bash
nvidia-smi
nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_gpu_memory --format=csv
```

同样的 `Terminating`，接下来可能出现两组不同的证据。

| 观察项 | 现场一 | 现场二 |
| --- | --- | --- |
| A 的训练容器 | 仍显示 Running | 已显示 Terminated |
| A 的 JuiceFS 容器 | Running | Running |
| GPU 利用率 | 接近 0% | 接近 0% |
| 节点 GPU 进程 | 仍有属于 A 的 Python 进程，占用大量显存 | 未见 A 的计算进程，显存接近空闲 |
| 下一步 | 确认进程身份，检查阻塞线程 | 查辅助容器退出、卸载和资源记账 |

#### 现场一：训练进程还在，检查具体线程

假设在 GPU 进程列表里发现 PID 23456。节点上可能有几十个同名的 Python 进程，先确认这个 PID 确实属于旧任务。

```bash
pid=23456
sudo cat "/proc/$pid/cgroup"
sudo crictl pods --name train-a
```

先输入上一步得到的 Pod 沙箱 ID，再从列出的容器中选取训练容器 ID，检查容器标签、Pod UID 与 cgroup 路径能否对应。不同 cgroup 驱动的路径格式会有差异。

```bash
read -r -p '输入旧 Pod 的沙箱 ID ' sandbox_id
sudo crictl ps -a --pod "$sandbox_id"
read -r -p '输入训练容器 ID ' container_id
sudo crictl inspect "$container_id"
```

接着查看每个线程。PID 标识进程，TID 标识其中的线程，WCHAN 是线程睡眠时所处的内核等待位置。

```bash
ps -L -p "$pid" -o pid,tid,stat,wchan:32,comm
```

假设得到如下输出。

```text
  PID    TID STAT WCHAN                            COMMAND
23456  23456 Sl   futex_wait_queue                 python
23456  23478 Dl   request_wait_answer              python
```

主线程在 `S` 状态，另一个线程的状态以 `D` 开头。只检查主线程就会漏掉最值得看的位置。用 **23478** 继续查。

```bash
tid=23478
sudo cat "/proc/$pid/task/$tid/stack"
```

比如多次采样都看到了下面这组简化栈帧，具体符号因内核版本和编译配置而异。

```text
request_wait_answer
__fuse_request_send
fuse_simple_request
...
vfs_read
```

从下往上读，这个线程从文件读取进入 FUSE，正在等待请求完成。到这里，比较准确的值班记录可以写成：

> 旧任务的 GPU 进程仍存活。间隔 30 秒采样三次，线程 23478 均停在 FUSE 请求等待路径。尚未确认是客户端、元数据服务、网络还是对象存储导致请求未完成。

再对照客户端日志和连接上的等待请求数。以下命令只读取计数，要求节点已挂载 FUSE 控制文件系统。

```bash
for f in /sys/fs/fuse/connections/*/waiting; do
    [ -r "$f" ] || continue
    printf '%s ' "$f"
    cat "$f"
done
```

`waiting` 覆盖尚未送到用户态和已经在用户态处理的请求。繁忙挂载上出现非零值很正常。要先确认连接属于哪个挂载，再观察业务停止后计数是否仍不下降。节点有多个挂载时，不能把任意连接的积压归给 A。

#### 现场二：训练容器已退出，检查剩下的清理工作

此时没有证据支持“Python 还占着显存”。回到配置了 `kubectl` 的终端，从 Pod YAML 找到实际的辅助容器名，假设为 `juicefs`。

```bash
kubectl logs -n "$ns" "$old" -c juicefs --since=30m --timestamps
kubectl describe pod -n "$ns" "$old"
```

如果使用独立 Mount Pod，需要改查对应的挂载 Pod。在节点上进一步检查 kubelet、运行时和内核。下面以使用 systemd 和 containerd 的节点为例。

```bash
sudo journalctl -u kubelet -u containerd --since "30 minutes ago"
sudo journalctl -k --since "30 minutes ago" |
    grep -Ei 'hung task|blocked for more than|fuse|gpfs|timeout|xid'
```

用旧 Pod 的 UID 和容器 ID 对齐时间。若日志显示 `StopContainer` 持续超时，就查对应容器的进程。若容器都已停止，出现的是卷卸载错误，就去查挂载和存储插件。如果节点也已清理干净，但 API 对象还在，则继续检查 Finalizer 所属控制器和节点心跳。

这两组现场的分界点，在于**有没有把旧任务的实际进程与 GPU 占用对应起来**。

## 6. 强删 Pod 之后，还要验收什么？

`kubectl delete pod ... --grace-period=0 --force` 会要求 API Server 在不等待节点确认进程终止的情况下删除 Pod 对象。[Kubernetes 强制删除说明](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/#forced-pod-termination)特别提醒，原工作负载可能继续在节点上运行。

想象一个具体后果。A 还在写 `last.pt`，平台发现旧对象消失，重新启动了同名任务。新实例也开始写同一路径。如果没有写入隔离或版本控制，两个实例都有可能破坏对方的检查点。即使 GPU 没有分配冲突，数据仍然面临风险。

遇到疑似残留进程时，可以按下面的顺序处理。

```mermaid
flowchart TD
    A["保留旧 Pod UID、进程栈和日志"] --> B{"仍有资源冲突风险？"}
    B -->|"有"| C["按权限隔离节点并评估同机任务"]
    B -->|"无"| D["核对控制器与调度记录"]
    C --> E["处理故障挂载或存储依赖"]
    E --> F{"进程和挂载已恢复？"}
    F -->|"否"| G["评估维护窗口与节点重启"]
    F -->|"是"| H["验收 GPU、存储和调度状态"]
    G --> H
    D --> H
```

节点隔离常用 `kubectl cordon`，作用是阻止普通新任务继续调度到该节点。它不会自动迁走现有任务，也不会唤醒阻塞的线程。强制卸载、终止共享 FUSE 连接和重启节点都可能影响同机其他作业，执行前应当确认共享范围、未完成写入和恢复方案。

恢复后逐项验收，比盯着旧 Pod 何时消失更可靠。

- [ ] **进程**　旧容器已停止，目标 cgroup 中没有遗留的训练进程。
- [ ] **GPU**　旧任务的 CUDA 进程与显存占用已经清理，设备健康状态正常。
- [ ] **存储**　异常挂载已按预期清理或恢复，共享挂载上的其他任务正常，最近一次检查点可用。
- [ ] **调度**　节点资源分配记录与实际占用一致。解除隔离后，若 B 仍在等待，重新查看最新调度事件。

## 7. 把这次排查做成平台能力

如果平台只能新增一条告警，我会先选择**训练 Pod 超过预定删除时间仍未完成终止**，并在告警里附上容器状态、节点、GPU 请求数和 Pod UID。值班人员收到消息后，第一眼就能看出还有哪个容器活着。

这里有一个容易写错的时间计算。`metadata.deletionTimestamp` 在正常优雅删除时通常表示**预期删除的时间点**，可能晚于用户点击删除的时刻。下面计算的是超出该时间点多久。如果要统计用户实际等待了多久，还要记录删除请求开始时间。

```go
// 由定时扫描或延迟重排队触发。单靠一次删除事件无法发现持续超时。
func checkTermination(pod *v1.Pod, now time.Time) {
    deadline := pod.DeletionTimestamp
    if deadline == nil {
        return
    }

    overdue := now.Sub(deadline.Time)
    if overdue >= 5*time.Minute {
        report(pod.UID, pod.Spec.NodeName, overdue)
    }
}
```

这里的 5 分钟是示例阈值。`report` 代表平台自己的告警函数，实际实现需要按 Pod UID 去重。对于大模型训练，应根据日常检查点写入耗时和任务优先级调整阈值。

再往前走一步，可以用 DaemonSet 在每台 GPU 节点部署采集程序，关联三份数据。

| 数据来源 | 建议采集的信息 | 作用 |
| --- | --- | --- |
| Kubernetes API | Pod UID、节点、GPU 请求、各容器终止时间 | 确认预期的资源归属 |
| 容器运行时与 Linux | 容器 ID、cgroup、PID、线程状态、持续等待时长 | 确认旧进程是否仍然存在 |
| NVIDIA NVML | GPU UUID、计算进程 PID、显存占用 | 确认哪张卡仍被哪个进程使用 |

在 Pod 还存在时记录这组映射尤其重要。强制删除后，API 里可能已经查不到旧 UID。只保存进程名或一个 PID，也容易因为进程同名、PID 被重用而误判。可以同时记录节点、进程启动时间与采样时间。

假设 B 在这台机器上确实因 A 未能释放资源而额外等待了 30 分钟，没有其他可替代的节点，8 张卡全部闲置，那么这一次故障就延误了 **8 × 0.5 = 4 GPU·小时** 的计算机会。这个数字比单纯统计“发生了一次 Pod 删除超时”更能说明应该优先修复哪些问题。

## 写在最后

下次看到“训练任务已经删了，GPU 怎么还没释放”，可以先问三个问题。

1. **新任务在等什么？** 看最新的调度事件，确认它是否真的缺 GPU。
2. **旧任务还剩什么？** 把 Pod UID、容器、节点进程和 GPU 占用对应起来。
3. **最后一个没退出的线程在等谁？** 看线程栈，再去找负责完成请求的客户端、存储服务或驱动。

如果只能带走一个排障习惯，就把这三个时刻分别记下来：**用户发起删除的时刻、旧进程真正退出的时刻、资源重新可分配的时刻**。哪两个时刻之间的间隔最长，通常就值得先去查那一段。
