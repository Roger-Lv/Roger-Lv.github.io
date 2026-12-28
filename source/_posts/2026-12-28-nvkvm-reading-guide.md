---
title: "虚拟机如何共享一张 NVIDIA 显卡？"
title_break_after: "共享"
date: 2026-12-28 12:33:57
categories: [AI Infra]
tags: [GPU虚拟化, KVM, QEMU, Kata Containers, CUDA]
description: "从打开 /dev/nvidiactl 到算出 7 + 14 = 21，对照 nvkvm-pv 与 virtio-nvgpu 的源码，看懂来宾机如何把控制请求交给宿主机，建立映射后又怎样提交 GPU 命令。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
stack_tables: true
verbatim_markdown: true
---

从打开 `/dev/nvidiactl` 到算出 <code style="white-space: nowrap">7 + 14 = 21</code>，对照阅读 nvkvm-pv 与 virtio-nvgpu 的源码。

**宿主机保留显卡的控制权，虚拟机也能用它做计算。** 应用照常调用 NVIDIA 的 CUDA 库。库访问 Linux 设备文件时，两个项目把相关请求转给宿主机的 NVIDIA 内核驱动。建立内存映射后，库可以直接写入许多 GPU 命令，无需逐次转发 CUDA 函数调用。

<!-- more -->

[打开交互导读 ↗](/guides/nvkvm/)　切换两套实现，沿着一次控制请求查看每一步的源码。

```text
来宾 Linux                                         宿主 Linux
应用 → NVIDIA 用户态库 → 来宾内核模块 ── virtio ──→ 宿主后端 → NVIDIA 内核驱动 → GPU
                           ↑                         │
                           └────── 响应或事件 ─────────┘
```

这是控制请求的路径。已建立映射后的命令提交见第 05 节。

本文按下表列出的提交版本解读源码。点击函数名可以查看带行号的代码片段，再点「原文件」就能在 GitHub 上读到上下文。

## 01　先认清三个仓库

假设一台 Linux 机器只有一张显卡。你想在虚拟机里跑一个计算程序，同时保留宿主机对这张卡的使用权。两套实现都让虚拟机看见熟悉的设备文件，虚拟机里的内核模块负责转发。多个使用者仍会竞争显存和执行时间。

| 本地仓库与版本 | 它负责什么 | 第一次打开 |
| --- | --- | --- |
| **nvkvm-pv** · main · [`3997287`](https://github.com/reindertpelsma/nvkvm-pv/tree/39972874d22f5ba19e39827488b089e80a0c17f4) | 项目自称 nvkvm。主要用 C 实现来宾内核模块、定制 QEMU 设备和宿主辅助进程。 | [nvkvm_fops](/guides/nvkvm/#ref-pm-87-95 "nvkvm-pv/src/guest/nvkvm_main.c:87–95") |
| **virtio-nvgpu** · dev · [`90b3ce4`](https://github.com/nestrilabs/virtio-nvgpu/tree/90b3ce40a976732b081e0fd273104ff4f506d3b2) | 独立实现。来宾端是 C，宿主端是 Rust。本文跟踪仓库的 vhost-user 后端。 | [NvidiaBackend::dispatch](/guides/nvkvm/#ref-vm-817-831 "virtio-nvgpu/device/src/nvidia/mod.rs:817–831") |
| **nvkvm-kata** · main · [`5cba152`](https://github.com/reindertpelsma/nvkvm-kata/tree/5cba152e7685e7c8a699ab46bd1cd95fd8a362e8) | 将 nvkvm-pv 接进 Kata 虚拟机，让容器获得 GPU 能力。 | [QEMU 启动脚本](/guides/nvkvm/#ref-ks-55-67 "nvkvm-kata/scripts/nvkvm-qemu-shim.sh:55–67") |

**名字相同的陷阱。** `nvkvm-pv/src/qemu/virtio_nvgpu.c` 是 nvkvm 自己的虚拟设备。旁边名为 `virtio-nvgpu` 的仓库实现了另一套消息格式。后者的 [架构说明](/guides/nvkvm/#ref-va-169-174 "virtio-nvgpu/ARCHITECTURE.md:169–174") 也明确说明了两者的渊源。看代码时请先确认文件属于哪个仓库。

### 开始读代码前，先分清谁在运行

可以把程序分成两层。**用户态**运行你的应用和它加载的库，例如 PyTorch 通过 CUDA 使用 GPU。**内核态**运行操作系统核心和设备驱动。Linux 用设备文件连接这两层，程序打开 `/dev/nvidiactl` 就能向驱动提出请求。

- **来宾机（Guest）** 是虚拟机里的 Linux。应用与 `libcuda.so` 运行在用户态，项目提供的内核模块注册 `/dev/nvidia*`。其中 `nvidiactl` 是控制设备，`nvidia0` 代表第一张可见卡。
- **宿主机（Host）** 是拥有物理显卡的系统。KVM 提供 Linux 内核里的虚拟化能力，QEMU 等虚拟机监控器（VMM）负责组织虚拟机并提供虚拟设备。
- **virtio** 约定了来宾驱动如何同虚拟设备通信。一次请求可以附上两个缓冲区，后端读第一个、把答案写入第二个。双方用队列（virtqueue）传递这些缓冲区的位置和长度。**vhost-user** 让虚拟机监控器把队列处理交给独立进程。

### 五个动作就是第一张源码地图

Linux 内核用 `struct file_operations` 保存“对文件做这个动作时，调用哪个函数”。先对照 [nvkvm 的函数表](/guides/nvkvm/#ref-pm-87-95 "nvkvm-pv/src/guest/nvkvm_main.c:87–95") 和 [virtio-nvgpu 的控制设备函数表](/guides/nvkvm/#ref-vd-3231-3238 "virtio-nvgpu/driver/virtio_gpu_nv.c:3231–3238")。C 代码中的 `.open = nvkvm_open` 表示登记函数，真正打开设备时才会执行它。

| 应用的动作 | 用途 | nvkvm-pv 来宾入口 | virtio-nvgpu 来宾入口 |
| --- | --- | --- | --- |
| `open` | 取得一个可操作的文件 | [nvkvm_open](/guides/nvkvm/#ref-pm-851-877 "nvkvm-pv/src/guest/nvkvm_main.c:851–877") | [nvgpu_ctl_open](/guides/nvkvm/#ref-vd-3185-3187 "virtio-nvgpu/driver/virtio_gpu_nv.c:3185–3187") |
| `ioctl` | 发出带参数的设备命令 | [nvkvm_ioctl](/guides/nvkvm/#ref-pm-1729-1751 "nvkvm-pv/src/guest/nvkvm_main.c:1729–1751") | [nvgpu_ioctl](/guides/nvkvm/#ref-vd-2868-2871 "virtio-nvgpu/driver/virtio_gpu_nv.c:2868–2871") |
| `mmap` | 把一段内存映射进进程 | [nvkvm_mmap](/guides/nvkvm/#ref-pm-3329-3337 "nvkvm-pv/src/guest/nvkvm_main.c:3329–3337") | [nvgpu_mmap](/guides/nvkvm/#ref-vd-2999-3022 "virtio-nvgpu/driver/virtio_gpu_nv.c:2999–3022") |
| `poll` | 等待文件就绪 | [nvkvm_poll](/guides/nvkvm/#ref-pm-3341-3358 "nvkvm-pv/src/guest/nvkvm_main.c:3341–3358") | [nvgpu_poll](/guides/nvkvm/#ref-vd-1534-1551 "virtio-nvgpu/driver/virtio_gpu_nv.c:1534–1551") |
| `close` | 文件的最后一个引用释放时执行 `.release` | [nvkvm_release](/guides/nvkvm/#ref-pm-905-919 "nvkvm-pv/src/guest/nvkvm_main.c:905–919") | [nvgpu_release](/guides/nvkvm/#ref-vd-3193-3218 "virtio-nvgpu/driver/virtio_gpu_nv.c:3193–3218") |

## 02　跟着一次 open 走完全程

先忽略 CUDA，想象应用只做下面这件事。代码仅用来说明 Linux 调用，省略头文件和错误处理。

```c
int fd = open("/dev/nvidiactl", O_RDWR);
if (fd >= 0) {
    close(fd);
}
```

**为什么要有 handle？** 假设应用拿到的文件描述符（fd）是 `5`。它只在这个进程的文件表中有意义。宿主进程里的 `5` 可能对应另一个文件。于是后端给这次打开分配一个跨两端使用的编号，例如 `37`，称为句柄（handle）。来宾驱动记住它，后端用它查自己的文件表。

```text
来宾应用          来宾内核               宿主端
fd 5     →     保存 handle 37    →    句柄表查到本地 fd 12
```

这些数字是教学示例。应用只看到 `5`。后续控制请求会带上 `37`，真正调用宿主驱动的进程使用自己的 `12`。这里的句柄代表一次打开的文件，NVIDIA 驱动内部的对象句柄另有用途。

### A　先读 virtio-nvgpu，跟踪 handle 的去向

1. **认出设备。** [注册控制设备](/guides/nvkvm/#ref-vd-5650-5661 "virtio-nvgpu/driver/virtio_gpu_nv.c:5650–5661") 时关联 `nvgpu_ctl_fops`。应用打开它，[nvgpu_ctl_open](/guides/nvkvm/#ref-vd-3185-3187 "virtio-nvgpu/driver/virtio_gpu_nv.c:3185–3187") 将控制设备编号交给 `nvgpu_open_common`。
2. **准备请求。** [填写 OPEN](/guides/nvkvm/#ref-vd-3159-3164 "virtio-nvgpu/driver/virtio_gpu_nv.c:3159–3164") 把消息类型、设备编号和标志写入请求。[nvgpu_send_recv](/guides/nvkvm/#ref-vd-1386-1404 "virtio-nvgpu/driver/virtio_gpu_nv.c:1386–1404") 一次提交一个请求缓冲区和一个响应缓冲区。`cpu_to_le32` 把整数按协议约定排成小端字节序。
3. **在宿主分发。** [vhost-user 后端](/guides/nvkvm/#ref-vb-715-729 "virtio-nvgpu/device/bin/vhost-user-nvgpu.rs:715–729") 从队列读取请求后调用 [dispatch](/guides/nvkvm/#ref-vm-813-825 "virtio-nvgpu/device/src/nvidia/mod.rs:813–825")。Rust 的 `match` 类似 C 的 `switch`，沿 `MsgType::Open` 找到 `handle_open`。
4. **打开并编号。** 后端把设备编号变成 [本地路径](/guides/nvkvm/#ref-vm-57-70 "virtio-nvgpu/device/src/nvidia/mod.rs:57–70")，调用 [libc::open 并登记 fd](/guides/nvkvm/#ref-vo-52-64 "virtio-nvgpu/device/src/nvidia/open.rs:52–64")，用 [write_hdr](/guides/nvkvm/#ref-vo-66-75 "virtio-nvgpu/device/src/nvidia/open.rs:66–75") 把句柄放进响应头。
5. **保存并释放。** [nfd->handle](/guides/nvkvm/#ref-vd-3173-3178 "virtio-nvgpu/driver/virtio_gpu_nv.c:3173–3178") 保存在来宾文件的私有数据中。释放文件时发送 Close，后端 [移除句柄](/guides/nvkvm/#ref-vo-118-131 "virtio-nvgpu/device/src/nvidia/open.rs:118–131")。[insert_get_remove 测试](/guides/nvkvm/#ref-vt-127-134 "virtio-nvgpu/device/src/handle_table.rs:127–134") 验证移除后再查询会失败。

**试着读懂这三行 C 代码。** 它们来自 [virtio_gpu_nv.c 第 3173 行](/guides/nvkvm/#ref-vd-3173-3178 "virtio-nvgpu/driver/virtio_gpu_nv.c:3173–3178")，对应上面的第 5 步。

```c
nfd->handle = le32_to_cpu(resp->hdr.handle);
nvgpu_fd_register(nfd->dev, nfd);
filp->private_data = nfd;
```

第一行从右往左看。`resp` 是响应，`hdr` 是消息头，`handle` 是后端返回的编号。`le32_to_cpu` 把这个编号转换为本机整数，存到 `nfd` 这个来宾记录里。第二行登记这份记录。第三行把记录挂到打开的文件上。下一次 [nvgpu_ioctl](/guides/nvkvm/#ref-vd-2868-2871 "virtio-nvgpu/driver/virtio_gpu_nv.c:2868–2871") 读取 `filp->private_data` 时，就找回了同一份记录。

### B　再读 nvkvm-pv，多看一个进程

1. **找到会话。** [nvkvm_open](/guides/nvkvm/#ref-pm-865-877 "nvkvm-pv/src/guest/nvkvm_main.c:865–877") 识别设备后，调用 [nvkvm_fd_ctx_open_dev](/guides/nvkvm/#ref-pm-739-764 "nvkvm-pv/src/guest/nvkvm_main.c:739–764")。同一进程打开多个 NVIDIA 文件通常共用一个会话。代码实际按 [地址空间 mm](/guides/nvkvm/#ref-ps-48-56 "nvkvm-pv/src/guest/nvkvm_session.c:48–56") 查找会话。
2. **准备辅助进程。** [nvkvm_ensure_isolate](/guides/nvkvm/#ref-pm-615-631 "nvkvm-pv/src/guest/nvkvm_main.c:615–631") 先查是否已创建，首次需要时发 `CREATE_ISOLATE`。这个宿主辅助进程叫 isolate，在这里执行常规 NVIDIA 设备操作。
3. **请求打开。** [nvkvm_virtio_open_nvidia_handle](/guides/nvkvm/#ref-pv-1079-1097 "nvkvm-pv/src/guest/nvkvm_virtio.c:1079–1097") 填设备号、标志和会话号。[simple_req](/guides/nvkvm/#ref-pv-1057-1073 "nvkvm-pv/src/guest/nvkvm_virtio.c:1057–1073") 补上请求类型和本次事务编号，再发往 QEMU。
4. **实际打开。** QEMU [按类型分发](/guides/nvkvm/#ref-pq-1001-1004 "nvkvm-pv/src/qemu/virtio_nvgpu.c:1001–1004")，[预留句柄并请求 isolate 打开设备](/guides/nvkvm/#ref-ph-852-865 "nvkvm-pv/src/qemu/nvkvm_isolate_handlers.c:852–865")。辅助进程里的 [stub_open_dev](/guides/nvkvm/#ref-pt-2196-2208 "nvkvm-pv/src/stub/nvkvm_stub.c:2196–2208") 打开设备。它保留原文件描述符，QEMU 也 [接收一份副本](/guides/nvkvm/#ref-ph-868-884 "nvkvm-pv/src/qemu/nvkvm_isolate_handlers.c:868–884")，可用于后续映射。
5. **返回并清理。** 来宾 [取出 handle_id](/guides/nvkvm/#ref-pv-280-285 "nvkvm-pv/src/guest/nvkvm_virtio.c:280–285")，将它 [保存至 ctx](/guides/nvkvm/#ref-pm-756-765 "nvkvm-pv/src/guest/nvkvm_main.c:756–765")。清理时 [释放两侧的句柄引用](/guides/nvkvm/#ref-pm-780-788 "nvkvm-pv/src/guest/nvkvm_main.c:780–788")，会话销毁时 [终止辅助进程](/guides/nvkvm/#ref-ps-129-140 "nvkvm-pv/src/guest/nvkvm_session.c:129–140")。

上面追踪的是 `/dev/nvidiactl`。切换到 `/dev/nvidia-uvm` 时，nvkvm 的 [UVM 分支](/guides/nvkvm/#ref-ph-805-820 "nvkvm-pv/src/qemu/nvkvm_isolate_handlers.c:805–820") 让 QEMU 自己打开文件。

## 03　同样的 24 字节，为什么不能混用？

把上一节打开控制设备的请求拆开。每行占 4 字节，偏移量从 0 开始。事务号用来识别一次请求，会话号用来识别一组关联的文件。这里将事务号、会话号和标志分别设为 42、7、2。表中只算 OPEN 请求本身，首次创建辅助进程的消息另计。

| 起始字节 | nvkvm-pv | virtio-nvgpu |
| --- | --- | --- |
| 0 | `type = 11` | `msg_type = 1` |
| 4 | `txn_id = 42` | `handle = 0` |
| 8 | `dev_id = 0` | `status = 0` |
| 12 | `flags = 2` | `padding = 0` |
| 16 | `session_id = 7` | `device_type = 255` |
| 20 | `reserved = 0` | `flags = 2` |

**看偏移量为 16 的一行。** 左边写的是会话号，右边读的是设备类型。即使总长度相同，两端也会把同一串字节解释成完全不同的请求。把其中一个项目的来宾驱动装到另一个后端上，不能直接通信。

- **nvkvm-pv** 的 [8 字节消息头](/guides/nvkvm/#ref-pp-186-189 "nvkvm-pv/src/common/nvkvm_proto.h:186–189") 后接 [16 字节请求体](/guides/nvkvm/#ref-pp-213-223 "nvkvm-pv/src/common/nvkvm_proto.h:213–223")。[控制设备的协议编号为 0](/guides/nvkvm/#ref-pp-100-104 "nvkvm-pv/src/common/nvkvm_proto.h:100–104")。[请求枚举](/guides/nvkvm/#ref-pp-148-167 "nvkvm-pv/src/common/nvkvm_proto.h:148–167") 中还保留旧的 `OPEN = 1`，当前路径调用的是 `OPEN_NVIDIA_HANDLE = 11`。
- **virtio-nvgpu** 的 [C 结构](/guides/nvkvm/#ref-vd-148-163 "virtio-nvgpu/driver/virtio_gpu_nv.c:148–163") 把消息头放进结构体。Rust 将它分成 [16 字节 MsgHeader](/guides/nvkvm/#ref-vr-99-110 "virtio-nvgpu/protocol/src/messages.rs:99–110") 和 [8 字节 OpenReq](/guides/nvkvm/#ref-vr-200-207 "virtio-nvgpu/protocol/src/messages.rs:200–207")。[控制设备编号为 255](/guides/nvkvm/#ref-vr-139-148 "virtio-nvgpu/protocol/src/messages.rs:139–148")。成功后，响应头里的 `handle` 才有可供后续使用的值。

**读协议的技巧。** 同时看“谁写字段”和“谁读字段”。偏移 16 的值 `255` 按 32 位小端写成 `ff 00 00 00`。运行末尾的练习脚本，可以看到两条请求的全部字节。

## 04　ioctl 怎样带着参数跨过虚拟机？

`ioctl(fd, cmd, &params)` 可以读成“请对这个文件执行编号为 cmd 的命令，输入和输出放在 params 中”。以 NVIDIA 资源管理器（RM）的一条 `NV_ESC_RM_CONTROL` 请求为例，我们只看带附加参数、获准转发的普通分支。

最难搬的是指针。假设 `params` 中有一个地址，指向来宾进程里的 32 字节数据。宿主进程即使收到这个地址，也无法凭它找到来宾的 32 字节。两端要约定怎样传数据，再让宿主调用所用的指针指向宿主自己的缓冲区。

```text
来宾进程      参数结构 → 来宾地址 → 32 字节内容
跨越边界      传递参数结构、长度，以及所需的数据
宿主进程      参数副本 → 本地地址 → 本地的 32 字节缓冲区
返回来宾      回填输出，恢复来宾进程能够使用的地址
```

### 两条实现逐步对照

| 步骤 | nvkvm-pv · 常规 virtqueue 路径 | virtio-nvgpu · vhost-user 路径 |
| --- | --- | --- |
| ① 找参数 | [读取 ctrl->params](/guides/nvkvm/#ref-pm-2180-2198 "nvkvm-pv/src/guest/nvkvm_main.c:2180–2198")，将第二块数据复制进 `aux_buf`。 | [按命令号分支](/guides/nvkvm/#ref-vd-2843-2847 "virtio-nvgpu/driver/virtio_gpu_nv.c:2843–2847")，进入 `nvgpu_ioctl_rm_control`。 |
| ② 打包 | [组装 18 号请求](/guides/nvkvm/#ref-pv-1589-1603 "nvkvm-pv/src/guest/nvkvm_virtio.c:1589–1603")。把数据放在共享内存槽位中，消息记录槽号和长度。 | [组装 3 号请求](/guides/nvkvm/#ref-vd-1907-1925 "virtio-nvgpu/driver/virtio_gpu_nv.c:1907–1925")。头后面依次放外层、嵌套和可选的更深层数据。 |
| ③ 接收 | QEMU [定位槽位并投递到线程池](/guides/nvkvm/#ref-pq-1101-1117 "nvkvm-pv/src/qemu/virtio_nvgpu.c:1101–1117")。工作线程 [复制参数并调用处理函数](/guides/nvkvm/#ref-pq-711-731 "nvkvm-pv/src/qemu/virtio_nvgpu.c:711–731")。 | [dispatch](/guides/nvkvm/#ref-vm-817-823 "virtio-nvgpu/device/src/nvidia/mod.rs:817–823") 调用 `handle_ioctl`，[serve_ioctl](/guides/nvkvm/#ref-vi-332-351 "virtio-nvgpu/device/src/nvidia/ioctl.rs:332–351") 核对实际字节数，[用句柄取出 fd](/guides/nvkvm/#ref-vi-369-373 "virtio-nvgpu/device/src/nvidia/ioctl.rs:369–373")。 |
| ④ 决定如何处理 | QEMU [检查控制命令](/guides/nvkvm/#ref-ph-3799-3815 "nvkvm-pv/src/qemu/nvkvm_isolate_handlers.c:3799–3815")，允许转发时 [交给辅助进程](/guides/nvkvm/#ref-ph-4049-4057 "nvkvm-pv/src/qemu/nvkvm_isolate_handlers.c:4049–4057")。 | 后端 [核对控制号与声明长度、发送长度](/guides/nvkvm/#ref-vi-565-587 "virtio-nvgpu/device/src/nvidia/ioctl.rs:565–587")，再进入 `dispatch_nested`。 |
| ⑤ 执行 | stub [写入本地地址](/guides/nvkvm/#ref-pt-1277-1287 "nvkvm-pv/src/stub/nvkvm_stub.c:1277–1287")，再调用 [stub_ioctl](/guides/nvkvm/#ref-pt-1819-1827 "nvkvm-pv/src/stub/nvkvm_stub.c:1819–1827")，最终进入 [宿主系统调用](/guides/nvkvm/#ref-pt-437-440 "nvkvm-pv/src/stub/nvkvm_stub.c:437–440")。 | Rust [写入本地地址](/guides/nvkvm/#ref-vn-222-231 "virtio-nvgpu/device/src/nvidia/nested.rs:222–231")，调用 [self.host.ioctl](/guides/nvkvm/#ref-vn-414-424 "virtio-nvgpu/device/src/nvidia/nested.rs:414–424")，实际实现是 [RealHost](/guides/nvkvm/#ref-vh-18-30 "virtio-nvgpu/device/src/nvidia/host.rs:18–30")。 |
| ⑥ 回写 | QEMU [填响应并通知](/guides/nvkvm/#ref-pq-736-747 "nvkvm-pv/src/qemu/virtio_nvgpu.c:736–747")，来宾 [取回参数](/guides/nvkvm/#ref-pv-1607-1619 "nvkvm-pv/src/guest/nvkvm_virtio.c:1607–1619") 并 [写回用户空间](/guides/nvkvm/#ref-pm-3115-3123 "nvkvm-pv/src/guest/nvkvm_main.c:3115–3123")。 | 后端 [合并返回数据](/guides/nvkvm/#ref-vn-516-520 "virtio-nvgpu/device/src/nvidia/nested.rs:516–520")，来宾 [检查状态并逐块写回](/guides/nvkvm/#ref-vd-1989-2011 "virtio-nvgpu/driver/virtio_gpu_nv.c:1989–2011")。 |

**为什么版本重要？** 驱动对结构体的长度、字段位置和含义有一套二进制约定，叫 ABI。一个版本在第 16 字节放指针，另一版本如果换了布局，照旧读取就可能得到错误数据。nvkvm 在 [QEMU 中选择 ABI 配置](/guides/nvkvm/#ref-pq-1391-1398 "nvkvm-pv/src/qemu/virtio_nvgpu.c:1391–1398")。virtio-nvgpu 在 [后端初始化](/guides/nvkvm/#ref-vb-599-608 "virtio-nvgpu/device/bin/vhost-user-nvgpu.rs:599–608") 时设置版本，并依此 [选表](/guides/nvkvm/#ref-vm-488-499 "virtio-nvgpu/device/src/nvidia/mod.rs:488–499")。这与上一节两个项目各自的传输协议是两层约定。

### 看懂响应，别把三件事混在一起

- **请求完成。** 来宾收到了后端的回复。nvkvm 的 [架构图](/guides/nvkvm/#ref-pa-138-142 "nvkvm-pv/ARCHITECTURE.md:138–142") 标了 RX，但该版本把请求和响应缓冲区一起 [放进 TX](/guides/nvkvm/#ref-pv-613-632 "nvkvm-pv/src/guest/nvkvm_virtio.c:613–632")。[RX 回调为空](/guides/nvkvm/#ref-pv-424-440 "nvkvm-pv/src/guest/nvkvm_virtio.c:424–440")。virtio-nvgpu 则用 [control 队列](/guides/nvkvm/#ref-vd-1429-1451 "virtio-nvgpu/driver/virtio_gpu_nv.c:1429–1451") 收发。
- **命令成功。** 收到响应以后仍要检查返回码。[nvkvm 的响应结构](/guides/nvkvm/#ref-pp-452-457 "nvkvm-pv/src/common/nvkvm_proto.h:452–457") 区分 `status`、`retval` 和 `nvstatus`。另一边的 [RM 状态处理](/guides/nvkvm/#ref-vn-420-429 "virtio-nvgpu/device/src/nvidia/nested.rs:420–429") 也解释了为什么系统调用返回 0，驱动仍可能报告失败。
- **文件就绪。** 宿主发现某个可等待的文件有事件时，会另发通知。nvkvm 用 [EVT](/guides/nvkvm/#ref-pv-437-443 "nvkvm-pv/src/guest/nvkvm_virtio.c:437–443")，virtio-nvgpu 用 [event](/guides/nvkvm/#ref-vd-1492-1507 "virtio-nvgpu/driver/virtio_gpu_nv.c:1492–1507") 按句柄唤醒来宾。一次就绪通知本身也不能证明计算结果正确。

## 05　mmap 为什么能减少往返？

`mmap` 让进程通过一段地址访问对应的内存页。以普通 GPU 设备映射为例，真正要做到的是让来宾程序访问宿主驱动映射的那批页。建立映射本身仍要通信，之后读写这些页时就能省下反复传递数据的步骤。

### 同一个目标，两种地址表示

- **nvkvm-pv 返回地址。** QEMU 在预留的地址范围里 [分配来宾物理地址](/guides/nvkvm/#ref-ph-4702-4710 "nvkvm-pv/src/qemu/nvkvm_isolate_handlers.c:4702–4710")，[映射设备文件](/guides/nvkvm/#ref-ph-4739-4745 "nvkvm-pv/src/qemu/nvkvm_isolate_handlers.c:4739–4745")，然后 [返回 gpa_base](/guides/nvkvm/#ref-ph-5024-5027 "nvkvm-pv/src/qemu/nvkvm_isolate_handlers.c:5024–5027")。来宾检查它 [是否落在允许的窗口中](/guides/nvkvm/#ref-pg-215-226 "nvkvm-pv/src/guest/nvkvm_mmap.c:215–226")，再用 [remap_pfn_range](/guides/nvkvm/#ref-pg-249-256 "nvkvm-pv/src/guest/nvkvm_mmap.c:249–256") 建立进程映射。GPA 就是从虚拟机看过去的物理地址。
- **virtio-nvgpu 返回偏移。** 后端请求 VMM [放置映射](/guides/nvkvm/#ref-vw-172-180 "virtio-nvgpu/device/src/nvidia/window.rs:172–180")。响应的字段虽然叫 `guest_phys_addr`，实际 [填的是 offset](/guides/nvkvm/#ref-vw-217-225 "virtio-nvgpu/device/src/nvidia/window.rs:217–225")。来宾知道窗口从哪开始，因此 [先加基址，再映射](/guides/nvkvm/#ref-vd-3076-3088 "virtio-nvgpu/driver/virtio_gpu_nv.c:3076–3088")。CUDA 的信号量池另走 [UVM 专用区域](/guides/nvkvm/#ref-vd-3032-3055 "virtio-nvgpu/driver/virtio_gpu_nv.c:3032–3055")。

**算一次就明白了。** 假设来宾中的窗口从 `0x80000000` 开始，后端返回 `0x3000`，那么目标 GPA 是 `0x80003000`。如果你只看到 `guest_phys_addr` 这个变量名就把 `0x3000` 当成完整地址，会少加整个窗口的起点。

### 一次计算到底要过几次队列？

两份架构文档描述的典型过程是，初始化时创建上下文、分配资源并建立映射。准备好之后，用户态驱动可以把计算命令写进映射好的命令队列，再写一次通知位置告诉 GPU 有新任务。这个通知位置常被称为 **doorbell**。

因此无法从一次 `cuLaunchKernel` 推导出固定次数的 virtio 消息。分配资源、查询状态等仍可能触发转发，应用显式要求的内存复制也仍然存在。参见 [nvkvm 的提交路径](/guides/nvkvm/#ref-pa-1065-1079 "nvkvm-pv/ARCHITECTURE.md:1065–1079") 与 [virtio-nvgpu 的数据路径](/guides/nvkvm/#ref-va-32-39 "virtio-nvgpu/ARCHITECTURE.md:32–39")。

还有一个重名概念。nvkvm 为部分控制请求实现了 [可选的共享环形队列](/guides/nvkvm/#ref-pm-465-480 "nvkvm-pv/src/guest/nvkvm_main.c:465–480")，源码默认关闭，[无法处理时回到普通路径](/guides/nvkvm/#ref-pm-2936-2957 "nvkvm-pv/src/guest/nvkvm_main.c:2936–2957")。它把请求送到辅助进程。上一段的 GPU 命令队列把工作送给显卡。分辨它们最简单的办法是看谁在读取队列。

## 06　用向量加法判断 GPU 是否算对

先读 nvkvm-pv 的 [cuinit_test.c](/guides/nvkvm/#ref-pc-32-46 "nvkvm-pv/tests/integration/cuinit_test.c:32–46")。它加载 CUDA 驱动库，初始化后询问有多少张卡。即使 `cuInit` 成功，[设备数量为零](/guides/nvkvm/#ref-pc-53-60 "nvkvm-pv/tests/integration/cuinit_test.c:53–60") 仍会让测试返回 2。再看 [vector_add_test.c](/guides/nvkvm/#ref-px-119-142 "nvkvm-pv/tests/integration/vector_add_test.c:119–142")，多了提交任务和检查结果两步。

### Kata 容器如何接入这条路径

Kata 把容器工作负载放进虚拟机。[模块注入脚本](/guides/nvkvm/#ref-ki-1-12 "nvkvm-kata/scripts/inject-guest-modules.sh:1–12") 负责把 nvkvm 来宾模块放进镜像。[QEMU 包装脚本](/guides/nvkvm/#ref-ks-55-67 "nvkvm-kata/scripts/nvkvm-qemu-shim.sh:55–67") 给定制 QEMU 追加虚拟设备。容器还需要用户态驱动库，项目用 [CDI 设备配置](/guides/nvkvm/#ref-kr-111-117 "nvkvm-kata/README.md:111–117") 分开处理库文件挂载和设备节点，让容器取得与宿主驱动配套的库。

```text
容器里的应用与 libcuda
  → Kata 虚拟机内的 nvkvm 来宾模块
  → 宿主的定制 QEMU 与辅助进程
  → 宿主 NVIDIA 内核驱动 → GPU
```

### 从 vecadd.c 的第 125 行开始读

这里选 [nvkvm-kata 的 vecadd.c](/guides/nvkvm/#ref-ke-125-159 "nvkvm-kata/scripts/e2e/vecadd.c:125–159")。它借助 CUDA Driver API 计算 `c[i] = a[i] + b[i]`。第一次可以跳过文件前面的 GPU 汇编，直接从 `main` 里的 `cuInit` 开始。

| 行号 | 程序在做什么 | 只跟踪下标为 7 的元素 |
| --- | --- | --- |
| [125–135](/guides/nvkvm/#ref-ke-125-135 "nvkvm-kata/scripts/e2e/vecadd.c:125–135") | 初始化 CUDA，选设备，创建上下文并加载计算函数 | 准备好执行环境 |
| [137–144](/guides/nvkvm/#ref-ke-137-144 "nvkvm-kata/scripts/e2e/vecadd.c:137–144") | 生成两组输入，分配显存，复制输入 | `a[7] = 7`，`b[7] = 14` |
| [146–150](/guides/nvkvm/#ref-ke-146-150 "nvkvm-kata/scripts/e2e/vecadd.c:146–150") | 提交 GPU 函数，等待执行结束，把结果复制回来 | 期望 `c[7] = 21` |
| [152–159](/guides/nvkvm/#ref-ke-152-159 "nvkvm-kata/scripts/e2e/vecadd.c:152–159") | CPU 逐个检查 `N = 1 << 20` 个结果，释放资源 | 只有 1,048,576 个元素全部正确才通过 |

读到这里，再看 `cuMemcpyHtoD` 和 `cuMemcpyDtoH`。这里的 H 表示应用所在一侧的 CPU 内存，D 表示 GPU 显存。应用跑在虚拟机里时，H 也可以是来宾进程的内存，别把这组 H/D 与虚拟化里的 Host/Guest 混为一谈。

> `mismatches: 0` 和 `VECADD OK` 是这份测试的预期输出。本文按源码推演了下标为 7 的元素，未在 GPU 上运行该程序。

## 07　两套实现怎样选读，哪里容易误判？

| 你关心的问题 | nvkvm-pv | virtio-nvgpu |
| --- | --- | --- |
| 谁管理设备？ | [定制 QEMU 设备和 stub](/guides/nvkvm/#ref-pa-51-62 "nvkvm-pv/ARCHITECTURE.md:51–62")。一般每个来宾进程有自己的辅助进程，严格说按地址空间划分。 | [Rust 设备后端](/guides/nvkvm/#ref-vb-564-574 "virtio-nvgpu/device/bin/vhost-user-nvgpu.rs:564–574")。本文跟踪的 vhost-user 实现 [每台虚拟机一个后端进程](/guides/nvkvm/#ref-ve-37-43 "virtio-nvgpu/device/README.md:37–43")，同一虚拟机内共享。 |
| 队列怎么分？ | [注册 TX、RX、EVT 三条](/guides/nvkvm/#ref-pq-1364-1368 "nvkvm-pv/src/qemu/virtio_nvgpu.c:1364–1368")。常规请求和同步回复用 TX，异步事件用 EVT。 | [control 和 event 两条](/guides/nvkvm/#ref-vd-5509-5531 "virtio-nvgpu/driver/virtio_gpu_nv.c:5509–5531")。前者负责请求和响应，后者负责通知。 |
| 图形输出怎么看？ | 包含 [可选的显示代理](/guides/nvkvm/#ref-pa-59-67 "nvkvm-pv/ARCHITECTURE.md:59–67")。Kata 集成只覆盖计算和无显示器图形。 | [支持图形缓冲区共享](/guides/nvkvm/#ref-va-112-120 "virtio-nvgpu/ARCHITECTURE.md:112–120")。看到 `nvidia-modeset` 不能据此推断已提供桌面显示器。 |
| 怎样继续读？ | 想学 Linux 驱动和 QEMU，沿 `src/guest` → `src/common` → `src/qemu` → `src/stub`。 | 想学 C 与 Rust 跨语言通信，沿 `driver` → `protocol` → `device/src/nvidia`。最后再读 `gen` 的版本表。 |

### 三处值得回源码确认的地方

1. **看到设备文件却打不开。** nvkvm 在 [打开入口](/guides/nvkvm/#ref-pm-727-733 "nvkvm-pv/src/guest/nvkvm_main.c:727–733") 调用 [nvkvm_transport_ready](/guides/nvkvm/#ref-pv-53-57 "nvkvm-pv/src/guest/nvkvm_virtio.c:53–57")。即使文件已经出现，缺少虚拟设备、TX 队列或初始化好的请求链表也会返回 `-ENODEV`，即设备不可用。
2. **图形能用，CUDA 却看不到卡。** virtio-nvgpu 的 [默认能力集合](/guides/nvkvm/#ref-vc-46-49 "virtio-nvgpu/device/src/caps.rs:46–49") 没有 `compute`。来宾据此决定是否 [注册 UVM 节点](/guides/nvkvm/#ref-vd-5669-5682 "virtio-nvgpu/driver/virtio_gpu_nv.c:5669–5682")，后端也会 [检查打开权限](/guides/nvkvm/#ref-vo-21-40 "virtio-nvgpu/device/src/nvidia/open.rs:21–40")。[README 示例](/guides/nvkvm/#ref-ve-32-41 "virtio-nvgpu/device/README.md:32–41") 只列了图形、视频和工具能力。UVM 是 NVIDIA 的统一虚拟内存子系统，能打开这个节点也不代表支持 [全部统一内存功能](/guides/nvkvm/#ref-va-162-165 "virtio-nvgpu/ARCHITECTURE.md:162–165")。
3. **看到 isolate 文件夹就以为每个进程都有一个后端。** virtio-nvgpu 的 [isolate 说明](/guides/nvkvm/#ref-vs-1-14 "virtio-nvgpu/isolate/README.md:1–14") 描述了按进程创建辅助程序的方案。当前 vhost-user 路径由 [后端的共享状态](/guides/nvkvm/#ref-vb-715-729 "virtio-nvgpu/device/bin/vhost-user-nvgpu.rs:715–729") 分发，再由 [RealHost](/guides/nvkvm/#ref-vh-18-30 "virtio-nvgpu/device/src/nvidia/host.rs:18–30") 直接执行。项目 [安全说明](/guides/nvkvm/#ref-vx-56-59 "virtio-nvgpu/SECURITY.md:56–59") 也说明了同一台虚拟机内的进程共用后端。

> **使用范围。** [nvkvm-pv](/guides/nvkvm/#ref-pz-7-16 "nvkvm-pv/SECURITY.md:7–16") 明确标为实验性项目。[virtio-nvgpu](/guides/nvkvm/#ref-vx-5-15 "virtio-nvgpu/SECURITY.md:5–15") 说明它仍依赖宿主 NVIDIA 驱动和后端。[nvkvm-kata](/guides/nvkvm/#ref-kr-34-42 "nvkvm-kata/README.md:34–42") 也声明不提供多租户安全边界。三者适合用来理解共享机制，不能据此认定互不信任的租户获得了硬件级隔离。本文没有做安全审计或性能排名。

## 08　没有显卡，也能动手验证

### 练习一　用两分钟看见消息

将 [练习脚本](/guides/nvkvm/check_protocol.py) 下载到 `nvkvm-reading-guide` 目录，把 `nvkvm-pv`、`virtio-nvgpu` 两个仓库按第 01 节的版本放在它旁边。从三个目录的共同上级目录执行。需要 Python 3.9 或更高版本。脚本只读源码文件，不打开设备。

```sh
cd nvkvm-reading-guide
python3 check_protocol.py
```

先在输出里找到两条消息的 `+16`，再回第 03 节核对。脚本还比较 virtio-nvgpu 两端的整数声明。它只认识这里用到的简单结构，不验证编译器实际布局、符号解释或运行行为。

### 练习二　从测试倒推实现

- **五分钟。** 读 [insert_get_remove](/guides/nvkvm/#ref-vt-127-134 "virtio-nvgpu/device/src/handle_table.rs:127–134")，遮住最后一行，猜删除句柄之后查询会怎样。再对照 [句柄表的查询和移除](/guides/nvkvm/#ref-vt-47-72 "virtio-nvgpu/device/src/handle_table.rs:47–72")。
- **十分钟。** 读 [uvm_is_not_opened_without_compute](/guides/nvkvm/#ref-vu-275-285 "virtio-nvgpu/device/src/nvidia/tests.rs:275–285")。找出两个断言分别检查的返回状态和句柄数量。再回到 [handle_open](/guides/nvkvm/#ref-vo-24-40 "virtio-nvgpu/device/src/nvidia/open.rs:24–40")，确认拒绝发生在打开宿主文件之前。
- **再走一步。** 读 [open_close_nvidiactl](/guides/nvkvm/#ref-vu-871-892 "virtio-nvgpu/device/src/nvidia/tests.rs:871–892")，注意开头的提前返回。机器上没有对应设备时，测试可以直接结束。只看到测试框架显示通过，还需确认它执行了哪些语句。

### 本次实际验证

| 对象 | 结果 | 这能说明什么 |
| --- | --- | --- |
| nvkvm-pv · [test_transport_ready](/guides/nvkvm/#ref-pr-93-111 "nvkvm-pv/tests/unit/test_transport_ready.c:93–111") | 6 / 6 通过 | 覆盖虚拟设备未准备好和已准备好的几种模拟状态。 |
| nvkvm-pv · [test_ctrl_gate](/guides/nvkvm/#ref-po-21-40 "nvkvm-pv/tests/unit/test_ctrl_gate.c:21–40") | PASS | 检查控制命令表及若干允许、拒绝规则。 |
| nvkvm-kata · [gpu-cdi.py self-test](/guides/nvkvm/#ref-kt-981-1001 "nvkvm-kata/scripts/lib/gpu-cdi.py:981–1001") | 33 项检查，0 失败 | 检查配置处理和版本识别等逻辑。 |
| virtio-nvgpu · 本报告附带脚本 | 8 个消息号、7 组声明一致 | 静态核对 C 和 Rust 中所选字段的名字、顺序和位宽。 |

C 测试在临时副本中用 Clang 编译。Kata 用 Python 运行自检。本机为 macOS arm64，未发现 Cargo，未编译 Rust 后端或 Linux 内核模块，也未启动 KVM、连接 NVIDIA GPU 或复测仓库性能数据。源码行号对应第 01 节列出的本地提交，后续版本可用函数名重新定位。

### 读完后，试着回答

1. **为什么不能把来宾的 fd 直接发给宿主用？** 两个进程各有自己的文件表。跨端用句柄关联各自的本地对象。
2. **哪个字段名字像地址，实际要加上窗口基址？** virtio-nvgpu 普通映射响应的 `guest_phys_addr`。
3. **怎么确认计算成功？** 检查完整的输出和预期值是否相同。设备出现、初始化成功、请求返回都只是中间证据。

如果只打算继续读一个函数，推荐 [NvidiaBackend::dispatch](/guides/nvkvm/#ref-vm-813-832 "virtio-nvgpu/device/src/nvidia/mod.rs:813–832")。先沿 `Open` 走到 `handle_open`，再从 `Close` 走回来。理解这一对分支后，再进入长得多的 `Ioctl` 和 `Mmap`。
