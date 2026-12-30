---
layout: post
title: "nvidia-smi 正常，为什么没有 /dev/dri？从设备节点读懂 DRM、KMS 和 fbdev"
title_break_after: "？"
date: 2026-12-30 17:49:35
categories: Linux
tags: [Linux, GPU, NVIDIA, DRM, KMS]
description: "nvidia-smi 能列出显卡，为什么 /dev/dri 却不存在？从 nvidia_drm 的加载状态查起，沿一帧图像的显示路径理解 KMS 和 fbdev，再从源码追踪设备节点的创建过程。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
stack_tables: true
mermaid: true
---
# `nvidia-smi` 正常，为什么没有 `/dev/dri`？从设备节点读懂 DRM、KMS 和 fbdev

在一台 Linux 宿主机上排查 GPU 环境时，我碰到了一个看似矛盾的现象。`nvidia-smi` 能列出显卡，`ls /dev/dri` 却提示目录不存在。显卡明明查得到，图形设备文件去哪儿了？

**同一张 GPU 可以有多个访问入口。能查询 GPU 的状态，只能说明管理接口可用，无法据此判断图形接口是否已就绪。**

为了看清区别，我们先复盘现场，再沿着一张图像从显存到显示器的路径，理解 DRM、KMS、`modeset` 和 `fbdev`。最后回到内核源码，看看 `/dev/dri` 到底在哪一步出现。

> 案例已脱敏。现场记录仅保留影响判断的模块名和检查结果。下文的设备编号、示例输出和公开源码版本用于讲解，不代表原机配置。

## 1. 从三条证据定位问题

### 第一条，磁盘上能找到模块

```bash
modinfo -F name nvidia_drm
```

输出是 `nvidia_drm`。这说明 `modinfo` 能在模块目录里找到它。至于运行中的内核有没有加载它，还得看 `lsmod`。

### 第二条，内核里少了一个名字

把 `lsmod` 的输出缩减到第一列，并只保留这次关心的模块。

```bash
lsmod | awk '$1 ~ /^(nvidia|nvidia_uvm|nvidia_modeset|nvidia_drm|drm)$/ {print $1}'
```

```text
nvidia_modeset
nvidia_uvm
nvidia
drm
```

其中有两个很像答案的名字。`drm` 说明 Linux 的通用图形框架已经加载，`nvidia_modeset` 说明 NVIDIA 自己的显示管理模块也在。可负责把 NVIDIA GPU 注册到 Linux DRM 框架里的 **`nvidia_drm` 没有出现在列表中**。

### 第三条，内核也没列出 DRM 设备

```bash
ls -1 /sys/class/drm/
sudo cat /sys/module/nvidia_drm/parameters/modeset
```

第一条命令只列出 `version`，第二条提示文件不存在。这里的 `version` 是 DRM 类的版本信息，不能算作一张显卡。参数文件缺失也不能读成 `modeset=0`，因为对应模块还没有加载。

**现场能确认的结论是，`nvidia_drm` 已安装但未加载，当前看不到已注册的 DRM 显卡节点。** 这解释了 NVIDIA 对应节点为什么缺席。至于模块为何没有自动加载、加载后能否成功注册设备，现场记录到这里为止。后文给出继续验证的方法。

## 2. 同一张 GPU，为什么有好几个入口？

`/dev/dri/` 是目录。DRI 是 Direct Rendering Infrastructure（直接渲染基础设施）的缩写，目录名沿用了这个称呼。目录里的 `card0`、`renderD128` 才是我们说的**设备节点**。它们在文件系统树里各占一个位置，程序可以通过路径打开它们，进而使用内核提供的设备接口。

DRM 全称 Direct Rendering Manager（直接渲染管理器），是 Linux 内核的图形子系统。它为图形驱动提供设备注册、缓冲区共享、同步和显示管理等机制。应用通常通过图形库或用户态驱动和它打交道。

下面按程序发出的请求划分入口。每一条箭头都表示调用方向。

```mermaid
flowchart TD
    A["nvidia-smi"] --> B["NVML 管理库"]
    B --> C["/dev/nvidiactl 等"]
    C --> D["NVIDIA 驱动栈"]
    E["使用 DRM 的渲染程序"] --> F["/dev/dri/renderD128"]
    G["桌面合成器"] --> H["/dev/dri/card0"]
    F --> I["Linux DRM 核心"]
    H --> I
    I --> J["nvidia_drm"]
    J --> D
    D --> L["同一张 GPU"]
```

NVML 是 NVIDIA 的管理库，`nvidia-smi` 借助它查询设备状态。图中省略了部分库调用和驱动内部的细节。NVIDIA 的 Vulkan、OpenGL 实现也可能使用 `/dev/nvidia*` 接口。实际打开哪些设备，要看驱动和应用选择的后端。单凭 `/dev/dri` 缺失，无法断定所有离屏渲染都会失败。

### 如何读懂 `card0` 和 `renderD128`？

在一台正常注册了 DRM 设备的机器上，`ls -l /dev/dri/` 可能包含以下两行。这里省略了时间等无关字段。

```text
crw-rw----  1 root video   226,   0  card0
crw-rw----  1 root render  226, 128  renderD128
```

| 看哪里 | 它告诉我们什么 |
| --- | --- |
| 行首的 `c` | 这是字符设备文件。内核把针对它的操作交给相应的驱动处理。 |
| `226` | DRM 字符设备的主设备号。 |
| `0` 和 `128` | 次设备号，用于区分 DRM 注册的不同接口。 |
| `card0` | 主节点（Primary Node）。保留传统接口，驱动支持 KMS 时，具备相应权限的程序可通过它管理显示输出。 |
| `renderD128` | 渲染节点（Render Node）。允许驱动开放的非特权操作，禁止设置显示模式。 |

**为什么从 128 开始？** 以 Linux 6.6 为例，DRM 按节点类型划分次设备号区间，每段 64 个。主节点的类型编号为 0，渲染节点为 2，因此第一个渲染节点从 `2 × 64 = 128` 开始。`128` 是编号区间的起点，与机器装了多少张卡无关。

在多卡机器上，别仅凭数字后缀关联 `card0`、`renderD128` 和 `nvidia0`。设备注册顺序可能不同，有些设备还只提供主节点。要确认前两个节点是否指向同一设备，可以比较以下两条命令解析出的路径。

```bash
readlink -f /sys/class/drm/card0/device
readlink -f /sys/class/drm/renderD128/device
```

把示例名换成实际存在的节点。对于 PCI 显卡，还可以在本机对照 `nvidia-smi --query-gpu=index,pci.bus_id --format=csv`，按 PCI 地址确认对应关系。

### 进程打开一个设备节点时，发生了什么？

文件名帮助内核查找文件，inode 记录文件类型等元数据。对字符设备来说，inode 还记录了一个设备号 `i_rdev`。**inode 编号标识文件系统里的对象，设备号帮助内核找到应当处理请求的驱动接口。**

```mermaid
flowchart TD
    A["程序调用 open"] --> B["VFS 解析路径并取得 inode"]
    B --> C{"文件类型"}
    C -->|普通文件| D["由文件系统处理文件内容"]
    C -->|打开 renderD128| E["按设备号查找字符设备"]
    E --> F["DRM 按次设备号找到驱动"]
    F --> G["驱动执行 open"]
    G --> H["成功后返回文件描述符"]
    H --> I["程序按需调用 ioctl 或 mmap"]
```

假设调用 `open("/dev/dri/renderD128", O_RDWR)`。VFS（虚拟文件系统）沿着路径查到对应的 inode，识别出这是一个字符设备。接着，`chrdev_open()` 找到字符设备的操作函数，DRM 的 `drm_stub_open()` 再按次设备号取得对应驱动的文件操作表。打开成功后，程序拿到一个文件描述符，可以用 `ioctl()` 发出驱动支持的请求，或用 `mmap()` 映射允许访问的缓冲区。

这也解释了为什么 `mkdir /dev/dri` 解决不了问题。哪怕用 `mknod` 创建同名字符设备文件，内核里仍然需要有处理这个设备号的驱动。

> 源码路标 · Linux 6.6 的 [字符设备打开逻辑](https://github.com/torvalds/linux/blob/v6.6/fs/char_dev.c#L373)、[DRM 打开逻辑](https://github.com/torvalds/linux/blob/v6.6/drivers/gpu/drm/drm_drv.c#L1027)、[节点类型定义](https://github.com/torvalds/linux/blob/v6.6/include/drm/drm_file.h#L60)和[次设备号分配](https://github.com/torvalds/linux/blob/v6.6/drivers/gpu/drm/drm_drv.c#L120)。

## 3. 用一帧图像理解 KMS、modeset 和 fbdev

假设我们在服务器上渲染一个三维场景，让虚拟相机输出一张图片。渲染完成后，显存里已经有了像素数据。这时可以把图像交给算法、保存到文件，也可以把它送上显示器。

**画出一帧图像和把这一帧显示出来，是两件可以分开完成的事。**

```mermaid
flowchart TD
    A["GPU 渲染一帧图像"] --> B["图像缓冲区"]
    B --> C["离屏处理"]
    C --> D["算法读取或保存图片"]
    B --> E["作为显示用的帧缓冲区"]
    E --> F["Plane 选择图层"]
    F --> G["CRTC 合成图层并控制时序"]
    G --> H["Encoder 编码输出信号"]
    H --> I["Connector 对应显示接口"]
    I --> J["显示器"]
    K["KMS 配置显示链路"] -.-> F
    K -.-> G
    K -.-> I
```

图中实线表示图像的去向，虚线表示配置关系。为了看清显示链路，省略了格式转换、桌面合成及同步等步骤。

### KMS 管哪些事？

KMS（Kernel Mode Setting，内核模式设置）是 DRM 中负责配置显示硬件的部分。这里的 Mode 指显示模式，比如 `1920 × 1080、60 Hz`。桌面合成器可以通过 KMS 指定使用哪个接口、输出什么分辨率、让哪个缓冲区出现在屏幕上。

把图中的对象串起来看，`Framebuffer` 描述用于显示的图像及其像素格式、行跨度等信息。`Plane` 决定取图像中的哪一块、放到屏幕什么位置。`CRTC` 负责合成图层并产生显示时序。最后，输出信号经 `Encoder` 和 `Connector` 送往显示器。

假设把外接显示器从 1080p 切到 4K，分辨率、画面尺寸和图层位置可能需要一起改变。**Atomic Modesetting（原子模式设置）**允许程序把相关变更打包提交，内核先检查整个组合是否有效，再统一应用，避免只改了一半就发现剩下的设置无法实现。

### `modeset` 是谁的开关？

`modeset` 是 NVIDIA 的 `nvidia_drm` 模块参数。它决定这份驱动是否向 Linux DRM 开放 KMS 能力。不要把它和前面 `lsmod` 里的 `nvidia_modeset` 混在一起。

| 名称 | 类型 | 作用 |
| --- | --- | --- |
| `drm` | Linux 内核子系统 | 提供通用的图形设备框架 |
| `nvidia_modeset` | NVIDIA 内核模块 | 实现 NVIDIA 自身的显示管理功能 |
| `nvidia_drm` | NVIDIA 内核模块 | 将 NVIDIA GPU 接入 Linux DRM |
| `nvidia_drm.modeset` | 模块参数 | 控制这份 DRM 驱动是否启用 KMS |
| `nvidia_drm.fbdev` | 模块参数 | 控制是否尝试在 KMS 上提供传统帧缓冲设备接口 |

在下文分析的驱动版本中，`modeset=0` 时仍可注册 DRM 渲染节点。`modeset=1` 则额外开放显示设置能力。无论这个参数如何设置，`renderD*` 本身都不能用来修改显示模式。

### 为什么还要有 `fbdev`？

先分清两个相近的词。**Framebuffer** 是帧缓冲区，最直观的理解是为一帧图像准备的像素存储。比如每像素 4 字节、不考虑对齐和压缩时，一帧 1080p 图像约占 `1920 × 1080 × 4 ≈ 7.91 MiB`。DRM 中的 framebuffer 对象描述如何解释相关的像素存储。

**fbdev（Framebuffer Device）** 是 Linux 传统的帧缓冲设备接口。老程序可以打开 `/dev/fb0`，通过 `ioctl()` 查询屏幕参数，再用 `mmap()` 映射驱动提供的缓冲区来绘制像素。Linux 本地文本控制台也可以借助 `fbcon` 将字符画到帧缓冲区上。

现代 DRM 驱动可通过兼容层继续提供这种接口。对本文的 NVIDIA 示例而言，关系如下。

```mermaid
flowchart TD
    A["传统绘图程序"] --> B["/dev/fb0"]
    B --> C["fbdev 兼容层"]
    D["本地文本控制台 fbcon"] --> C
    C --> E["DRM KMS"]
    F["桌面合成器"] --> G["/dev/dri/cardN"]
    G --> E
    E --> H["显示硬件"]
```

关掉 `fbdev`，不会让 Vulkan 或 OpenGL 失去创建渲染目标的能力。反过来，系统中即便有 `/dev/fb0`，也可能由固件帧缓冲驱动或另一张显卡提供。可用 `cat /proc/fb` 查看已注册的帧缓冲设备及其名称。

## 4. 读源码，找出 `/dev/dri` 出现的那一步

这里选用 NVIDIA Open GPU Kernel Modules **570.124.04** 和 Linux **6.6** 两个公开版本作阅读样本。不同发行版的模块默认值、补丁及内核辅助函数可能不同，下面的伪代码只保留影响判断的条件。

### 第一步，驱动声明它能做什么

查看 [`nv_drm_driver` 的初始能力](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/570.124.04/kernel-open/nvidia-drm/nvidia-drm-drv.c#L1831)和 [`nv_drm_update_drm_driver_features()`](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/570.124.04/kernel-open/nvidia-drm/nvidia-drm-drv.c#L1944)。

```c
// 逻辑示意，省略其他能力和编译条件
features = DRIVER_GEM | DRIVER_RENDER;

if (modeset) {
    features |= DRIVER_MODESET | DRIVER_ATOMIC;
}
```

`DRIVER_GEM` 涉及图形缓冲对象管理，`DRIVER_RENDER` 让 DRM 核心为设备分配渲染节点。后面的条件只添加 `DRIVER_MODESET` 和 `DRIVER_ATOMIC`。因此碰到 `renderD*` 缺失，第一步应当检查设备有没有注册，直接调整 `modeset` 很可能查错了方向。

### 第二步，枚举 GPU，逐个注册 DRM 设备

[`nv_drm_probe_devices()`](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/570.124.04/kernel-open/nvidia-drm/nvidia-drm-drv.c#L2079) 更新能力、枚举 GPU，然后为每个设备调用 `nv_drm_register_drm_device()`。后者通过 `drm_dev_register()` 把设备发布给 Linux DRM 核心。

```mermaid
flowchart TD
    A["加载 nvidia_drm"] --> B["设置驱动能力并枚举 GPU"]
    B --> C{"枚举到 GPU 吗？"}
    C -->|否| D["模块可能在，但没有该设备节点"]
    C -->|是| E["为每张卡分配 DRM 设备"]
    E --> F["drm_dev_register"]
    F --> G["drm_minor_register"]
    G --> H["device_add 发布设备"]
    H --> I["sysfs 显示设备信息"]
    H --> J["devtmpfs 创建字符设备文件"]
    H --> K["udev 接收事件并应用规则"]
```

图中展示的是常见 Linux 宿主机上的成功注册路径。要追到目录名的来源，可以沿着内核代码再走三步。

1. [`drm_drv.c` 分配节点](https://github.com/torvalds/linux/blob/v6.6/drivers/gpu/drm/drm_drv.c#L669)时检查 `DRIVER_RENDER`。随后 [`drm_dev_register()`](https://github.com/torvalds/linux/blob/v6.6/drivers/gpu/drm/drm_drv.c#L906) 发布已分配的节点。
2. [`drm_sysfs.c` 选择名称](https://github.com/torvalds/linux/blob/v6.6/drivers/gpu/drm/drm_sysfs.c#L540)，例如 `card0` 或 `renderD128`。[`drm_devnode()`](https://github.com/torvalds/linux/blob/v6.6/drivers/gpu/drm/drm_sysfs.c#L96) 为名称加上 `dri/` 前缀。**这就是路径里 `dri` 这一段的由来。**
3. Linux 设备核心的 [`device_add()`](https://github.com/torvalds/linux/blob/v6.6/drivers/base/core.c#L3598) 调用 [`devtmpfs_create_node()`](https://github.com/torvalds/linux/blob/v6.6/drivers/base/devtmpfs.c#L114)。典型系统将 devtmpfs 挂载在 `/dev`，于是 `dri/renderD128` 就表现为 `/dev/dri/renderD128`。用户态的 udev 再按规则设置权限、属组和软链接等。

这一步给排障提供了一个实用的分界。`/sys/class/drm` 帮我们观察内核注册了什么，`/dev/dri` 帮我们观察当前环境能看到哪些设备文件。两个地方都查，才能区分注册问题和设备文件可见性问题。

### 第三步，注册成功后再判断是否提供 fbdev

继续看 [`drm_dev_register()` 之后的分支](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/570.124.04/kernel-open/nvidia-drm/nvidia-drm-drv.c#L2024)。

```c
// 逻辑示意。实际驱动按内核版本选择相应的辅助函数
if (drm_dev_register(dev, 0) != 0)
    return;  // 实际源码还会回收资源

if (fbdev && drm_core_check_feature(dev, DRIVER_MODESET))
    setup_fbdev_compatibility(dev);
```

这里的 `setup_fbdev_compatibility` 是便于阅读的伪函数。只有驱动支持相应功能、`fbdev` 参数开启，并且设备已启用 KMS，才会尝试初始化兼容层。

| `modeset` | `fbdev` | 可注册 DRM 渲染节点 | 通过 DRM 管理显示 | 尝试提供 NVIDIA fbdev |
| --- | --- | --- | --- | --- |
| 0 | 0 | 可以 | 关闭 | 否 |
| 0 | 1 | 可以 | 关闭 | 否，缺少 KMS |
| 1 | 0 | 可以 | 开启 | 否 |
| 1 | 1 | 可以 | 开启 | 是，能否出现 `/dev/fbN` 还取决于初始化结果 |

表格假定该版本的模块已加载、相关功能已编译且 GPU 能成功注册。**模块未加载时，四行都不适用。** 这正是本次排查的起点。

## 5. 回到现场，下一步怎么查？

先确定目标。如果任务只需要查询 GPU 或跑 CUDA，就用实际计算任务验证需求。若目的是运行离屏渲染，先看目标程序能否选中硬件 GPU 并产出图像。只有当程序确实依赖 DRM 节点，或需要排查节点为什么缺失时，才需要顺着下面的流程继续。

```mermaid
flowchart TD
    A{"内核已加载 nvidia_drm 吗？"}
    A -->|否| B{"modinfo 能找到模块吗？"}
    B -->|否| C["核对运行内核与驱动安装方式"]
    B -->|是| D["核对策略，择机加载并复查"]
    A -->|是| E{"sysfs 有目标 GPU 的节点吗？"}
    D -->|加载成功| E
    D -->|失败| F["查看模块与内核日志"]
    E -->|否| F
    E -->|是| G{"当前环境看得到设备文件吗？"}
    G -->|否| H["查 devtmpfs 和挂载命名空间"]
    G -->|是| I["查权限，验证应用实际用到的 GPU"]
```

### 先做只读检查

下面的命令在宿主机上运行。不要把容器内看到的 `/dev` 直接当成宿主机的设备清单。

```bash
# 模块文件是否存在，运行中的内核是否已加载它
modinfo -F filename nvidia_drm
lsmod | grep -E '^(nvidia(_drm|_modeset|_uvm)?|drm)[[:space:]]'

# 内核是否注册设备，当前环境是否能看到设备文件
ls -l /sys/class/drm/
ls -l /dev/dri/

# 查看相关模块配置，预演加载动作，不执行加载
modprobe -c | grep -E '^(blacklist|install|options|softdep) nvidia[-_]drm([[:space:]]|$)'
modprobe -n -v nvidia_drm
```

`modprobe -c` 展示合并后的配置。遇到 `blacklist` 要注意，它通常影响基于模块别名的自动加载，不能单凭这一行判定手动加载也会失败。`install` 规则还可能改写加载动作。预演只能看到计划执行的步骤，验证不了内核最终是否接受模块。

### 模块已安装但未加载，怎么继续验证？

若确认需要 DRM、节点配置允许加载，并已选好空闲测试机或维护窗口，可以尝试下面的命令。它会改变运行中内核的状态，且会采用现有模块配置。

```bash
sudo modprobe -v nvidia_drm
```

这里没有额外指定 `modeset=1`。当前要验证的是基本的 DRM 设备注册，保持已有显示配置更容易判断结果。无需先卸载正在使用的驱动，也无需为了这个测试改动开机配置。如果模块已经加载，重复运行 `modprobe` 通常不会改变现有参数。

加载后分层检查。即使 `modprobe` 没有报错，下面的检查仍然有价值。

```bash
lsmod | grep '^nvidia_drm[[:space:]]'
ls -l /sys/class/drm/
ls -l /dev/dri/
sudo cat /sys/module/nvidia_drm/parameters/modeset
sudo cat /sys/module/nvidia_drm/parameters/fbdev
```

布尔参数一般显示为 `Y` 或 `N`。`modinfo -p nvidia_drm` 展示的是参数说明，`/sys/module/` 下才是本次加载的实际值。若模块已经加载但没有某个参数文件，还需检查该驱动版本和编译配置是否提供此参数。

| 复查结果 | 下一步 |
| --- | --- |
| 找不到模块文件 | 用 `uname -r` 核对当前内核，检查对应驱动包、DKMS 构建状态，或确认是否由驱动容器管理。 |
| 加载命令报错 | 保留原始报错，结合内核日志区分依赖、版本、签名或其他加载问题。 |
| 模块已加载，`/sys/class/drm` 仍只有 `version` | 重点查 GPU 枚举和 DRM 设备注册。继续手工创建文件没有帮助。 |
| sysfs 有目标节点，`/dev/dri` 没有 | 用 `findmnt -T /dev` 检查挂载来源，核对是否处于受限的挂载命名空间。 |
| 只有 `cardN`，缺少 `renderD*` | 先核对该节点属于哪张卡、哪个驱动，再检查其渲染节点支持和注册日志。 |
| 节点存在，程序打开失败 | 看具体错误。若是 `Permission denied`，先用 `id`、`ls -l` 检查用户组和权限，再看容器设备访问策略。 |

在使用 systemd 的宿主机上，可以这样筛选本次启动的内核日志。

```bash
sudo journalctl -k -b --no-pager | grep -Ei 'nvidia|nvrm|drm|module verification' | tail -n 80
```

分享日志前，删去主机名、账号、时间戳、设备唯一标识、内部路径和签名信息。保留模块名、出错函数、错误码和必要的上下文，通常就能继续讨论。

### 怎样才算验证完毕？

假设这台服务器要生成一张离屏图片。装有 Vulkan 工具时，可以先在**实际运行程序的环境和用户身份下**执行以下命令。

```bash
vulkaninfo --summary
```

看 `deviceName` 和 `deviceType`。如果只列出 `llvmpipe` 一类的软件实现，就算命令成功退出，也没有验证目标 GPU。无桌面环境中关于 `DISPLAY` 或窗口表面的提示，需要结合设备枚举结果解读。

最后让实际应用渲染一个已知场景，确认它选中了目标硬件，并检查输出图像是否符合预期。这样就能分别回答三个问题。

- **设备是否注册？** 在 sysfs 中能找到目标 GPU 对应的 DRM 节点。
- **应用是否能访问？** 进程在自己的运行环境里可以打开所需设备，且图形 API 能识别目标显卡。
- **任务是否跑通？** 目标应用确实使用这张 GPU 产出预期的图像。

如果硬件渲染已经成功，应用使用的后端又不依赖 DRM 节点，就没有必要为了补齐目录而开启整套显示功能。本例尚未取得加载后的设备列表和实际渲染结果，修复效果仍待验证。

## 6. 下次看到这几个名字时

读到 `/dev/dri/renderD128`，先想到“程序通过哪个入口访问驱动”。读到 KMS 和 `modeset`，再问“谁来配置屏幕输出”。读到 `fbdev`，则想想“有没有传统程序或本地控制台需要帧缓冲接口”。

这次最有用的线索恰好是两个看起来正常的结果。`modinfo` 找到了模块文件，`nvidia-smi` 也能查到 GPU。把它们分别和 `lsmod`、`/sys/class/drm` 放在一起看，才发现中间缺了把 GPU 接入 DRM 的那一步。

## 参考资料

- [Linux 内核文档 · DRM 用户态接口与渲染节点](https://docs.kernel.org/gpu/drm-uapi.html) · 主节点、权限和渲染节点的边界。
- [Linux 内核文档 · KMS](https://docs.kernel.org/gpu/drm-kms.html) · 显示对象、帧缓冲区和原子提交。
- [Framebuffer 设备](https://docs.kernel.org/fb/framebuffer.html)、[fbcon](https://docs.kernel.org/fb/fbcon.html) 和 [DRM KMS 辅助函数](https://docs.kernel.org/gpu/drm-kms-helpers.html) · 传统接口和兼容层。
- [NVIDIA 驱动说明 · DRM KMS](https://download.nvidia.com/XFree86/Linux-x86_64/570.124.04/README/kms.html) 和 [模块参数声明](https://github.com/NVIDIA/open-gpu-kernel-modules/blob/570.124.04/kernel-open/nvidia-drm/nvidia-drm-linux.c#L32) · 对照公开示例版本的参数语义。
- [NVIDIA NVML 文档](https://docs.nvidia.com/deploy/nvml-api/latest/index.html) 和 [Omniverse Linux 排障指南](https://docs.omniverse.nvidia.com/dev-guide/latest/linux-troubleshooting.html) · 区分管理接口、Vulkan 枚举和实际渲染。
- [VFS 与设备文件](https://docs.kernel.org/filesystems/vfs.html)、[inode(7)](https://man7.org/linux/man-pages/man7/inode.7.html) 和 [mknod(2)](https://man7.org/linux/man-pages/man2/mknod.2.html) · 设备节点与驱动的连接方式。
- [modprobe(8)](https://man7.org/linux/man-pages/man8/modprobe.8.html)、[modprobe.d(5)](https://man7.org/linux/man-pages/man5/modprobe.d.5.html) 和 [udev(7)](https://man7.org/linux/man-pages/man7/udev.7.html) · 加载预演、模块配置与设备权限。
