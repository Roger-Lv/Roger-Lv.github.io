---
title: "DLRover 进程管理机制深度解析：从 fork、spawn 到 PContext 与共享内存"
date: 2026-12-09 11:38:55
categories: AI Infra
tags: [PyTorch, 分布式训练, 容错]
description: "从 fork、spawn 到 PyTorch Elastic 的 PContext 与 DLRover 共享内存，附本地进程退出和快照中断的对照实验。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
pandoc_tables: true
---
# DLRover 进程管理机制深度解析：从 fork、spawn 到 PContext 与共享内存

## 一、引言

分布式大模型训练通常由多个独立进程组成。以 PyTorch DDP 为例，每张 GPU
通常对应一个训练进程（Rank），多个 Rank
共同构成一个训练任务。当某个训练进程异常时，训练基础设施需要识别故障、停止其他进程、清理遗留进程、重新创建
Worker、重建通信环境，并尽可能恢复训练状态。

DLRover 的 `ElasticTrainingAgent`
是训练进程的管理者，而不是实际执行模型计算的 Worker。它基于 PyTorch
Elastic 的 `LocalElasticAgent` 扩展，负责本地 WorkerGroup
的启动、监控、停止和重启。

本文从 Linux 进程模型出发，依次介绍
fork/exec/spawn、multiprocessing/subprocess、PContext、poll/wait/join、孤儿进程与僵尸进程，以及
DLRover Flash Checkpoint 使用共享内存的原理。

------------------------------------------------------------------------

## 二、Linux 进程模型

### 2.1 进程、PID、PPID 和 PGID

进程（Process）是操作系统进行资源分配和程序执行管理的基本单位。每个进程有自己的
PID、PPID、PGID、虚拟地址空间、文件描述符和运行状态。

``` text
PID 1000：ElasticTrainingAgent
    |
    +---- PID 1001：Rank 0
    +---- PID 1002：Rank 1
    +---- PID 1003：Rank 2
    +---- PID 1004：Rank 3
```

-   PID（Process ID）：当前进程编号。
-   PPID（Parent Process ID）：父进程编号。
-   PGID（Process Group ID）：进程组编号，可用于对一组进程发送信号。

查看进程树：

``` bash
ps -eo pid,ppid,pgid,stat,cmd --forest
```

训练 Worker 可能继续创建 DataLoader Worker 等子进程，因此只终止 Rank
主进程不一定能清理全部后代进程。必要时可以针对指定进程组发送信号：

``` bash
pkill -9 -g <PGID>
```

使用前必须确认 PGID 的归属，避免误杀无关进程。

## 2.2 fork：复制当前进程

`fork()` 是 Unix/Linux 的进程创建系统调用。它基于当前进程创建子进程：

``` python
import os

pid = os.fork()
if pid == 0:
    print("Child Process")
else:
    print("Parent Process")
```

父进程获得子进程 PID，子进程获得返回值 0，两个进程从 fork
调用之后的位置分别继续执行。

### Copy-on-Write

fork 不会立即复制父进程的全部物理内存。Linux 通常使用
Copy-on-Write（COW，写时复制）：父子进程最初可以共享物理页面；某个进程修改页面时，操作系统再为其创建独立副本。

### fork 的风险

**多线程锁继承问题：** 如果父进程中的线程 A 持有 Mutex，线程 B 调用
fork，子进程只保留调用 fork
的线程，但锁状态可能仍显示为已被持有。子进程再尝试获取该锁，就可能永久阻塞，因为原来持锁的线程没有在子进程中运行，也无法释放锁。

**CUDA Poison Fork：** CUDA Runtime 和 GPU Driver 内部维护 CUDA
Context、内部线程、锁、Driver 连接和 GPU 资源句柄。如果父进程已经初始化
CUDA，再 fork 子进程，子进程可能继承不完整的运行时状态，导致 CUDA
初始化失败、死锁、GPU 访问异常或 NCCL 初始化异常。因此 CUDA
多进程场景通常推荐使用 `spawn` 或 `forkserver`，避免在 CUDA 初始化后直接
fork。

**COW 内存开销：** fork
初期共享页面，但父子进程分别修改大量页面后，物理内存占用仍可能显著增长。

参考：[PyTorch Multiprocessing Best
Practices](https://docs.pytorch.org/docs/stable/notes/multiprocessing.html)。

## 2.3 exec：执行另一个程序

fork 创建子进程，exec 让当前进程执行另一个程序：

``` c
execlp("python", "python", "train.py", NULL);
```

exec 会替换当前进程的程序映像。二者经常组合：

``` text
Parent -> fork() -> Child -> exec() -> python train.py
```

-   fork：创建新进程。
-   exec：替换当前进程执行的程序。

## 2.4 spawn：启动新的 Python 解释器

Python multiprocessing 提供 spawn 启动方式：

``` python
import multiprocessing as mp

ctx = mp.get_context("spawn")
p = ctx.Process(target=worker)
p.start()
p.join()
```

spawn 会启动新的 Python 解释器并初始化运行环境，不是简单复制父进程当前的
Python 对象和 CUDA Runtime 状态。

其特点是隔离性较好，适合复杂多线程程序和 CUDA
多进程场景，但启动成本通常高于
fork。入口函数需要能够被子进程导入，参数通常需要支持序列化。由于 spawn
会重新导入主模块，通常需要使用：

``` python
if __name__ == "__main__":
    ...
```

  维度           fork                   spawn
  -------------- ---------------------- ----------------------
  创建方式       复制当前进程           新建 Python 解释器
  内存           初始使用 COW           不继承父进程普通对象
  多线程安全性   风险较高               相对更安全
  CUDA 场景      不推荐在初始化后使用   推荐
  启动成本       通常较低               通常较高

------------------------------------------------------------------------

## 三、multiprocessing 与 subprocess

二者都能创建和管理子进程，但定位不同：

-   `multiprocessing`：在 Python 程序内部创建多个进程，让它们并行执行
    Python 函数。
-   `subprocess`：从 Python 程序中启动和管理外部程序，例如 Python
    脚本、Shell 命令或 C++ 可执行文件。

### 3.1 multiprocessing

``` python
from multiprocessing import Process

def worker(rank):
    print(f"Worker {rank} started")

if __name__ == "__main__":
    processes = []
    for rank in range(4):
        p = Process(target=worker, args=(rank,))
        p.start()
        processes.append(p)

    for p in processes:
        p.join()
```

主要操作：

  方法          含义
  ------------- ----------------------------
  `Process()`   创建进程管理对象，尚未启动
  `start()`     真正启动子进程
  `join()`      等待子进程结束

multiprocessing 提供 Queue、Pipe、Event、Lock、Semaphore 和 Shared
Memory 等 IPC 机制。

### 3.2 subprocess

``` python
import subprocess

p = subprocess.Popen(["python", "train.py"])
print("Worker PID:", p.pid)
p.wait()
```

`Popen` 是启动和管理外部程序的核心接口。

  接口              作用
  ----------------- ----------------------------
  `Popen()`         创建并启动外部进程
  `pid`             获取子进程 PID
  `poll()`          非阻塞检查进程是否退出
  `wait()`          等待进程结束
  `terminate()`     发送终止信号
  `kill()`          强制终止
  `communicate()`   处理输入输出并等待进程结束

也可以传递环境变量：

``` python
import subprocess
import os

env = os.environ.copy()
env["RANK"] = "0"
env["WORLD_SIZE"] = "4"
env["LOCAL_RANK"] = "0"

p = subprocess.Popen(["python", "train.py"], env=env)
```

### 3.3 对比

  维度       multiprocessing               subprocess
  ---------- ----------------------------- ----------------------------------
  核心用途   Python 函数并行执行           启动外部程序
  入口       Python Callable               脚本或二进制
  进程对象   Process                       Popen
  启动方式   fork / spawn / forkserver     Popen 底层进程创建机制
  等待       join                          wait
  状态检查   is_alive / exitcode           poll
  IPC        Queue / Pipe / SharedMemory   stdin / stdout / stderr / 管道等

------------------------------------------------------------------------

## 四、PyTorch Elastic 的 PContext 抽象

DLRover 的 `ElasticTrainingAgent` 继承 PyTorch 的
`LocalElasticAgent`，复用 PyTorch Elastic 的进程管理机制。

核心调用：

``` python
self._pcontext = start_processes(
    name=spec.role,
    entrypoint=spec.entrypoint,
    args=args,
    envs=envs,
    start_method=self._start_method,
)
```

### 4.1 PContext 是什么？

PContext 是 PyTorch Elastic 提供的进程管理抽象，用于屏蔽 multiprocessing
和 subprocess 的差异，提供统一的进程生命周期管理接口。

``` text
PContext
   |
   +---- MultiprocessContext
   |
   +---- SubprocessContext
```

-   `MultiprocessContext`：管理 Python 函数进程。
-   `SubprocessContext`：管理脚本和外部可执行程序。

如果入口是 Python 函数，通常走：

``` text
ElasticTrainingAgent
  -> start_processes()
  -> MultiprocessContext
  -> multiprocessing
  -> Python Worker
```

如果入口是训练脚本路径，通常走：

``` text
ElasticTrainingAgent
  -> start_processes()
  -> SubprocessContext
  -> subprocess.Popen()
  -> python train.py
  -> Python Worker
```

因此，不能仅仅因为 DLRover 的 `start_method` 默认是
`"spawn"`，就认为所有训练 Worker 都通过 multiprocessing spawn
创建。字符串形式的脚本入口通常进入 SubprocessContext 路径。

### 4.2 PContext 的主要能力

  方法        作用
  ----------- ------------------
  `start()`   启动底层进程
  `pids()`    获取 Worker PID
  `wait()`    等待进程执行结果
  `close()`   关闭进程
  `_poll()`   内部检查进程状态

不同 PyTorch 版本的具体实现可能存在差异，尤其需要区分 PContext
的公共接口和子类内部的 `_poll()`。

------------------------------------------------------------------------

## 五、poll、wait、join：进程监控与回收

### 5.1 poll：非阻塞检查

``` python
p = subprocess.Popen(["python", "train.py"])
exit_code = p.poll()
```

返回：

-   `None`：进程还在运行。
-   `0`：进程正常退出。
-   非零整数：异常退出或被信号终止。

poll 不会一直等待进程结束，适合 Agent 周期性检查多个 Worker。

### 5.2 wait：等待 subprocess 结束

``` python
p = subprocess.Popen(["python", "train.py"])
exit_code = p.wait()
```

wait
会阻塞当前线程，直到子进程退出，然后返回退出码，并完成底层子进程退出状态的回收。

### 5.3 join：等待 multiprocessing 子进程

``` python
from multiprocessing import Process

p = Process(target=worker)
p.start()
p.join()
```

join 的主要作用是等待 multiprocessing 子进程结束。也可以设置超时：

``` python
p.join(timeout=5)
```

`join(timeout=5)` 超时并不代表子进程自动退出，只是父进程停止等待。

### 5.4 对比

  方法   所属接口                  是否阻塞   用途
  ------ ------------------------- ---------- --------------------
  poll   Popen                     否         检查进程状态
  wait   Popen                     是         等待并回收进程状态
  join   multiprocessing.Process   是         等待子进程结束

在 PyTorch Elastic 中，SubprocessContext 内部会调用各个 Popen 对象的
`poll()` 检查进程；MultiprocessContext 会使用 multiprocessing
的进程管理机制。

------------------------------------------------------------------------

## 六、DLRover 如何利用 PContext 管理 Worker？

假设一个节点使用 4 张 GPU：

``` text
ElasticTrainingAgent
    |
    +---- Rank 0
    +---- Rank 1
    +---- Rank 2
    +---- Rank 3
```

### 6.1 创建 Worker

DLRover 调用 `start_processes()`，返回 PContext。

### 6.2 获取 PID

``` python
self._pcontext.pids()
```

例如：

``` python
{
    0: 1001,
    1: 1002,
    2: 1003,
    3: 1004,
}
```

建立 Local Rank 和操作系统 PID 的映射关系。

### 6.3 监控 Worker

DLRover 的 `_invoke_run()` 中会周期性调用：

``` python
run_result = self._monitor_workers(self._worker_group)
```

对于 SubprocessContext，底层通过各个 Popen 对象的 `poll()`
检查进程退出状态。

例如：

``` text
Rank 0：None
Rank 1：None
Rank 2：-9
Rank 3：None
```

SubprocessContext 发现 Rank 2
异常退出后，会关闭仍在运行的其他本地进程，并汇总失败信息，返回
RunProcsResult。

Agent 根据运行结果更新 WorkerGroup 状态，进入后续故障诊断和恢复逻辑。

### 6.4 停止 Worker

DLRover 的 `_stop_workers()` 会调用父类进程管理逻辑，并进一步清理孤儿
Worker。典型过程：

``` text
发送 SIGTERM
      |
      v
等待进程退出
      |
      v
是否超时？
   /      \\
  否       是
  |         |
  v         v
正常结束  发送 SIGKILL
              |
              v
          等待退出
```

------------------------------------------------------------------------

## 七、孤儿进程、僵尸进程与 PID 1

### 7.1 孤儿进程 Orphan Process

假设：

``` text
Agent
   |
   +---- Rank 0
           |
           +---- DataLoader Worker
```

如果 Agent 或 Rank 0 意外退出，但 DataLoader Worker
仍然存活，它可能成为孤儿进程。

Linux 会将孤儿进程重新托管给当前 PID Namespace 中的 PID 1，或者最近的
Child Subreaper。孤儿进程仍然可以继续执行。

### 7.2 僵尸进程 Zombie Process

如果 Rank 0 已经退出，但 Agent 尚未调用 wait/waitpid
回收它的退出状态，这时 Rank 0 可能处于 Zombie 状态。

  维度                Orphan         Zombie
  ------------------- -------------- ----------------
  是否仍在运行        是             否
  是否消耗 CPU 执行   可能           不会
  主要问题            原父进程消失   退出状态未回收
  处理方式            终止或接管     wait / waitpid

### 7.3 PID 1

PID 1 是当前 PID Namespace 中的第一个进程。普通主机上通常是
systemd；Kubernetes 容器中可能是 Python Agent、Shell、tini
或其他容器入口程序。

不能默认 Agent 一定是 PID 1。

### 7.4 Child Subreaper

Linux 提供：

``` c
prctl(PR_SET_CHILD_SUBREAPER, 1);
```

允许普通进程接管其后代中变成孤儿的进程。

Subreaper
只改变孤儿进程的重新托管关系，不会自动杀死子进程。接管后仍然需要通过
waitpid 回收已经退出的子进程。

### 7.5 DLRover 的孤儿进程清理

DLRover 的 `training.py` 中有类似逻辑：

``` python
def _stop_orphan_workers(self, wg):
    for p in psutil.process_iter():
        if (
            p.ppid() == 1
            and env_utils.is_worker_process(p.pid)
        ):
            os.kill(p.pid, signal.SIGKILL)
```

它主要做两件事：

1.  检查 PPID 是否为 1。
2.  判断进程是否属于 DLRover Worker。

匹配后使用 SIGKILL 清理遗留进程。

需要注意，PPID=1 是这段实现使用的筛选条件，不是 Linux
判断所有孤儿进程的通用规则。如果孤儿进程被 Subreaper 接管，PPID
可能是其他值。

### 7.6 DLRover 的停止超时保护

DLRover 还实现了 `_stop_timeout_handler()`。

其核心逻辑：

1.  收集子进程 PID。
2.  获取进程组 PGID。
3.  尝试通过 `pkill -9 -g PGID` 清理子进程组。
4.  如果仍有子进程存活，进一步清理 Agent 所在进程组。
5.  抛出停止超时异常。

GPU Driver、网络设备或内核态资源异常可能导致进程进入 D
State（不可中断睡眠）。即使发送 SIGKILL，也不保证进程立即退出。因此
DLRover 需要停止超时保护，避免 Agent 永久阻塞。

------------------------------------------------------------------------

## 八、共享内存：多个进程如何访问同一份数据？

### 8.1 共享内存的底层原理

每个进程有独立的虚拟地址空间。

共享内存的核心思想是：

**操作系统将同一组物理内存页映射到多个进程各自的虚拟地址空间。**

``` text
Process A                 Process B
Virtual Address           Virtual Address

0x1000                    0x8000
   |                         |
   +------------+------------+
                |
                v
        Same Physical Pages
```

两个进程看到的虚拟地址可以不同，但最终访问的是相同的物理内存页面。

### 8.2 Linux mmap

Linux 提供 `mmap()`，将文件或共享内存对象映射到进程的虚拟地址空间：

``` c
void *ptr = mmap(
    NULL,
    size,
    PROT_READ | PROT_WRITE,
    MAP_SHARED,
    fd,
    0
);
```

POSIX Shared Memory 常用 `shm_open()`、`ftruncate()`、`mmap()`。

Linux 中 `/dev/shm` 通常基于 tmpfs 实现，可以通过以下命令查看：

``` bash
df -h /dev/shm
```

共享内存属于宿主机运行内存，而不是 GPU 显存。

### 8.3 spawn 为什么也能使用共享内存？

共享内存不依赖 fork。即使子进程使用 spawn
创建，也可以通过共享内存名称重新打开同一个对象。

父进程：

``` python
from multiprocessing.shared_memory import SharedMemory

shm = SharedMemory(
    name="training_checkpoint",
    create=True,
    size=1024 * 1024,
)
```

子进程：

``` python
shm = SharedMemory(
    name="training_checkpoint",
    create=False,
)
```

子进程通过名称找到已有共享内存对象，再映射到自己的虚拟地址空间。

-   fork：可以继承已有的内存映射。
-   spawn：可以重新打开已有的共享内存对象。

### 8.4 共享内存为什么还需要 Lock？

共享内存只解决数据可见性，并不保证并发访问安全。

如果一个进程正在写入模型参数，另一个进程同时读取，就可能得到不完整的数据。因此需要
Mutex、Semaphore、Condition Variable 或 Atomic Operation 等同步机制。

DLRover Flash Checkpoint 使用共享锁保护检查点共享内存的读写过程。

------------------------------------------------------------------------

## 九、DLRover Flash Checkpoint 如何使用共享内存？

重点源码：

-   `dlrover/python/elastic_agent/torch/ckpt_saver.py`
-   `dlrover/trainer/torch/flash_checkpoint/engine.py`

### 9.1 共享内存属于 Host RAM

  内存类型             用途
  -------------------- ---------------------------------
  GPU VRAM             模型参数、梯度、CUDA Tensor
  Host RAM             CPU 内存
  Host Shared Memory   Host RAM 中供多个进程共享的区域

典型数据流：

``` text
GPU VRAM
    |
    | GPU → CPU 数据复制
    v
Host Shared Memory
    |
    | Agent 读取
    v
Remote Storage
```

GPU 到 CPU
仍然需要数据复制。共享内存优化的是进程间的数据共享和后续持久化，不代表
GPU 显存到 CPU 内存零拷贝。

### 9.2 DLRover 的角色分工

训练进程侧：

``` python
self._shm_handler = SharedMemoryHandler(
    self.local_shard_id,
    host=False,
)
```

它连接已有共享内存，然后：

``` python
self._shm_handler.save_state_dict(state_dict)
```

将训练状态写入共享内存。

Agent 侧：

``` python
self._shm_handlers.append(
    SharedMemoryHandler(i)
)
```

创建对应的共享内存管理器，随后通过：

``` python
shm_handler.init_shared_memory(create=False)
```

打开已有的共享内存对象，并将数据持久化到远程存储。

### 9.3 为什么需要 TensorMeta？

共享内存本质上是一块字节缓冲区，不知道里面存储的是 Float32 Tensor、Int64
Tensor，还是某个矩阵。

因此 DLRover 需要记录：

``` python
TensorMeta(
    shape=value.shape,
    dtype=value.dtype,
    numel=value.numel(),
    offset=...,
)
```

  字段     含义
  -------- --------------------------
  shape    张量形状
  dtype    数据类型
  numel    元素数量
  offset   张量在共享内存中的偏移量

读取时：

``` python
torch.frombuffer(
    buffer,
    dtype=meta.dtype,
    count=meta.numel,
    offset=meta.offset,
).reshape(meta.shape)
```

就可以把共享内存中的字节重新解释为 Tensor。

### 9.4 为什么使用 Queue？

DLRover 同时使用 Shared Memory 和 Shared Queue。

  组件                   作用
  ---------------------- -----------------------------
  Shared Memory          存储实际模型和优化器 Tensor
  Shared Queue           传递保存事件和配置
  Shared Lock            保护并发读写
  AsyncCheckpointSaver   异步持久化

例如：

``` text
Shared Memory:
    Model Weight: 100 GB
    Optimizer State: 200 GB

Shared Queue:
    SAVE(step=1000)
```

训练进程把数据写入共享内存后，通过队列通知 Agent：

``` python
CheckpointEvent(
    type=SAVE,
    step=1000,
)
```

Agent 收到事件后读取共享内存。

队列传递的是通知，共享内存保存的是实际数据。

### 9.5 为什么由 Agent 异步保存？

训练进程自己负责远程存储写入时，可能因为存储延迟而阻塞训练。

DLRover 的设计：

``` text
Training Process
      |
      v
Copy to Shared Memory
      |
      +-----------> 继续训练
      |
      v
Notify Agent
      |
      v
AsyncCheckpointSaver
      |
      v
Remote Storage
```

训练进程完成共享内存快照后可以继续训练，Agent 在后台负责持久化。

如果某个训练 Worker 崩溃，只要 Agent
仍然存活，共享内存对象仍然有效，Agent 就有机会继续保存已有检查点。

但如果整台机器断电，共享内存也会丢失，因此仍然需要远程持久化存储。

------------------------------------------------------------------------

## 十、Signal：训练进程退出时如何抢救检查点？

Linux 提供信号机制：

  信号      含义
  --------- --------------------
  SIGTERM   请求进程正常终止
  SIGKILL   强制终止，无法捕获
  SIGINT    中断信号

DLRover 的 AsyncCheckpointSaver 注册了 SIGTERM Handler。其设计思路：

``` text
Worker 收到 SIGTERM
       |
       v
执行 Signal Handler
       |
       v
save_shm_to_storage()
       |
       v
尝试保存共享内存中的检查点
       |
       v
恢复原终止行为
       |
       v
Worker 退出
```

如果 Worker 收到 SIGKILL：

-   Python Signal Handler 不会执行。
-   Agent 可能仍然存活。
-   Agent 可以尝试保存已经存在的共享内存快照。

这是一种抢救机制，不保证每次都成功。如果共享内存状态不完整、锁无法获取、分片不一致或者机器已经断电，都可能无法完成保存。

------------------------------------------------------------------------

## 十一、DLRover 进程管理与 Checkpoint 完整架构

``` text
                   Kubernetes Pod
                         |
                         v
              ElasticTrainingAgent
                         |
              start_processes()
                         |
              +----------+----------+
              |                     |
              v                     v
      MultiprocessContext     SubprocessContext
              |                     |
              v                     v
       multiprocessing        subprocess.Popen
              |                     |
              +----------+----------+
                         |
                         v
                   PContext
                         |
                         v
                 Worker Processes
                  Rank 0 ... N
                         |
             +-----------+-----------+
             |                       |
             v                       v
       正常训练执行             进程异常退出
             |                       |
             v                       v
       Checkpoint             PContext 监控
             |                       |
             v                       v
      Host Shared Memory      FAILED / UNHEALTHY
             |                       |
             v                       v
     AsyncCheckpointSaver     _stop_workers()
             |                       |
             v                       v
       Remote Storage         SIGTERM / SIGKILL
                                     |
                                     v
                             _stop_orphan_workers()
                                     |
                                     v
                               重新初始化
                                     |
                                     v
                                Rendezvous
                                     |
                                     v
                              新 WorkerGroup
                                     |
                                     v
                             Checkpoint 恢复
                                     |
                                     v
                                继续训练
```

完整闭环可以概括为：

1.  Agent 负责启动和管理 Worker。
2.  PContext 屏蔽不同进程启动方式的差异。
3.  poll / wait / join 负责进程状态检查和退出回收。
4.  SIGTERM / SIGKILL 负责进程终止。
5.  孤儿进程清理负责处理异常遗留的训练进程。
6.  Shared Memory 负责跨进程共享 Checkpoint 数据。
7.  AsyncCheckpointSaver 负责异步持久化。
8.  Rendezvous 负责重新组织训练集群。
9.  新 WorkerGroup 恢复训练状态。

------------------------------------------------------------------------

## 十二、核心源码与参考资料

建议按照以下顺序阅读：

  -------------------------------------------------------------------------------------------------------------------------
  顺序                    项目 / 文件                                  重点
  ----------------------- -------------------------------------------- ----------------------------------------------------
  1                       Python multiprocessing                       Process、Queue、SharedMemory

  2                       Python subprocess                            Popen、poll、wait

  3                       PyTorch `multiprocessing/api.py`             PContext、MultiprocessContext、SubprocessContext

  4                       PyTorch `local_elastic_agent.py`             Worker 启动、停止、监控

  5                       DLRover `elastic_agent/torch/training.py`    ElasticTrainingAgent、\_invoke_run、\_stop_workers

  6                       DLRover `elastic_agent/torch/ckpt_saver.py`  SharedMemoryHandler、AsyncCheckpointSaver

  7                       DLRover                                      CheckpointEngine、Shared Memory 写入
                          `trainer/torch/flash_checkpoint/engine.py`   
  -------------------------------------------------------------------------------------------------------------------------

官方资料：

-   [PyTorch Multiprocessing Best
    Practices](https://docs.pytorch.org/docs/stable/notes/multiprocessing.html)
-   [Python
    multiprocessing](https://docs.python.org/3/library/multiprocessing.html)
-   [Python
    subprocess](https://docs.python.org/3/library/subprocess.html)
-   [PyTorch
    Elastic](https://docs.pytorch.org/docs/stable/distributed.elastic.html)
-   [DLRover
    GitHub](https://github.com/intelligent-machine-learning/dlrover)

------------------------------------------------------------------------

## 十三、总结

本文最重要的知识不是记住多少个 Python
API，而是建立一套完整的运行时模型。

**进程创建：** fork 是复制当前进程，spawn 是启动新的 Python 解释器，exec
是替换进程执行的程序映像。

**进程管理：** multiprocessing 管理 Python 函数进程，subprocess
管理外部程序，PContext 统一封装两者。

**进程生命周期：** poll 用于检查，wait 和 join 用于等待，SIGTERM 和
SIGKILL 用于终止，waitpid 用于回收退出状态。

**异常清理：** 孤儿进程与僵尸进程不同，PID 1 和 Child Subreaper
负责孤儿进程重新托管，DLRover 通过 PContext 和额外清理逻辑处理遗留
Worker。

**进程间共享：**
共享内存基于操作系统的内存映射机制，多个进程可以访问同一组物理内存页面。它与
fork、spawn 是相互独立的机制。

**训练容错：** DLRover
将进程管理、故障诊断、共享内存和异步检查点结合起来，使训练 Worker
即使发生异常，也有机会通过重启和 Checkpoint 恢复继续执行。

最终可以用一句话概括：

**DLRover 的 ElasticTrainingAgent 是训练进程的管理者，PContext
是它的进程管理抽象，而 Shared Memory 和 AsyncCheckpointSaver
则为训练进程故障后的状态保护提供了基础设施。**

## 附录：本地实验与结果

下面三个实验依次检查子进程能看见什么、哪个接口报告进程失败，以及写入进程退出后哪份快照还能读取。实测日期为 2026-12-09，环境为 macOS 15.7.3（arm64）、CPython 3.11.13、PyTorch 2.8.0 和 DLRover v0.6.1。三个实验均使用本机 CPU，各独立运行三次，断言全部通过。范围限于单机进程和主机共享内存，Linux PID 1、子收割器、GPU 到主机的复制、多机重启和远端存储仍需在相应环境下验证。

### 实验一：父进程把变量改成 99，子进程第一次读到几？

脚本在模块顶层定义普通变量，初始值是 7。父进程把它改成 99，再创建一块有名字的共享内存，把第一个字节设为 17。子进程有两个任务：把自己的普通变量改成 123，并按名称打开共享内存，把那个字节加 1。两轮只更换启动方式。为避免多线程库影响 fork，脚本在导入 PyTorch 前完成这组对照。

| 子进程启动方式 | 子进程第一次读到的普通变量 | 子进程改完以后，父进程的普通变量 | 父进程等子进程退出后读到的共享字节 |
| --- | ---: | ---: | ---: |
| fork | 99 | 99 | 18 |
| spawn | 7 | 99 | 18 |

fork 的子进程从父进程当时的内存状态开始，spawn 的子进程启动新解释器，重新执行模块顶层的初始化。两轮中，子进程赋的 123 都只留在自己的地址空间。共享字节却两次从 17 变成 18，因为父子进程打开了同一个有名字的内存对象。实验只有一个写者，父进程在 `join()` 后才读；多进程同时修改同一个字节还需要另行同步。[Python 3.11 共享内存文档](https://docs.python.org/3.11/library/multiprocessing.shared_memory.html)

### 实验二：一个 rank 退出后，谁报告失败，另一个 rank 去了哪里？

用 PyTorch Elastic 的 `start_processes()` 启动两个本地 worker。两个进程都先写下自己的 PID，再等父进程放行。父进程核对 `ctx.pids()` 与两个 worker 自报的 PID，并执行一次 `ctx.wait(timeout=0)`。此时两个进程都在等，返回值是 `None`。

放行后，rank 1 以退出码 17 结束，rank 0 留在等待循环。父进程调用 `ctx.wait()` 取得整组结果。第二轮仅把启动入口从 Python 函数换成解释器可执行文件。

| 入口 | 实际返回的上下文 | 失败结果中的本地 rank 与退出码 | 等待结束后仍存在的原 worker PID |
| --- | --- | --- | ---: |
| Python 函数，使用 spawn | `MultiprocessContext` | `{1: 17}` | 0 / 2 |
| Python 解释器执行脚本 | `SubprocessContext` | `{1: 17}` | 0 / 2 |

这里的 `{1: 17}` 只有一项。rank 0 原本还在等待，待 `wait()` 返回，我们逐个检查两个已记录的 PID，系统对两者都返回进程不存在。排查现场时，失败列表可以用来定位触发这次失败的 worker；想知道同组其他进程是否还活着，要结合进程状态来判断。本实验在本地进程组结束处停止，未启动上层 Agent 的重试循环。[PyTorch 2.8 Elastic 多进程接口](https://docs.pytorch.org/docs/2.8/elastic/multiprocessing.html)

### 实验三：同样以 17 退出，为什么只有一次能读回第 42 步？

让父进程保留 DLRover 的 `SharedMemoryHandler(host=True)`，另起独立的 Python 进程，以 `host=False` 写入快照。两轮都写第 42 步，使用完全相同的两个 CPU 张量。四个 `float32` 权重 `[1, 2, 3, 4]` 占前 16 字节，一个 `int64` 更新次数 `[42]` 占接下来的 8 字节。完整写入时读到的两个张量偏移分别是 0 和 16。

两轮各用一份全新的共享内存。第一轮让 `save_state_dict()` 正常返回，写入进程随即调用 `os._exit(17)`。第二轮在测试进程中给 DLRover 的张量复制函数加一个故障注入点：先用原函数写完第一个张量，再立即以 17 退出。父进程等写入进程结束后，通过真实的 `load_state_dict()` 读取。

| 写入进程退出的位置 | 退出码 | 读取端看到的 `writing_shm` | 读取结果 |
| --- | ---: | --- | --- |
| 两个张量写完，保存函数已返回 | 17 | `False` | step 42，权重 `[1.0, 2.0, 3.0, 4.0]`，更新次数 `[42]` |
| 第一个张量刚写完 | 17 | `True` | 空字典 `{}` |

两个退出码相同，恢复结果却不同。v0.6.1 的写入端先发布 `writing_shm=True`，复制张量，最后才把标志改回 `False`。中途退出时，共享内存里已经有一部分权重，但读取端检查到写入尚未结束，直接返回空字典。这次测试验证的是留在同一台主机上的单个分片。要确认它已成为可供其他节点恢复的持久化检查点，还要另外核对各分片及持久化结果。[DLRover v0.6.1 的写入与读取实现](https://github.com/intelligent-machine-learning/dlrover/blob/75644f4629bd9ab86ac1b5711b4d21117551dce4/dlrover/python/elastic_agent/torch/ckpt_saver.py#L303-L360)

### 复现方法

下载脚本，在支持 fork 和 POSIX 共享内存的环境中，用新的 Python 3.11 虚拟环境运行。脚本会创建专用临时目录、作业标识和本地通信端点，退出前清理本次实验创建的共享内存。每次运行覆盖上述三组对照。[下载完整实验脚本](/examples/dlrover-process-shm.py)

```bash
python3.11 -m venv .venv
. .venv/bin/activate
python -m pip install 'torch==2.8.0' 'numpy<3' 'protobuf<6' \
  'dlrover[k8s] @ git+https://github.com/intelligent-machine-learning/dlrover.git@75644f4629bd9ab86ac1b5711b4d21117551dce4'
python dlrover-process-shm.py
```
