---
layout: post
title: "八张 GPU，为什么只剩七张能调度？从 ECC、掉卡、驱动异常讲到 Xid"
title_break_after: "？"
date: 2026-12-30 14:43:08
categories: AI Infra
tags: [GPU, Xid, NVIDIA, Kubernetes, 故障排查]
description: "lspci 还能列出八张显卡，Kubernetes 却只上报七张可分配。沿 GPU UUID 和 PCIe 地址串起驱动、设备插件与任务日志，分清 ECC 错误、掉卡、驱动异常和 Xid。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
stack_tables: true
mermaid: true
---
# 八张 GPU，为什么只剩七张能调度？从 ECC、掉卡、驱动异常讲到 Xid

一台八卡服务器，昨天还能跑八卡训练，今天新任务一直处于 `Pending`。你打开 Kubernetes 节点详情，看到这样两行数据。

```text
Capacity     nvidia.com/gpu    8
Allocatable  nvidia.com/gpu    7
```

同事说“掉了一张卡”。你登录宿主机，`lspci` 却还列着八张 NVIDIA 显卡。再翻日志，又看到了 `Xid`。到底该找写 CUDA 的同学、负责集群的同学，还是硬件供应商？

先记住一个排查顺序。**找出哪一层最先看不到这张卡，再沿着同一张卡的时间线，判断出了什么事、影响了谁。**

下面以 Linux、NVIDIA GPU 和 Kubernetes 为例。八卡案例采用整卡分配，一张物理卡对应一个 `nvidia.com/gpu` 资源，不涉及 MIG 分区或分时共享。日志和时间均为教学示例，命令默认只查询状态。有些命令需要节点日志权限。

## 一、先分清四个最容易混用的词

| 术语 | 它回答的问题 | 看到它时能确定什么 |
| --- | --- | --- |
| ECC 错误 | 存储的数据有没有出错？ | 硬件的数据校验机制检测到了异常，接着要看能否纠正 |
| GPU 掉卡 | 谁已经访问不到 GPU？ | 某个观察点失去了设备，需要说清是 PCIe、驱动、容器还是调度器 |
| 驱动异常 | 管理 GPU 的软件在哪一步失败？ | 可能涉及用户态库、内核模块，或驱动与 GPU 固件之间的通信 |
| Xid | NVIDIA 驱动记录了什么事件？ | 驱动给事件编了号，还要结合上下文判断原因和恢复动作 |

同一起故障可以同时用到其中三个词。比如显存出现不可纠正的 **ECC 错误**，驱动记录 **Xid 48**，随后设备插件把这张卡标记为不健康，调度平台看起来就像**少了一张卡**。此时显卡可能还好好地挂在 PCIe 总线上。

反过来，CUDA 程序越界访问也可能产生 Xid。光凭日志里出现了这三个字母，无法判断显卡是否损坏。[NVIDIA 对 Xid 的定义](https://docs.nvidia.com/deploy/xid-errors/latest/introduction.html)明确提到，应用、驱动、硬件都有可能触发这类事件。

## 二、从一条命令看懂 GPU 的几条访问路径

先看 `nvidia-smi`。它是管理工具，通常通过 NVIDIA 管理库 NVML 向驱动查询 GPU 的温度、功耗、显存占用等信息。训练代码需要的是 CUDA 计算能力，仿真渲染还可能依赖 Vulkan 图形能力。它们会用到不同的用户态组件。

```mermaid
flowchart TD
    M["nvidia-smi"] --> N["NVML 管理库"]
    T["PyTorch 训练"] --> C["CUDA 运行时与驱动库"]
    R["仿真渲染程序"] --> V["Vulkan 加载器与厂商驱动"]
    N --> K["NVIDIA 内核驱动"]
    C --> K
    V --> K
    K --> P["PCIe 设备访问"]
    P --> G["GPU 芯片、片上固件与显存"]
    H["供电与散热"] --> G
```

这里的 PCIe 是主机连接独立显卡常用的高速总线。GPU 上的 GSP 是负责部分管理工作的处理器，它运行固件。宿主机驱动发出管理请求后，如果迟迟收不到 GSP 的回复，就可能记录超时。

容器环境还多了两个问题。Kubernetes 要决定**把哪张卡交给谁**，容器运行时要让进程**能访问相应设备和驱动库**。它们参与资源分配和环境准备，CUDA 每次执行计算时都无须再去问 Kubernetes。

因此，`nvidia-smi` 正常只验证了部分管理路径。要判断训练或渲染是否可用，必须沿着对应的路径再验证一次。

### 故障分层速查表

面对一台机器，可以从上到下问八个问题。表格按排查对象划分，同一条告警可能涉及多层。

| 排查层级 | 先问什么 | 常用证据 |
| --- | --- | --- |
| 应用和运行时 | 是某个输入、算子或通信步骤才会失败吗？ | 应用报错、最先退出的进程、最小复现 |
| 调度、容器和虚拟化 | 任务分到卡了吗？容器或虚机里能访问它吗？ | Pod 事件、设备插件日志、容器与宿主机的设备清单 |
| 用户态驱动库 | 进程加载了正确的管理、计算和图形库吗？ | 库版本、挂载路径、Vulkan 设备列表 |
| 内核驱动 | Linux 加载了需要的 NVIDIA 模块吗？ | `lsmod`、`/proc/driver/nvidia/version`、内核日志 |
| GPU 固件 | 卡上的管理处理器还在回应请求吗？ | GSP 超时、Xid 119 或 120 |
| 设备互连 | 主机到卡的 PCIe、卡间的 NVLink 能通信吗？ | PCIe 错误、链路状态、点对点带宽 |
| GPU 芯片与存储 | 计算和存储结果可靠吗？ | ECC 计数、显存修复状态、已知答案的计算测试 |
| 服务器硬件 | 供电或散热异常是否同时影响多张卡？ | 电源事件、风扇转速、温度和降频记录 |

## 三、回到八卡节点，按顺序找出消失的那张卡

### 第一步，确认少的是可分配总量，还是空闲量

在配置好 `kubectl` 的机器上运行下面两条查询。把示例节点名替换成实际名称。

```bash
NODE=gpu-node-01
kubectl get node "$NODE" \
  -o 'jsonpath=Capacity={.status.capacity.nvidia\.com/gpu} Allocatable={.status.allocatable.nvidia\.com/gpu}{"\n"}'
kubectl describe node "$NODE"
```

重点看 `Capacity`、`Allocatable` 和 `Allocated resources` 中的 `Requests`。前两个数由节点上报，第三个数反映 Pod 已经申请的资源。

| Capacity | Allocatable | 已申请 | 怎么理解 |
| --- | --- | --- | --- |
| 8 | 8 | 1 | 还有 7 个资源单位可申请，一张被占用 |
| 8 | 7 | 0 | 还有 7 个资源单位可申请，有一个单位不再参与调度 |
| 8 | 7 | 6 | 按资源请求计算只剩 1 个单位，仍需满足其他调度条件 |

前两行都可能被人描述成“只剩七张卡”，处理方向却完全不同。遇到第二行，先去找设备健康状态变化的记录。

### 第二步，把 PCIe 地址和 GPU 身份对上

在**宿主机**执行下面的命令。第一条从 Linux 的 PCI 设备列表查，第二条从 NVIDIA 驱动查。

```bash
lspci -Dnn -d 10de:
nvidia-smi --query-gpu=index,uuid,pci.bus_id,name --format=csv
```

`10de` 是 NVIDIA 的厂商标识。统计显卡时看 `VGA compatible controller` 或 `3D controller`，别把同一块显卡的音频功能也算进去。

假设平时保存的设备清单中有这样一行，示例 UUID 已缩写。

```text
index, uuid, pci.bus_id, name
3, GPU-a1b2…, 00000000:65:00.0, NVIDIA A100-PCIE-80GB
```

- `3` 是本次枚举时的序号。重启后顺序可能变化，进入容器后也可能重新编号。
- `GPU-a1b2…` 是这张物理卡的 UUID，适合关联跨重启的设备记录。
- `65:00.0` 是 PCIe 总线号、设备号和功能号，前面的域号在不同工具里可能补不同数量的零。日志中的 `PCI:0000:65:00` 就可以与这里的设备对应。

如果故障发生后 `nvidia-smi` 已无法列出这张卡，日常保留的 UUID 与 PCIe 地址映射就很有用。**先记录完整报错，别只把输出交给 `wc -l` 数行。**

### 第三步，沿着时间线看内核和插件分别记录了什么

宿主机上查当前启动周期最近一小时的日志。`AER` 是 PCIe 的高级错误报告机制，`NVRM` 是 NVIDIA 内核驱动常用的日志前缀。

```bash
sudo journalctl -k -b --since '1 hour ago' --no-pager \
  | grep -Ei 'NVRM|Xid|PCIe Bus Error|AER:|nvidia[-_]uvm'
```

在管理端找到这个节点上的 NVIDIA Device Plugin。它负责向节点上的 Kubernetes 管理进程 kubelet 报告有哪些 GPU、各自是否健康。把后两项变量换成查到的命名空间和 Pod 名。

```bash
kubectl get pods -A --field-selector "spec.nodeName=$NODE" \
  | grep -Ei 'nvidia.*device-plugin|device-plugin.*nvidia'

NS=gpu-operator
PLUGIN=nvidia-device-plugin-daemonset-xxxxx
kubectl logs -n "$NS" "$PLUGIN" --all-containers=true \
  --since=1h --timestamps=true | grep -Ei 'xid|unhealthy|recovery|GPU-'
```

如果插件最近重启过，可以查相应容器的 `--previous` 日志。对齐时区后，假设你整理出下面的事件。

| 时间 | 观察点 | 记录摘要 |
| --- | --- | --- |
| 10:14:01 | 宿主机内核 | `NVRM: Xid (PCI:0000:65:00): 79, GPU has fallen off the bus.` |
| 10:14:02 | 设备插件 | `GPU-a1b2…` 被标为 `Unhealthy` |
| 10:14:05 | 节点状态 | `Capacity=8`，`Allocatable=7` |

**现在可以解释数字为什么变了。** 驱动访问 PCIe 设备失败，设备插件随后报告该卡不健康，kubelet 降低了可分配总量。Linux 的 PCI 设备列表仍可能保留该设备，列出一条记录并不保证 GPU 还能响应驱动请求。

```mermaid
flowchart TD
    A["驱动经 PCIe 访问 GPU 失败"] --> B["内核日志记录 Xid 79"]
    A --> C["驱动向管理接口上报异常"]
    C --> D["设备插件判定该卡不健康"]
    D --> E["通过 ListAndWatch 通知 kubelet"]
    E --> F["节点可分配总量从 8 变为 7"]
    F --> G["新提交的八卡任务无法放到此节点"]
```

这里有两个容易忽略的细节。

第一，设备插件通过管理接口获取事件，具体判定和恢复策略要看[插件版本与配置](https://github.com/NVIDIA/k8s-device-plugin#health-checks)。看到任意一条 Xid 就把卡永久隔离，会误伤应用自身触发的异常。第二，[Kubernetes 设备插件机制](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/)会影响后续分配，已经拿到这张卡的 Pod 仍需检查，它可能已报错或卡住。

**到这里能确认驱动失去了对这张卡的访问，仍然不能断定 GPU 芯片损坏。** 接下来要查看同一时段的 [PCIe AER 日志](https://docs.kernel.org/PCI/pcieaer-howto.html)、服务器管理控制器（BMC）的供电和温度记录，再检查同一 PCIe 交换芯片下的其他设备。如果多张卡同时异常，共用链路和电源就值得先查。

## 四、都是“显存出错”，为什么有时查代码，有时查硬件？

程序用 GPU 计算时，先申请一块显存，再通过地址读写其中的数据。把这两个动作分开，就能理解三类经常被混淆的故障。

| 现场报错 | 用数组来理解 | 先检查什么 |
| --- | --- | --- |
| `CUDA out of memory` | 想再申请一个数组，剩余空间不够 | 批大小、其他进程占用、显存泄漏、分配器状态 |
| `illegal memory access`，可能伴随 Xid 31 | 数组只有 100 个元素，程序却访问了无权访问的地址 | 数组边界、索引、指针生命周期、自定义 CUDA 算子 |
| `uncorrectable ECC error`，可能伴随 Xid 48 | 地址合法，但读取的数据未通过硬件校验且无法纠正 | 错误位置、能否隔离、驱动给出的恢复动作 |

GPU 里的内存管理单元（MMU）负责地址转换和访问权限检查。它发现非法地址时可能触发 Xid 31。越界并不保证一定触发 MMU 故障，因为越界位置有时碰巧也在已映射的区域里。

### ECC 为什么能发现错误？

ECC 是纠错码。简化地说，存储器在写数据时一起保存校验信息，读取时重新计算并比对。如果某个二进制位从 0 翻成了 1，校验结果可能帮助硬件定位并修正它。

以常见的单比特纠正、双比特检测方案为例，一位出错可以修正，两位出错可以发现但无法直接修正。实际 GPU 的不同存储区域可能采用不同保护方式。除了显存，片上的寄存器、缓存等也可能提供相应错误统计。

判断影响时要分开问两个问题。**数据能不能纠正？若无法纠正，影响能不能限制在一个应用里？**

```mermaid
flowchart TD
    A["检测到存储错误"] --> B{"数据能否纠正？"}
    B -->|能| C["自动纠正并累计次数"]
    B -->|不能| D{"能否隔离影响？"}
    D -->|能| E["受影响应用失败，其他应用可继续"]
    D -->|不能| F["多应用可能受影响，暂停向该卡派发新任务"]
    E --> G["重启受影响应用，安排后续检查"]
    F --> H["按驱动建议排空并恢复设备或节点"]
```

这就是为什么“不可纠正”和“整张卡报废”之间还有很多种可能。在支持错误隔离的设备上，比如 A100，驱动可以让故障显存页暂时退出分配，避免下一个任务再用到它。支持行重映射的硬件还可以用备用存储行替换故障行，通常要等 GPU 复位后生效。[NVIDIA 的显存错误处理说明](https://docs.nvidia.com/deploy/a100-gpu-mem-error-mgmt/latest/response-to-uncorrectable-contained-ecc-errors.html)介绍了这个过程。

### 怎样看 ECC 计数器？

```bash
nvidia-smi -q -d ECC
nvidia-smi -q -d PAGE_RETIREMENT
nvidia-smi -q -d ROW_REMAPPER
```

- `Correctable` 记录可纠正错误，`Uncorrectable` 记录不可纠正错误。
- `Volatile` 通常从本次驱动加载开始计数，`Aggregate` 记录较长期的累计值。
- `Pending` 表示有修复操作等待生效，`Failure` 则表示修复环节出现问题。要看它们分别属于哪个字段。

举个例子，某张卡昨天和今天的累计可纠正错误都是 12，另一张卡十分钟内从 0 增加到 12。两者当前读数相同，第二张更值得优先检查。比较增长速度时要确认统计周期没有因驱动重载而变化。

如果集群混用数据中心卡和 GeForce RTX 4090、5090 等消费级卡，先确认各型号实际暴露的指标。**`N/A` 表示该项没有可用读数，不能按零次错误处理。** 不同架构的修复能力也有差别，详见 [nvidia-smi 字段说明](https://docs.nvidia.com/deploy/nvidia-smi/)。

## 五、看到 Xid，应该重启进程、复位 GPU，还是处理整个节点？

Xid 的数字是事件标识，大小不代表严重程度。先按同一块卡聚合相邻日志，再看最早的异常、随后发生的清理事件和最后的恢复要求。

| Xid | 驱动观察到的事件 | 优先行动 |
| --- | --- | --- |
| 13、31 | 执行引擎异常、MMU 访问错误 | 先定位对应进程和算子。多个无关任务在同一卡复现时，再扩大到驱动和硬件 |
| 43、45 | 应用异常终止，或驱动清理执行通道 | 回看进程退出、任务取消和更早的错误，尤其别把 45 直接当根因 |
| 48、92 | 不可纠正的 ECC 错误，或单比特错误率过高 | 48 要查影响范围和恢复要求，92 要查近期增长及诊断结果 |
| 63、64 | 显存页退休或行重映射的记录成功、失败 | 63 查是否仍待生效，64 优先处理并联系支持人员 |
| 74、79 | NVLink 互连异常、主机通过 PCIe 无法访问 GPU | 74 查通信对端和链路，79 查设备、上游 PCIe 和供电 |
| 94、95 | 错误影响被限制在单个应用，或未能有效隔离 | 94 优先重启受影响应用，95 暂停新任务并按要求恢复 GPU 或节点 |
| 119、120 | GSP 管理请求超时、GSP 内部错误 | 保留固件与驱动版本、完整日志，检查是否需要复位 |
| 154 | 驱动建议的恢复动作发生变化 | 找相邻 Xid，读取当前恢复动作 |

表中列的是常见情况，各代 GPU 的事件覆盖范围不同。遇到实际故障，按 [NVIDIA Xid 目录](https://docs.nvidia.com/deploy/xid-errors/latest/analyzing-xid-catalog.html)核对具体编号、子码和同一时段的事件组合。

### 看一眼驱动建议的恢复动作

在支持该字段且驱动仍能响应的环境中，按 PCIe 地址查询目标 GPU。

```bash
nvidia-smi -q -i 0000:65:00.0 | grep -i 'GPU Recovery Action'
```

| 常见返回值 | 对运维人员意味着什么 |
| --- | --- |
| `None` | 当前没有需要执行的设备恢复动作，失败的应用仍可能需要重启 |
| `Reset` | 需要复位 GPU，先停止相关访问并确认复位范围 |
| `Reboot` | 需要重启操作系统，单独重启容器无法完成恢复 |
| `Drain P2P` | 需要先停止相关 GPU 的点对点通信，再检查恢复要求 |
| `Drain and Reset` | 停止分配新工作，让未受影响的任务到达安全检查点或结束后再复位 |

无输出可能是驱动不支持该字段、设备失联或命令执行失败。应查看完整输出，不能自动推断为 `None`。字段语义可查 [NVIDIA 恢复动作说明](https://docs.nvidia.com/deploy/a100-gpu-mem-error-mgmt/latest/error-recovery-and-response-flags.html)。

复位会影响使用该设备的进程，某些互连拓扑还要求一起处理关联 GPU。共享节点上先保留证据、确认在运行的任务和复位边界，再安排维护。恢复后用故障发生时的工作负载做最小复测。

## 六、驱动异常的两个现场，症状相似，处理方向不同

### 现场 A，驱动升级后，宿主机所有 GPU 同时不可用

```text
Failed to initialize NVML: Driver/library version mismatch
```

这条报错已经给出了很具体的线索。NVML 是用户态管理库，`nvidia.ko` 是加载进 Linux 内核的驱动模块。升级驱动时，磁盘上的库可能已经更新，内核却还在运行旧模块。

```bash
# 正在运行的内核驱动版本
cat /proc/driver/nvidia/version

# 当前内核对应的磁盘模块版本
modinfo -F version nvidia

# 已加载模块与动态链接器缓存中的候选库
lsmod | grep '^nvidia'
ldconfig -p | grep -E 'libnvidia-ml\.so|libcuda\.so'
```

前两项版本不同，说明已加载模块与磁盘上的模块存在差异。即使两者一致，也要检查进程实际加载了哪份用户态库。`ldconfig -p` 只列缓存中的候选项，应用的库搜索路径、容器挂载都可能改变最终结果。

如果宿主机正常、只有一个镜像报错，先对比容器与宿主机的库来源。这个现象比“所有 GPU 同时损坏”更符合软件环境不一致。

### 现场 B，CUDA 能计算，Isaac Sim 却找不到可用的 Vulkan 设备

把同一张 GPU 分给两个容器。训练镜像可以正常计算，仿真镜像启动渲染器时失败。两个容器都能运行 `nvidia-smi`。这时先回想开头的三条访问路径。仿真器可以用 CUDA 计算物体运动，再用 Vulkan 画出相机看到的画面。前一步成功，后一步仍可能失败。

在使用 NVIDIA Container Toolkit 按驱动能力注入组件的环境中，常见能力包括以下几项。

| 能力 | 对应的用途 | 一项最小验证 |
| --- | --- | --- |
| `utility` | NVML、`nvidia-smi` | 能否读取预期 GPU 的 UUID |
| `compute` | CUDA、OpenCL | 能否在目标卡执行计算并取回正确结果 |
| `graphics` | Vulkan、OpenGL | 能否找到 NVIDIA 图形设备，并完成一次渲染 |

假设仿真容器只请求了 `compute,utility`。它可以顺利通过前两项检查，图形库却可能没有注入。进入该容器，在有对应工具的前提下执行以下命令。

```bash
nvidia-smi -L
printenv NVIDIA_DRIVER_CAPABILITIES
vulkaninfo --summary
```

先看 `vulkaninfo` 输出中的 `deviceName` 和 `deviceType`。如果只看到 `llvmpipe` 一类的 CPU 软件实现，命令即使成功退出，也没有证明 NVIDIA GPU 在渲染。如果提示命令不存在，只能说明镜像没装这个诊断工具。

对于按能力挂载驱动库的容器，可在**创建容器时**请求 `NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics`，重新创建测试容器并对比结果。进入已启动的容器再执行 `export`，并不会补上启动时遗漏的挂载。使用 CDI 等其他注入方式时，直接核对实际注入的设备、库和配置，不能仅凭环境变量下结论。

如果仍然失败，检查 Vulkan 加载器能否找到 NVIDIA 的 ICD 清单。ICD 清单是一份描述厂商驱动库位置的配置文件。能枚举到设备后，再用同一镜像、同一渲染后端跑一个小场景，离屏输出一帧图像，验证结果和耗时。相关配置见 [NVIDIA Container Toolkit 文档](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/docker-specialized.html)和 [Vulkan 诊断工具说明](https://github.com/KhronosGroup/Vulkan-Tools/blob/main/vulkaninfo/vulkaninfo.md)。

如果仿真程序运行在 Kata 虚机里，还可以分别在宿主机、虚机和业务容器中验证。宿主机正常但虚机已经失败时，先检查虚拟设备、Guest 驱动和转发路径。虚机正常而容器失败时，再查容器内配置。

## 七、没有 Xid，GPU 就健康吗？

想象八张卡做同步训练。七张卡完成本轮计算用了约 100 毫秒，最后一张用了 300 毫秒。假设大家同时开始，必须等全部计算完成才同步，前七张卡每张都要多等约 200 毫秒。这时最先被注意到的可能是集群吞吐下降，而日志里一条 Xid 都没有。

还有一些故障只有在特定负载下才会暴露。

| 表现 | 常见原因 | 怎样缩小范围 |
| --- | --- | --- |
| 单卡持续偏慢 | 温度过高、功率限制、显存带宽下降、其他进程争用 | 用相同输入比较同型号卡的耗时、频率、功耗和温度 |
| 主机与 GPU 间拷贝变慢 | PCIe 链路降速、宽度下降、重传增多 | 在相同负载下比较链路速率、宽度、带宽和 AER 记录 |
| 单卡正常，多卡训练卡住 | NVLink、NVSwitch、跨节点网络异常，或某个进程提前退出 | 先找最早失败的进程，再分别测单机多卡和跨机通信 |
| 任务成功退出，结果却有异常 | 数据或代码问题、浮点误差、计算非确定性，少数情况可能是静默数据损坏（SDC） | 固定输入与软件版本，用参考结果和合理误差范围做跨卡复测 |
| GPU 管理命令卡住 | 驱动阻塞、固件无响应、设备通信故障 | 从另一终端收集内核和 BMC 日志，确认其他卡是否同时失去响应 |

查看降频原因可以从这条命令开始。

```bash
nvidia-smi -q -d POWER,TEMPERATURE,PERFORMANCE,CLOCK
```

达到配置的功率上限可以是正常行为，空闲时 PCIe 降速也很常见。判断慢卡时，要让被比较的卡运行相同任务，并排除 CPU、数据加载和网络等待。训练结果异常也不能直接归为 SDC，只有在控制变量后仍能稳定复现，才有充分理由继续做硬件诊断。

## 八、下一次收到 GPU 告警，先做哪几步？

先从**故障范围**决定排查起点。下面这张图适用于原本应该由宿主机 NVIDIA 驱动管理的 GPU。整卡直通给虚机时，宿主机的驱动绑定关系会不同。

```mermaid
flowchart TD
    A{"宿主机能枚举目标 PCIe 设备吗？"}
    A -->|不能| B["检查设备枚举、上游链路、供电和 BMC"]
    A -->|能| C{"宿主机能查询目标 GPU 吗？"}
    C -->|不能| D["检查驱动、固件、Xid 和 PCIe 通信"]
    C -->|能| E{"工作负载能访问分配给它的设备吗？"}
    E -->|不能| F["检查设备插件、容器注入和虚拟化路径"]
    E -->|能| G{"最小业务测试能通过吗？"}
    G -->|不能| H["按 CUDA、图形或通信路径定位"]
    G -->|能| I["复测原任务，对比性能和结果正确性"]
```

如果需要交接给另一位同事，下面两种记录的排查价值差别很大。

> **信息不足的记录**  
> GPU 3 掉了，有 Xid，准备重启。

> **可继续排查的记录**  
> 10:14（北京时间），节点 `gpu-node-01` 的 `GPU-a1b2…`（`0000:65:00.0`）出现 Xid 79。`lspci` 仍有记录，驱动无法读取该卡。设备插件随后标记其为不健康，节点可分配总量从 8 降到 7。其余七张卡可查询。已保留内核与插件日志，待核对同一时间的上游 PCIe 链路和供电事件。

如果你负责搭建监控，可以把这套思路落到三类检查上。

1. **持续采集事件和指标。** 用 NVML、DCGM 或可用的设备指标，关联内核日志、BMC 和 Kubernetes 状态。保存时间、节点、GPU UUID、PCIe 地址和任务标识。
2. **定期做小规模业务验证。** 训练节点检查计算结果与通信，渲染节点增加离屏渲染。把“能访问”“结果正确”“耗时正常”分别记录，避免一个绿色状态掩盖其他问题。
3. **恢复后再验收。** 对比故障前后的设备清单、调度状态和业务测试结果。重型压力诊断放在已排空且支持对应测试的节点上，避免干扰在线作业。

归根到底，收到一句“GPU 掉了”，最值得追问的是**谁看不到哪张卡，从什么时候开始，哪些任务受到了影响**。这三个问题问清楚了，ECC 计数、Xid 编号和调度状态才会成为同一条故障时间线上的证据。

---

## 进一步阅读

- [NVIDIA GPU 节点故障排查指南](https://docs.nvidia.com/deploy/gpu-debug-guidelines/latest/gpu-node-triage.html)给出常见 Xid 的现场处理建议和复位限制。
- [NVIDIA GPU Operator 排障示例](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/troubleshooting.html)包含可分配 GPU 数量减少时的设备插件日志。
- [NVIDIA DCGM Diagnostics](https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/dcgm-diagnostics.html)介绍显存、计算、功耗和互连诊断项目。
- [NCCL 网络排查指南](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/networking_troubleshooting.html)适合定位多节点通信卡顿。
- [GPU 静默数据损坏研究](https://arxiv.org/abs/2605.04213)通过故障注入研究错误如何影响程序结果。
