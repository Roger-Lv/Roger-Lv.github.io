---
layout: post
title: "一张卡怎么交给两台虚拟机？从 SR-IOV、VFIO 和 IOMMU 讲到 Kata GPU 沙箱"
date: 2026-12-24 19:40:17
categories: [AI Infra]
tags: [SR-IOV, VFIO, IOMMU, PCIe, Kata Containers, GPU虚拟化]
description: "一张网卡能分给两个虚拟机，32 GB 的 RTX 5090 也能分成两份吗？从第一个网络包写入虚拟机内存的过程，理解 SR-IOV、VFIO 和 IOMMU 的分工，再看 Kata 沙箱如何使用 GPU。"
mermaid: true
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# 一张卡怎么交给两台虚拟机？从 SR-IOV、VFIO 和 IOMMU 讲到 Kata GPU 沙箱

假设你有一台服务器，里面装着一张 100 Gbps 网卡和一张 32 GB 的 GeForce RTX 5090。现在要启动两个 Kata 沙箱，各跑一个 Isaac Sim 仿真任务。你希望它们有独立的 Linux 内核，各自收发网络数据，还能各用一部分 GPU 显存。

如果网卡支持 SR-IOV，两个沙箱有机会各拿到一个网卡设备。照这个思路，把 GPU 分成两份，每个沙箱拿 16 GB，行不行？

**关键在于，宿主机能交出去几个独立的 PCIe 功能，以及硬件和驱动能给每个功能分配什么资源。** VFIO 能把现有的设备交给虚拟机，IOMMU 能限制设备访问系统内存的范围。至于能否得到两个各带 16 GB 显存的 GPU 实例，还要看显卡和虚拟化软件的支持。

我们先跟着一块网卡走一遍，从 Linux 发现设备，一直看到第一个网络包写进虚拟机内存。最后再把网卡换成 GPU。

## 1. 设备直通到底交给了虚拟机什么？

先约定几个名字。物理服务器上运行的 Linux 叫**宿主机（Host）**，虚拟机里运行的 Linux 叫**客户机（Guest）**。本文用 QEMU/KVM 举例。KVM 让虚拟机的 CPU 在硬件虚拟化支持下运行，QEMU 是宿主机上的进程，负责创建虚拟机、安排内存和配置设备。

直通一个 PCIe 设备之后，Guest 能在自己的 PCI 总线上发现它，加载相应驱动，配置队列，向设备提交工作。宿主机仍然掌握设备分配和内存映射的权限。

图中假设两个 VF 可以独立分配。实线表示设备分配关系，虚线表示设备对系统内存发起的 DMA 访问。DMA 是直接内存访问，允许设备自行传输数据，省去 CPU 逐字节搬运的工作。

```mermaid
flowchart TD
    subgraph H["宿主机"]
        PF["物理网卡的 PF"] -->|启用| A["VF 0"]
        PF -->|启用| B["VF 1"]
        A --> QA["QEMU A 通过 VFIO 分配"]
        B --> QB["QEMU B 通过 VFIO 分配"]
        A -.-> IA["IOMMU 映射 A"]
        B -.-> IB["IOMMU 映射 B"]
    end
    subgraph GA["Kata 虚拟机 A"]
        DA["Guest A 网卡驱动"]
        MA["A 的接收缓冲区"]
    end
    subgraph GB["Kata 虚拟机 B"]
        DB["Guest B 网卡驱动"]
        MB["B 的接收缓冲区"]
    end
    QA --> DA
    QB --> DB
    IA -.-> MA
    IB -.-> MB
```

*图 1　同一张物理网卡上的两个 VF 分别交给两台虚拟机。图中的两套映射可以由同一套 IOMMU 硬件执行。*

| 遇到的问题 | 谁负责 | 可以观察到什么 |
| --- | --- | --- |
| 一张网卡怎么变成多个可分配的设备？ | SR-IOV，PCIe 的一项硬件能力 | 宿主机出现多个有独立地址的 VF |
| QEMU 怎么获得设备的访问权？ | VFIO，Linux 的设备访问框架 | 宿主机上的目标功能可绑定到 `vfio-pci` |
| 网卡写入内存时，谁检查它能写到哪里？ | IOMMU，负责 I/O 地址转换和权限检查的硬件 | 设备的 DMA 请求只能命中获准访问的映射 |

三者可以独立使用。整张 GPU 独占直通时，通常只需要后两者。网卡创建 VF 后，也可以直接让宿主机的网卡驱动接管 VF，供普通容器使用。

## 2. SR-IOV 如何让一张网卡出现多个 PCIe 地址？

SR-IOV 全称是 Single Root I/O Virtualization，中文常译作单根 I/O 虚拟化。要理解它，先看一行 `lspci` 输出。

```text
0000:03:00.0 Ethernet controller: Example Ethernet Adapter
```

这里的 `0000:03:00.0` 依次表示 PCI 域、总线、设备和功能号。后面三项常缩写为 BDF（Bus、Device、Function）。日常排查时，大家也常把带域号的完整地址称为 BDF。

**Linux 可以给一个 PCI 功能单独绑定驱动。** 一张物理卡本来就可能包含多个功能，例如一张显卡同时暴露图形功能和音频功能。SR-IOV 进一步允许设备按需启用一批虚拟功能。

| 对比项 | PF（Physical Function，物理功能） | VF（Virtual Function，虚拟功能） |
| --- | --- | --- |
| 主要职责 | 管理设备并配置 VF | 使用分配给自己的资源收发数据 |
| 驱动通常在哪里 | 宿主机的 PF 驱动 | 直通时由 Guest 中的 VF 驱动操作 |
| 网卡上的例子 | 配置 VF 数量、MAC 地址或速率策略 | 配置自己的收发队列、处理完成通知 |

### 写入 `sriov_numvfs` 后，内核做了什么？

假设测试网卡的 PF 地址是 `0000:03:00.0`，当前没有启用 VF。先在 **Linux 宿主机**上查看设备和驱动报告的能力。如果找不到这些 `sriov_*` 文件，请先确认地址是否指向 PF，并核查设备及当前内核是否提供 SR-IOV 接口。

```bash
PF=0000:03:00.0
P=/sys/bus/pci/devices/$PF
lspci -Dnnk -s "$PF"
cat "$P/sriov_totalvfs"   # 当前报告的 VF 数量上限
cat "$P/sriov_numvfs"     # 当前已启用的数量
```

如果上限至少是 2，PF 驱动支持动态配置，并且设备处于可配置状态，可以在空闲测试网卡上做下面的实验。**第一条命令会修改设备配置。** 请避开承载远程登录、生产流量或已有工作负载的网卡。不要将这个通用网卡示例直接套用到 NVIDIA GPU。

```bash
echo 2 | sudo tee "$P/sriov_numvfs"
ls -l "$P"/virtfn*
```

`/sys` 下的这个文件由内核提供。写入数字后，Linux 会进入对应的处理函数。沿着 [Linux 的 drivers/pci/iov.c](https://codebrowser.dev/linux/linux/drivers/pci/iov.c.html) 可以追到下面这条常见路径。

```mermaid
flowchart TD
    W["向 sriov_numvfs 写入 2"] --> S["sriov_numvfs_store"]
    S --> C{"数量和驱动状态允许？"}
    C -->|否| E["返回错误"]
    C -->|是| D["PF 驱动的 sriov_configure 回调"]
    D --> P["pci_enable_sriov"]
    P --> H["sriov_enable 配置硬件"]
    H --> V["sriov_add_vfs 逐个注册 VF"]
    V --> L["Linux 枚举出新的 PCI 功能"]
```

*图 2　以调用 Linux PCI 核心辅助函数的 PF 驱动为例。驱动还可能检查固件、队列和其他资源，任一步都可能失败。*

其中有两个动作值得区分。

1. **启用硬件功能。** PCI 核心向设备的 SR-IOV 扩展能力寄存器写入 VF 数量，设置 VF Enable 等控制位。硬件开始响应这些 VF 的 PCIe 请求。
2. **让 Linux 认识它们。** 内核根据硬件报告的偏移量和步长计算各 VF 的地址，为每个 VF 建立 `pci_dev` 对象，并在 sysfs 中关联 PF 和 VF。

例如，`ls -l` 的输出可能包含下面两行，已省略权限和时间等信息。

```text
virtfn0 -> ../0000:03:00.2
virtfn1 -> ../0000:03:00.3
```

这里有个容易误读的细节。`virtfn0` 是第一个 VF，示例里的 PCI 功能号却是 `.2`。实际排查要读符号链接，不能从 PF 地址末位自行推算。新 VF 默认还可能被宿主机的网卡驱动接管，后面需要单独检查驱动归属。

至此，我们有了两个可分别寻址的功能。它们共享同一条 100 Gbps 物理链路。要保证各自的带宽，还得看网卡的限速和调度能力。这个区别稍后也会出现在 GPU 显存上。

## 3. IOMMU 如何让两台虚拟机安全地使用同一个地址？

假设 VF 0 要交给虚拟机 A，VF 1 要交给虚拟机 B。两台虚拟机各自启动 Linux，恰好都告诉网卡，把收到的数据写到地址 `0x4000`。

两个包会写进同一块内存吗？要回答这个问题，需要先分清访问方向。

### 3.1 CPU 写设备和设备写内存，方向相反

| 动作 | 发起方 | 访问目标 | 例子 |
| --- | --- | --- | --- |
| MMIO，内存映射 I/O | CPU | 设备暴露的寄存器窗口等区域 | 驱动写入队列尾指针，通知网卡有新缓冲区 |
| DMA，直接内存访问 | 网卡等设备 | 系统内存中的缓冲区 | 网卡把刚收到的数据包写入内存 |

CPU 发起的内存访问受 CPU 的地址转换机制约束。虚拟机里运行的 CPU 还需要把客户机物理地址（GPA）转换成宿主机物理地址（HPA）。但是网卡发起 DMA 时，访问请求来自 PCIe 总线，不会经过 Guest 进程的 CPU 页表。

**IOMMU（Input-Output Memory Management Unit，输入输出内存管理单元）负责为设备发出的请求做地址转换和权限检查。** Intel VT-d 和 AMD-Vi 都提供这类能力。

### 3.2 同一个 IOVA，为什么能落到不同的物理页？

设备发起 DMA 时使用的地址叫 **IOVA**（I/O Virtual Address）。以普通 PCIe DMA 为例，请求中还带有标识发起者的 Requester ID。平台可以据此找到设备对应的地址转换上下文，再查相应的 I/O 页表。

假设两个 VF 分属不同的 IOMMU 映射域，页大小是 4 KiB。为方便理解，下面只列出每个域的一条映射。

| 发起设备 | 映射域 | 设备使用的 IOVA | 实际宿主机物理页的起始地址 | 权限 |
| --- | --- | --- | --- | --- |
| VF 0 | A | `0x4000` | `0x81234000` | 可读写 |
| VF 1 | B | `0x4000` | `0x95367000` | 可读写 |

```mermaid
flowchart TD
    A["VF 0 写入 0x4000"] --> DA["查 A 的 I/O 页表"]
    B["VF 1 写入 0x4000"] --> DB["查 B 的 I/O 页表"]
    X["VF 0 写入未映射的 0x9000"] --> DA
    DA -->|命中且可写| PA["A 的物理页 0x81234000"]
    DB -->|命中且可写| PB["B 的物理页 0x95367000"]
    DA -->|无映射或无写权限| F["阻止写入并报告故障"]
```

*图 3　DMA 访问的结果取决于发起设备所属的映射域、请求地址和读写权限。*

假设两个 VF 都从 `0x4080` 开始写，页内偏移量同为 `0x80`。VF 0 写到 `0x81234080`，VF 1 写到 `0x95367080`。这就是两台虚拟机能使用相同地址而互不覆盖的原因。

这里还有个容易混淆的地方。在常见的无虚拟 IOMMU 配置下，QEMU 可以让设备看到的 IOVA 数值与 GPA 相同，再由宿主机 IOMMU 映射到实际物理页。映射可能覆盖虚拟机的大部分内存。**图中只画一页是为了便于计算，并不意味着宿主机只允许网卡访问一个包的缓冲区。**

### 3.3 为什么两个 PCI 地址有时还得放在一起？

IOMMU 只能检查经过它的请求。某些 PCIe 桥下的设备可能直接相互通信，或者同一设备的多个功能之间存在内部通路。即使它们的 BDF 不同，平台也未必有足够的手段把它们彼此隔开。

Linux 将无法可靠拆开隔离的一组设备归入同一个 **IOMMU Group**。可以把 Group 理解成做安全分配时必须一起考虑的最小单位。它和前面的映射域分工不同。

- **Group 说明哪些设备不能分给互不信任的使用者。**
- **映射域说明这些设备实际能访问哪些内存页。** 多个可以独立隔离的 Group 也能使用同一套映射。

下面在宿主机分别检查两个 VF，沿用第 2 节的变量 `P`。先读每个 VF 对应的 Group，再列出组内全部设备。

```bash
for link in "$P/virtfn0" "$P/virtfn1"; do
    D=$(readlink -e "$link") || continue
    lspci -Dnnk -s "$(basename "$D")"
    readlink "$D/iommu_group"
    ls -1 "$D/iommu_group/devices/"
done
```

如果两个 VF 在同一个 Group，就不能按图 1 把它们分别交给两个互不信任的沙箱。即使只准备直通其中一个功能，也要检查同组其他功能的驱动归属和用途。若找不到 `iommu_group`，应先查平台支持、固件设置和宿主机内核日志。

## 4. VFIO 如何把设备交给 QEMU？

假设检查通过，VF 0 可以独立分配。QEMU 是用户态进程，要怎样访问设备寄存器、安排 DMA，再把中断送给 Guest？

Linux 提供的 **VFIO（Virtual Function I/O）** 把这些操作做成了一组文件描述符和系统调用接口。它既可以管理 VF，也可以管理用于整卡直通的 PCI 功能。

### 4.1 同一个 VF 在 Host 和 Guest 各由谁驱动？

直通网卡 VF 时，通常会看到下面三种角色同时存在。

| 所在位置 | 绑定对象 | 驱动及职责 |
| --- | --- | --- |
| Host | 网卡 PF | 厂商 PF 驱动管理物理网卡和 VF |
| Host | 准备直通的 VF 0 | `vfio-pci` 向 QEMU 提供受控的 PCI 设备访问接口 |
| Guest A | Guest 枚举到的网卡功能 | 厂商 VF 驱动配置队列、收发数据 |

在宿主机执行 `lspci -Dnnk -s "$VF"`，如果显示 `Kernel driver in use: vfio-pci`，说明这一步的驱动绑定已经完成。**此时虚拟机甚至可能还没启动。** 还需要 QEMU 完成设备分配和地址映射。

### 4.2 QEMU 打开哪些文件，调用哪些接口？

以传统 VFIO Group 接口为例，假设 VF 0 位于 Group 26。下面按照职责归纳关键调用，省略版本探测、错误处理和清理逻辑。

| 动作 | 典型接口 | 目的 |
| --- | --- | --- |
| 打开管理入口和设备组 | `/dev/vfio/vfio`、`/dev/vfio/26` | 分别拿到 VFIO 容器和 Group 的文件描述符 |
| 检查并关联 Group | `VFIO_GROUP_GET_STATUS`、`VFIO_GROUP_SET_CONTAINER` | 检查该组能否使用，并加入指定的管理上下文 |
| 设置地址转换 | `VFIO_SET_IOMMU`、`VFIO_IOMMU_MAP_DMA` | 选择 IOMMU 后端，建立 IOVA 与 Guest 内存对应的映射 |
| 拿到具体设备 | `VFIO_GROUP_GET_DEVICE_FD` | 在该组中按宿主机 BDF 取得设备文件描述符 |
| 访问设备区域 | `VFIO_DEVICE_GET_REGION_INFO`、`mmap` | 找到允许访问的设备区域，映射其中支持直接访问的部分 |
| 配置中断 | `VFIO_DEVICE_SET_IRQS` | 通过 `eventfd` 等机制连接设备中断与虚拟机的中断通知路径 |

这里的 VFIO **容器**是管理设备组和地址空间的内核概念，与 Docker 容器、Kata 容器无关。

例如，QEMU 建立 DMA 映射时会提供 IOVA、QEMU 进程内承载 Guest 内存的用户态地址、长度和读写权限。内核找到背后的物理页并建立 I/O 页表映射。**网卡使用 IOVA 发起 DMA，QEMU 的用户态地址用来告诉内核这段映射对应哪片内存。**

想看代码，可以从 [Linux VFIO 官方示例](https://docs.kernel.org/driver-api/vfio.html) 的 `VFIO_IOMMU_MAP_DMA` 开始，再看 [vfio_pci_core.c](https://codebrowser.dev/linux/linux/drivers/vfio/pci/vfio_pci_core.c.html) 中处理设备操作的 `vfio_pci_core_ioctl()` 和处理区域映射的 `vfio_pci_core_mmap()`。

### 4.3 有的机器上为什么会出现 `/dev/iommu`？

新一些的 Linux 和 QEMU 还支持 **IOMMUFD**。这条路径可以直接打开 `/dev/vfio/devices/vfioX` 取得设备文件描述符，通过 `/dev/iommu` 管理 I/O 地址空间。即使按设备打开，内核仍会约束同一 IOMMU Group 的 DMA 所有权。

下面是两种互为替代的 QEMU 参数片段，省略了虚拟机的其他启动参数。`host=` 后面是宿主机地址，Guest 看到的地址可以不同。

```text
-device vfio-pci,host=0000:03:00.2
```

```text
-object iommufd,id=io0
-device vfio-pci,host=0000:03:00.2,iommufd=io0
```

排查时可以顺着 `host=` 中的 BDF 回到宿主机。例如，`readlink /sys/bus/pci/devices/0000:03:00.2/physfn` 如果指回 `0000:03:00.0`，就确认了这个 VF 属于哪个 PF。单看参数里的 `vfio-pci` 无法判断底层是否使用了 SR-IOV。

## 5. 串起来看，从启动虚拟机到收到第一个包

### 5.1 启动阶段，先把设备和内存映射准备好

```mermaid
sequenceDiagram
    participant M as 宿主机管理程序
    participant P as PCI 核心与 PF 驱动
    participant Q as QEMU
    participant V as VFIO 与 IOMMU 子系统
    participant G as Guest Linux
    M->>P: 请求启用 2 个 VF
    P-->>M: 枚举 VF 0 和 VF 1
    M->>M: 检查 VF 0 的 Group 与占用情况
    M->>V: 将 VF 0 绑定到 vfio-pci
    M->>Q: 启动 VM A 并指定 VF 0
    Q->>V: 取得访问权并建立 DMA 映射
    Q->>V: 配置设备区域和中断
    Q->>G: 向 Guest 呈现 PCI 功能
    G->>G: 加载 VF 驱动并初始化接收队列
```

*图 4　虚拟机 A 的启动过程。虚拟机 B 使用另一个可独立分配的 VF 和自己的地址空间。整卡直通可以跳过创建 VF 的步骤。*

### 5.2 运行阶段，谁搬运数据？

网卡驱动通常会提前准备一批空缓冲区，把每块缓冲区的 DMA 地址和长度写入一组称为**接收描述符**的数据结构。网卡读到这些描述符，就知道下一个包可以放在哪里。

```mermaid
sequenceDiagram
    participant G as Guest 网卡驱动
    participant N as 网卡 VF 0
    participant I as IOMMU
    participant R as VM A 的内存
    G->>R: 准备缓冲区并填写描述符
    G->>N: 通过 MMIO 通知队列已更新
    N->>I: DMA 读取描述符
    I->>R: 按域 A 的映射访问内存
    R-->>N: 返回缓冲区地址和长度
    Note over N: 收到发往 VF 0 的网络包
    N->>I: 请求写入 IOVA 0x4000
    I->>R: 检查通过，写入对应物理页
    N-->>G: 写回完成状态并通过中断路径通知
    G->>R: 读取数据并交给 Guest 网络栈
```

*图 5　以中断通知为例。图中省略了 PCIe 返回路径、完成状态写回的地址转换和中断路由细节。实际驱动也可以轮询完成队列。*

图 5 里为什么没有画 QEMU？因为映射已经建立，**网卡可以把包直接写入支撑 Guest 内存的物理页，QEMU 无须把每个包从自己的缓冲区再复制给 Guest。** 可以直接映射的设备寄存器区域也允许 Guest 驱动直接访问。

QEMU 仍然参与部分配置空间访问、无法直接映射的区域、中断设置和设备复位等工作。关闭沙箱时，管理程序还要让设备停止工作、撤销映射并按设备能力完成复位，确认资源可以安全复用。

如果只做了第 2 节的网卡实验，原先 VF 数量为 0，且确认所有 VF 都已停止使用、没有分配给其他任务，可在同一终端执行 `echo 0 | sudo tee "$P/sriov_numvfs"` 恢复原状。该操作会禁用这个 PF 下的**全部 VF**。

## 6. 把网卡换成 GPU，Kata 沙箱里发生了什么？

回到开头的 Isaac Sim 任务。先只启动一个沙箱，把整张 GPU 交给它。最直观的变化是 **NVIDIA 内核驱动运行的位置**。

```mermaid
flowchart TD
    subgraph C["普通容器路径"]
        A["Isaac Sim 与用户态图形库"] --> B["容器可见的 NVIDIA 设备节点"]
        B --> H["宿主机 NVIDIA 内核驱动"]
        H --> X["GPU"]
    end
    subgraph K["Kata 整卡直通路径"]
        F["宿主机 vfio-pci"] -->|提供设备接口| Q["QEMU"]
        Q -->|配置直通| P["Guest 中的 PCI 功能"]
        G["Isaac Sim 与用户态图形库"] --> N["Guest 中的 NVIDIA 设备节点"]
        N --> D["Guest NVIDIA 内核驱动"]
        D --> P
        P -->|已建立的设备映射| Y["GPU"]
        Y -.->|DMA| I["宿主机 IOMMU"]
        I -.-> R["Guest 使用的系统内存"]
    end
```

*图 6　两种部署方式并排比较。左右两侧表示不同配置，同一个 PCI 功能不能同时由宿主机的 NVIDIA 驱动和 `vfio-pci` 接管。*

普通容器和宿主机共享内核。容器进程打开 `/dev/nvidia0`，经由设备节点调用宿主机的 NVIDIA 内核驱动。多个容器可以通过同一套宿主机驱动提交 GPU 工作。

Kata 的 Pod 运行在带有独立内核的虚拟机中。整卡直通时，宿主机通过 VFIO 授权 QEMU 使用设备，Guest 自己加载 NVIDIA 内核驱动，在 Guest 内创建相应设备节点。Isaac Sim 调用的 CUDA、Vulkan 等用户态组件需要和这套环境兼容。

所以，**只把宿主机的 `/dev/nvidia0` 路径和几个动态库放进 Guest，无法替代 PCI 设备直通。** 设备文件里的主次设备号需要由当前内核解释。Guest 有自己的内核，也就需要有能在其中处理请求的驱动和相应设备。

### 6.1 为什么不能给另一台虚拟机再传一次这张卡？

整卡直通后，Guest A 的驱动可以初始化设备、配置队列、提交任务。若再让另一个互不知情的 Guest 驱动同时控制同一 PCI 功能，两边就可能重写彼此的配置，甚至互相触发复位。VFIO 的设备所有权和 Group 约束会限制这种分配。

这和“同一台虚拟机里能否跑两个仿真进程”是两个问题。两个进程可以共用一套 Guest 驱动，但它们也共享同一个 Guest 内核。若需求是每个用户都有独立内核，这种部署就少了一层所需的隔离。

### 6.2 即使有两个 VF，为什么也不能推导出各有 16 GB 显存？

看清三个不同的资源就容易理解了。

| 资源 | 本例中由谁管理 | 能得到的保证 |
| --- | --- | --- |
| PCIe 功能 | SR-IOV、PF 驱动和硬件 | 设备可以有独立的 PCIe 身份 |
| 宿主机系统内存（RAM） | 宿主机内核和 IOMMU | 约束设备对系统内存的 DMA 访问 |
| GPU 板载显存（VRAM）及计算、渲染资源 | GPU 硬件、固件和厂商驱动 | 取决于具体虚拟化方式和资源配置 |

在支持 SR-IOV 的部分 NVIDIA vGPU 平台上，管理员先准备 VF，再通过 NVIDIA vGPU 管理软件配置 vGPU 类型。这个类型会规定可用显存等资源，虚拟机还要安装兼容的 Guest 驱动。

```mermaid
flowchart TD
    GPU["支持相应虚拟化功能的 GPU"] --> PF["PF 与厂商管理软件"]
    PF --> A["VF 0"]
    PF --> B["VF 1"]
    A -->|配置 vGPU 类型| VA["vGPU A 及其显存额度"]
    B -->|配置 vGPU 类型| VB["vGPU B 及其显存额度"]
    VA -->|受支持的分配接口| M["虚拟机 A"]
    VB -->|受支持的分配接口| N["虚拟机 B"]
```

*图 7　部分 NVIDIA vGPU 平台的概念示意。它说明显存额度来自哪里，不能据此推断 GeForce 或特定 Kata 部署能采用这条路径。*

### 6.3 在 RTX 4090 / 5090 上怎么判断方案能否落地？

先查硬件和软件各自支持什么，再验证应用。

1. **显卡型号。** NVIDIA 的 [vGPU 支持清单](https://docs.nvidia.com/vgpu/gpus-supported-by-vgpu.html) 和 [MIG 支持清单](https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/supported-gpus.html) 均未列出 GeForce RTX 4090、5090。MIG 是受支持 GPU 上的硬件资源分区能力。打开服务器固件中的 SR-IOV 选项，不能给这两款卡增加官方支持的 vGPU 或 MIG 分区能力。
2. **部署方式。** [NVIDIA GPU Operator 26.3 的 Kata 部署文档](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/26.3/deploy-kata-containers.html) 要求把该节点的所有 GPU 分配给同一台 Kata 虚拟机，不支持仅将节点上的部分 GPU 配给 Kata，也不支持 vGPU。这个限制针对该版本文档描述的集成方式，不能泛化到所有 QEMU/KVM 部署。
3. **仿真渲染。** Isaac Sim 需要合适的图形能力和驱动环境。其[系统要求](https://docs.isaacsim.omniverse.nvidia.com/latest/installation/requirements.html)明确指出，缺少 RT Core 的 A100、H100 不受支持。选卡时只看显存、CUDA 算力或 MIG 支持，会漏掉渲染需求。

因此，**对开头那张 RTX 5090，不能把“两个独立 Kata 虚拟机各拿 16 GB 显存”作为 SR-IOV 加 VFIO 就能兑现的能力。** 如果允许一台虚拟机独占 GPU，可以在目标硬件和驱动环境里验证整卡直通。整卡能否成功使用，与是否支持 vGPU 是两项独立的验证。

## 7. 实际排查时，先看哪一层？

假设一个 Kata Pod 已经启动，Isaac Sim 却报告找不到可用 GPU。先分清命令运行在哪个内核下，再逐层缩小问题范围。

| 在哪里查 | 检查动作 | 能确认什么 |
| --- | --- | --- |
| 宿主机 | `lspci -Dnnk -s 0000:65:00.0` | 示例 GPU 功能是否存在，整卡直通时是否由 `vfio-pci` 接管 |
| 宿主机 | `ls -1 /sys/bus/pci/devices/0000:65:00.0/iommu_group/devices/` | 同组还有哪些功能，是否需要一起处理 |
| 宿主机 | 查看 Kata、QEMU 日志和 `dmesg` 中的 VFIO、IOMMU 报错 | 设备分配、映射或复位是否失败 |
| Guest | `lspci -Dnnk` | Guest 能否枚举 GPU，是否加载了预期驱动 |
| Guest 或目标容器 | `nvidia-smi` | NVIDIA 管理接口能否与驱动通信 |
| Isaac Sim 实际运行环境 | `vulkaninfo --summary` | Vulkan 能否枚举到目标 NVIDIA GPU，是否误用了软件渲染设备 |
| 同一容器、同一启动参数 | 运行 Isaac Sim Compatibility Checker，再启动带相机的最小场景 | 应用能否初始化，并连续读到随物体运动而变化的图像 |

这里的地址只是示例。Guest 的 PCI 地址可能已经重排，精简镜像也可能缺少 `lspci` 或 `vulkaninfo`。工具缺失时，应先区分“命令不存在”和“设备不存在”。

例如，宿主机已经把 GPU 交给 `vfio-pci`，此时宿主机的 `nvidia-smi` 看不到这张卡是合理现象。反过来，如果 Guest 里的 `nvidia-smi` 能列出显卡，`vulkaninfo` 却只列出软件渲染设备，就应该优先检查容器内的 Vulkan 加载器、驱动清单和图形库。NVIDIA 的 [Omniverse Linux 排错指南](https://docs.omniverse.nvidia.com/kit/docs/kit-manual/latest/guide/linux_troubleshooting.html) 也专门区分了这两套设备枚举结果。

如果改用支持多虚拟机共享的硬件和软件组合，可以用开头的两个任务做一次验收。分别重启两个沙箱，观察它们能否独立初始化设备。让任务各自加载目标场景，记录显存占用、相机帧率和输出图像。如果方案承诺了独立显存上限，还要在隔离测试环境中验证一个任务达到额度时，另一个任务是否仍能正常渲染。**观察到两个任务各用了 16 GB，并不能证明存在 16 GB 的强制上限。**

## 8. 记住三个问题

下次再看到一份“设备直通”的架构图，先找出这三件事。

1. **交出去的是什么？** 一整个 PCI 功能、SR-IOV 创建的 VF，还是厂商配置好的 vGPU？
2. **谁在控制设备？** 宿主机由什么驱动接管，QEMU 怎样获得访问权，Guest 加载什么驱动？
3. **隔离的是什么资源？** IOMMU 保护的是设备能访问的系统内存。带宽、显存、算力和渲染能力要分别找到负责分配和约束它们的机制。

用这三个问题回看网卡和 GPU，就能解释为什么同一套直通框架可以让两台虚拟机各拿一个网卡 VF，却不能凭空把一张 32 GB 的显卡变成两张 16 GB 的显卡。

---

### 继续读源码和官方文档

| 想沿着哪条路径读 | 建议入口 |
| --- | --- |
| 启用 VF，观察 Linux 如何枚举设备 | [Linux PCI Express I/O Virtualization Howto](https://docs.kernel.org/PCI/pci-iov-howto.html) · [drivers/pci/iov.c](https://codebrowser.dev/linux/linux/drivers/pci/iov.c.html) |
| 区分 CPU 地址、DMA 地址和虚拟机物理地址 | [Linux DMA API HOWTO](https://docs.kernel.org/core-api/dma-api-howto.html) · [KVM x86 MMU](https://docs.kernel.org/virt/kvm/x86/mmu.html) |
| 从设备文件追到内存映射和中断 | [Linux VFIO](https://docs.kernel.org/driver-api/vfio.html) · [VFIO PCI 核心实现](https://codebrowser.dev/linux/linux/drivers/vfio/pci/vfio_pci_core.c.html) |
| 对照不同版本的 QEMU 启动参数 | [QEMU 的 VFIO 与 IOMMUFD 后端](https://www.qemu.org/docs/master/devel/vfio-iommufd.html) · [Linux IOMMUFD](https://docs.kernel.org/userspace-api/iommufd.html) |
| 理解 VF 与 NVIDIA vGPU 类型的关系 | [NVIDIA vGPU Manager 配置指南](https://docs.nvidia.com/vgpu/latest/grid-vgpu-user-guide/installing-configuring-grid-vgpu.html) |

文中的 PCI 地址、内存地址和设备输出均为教学示例，未在实际集群上执行直通或渲染测试。具体设备能力和软件支持范围请按目标型号与部署版本核对。
