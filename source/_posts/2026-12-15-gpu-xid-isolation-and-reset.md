---
title: "八张 GPU 为什么只剩七张可调度？从一条 Xid 读懂 Kubernetes 单卡隔离与复位"
date: 2026-12-15 15:23:20
categories: AI Infra
tags: [GPU, Kubernetes, 故障排查]
description: "nvidia-smi 还能看到八张卡，Kubernetes 却只上报七张可分配。跟着 GPU 3 的 Xid 48 走过设备插件和 kubelet，解释单卡隔离、训练恢复与复位后的健康上报。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# 八张 GPU 为什么只剩七张可调度？从一条 Xid 读懂 Kubernetes 单卡隔离与复位

一台八卡服务器上的训练任务突然停了。你登录节点，发现 `nvidia-smi` 还能列出八张 GPU。再看 Kubernetes，节点却只愿意给新任务分配最多七张卡。

```yaml
status:
  capacity:
    nvidia.com/gpu: "8"
  allocatable:
    nvidia.com/gpu: "7"
```

还有个更奇怪的现象。运维人员复位了故障卡，CUDA 测试也通过了，Kubernetes 里仍然显示 7。

这两个现象可以用同一个问题解释。**谁在记录 GPU 的健康状态，谁又有权把它改回来？**

本文跟着 GPU 3 的一次故障走完全程。先看设备怎样被隔离，再读负责这件事的几段 Go 代码，最后回到训练现场，看看任务和设备分别怎样恢复。

> 阅读范围为 NVIDIA k8s-device-plugin **v0.17.1** 和 Kubernetes **v1.32.0**，采用传统 Device Plugin、整卡独占和 UUID 设备标识。MIG 会把物理卡切分成多个实例，时间切片会让多个任务共享一张卡，这些模式下不能直接套用本文的数量关系。文中日志和设备 ID 为教学示例，源码片段省略了部分日志、错误处理和同步细节。

## 1. 先认识故障现场里的三个角色

假设一台服务器有 GPU 0 到 GPU 7。一个训练 Pod 申请一张卡，分到 GPU 3。Pod 是 Kubernetes 调度应用的基本单元，里面可以运行一个或多个容器。

这个 Pod 在配置中通常只写自己需要几张卡。

```yaml
resources:
  limits:
    nvidia.com/gpu: 1
```

配置没有指定 GPU 3。那它是怎么拿到这张卡的？

| 组件 | 在哪里运行 | 它回答的问题 |
|---|---|---|
| Scheduler（调度器） | Kubernetes 控制面 | 哪个节点有足够的资源放下这个 Pod？ |
| kubelet（节点管理进程） | 每个工作节点 | 在这个节点上，具体可以把哪张卡分给容器？ |
| NVIDIA Device Plugin（设备插件） | GPU 节点上，通常每个节点一个插件 Pod | 节点有哪些 GPU、哪些健康、怎样让容器使用分配到的设备？ |

kubelet 内部负责管理设备的模块叫 **Device Manager**。它保存每个设备的 ID 和健康状态。调度器通常只看到节点级的资源数量。

这个分工解释了单卡隔离为什么能成立。即使调度器不知道 GPU 3 的名字，节点上的 kubelet 也可以在分配设备时跳过它。

## 2. Xid 是怎样出现的？

Xid 是 NVIDIA 驱动报告 GPU 异常时使用的错误编号。在 Linux 宿主机上，可以先查当前启动周期的内核日志。

```bash
sudo journalctl -k -b | grep -F 'NVRM: Xid'
```

假设日志里有这样一行，后面的细节已省略。

```text
NVRM: Xid (PCI:0000:81:00): 48, ...
```

其中 `0000:81:00` 表示设备所在的 PCI 位置，`48` 表示发生了不可纠正的 ECC 错误。ECC 是用来检测和纠正数据错误的机制。这条记录告诉我们发生了什么，接下来还需要定位设备并结合其他事件判断影响范围。

在设备仍可访问时，可以查询它的三种标识。

```bash
nvidia-smi --query-gpu=index,pci.bus_id,uuid --format=csv
```

| 标识 | 示例 | 用途 |
|---|---|---|
| Index | `3` | 当前宿主机上的枚举序号，重启后可能变化 |
| PCI Bus ID | `00000000:81:00.0` | 对照内核日志中的 PCI 地址，注意前导零和功能号 |
| UUID | `GPU-3333`（简写） | 跨组件关联同一张物理卡 |

因此，本文中的 GPU 3、`GPU-3333` 和日志里的 PCI 位置都指向同一张卡。容器内只暴露一张卡时，程序可能把它叫作 `cuda:0`。排障时直接拿这个 0 去查宿主机 GPU 0，很容易找错设备。

### 出现 Xid 就要复位吗？

先区分两件事。插件要判断设备还能不能分给新任务，运维人员要判断怎样恢复设备。两者采用的判断条件可能不同。

| Xid | 可以从事件中知道什么 | 下一步重点 |
|---|---|---|
| 31 | GPU 内存访问发生页故障 | 排查 CUDA 程序访问越界等问题，结合复现情况判断 |
| 48 | 出现不可纠正的 ECC 错误 | 查看同批事件、错误影响范围和驱动恢复建议 |
| 74 | NVLink 通信链路出现异常 | 一起检查本卡、对端和链路 |
| 79 | 驱动无法通过 PCIe 正常访问 GPU，俗称掉卡 | 评估节点和总线状态，设备可能已无法接受复位命令 |
| 94 / 95 | 错误被限制在单个应用内，或已影响其他应用 | 94 通常先重启受影响应用，95 需要按平台要求复位或重启 |

回到 Xid 48。下面假设插件成功收到事件、可以读取 UUID，且管理员没有额外忽略这个编号。

## 3. 从驱动到 kubelet，一次故障经过了什么？

先只看这张图。后面的源码分别解释图中的每一次交接。

```mermaid
sequenceDiagram
    participant N as 驱动与 NVML
    participant H as 插件 CheckHealth
    participant L as 插件 ListAndWatch
    participant K as kubelet
    participant A as API Server
    K->>L: 建立 ListAndWatch 流
    L-->>K: 首次上报八张健康卡
    H->>N: 注册设备事件并等待
    N-->>H: GPU 3 触发 Xid 48
    H->>H: 检查忽略列表并查找设备
    H->>L: 通过 channel 发送设备指针
    L->>L: 将 GPU 3 标成 Unhealthy
    L-->>K: 再次上报全部八张卡
    K->>K: 重建健康集合并排除 GPU 3
    K->>A: 更新节点可分配总量为 7
```

图中有三种通信方式。NVML 是 NVIDIA 提供给用户态程序的 GPU 管理库，插件通过它接收驱动事件。两个插件函数在同一个进程内，通过 Go channel 交接设备指针。插件和 kubelet 属于不同进程，通过本机 Unix Socket 上的 gRPC 流传递设备列表。

## 4. 第一段源码，插件如何等到 Xid？

打开 [server.go 中的启动逻辑](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.1/internal/plugin/server.go#L104-L156)。把初始化和启动两处代码放在一起看，核心只有下面几行。

```go
plugin.health = make(chan *rm.Device)

go func() {
    err := plugin.rm.CheckHealth(plugin.stop, plugin.health)
    if err != nil {
        klog.Errorf("Health check failed: %v", err)
    }
}()
```

`go func() { ... }()` 启动一个并发执行的函数，Go 把这样的执行单元叫作 goroutine。它可以一直等待 GPU 事件，插件仍然能同时处理 kubelet 的请求。

`plugin.health` 是一个无缓冲 channel，里面传递的 `*rm.Device` 是设备对象的指针。记住这个变量，稍后我们会在另一个函数里看到它的接收端。

跟进 [nvml_manager.go 的 CheckHealth](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.1/internal/rm/nvml_manager.go#L93-L96)。

```go
func (r *nvmlResourceManager) CheckHealth(
    stop <-chan interface{},
    unhealthy chan<- *Device,
) error {
    return r.checkHealth(stop, r.devices, unhealthy)
}
```

这两个箭头规定了函数能做什么。

- `stop <-chan interface{}` 只能接收，用来发现退出信号。
- `unhealthy chan<- *Device` 只能发送，用来报告异常设备。

调用方的 `plugin.health` 到这里换了个参数名，叫作 `unhealthy`。它们指向同一个 channel。

### 4.1 注册监听事件

进入 [health.go 的事件注册部分](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.1/internal/rm/health.go#L83-L129)。插件创建一个事件集合，再把多张卡注册进去。

```go
eventSet, ret := r.nvml.EventSetCreate()

eventMask := uint64(nvml.EventTypeXidCriticalError |
    nvml.EventTypeDoubleBitEccError |
    nvml.EventTypeSingleBitEccError)

for _, d := range devices {
    uuid, _, _, err := r.getDevicePlacement(d)
    // 此处省略错误处理和 MIG 相关逻辑
    parentToDeviceMap[uuid] = d

    gpu, ret := r.nvml.DeviceGetHandleByUUID(uuid)
    supportedEvents, ret := gpu.GetSupportedEventTypes()
    ret = gpu.RegisterEvents(eventMask&supportedEvents, eventSet)
}
```

可以先跳过位运算，记住两个结果。插件把自己想监听且设备支持的事件注册到同一个 `eventSet`，并建立了一张从 UUID 到设备指针的查找表。稍后收到 `GPU-3333` 的事件，就可以直接找到 GPU 3 的对象。

这里的 `|` 把多个事件类型合在一起，`&` 取插件期望和硬件支持的交集。虽然注册时包含独立的 ECC 事件，这个版本后面的处理分支只继续处理 `EventTypeXidCriticalError`。

### 4.2 等待事件并定位设备

[health.go 的等待循环](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.1/internal/rm/health.go#L131-L188)中有一行很容易误读。

```go
e, ret := eventSet.Wait(5000)
```

这里的 5000 是最长等待时间，单位为毫秒。假设调用后 300 毫秒就收到了事件，函数可以随即返回。五秒内没有事件才会超时，循环随后有机会检查退出信号。

事件成功返回后，沿着正常分支往下读。

```go
if e.EventType != nvml.EventTypeXidCriticalError {
    continue
}
if skippedXids[e.EventData] {
    continue
}

eventUUID, ret := e.Device.GetUUID()
// 此处省略 GetUUID 失败分支
d, exists := parentToDeviceMap[eventUUID]
if !exists {
    continue
}

unhealthy <- d
```

把这次故障代进去，代码就很容易读了。

| 表达式 | 本次结果 |
|---|---|
| `e.EventData` | `48`，即 Xid 编号 |
| `skippedXids[48]` | `false`，继续处理 |
| `eventUUID` | `"GPU-3333"` |
| `parentToDeviceMap[eventUUID]` | 指向 GPU 3 的设备对象 |
| `unhealthy <- d` | 将这个指针交给接收方 |

[这个版本默认忽略](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.1/internal/rm/health.go#L30-L81) 13、31、43、45、68 和 109。环境变量 `DP_DISABLE_HEALTHCHECKS` 还能额外指定忽略项或关闭检查。忽略列表体现了插件的处理策略，不能用它断定某个错误一定由应用引起。

### 4.3 为什么有时一出错就隔离了多张卡？

刚才省略的异常分支很重要。

| 插件遇到的情况 | v0.17.1 的处理 |
|---|---|
| 某张卡获取句柄或注册事件失败 | 可直接上报这张卡异常，即使没有收到 Xid |
| 等待事件超时 | 继续等待 |
| 等待事件返回其他错误 | 上报当前资源管理器负责的全部设备异常 |
| 收到事件却无法读取设备 UUID | 同样上报该管理器负责的全部设备异常 |
| UUID 读取成功，但查找表里没有该设备 | 忽略这次事件 |

所以，看到八张卡同时变成 Unhealthy 时，值得先查插件日志里的 `Error waiting for event` 或 `Failed to determine uuid`。一次监听故障也可能产生这个结果。

## 5. 第二段源码，谁把 GPU 3 改成 Unhealthy？

打开 [server.go 的 ListAndWatch](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.1/internal/plugin/server.go#L263-L284)。这个函数由 kubelet 发起调用。它先发送一次全部设备，然后保持连接，等状态有变化时继续发送。

```go
// 首次发送，省略发送失败处理
s.Send(&pluginapi.ListAndWatchResponse{Devices: plugin.apiDevices()})

for {
    select {
    case <-plugin.stop:
        return nil
    case d := <-plugin.health:
        d.Health = pluginapi.Unhealthy
        s.Send(&pluginapi.ListAndWatchResponse{Devices: plugin.apiDevices()})
    }
}
```

`select` 在这里等两件事。收到退出信号就返回，收到设备指针就修改健康状态，并向 kubelet 发送新的列表。

把两个函数的关键语句并排看。

```go
unhealthy <- d          // CheckHealth 一侧发送
d := <-plugin.health    // ListAndWatch 一侧接收
d.Health = pluginapi.Unhealthy
```

这里传递指针的好处很直观。接收方改的是插件设备表里同一个对象。再次调用 `plugin.apiDevices()` 时，列表中的 GPU 3 已经是 Unhealthy。

还有两个细节值得记住。

1. 无缓冲 channel 的发送与接收需要配对。发送完成表示接收方接到了指针，此时 kubelet 可能还没收到更新。
2. 插件第二次仍然发送八条设备记录，其中七条 Healthy、一条 Unhealthy。这样 kubelet 既知道总数，也知道具体该跳过哪张卡。

## 6. 第三段源码，谁真正阻止了再次分配？

进入 kubelet 的 [PluginListAndWatchReceiver 和 genericDeviceUpdateCallback](https://github.com/kubernetes/kubernetes/blob/v1.32.0/pkg/kubelet/cm/devicemanager/manager.go#L258-L324)。收到全量列表后，kubelet 为这类资源重建两个集合。

```go
m.healthyDevices[resourceName] = sets.New[string]()
m.unhealthyDevices[resourceName] = sets.New[string]()

for _, dev := range devices {
    if dev.Health == pluginapi.Healthy {
        m.healthyDevices[resourceName].Insert(dev.ID)
    } else {
        m.unhealthyDevices[resourceName].Insert(dev.ID)
    }
}
```

这里的 `resourceName` 就是 Pod 配置中的 `nvidia.com/gpu`。为了读起来方便，下面用序号代替 UUID。

| 集合 | 设备 |
|---|---|
| 健康设备 | 0、1、2、4、5、6、7 |
| 异常设备 | 3 |

接下来，假设故障 Pod 已经退出并释放设备，另外三个 Pod 正在使用 GPU 0、1、2。现在有一个新 Pod 申请两张卡。

在 [devicesToAllocate 的普通分配路径](https://github.com/kubernetes/kubernetes/blob/v1.32.0/pkg/kubelet/cm/devicemanager/manager.go#L605-L680)中，可以找到关键的一行。

```go
available := m.healthyDevices[resource].Difference(devicesInUse)
```

`Difference` 表示集合相减。从七张健康卡中拿掉正在用的 0、1、2，就只剩 4、5、6、7。新 Pod 可以从中分到两张，例如 4 和 5。GPU 3 在形成候选集合时就已经被排除了。

与此同时，kubelet 用 [GetCapacity](https://github.com/kubernetes/kubernetes/blob/v1.32.0/pkg/kubelet/cm/devicemanager/manager.go#L431-L491) 计算节点资源并更新 Node 状态。现在可以解释开头的数字了。

| 你想知道什么 | 计算方法 | 本例 |
|---|---|---:|
| 节点上报了多少张卡（Capacity） | 健康数 + 异常数 | 8 |
| 节点可供 Pod 分配的总量（Allocatable） | 健康数 | 7 |
| 当前还有多少张健康卡空闲 | 健康集合减去使用中的设备 | 4 |

**Allocatable 为 7 不代表现在还能新开一个七卡任务。** 调度器还要考虑已经绑定到节点的 Pod 所申请的资源。在故障 Pod 尚未退出时，它的请求也可能仍被计入。

## 7. 动手实验，没有 GPU 也能跑

把下面的完整程序保存成 `main.go`，在安装了 Go 的电脑上执行 `go run main.go`。它只模拟三件事，分别是传递设备指针、修改健康状态、筛选空闲卡。这里用数组位置代替 UUID，用布尔值代替插件的健康字符串。

```go
package main

import "fmt"

type Device struct {
    ID      int
    Healthy bool
}

func report(devices []Device, used map[int]bool) {
    healthy := 0
    var free []int
    for _, d := range devices {
        if !d.Healthy {
            continue
        }
        healthy++
        if !used[d.ID] {
            free = append(free, d.ID)
        }
    }
    fmt.Printf("Capacity=%d Allocatable=%d Free=%v\n",
        len(devices), healthy, free)
}

func main() {
    devices := make([]Device, 8)
    for i := range devices {
        devices[i] = Device{ID: i, Healthy: true}
    }
    // 只保留三个长期运行的任务，故障卡上的任务已退出。
    used := map[int]bool{0: true, 1: true, 2: true}
    report(devices, used)

    health := make(chan *Device)
    go func() {
        health <- &devices[3] // 模拟监听方定位到 GPU 3
    }()

    d := <-health            // 模拟 ListAndWatch 接收
    d.Healthy = false
    report(devices, used)
}
```

预期输出如下。

```text
Capacity=8 Allocatable=8 Free=[3 4 5 6 7]
Capacity=8 Allocatable=7 Free=[4 5 6 7]
```

试着把发送端的 `&devices[3]` 改为 `&devices[1]`。你会看到第二行的 Allocatable 仍然降到 7，但 Free 列表没有变化。因为 GPU 1 本来就被占用，从空闲集合中没有第二次扣除的必要。这个实验只模拟节点上的设备集合，调度器还会单独核算 Pod 的资源请求。

## 8. 已经在 GPU 3 上训练的进程怎么办？

回到故障刚发生的时刻。插件改了 Health，kubelet 也更新了候选集合。整个调用链里没有一步要求终止原来的训练进程，也没有一步把已经运行的 CUDA 程序迁移到另一张卡。

假设现在有八个训练进程，每个进程使用一张 GPU。分布式训练给每个进程分配一个编号，称为 rank。它们通过 NCCL 执行 AllReduce，把各自计算出的梯度汇总起来。如果使用 GPU 3 的进程在汇总前退出，其余进程可能一直等到通信超时。具体的 rank 需要查训练进程的映射，不能直接从 GPU 序号推断。

这时平台可以并行推进两件事。

```mermaid
flowchart TD
    A["定位故障 GPU 并停止新分配"] --> B["任务恢复"]
    A --> C["设备恢复"]
    B --> D["定位受影响的 Pod 和训练任务"]
    D --> E["申请替代资源并重建进程组"]
    E --> F["从最近可用的检查点继续训练"]
    C --> G["确认影响范围并排空相关设备"]
    G --> H["按驱动建议执行恢复操作"]
    H --> I{"健康验证通过？"}
    I -->|是| J["重新上报健康并核对调度状态"]
    I -->|否| K["保持隔离并进一步诊断"]
```

任务恢复可以由 DLRover 等训练容错系统配合任务控制器完成，具体能力取决于部署。若有备用节点和可用的训练检查点，训练可以先恢复，故障设备留在原节点继续排查。

要从 GPU 找到任务，可以先查 kubelet 的 [PodResources API](https://kubernetes.io/docs/reference/node/pod-level-resource-managers/)，把设备 ID 关联到命名空间、Pod 和容器，再结合训练系统记录定位 rank。只靠一条 Xid 日志拿不到完整的任务信息。

## 9. 为什么复位成功，Kubernetes 里仍然只有七张卡？

GPU Reset 尝试重新初始化设备。它不会替你保存原有的 CUDA 上下文、显存里的模型参数或训练进度。因此生产环境中要先保护训练任务，再安排设备维护。

### 9.1 先确认驱动希望你做什么

在支持该字段的驱动上，可以查看目标设备的恢复建议。下面的命令仅查询状态，执行前将变量替换成真实 UUID。

```bash
GPU_UUID='GPU-替换为完整UUID'
nvidia-smi -q -i "$GPU_UUID" | grep -i 'Recovery Action'
nvidia-smi topo -m
```

| 恢复建议 | 如何理解 |
|---|---|
| None | 驱动当前没有提出特定恢复要求，仍需结合故障记录和验证结果 |
| Reset | 释放相关设备占用后，按平台支持方式复位 |
| Drain and Reset | 停止新分配，给未受影响的任务留出结束或保存进度的时间，再复位 |
| Drain P2P | 先停止相关 GPU 之间的直接通信，再查询恢复建议 |
| Reboot | 按节点级故障处理，安排系统重启 |

旧驱动可能没有这个字段，掉卡时查询也可能失败。没有输出不能当作 None。NVLink、NVSwitch、GPU 架构及 Fabric Manager 的部署情况都会影响可独立复位的范围。

只有在维护窗口内确认相关任务已经退出、占用已释放、平台支持目标范围内的复位后，管理员才考虑执行下面的命令。**这是会中断设备工作的运维操作，学习本文不需要执行。**

```bash
sudo nvidia-smi --gpu-reset -i "$GPU_UUID"
```

复位命令返回成功后，还应验证设备可访问性、显存错误状态和 CUDA 计算。涉及多卡通信的故障还要验证链路与 NCCL 通信，必要时在空闲设备上运行 DCGM 诊断。

### 9.2 回到源码，找一找谁会写回 Healthy

再看 [ListAndWatch 的第 274 行](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.17.1/internal/plugin/server.go#L270-L281)。源码在修改状态前留了一条注释。

```go
// FIXME: there is no way to recover from the Unhealthy state.
d.Health = pluginapi.Unhealthy
```

在这个版本里，前面追踪的事件路径只会把设备标记为 Unhealthy。即使硬件复位成功，也没有对应的恢复事件通过这个 channel 把状态改回 Healthy。

| 时刻 | GPU 3 的设备状态 | 插件记录 | 节点上报的 Allocatable |
|---|---|---|---:|
| 故障前 | 正常 | Healthy | 8 |
| 故障上报完成 | 异常 | Unhealthy | 7 |
| 复位并通过设备测试 | 测试正常 | 仍为 Unhealthy | 7 |
| 插件重新确认健康，kubelet 更新完成 | 测试正常 | Healthy | 8 |

验证通过后，运维人员可按部署方式重新初始化对应节点的插件，让它重新发现并上报设备。自研平台也可以实现显式的健康恢复事件。要注意，重启插件可能丢失内存中其他设备的隔离记录，因此应先核对整台节点的故障清单，并在恢复期间维持必要的调度限制。

最终要核对两件事。设备本身通过了测试，Kubernetes 也重新把正确的设备纳入健康集合。只看节点上的数字恢复到 8，无法证明故障根因已经消失。

## 10. 下次遇到同样的问题，从哪里查起？

下面是一条只读排查路径。先确认当前 kubectl 上下文指向目标集群，再把节点名、命名空间和插件 Pod 名换成实际值。

```bash
# 1. 查看 GPU 总容量和可分配总量
NODE='gpu-node-01'
kubectl get node "$NODE" -o jsonpath='{.status.capacity.nvidia\.com/gpu}{" / "}{.status.allocatable.nvidia\.com/gpu}{"\n"}'

# 2. 在该节点上找到设备插件 Pod，名称与命名空间因部署而异
kubectl get pods -A --field-selector "spec.nodeName=$NODE" -o wide

# 3. 观察设备插件是否成功定位了故障卡
NS='替换为命名空间'
POD='替换为插件Pod名'
kubectl logs -n "$NS" "$POD" --since=2h \
  | grep -Ei 'Xid|unhealthy|waiting for event|determine uuid'
```

再登录对应宿主机，结合第 2 节的内核日志和设备映射，按时间对齐这三类信息。

- **内核日志有 Xid，插件没报异常。** 核对插件版本、忽略列表、健康检查配置和事件发生时插件是否运行。
- **多张卡同时被标记异常。** 检查 NVML 等待事件或获取 UUID 是否失败，再判断硬件故障范围。
- **设备测试正常，节点数量没恢复。** 检查插件是否重新上报 Healthy，以及 kubelet 的节点状态是否已经更新。
- **节点总量恢复，训练仍然卡住。** 回到训练进程组，检查失败进程、NCCL 通信和任务控制器的恢复记录。

读完这条链路，再看开头的 8 和 7，就能把它们放回各自的位置。**驱动报告错误，插件标记具体设备，kubelet 排除故障卡，调度器根据总量选节点。** 而训练任务能否继续、设备何时可以重新上线，还要分别验证。

## 延伸阅读

- [NVIDIA Xid Catalog 分析指南](https://docs.nvidia.com/deploy/xid-errors/latest/analyzing-xid-catalog.html)讲解如何结合一组错误事件选择处理动作。
- [NVIDIA GPU Node Triage](https://docs.nvidia.com/deploy/gpu-debug-guidelines/620/gpu-node-triage.html)列出了常见 GPU 异常及相应的排查建议。
- [NVIDIA System Management Interface](https://docs.nvidia.com/deploy/nvidia-smi/)说明 GPU Reset 的前置条件、拓扑限制和恢复动作。
- [Kubernetes Device Plugins](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/)介绍注册、ListAndWatch、Allocate 和设备健康状态。


## 附录：同样剩七张健康卡，为什么空闲卡数不同？

我在 macOS arm64 上用 Go 1.23.1 运行了第 7 节的原程序，输出与文中预期一致。接着每次从八张健康卡重新开始，固定 GPU 0、1、2 已占用，只改发送端的设备编号，依次模拟八个故障位置。

| 模拟故障位置 | Allocatable | 程序输出的 Free | 空闲卡数 |
|---|---:|---|---:|
| GPU 0、1、2 中任意一张 | 7 | `[3 4 5 6 7]` | 5 |
| GPU 3 | 7 | `[4 5 6 7]` | 4 |
| GPU 4 | 7 | `[3 5 6 7]` | 4 |
| GPU 5 | 7 | `[3 4 6 7]` | 4 |
| GPU 6 | 7 | `[3 4 5 7]` | 4 |
| GPU 7 | 7 | `[3 4 5 6]` | 4 |

拿 GPU 1 和 GPU 3 对照。隔离 GPU 1 后，仍然健康且已占用的只有 0、2 两张，空闲数是 7 − 2 = 5。隔离 GPU 3 后，0、1、2 三张都健康且已占用，空闲数是 7 − 3 = 4。

所以，直接用 7 减去 3 个任务，会在第一种情况下把 GPU 1 扣两次。反过来，看到 `Free` 里有五张卡，也不能断定五卡 Pod 能调度进来。程序没有模拟调度器对已绑定 Pod 请求量的核算。

[下载第 7 节的 Go 源码](/examples/gpu-xid-isolation.go)，保存为 `main.go`，执行 `go run main.go`。把 `health <- &devices[3]` 中的下标分别换成 0 到 7，每次重新运行即可对照上表。

本次只验证了 Go 程序中的设备状态和候选集合。没有连接真实 GPU 或 Kubernetes 集群，也没有触发 Xid 或执行硬件复位。
