---
title: "宿主机上找不到 Python，它的指令是谁执行的？从 Kata 读懂 QEMU 和 KVM"
date: 2026-12-22 18:38:03
categories:
  - Linux
tags:
  - 虚拟化
  - KVM
  - QEMU
  - Kata Containers
  - Kubernetes
description: "从宿主机的一张进程表出发，跟踪 QEMU 创建 vCPU、调用 KVM_RUN 和处理 VM Exit 的过程，再看 CPU 配额与文件读取。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---

假设一个 Pod 里跑着 `python3 worker.py`。你进容器看，Python 正在消耗 CPU。回到节点上执行 `ps`，却只找到一个忙碌的 `qemu-system-x86_64`，连 `worker.py` 的影子都没有。

如果这个 Pod 用的是 runc，你大概会怀疑自己进错了节点，或者查错了 PID。换成使用 QEMU + KVM 的 Kata Pod，这个现象完全正常。

更有意思的是，**宿主机的进程表里没有这个 Python 进程，宿主机的物理 CPU 却在直接执行它的机器指令。** 这两件事如何同时成立？

<!-- more -->

下面以 x86-64 Linux、QEMU 9.2.0 和 Linux 6.6 的 KVM 源码为例。先用一个不需要磁盘镜像的实验，看看一台虚拟机还没执行第一条指令时，宿主机上已经有什么。再让 CPU 跑起来，追踪一次系统调用和一次设备访问。

## 1. 同一个 Python 进程，在哪张进程表里？

先看一个普通的 runc 容器。容器里 Python 的 PID 可能是 1，到了宿主机上变成 28104。Linux 内核只管理一个进程，在不同的 PID Namespace 里给了它不同的编号。位于初始 PID Namespace 且具备相应权限的宿主机进程，可以看到后代 Namespace 里的进程。

Kata 通常为一个 Pod 启动一台轻量虚拟机。下文把虚拟机称为 Guest，把运行它的宿主机称为 Host。Guest 有自己的 Linux 内核。Guest 里的 `kata-agent` 创建容器，Guest 内核负责创建和调度 Python 进程。Host 内核则负责调度承载这台虚拟机的 QEMU 线程。

```mermaid
flowchart TD
    subgraph R["runc · 共享宿主机内核"]
        RP["容器内 Python，PID 1"] -->|"同一个任务"| HP["Host 可见，PID 28104"]
    end
    subgraph K["Kata · 独立 Guest 内核"]
        KP["容器内 Python，PID 1"] --> GK["Guest 内核调度"]
        GK --> VC["虚拟 CPU"]
        VC -.->|"由宿主机线程驱动"| QT["QEMU 的 vCPU 线程"]
    end
    HP --> HS["Host 内核调度"]
    QT --> HS
    HS --> CPU["物理 CPU"]
```

图中实线表示任务的可见性或调度关系，虚线跨过了两个内核的边界。Host 里没有一个 PID 可以直接对应到 Guest 里的 Python。等下一个时间片到来，同一个 vCPU 也可能转去运行 Guest 里的 Bash。

这能解释两个常见现象。

- 在宿主机上用 `nsenter` 进入 QEMU 进程的 Namespace，看到的仍是宿主机内核管理的环境。即使两侧的 `/proc/$$/ns/pid` 恰好显示相同编号，也不能跨内核认定它们是同一个 Namespace。
- `kubectl exec` 依然能在容器里启动命令。Kata 的宿主机运行时可以通过通信通道把请求交给 Guest 里的 `kata-agent`，由它在目标容器环境中创建进程。

虚拟机内部仍然需要 Namespace 和 cgroup。比如同一 Pod 的业务容器和日志容器可以共享网络，各用各的根文件系统，默认也有独立的进程视图。Host 侧则可以用 cgroup 约束 QEMU 所在的一组线程。

## 2. 先创建两个 vCPU，暂时别让它们跑

这里有两个主要角色。

**QEMU** 是运行在宿主机用户态的虚拟机监控器（VMM）。它决定这台机器有几颗虚拟 CPU、多大内存、哪些设备，负责加载启动所需内容，并把虚拟设备接到相应的后端。

**KVM**（Kernel-based Virtual Machine）是 Linux 的内核虚拟化子系统。它提供创建虚拟机和虚拟 CPU 的接口，借助 Intel VT-x、AMD-V 等硬件能力执行 Guest 代码，管理内存映射和需要拦截的事件。

可以先把它们的分工放到一个实验里看。

### 终端 A，创建一台暂停的虚拟机

在一台允许使用 KVM 的 x86-64 Linux 测试机上准备两个终端。需要安装带 KVM 支持的 `qemu-system-x86_64`，当前用户对 `/dev/kvm` 有读写权限。文中的输出均为示意，编号会随环境变化。

```bash
uname -m
ls -l /dev/kvm
qemu-system-x86_64 -accel help
```

加速器列表里有 `kvm`，说明这个 QEMU 构建包含 KVM 支持。当前用户能否真正启动虚拟机，还要看下面的命令。

```bash
bash -c '
    printf "QEMU PID = %s\n" "$$"
    exec qemu-system-x86_64 \
        -accel kvm -cpu host -smp 2 -m 256M \
        -nodefaults -display none -monitor stdio -S
'
```

为什么可以在启动 QEMU **之前** 打印它的 PID？这里用了一次 `exec`。子 Shell 用 QEMU 替换自己的程序映像，PID 保持不变。外面的交互式 Shell 还在，实验结束后会回到原来的提示符。

`-smp 2` 创建两个 vCPU，`-m 256M` 配置 256 MiB 内存。最关键的是大写的 `-S`，它让 QEMU 完成机器初始化后先不启动 CPU。因此不用准备系统盘，也不用安装 Guest Linux。

当终端出现 `(qemu)` 提示符，依次输入以下命令。这里是 QEMU Monitor，已经离开了 Bash。

```text
info kvm
info status
info cpus
```

确认 KVM 已启用、虚拟机处在启动前的暂停状态。`info cpus` 的[输出实现](https://github.com/qemu/qemu/blob/v9.2.0/hw/core/machine-hmp-cmds.c#L28-L47)会把虚拟 CPU 编号和对应的宿主机线程 ID 打印在同一行。

```text
* CPU #0: thread_id=42003
  CPU #1: thread_id=42004
```

记下这两个 `thread_id`，保持终端 A 打开。

### 终端 B，从 /proc 查找这台机器

把下面的 `42000` 换成终端 A 打印的 QEMU PID。两个终端使用同一台主机、同一用户和同一 PID Namespace。

```bash
pid=42000
ps -L -p "$pid" -o pid,tid,psr,stat,comm
ls -l "/proc/$pid/fd" | grep -E '/dev/kvm|kvm-vm|kvm-vcpu'
```

第一条命令展开线程。只摘出最值得看的几行，输出可能是这样。

```text
  PID   TID PSR STAT COMMAND
42000 42000   3 Sl+  qemu-system-x86
42000 42003   5 Sl+  CPU 0/KVM
42000 42004   2 Sl+  CPU 1/KVM
```

对照终端 A 的 `info cpus`，找到相同的线程 ID。这里有三个容易混淆的数字。

| 数字 | 谁分配或记录 | 表示什么 |
| --- | --- | --- |
| `0` | QEMU | 这台虚拟机里的第一个 vCPU |
| `42003` | Host Linux | 驱动这个 vCPU 的线程 ID |
| `5` | Host 调度器 | 该线程最近一次运行所在的逻辑 CPU 编号 |

`PSR=5` 只是一次观察。宿主机下一次调度这个线程时，可以换到另一颗允许使用的逻辑 CPU 上。

第二条命令列出文件描述符（FD）。省略权限和时间列后，可能看到下面几项。

```text
 9 -> /dev/kvm
10 -> anon_inode:kvm-vm
14 -> anon_inode:kvm-vcpu:0
15 -> anon_inode:kvm-vcpu:1
```

内核版本会影响显示名称。重点看右边的对象，左边的 FD 编号由进程打开文件的顺序决定。比如 `14` 是 QEMU 进程里的文件描述符，`0` 是该 vCPU 的标识，`42003` 才是线程 ID。

最后回到终端 A，在本次实验的 `(qemu)` 提示符下输入 `quit`，关闭这台测试虚拟机。

**此时我们已经看到了两个 vCPU 线程和相应的内核对象。整个实验中，Guest 操作系统连启动都还没开始。** 因此，vCPU 线程的存在只能证明虚拟 CPU 已经创建，单凭它无法判断 Guest 是否启动成功，更无法判断 Python 是否在工作。

## 3. 从一个 FD 到一台虚拟机

平时调用 `open("data.txt", ...)`，内核返回一个整数。进程拿这个整数去查自己的 FD 表，找到打开的文件。KVM 沿用了这套接口，一个 FD 也能指向内核里的 VM 或 vCPU 对象。

实验中只有第一项来自 `open("/dev/kvm", ...)`。后面的 FD 由 `ioctl()` 创建。可以把 `ioctl(fd, request, arg)` 理解为向 FD 对应的对象发送一条控制命令。**命令发给哪个 FD，决定了你在操作哪一级对象。**

```mermaid
flowchart TD
    K["FD 9 · /dev/kvm"] -->|"KVM_CREATE_VM"| V["FD 10 · VM"]
    V -->|"KVM_SET_USER_MEMORY_REGION"| M["登记 Guest 内存范围"]
    V -->|"KVM_CREATE_VCPU，ID 0"| A["FD 14 · vCPU 0"]
    V -->|"KVM_CREATE_VCPU，ID 1"| B["FD 15 · vCPU 1"]
    A -->|"KVM_RUN"| R0["运行 vCPU 0"]
    B -->|"KVM_RUN"| R1["运行 vCPU 1"]
```

把[内核 KVM API](https://docs.kernel.org/virt/kvm/api.html)里的调用压缩成一段 C 伪代码，单个 vCPU 的关键步骤如下。为了看清 FD 关系，省略了能力检查、设备和中断控制器、启动代码装载、寄存器设置、异常处理与清理，不能直接拿去启动 Linux。

```c
int kvm_fd = open("/dev/kvm", O_RDWR | O_CLOEXEC);
int vm_fd = ioctl(kvm_fd, KVM_CREATE_VM, 0);

// 示意一段从 Guest 物理地址 0 开始的连续内存
size_t bytes = 256UL << 20;
void *ram = mmap(NULL, bytes, PROT_READ | PROT_WRITE,
                 MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);

struct kvm_userspace_memory_region slot = {
    .slot = 0,
    .guest_phys_addr = 0,
    .memory_size = bytes,
    .userspace_addr = (uintptr_t)ram,
};
ioctl(vm_fd, KVM_SET_USER_MEMORY_REGION, &slot);

int vcpu_fd = ioctl(vm_fd, KVM_CREATE_VCPU, 0);
int n = ioctl(kvm_fd, KVM_GET_VCPU_MMAP_SIZE, 0);
struct kvm_run *run = mmap(NULL, n, PROT_READ | PROT_WRITE,
                           MAP_SHARED, vcpu_fd, 0);

// 完成启动准备，在允许 vCPU 运行后发起一次执行
int rc = ioctl(vcpu_fd, KVM_RUN, 0);
```

代码里两次 `mmap()` 的用途完全不同。

- **第一次映射 Guest RAM。** QEMU 先在自己的地址空间取得一段内存，再告诉 KVM 这段内存对应 Guest 的哪段物理地址。上面用一段连续区域做示意，真实机器的内存布局还要为设备等保留地址范围。
- **第二次映射执行状态。** QEMU 和 KVM 都能访问这块区域。比如某次 `KVM_RUN` 成功返回、需要用户态处理设备访问时，QEMU 从 `run->exit_reason` 读出原因，再从对应字段取出地址、长度和数据。

这也解释了 `anon_inode`。Linux 可以给内核对象装上文件操作接口，却无需给每台虚拟机在磁盘上建立一个普通文件。Linux 6.6 的 [VM 创建代码](https://github.com/torvalds/linux/blob/v6.6/virt/kvm/kvm_main.c#L5076-L5110)和 [vCPU 文件创建代码](https://github.com/torvalds/linux/blob/v6.6/virt/kvm/kvm_main.c#L3898-L3914)就能找到实验中看到的名字。

### Python 的一次内存访问要经过 QEMU 吗？

假设 Python 读取一段已经在内存里的数据。以启用了 Intel EPT 或 AMD NPT 的常规虚拟机为例，地址转换分两步。

| 转换 | 映射由谁建立 | 解决的问题 |
| --- | --- | --- |
| Guest 虚拟地址 GVA → Guest 物理地址 GPA | Guest 内核维护的进程页表 | Python 访问的是 Guest 里的哪一页 |
| Guest 物理地址 GPA → Host 物理地址 HPA | KVM 管理的二阶段页表 | 这一页实际落在宿主机的哪一页上 |

第一次 `mmap()` 返回的 `ram` 则是 QEMU 在 **Host 用户态的虚拟地址**。KVM 用它定位支持这段 Guest RAM 的宿主机内存。映射就绪后，处理器能通过硬件页表遍历和地址转换缓存（TLB）完成普通访存，无需每次都让 QEMU 计算一遍地址。缺页或访问权限不满足时，才可能需要额外处理。

## 4. KVM_RUN 之后，物理 CPU 在执行谁的代码？

先把两个经常混在一起的动作分开。

1. **系统调用**。Python 从 Guest 用户态进入 Guest 内核态。例如 `read()` 需要 Guest Linux 检查文件描述符和缓冲区。
2. **VM Exit**。CPU 暂时离开 Guest 执行环境，把控制权交还给 Host 的虚拟化代码。例如 Guest 访问了一段由软件模拟的设备寄存器。

在 Intel VT-x 的术语中，VMX root / non-root 描述虚拟化执行环境，Ring 0 / Ring 3 描述特权级。这两个维度可以组合。

| 执行环境 | 用户态 Ring 3 | 内核态 Ring 0 |
| --- | --- | --- |
| Host，VMX root | QEMU | Host Linux、KVM |
| Guest，VMX non-root | Python 解释器 | Guest Linux |

从第二行左格进入右格，就足以完成一次普通系统调用。**进入 Guest 内核，不等于退出虚拟机。**

### 一次 VM Exit，可能有两种后续

QEMU 的 vCPU 线程调用 `KVM_RUN` 后，KVM 配好执行环境，通过 VM Entry 把 CPU 交给 Guest。只要没有需要拦截的事件，处理器就能直接执行 Guest 内核或用户程序的机器指令。对普通 CPython 程序来说，物理 CPU 执行的主要是解释器及其调用的原生代码。

```mermaid
sequenceDiagram
    participant Q as QEMU vCPU 线程
    participant K as Host 内核 KVM
    participant G as CPU 执行 Guest
    Q->>K: ioctl 调用 KVM_RUN
    K->>G: VM Entry
    G->>G: 应用计算，进入并返回 Guest 内核
    G->>K: VM Exit
    alt KVM 可在内核中处理
        K->>G: 直接重新进入 Guest
    else 需要用户态设备模型
        K-->>Q: KVM_RUN 返回
        Q->>Q: 按 exit_reason 处理设备访问
        Q->>K: 再次调用 KVM_RUN
        K->>G: 恢复 Guest 执行
    end
```

举两个具体例子。在常规 x86 KVM 环境里，Guest 查询 CPU 特性的 `CPUID` 指令可能触发 VM Exit，KVM 自己就可以生成结果。若访问某个需要 QEMU 模拟的设备寄存器，KVM 可以通过 `KVM_EXIT_MMIO` 把请求交回用户态。MMIO 指把设备寄存器映射到一段内存地址上，CPU 用读写这些地址的方式与设备交互。

所以，**一次 `KVM_RUN` 可以包含多次 VM Entry 和 VM Exit**。在用户态观察到的 `KVM_RUN` 返回次数，不能直接当作硬件 VM Exit 次数。线程收到信号也可能中断这次调用。

### 沿着调用链读源码

带着实验里的 `CPU 0/KVM` 去查源码，只需先看下面五处。

| 顺序 | 源码入口 | 重点看什么 |
| --- | --- | --- |
| 1 | [QEMU · kvm_start_vcpu_thread](https://github.com/qemu/qemu/blob/v9.2.0/accel/kvm/kvm-accel-ops.c#L65-L73) | 格式化线程名，创建宿主机线程 |
| 2 | [QEMU · kvm_vcpu_thread_fn](https://github.com/qemu/qemu/blob/v9.2.0/accel/kvm/kvm-accel-ops.c#L29-L62) | 记录线程 ID，初始化 vCPU，检查能否运行 |
| 3 | [QEMU · kvm_cpu_exec](https://github.com/qemu/qemu/blob/v9.2.0/accel/kvm/kvm-all.c#L3129-L3195) | 找到 `KVM_RUN`，再看返回后的 IO、MMIO 分支 |
| 4 | [Linux · kvm_vcpu_ioctl](https://github.com/torvalds/linux/blob/v6.6/virt/kvm/kvm_main.c#L4141-L4163) | 处理 `KVM_RUN`，转到体系结构相关实现 |
| 5 | [Linux x86 · vcpu_run](https://github.com/torvalds/linux/blob/v6.6/arch/x86/kvm/x86.c#L10961-L11024) | 跟进 `vcpu_enter_guest()`，看内核怎样决定继续执行或返回 |

回看实验里的大写 `-S`，第 2 步尤其有用。QEMU 可以先完成 vCPU 初始化，再检查 `cpu_can_run(cpu)`。这就解释了为什么虚拟机停在启动前，两个终端却已经能通过线程 ID 对上号了。

## 5. 为什么分了 4 个 vCPU，算力却只够 2 个核？

现在把实验机换成一台正在工作的 Kata 虚拟机。假设 Guest 有 4 个 vCPU，里面启动了 4 个持续计算的 Python 工作进程。

Guest 调度器可以让 4 个进程各占一个 vCPU。接下来还要看 Host 调度器能给 QEMU 的 4 个 vCPU 线程分配多少 CPU 时间。两边看到的负载可以同时成立。

举个可以手算的例子。假设这些线程位于同一个 cgroup v2 组，采用普通公平调度，这个组的 `cpu.max` 文件内容如下。

```text
200000 100000
```

两个值的单位都是微秒。每经过 100 毫秒，这个组总共可以消耗 200 毫秒的 CPU 时间。先忽略同组其他线程、突发额度和调度误差。

| 同时运行的 vCPU 线程数 | 每个线程运行多久 | 消耗的总 CPU 时间 |
| --- | --- | --- |
| 2 | 100 ms | 200 ms |
| 4 | 50 ms | 200 ms |

如果 4 个线程从周期开始就各占一颗逻辑 CPU，理想情况下只需 50 毫秒就会用完本周期预算。剩余时间里，Guest 可能仍有 4 个任务想跑，Host 却已经开始限流。**4 个 vCPU 描述并行执行的能力，2 核等价的配额描述一段时间内能消费的 CPU 总量。**

实际排查时，先从运行时确认目标 Pod 对应的 QEMU PID。在初始 cgroup Namespace、统一层级挂载到 `/sys/fs/cgroup` 的 Host 上，可以用下面的只读命令。这里的 PID 要换成正在运行的实例。

```bash
pid=52000
ps -L -p "$pid" -o pid,tid,psr,stat,comm
cat "/proc/$pid/cgroup"

cg=$(awk -F: '$1 == "0" && $2 == "" {print $3}' "/proc/$pid/cgroup")
if [ -n "$cg" ]; then
    dir="/sys/fs/cgroup$cg"
    if [ -r "$dir/cpu.max" ]; then
        cat "$dir/cpu.max"
    fi
    for sample in 1 2; do
        date
        grep -E '^(usage_usec|nr_periods|nr_throttled|throttled_usec) ' "$dir/cpu.stat"
        if [ "$sample" = 1 ]; then sleep 5; fi
    done
fi
```

看两次采样之间的增量。比如 5 秒内 `usage_usec` 增加约 1000 万，说明这段时间该组平均用掉了约 2 个逻辑 CPU 的计算时间。若 `nr_throttled` 同时持续增加，就有了该组发生带宽限流的证据。

还要查两处。其一，当前层的 `cpu.max` 即使是 `max 100000`，祖先 cgroup 仍可能有限额。其二，若运行时把线程分到了不同的组，可从 `/proc/<PID>/task/<TID>/cgroup` 核对具体 vCPU 线程。只凭 QEMU 进程的总 CPU 占用，无法判断是哪个 Guest 进程消耗了这些时间。

## 6. 读 4 KiB 文件，QEMU 会收到几次请求？

回到开头的 `worker.py`。假设工作目录由宿主机通过 virtiofs 共享给 Guest，Python 用下面这段代码读文件。

```python
import os

fd = os.open("/workspace/data.json", os.O_RDONLY)
try:
    data = os.read(fd, 4096)
finally:
    os.close(fd)
```

只看中间那次 `os.read()`。Python 传入的 FD 属于 Guest 里的 Python 进程，和实验里 QEMU 打开的 `kvm-vm`、`kvm-vcpu` FD 分属两套内核、两张 FD 表。

```mermaid
flowchart TD
    A["Guest 中的 os.read"] --> B["Guest 内核查 FD 和文件系统"]
    B --> C{"缓存能满足本次读取吗？"}
    C -->|"能"| D["从 Guest 页缓存取数据"]
    C -->|"需要后端读取"| E["virtiofs 驱动提交 FUSE 请求"]
    E --> F["共享队列 virtqueue"]
    F --> G["Host 上的 virtiofsd"]
    G --> H["Host 文件系统读取数据"]
    H --> I["完成请求，通知 Guest"]
    D --> J["Python 得到数据"]
    I --> J
```

在允许缓存且缓存仍有效的情况下，Guest 可以从页缓存返回数据，省去这次后端数据读取。如果需要后端，Guest 的 virtiofs 驱动会通过 virtqueue 提交请求，宿主机上的 `virtiofsd` 负责处理。若共享目录恰好挂载了 JuiceFS，接下来才进入宿主机上 JuiceFS 的读取路径。

在这种配置下，QEMU 参与虚拟设备和后端连接的建立，数据请求可以由独立的 `virtiofsd` 处理。即使 Guest 确实读到了宿主机上的数据，也未必能在 QEMU 主线程里观察到一次对应的 `read()`。

因此，**应用调用次数、Guest 文件系统请求次数、VM Exit 次数和后端存储读取次数没有固定的一一对应关系。** 缓存和预读会改变请求数量，设备后端的选择还会改变应该观察哪个进程。

## 7. 再看一次宿主机上的 ps

现在可以回答最初的问题了。Guest 内核记录了 Python 的 PID、地址空间和打开的文件。Host 内核记录了 QEMU 的线程和 KVM 对象。当 Host 调度器把一个 vCPU 线程调度到物理 CPU 上，这颗 CPU 就可以在 KVM 的控制下进入 Guest，继续执行 Python 解释器的机器指令。

这里还有两个可以分别替换的部件。QEMU 可以选择 TCG，用软件动态翻译 Guest 指令，例如在 ARM 主机上模拟 x86。KVM 也可以由其他 VMM 使用，例如 Firecracker 或 Cloud Hypervisor。排查前应确认具体的 Kata 后端，才能知道在节点上该找哪个进程。

| 想回答的问题 | 先去哪一侧看 | 先看什么 |
| --- | --- | --- |
| Python 还在运行吗？ | Guest 容器内 | `kubectl exec` 进入目标容器，检查进程和 `/proc` |
| 哪些宿主机线程在驱动 vCPU？ | Host | QEMU 的 `info cpus` 与 `ps -L`，按线程 ID 对照 |
| vCPU 线程有无被限流？ | Host | 对应线程及祖先 cgroup 的 `cpu.max`、`cpu.stat` 增量 |
| 共享文件读得慢，后端有没有收到请求？ | Guest 和 Host | 先确认挂载类型和缓存模式，再查 virtiofsd 与实际存储后端 |

下次遇到一个“消失”的 PID，先问一句，**这个 PID 是哪一个内核分配的？** 对 runc，你通常可以继续沿着 PID Namespace 找到同一进程。对 Kata，到了虚拟机边界，就要从宿主机的 QEMU 线程切换到 Guest 里的进程表。

## 参考资料

- [Kata Containers 架构与进程分布](https://github.com/kata-containers/kata-containers/blob/main/docs/design/architecture/README.md)及 [PID Namespace 的层级可见性](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html)
- [QEMU 系统模拟与加速器](https://www.qemu.org/docs/master/system/introduction.html)、[启动参数](https://www.qemu.org/docs/master/system/invocation.html)及 [Monitor 命令](https://www.qemu.org/docs/master/system/monitor.html)
- [Linux KVM API](https://docs.kernel.org/virt/kvm/api.html)及 [x86 KVM 的地址转换](https://docs.kernel.org/virt/kvm/x86/mmu.html)
- [QEMU 对 VM Exit 的解释与实例](https://www.qemu.org/2019/11/15/micro-optimizing-kvm-vmexits/)
- [Linux cgroup v2 的 CPU 控制器](https://docs.kernel.org/admin-guide/cgroup-v2.html#cpu)及 [ps 字段说明](https://man7.org/linux/man-pages/man1/ps.1.html)
- [Linux virtiofs 的请求传递](https://docs.kernel.org/filesystems/virtiofs.html)及 [FUSE 的缓存与直接 I/O](https://docs.kernel.org/filesystems/fuse/fuse-io.html)
