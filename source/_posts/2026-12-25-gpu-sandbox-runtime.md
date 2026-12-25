---
layout: post
title: "为什么少一个 Unix socket，GPU 沙箱就启动不了？"
date: 2026-12-25 17:04:59
categories: [AI Infra]
tags: [GPU, Kubernetes, NVIDIA, CDI, gVisor, 容器运行时]
description: "两个 GPU 渲染模板因缺少 NVIDIA socket 启动失败，对照节点却能正常运行。沿着 runc、gVisor 和 CDI 的挂载记录，查清哪些配置会让一个可选的管理接口成为启动依赖。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
title_break_after: "，"
stack_tables: true
---
# 为什么少一个 Unix socket，GPU 沙箱就启动不了？

一组强化学习采样任务使用同一套客户端参数创建沙箱。CPU 沙箱能读写文件、执行命令，换成三个 GPU 模板却都收到 HTTP 500。两个渲染模板报同一个 NVIDIA socket 不存在，一个 PyTorch 模板报挂载列表解析失败。

在一台用来对照的节点上，这个 socket 也不存在，GPU 容器却运行正常。为什么同样缺少一个文件，结果会不同？

**关键在于容器启动时是否要求挂载这个 socket。** 普通 CUDA 计算无需连接 `nvidia-persistenced`。一旦容器配置中声明了绑定挂载，运行时就必须先打开宿主机上的源路径。这一步失败时，应用还没开始执行。

> 两次渲染失败的直接原因已经明确。第三次失败是否同源、挂载由谁注入、请求落在哪些节点，仍需故障现场的记录。对照节点只用来说明如何区分几种运行机制。

## 1. 从 HTTP 500 找到容器启动的失败点

CPU 和 GPU 请求可能落在不同节点，也可能选用不同运行时。沿着 HTTP 响应中的错误链向内看，就能把三次失败分成两组。

| 样本 | 失败阶段 | 原始报错中的关键片段 | 能确认的事实 |
| --- | --- | --- | --- |
| 两个渲染模板 | runc 创建容器 | `open /run/nvidia-persistenced/socket: no such file or directory` | runc 处理挂载请求时，在它所见的文件系统中找不到源路径 |
| 一个 PyTorch 模板 | gVisor 的 runsc 启动容器 | `reading mounts file: error unmarshaling mounts: unexpected end of JSON input` | runsc 未读到完整的挂载列表，日志中的 JSON 内容为空 |

为什么模板列表还显示 `ready`？这套服务在构造已发布模板的响应时，将 `buildStatus` 固定填为 `ready`。创建时，数据面会另行等待 Pod 就绪，并把 Kubernetes 报告的 `RunContainerError` 映射为 HTTP 500。二者分别描述模板目录和一次具体的启动尝试。延长超时或修改出站网络策略都无法补齐缺失的挂载源。

## 2. Kubernetes 如何把一张 GPU 交给容器

Pod 申请 `nvidia.com/gpu: 1` 时，调度器根据资源数量等约束选择节点。节点上的 kubelet 设备管理器选定设备 ID，再调用 NVIDIA Device Plugin 的 `Allocate`。以 containerd 为例，kubelet 通过容器运行时接口（CRI）转交插件返回的设备信息。应用能否使用分配到的 GPU，还取决于运行时如何配置设备、驱动库和挂载。[Kubernetes 设备插件机制](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/)

### 驱动、Toolkit 和 CDI 各负责什么

| 组件 | 职责 | 排障时看什么 |
| --- | --- | --- |
| NVIDIA Driver | 宿主机内核驱动管理硬件，用户态驱动库向应用提供接口 | 设备节点、驱动版本和用户态库路径 |
| NVIDIA Container Toolkit | 发现设备、驱动库和服务端点，可通过运行时 Hook 注入资源，也可生成 CDI 描述 | 实际调用的运行时二进制、配置文件和生成日志 |
| CDI（Container Device Interface） | 规定设备命名方式，以及如何向 OCI 运行时配置添加设备节点、挂载、环境变量及 Hook | `kind`、`devices` 和两层 `containerEdits` |
| containerd 和 OCI 运行时 | containerd 准备容器配置，runc 或 runsc 等运行时执行创建和启动 | RuntimeClass 对应的 handler、OCI 配置及运行时日志 |

OCI（Open Container Initiative）定义了容器运行时配置的格式。排查时常见的 `config.json` 就是这份配置，可以从中查到挂载、设备和 Hook。

镜像里的 CUDA Runtime、框架和算子库负责运行应用。宿主机提供与内核驱动配套的驱动接口，例如 `libcuda.so.1`。即使镜像内容完全相同，换一台节点也可能改变最终注入的文件和设备。[NVIDIA Container Toolkit 架构](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/arch-overview.html)

### 两条常见的 GPU 注入路径

```text
Pod 申请 GPU → 调度到节点 → kubelet 调用 Device Plugin 的 Allocate
                             │
                             ├─ Legacy 示例
                             │  NVIDIA_VISIBLE_DEVICES 标识设备
                             │  → NVIDIA Runtime 添加 prestart Hook
                             │  → runc 创建期间由 Hook 配置 GPU 资源
                             │
                             └─ 原生 CDI 示例
                                CRI 的 CDIDevices 携带完整设备名
                                → containerd 解析匹配的 CDI 规范
                                → 将设备与挂载写入 OCI 配置，交给运行时执行
```

`envvar` 和 `cdi-cri` 描述插件怎样传递设备标识，`legacy` 描述 NVIDIA Runtime 怎样注入资源。NVIDIA Runtime 可以在修改配置后调用 runc，因此仅凭报错中出现 runc，无法判断使用了哪条注入路径。

磁盘上有 CDI 文件，也要核对容器实际请求的设备名。反过来，即使没有静态文件，NVIDIA Runtime 还支持按请求在内存中生成规范的 JIT-CDI。[NVIDIA Device Plugin 的设备传递策略](https://github.com/NVIDIA/k8s-device-plugin#configuration-option-details) · [NVIDIA CDI 支持](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/cdi-support.html)

## 3. 一个可选的管理接口，如何变成启动依赖

在无图形桌面的计算节点上，最后一个 GPU 客户端退出后，驱动可能释放该 GPU 的部分初始化状态。启用持久化后，`nvidia-persistenced` 可在后台保持设备文件打开，减少后续任务重复初始化的开销。它不会为下一个任务保留上一个进程的模型、CUDA 上下文或显存内容。

守护进程通过 Unix 域套接字（socket）提供本机管理接口。例如，`nvidia-smi` 可以经由它调整持久化模式。即使业务容器无法访问该管理接口，宿主机仍可为它保持 GPU 初始化状态。[NVIDIA 驱动持久化机制](https://docs.nvidia.com/deploy/driver-persistence/latest/persistence-daemon.html)

### 一次公共挂载会影响哪些设备

下面的 YAML 用两个虚构设备条目说明作用范围，省略了驱动库、权限和 Hook。它仅用于解释结构，不适合作为部署配置。

```yaml
cdiVersion: "0.7.0"
kind: nvidia.com/gpu
devices:
  - name: "0"
    containerEdits:
      deviceNodes:
        - path: /dev/nvidia0
  - name: "1"
    containerEdits:
      deviceNodes:
        - path: /dev/nvidia1
containerEdits:
  deviceNodes:
    - path: /dev/nvidiactl
  mounts:
    - hostPath: /run/nvidia-persistenced/socket
      containerPath: /run/nvidia-persistenced/socket
      options: [rbind]
```

请求 `nvidia.com/gpu=0` 时，运行时合并设备 0 的专属修改和顶层公共修改。换成设备 1，专属设备节点会变，公共 socket 挂载依然保留。因此，多个镜像、不同 GPU 都可能在相同的挂载步骤失败。影响范围取决于哪些容器实际使用这份规范。[CDI 规范中的容器配置修改](https://github.com/cncf-tags/container-device-interface/blob/main/SPEC.md#oci-edits)

| 运行时所见的源路径 | 启动配置中的挂载要求 | 对这一步的影响 |
| --- | --- | --- |
| 找不到 | 没有要求 | 运行时不会尝试这次挂载 |
| 找不到 | 明确要求 | 打开源路径可返回 `ENOENT`，容器创建失败 |
| 找得到 | 明确要求 | 可以继续尝试挂载，权限、路径类型和监听进程仍需单独核对 |

一种可能的故障过程是，生成 CDI 时 socket 存在，后来守护进程退出或路径发生变化，静态配置仍保留原挂载。另一种可能是生成器与运行时看到的挂载命名空间或驱动根目录不同。要区分它们，需要对照**故障时刻的有效挂载源、生成记录和运行时所见路径**。单凭 `ENOENT` 无法确定是谁添加了挂载。

### 为什么 gVisor 只报 JSON 为空

以一个公开的 runsc 版本为例，runsc 创建 gofer 进程，并通过管道接收解析后的挂载列表。gofer 先准备根文件系统、执行挂载、解析目标路径，随后才写出 JSON。若它在写入前退出，读取端会在空内容上解析 JSON，于是报 `unexpected end of JSON input`。[管道建立](https://github.com/google/gvisor/blob/release-20261012.0/runsc/container/container.go#L1528-L1535) · [gofer 的处理顺序](https://github.com/google/gvisor/blob/release-20261012.0/runsc/cmd/gofer.go#L196-L260) · [读取端错误](https://github.com/google/gvisor/blob/release-20261012.0/runsc/specutils/specutils.go#L342-L353)

这里的 `mounts file` 指运行时内部传递挂载列表的通道。客户端补传 `mounts: []` 无法修复这条通道。应沿容器 ID 向前查 gofer 的首条错误。若它也在打开同一 socket 时收到 `ENOENT`，才能把两类错误归为同一类挂载故障。若先出现其他挂载、权限、Hook 或 nvproxy 兼容性错误，应分别处理。

## 4. 对照节点上，谁生成 CDI，谁实际使用它

回到那台没有 socket 的 Linux 节点。它的磁盘上恰好有一份 CDI 文件。要知道这份文件和运行中的容器有什么关系，需要分别核对文件的写入记录和容器的启动记录。

### 谁写入了文件？

| 线索 | 宿主机刷新服务 | NVIDIA Device Plugin 自行生成 |
| --- | --- | --- |
| 常见文件 | `/var/run/cdi/nvidia.yaml` | `/var/run/cdi/k8s.device-plugin.nvidia.com-gpu.json` |
| 常见 `kind` | `nvidia.com/gpu` | `k8s.device-plugin.nvidia.com/gpu` |
| 核实依据 | systemd 单元的输出路径、执行日志和文件修改时间 | 插件启用 CDI 的策略、生成日志和写入宿主机的挂载目录 |

文件名和 `kind` 都是线索。两种生成器可以共存，手工生成也能产生相同的文件名。要将生成日志中的输出路径、写入时间和文件内容对上。[插件的设备命名](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.18.1/cmd/nvidia-device-plugin/plugin-manager.go#L46-L55) · [插件生成条件](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.18.1/internal/cdi/cdi.go#L79-L83) · [文件写入逻辑](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.18.1/internal/cdi/cdi.go#L162-L193)

在对照节点上，`nvidia-cdi-refresh.service` 指定的输出文件与磁盘上的唯一一份规范一致，成功日志与文件修改时间精确到同一秒。生成日志记录了找不到 socket，最终规范中也没有这项挂载。文件里出现的 `/usr/bin/nvidia-persistenced` 是可执行文件。只搜索进程名会把它误判为 socket。

**这份静态文件由宿主机刷新服务生成。** 该服务类型为 `oneshot`，一次生成成功后状态可以是 `inactive (dead)`。判断是否成功应同时看上次执行结果、时间和输出文件。

### GPU 容器实际用了哪条路径？

这台机器同时运行系统 containerd 和 Kubernetes 发行版自带的 containerd。宿主机默认配置写着 `auto`，Kubernetes 使用的 NVIDIA 包装脚本却显式指向另一份配置，其中是 `mode = "legacy"`。只打开默认配置会漏掉这层选择。

三份记录指向了同一条启动路径。

1. Device Plugin 日志显示 `deviceListStrategy=["envvar"]`、`passDeviceSpecs=true`。
2. 抽查的 kubelet GPU 分配记录均包含 `NVIDIA_VISIBLE_DEVICES` 和设备信息，未发现对应的 CDI 设备名。
3. 按 Pod UID 和容器名匹配运行中的 OCI 配置。抽查的配置都含 `nvidia-container-runtime-hook`，均未声明该 socket 挂载。

**抽查的 GPU 容器使用了 Legacy Hook。** 它们的启动配置没有要求挂载这个 socket，修改节点上的静态 CDI 文件也不会改变这条路径。没有证据表明这台机器承载过三次失败请求。

## 5. 排除 socket 会影响什么

NVIDIA Container Toolkit 的 IPC 发现逻辑可以向容器提供多个宿主机服务端点。这里的 IPC 指进程间通信。要评估变更影响，需要先分清各端点的使用方。[NVIDIA IPC 发现源码](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.19.1/internal/discover/ipc.go#L32-L65)

| 端点或机制 | 谁会用到 | 取消相应挂载的影响 |
| --- | --- | --- |
| `/run/nvidia-persistenced/socket` | 容器内需要联系宿主机持久化守护进程的管理工具 | 工具失去这条管理通道。宿主机仍可自行维持持久化状态，常规 CUDA 计算不直接依赖此通道 |
| `/run/nvidia-fabricmanager/socket` | 通过该 Unix socket 使用 Fabric Manager 的管理客户端 | 客户端可能无法连接。NVSwitch 节点仍需按硬件要求维护宿主机互联服务 |
| `/tmp/nvidia-mps` | 通过默认管道目录连接 CUDA 多进程服务（MPS）、共享一张 GPU 的进程 | 依赖该目录的多进程共享方案可能失效，需核对 MPS 服务和管道位置 |
| CUDA IPC | 通过句柄共享 GPU 显存或事件的多个进程 | 上述挂载开关不会直接关闭 CUDA IPC API。多进程通信仍需按应用实际配置验证 |

相关机制见 [Fabric Manager 接口](https://docs.nvidia.com/datacenter/tesla/fabric-manager-user-guide/index.html)、[CUDA MPS](https://docs.nvidia.com/deploy/mps/latest/when-to-use-mps.html) 和 [CUDA IPC](https://docs.nvidia.com/cuda/cuda-programming-guide/04-special-topics/inter-process-communication.html)。

### 变更要落到实际生成方

Toolkit 从 [v1.19.1](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/release-notes.html) 起在 `nvcdi` 中提供 `disable-ipc-discoverer`。它会一起跳过上述三类端点的自动发现，无法只选其中一个。其他组件显式添加的挂载也不会被这个开关自动删除。

| 场景 | 可考虑的处理 |
| --- | --- |
| 宿主机刷新服务生成，确认三类端点都不需要 | 在服务读取的环境文件（通常为 `/etc/nvidia-container-toolkit/nvidia-cdi-refresh.env`）中评估 `NVIDIA_CTK_CDI_GENERATE_FEATURE_FLAGS=disable-ipc-discoverer`，保留已有特性设置。[CLI 参数定义](https://github.com/NVIDIA/nvidia-container-toolkit/blob/v1.19.1/cmd/nvidia-ctk/cdi/generate/generate.go#L232-L238) |
| Device Plugin 生成，且插件内嵌库支持该特性 | 核对插件版本、部署方式和生效配置。支持的独立 Helm Chart 可通过 `cdi.featureFlags` 传入 `CDI_FEATURE_FLAGS`。[公开版本示例](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.19.3/deployments/helm/nvidia-device-plugin/templates/daemonset-device-plugin.yml#L167-L170) |
| 需要保留 MPS 或 Fabric Manager | 若服务本应存在，先恢复真实端点并核实路径。确需只移除持久化 socket 时，在受控生成流程中过滤对应的 `hostPath`，检查公共和设备级修改，保留其他挂载 |
| 实际走 Legacy Hook，或使用的规范没有该挂载 | 追踪 Hook、模板及其他配置来源。修改无关的静态 CDI 文件无法消除该依赖 |

**宿主机 CLI 和插件内嵌库需要分别核对。** 例如公开的 [Device Plugin v0.18.1](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.18.1/go.mod#L7) 依赖 Toolkit v1.18.1，其[内嵌生成代码](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.18.1/vendor/github.com/NVIDIA/nvidia-container-toolkit/pkg/nvcdi/driver-nvml.go#L49-L63) 直接启用 IPC 发现。即使宿主机升级了 `nvidia-ctk`，已构建好的插件镜像仍使用自己的库。排查时应先确认实际版本和生成物，再判断参数是否生效。

## 6. 下一次遇到同类故障，按什么顺序排查

**第一步，找到失败的容器。** 从请求 ID 找到当时处理请求的数据面和创建时间，再用历史调度事件、Pod UID、容器 ID 及节点日志关联 `spec.nodeName` 和实际 RuntimeClass。请求 ID 中的控制面实例名无法定位 GPU 宿主机。创建失败后 Pod 可能很快被清理，预热池 Pod 的调度时间也可能早于创建请求。

**第二步，对照配置与运行时所见路径。** 下列只读命令可用于采用 systemd 和常见 CDI 目录的 Linux 节点。首先核实实际搜索目录。目录不存在或当前用户无权读取时，保留相应错误信息。

```bash
# 确认 socket 类型和监听状态
stat -L /run/nvidia-persistenced/socket
ss -xl | grep -F 'nvidia-persistenced/socket'

# 只找 socket 路径，避免误匹配同名可执行文件
grep -rFl 'nvidia-persistenced/socket' /etc/cdi /var/run/cdi

# 文件类型与修改时间可以和生成日志相互核对
ls -l --full-time /etc/cdi /var/run/cdi

# 核对刷新服务最近一次生成的时间和结果
systemctl show nvidia-cdi-refresh.service \
  -p LoadState -p Result -p ExecMainExitTimestamp
journalctl -u nvidia-cdi-refresh.service --no-pager -n 200 \
  | grep -E 'persistenced/socket|Finished|Failed'
```

如果留存了故障容器的 OCI 配置，可在本地只提取相关挂载，避免导出完整的环境变量、命令行和凭据。

```bash
jq -r '.mounts[]?
  | select((.source // "") | endswith("/nvidia-persistenced/socket"))
  | [.source, .destination] | @tsv' config.json
```

将 OCI 的 `source` 对应到 CDI 的 `hostPath`。如果两者不一致，检查设备插件、运行时包装脚本和 Hook 是否另行注入。即使当前登录终端能看到路径，也要核对故障时刻运行时的挂载命名空间和驱动根目录。历史配置已被清理时，应保留“无法确认”的结论。

**第三步，验证改动是否真正解决问题。** 在单个测试节点上保存原配置，比较变更前后的设备、库、Hook 和挂载清单。按原有隔离方式分别验证容器冷启动、最小 CUDA 运算和实际离屏渲染。使用 gVisor 或 MPS 的业务还要单独验证其对应路径。仅凭 `nvidia-smi` 能列出 GPU，无法判定 CUDA 运算和图形渲染可用。若驱动库缺失或共享能力回退，恢复原配置并由同一生成方重新生成。不要用普通空文件代替 Unix socket。

判断这类故障时，先问三个问题。**谁要求挂载这个路径？哪份配置把它带进了失败容器？创建当时，运行时能否打开它？** 答案决定了应该恢复宿主机服务、更新设备规范，还是继续追查另一条运行时路径。
