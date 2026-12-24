---
layout: post
title: "从 getpid() 到 GPU ioctl，读懂 gVisor 与 nvproxy"
date: 2026-12-24 19:26:11
categories: [AI Infra]
tags: [gVisor, Linux, 容器运行时, GPU, NVIDIA, IsaacSim]
description: "容器里能看到显卡，为什么 Isaac Sim 还可能渲染失败？从 getpid() 和管道实验入手，跟踪 systrap 如何把系统调用交给 Sentry，以及 nvproxy 怎样转换 GPU 请求里的文件描述符和指针。"
mermaid: true
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# 从 getpid() 到 GPU ioctl，读懂 gVisor 与 nvproxy

同一台 GPU 服务器，同一个镜像，只把容器运行时从 `runc` 换成 `runsc`。假设容器里能看到 `/dev/nvidia0`，`nvidia-smi` 也能列出显卡，为什么 Isaac Sim 还可能在相机渲染时失败？

要找出故障发生在哪一层，可以从一次驱动请求入手。驱动库把命令发给一个打开的设备，沙箱需要先回答三个问题。

1. 应用执行 `syscall` 指令时，谁拿到了控制权？
2. 应用说的「文件描述符 7」，在宿主机上指向哪个设备？
3. 如果命令参数里还藏着另一个文件描述符，或者一个指向应用内存的指针，谁来转换它？

**gVisor 的应用内核 Sentry 负责理解系统调用。Sentry 内部的 nvproxy 负责理解 NVIDIA 设备请求。最终操作 GPU 的仍是宿主机上的 NVIDIA 内核驱动。**

本文从一次 `getpid()` 开始，经过一个不用 GPU 就能做的管道实验，最后跟踪真实的 NVIDIA 命令 `NV_ESC_REGISTER_FD`，从应用一路读到宿主机驱动。

> **阅读范围**　以 Linux x86-64、gVisor [release-20261130.0](https://github.com/gvisor/gvisor/tree/release-20261130.0) 为例，驱动侧对照 NVIDIA [595.112.07](https://github.com/NVIDIA/open-gpu-kernel-modules/tree/595.112.07)。文中的源码链接固定到这两个版本。示例中的 FD 数字用于解释映射关系，实际运行时由各自的文件描述符表分配。

## 1. 一个容器里，谁在扮演内核？

下文把运行容器的 Linux 节点称为宿主机，并用 FD（文件描述符）表示进程用来引用已打开文件或设备的编号。应用程序通过**系统调用**向操作系统请求服务。打开文件用 `openat()`，查询当前进程号用 `getpid()`，向设备发送控制命令常用 `ioctl()`。

普通容器中的进程执行 `getpid()` 时，宿主机 Linux 会根据进程所在的 PID 命名空间返回结果。换用 gVisor 后，应用仍然调用相同的接口，计算结果的工作却交给了 **Sentry**。

Sentry 是用 Go 编写的应用内核。它维护沙箱里的进程、线程、地址空间、文件描述符表和网络状态。对应用来说，Sentry 提供 Linux 接口。对宿主机来说，Sentry 自己也是运行在用户态、受到权限和系统调用规则约束的进程。

### 1.1 先区分创建沙箱和运行应用

假设 Kubernetes 已经为 Pod 选中了使用 `runsc` 的运行时。图中虚线代表启动和配置，实线代表应用运行后可能经过的路径。

```mermaid
flowchart TD
    R["containerd 与运行时 shim"] -.-> S["runsc 创建沙箱"]
    S -.-> K
    S -.-> G["Gofer 文件系统代理"]
    subgraph Box["一个 gVisor 沙箱"]
        A["应用与用户态驱动库"] --> P["Platform 捕获系统调用"]
        subgraph Sent["Sentry 应用内核"]
            K["按系统调用号分发"]
            T["进程与内存管理"]
            F["虚拟文件系统 VFS"]
            N["网络协议栈 Netstack"]
            V["NVIDIA 设备代理 nvproxy"]
            K --> T
            K --> F
            K --> N
            F -->|GPU 设备| V
        end
        P --> K
    end
    F -->|部分文件操作| G
    G --> H["宿主机 Linux"]
    N -->|网络端点| H
    V -->|允许的设备请求| D["宿主机 NVIDIA 内核驱动"]
    D --> GPU["物理 GPU"]
```

图中把 NVIDIA 模块单独画出，便于追踪 GPU 请求。它实际运行在宿主机 Linux 内核中。图中省略了 Sentry 自身为调度、内存映射等操作使用的宿主机接口。

| 组件 | 它具体做什么 |
| --- | --- |
| `runsc` | gVisor 提供的容器运行时，遵循开放容器倡议（OCI）的规范。读取容器配置，负责创建、启动和停止沙箱。 |
| Platform | 负责切换到应用执行，捕获系统调用、缺页等事件，再把线程状态交给 Sentry。 |
| Sentry | 每个沙箱有自己的实例。它决定当前调用如何处理，维护应用看到的内核对象。 |
| VFS 与 Gofer | VFS 根据路径或 FD 找到文件对象。Gofer 是协助访问宿主机文件的独立进程。启用 Directfs 时，Sentry 还能通过已有的宿主机目录 FD 完成部分操作。 |
| Netstack | gVisor 的用户态网络协议栈，处理默认沙箱网络模式下的 TCP/IP 等协议。 |
| nvproxy | Sentry 内的设备实现。负责解释 NVIDIA 设备命令、转换参数，调用宿主机驱动。 |

为什么要维护这么多状态？**Sentry 自己知道答案时，就可以直接回答。** 例如查询进程号、读取沙箱里的管道状态。确实需要外部资源时，它会选择相应的宿主机接口。应用的一次系统调用和 Sentry 发起的宿主机系统调用没有固定的一一对应关系。

延伸阅读 · [gVisor 组件说明](https://gvisor.dev/docs/#what-are-the-different-components) · [文件系统与 Directfs](https://gvisor.dev/docs/user_guide/filesystem/#directfs) · [网络架构](https://gvisor.dev/docs/architecture_guide/networking/)

### 1.2 和 runc、Kata、Firecracker 的区别

理解这些技术时，可以先看「应用的 Linux 系统调用最后由谁实现」。

| 运行方式 | 谁实现应用看到的 Linux 接口 | 如何形成隔离 |
| --- | --- | --- |
| 普通 `runc` 容器 | 宿主机 Linux | 使用命名空间划分资源视图，结合 cgroup、权限和 seccomp 等机制约束进程 |
| gVisor 的 `runsc` | Sentry | 每个沙箱有独立的应用内核，宿主机限制它可以使用的接口 |
| Kata Containers 的典型配置 | 虚拟机里的 Guest Linux | 容器在虚拟机内运行，虚拟机有自己的 Linux 内核 |
| Firecracker 启动的 Linux microVM | 虚拟机里的 Guest Linux | Firecracker 作为虚拟机监控器，借助 KVM 运行精简虚拟机 |

[Kata](https://github.com/kata-containers/kata-containers) 是容器运行时方案，[Firecracker](https://firecracker-microvm.github.io/) 是虚拟机监控器，两者的抽象层次不同。gVisor 也可以使用 KVM 来切换应用执行上下文。此时处理应用系统调用的仍然是 Sentry，无须再引导一套完整的 Guest Linux。早期的 gVisor 还曾用 `ptrace` 跟踪应用线程来拦截调用。现在的默认平台是下文要讲的 `systrap`。

## 2. 应用执行 syscall 后，Sentry 怎么拿到控制权？

在 x86-64 上，程序通常把系统调用号和参数放进寄存器，再执行 `syscall` 指令。CPU 明明会进入宿主机内核，用户态的 Sentry 怎么还能接管它？

关键在于区分**进入宿主机内核**和**由宿主机执行应用请求的操作**。Linux 可以在真正执行该操作之前，将控制权交给用户态的信号处理程序。gVisor 默认的 [systrap](https://gvisor.dev/docs/architecture_guide/platforms/#systrap) 平台利用了这个能力。

### 2.1 先看一次尚未优化的调用

应用代码运行在 gVisor 准备的线程上。该线程里有一小段负责与 Sentry 通信的代码，源码称为 stub。下图中的应用和 stub 是同一个执行线程上的两段代码，Sentry 则在另一个进程中。图中的 SUD 是 Linux 的系统调用用户分发机制（Syscall User Dispatch）。

```mermaid
sequenceDiagram
    participant A as 应用代码
    participant L as 宿主机 Linux
    participant B as stub 处理程序
    participant S as Sentry
    A->>L: 执行 syscall 指令
    alt SUD 可用
        L-->>B: 向当前线程递送 SIGSYS
    else 使用 seccomp 回退路径
        L-->>B: TRAP 动作触发 SIGSYS
    end
    B->>S: 通过共享上下文报告调用和寄存器状态
    Note over S: 查表处理并写入返回值
    S-->>B: 恢复这个应用上下文
    B-->>A: 应用从调用之后继续运行
```

源码中可以看到三处关键动作。

1. **决定怎样捕获调用。** 在 [subprocess.go](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/platform/systrap/subprocess.go#L313-L330) 中，gVisor 创建线程时尝试通过 `prctl` 开启 SUD。它给 stub 保留一段可执行必要系统调用的地址范围。内核不支持该机制并返回 `EINVAL` 时，代码会继续使用 seccomp 捕获。对应的 [stub 过滤规则](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/platform/systrap/stubfilter/stubfilter.go#L154-L198) 只放行少量必要操作，默认动作为 `Trap`。seccomp 是 Linux 对系统调用进行过滤的机制，其中 `SECCOMP_RET_TRAP` 会阻止原调用执行，并向发起调用的线程递送 `SIGSYS` 信号。
2. **保存应用当时的状态。** 在 [amd64 信号处理程序](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/platform/systrap/sysmsg/sighandler_amd64.c#L316-L327) 中，`SIGSYS` 会被识别为系统调用事件。stub 和 Sentry 借助 `sysmsg` 模块和共享内存中的上下文交换寄存器等信息。应用自己的 Python 代码无需安装信号处理器。
3. **把执行权交回 Sentry。** [switchToApp](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/platform/systrap/subprocess.go#L920-L975) 等待上下文状态变化，取回寄存器并识别事件。[Platform.Switch](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/platform/systrap/systrap.go#L177-L216) 返回后，Sentry 就可以处理这次调用。

**每次调用都要接收一个信号吗？** 在 amd64 上，gVisor 可以识别某些固定的系统调用指令序列，把它们改写为到用户态处理入口的跳转。后续执行到这个位置时，可能省掉内核递送信号的开销。处理结果仍由 Sentry 决定。可对照 [PatchSyscall 调用点](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/platform/systrap/systrap.go#L192-L215) 和 [快速入口 __syshandler](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/platform/systrap/sysmsg/sighandler_amd64.c#L447-L468)。

> **分清拦截和隔离。** 上面的机制让应用的调用回到 Sentry。另一组 seccomp 规则约束 Sentry 自己可以向宿主机发出哪些请求。Linux 的 [SUD 文档](https://docs.kernel.org/admin-guide/syscall-user-dispatch.html) 说明了重定向原理。单靠这种重定向无法构成完整的沙箱安全边界。

### 2.2 跟一遍 getpid() 的源码

现在 Sentry 已经拿到了应用的寄存器状态。它如何知道应用想查进程号？

| 顺序 | 源码位置 | 只看这一步做了什么 |
| --- | --- | --- |
| 1 | [task_run.go](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/kernel/task_run.go#L273-L290) | 从 `Switch` 返回，正常系统调用事件进入 `t.doSyscall()`。 |
| 2 | [task_syscall.go](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/kernel/task_syscall.go#L213-L239) | 读取系统调用号 `sysno` 和参数 `args`，按需检查沙箱内任务的 seccomp 策略。 |
| 3 | [executeSyscall](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/kernel/task_syscall.go#L131-L147) | 通过 `Lookup(sysno)` 找到处理函数并调用。 |
| 4 | [amd64 系统调用表](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/syscalls/linux/linux64.go#L28-L75) | 这个架构的调用号 `39` 对应 `Getpid`，`16` 对应后面要看的 `Ioctl`。 |
| 5 | [Getpid](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/syscalls/linux/sys_thread.go#L55-L63) | 取当前任务所属线程组的 ID。Linux 中同一进程的多个线程共享这个进程号。 |
| 6 | [doSyscallInvoke](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/kernel/task_syscall.go#L326-L343) | 将成功的返回值或失败的错误码写入应用寄存器状态。 |

`Getpid` 的核心只有这一行 Go 代码。

```go
return uintptr(t.ThreadGroup().ID()), nil, nil
```

这里的 `t` 是 Sentry 管理的任务。线程组 ID 已经在它维护的数据结构里了。如果直接查询 Sentry 进程在宿主机上的 PID，拿到的就会是另一个进程的身份。

这也揭示了 gVisor 的代价。应用真正做计算时仍在 CPU 上运行，频繁陷入系统调用时则要多做上下文切换和分发。不同工作负载的开销差异很大，适合按实际场景测量。

## 3. 做个小实验，看看 ioctl 到底交给谁

`ioctl(fd, request, arg)` 可以理解成「对 `fd` 引用的对象发出指定命令」。三个参数各有分工。

- `fd` 是文件描述符，表示操作哪个已打开的对象。
- `request` 是命令，表示要求这个对象做什么。
- `arg` 由具体命令解释，可以是数字，也可以是指向参数结构体的地址。

先不碰显卡。在装有 Python 3 的 Linux 环境中运行下面的例子，普通容器和 gVisor 容器都可以用。

```bash
python3 - <<'PY'
import array
import fcntl
import os
import termios

r, w = os.pipe()

def available():
    count = array.array("i", [0])
    fcntl.ioctl(r, termios.FIONREAD, count, True)
    return count[0]

try:
    print("PID =", os.getpid())
    os.write(w, b"abc")
    print("读取前可用字节数 =", available())
    print("实际读到 =", os.read(r, 1))
    print("读取后可用字节数 =", available())
finally:
    os.close(r)
    os.close(w)
PY
```

忽略每次都会变化的 PID，可以看到查询结果从 3 变成了 2。

```text
读取前可用字节数 = 3
实际读到 = b'a'
读取后可用字节数 = 2
```

`FIONREAD` 查询管道里还有多少字节。传给 `ioctl` 的 `count` 是一个可写缓冲区，处理函数把结果写进去。第一次查询后仍然可以读到 `a`，说明查询本身没有取走数据。

现在看 gVisor 如何得到这两个数字。Sentry 的 [Ioctl 入口](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/syscalls/linux/sys_file.go#L307-L322) 会按应用的 FD 查文件表，找不到就返回 `EBADF`。处理完通用命令后，其他请求交给 [file.Ioctl](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/syscalls/linux/sys_file.go#L389-L393)，再由 [VFS 调用具体对象的方法](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/vfs/file_description.go#L798-L800)。

```mermaid
flowchart TD
    A["Sentry 收到 ioctl"] --> B{"FD 有效？"}
    B -->|否| E["返回 EBADF"]
    B -->|是| C{"通用命令？"}
    C -->|是| D["由通用逻辑处理"]
    C -->|否| F{"对象类型？"}
    F -->|管道| P["Pipe.Ioctl"]
    F -->|NVIDIA 前端设备| N["frontendFD.Ioctl"]
    F -->|统一内存设备| U["uvmFD.Ioctl"]
    P --> R["FIONREAD 读取排队字节数"]
    N --> V["按前端命令号选择处理函数"]
    U --> W["按 UVM 命令选择处理函数"]
```

在管道分支里，[VFSPipeFD.Ioctl](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/kernel/pipe/vfs.go#L265-L268) 调用 [Pipe.Ioctl](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/kernel/pipe/pipe_util.go#L137-L155)。后者读取内部队列长度，再把一个 32 位整数写回应用缓冲区。Sentry 已经维护了管道，自然知道还剩几个字节。

**把 FD 换成指向 `/dev/nvidia0` 的设备 FD，通用入口保持不变，后面的处理函数就变了。** 这就是 nvproxy 接入 Sentry 的位置。图中只列出了三个分支，VFS 还可以分发给终端、套接字等其他对象。

> 相同的输出说明两种环境给应用提供了相同的行为。要判断处理函数到底在哪一层执行，还要看源码或运行时跟踪。只凭打印出的 PID 和字节数无法证明容器正在使用 gVisor。

## 4. 先打开设备，再谈 GPU 命令

沙箱里的 Python 进程可以加载 `libcuda.so`，也可以通过 Vulkan 加载器找到 NVIDIA 的用户态图形驱动。需要内核配合时，驱动库会打开设备文件，通过 `ioctl`、`mmap` 等接口与驱动交互。

这里有三个容易混在一起的角色。

| 角色 | 所在位置 | 负责的工作 |
| --- | --- | --- |
| NVIDIA 用户态驱动库 | 应用进程 | 把 CUDA、Vulkan 等上层操作组织成驱动能够理解的请求 |
| nvproxy | Sentry 内部 | 实现沙箱里 NVIDIA 字符设备的部分接口，检查命令和能力，转换 FD 与内存参数 |
| NVIDIA 内核态驱动 | 宿主机 Linux 内核 | 管理 GPU 资源，处理设备请求，与硬件交互 |

`nvproxy` 看得见的是驱动接口。一个 CUDA API 调用可以触发多个设备请求，也可能无需新的系统调用。GPU 仍在硬件上执行计算和渲染指令。下面跟踪的是其中一条设备控制路径，内存映射和后续 GPU 执行还有各自的机制。

### 4.1 启动时注册设备

查看 [nvproxy.Register](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/nvproxy.go#L63-L134)，可以把初始化过程拆成两步。

1. 用驱动版本查二进制接口（ABI）表，检查该版本是否允许使用，构造这次沙箱使用的处理函数集合，并保存启用的驱动能力。
2. 向 Sentry 的 VFS 注册字符设备实现。普通 GPU 节点和控制节点使用 `frontendDevice`，统一虚拟内存设备有独立的 `uvmDevice`。

| 常见设备 | 用途 | 处理入口 |
| --- | --- | --- |
| `/dev/nvidia0` | 对应一张 GPU 的设备节点 | [frontendFD.Ioctl](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/frontend.go#L213-L262) |
| `/dev/nvidiactl` | NVIDIA 驱动的控制设备 | 同一套前端设备处理逻辑 |
| `/dev/nvidia-uvm` | 统一虚拟内存管理，即 UVM | [uvmFD.Ioctl](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/uvm.go#L132-L161) |

注册某类设备的处理方法和给容器分配实际 GPU 是两件事。前者让 Sentry 知道怎么处理该设备，后者决定这个容器能访问哪些设备。

### 4.2 打开时建立两层 FD 的对应关系

当用户态驱动打开 `/dev/nvidia0` 时，VFS 找到 [frontendDevice.Open](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/frontend.go#L60-L89)。这个方法创建 `frontendFD`，通过 [openHostDevFile](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/nvproxy.go#L311-L333) 获取宿主机侧的 FD，保存到 `hostFD` 字段，再将 VFS 文件对象交回 Sentry。

获取宿主机 FD 的方式取决于配置。可以由设备 Gofer 代为打开，也可以由 Sentry 按受限路径打开。之后的设备请求会使用已经持有的 FD。

假设在同一个应用中，用户态驱动先后打开了两个设备。

| 应用 FD 表中的编号 | Sentry 找到的对象 | Sentry 进程持有的宿主机 FD |
| --- | --- | --- |
| `7` | 指向 `/dev/nvidia0` 的 `frontendFD` | `42` |
| `8` | 指向 `/dev/nvidiactl` 的 `frontendFD` | `45` |

FD 只是某一张表的索引。应用说「7 号」，Sentry 得先查应用自己的表，再从查到的对象中取出 `hostFD = 42`。即使两个表里的数字碰巧相同，也必须按对象关系寻找，不能假设它们相等。

## 5. 跟踪一次真实的 GPU 请求

### 5.1 一个命令为什么需要两个 FD？

NVIDIA 的 `NV_ESC_REGISTER_FD` 用于给当前打开的设备文件关联一个控制 FD。这条命令适合学习代理机制，因为它把两个 FD 放在了不同位置。

```text
ioctl 的第一个参数      = 7     对 /dev/nvidia0 发命令
ioctl 的命令字段        = 编码后的 NV_ESC_REGISTER_FD 请求
第三个参数指向的结构体  = { CtlFD: 8 }
```

这里写的是参数示意。真实请求需要按驱动 ABI 编码命令号和参数大小。对照 NVIDIA 的 [nv_ioctl_register_fd_t](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/595.112.07/kernel-open/common/inc/nv-ioctl.h#L126-L129) 与 gVisor 的 [IoctlRegisterFD](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/abi/nvgpu/frontend.go#L102-L108)，会发现结构体里确实有一个整数型控制 FD 字段。

**只把外层的 `7` 换成 `42` 仍然会出错。** 里面的 `8` 属于应用的 FD 表。宿主机驱动如果在 Sentry 的表里查 8，可能找不到，也可能找到完全无关的文件。

### 5.2 请求怎样走到宿主机？

```mermaid
sequenceDiagram
    participant A as 应用驱动库
    participant V as Sentry 与 VFS
    participant N as nvproxy
    participant H as NVIDIA 内核驱动
    A->>V: 对 FD 7 发命令，参数含 CtlFD 8
    Note over V: 查 FD 7 对应的设备文件
    V->>N: 调用该文件的 Ioctl 方法
    Note over N: 选处理函数，检查能力
    Note over N: 复制参数，转换 FD 8 为 45
    N->>H: 对宿主机 FD 42 发命令，参数含 CtlFD 45
    Note over H: 检查控制 FD 并建立关联
    H-->>N: 返回成功或错误
    N-->>V: 返回调用结果
    V-->>A: 应用得到返回值，原参数仍为 8
```

图中的 VFS 和 nvproxy 都在 Sentry 内。把它们分列，是为了看清通用文件逻辑与设备专用逻辑的分工。

**第一步，找到处理函数。** [frontendFD.Ioctl](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/frontend.go#L213-L262) 从请求中提取命令编号 `nr`、参数长度和参数地址。随后通过当前 ABI 的 `frontendIoctl[nr]` 查表。

```go
result, err := fd.dev.nvp.abi.frontendIoctl[nr].handle(&fi)
```

这里有两次查表。第一次用系统调用号 `16` 找到 Linux 的 `ioctl` 入口。第二次用设备命令号 `nr` 找到具体的处理函数。在 [version.go 的前端表](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/version.go#L190-L205) 里，`NV_ESC_REGISTER_FD` 对应 `frontendRegisterFD`。

**第二步，检查处理函数和能力。** [handlers.go](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/handlers.go#L38-L66) 检查该命令是否有处理函数，并检查当前启用的能力与该函数允许的能力是否有交集。只有通过检查，才进入专用函数。

**第三步，换掉结构体中的 FD。** 下方是 [frontendRegisterFD](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/frontend.go#L412-L432) 的等价伪代码，保留了主要检查，省略了引用计数和具体错误处理。

```text
检查参数长度是否等于 IoctlRegisterFD 的大小
参数副本 = 从应用地址复制参数
控制文件 = 在当前应用的 FD 表中查找 参数副本.CtlFD
如果查不到，或文件实现不是 frontendFD，返回 EINVAL

参数副本.CtlFD = 控制文件.hostFD
使用当前设备的 hostFD 和参数副本调用宿主机 ioctl
```

真正替换 FD 的是下面这行 Go 代码。

```go
ioctlParams.CtlFD = ctlFile.hostFD
```

它改变的是 **Sentry 里的参数副本**。应用原先传入的 `8` 仍然保留在原处。

**第四步，发起宿主机调用。** [frontendIoctlInvokeNoStatus](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/frontend_unsafe.go#L40-L46) 使用 `fi.fd.hostFD` 作为外层 FD，根据命令编号和参数大小[重建命令](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/frontend.go#L267-L269)，传入 Sentry 本地参数副本的地址。到这一步，两个 FD 和参数地址都已经能在发起宿主机调用的进程里解释。

**第五步，驱动完成关联。** 在 NVIDIA [escape.c](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/595.112.07/src/nvidia/arch/nvalloc/unix/src/escape.c#L921-L998) 中，驱动检查参数大小、控制 FD 的类型以及是否存在非法重复关联，再保存关联。gVisor 负责转换，驱动负责设备语义。这个命令无需把控制 FD 写回应用，所以 `frontendRegisterFD` 跳过了参数回写，只返回调用结果。

### 5.3 如果结构体里藏的是指针呢？

再看一个不同的命令 `NV_ESC_RM_GET_EVENT_DATA`。它的参数结构体里有一个 `PEvent` 字段，指向存放事件数据的缓冲区。

直接复制外层结构体时，复制到的 `PEvent` 仍然是原来的地址数字。宿主机驱动在 Sentry 的进程上下文里解读这个地址，无法据此找到应用中的那块缓冲区。

```mermaid
flowchart TD
    A["PEvent 指向应用缓冲区"] --> B["nvproxy 复制外层结构体"]
    B --> C["准备本地缓冲区，保留原指针"]
    C --> D["PEvent 临时指向本地缓冲区"]
    D --> E["宿主机驱动处理请求"]
    E --> F["恢复副本中的原指针"]
    F --> G{"返回 NV_OK？"}
    G -->|是| H["把事件复制到应用缓冲区"]
    G -->|否| I["跳过事件数据回写"]
    H --> J["回写外层参数和状态"]
    I --> J
```

图中省略了系统调用本身出错和内存复制失败的分支。可以对照 [rmGetEventData](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/frontend.go#L354-L380) 看复制与回写，再读 [rmGetEventDataInvoke](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/frontend_unsafe.go#L48-L55) 看指针的临时替换和恢复。

两个例子的区别值得记住。`REGISTER_FD` 转换一个整数所引用的**文件对象**，`GET_EVENT_DATA` 转换一个地址所引用的**内存对象**。代理需要理解每个字段指向什么，才能决定哪些值需要转换、哪些数据需要回写。

## 6. 为什么同为 595 驱动，有的小版本能用，有的不能用？

前面两条命令都依赖精确的结构体布局。驱动必须和代理约定命令号、字段大小、偏移量、字段含义及返回方式。这套二进制层面的约定称为 **ABI（应用二进制接口）**。只要字段位置发生变化，原本的整数就可能被错误地当成 FD 或地址处理。

所以，gVisor 需要知道宿主机正在使用哪个 NVIDIA 内核态驱动。这里看的是 `nvidia-smi` 中的 `Driver Version` 或 `KMD Version`，它和镜像里的 CUDA Toolkit 版本含义不同。参见 [NVIDIA 对版本字段的说明](https://docs.nvidia.com/deploy/nvidia-smi/)。

### 6.1 runsc 是怎么知道驱动版本的？

没有显式指定 ABI 版本时，[NVProxyDriverVersion](https://github.com/gvisor/gvisor/blob/release-20261130.0/runsc/sandbox/sandbox.go#L3213-L3225) 调用 [HostDriverVersion](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/nvconf/hostdriver_unsafe.go#L27-L72)。它在宿主机打开 `/dev/nvidiactl`，发送 `NV_ESC_CHECK_VERSION_STR` 请求，直接从驱动获取版本字符串。排查时使用 `nvidia-smi` 是为了方便人查看，`runsc` 自己无须解析这条命令的输出。

Sentry 随后选择对应的 [driverABI](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/version.go#L114-L121)。其中有四张关键的处理函数表。

| 字段 | 查表的依据 |
| --- | --- |
| `frontendIoctl` | NVIDIA 前端设备收到的命令编号 |
| `uvmIoctl` | UVM 设备收到的命令 |
| `controlCmd` | 资源管理器控制请求中的子命令 |
| `allocationClass` | 资源分配请求要创建的对象类型 |

有些命令包含子命令，因此外层 `ioctl` 能被识别，也不保证里面的每种操作都已实现。

### 6.2 在 version.go 里读出支持状态

阅读 [版本注册函数](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/version.go#L155-L181) 和 [595 分支的实际注册代码](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/version.go#L1394-L1419)，就能区分「存在构造函数」「登记了版本」「正式支持」这三种情况。

| NVIDIA 驱动版本 | gVisor `release-20261130.0` 的源码记录 | 默认行为 |
| --- | --- | --- |
| `595.44.02` | 使用 `addUnsupportedDriverABI` 登记 | 默认拒绝 |
| `595.71.05` | 复用上一个版本的构造函数，仍标记为未正式支持 | 默认拒绝 |
| `595.91.07` | 有名为 `v595_91_07` 的构造函数，因源码注释提到的安全问题未注册此版本 | 按这个版本号查不到条目 |
| `595.112.07` | 使用 `addDriverABI` 正式登记，复用 `v595_91_07` 的 ABI 构造逻辑 | 通过默认版本检查 |

最后两行解释了一个容易误判的细节。**复用同一套参数布局，只说明代理可以共用解析逻辑。是否允许启动，还要看驱动版本有没有注册，以及注册时的支持标记。** 这也是为什么在源码里搜索到版本号，还不能据此判断兼容性。

在实际 GPU 节点上，优先核对节点正在使用的 `runsc` 二进制文件。不同版本的支持列表会变化。

```bash
# 在 GPU 宿主机执行
runsc --version
nvidia-smi --query-gpu=name,driver_version --format=csv
runsc nvproxy list-supported-drivers
```

最后一条命令列出的是[正式支持的版本](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/version.go#L1705-L1718)。它不会列出表中那些仅有内部定义或暂未通过支持检查的版本。生产环境选择双方明确支持的版本组合，可以避免让 nvproxy 按未经验证的布局解释请求。

## 7. 回到 Isaac Sim，为什么 nvidia-smi 成功还不够？

`nvidia-smi` 能列出 GPU，说明它使用的管理接口已经可用。CUDA 计算、Vulkan 设备枚举、RTX 相机渲染分别会走到更多接口。NVIDIA 的 [Omniverse Linux 排障文档](https://docs.omniverse.nvidia.com/kit/docs/kit-manual/latest/guide/linux_troubleshooting.html) 也提醒，Vulkan 能看到的设备列表要单独确认。

### 7.1 先分清容器请求与运行时许可

以 Linux 下的无窗口渲染为例，假设 GPU 已分配给容器。下面是两个配置片段，作用位置不同。

容器侧用环境变量声明所需要的能力。这里以 Kubernetes 的容器配置为例。

```yaml
env:
  - name: NVIDIA_DRIVER_CAPABILITIES
    value: "compute,utility,graphics"
```

节点侧的 `runsc` 也需要允许这些能力。下面是一项运行时参数，具体配置位置取决于 containerd 或 Docker 的接入方式。

```text
--nvproxy-allowed-driver-capabilities=compute,utility,graphics
```

- `compute` 用于 CUDA 等计算，`utility` 用于 NVML 和 `nvidia-smi`，`graphics` 涉及 Vulkan 等图形接口。
- 在 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/docker-specialized.html) 的相应注入模式下，环境变量影响要挂入容器的用户态驱动组件。使用 CDI 时，还要检查实际注入的设备、库和 Vulkan 驱动清单。
- `runsc` 同样会[读取容器提出的能力请求](https://github.com/gvisor/gvisor/blob/release-20261130.0/runsc/specutils/nvidia.go#L198-L245)。本文版本[默认允许](https://github.com/gvisor/gvisor/blob/release-20261130.0/runsc/config/flags.go#L204-L208) `utility,compute`。若显式要求 `graphics` 而运行时未允许，请求可能在启动时就被拒绝。写成 `all` 也不能越过运行时许可范围。

**关于 `--nvproxy` 的版本差异。** 一些配置示例会显式传入这个参数。本文版本已经将它标为兼容旧配置的选项。[NVProxyEnabled](https://github.com/gvisor/gvisor/blob/release-20261130.0/runsc/specutils/nvidia.go#L49-L88) 也会识别 OCI 设备列表中的 `/dev/nvidiactl`，以及满足条件的 NVIDIA hook。排查时要看实际版本、最终 OCI 配置和设备注入结果。

### 7.2 用一次最小渲染验证整条路径

如果 Agent 需要直接在沙箱内 `import isaacsim` 并获取相机图像，建议在同一节点、同一 GPU、同一镜像上先用普通容器做基线，再用 gVisor 重复相同步骤。下表是验证方案，结果取决于具体硬件和软件组合。

| 先后 | 验证动作 | 通过说明什么 |
| --- | --- | --- |
| 1 | 在宿主机比对驱动版本和 `runsc` 支持列表 | 当前组合在正式支持列表中 |
| 2 | 在沙箱内执行 `nvidia-smi` | 至少这条管理与查询路径可用 |
| 3 | 运行一次 CUDA 矩阵乘法，并同步取回结果 | 该计算任务能在 GPU 上完成，结果能传回 CPU |
| 4 | 执行 `vulkaninfo --summary`，核对设备名称和类型 | Vulkan 能枚举到目标 NVIDIA GPU，排除了仅看到软件渲染器的情况 |
| 5 | 启动无窗口 `SimulationApp`，加载带光照、物体和相机的简单场景 | 仿真应用及场景可以初始化 |
| 6 | 预热后读取 RGB 帧，移动物体，再读取一帧并核对目标的位置变化 | 相机能返回与场景变化相符的新画面 |
| 7 | 重复 `reset`、`step`、渲染和回收，记录启动时间、每秒步数、尾延迟和峰值显存 | 能评估持续运行的稳定性和开销 |

如果镜像已经安装了支持 CUDA 的 PyTorch，第 3 步可以用这个小例子。`item()` 会等待所取的 GPU 结果可用。

```bash
python3 - <<'PY'
import torch

a = torch.ones((256, 256), device="cuda")
b = a @ a
value = b[0, 0].item()
assert value == 256.0, value
print(torch.cuda.get_device_name(0), value)
PY
```

若只有 `runsc` 一侧失败，先找两组测试第一次出现差异的步骤。Vulkan 枚举失败时，先核对 `graphics`、目标设备以及 Vulkan 加载器读取的驱动清单。枚举成功但相机无图时，再看 Isaac Sim 的渲染器日志、GPU 型号、所需扩展以及 nvproxy 的警告。Isaac Sim 的[相机传感器依赖 RTX 渲染器](https://docs.isaacsim.omniverse.nvidia.com/latest/reference_material/rendering_modes.html)，关闭窗口并不会消除相机出图所需的渲染工作。

在 [nvproxy 的处理函数](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/handlers.go#L30-L65) 中，`handler is undefined` 表示没有对应实现，`missing capability` 表示处理函数存在但所需能力未启用。前端入口可能将两者都转换为 `EINVAL`。排查时把完整警告、命令编号、参数大小和失败阶段一起记下来，便于回到对应处理函数。

### 7.3 安全边界在哪里？

启用 nvproxy 后，Sentry 仍负责隔离应用的一般系统操作，并通过[额外的 seccomp 规则](https://github.com/gvisor/gvisor/blob/release-20261130.0/pkg/sentry/devices/nvproxy/seccomp_filters.go#L140-L163) 限制能够发往宿主机的 GPU 请求。但被允许的命令仍由真实 NVIDIA 内核模块执行，相关驱动缺陷也可能影响宿主机。

因此要持续更新驱动，按工作负载开放能力，并独立规划显存配额、算力共享和租户隔离。nvproxy 自身不提供额外的 GPU 硬件隔离。详细边界可参考 [gVisor GPU 安全模型](https://gvisor.dev/docs/user_guide/gpu/#nvproxy-security)。

## 8. 用三个调用记住整条路径

| 应用发出的请求 | 谁拥有回答它所需的状态 | 最终怎么处理 |
| --- | --- | --- |
| `getpid()` | Sentry 的线程组 | 返回沙箱进程号 |
| 管道上的 `ioctl(FIONREAD)` | Sentry 的管道队列 | 读取排队字节数，写回应用缓冲区 |
| GPU 上的 `NV_ESC_REGISTER_FD` | 宿主机 NVIDIA 驱动 | nvproxy 转换两个 FD 和参数地址，宿主机驱动建立关联 |

这三个例子共用同一套系统调用分发机制。差别在于，**谁维护了完成这项操作所需的状态**。下次读到一个陌生的设备调用，先从 FD 找到它引用的对象，再沿着该对象的 `Ioctl` 方法往下读，就能判断哪些工作留在 Sentry，哪些请求会到达宿主机驱动。
