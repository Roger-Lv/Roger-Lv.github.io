---
layout: post
title: "为什么 PyTorch 能用 GPU，Isaac Sim 却启动失败？"
date: 2026-12-23 15:20:02
categories: [具身智能]
tags: [Linux, 容器, IsaacSim, Vulkan, NVIDIA, Kubernetes]
mermaid: true
description: "同一个容器里，PyTorch 能用 GPU，Isaac Sim 却无法创建设备。沿着驱动挂载和 Vulkan 加载过程，逐步排查 Docker 与 Kubernetes 中的图形故障。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
ops_index: true
verbatim_markdown: true
---
# 为什么 PyTorch 能用 GPU，Isaac Sim 却启动失败？

**从一块 GPU 到一个容器，读懂 NVIDIA 驱动挂载、Vulkan 加载与 Docker / Kubernetes 排障。**  
2026-12-23 · Linux · 容器 · 具身智能

假设你接手了一个机器人仿真任务。训练容器里能查到 RTX 4090，PyTorch 在这张卡上做矩阵乘法也成功了。换成同一容器里的 Isaac Sim，程序却在创建渲染设备时退出。你试着关掉窗口，错误依旧。

此时，最有用的下一条命令是 **在报错的容器里执行 `vulkaninfo --summary`，看它能否枚举出那张 NVIDIA GPU**。如果连这个工具都没有，先看第 5 节的备用方法。重新安装 PyTorch 很难解释这次故障。

这篇文章用这个假设案例串起一次完整排查。文中的 FFmpeg 和 Vulkan 失败日志来自无 NVIDIA 设备的 Linux 环境，已单独标明。其余输出示例用于说明判断方法。

> **适用范围**　以共享宿主机内核的 Linux 容器、NVIDIA 独立显卡和常规整卡分配为例。Kata 等带独立内核的虚拟机沙箱还要检查设备是否进入虚拟机，以及虚拟机内的驱动是否正常。本文不展开 GPU 直通、MIG 和 vGPU 的配置。

## 快速定位

| 你观察到的现象 | 先在哪里查 | 下一步 | 章节 |
| --- | --- | --- | --- |
| Pod 一直 Pending，或还没创建容器 | 管理机 | `kubectl describe pod`，看调度和创建事件 | 8 |
| 节点能看到卡，容器里没有设备 | 宿主机、目标容器 | 核对实际 GPU 请求、设备节点和运行时 | 2、4、8 |
| `nvidia-smi` 成功，PyTorch 无法计算 | 目标容器 | 检查 PyTorch 构建、`libcuda.so.1` 和设备可见性 | 4 |
| CUDA 正常，Vulkan 只列出 CPU 或找不到驱动 | 目标容器 | 检查 Loader、ICD 清单和清单指向的库 | 5 |
| 只在某个镜像里失败 | 同一节点 | 比较挂载、链接器搜索路径和实际加载的库 | 4、6 |
| 能渲染，却无法录屏 | 目标容器 | 先合成 30 帧，直接验证编码器 | 7 |
| Vulkan 能看到 NVIDIA，Isaac Sim 仍失败 | 目标容器 | 核对 RTX 支持、所选设备、驱动版本和实际相机输出 | 9 |

## 1. 从机械臂抓杯子看 GPU 的分工

想象机械臂面前有一个杯子。物理引擎知道杯子的位置和朝向，视觉模型却需要一张图片。要生成这张图片，渲染器要从虚拟相机的位置出发，计算哪些表面可见、光照如何落在杯子上，以及每个像素应该是什么颜色。

```mermaid
flowchart TD
    A["机械臂执行动作"] --> B["物理引擎更新物体位姿"]
    B --> C["RTX 渲染器生成相机画面"]
    C --> D["RGB 或深度图"]
    D --> E["策略模型推理"]
    E --> F["下一步动作"]
    F --> A
    D -->|"可选：录制"| G["NVENC 编码"]
    G --> H["存储或推流"]
    H -->|"回放训练数据"| I["NVDEC 解码"]
    I --> J["图像预处理与训练"]
```

图中有三个可以独立验证的步骤。生成图像叫**渲染**，把图像序列压成 H.264 码流叫**编码**，把码流还原成图像帧叫**解码**。模型直接读取显存里的相机图像时，可以完全跳过编码和解码。

**Headless 表示不打开交互窗口。** 只要视觉策略还需要虚拟相机，渲染器就得在屏幕之外生成图像，这叫离屏渲染。只读取关节角度、速度等状态的任务往往能省掉相机渲染，但框架本身可能仍会初始化图形后端。

### 一块卡上的硬件与软件接口

```mermaid
flowchart TD
    G["一块具备这些单元的 RTX GPU"] --> S["SM 流式多处理器"]
    G --> R["RT Core"]
    G --> V["视频编解码引擎"]
    G --> M["显存"]
    S --> C["通用算术与着色器计算"]
    S --> T["Tensor Core 矩阵运算"]
    R --> H["加速光线与场景求交"]
    V --> EN["NVENC 编码"]
    V --> DE["NVDEC 解码"]
    M --> B["模型参数、纹理和图像帧"]
```

这张图按功能分组。一次渲染可以同时用到 SM、RT Core 和显存。CUDA、Vulkan、OpenGL 是软件与 GPU 交互的方式，NVENC 和 NVDEC 则是专用硬件引擎。不同型号的 GPU 拥有的硬件单元也不同。

| 名称 | 在仿真任务里承担什么工作 | 一个典型调用方 |
| --- | --- | --- |
| CUDA | 运行通用并行计算，例如模型推理、矩阵运算 | PyTorch |
| Vulkan | 提交图形或计算命令，显式管理资源和同步 | Linux 上使用 Vulkan 的 RTX 渲染后端 |
| OpenGL | 通过另一套图形 API 绘制场景，驱动代管较多状态 | 传统三维可视化应用 |
| NVENC / NVDEC | 压缩图像帧，或从压缩码流恢复图像帧 | FFmpeg、视频数据管线 |
| NVML（NVIDIA 管理库） | 查询显存、温度、进程和设备状态 | `nvidia-smi`、监控程序 |

## 2. 容器里的驱动从哪里来？

先拆开三个容易混淆的名字。**NVIDIA 驱动**让进程能操作 GPU。**CUDA Toolkit** 提供开发 CUDA 程序用的编译器、头文件和库。**NVIDIA Container Toolkit** 帮助容器运行时把宿主机的 GPU 设备和驱动组件提供给容器。

以普通 Linux 容器为例，容器进程与宿主机共用一个内核。进程有自己的文件系统视图，宿主机装好的驱动文件不会自动出现在容器的根目录里。要让应用用上显卡，需要把用户态库接到内核驱动上。

```mermaid
flowchart TD
    subgraph App["容器进程及其能看到的文件"]
        P["PyTorch"] --> U["CUDA Runtime / cuBLAS"]
        U --> C["libcuda.so.1"]
        S["nvidia-smi"] --> N["libnvidia-ml.so.1"]
        I["Isaac Sim"] --> L["Vulkan Loader"]
        L -->|"读取 ICD 清单"| D["NVIDIA 图形驱动库"]
        F["FFmpeg"] --> V["编解码驱动库"]
        C --> X["设备节点与访问权限"]
        N --> X
        D --> X
        V --> X
    end
    subgraph Host["宿主机内核与硬件"]
        K["NVIDIA 内核模块"] --> G["物理 GPU"]
    end
    X -->|"打开设备并发出驱动请求"| K
```

图中的四条路径共享底层设备，上半段却各有依赖。`nvidia-smi` 成功说明管理路径可用。即使图形驱动库完全缺失，管理路径仍可能正常。

### 2.1 谁负责提供哪些文件

| 组件 | 常见来源 | 如何理解 |
| --- | --- | --- |
| `nvidia`、`nvidia_uvm` 等内核模块 | 宿主机内核 | 负责真正的设备控制与内存管理 |
| `/dev/nvidia0`、`/dev/nvidiactl`、`/dev/nvidia-uvm` | 宿主机设备，由运行时开放 | 进程通过这些字符设备与驱动通信，所需节点随任务而异 |
| `libcuda.so.1`、`libnvidia-ml.so.1` | 通常由宿主机驱动提供 | 分别对应 CUDA Driver API 和 NVML |
| NVIDIA 图形驱动库、Vulkan ICD 清单 | 通常由宿主机驱动和运行时提供 | 让 Vulkan 找到并加载厂商实现 |
| `libnvidia-encode.so.1`、`libnvcuvid.so.1` | 通常由宿主机驱动提供 | 分别供硬件编码和硬件解码使用 |
| PyTorch、`libcudart`、cuBLAS、cuDNN | 镜像、软件包或应用自身 | 由应用选择合适的用户态计算依赖 |
| `libvulkan.so.1`、`vulkaninfo`、FFmpeg | 通常由镜像或应用提供 | 分别是通用加载器、诊断工具和视频程序 |

最容易看混的是 `libcuda` 和 `libcudart`。前者属于驱动，后者是 CUDA 运行时库。普通预编译的 PyTorch 程序通常不需要容器里有 `nvcc`。`nvidia-smi` 显示的 CUDA 版本描述驱动支持能力，不能据此认定镜像里安装了某个版本的 Toolkit。CUDA 前向兼容包等特殊部署也会影响实际加载的库，排障时以进程为准。

### 2.2 “挂载驱动”到底做了什么

假设宿主机上有一个带版本号的真实文件 `libcuda.so.XXX.YY`。运行时可以通过**绑定挂载**（bind mount），把同一个文件放进容器进程可见的路径。Linux 在容器的挂载命名空间中建立这条映射，镜像层本身保持不变。

容器启动时还需要完成三件事。

1. **开放设备。** 让容器看到分配给它的设备节点，并让设备访问规则和文件权限允许应用进程打开它们。只看到文件名无法证明进程有权使用设备。
2. **准备文件。** 提供驱动库、必要的工具、厂商清单等。具体实现可以挂载文件或目录，也可能生成配置。
3. **让进程找到库。** 创建必要的符号链接、更新动态链接器缓存等。应用请求 `libcuda.so.1` 时，链接器要能解析到真正的库。

```mermaid
flowchart TD
    A["宿主机驱动文件"] -->|"绑定挂载"| B["容器内带版本号的库"]
    C["符号链接与链接器缓存"] --> B
    D["程序请求 libcuda.so.1"] --> E["动态链接器查找"]
    E --> C
    B --> F["映射进应用进程"]
    F --> G["打开获准访问的 GPU 设备"]
    G --> H["宿主机内核驱动"]
```

如果镜像中某个目录被另一处挂载覆盖，原来放在该目录的文件就会被遮住。反过来，应用自带的旧库也可能因为搜索路径靠前而被优先加载。**文件存在、程序能加载、设备能工作，分别需要证据。**

## 3. 容器启动时，谁负责把这些文件放进去？

容器引擎会准备一份 OCI 运行时配置。把它理解为启动说明书即可，里面写着要执行的进程、文件系统挂载、设备、环境变量以及在特定阶段运行的辅助程序（hook）。NVIDIA 的工具可以通过不同途径补充这份配置。

### 3.1 传统方式与 CDI

```mermaid
flowchart TD
    Q["Docker 或 kubelet 请求 GPU"] --> A{"谁解释设备请求？"}
    A -->|"NVIDIA Runtime"| B{"采用哪种模式？"}
    B -->|"legacy"| C["加入 prestart hook"]
    C --> D["hook 调用 nvidia-container-cli"]
    D --> E["准备设备、库及配置"]
    B -->|"JIT-CDI"| F["按需生成内存中的 CDI 规格"]
    A -->|"原生 CDI 引擎"| G["读取已有 CDI 规格文件"]
    F --> H["将设备、挂载、hook 写入 OCI 配置"]
    G --> H
    H --> I["低层运行时应用配置"]
    I --> E
    E --> J["启动应用进程"]
```

- **传统 legacy 模式。** 在典型的 NVIDIA Runtime 路径中，运行时为 OCI 配置加入预启动 hook，并补充部分挂载。低层运行时（例如 `runc`）在应用进程启动前执行 hook。它调用 `nvidia-container-cli`，由底层库完成相应的驱动配置。
- **原生 CDI。** CDI 全称 Container Device Interface。设备厂商把“申请这张卡时需要做什么”写成规格文件，容器引擎按设备名读取。打开规格会看到 `deviceNodes`、`mounts`、`hooks` 等字段，它们描述如何修改 OCI 配置。
- **JIT-CDI。** NVIDIA Runtime 在创建容器时按需生成一份内存中的 CDI 规格，再修改 OCI 配置。这个过程不依赖预先写好的那份设备清单。

图中省略了其他入口，例如 NVIDIA Runtime 也能显式使用已有 CDI 规格。自 [NVIDIA Container Toolkit 1.18.0](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/1.18.0/release-notes.html) 起，NVIDIA Runtime 的默认模式发生变化。常见支持 NVML 的 Linux 节点上，`auto` 可选择 JIT-CDI。仅凭 Docker 命令里出现 `--gpus`，不能确定节点实际走了哪条路径。

这也解释了一个常见现象。进入容器后再执行 `export NVIDIA_DRIVER_CAPABILITIES=all`，只会影响当前 shell 及后续子进程的环境变量。**容器创建阶段已经过去，之前缺失的挂载不会凭空出现。** 需要更改注入配置时，应通过容器启动参数或工作负载模板创建新容器。

### 3.2 哪张卡、哪组库、进程选哪张卡

| 配置位置 | 回答的问题 | 例子 |
| --- | --- | --- |
| Docker / Kubernetes 资源请求 | 为这个容器申请什么设备 | `--gpus '"device=0"'`、`nvidia.com/gpu: 1` |
| NVIDIA Runtime 或 CDI | 把已选择的哪些设备提供给容器 | `NVIDIA_VISIBLE_DEVICES=0`、CDI 名称 `nvidia.com/gpu=0` |
| 按驱动能力筛选的 NVIDIA 注入路径 | 要提供哪些驱动组件 | `NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics` |
| 应用进程 | CUDA 程序看见哪些设备、以什么顺序编号 | `CUDA_VISIBLE_DEVICES=0` |

宿主机上的 GPU 3 可能是容器中唯一的卡，于是程序把它叫作 `cuda:0`。跨环境对照优先看 UUID 或 PCI 总线地址。`CUDA_VISIBLE_DEVICES` 作用于 CUDA 枚举，不能用来判断 Vulkan 会选择哪张卡。

### 3.3 训练容器和仿真容器如何选择驱动组件

在按驱动能力筛选组件的路径中，`NVIDIA_DRIVER_CAPABILITIES` 未设置或为空时，文档给出的默认组合是 `compute,utility`。**显式传值会替换默认组合**，所以给训练容器增加图形能力时要保留原有项。

| 值 | 需要的驱动功能 | 常见用途 |
| --- | --- | --- |
| `compute` | CUDA、OpenCL | 训练、推理 |
| `utility` | NVML、`nvidia-smi` | 查询和监控 |
| `graphics` | Vulkan、OpenGL、EGL 图形驱动支持 | 离屏渲染 |
| `video` | NVIDIA 视频编解码驱动 | 硬件录制、视频解码 |
| `display` | 窗口显示相关支持 | 桌面应用，仍需可访问的显示服务 |
| `compat32` | 32 位驱动组件 | 运行旧程序 |
| `all` | 当前可用的全部驱动能力 | 对照诊断 |

普通训练常用 `compute,utility`。加上视觉仿真时常用 `compute,utility,graphics`。如果还需要 NVENC 录制，再加 `video`。Vulkan 这个 API 本身并不要求同时使用 CUDA 和 NVML，后两项是这个综合任务的需要。

这里的 capabilities 指 NVIDIA 驱动功能，和 Linux 的 `CAP_SYS_ADMIN` 等进程权限是两件事。增加进程权限无法为镜像补上缺失的图形库。

**先确认运行时是否按这个变量筛选。** 原生 CDI 的设备、挂载和 hook 由规格描述，JIT-CDI 要看运行时生成的配置。不能把 legacy 的变量当成所有路径都生效的开关。CDI 容器里甚至可能出现 `NVIDIA_VISIBLE_DEVICES=void`，用来避免重复注入。看到它时先查实际设备与挂载。

## 4. 在故障容器中，逐层找证据

下面的命令按执行位置分组。先保存原始错误，尽量选择与应用相同的容器、用户、Python 环境和启动参数。Docker 用户可用 `docker exec -it sim sh` 进入名为 `sim` 的运行中容器。Kubernetes 用户先看第 8 节的 `kubectl exec` 示例。另开一个带齐了驱动工具的调试容器，最多能说明那个调试容器的情况。

### 4.1 宿主机和容器分别看到了哪张卡

**在 GPU 宿主机上执行**，记录型号、UUID、PCI 地址和驱动版本。

```bash
nvidia-smi --query-gpu=name,uuid,pci.bus_id,driver_version --format=csv
```

已确认节点安装了管理工具但仍然无法正常查询时，先处理节点驱动、设备状态或管理库问题。宿主机计算正常也不保证装齐了图形组件。如果宿主机提供 `vulkaninfo`，可以在同一张卡上再测一次 `vulkaninfo --summary`，记录结果供对照。

**在目标容器内执行**，先检查能看到什么。

```bash
id
ls -l /dev/nvidia*
nvidia-smi --query-gpu=name,uuid,pci.bus_id,driver_version --format=csv
env | grep -E '^(NVIDIA_VISIBLE_DEVICES|NVIDIA_DRIVER_CAPABILITIES|CUDA_VISIBLE_DEVICES|LD_LIBRARY_PATH)='
```

- `nvidia-smi: command not found` 说明当前 shell 没找到该工具。检查 `PATH`、工具和 `utility` 组件，继续做应用测试。
- 宿主机正常、容器没有相应设备节点时，退回容器创建环节，查设备分配和注入。此时修改模型代码通常没有帮助。
- 设备存在但应用报 `Permission denied` 时，看应用用户、设备权限、设备访问规则及安全策略。不要直接把容器改成特权模式来掩盖原因。
- 输出中没有某个环境变量，只能说明当前进程没有该变量。镜像入口脚本、设备插件和 CDI 都会影响最终环境。

### 4.2 文件真的挂进来了吗

**在目标容器内执行。** Linux 的 `/proc/self/mountinfo` 记录当前进程所在挂载命名空间的挂载信息。第 4 列是该挂载在源文件系统中的根，第 5 列是进程看到的挂载点，第 6 列是挂载选项。

```bash
awk '$5 ~ /(nvidia|libcuda|libnvcuvid|vulkan|glvnd)/ {
  print "root=" $4, "target=" $5, "options=" $6
}' /proc/self/mountinfo
```

可能出现类似的记录，版本号与路径已简化。

```text
root=/usr/lib/.../libcuda.so.XXX.YY target=/usr/lib/.../libcuda.so.XXX.YY options=ro,relatime
```

这说明容器里该路径有独立挂载，`ro` 代表只读。第 4 列不能直接当作宿主机绝对路径。**这里没搜到某个库，也不能断言它不存在。** 如果运行时挂载了上层目录，或者库来自镜像，挂载表里就未必有它的单独条目。

接着查动态链接器缓存，并定位它列出的第一个 `libcuda.so.1`。

```bash
ldconfig -p | grep -E 'libcuda\.so|libnvidia-ml|libvulkan|libGLX_nvidia|libEGL_nvidia|libnvidia-encode|libnvcuvid'

lib=$(ldconfig -p | awk '$1=="libcuda.so.1" {print $NF; exit}')
if [ -n "$lib" ]; then
    real=$(readlink -f "$lib")
    printf 'resolved=%s\n' "$real"
    findmnt -T "$real" -o TARGET,FSTYPE
fi
```

`ldconfig -p` 只读缓存。`readlink -f` 追到符号链接最终指向的文件。`findmnt -T` 找出覆盖该文件的挂载点。若挂载点就是库文件本身，符合单文件挂载的特征。若只显示 `/` 或 `/usr`，就要继续看实际文件来自哪一层。精简镜像可能没有这些工具，可从下一步的进程映射入手。

### 4.3 应用到底加载了哪个库

Linux 动态链接器还会考虑应用内置的搜索路径、`LD_LIBRARY_PATH` 等。缓存里的第一个候选，未必是进程实际加载的库。

有 Python 3 时，可以在容器内做一次加载实验。它会检查多类库，训练容器缺少视频相关库很正常。

```bash
python3 - <<'PY'
import ctypes

for name in ("libcuda.so.1", "libnvidia-ml.so.1", "libvulkan.so.1",
             "libnvidia-encode.so.1", "libnvcuvid.so.1"):
    try:
        ctypes.CDLL(name)
        print("能加载", name)
    except OSError as error:
        print("加载失败", name, error)
PY
```

它只证明这个 Python 进程能否载入某个库。要确认**业务进程已经映射了哪份文件**，在它执行过相关操作后，用容器内的实际 PID 查看。

```bash
pid=1234  # 换成业务进程在当前 PID 命名空间里的编号
awk '/libcuda\.so|libnvidia|libvulkan|libGLX|libEGL|libnvcuvid/ {
    print $NF
}' "/proc/$pid/maps" | sort -u
```

`/proc/self/maps` 里的 `self` 指读取文件的进程。例如用 `cat /proc/self/maps`，看到的是 `cat` 自己，无法借此判断 Isaac Sim 加载了什么。业务进程已退出时，可在可控的复现环境中用 glibc 的 `LD_DEBUG=libs` 观察命令启动时尝试过的库路径。读取其他进程的映射也可能受到权限限制。

### 4.4 用一次真实计算验证 CUDA

如果镜像带有 PyTorch，请使用业务环境的 Python。下面的测试会分配显存、运行矩阵乘法、等待 GPU 完成并读回结果。

```bash
python3 - <<'PY'
import torch

print("PyTorch:", torch.__version__, "CUDA build:", torch.version.cuda)
print("available:", torch.cuda.is_available())
if not torch.cuda.is_available():
    raise SystemExit("CUDA unavailable")
print("device:", torch.cuda.get_device_name(0))
x = torch.ones((64, 64), device="cuda")
y = x @ x
torch.cuda.synchronize()
print("result:", y[0, 0].item())  # 期望 64.0
PY
```

在 NVIDIA 场景中，`torch.version.cuda` 为 `None` 时先核对安装的 PyTorch 构建。结果为 `64.0` 时，说明这个环境完成了一次 CUDA 计算。现在如果问题只出在渲染，就沿图形路径继续查。

## 5. CUDA 通过后，沿 Vulkan 的加载过程排查

### 5.1 为什么已经有 `libvulkan.so.1`，还会找不到驱动

Vulkan 支持多家 GPU 厂商。应用通常先调用通用的 **Vulkan Loader**（Linux 上常见为 `libvulkan.so.1`）。Loader 要发现厂商的驱动实现，通常会查找称为 ICD（Installable Client Driver）的驱动清单。JSON 清单像一条索引，里面的 `library_path` 指向真正要加载的库。

```mermaid
flowchart TD
    A["应用调用 Vulkan"] --> B{"能加载通用 Loader？"}
    B -->|"否"| C["查镜像依赖和搜索路径"]
    B -->|"是"| D{"发现 NVIDIA ICD 清单？"}
    D -->|"否"| E["查清单挂载和环境变量"]
    D -->|"是"| F{"能加载清单指定的驱动库？"}
    F -->|"否"| G["查库文件和依赖项"]
    F -->|"是"| H{"枚举到目标 NVIDIA GPU？"}
    H -->|"否"| I["查设备分配、权限与驱动"]
    H -->|"是"| J["验证应用要求的功能和相机画面"]
```

**第一步，在目标容器里看完整的设备列表。**

```bash
vulkaninfo --summary
```

| 输出或错误 | 怎么解读 |
| --- | --- |
| `vulkaninfo: command not found` | 先确认诊断工具是否安装。Debian / Ubuntu 常见包名为 `vulkan-tools`，工具缺失本身说明不了驱动状态 |
| `libvulkan.so.1: cannot open shared object file` | 进程连通用加载器都没找到。检查镜像中的 Loader 和链接器搜索路径 |
| `Found no drivers!` | Loader 没有找到能使用的厂商驱动，继续查清单搜索和库加载日志 |
| `VK_ERROR_INCOMPATIBLE_DRIVER` | 可能由多种原因触发，回看它前面的第一条具体错误 |
| 仅有 `llvmpipe`、`deviceType = ...CPU` | 找到的是 CPU 软件实现。若另有 NVIDIA 设备，还要确认应用选中了哪一块 |
| 有 NVIDIA 型号和对应的设备 UUID | Vulkan 枚举成功。RTX 所需扩展、显存和实际渲染仍需单独验证 |

无桌面环境可能提示没有 `DISPLAY`、跳过窗口表面检查。先看后面有没有目标 GPU。离屏渲染与创建桌面窗口要分别验证。

**第二步，看 Loader 实际搜索了哪里。**

```bash
env | grep -E '^(VK_DRIVER_FILES|VK_ICD_FILENAMES|VK_ADD_DRIVER_FILES|VK_LOADER_DRIVERS_SELECT|VK_LOADER_DRIVERS_DISABLE)='
grep -H '"library_path"' /etc/vulkan/icd.d/*.json /usr/share/vulkan/icd.d/*.json 2>/dev/null
VK_LOADER_DEBUG=error,warn,driver vulkaninfo --summary
```

上面只列了两个常见目录。系统还可能搜索其他位置，最终以 Loader 日志为准。现代 Loader 支持 `VK_DRIVER_FILES`，旧变量 `VK_ICD_FILENAMES` 也可能残留。它们可以替换默认的清单搜索范围。

如果怀疑启动脚本把路径指向旧镜像，可以只对一次测试取消这两个覆盖值，不改变当前 shell 的配置。

```bash
env -u VK_DRIVER_FILES -u VK_ICD_FILENAMES \
    VK_LOADER_DEBUG=error,warn,driver vulkaninfo --summary
```

若取消覆盖后目标 GPU 出现，回到 Dockerfile、入口脚本或 Pod 环境变量，找出谁设置了旧路径。不要通过删除节点上的其他厂商清单来碰运气。

**第三步，核对清单指向的库。** 例如某些 NVIDIA ICD 清单会写 `"library_path": "libGLX_nvidia.so.0"`。此时可以按第 4 节的方法检查这个库，以实际清单内容为准。若主库存在却提示另一个 `.so` 缺失，优先查报错点名的依赖。需要详细路径时，在使用 glibc 的镜像里执行下面的命令。

```bash
LD_DEBUG=libs vulkaninfo --summary 2>&1 | grep -Ei 'libvulkan|nvidia|not found|error'
```

这条管道只用于筛选日志。判断命令是否成功时，直接运行未接 `grep` 的原命令，避免误读管道最后一个程序的退出码。

### 5.2 没有 vulkaninfo 时，怎样读到真实错误

如果镜像内的 FFmpeg 支持 Vulkan，可以让它尝试初始化一个 Vulkan 设备。这个备用测试能触发 Loader，不能替代完整的设备列表。

```bash
VK_LOADER_DEBUG=error,warn,driver ffmpeg -hide_banner -loglevel error \
    -init_hw_device vulkan=vk -f lavfi -i testsrc2 \
    -frames:v 1 -f null -
```

在一台装有 `libvulkan.so.1`、没有 NVIDIA 设备且未发现任何 ICD 清单的 Debian 13 环境中，用 FFmpeg 7.1.6 实测得到以下关键行。省略了部分搜索路径和进程地址。

```text
[Vulkan Loader] DRIVER:         Searching for driver manifest files
[Vulkan Loader] DRIVER:            Found no files
[Vulkan Loader] ERROR | DRIVER: vkCreateInstance: Found no drivers!
Instance creation failure: VK_ERROR_INCOMPATIBLE_DRIVER
```

从最后一行往上读，最有价值的是 `Found no files`。Loader 已经运行，搜索阶段却没发现清单。此时应排查搜索路径和驱动文件来源。单凭最后一行就升级驱动，很容易走错方向。

## 6. Docker 对照实验，验证 graphics 到底有没有影响

使用**同一节点、同一张已分配的卡、同一个镜像**。下面假设测试机允许使用 GPU 0，Docker 已注册 `nvidia` 运行时。请使用有权使用的设备编号。实验只创建临时容器，不修改节点运行时配置。

### 6.1 先检查故障容器是怎样启动的

在装有 JSON 查询工具 `jq` 的 Docker 宿主机执行。将 `sim` 换成现有容器名。

```bash
container=sim
docker inspect "$container" | jq '.[0] | {
  image: .Image,
  runtime: .HostConfig.Runtime,
  requests: .HostConfig.DeviceRequests,
  devices: .HostConfig.Devices,
  env: [.Config.Env[]? | select(test("^(NVIDIA_VISIBLE_DEVICES|NVIDIA_DRIVER_CAPABILITIES|CUDA_VISIBLE_DEVICES|VK_DRIVER_FILES|VK_ICD_FILENAMES)="))]
}'
```

`DeviceRequests` 常用于查看 `--gpus` 请求，`Devices` 可帮助检查 `--device` 参数。这里只看到了引擎收到的配置。运行时后续附加的挂载未必全部列在 `docker inspect` 的 `Mounts` 中，因此还要对照第 4 节的挂载表。

### 6.2 同一镜像，只改一个变量

优先选已带 `vulkaninfo` 的业务镜像。如果原镜像没有诊断工具，可用下面的 Dockerfile 构建一份单独的探测镜像。它便于验证节点能否提供图形驱动，成功后仍需回到业务镜像复测。

```dockerfile
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
    libvulkan1 vulkan-tools libgl1 libglx0 libegl1 libxext6 libx11-xcb1 \
    && rm -rf /var/lib/apt/lists/*
```

将上面内容放在空目录里的 `Dockerfile` 中，在该目录执行以下命令。若已有诊断镜像，跳过构建并替换 `image`。

```bash
docker build -t local/vk-probe:1 .
image=local/vk-probe:1
for caps in compute,utility compute,utility,graphics; do
    printf '\n=== %s ===\n' "$caps"
    docker run --rm --runtime=nvidia \
        -e NVIDIA_VISIBLE_DEVICES=0 \
        -e NVIDIA_DRIVER_CAPABILITIES="$caps" \
        --entrypoint vulkaninfo "$image" --summary
    printf 'exit=%s\n' "$?"
done
```

**比较两次输出中是否出现同一张 NVIDIA 卡。** 只比较退出码可能把软件渲染当成成功。

| 第一组 | 加上 `graphics` 后 | 可得出的结论与下一步 |
| --- | --- | --- |
| 看不到目标卡 | 看到了 | 本次环境的图形组件选择影响了结果。将配置写回工作负载，新建容器后再跑实际相机任务 |
| 看到 | 看到 | 当前路径已经提供所需组件。查应用实际加载的库、选卡和 RTX 要求 |
| 看不到 | 看不到 | 不足以确定是环境变量问题。对照宿主机、CDI、Loader 日志和设备权限 |
| 容器尚未启动 | 同样未启动 | 先读 Docker 的创建错误，例如未注册该运行时、请求的设备不存在 |

### 6.3 如果走的是原生 CDI 或 JIT-CDI

在节点上按实际安装方式查看，不要为了复现实验强行更改集群的全局模式。

```bash
nvidia-ctk --version
grep -A 8 '^\[nvidia-container-runtime\]' /etc/nvidia-container-runtime/config.toml
nvidia-ctk --debug cdi list
```

使用**原生 CDI** 时，检查清单中是否有目标设备名。规格通常在 `/var/run/cdi/` 或 `/etc/cdi/` 下。若节点采用 NVIDIA 默认生成位置，可以先查看下面这些字段。

```bash
grep -nE '(deviceNodes:|mounts:|hooks:|libcuda\.so|libGLX_nvidia|vulkan/icd\.d)' \
    /var/run/cdi/nvidia.yaml
```

观察 `hostPath` 和 `containerPath`，前者指向节点文件，后者是容器内的目标路径。即使清单里写了路径，也要对照第 4 节确认这次容器真的得到了它。

支持 CDI 的 Docker 引擎可以使用清单实际列出的名字做单独测试，例如下面的 `nvidia.com/gpu=0`。这次无需再叠加 `--gpus` 和手写的 `NVIDIA_VISIBLE_DEVICES`。

```bash
docker run --rm --device=nvidia.com/gpu=0 \
    --entrypoint vulkaninfo local/vk-probe:1 --summary
```

原生 CDI 清单过期时，可在使用对应 systemd 服务的节点上查看生成记录。

```bash
systemctl status nvidia-cdi-refresh.path nvidia-cdi-refresh.service --no-pager
journalctl -u nvidia-cdi-refresh.service -n 60 --no-pager
```

该服务按需执行，最近一次正常退出后的 `inactive (dead)` 本身不代表失败。节点刚升级过驱动时，重点核对生成时间和清单里的驱动路径。若确认是持久化清单过期，由节点维护者按部署方式刷新并创建新测试容器。

使用 **JIT-CDI** 时，`cdi list` 反映的是磁盘规格，无法展示某次启动在内存里生成的配置。应回到该次容器创建日志、容器实际挂载与进程映射。GPU Operator 管理的节点还要检查对应的 Toolkit Pod，宿主机未必安装了这一组 systemd 服务。

## 7. 能生成图像，为什么录不了视频？

一个容易复现的误判是看到 FFmpeg 列出了 `h264_nvenc`，就认为这台机器能进行硬件编码。

**先看程序支持什么，再实际运行同一个编码器。** 在目标容器内执行以下命令。

```bash
ffmpeg -hide_banner -encoders 2>/dev/null | grep -w h264_nvenc
ffmpeg -hide_banner -loglevel error \
    -f lavfi -i 'testsrc2=size=1280x720:rate=30' \
    -frames:v 30 -c:v h264_nvenc -f null -
echo "exit=$?"
```

`testsrc2` 自动生成测试图，排除了输入文件和相机故障。`-frames:v 30` 限制测试长度，`-f null -` 丢弃编码后的输出，避免把文件写入问题混进来。

在第 5 节同一台没有 NVIDIA 设备的机器上，第一条命令确实列出了编码器，第二条命令却失败了。实测摘录如下，省略了内存地址。

```text
V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)
[h264_nvenc] Cannot load libcuda.so.1
exit=255
```

同一输入改用 CPU 编码器 `libx264`，退出码为 0。由此可以缩小范围，测试图和基本编码流程成立，硬件路径在加载 CUDA 驱动库时就失败了。此时只补 `video` 可能仍然无效。

如果怀疑是**读视频**失败，用已经确认可以正常播放的 H.264 文件单独测解码。以下示例要求 FFmpeg 构建包含 `h264_cuvid`。

```bash
ffmpeg -hide_banner -decoders 2>/dev/null | grep -w h264_cuvid
ffmpeg -hide_banner -loglevel error \
    -c:v h264_cuvid -i sample.mp4 -an -frames:v 30 -f null -
echo "exit=$?"
```

在上述环境中，解码测试的首条关键错误为 `Cannot load libnvcuvid.so.1`。在实际 GPU 节点上，如果报错点名 `libnvidia-encode.so.1` 或 `libnvcuvid.so.1`，就查对应的驱动库。若库能加载但提示没有合适设备，再核对 GPU 型号、编解码格式、位深和驱动要求。

## 8. 换成 Kubernetes，应该从哪一层查？

下面以 NVIDIA Device Plugin（设备插件）为例。调度器决定 Pod 去哪个节点，节点上的 kubelet 和设备插件协作完成具体设备分配。容器运行时再根据分配结果创建容器。

```mermaid
sequenceDiagram
    participant S as 调度器
    participant K as kubelet
    participant P as 设备插件
    participant R as 容器运行时
    participant A as 应用容器
    P->>K: 报告可用设备和健康状态
    S->>K: Pod 已绑定到该节点
    K->>P: Allocate 请求指定的设备
    P-->>K: 返回环境变量或 CDI 设备名等
    K->>R: 通过 CRI 请求创建容器
    R->>R: 配置设备、挂载和 hook
    R->>A: 启动进程
    A->>A: 加载驱动并执行任务
```

图中的“绑定”省略了 API Server。设备插件可通过 `envvar`、`cdi-annotations`、`cdi-cri` 等策略传递分配结果。看到 Pod YAML 里没有 `NVIDIA_VISIBLE_DEVICES`，并不能判断设备插件没有工作。

下面是一个**工作负载容器片段**，用于说明配置放在哪里。将镜像和容器名换成实际值。示例假设该环境按驱动能力筛选，并且需要渲染和硬件录制。

```yaml
containers:
  - name: simulator
    image: registry.example.com/robot/simulator:1.0
    resources:
      limits:
        nvidia.com/gpu: 1
    env:
      - name: NVIDIA_DRIVER_CAPABILITIES
        value: "compute,utility,graphics,video"
```

资源请求和环境变量必须落在真正运行仿真程序的那个容器上。旁边的日志采集容器不会因为同属一个 Pod 就自动获得同一组设备。普通整卡模式下，`nvidia.com/gpu: 1` 表达数量，无法保证拿到有 RT Core 的型号。混合机型集群应按实际节点标签和调度策略约束机型。

### 8.1 在管理机上先看 Pod 走到了哪一步

```bash
ns=robotics
pod=sim-0
ctr=simulator

kubectl get pod -n "$ns" "$pod" -o wide
kubectl describe pod -n "$ns" "$pod"
kubectl get pod -n "$ns" "$pod" -o json | jq '{
  node: .spec.nodeName,
  runtimeClass: .spec.runtimeClassName,
  containers: [.spec.containers[] | {
    name, image, gpu: .resources.limits["nvidia.com/gpu"]
  }],
  states: [.status.containerStatuses[]? | {
    name, imageID, restartCount, state, lastState
  }]
}'
```

| 观察到的状态或事件 | 先做什么 |
| --- | --- |
| `FailedScheduling`，提示 `Insufficient nvidia.com/gpu` | 看节点可分配资源、已申请数量和调度约束。容器还没创建，暂时没有容器内日志 |
| 已分配节点，`FailedCreatePodSandBox` 或 `CreateContainerError` | 先读 Events 的原始错误。区分网络、存储、运行时、设备分配和 hook 错误，确认是否真的涉及 GPU |
| `CrashLoopBackOff` | 先取上一轮崩溃日志，找第一条驱动或渲染错误 |
| `Running`，但任务失败 | 确认容器名，进入业务容器执行第 4 至 7 节对应的最小测试 |

```bash
kubectl logs -n "$ns" "$pod" -c "$ctr" --tail=150
# 只在该容器已有上一轮实例时使用
kubectl logs -n "$ns" "$pod" -c "$ctr" --previous --tail=150

# 目标容器仍在运行且包含相应工具时使用
kubectl exec -n "$ns" "$pod" -c "$ctr" -- nvidia-smi -L
kubectl exec -n "$ns" "$pod" -c "$ctr" -- vulkaninfo --summary
kubectl exec -it -n "$ns" "$pod" -c "$ctr" -- sh
```

### 8.2 同一镜像只在某一台节点上失败

先对比实际的 `imageID`、设备型号、驱动版本和 `runtimeClassName`。镜像标签相同，背后的镜像内容仍可能不同。再用下面的命令定位节点、节点上的设备插件及相关组件。

```bash
node=$(kubectl get pod -n "$ns" "$pod" -o jsonpath='{.spec.nodeName}')
if [ -n "$node" ]; then
    kubectl describe node "$node"
    kubectl get pods -A -o wide --field-selector "spec.nodeName=$node" \
        | grep -Ei 'nvidia|device-plugin|toolkit'
fi
```

`Allocatable` 是该节点能向 Pod 提供的总量，不能当作当前剩余量。还要结合已申请资源与调度事件。已确认是设备插件故障时，在管理机用实际命名空间、Pod 名和容器名查看插件日志。

如果你能登录目标节点，且节点使用 systemd 与 containerd，可以按故障时间查创建过程。

```bash
sudo journalctl -u kubelet -u containerd --since '20 minutes ago' --no-pager \
    | grep -Ei 'nvidia|cdi|allocate|hook|createcontainer|runc'
```

有些集群使用 CRI-O 或托管日志，按实际服务替换。若同一节点的多个业务容器同时失败，优先保留节点级日志和近期变更记录。单个镜像失败时，先比对镜像里的 Loader、依赖和搜索路径。

## 9. 回到开头，怎样确认仿真真的修好了？

假设现在收集到了以下证据。节点上的 Vulkan 能找到目标 RTX 卡，容器内的 CUDA 测试算出了 `64.0`，容器内的 Loader 却没有发现 NVIDIA 清单。对照实验中，同一镜像只在加上 `graphics` 后才出现目标卡。

这组证据支持一个具体判断。**该部署的容器创建配置漏掉了图形驱动组件。** 可以把验证过的能力组合写回 Docker 启动参数或 Kubernetes 工作负载模板，创建新容器，再回到原来的仿真任务。

如果两组都已经能枚举 NVIDIA GPU，调查方向就不同了。先检查应用选中了哪张卡，再对照 [Isaac Sim 官方硬件要求](https://docs.isaacsim.omniverse.nvidia.com/latest/installation/requirements.html)。例如 A100、H100 能做 CUDA 训练，却缺少 RT Core，官方将其列为不支持的型号。给容器增加驱动库无法补齐硬件。

对于提供以下脚本的 Isaac Sim 版本，可在安装目录内先运行无窗口兼容性检查。

```bash
./isaac-sim.compatibility_check.sh --/app/quitAfter=10 --no-window
```

最后做一次小规模的业务验证。选一个有光照、视野内有明显目标物的固定场景，预热后读取相机帧。让机械臂移动，再采集一帧。核对分辨率、时间戳和目标物位置变化。需要录制时，再把几秒钟的录制结果解码回放。这样能发现进程没有崩溃、相机却一直返回旧帧或黑帧的故障。

```mermaid
flowchart TD
    A{"容器已启动？"} -->|"否"| B["查调度、设备分配与创建日志"]
    A -->|"是"| C{"对应 GPU 可访问？"}
    C -->|"否"| D["查设备、权限和驱动注入"]
    C -->|"是"| E{"失败发生在哪一步？"}
    E -->|"模型计算"| F["CUDA 矩阵乘法"]
    E -->|"相机渲染"| G["Vulkan 枚举和 RTX 兼容性"]
    E -->|"视频处理"| H["分别测试编码与解码"]
    F --> I["复测原任务"]
    G --> I
    H --> I
    I --> J["核对动作、画面或视频结果"]
```

下次再遇到“GPU 明明能用”的问题，不妨把它改写成一条可以复核的记录。

> 同一容器、同一张 RTX 卡上，NVML 查询成功，CUDA 矩阵乘法结果正确。Vulkan Loader 未发现 NVIDIA 清单。调整容器创建配置后，Vulkan 枚举到目标设备，相机也连续输出了随动作变化的画面。

### 把排障方法用到集群验收

在混合 GPU 集群里，训练、仿真和视频处理可以分别做验收。以下是一种按工作负载组织资源的示意，多个任务也可以共用满足条件的节点。

```mermaid
flowchart TD
    P["GPU 工作负载"] --> T["训练与推理"]
    P --> S["视觉仿真"]
    P --> V["视频数据处理"]
    T --> A["选择满足算力与显存要求的卡"]
    S --> B["选择兼容 RTX 的卡"]
    V --> C["核对目标编码或解码格式"]
    A --> D["执行 CUDA 算子"]
    B --> E["渲染固定场景的两帧图像"]
    C --> F["编解码一段样本"]
    D --> G["按任务记录通过的能力"]
    E --> G
    F --> G
```

例如，训练节点更换镜像后，可以先跑小矩阵计算。仿真节点升级驱动后，则应加测离屏相机。这样，下次有人问“这张卡能不能用”，你就能回答它在哪个镜像、哪个驱动版本下完成过什么任务。

## 参考资料

- [NVIDIA Container Toolkit 架构](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/arch-overview.html) · [Docker 驱动能力与设备选择](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/docker-specialized.html) · [CDI 规格自动刷新与 JIT-CDI](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/cdi-support.html)
- [OCI 设备配置所用的 CDI 规范](https://github.com/cncf-tags/container-device-interface/blob/main/SPEC.md) · [Docker 的 CDI 设备参数](https://docs.docker.com/reference/cli/docker/container/run/#cdi-devices) · [绑定挂载](https://docs.docker.com/engine/storage/bind-mounts/)
- [CUDA 驱动与兼容性](https://docs.nvidia.com/deploy/cuda-compatibility/latest/why-cuda-compatibility.html) · [nvidia-smi 输出字段](https://docs.nvidia.com/deploy/nvidia-smi/index.html)
- [Linux 挂载信息字段](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html) · [动态链接器如何搜索共享库](https://man7.org/linux/man-pages/man8/ld.so.8.html)
- [Khronos Vulkan Loader](https://docs.vulkan.org/guide/latest/loader.html) · [驱动清单及覆盖变量](https://github.com/KhronosGroup/Vulkan-Loader/blob/main/docs/LoaderDriverInterface.md) · [加载器调试日志](https://github.com/KhronosGroup/Vulkan-Loader/blob/main/docs/LoaderDebugging.md)
- [Kubernetes 设备插件工作流程](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/) · [NVIDIA Device Plugin 配置](https://github.com/NVIDIA/k8s-device-plugin#configuration-option-details)
- [NVIDIA Video Codec SDK](https://developer.nvidia.com/video-codec-sdk) · [FFmpeg 硬件编解码示例](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.0/ffmpeg-with-nvidia-gpu/index.html)
- [Omniverse Linux 排障指南](https://docs.omniverse.nvidia.com/dev-guide/latest/linux-troubleshooting.html) · [Isaac Sim 渲染模式](https://docs.isaacsim.omniverse.nvidia.com/latest/reference_material/rendering_modes.html) · [Isaac Sim 兼容性检查](https://docs.isaacsim.omniverse.nvidia.com/latest/installation/install_workstation.html)
