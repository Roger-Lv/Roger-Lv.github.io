---
title: "IPsec、IKEv2 与 WireGuard：从一个数据包理解集群网络加密"
date: 2026-12-03
updated: 2026-12-03
categories: AI Infra
tags: [IPsec, IKEv2, WireGuard, Kubernetes, 网络安全, RDMA]
description: "沿一个跨节点数据包，理解 IPsec 的 SA 与 ESP、IKEv2 的认证和密钥交换、WireGuard 的 AllowedIPs，再讨论 Kubernetes 与 GPU 集群中的加密边界、组网和排障。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
---

两台服务器已经能互相 `ping` 通，为什么还要配置 IPsec？IKEv2 建立成功，是否意味着业务流量已经受到保护？给 Kubernetes 节点装上 WireGuard，Pod 之间的数据就一定会走加密隧道吗？

这些问题涉及三件不同的事：**网络是否可达，通信双方如何建立信任，以及具体的数据包经过哪里。** 理解它们，可以从一个原本要跨节点发送的 IP 包开始，先看谁决定路径，再看谁协商密钥，最后看谁执行加密。

本文先解释 IPsec 与 IKEv2，再用 WireGuard 对照，最后落到 Kubernetes、跨机房互联和 GPU 集群。地址与配置均为教学示例，不表示某个实际集群已经启用这些能力。

<!-- more -->

## 1. 三个名字，分别负责什么

| 技术 | 主要职责 | 在系统中能观察到什么 |
| --- | --- | --- |
| IPsec | 在 IP 层按安全策略保护数据，常用 ESP 实现加密、完整性保护和防重放 | IPsec 策略、SA、ESP 数据包 |
| IKEv2 | 认证对端，协商算法并派生密钥，建立和维护安全关联 | IKE 握手、认证结果、重协商和存活检测 |
| WireGuard | 以虚拟网络接口提供基于 UDP 的加密 IP 隧道，自带握手与会话密钥更新 | WireGuard 接口、Peer、公钥、AllowedIPs、握手和流量计数 |

IPsec 是一套网络安全体系；IKEv2 是常见的密钥管理协议。采用这组组合时，IKEv2 主要处理控制消息，业务数据由 ESP 等 IPsec 数据协议保护。WireGuard 则把握手与数据保护纳入自己的协议设计，不需要额外运行 IKEv2。[IPsec 架构][rfc4301] · [IKEv2 标准][rfc7296] · [WireGuard 概览][wg-overview]

这里先保留一个重要例外：**使用 IPsec，并不能推出使用了 IKEv2。** 某些集群方案由控制平面分发密钥和安装内核状态，例如 Cilium 的 IPsec 加密可以使用 Kubernetes Secret 分发密钥材料。因此，排查集群时，应分别确认数据面协议和密钥管理方式。[Cilium IPsec][cilium-ipsec]

## 2. IPsec：数据包究竟保护到了哪里

### 2.1 传输模式与隧道模式

设应用原本发出一个 IPv4 数据包，内部源地址为 `10.20.1.10`，目标地址为 `10.30.2.20`。忽略选项和扩展头后，逻辑结构是：

| 原始 IP 头 | TCP 或 UDP 头 | 应用数据 |
| --- | --- | --- |
| 源、目标地址与转发信息 | 端口与传输控制信息 | 实际业务载荷 |

ESP 有两种主要工作模式：

| 模式 | 主要被加密的内容 | 网络上仍可见的地址 | 常见部署 |
| --- | --- | --- | --- |
| Transport，传输模式 | 原 IP 包的上层载荷，以及 ESP 尾部相关字段 | 原 IP 头中的地址 | 主机之间的 IP 通信 |
| Tunnel，隧道模式 | 整个原始 IP 包，以及 ESP 尾部相关字段 | 新增外层 IP 头中的隧道端点地址 | 网关互联、远程接入等 |

这里讨论的是启用加密的 ESP。AH 提供完整性和数据源认证，不提供机密性；ESP 也有不同算法和服务组合，不能只看到协议名称就推断所有安全能力都已启用。[RFC 4301][rfc4301] · [RFC 4303][rfc4303]

例如，两侧网关的示例公网地址分别为 `198.51.100.10` 和 `203.0.113.20`。在 ESP 隧道模式中，公网转发使用这两个外层地址，内部的 `10.20.1.10 → 10.30.2.20` 则被放进加密载荷。

一种启用加密与认证的 ESP 隧道报文，可以按字段理解为：

| 从外到内的部分 | 是否加密 | 作用 |
| --- | --- | --- |
| 外层 IP 头 | 否 | 把包送到远端隧道端点 |
| ESP 头：SPI、序列号 | 否 | 定位 SA、参与防重放处理 |
| 算法所需的显式 IV 等字段 | 取决于具体格式 | 为该算法提供逐包参数 |
| 原始 IP 包 | 是 | 包含内部 IP 头、传输层头和业务数据 |
| ESP 尾部：Padding、Pad Length、Next Header | 是 | 对齐、描述填充和内部协议 |
| ICV 或认证标签 | 不作为普通载荷加密 | 校验受保护内容的真实性与完整性 |

**ESP 尾部也属于加密范围。** 把“原始 IP 包”画在加密区内，却把整个 ESP Trailer 画在区外，是常见的示意图错误。外层 IP 头、包长和时序仍然可观察，因此隧道加密也不等于隐藏全部通信元数据。[ESP 报文格式][rfc4303]

### 2.2 加密边界由端点位置决定

同样使用 IPsec，部署在机房网关与部署在每台节点上，保护范围会不同：

| 端点放在哪里 | 得到的保护边界 | 需要另行考虑的部分 |
| --- | --- | --- |
| 两侧机房的 VPN 网关 | 网关之间的链路 | 服务器到本地网关这一段 |
| 两台服务器 | 节点之间的链路 | 节点内存、应用进程与节点内部路径 |
| 运维电脑与管理网关 | 电脑到 VPN 网关 | 网关后的访问控制、目标服务自身的认证 |

例如，跨机房隧道可以保护经过公网的备份流量，却不能据此断言整个机房内部网络也已加密。需要保护应用到应用的通信时，可以进一步使用 TLS 或 mTLS；网络层隧道与应用层保护可以叠加。这是根据保护端点位置推导出的设计边界。[IPsec 使用场景][strongswan-intro]

## 3. IKEv2：先建立信任，再安装数据面状态

### 3.1 为什么交换公开材料也能建立密钥

IKEv2 的密钥交换通常使用临时 Diffie–Hellman 或椭圆曲线 Diffie–Hellman 材料。双方交换公开值，再各自结合私有值计算共享秘密。共享秘密与随机数等输入通过密钥派生过程产生所需密钥，最终的数据加密密钥不需要明文传送。

**密钥交换仍然需要身份认证。** 单独运行 DH 不能确认自己正与谁通信。IKEv2 使用预共享密钥、证书等方式完成认证，远程接入还可能结合 EAP。握手得到的秘密、设备长期身份凭据和最终数据加密密钥，应分别理解。[RFC 7296][rfc7296]

### 3.2 最常见的初始交换

在不考虑 EAP 多轮认证、Cookie 重试等扩展交互的基本流程里，初始连接通常包含四个报文：

| 顺序 | 交换与方向 | 主要内容 |
| --- | --- | --- |
| 1 | `IKE_SA_INIT`，A → B | IKE 算法提议、DH 公开材料、Nonce |
| 2 | `IKE_SA_INIT`，B → A | 选定算法、对端 DH 公开材料、Nonce |
| 3 | `IKE_AUTH`，A → B | 在加密保护下发送身份与认证材料，通常同时提出第一组 Child SA 和流量选择器 |
| 4 | `IKE_AUTH`，B → A | 完成对端认证，返回第一组 Child SA 的协商结果 |

`IKE_SA_INIT` 后，双方能够派生保护后续 IKE 消息的密钥，但身份认证尚未完成。认证需要绑定此前交换的内容，避免把一个未经认证的 DH 交换误当成可信连接。[IKEv2 初始交换][rfc7296]

### 3.3 IKE SA 与 Child SA

SA，即 Security Association，可以理解为处理某类安全通信所需的参数与状态。

| 对象 | 保护什么 | 关键状态 |
| --- | --- | --- |
| IKE SA | IKE 控制消息 | 对端身份、控制通道密钥、消息编号等 |
| IPsec SA | 一个方向的数据流 | 算法、SPI、数据密钥、序列号、防重放窗口等 |
| 常说的一组 Child SA | 双向业务通信 | 通常包括两个方向的 IPsec SA，以及相关策略 |

**IPsec SA 是单向的。** A 到 B、B 到 A 使用各自的状态，通常也有不同的 SPI 与密钥。不要把一个双向 IKE SA 与一个单向 ESP SA 混为一谈。strongSwan 文档中使用的 Child SA 概念，包含一对单向 IPsec SA 及相应策略。[strongSwan 的 SA 说明][strongswan-intro]

后续 `CREATE_CHILD_SA` 可用于创建额外的 Child SA，或进行 Child SA、IKE SA 的 rekey；`INFORMATIONAL` 用于删除、通知及存活检测等管理交互。长期身份凭据的更新还需要证书或凭据管理，不能由会话 rekey 全部替代。[RFC 7296][rfc7296]

### 3.4 Linux 上谁干哪件事

采用 strongSwan 与 Linux 内核 IPsec 时，`charon` 通常负责 IKE 协商和认证，内核 XFRM 负责按策略处理实际业务数据。可以从两类状态理解数据路径：

- **策略，SPD 的职责**：哪些流量必须保护，哪些流量允许绕过，哪些需要丢弃。
- **状态，SAD 的职责**：用哪条 SA、哪种算法、哪个 SPI 和哪些密钥处理数据。

流量选择器可能涉及源和目标网段、协议及端口。路由解决可达性，IPsec 策略和状态解决保护要求；路由模式、XFRM 接口和具体实现会影响它们如何配合。**“IKE 已连接”只证明控制协商走到某个状态，还要检查 Child SA 与业务流量是否匹配。** [IPsec 数据库定义][rfc4301] · [strongSwan 入门][strongswan-intro]

## 4. UDP 500、4500 与 ESP 的 50

| 抓包或防火墙中看到的值 | 类型 | 常见用途 |
| --- | --- | --- |
| 500 | UDP 端口 | IKE 初始协商 |
| 4500 | UDP 端口 | NAT-T 场景中的 IKE 与 UDP 封装 ESP |
| 50 | IP 协议号 | 原生 ESP |
| 51 | IP 协议号 | AH |
| 51820 | 可配置的 UDP 端口 | WireGuard 常见示例监听端口 |

**ESP 的 50 是 IP 协议号，不是 TCP/UDP 端口。** 因此，放行 UDP 50 并不等价于放行 ESP。[IPsec 架构][rfc4301]

NAT-T 把 ESP 放入 UDP 中，便于经过依赖端口维护映射的 NAT 设备。使用 UDP 4500 时，IKE 报文通过额外的 Non-ESP Marker 与 ESP 报文区分。因此，看到 4500 端口流量时，还要区分它是协商消息、保活还是业务数据。[UDP 封装 ESP][rfc3948]

UDP 封装提高了 NAT 环境下的可用性，但不会自动修复被阻断的网络、缺失的回程路由或错误的安全策略。

## 5. WireGuard：让一张虚拟接口负责加密 IP 包

WireGuard 创建类似 `wg0` 的虚拟网络接口。操作系统把 IP 包交给接口后，WireGuard 选择对端、执行加密，再把密文通过 UDP 发送出去。应用可以继续使用普通 TCP 或 UDP，无需理解隧道握手过程。[WireGuard 概览][wg-overview]

每个接口配置一份长期私钥，每个 Peer 配置对端公钥。最容易误解的地方是：**业务数据并不是逐包用对端公钥做非对称加密。** 公钥参与认证和密钥交换，随后由派生出的对称会话密钥保护数据。[WireGuard 协议][wg-protocol]

### 5.1 握手、密码套件与密钥更新

WireGuard 使用基于 Noise 的握手，其具体构造名称为 `Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s`。主要组件包括：

| 组件 | 用途 |
| --- | --- |
| Curve25519 | ECDH 密钥交换 |
| ChaCha20-Poly1305 | 认证加密，即加密与完整性保护 |
| BLAKE2s | 哈希及相关构造 |
| HKDF | 密钥派生 |

它采用固定的协议密码套件，不像 IKEv2 那样在每次连接时协商算法组合。协议会按时间、消息数量等条件触发会话更新，空闲时尽量保持安静。它还支持附加可选的预共享密钥，但对端身份仍围绕预配置的公钥建立。[协议与密码学][wg-protocol]

要区分两种生命周期：

- **会话密钥**：WireGuard 协议负责握手、派生与自动更新。
- **长期身份私钥及 Peer 清单**：生成、分发公钥、撤销离职设备或退役节点、替换泄露私钥，仍需要运维系统或外部控制平面。

因此，“WireGuard 不负责密钥分发”与“WireGuard 会自动更新会话密钥”同时成立。[设计边界][wg-overview] · [会话更新][wg-protocol]

### 5.2 AllowedIPs：先有系统路由，再选 Peer

假设 A 上为 B 配置：

```ini
[Peer]
PublicKey = <B_PUBLIC_KEY>
AllowedIPs = 10.200.0.2/32, 10.30.0.0/16
Endpoint = 203.0.113.20:51820
```

`AllowedIPs` 有两个方向的语义：

| 方向 | 检查的内部地址 | 作用 |
| --- | --- | --- |
| 发送 | 目标 IP | 在 WireGuard 接口的 Peer 之间选择对端；按最长前缀匹配 |
| 接收 | 源 IP | 解密认证后检查该地址是否属于这个 Peer，被其他 Peer 更精确地占有的地址也不能冒用 |

发送时还有前提：**操作系统必须先把包路由到这张 WireGuard 接口。** 仅用 `wg set` 填写 AllowedIPs，不等于系统路由表自动增加了同样的路由。`wg-quick` 默认会根据 AllowedIPs 添加路由，这是辅助工具做的配置工作。[Cryptokey Routing][wg-overview] · [wg-quick 手册][wg-quick]

```mermaid
flowchart TB
    P["待发送的 IP 包"] --> R{"系统路由选择哪个出口？"}
    R -->|"其他接口"| N["按该接口路径处理"]
    R -->|"wg0"| A{"目标 IP 匹配哪个 Peer？"}
    A -->|"无匹配"| D["丢弃"]
    A -->|"匹配 Peer B"| K["使用 B 的会话密钥加密"]
    K --> U["UDP 发往 B 的 Endpoint"]
    U --> V["B 验证认证标签并解密"]
    V --> S{"内部源 IP 属于发送方 Peer？"}
    S -->|"否"| D
    S -->|"是"| I["交给接收端 IP 网络栈"]
```

图中有两次选择：系统路由选接口，WireGuard 根据内部目标地址选 Peer。接收端还要验证内部源地址。一个地址出现在 AllowedIPs 中，也不代表允许它访问任意服务；端口限制、租户策略、Kubernetes RBAC 等仍由相应组件执行。

### 5.3 Endpoint 与 NAT

`Endpoint` 是用于承载加密 UDP 报文的对端地址和端口，`AllowedIPs` 约束的是隧道内部地址，两者通常不同。WireGuard 可以根据通过认证的报文学习对端的新 Endpoint，支持地址变化。[WireGuard 概览][wg-overview]

如果某节点在 NAT 后，且需要在长时间空闲后仍能被对端访问，可以在适当的 Peer 配置中设置：

```ini
PersistentKeepalive = 25
```

它表示每 25 秒发送保活，帮助维持 NAT 或状态防火墙映射，默认关闭。**保活不是通用 NAT 打洞系统**：两端都处在难以穿透的 NAT 后时，还可能需要公网中继、端口映射或额外控制平面。[WireGuard Quick Start][wg-quickstart]

## 6. 一个可复现的 WireGuard 双机示例

先把最小实验限定为“两台 Linux 主机通过隧道地址互相访问”。跨网段转发、Pod 网络和远程接入随后再加入，便于定位问题。

| 项目 | A | B |
| --- | --- | --- |
| 外层地址，文档示例 | `198.51.100.10` | `203.0.113.20` |
| 隧道地址 | `10.200.0.1/32` | `10.200.0.2/32` |
| UDP 监听端口 | `51820` | `51820` |

外层地址必须替换为实际可达地址，且示例网段不得与已有路由冲突。下面使用发行版提供的 `wireguard-tools` 与 `wg-quick`，要求主机具备相应的 WireGuard 支持。[官方安装说明][wg-install]

### 6.1 在两台机器上分别生成身份密钥

在各自受保护的工作目录执行：

```bash
umask 077
wg genkey > private.key
wg pubkey < private.key > public.key
```

双方交换公钥，私钥留在本机。不要把生产私钥放进博客、版本库或共享排障日志。[密钥生成说明][wg-quickstart]

### 6.2 A 的配置

保存为 A 的 `/etc/wireguard/wg0.conf`，占位符替换成各自的真实密钥：

```ini
[Interface]
PrivateKey = <A_PRIVATE_KEY>
Address = 10.200.0.1/32
ListenPort = 51820

[Peer]
PublicKey = <B_PUBLIC_KEY>
Endpoint = 203.0.113.20:51820
AllowedIPs = 10.200.0.2/32
```

### 6.3 B 的配置

```ini
[Interface]
PrivateKey = <B_PRIVATE_KEY>
Address = 10.200.0.2/32
ListenPort = 51820

[Peer]
PublicKey = <A_PUBLIC_KEY>
Endpoint = 198.51.100.10:51820
AllowedIPs = 10.200.0.1/32
```

这份示例假定两边外层地址可达，并允许相应 UDP 入站流量。真实环境若一端在 NAT 后，应调整可达 Endpoint、主动发起方向以及是否需要保活，不能原样套用地址表。

### 6.4 启动与检查

两端执行：

```bash
sudo chmod 600 /etc/wireguard/wg0.conf
sudo wg-quick up wg0
sudo wg show
ip address show dev wg0
```

在 A 上验证路由并发起通信：

```bash
ip route get 10.200.0.2
ping -c 3 10.200.0.2
sudo wg show
```

`ip route get` 应体现流量进入 `wg0`；业务触发后，再看 `latest handshake` 和收发计数。空闲时没有新的握手不一定是故障，接口存在也不代表隧道已经成功传输。结束实验使用 `sudo wg-quick down wg0`。[wg-quick 手册][wg-quick] · [状态查看][wg-quickstart]

如果要把 B 后面的 `10.30.0.0/16` 暴露给 A，还需要补齐 AllowedIPs、系统路由、转发设置、防火墙以及返回 A 的路由。**增加一个 AllowedIPs 网段只完成了其中一部分配置。**

## 7. 放进 Kubernetes，保护范围要逐段确认

集群节点可以自动配置加密隧道。例如，Cilium 的 WireGuard 模式通过节点 Agent 建立对端关系，在 `CiliumNode` 上发布节点公钥。Calico 也提供 WireGuard 节点间加密能力。控制平面承担了手写大量 Peer 配置原本要做的工作。[Cilium WireGuard][cilium-wg] · [Calico WireGuard][calico-wg]

典型跨节点路径可以这样看：

```mermaid
flowchart TB
    subgraph NA["Node A"]
        PA["Pod A"] --> CA["CNI 与节点路由"]
        CA --> EA["加密接口或 IPsec 策略"]
    end
    subgraph NB["Node B"]
        EB["解密与入站策略"] --> CB["CNI 与节点路由"]
        CB --> PB["Pod B"]
    end
    EA -->|"物理网络上的密文"| EB
    PA -.->|"应用可另行建立 TLS 或 mTLS"| PB
```

虚线表示独立的应用层保护，不是绕过节点的数据路径。节点隧道的加密边界通常落在节点之间，Pod 到本机节点这一段仍可能存在可观察的明文。宿主机被攻陷与链路被旁路监听，是不同的威胁模型。[Calico 的保护边界说明][calico-wg]

部署前应把流量分成几类逐项验证：

| 流量 | 应确认的问题 |
| --- | --- |
| 不同节点上的 Pod → Pod | 两端是否受同一 CNI 管理、都启用了所需加密功能？ |
| 同一节点上的 Pod → Pod | 是否根本不经过节点间隧道？ |
| Node → Node、hostNetwork Pod | 是否需要独立开关，是否存在控制面例外？ |
| Pod → 集群外部 | 流量是否从加密网络出口离开，后续链路由谁保护？ |
| 多网卡、Multus 或 SR-IOV 路径 | 业务是否走了主 CNI 没有覆盖的接口？ |
| IPv4 与 IPv6 | 两类地址是否分别启用，当前版本支持范围如何？ |

CNI 的版本、内核、封装模式和配置都会影响结果。Cilium 文档还指出，隧道路由模式下可能同时存在 VXLAN/Geneve 与 WireGuard 两层封装；MTU 需要按实际路径计算。其 WireGuard 监听端口也可以不同于普通教程中的 51820。[Cilium WireGuard][cilium-wg]

另一个检查点是失败行为。以 Calico 文档列出的场景为例，不具备 WireGuard 支持的节点可能与其他节点使用未加密通信。**如果要求加密失效就禁止业务通过，需要同时验证配置和故障行为，而不能只看功能开关。** [Calico 支持范围][calico-wg]

## 8. 集群建设中的四种用法

### 8.1 跨机房与混合云互联

两个机房或云网络具有独立网段，需要交换服务请求、复制数据或进行备份时，可以在网关之间建立加密隧道。IPsec/IKEv2 的互通规范和现有网关支持往往是选型依据；WireGuard 也可以用于自管网关，但要自行落实路由、Peer 管理与高可用。

隧道建立后仍需处理网段重叠、路由传播、访问范围和故障切换。网关到网关的安全连接也不会降低物理距离带来的传播时延；“跨机房可达”不等于“适合把一次紧耦合训练横跨两个机房”。[IPsec 站点互联场景][strongswan-intro]

### 8.2 Kubernetes 节点间加密

当威胁模型包含底层网络监听时，可以优先检查现有 CNI 的加密能力。启用前后对同一跨节点请求分别观察隧道计数、外层抓包和应用成功率，才知道开关是否作用到了目标数据流。[Cilium 加密验证][cilium-wg]

### 8.3 运维接入管理网络

运维电脑可以通过 VPN 接入管理网络，再访问 SSH、Kubernetes API、监控和内部控制台。VPN 认证说明设备或用户获得了指定网络入口；SSH 密钥、应用登录和 Kubernetes RBAC 继续决定具体操作权限。

例如，“能通过 VPN 到达 API Server”与“可以删除某个租户的 Deployment”是两项不同的判断。VPN、公钥身份与 RBAC 的角色不要混在一层。[Kubernetes 授权][k8s-authz]

### 8.4 存储与数据同步

存储流量是否放进 IPsec 或 WireGuard，应结合已有 TLS 能力、加密边界、吞吐目标与 CPU 预算决定。已有应用加密时，是否再加网络层保护，要由威胁模型和运维要求解释。加密设计最终应落实到具体链路和具体负载，而不是给整个集群统一贴一个“安全网络”的标签。

## 9. GPU 集群：管理网与训练数据网要分别看

| 网络用途 | 典型流量 | 评估重点 |
| --- | --- | --- |
| 管理网络 | SSH、API、监控、调度与控制通信 | 身份、可达范围、故障恢复，网络隧道通常容易纳入评估 |
| 存储网络 | 数据集读取、Checkpoint、备份 | 长流吞吐、CPU 占用、尾延迟、已有应用加密 |
| 训练通信网络 | NCCL 的 Socket 或 RDMA 数据路径 | 实际后端、设备与内核路径、延迟、带宽、硬件卸载 |

**NCCL 是通信库，RDMA 是数据传输机制，IPsec 与 WireGuard 是安全机制。** 把这些名字排成固定的上下层链条，会遮住真实数据路径。NCCL 可以选择不同的网络后端；必须先知道业务包经过哪张接口、哪个内核或网卡数据面。[NCCL 排障文档][nccl-troubleshooting]

硬件 RoCE 的数据传输可由网卡处理并绕过通常的内核网络路径。因此，不能因为 RoCEv2 带有 IP/UDP 头，就断言普通主机 WireGuard 或软件 XFRM 会自动覆盖它；原生 InfiniBand 流量也不能直接当作普通 IP 包塞进 WireGuard。[NVIDIA RoCE 文档][nvidia-roce]

支持相应能力的网卡、DPU 和驱动，可能提供 IPsec 卸载或与 RoCE 结合的加密路径。Linux 区分 crypto offload 与 packet offload；NVIDIA 文档另外给出了面向 RDMA 流量的 full offload 场景。这里要确认具体型号、固件、驱动、模式与功能组合，不能从“支持 IPsec offload”一句话推导出所有 RDMA 流量都已受到保护。[Linux XFRM Device][xfrm-offload] · [NVIDIA IPsec Full Offload][nvidia-ipsec]

性能评估至少应覆盖：

1. 同等业务负载下的吞吐、P95/P99 延迟、CPU 和丢包。
2. 封装开销、有效 MTU、分片及路径 MTU 发现是否正常。
3. 叠加 VXLAN/Geneve 等封装时，额外开销是否重复计算。
4. 在真实训练任务里观察 step 时间和波动，而不仅是网络单测。
5. 密钥更新、节点重启与网关切换期间，流量是否持续满足保护要求。

这些是从数据路径和故障边界推导出的验收方法。不存在脱离硬件、包长、负载和实现版本的“WireGuard 一定比 IPsec 快”结论。

## 10. 一千个节点，究竟要维护多少关系

如果每个节点都与其他所有节点建立直接的逻辑对等关系，节点对数为：

`节点对数 = n × (n - 1) / 2`

| 节点数 | 无向节点对 | 每个节点的对端数 |
| ---: | ---: | ---: |
| 10 | 45 | 9 |
| 100 | 4,950 | 99 |
| 500 | 124,750 | 499 |
| 1,000 | 499,500 | 999 |

这是组合计数，不是所有实现中固定存在的隧道、接口或 SA 数量。对于 WireGuard，全网若双方都配置 Peer，Peer 条目总数为 `n × (n - 1)`，但一个接口可以配置多个 Peer；对于 IPsec，一对节点可能具有多组 Child SA，rekey 时还可能出现新旧状态重叠。

| 拓扑 | 带来的好处 | 需要承担的成本 |
| --- | --- | --- |
| 节点 Mesh | 业务可直接到对端，无需中心转发 | Peer/状态分发、节点变更与收敛规模 |
| Hub-and-Spoke | 配置关系较少，入口集中 | Hub 吞吐、绕路时延与高可用 |
| 机房网关互联 | 将节点规模与跨站隧道规模分开 | 网关容量，机房内部链路的保护范围 |
| 分区或分层 | 在直连范围和集中管理间折中 | 分区边界、路由与跨区故障处理 |

这里比较的是架构取舍。几千个逻辑 Peer 关系不等于几千条一直发送保活的 TCP 连接，也不能单凭平方增长的公式认定某个 CNI 无法扩展。应该测量实际条目数、更新频率、重协商压力和故障恢复时间。

双网关同样只是高可用设计的起点。还要处理路由切换、端点变化、密钥和序列号状态，以及切换后业务如何恢复。两个进程使用相同配置，并不自动构成无缝高可用。[strongSwan HA][strongswan-ha]

## 11. IPsec/IKEv2 与 WireGuard 怎么选

| 维度 | IPsec + IKEv2 | WireGuard |
| --- | --- | --- |
| 数据保护 | 常用 ESP，支持传输与隧道模式 | 把 IP 包封装进加密 UDP 报文 |
| 握手和身份 | IKEv2，支持 PSK、证书及相关 EAP 场景 | 基于预配置静态公钥，支持附加 PSK |
| 算法 | 按提议与对端协商 | 固定协议套件 |
| 会话密钥更新 | IKEv2 管理 SA 的 rekey | 协议自动握手与更新 |
| 长期身份管理 | 需要凭据、证书及相关管理体系 | 需要外部公钥分发、撤销和轮换 |
| 网络接入 | 原生 ESP 或 NAT-T 等 | UDP，端口可配置 |
| 集群集成 | 视 CNI 而定，密钥管理未必使用 IKEv2 | 视 CNI 而定，可自动维护 Peer |
| 选型问题 | 是否需要对接现有 VPN 网关、认证体系或指定算法？ | 是否可以围绕公钥身份和接口模型管理节点？ |

表中协议事实来自 [IKEv2][rfc7296]、[WireGuard 协议][wg-protocol] 与相应 [CNI 文档][cilium-ipsec]。选型问题是这些差异对应的工程判断，不能替代对目标平台的互通和性能测试。

对已有集群，先调查当前 CNI、云网关、证书和密钥管理能力，通常比另起一套独立隧道系统更容易判断维护成本。对于要求特定认证或算法模块的环境，需要核对具体产品与部署模式，协议名字本身并不构成合规证明。

## 12. 排障时，沿数据包逐层验证

| 观察到的现象 | 下一步看什么 |
| --- | --- |
| 完全没有握手 | 外层地址、UDP 端口、防火墙、NAT、Peer 公钥或 IKE 身份配置 |
| 握手成功但业务不通 | 路由、AllowedIPs 或流量选择器、转发规则、返回路径 |
| 小包能通，大请求卡住 | 路径 MTU、封装叠加、分片和 ICMP 处理 |
| 只有单向计数增加 | 回程路由、接收端源地址校验、对端防火墙 |
| 加密开关开启却看到业务明文 | 抓包位置、实际业务接口、hostNetwork、多网卡及 CNI 覆盖范围 |
| 隧道可用但训练变慢 | 实际网络后端、CPU 开销、带宽、尾延迟、训练通信与计算重叠 |

对 WireGuard，先用 `ip route get` 确认出口，再看 `wg show` 中的握手和字节计数。对采用 strongSwan 的 IPsec，先看 IKE 和 Child SA 状态，再看策略选择与数据面计数。读取或分享诊断输出时，应避免暴露密钥材料。

抓包要区分位置：在隧道接口或解密后的内部接口看到明文，本来就可能是预期行为；判断链路是否加密，应观察承载外层报文的物理接口，并结合卸载方式解释结果。加密计数增加、目标业务成功、外层链路未出现目标明文，三者相互印证，才比单一状态指示更有说服力。

理解这套技术后，可以沿每条业务流回答四个具体问题：**路由把它送到了哪里？谁管理对端身份与密钥？哪段链路执行了加密？失败时业务会被阻断、绕路，还是改走明文？** 这些答案共同决定了集群网络实际获得的保护。

## 延伸阅读

- [深入 NCCL 源码：从异步通信、Ring AllReduce 到 GPU 端 Simple / LL Protocol](/2026/12/01/2026-12-01-nccl-work-ring-simple-ll-protocol/)：继续区分通信控制与真正的数据传输。
- [virtio-net 与 SR-IOV 各管哪一层？沿着一张网卡看发包路径](/2026/11/27/2026-11-27-virtio-net-sriov-packet-path/)：理解软件网络栈与硬件直通的路径差异。

## 参考资料

协议部分以 RFC 和项目官方资料为依据；CNI 与硬件功能以实际安装版本的文档为准。本文查阅日期：2026-12-03。示例配置用于解释原理，未作为生产环境部署验证结果。

1. [RFC 4301：Security Architecture for the Internet Protocol][rfc4301]
2. [RFC 4303：IP Encapsulating Security Payload][rfc4303]
3. [RFC 7296：Internet Key Exchange Protocol Version 2][rfc7296]
4. [RFC 3948：UDP Encapsulation of IPsec ESP Packets][rfc3948]
5. [strongSwan：Introduction][strongswan-intro]
6. [strongSwan：High Availability][strongswan-ha]
7. [WireGuard：Conceptual Overview][wg-overview]
8. [WireGuard：Protocol & Cryptography][wg-protocol]
9. [WireGuard：Quick Start][wg-quickstart]
10. [WireGuard：Installation][wg-install]
11. [wireguard-tools：wg-quick 手册][wg-quick]
12. [Cilium：IPsec Transparent Encryption][cilium-ipsec]
13. [Cilium：WireGuard Transparent Encryption][cilium-wg]
14. [Calico：Encrypt in-cluster pod traffic][calico-wg]
15. [Kubernetes：Authorization Overview][k8s-authz]
16. [NVIDIA NCCL：Troubleshooting][nccl-troubleshooting]
17. [NVIDIA MLNX_EN：RDMA over Converged Ethernet][nvidia-roce]
18. [NVIDIA MLNX_EN：IPsec Full Offload][nvidia-ipsec]
19. [Linux Kernel：XFRM Device][xfrm-offload]

[rfc4301]: https://www.rfc-editor.org/rfc/rfc4301.html
[rfc4303]: https://www.rfc-editor.org/rfc/rfc4303.html
[rfc7296]: https://www.rfc-editor.org/rfc/rfc7296.html
[rfc3948]: https://www.rfc-editor.org/rfc/rfc3948.html
[strongswan-intro]: https://docs.strongswan.org/docs/latest/howtos/introduction.html
[strongswan-ha]: https://docs.strongswan.org/docs/latest/features/highAvailability.html
[wg-overview]: https://www.wireguard.com/
[wg-protocol]: https://www.wireguard.com/protocol/
[wg-quickstart]: https://www.wireguard.com/quickstart/
[wg-install]: https://www.wireguard.com/install/
[wg-quick]: https://git.zx2c4.com/wireguard-tools/about/src/man/wg-quick.8
[cilium-ipsec]: https://docs.cilium.io/en/stable/security/network/encryption-ipsec/
[cilium-wg]: https://docs.cilium.io/en/stable/security/network/encryption-wireguard/
[calico-wg]: https://docs.tigera.io/calico/latest/network-policy/encrypt-cluster-pod-traffic
[k8s-authz]: https://kubernetes.io/docs/reference/access-authn-authz/authorization/
[nccl-troubleshooting]: https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/networking_troubleshooting.html
[nvidia-roce]: https://networking-docs.nvidia.com/mlnxenswum/23106161lts/rdma-over-converged-ethernet-roce
[nvidia-ipsec]: https://networking-docs.nvidia.com/mlnxenswum/23106161lts/ipsec-full-offload
[xfrm-offload]: https://docs.kernel.org/networking/xfrm/xfrm_device.html
