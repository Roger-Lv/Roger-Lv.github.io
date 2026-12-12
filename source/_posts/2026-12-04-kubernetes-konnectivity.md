---
title: "多集群控制面如何访问数据面？从任务下发到 Konnectivity 隧道"
date: 2026-12-04 10:55:00
categories: Kubernetes
tags: [Kubernetes, kubelet, gRPC, WireGuard]
description: "跟着一个训练 Job 看两条链路：平台 Agent 怎样安全接收任务，托管 API Server 怎样通过 Konnectivity 读取日志。再按实际流量决定何时需要 Cilium WireGuard 或 IPsec。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
---

用户在训练平台点了两次按钮。第一次是“提交任务”，平台把 Job 放到了集群 B。第二次是“查看日志”，页面开始输出 B 集群里训练容器的 stdout。两次操作看起来都是中心控制面在访问 B，但远端需要做的事不一样：一次是创建一个有权限边界、有生命周期的 Kubernetes 对象，另一次是向某台节点的 kubelet 建立连接。

这决定了网络怎么设计。**如果多个独立集群使用 Cilium，中心只负责下发任务、同步配置和接收状态，我会让每个数据面的平台 Agent 主动连接中心 Gateway，用 gRPC 双向流传消息、用 mTLS 验证双方身份，再用 Cilium 策略限制能访问的地址和端口。** 这个需求本身用不上跨集群 VPN。等到确实有第二条链路要访问远端私有地址，再判断是代理少数 TCP 连接，还是打通一段网络。

<!-- more -->

## 提交任务时，谁先连接谁？

假设中心管理 A、B、C 三个 Kubernetes 集群，每个集群都有自己的 API Server、调度器和工作节点。用户提交训练任务 `train-42`，中心根据 GPU 配额和可用容量选中 B。此时只需把“请在指定命名空间创建这个 Job”交给 B。**中心选择集群，B 的 Kubernetes 调度器选择节点。** 中心可以完全不知道最终是哪台机器承载了训练 Pod。

下面是一种平台设计。图从 B 的 Agent 启动时画起，任务可能在这条连接建立几小时后才到来。

```mermaid
sequenceDiagram
    participant A as B 集群平台 Agent
    participant G as 中心 Gateway
    participant K as B 集群 API Server
    A->>G: 主动连接 443，完成 mTLS
    A->>G: 注册并打开 gRPC 双向流
    G-->>A: 下发 train-42
    A->>K: 在租户命名空间创建 Job
    K-->>A: 返回 Job UID
    A->>G: 上报 UID，随后上报运行状态
```

Gateway 维护连接，知道哪个已认证的 Agent 在哪条流上。Cluster Manager 保存集群的归属和注册状态。平台调度器选定 B 后，把任务和目标集群持久化，Gateway 再向 B 投递。这样即使有几百个集群，调度器也只需要查询集群状态，不必持有几百条 socket。双向流上的两端可以独立发送消息，因此控制面可以沿 Agent 建好的连接主动下发任务。[gRPC 双向流语义](https://grpc.io/docs/what-is-grpc/core-concepts/#bidirectional-streaming-rpc)

最容易出错的时刻在图的最后一行。假设本地 API Server 已经创建 Job，Agent 回传 UID 前网络断了。中心看到的是“还没收到回执”，再次投递有可能启动第二份训练。一个可行的约定是给命令分配稳定的 `command_id`，将它与目标集群、命名空间和期望规格绑定。本地使用确定性的 Job 名称，并在对象上记录命令标识。Agent 重连后先核对已有对象的标识、规格和 UID，再补报状态。对象被删除、同名对象属于另一条命令等情况，需要按持久化的执行记录处理。

因此，“收到指令”“Kubernetes 已创建 Job”“训练已完成”值得分别记录。心跳只更新会话健康状态。Gateway 切换副本时，Agent 可以退避重连，用上次确认的位置恢复投递；值班时也能分辨是集群离线、命令堆积，还是 Job 已经创建但迟迟没有调度成功。

## 一个拿着合法证书的 Agent，能替哪个租户做事？

假设 B 的 Agent 在注册时发来 `cluster_id=B`，Gateway 凭什么相信它？在这个设计中，Agent 先校验 Gateway 的证书链和服务名，Gateway 同时校验客户端证书，随后从已验证的工作负载身份查注册表。比如证书的 URI SAN 是 `spiffe://prod.example/dataplane/cluster-b/agent/01`，注册表将它绑定到集群 B 和对应租户。消息里自报的集群 ID 只能用于一致性校验。即使 B 的证书有效，用它订阅 A 的任务或修改 A 的状态也应被拒绝。[SPIFFE 工作负载身份](https://spiffe.io/docs/latest/spiffe-about/overview/)

同一个 Job 会经过三道独立的检查。

| 在哪里检查 | 对 `train-42` 具体检查什么 |
| --- | --- |
| 中心 Gateway 和任务服务 | 验证 Agent 身份，核对租户、目标集群和允许的操作。向 B 投递前也校验提交者有权使用 B 的资源。 |
| 数据面 Agent 和本地 API Server | Agent 校验命令类型、命名空间和允许的 Job 规格，用专用 ServiceAccount 调用本地 API。RBAC 限定资源、动词和命名空间，对特权容器等 Pod 规格的限制交给准入策略。 |
| 两侧的 Cilium 网络策略 | 对受 Cilium 管理的平台 Agent Pod，按需放行 DNS、Gateway 的 TCP 443、本地 API 端点以及实际用到的证书服务。Gateway 后端只接受预期入口的流量。站点使用负载均衡或 NAT 时，按策略生效位置实际可见的来源编写规则。 |

证书授权不了某一种 Job，这里的三、四层网络策略也读不出加密流里的租户字段。三处检查分别挡住身份冒用、越权操作和不必要的网络访问。部署验收时可以让 B 的合法证书请求 A 的任务，确认应用返回拒绝；再让一个未获放行的普通 Pod 尝试直连 Gateway 后端，确认策略确实生效。[Kubernetes RBAC](https://kubernetes.io/docs/reference/access-authn-authz/rbac/) · [Cilium 三层策略](https://docs.cilium.io/en/stable/security/policy/layer3/) · [Cilium 四层策略](https://docs.cilium.io/en/stable/security/policy/layer4/)

证书也得能换。起步时可用内部 CA 和 cert-manager 为各 Agent 签发独立、短期的客户端证书，只把私钥挂给对应的工作负载。Gateway 和 Agent 要能加载新凭据，并定期重建长连接，让轮换真正生效。停用 B 时，同时撤销注册授权、关闭已有会话并拒绝重连。集群多了，或有多个独立管理的信任域，再考虑用 SPIRE 自动签发 X.509-SVID，用 SPIFFE Federation 交换信任包。信任另一个域签发的证书之后，租户授权仍由平台决定。[cert-manager 证书生命周期](https://cert-manager.io/docs/usage/certificate/) · [SPIRE 的身份签发](https://spiffe.io/docs/latest/spire-about/spire-concepts/) · [SPIFFE Federation](https://spiffe.io/docs/latest/architecture/federation/readme/)

## 查看日志时，Konnectivity 接手了哪一跳？

现在 `train-42` 已在 B 运行。如果 B 是一个独立集群，平台可以给自己的 Agent 增加一个受授权的“读这个 Pod 的日志”操作，让它就近调用 B 的 `pods/log` API。只需要这几种业务操作时，自建 gRPC 协议就够了。**另一种拓扑出现在托管 Kubernetes 中：租户自己的 kube-apiserver 运行在管理侧，而租户的 worker 位于另一张网络。** 即使请求已经到达正确的 API Server，从那里到 kubelet 还差一次 TCP 建连，这正是 Konnectivity 的用途。[Kubernetes 控制面与节点通信](https://kubernetes.io/docs/concepts/architecture/control-plane-node-communication/)

以 Kubernetes v1.36.0 为例。假设训练 Pod 名为 `train-42-abc`，位于 `team-b` 命名空间，容器叫 `trainer`。执行 `kubectl logs -n team-b train-42-abc -c trainer` 后，请求经过三个步骤。

1. 租户 API Server 对 `pods/log` 做授权。`LogLocation` 从 Pod 的 `spec.nodeName` 找到 `worker-b`，按首选地址类型选 Node 地址，再取节点上报的 kubelet 端口。假设得到 `10.42.2.17:10250`，目标路径就是 `/containerLogs/team-b/train-42-abc/trainer`。[日志 URL 的构造](https://github.com/kubernetes/kubernetes/blob/v1.36.0/pkg/registry/core/pod/strategy.go#L605-L671) · [节点地址和端口的选择](https://github.com/kubernetes/kubernetes/blob/v1.36.0/pkg/kubelet/client/kubelet_client.go#L188-L218)
2. kubelet 客户端用 `egressselector.Cluster` 查拨号函数。若该出口配置为 Konnectivity，API Server 请 proxy-server 代拨目标地址。proxy-server 选一个已注册的代理 agent，通过它预先建立的双向流发送 `DIAL_REQ`。[kubelet 客户端的拨号入口](https://github.com/kubernetes/kubernetes/blob/v1.36.0/pkg/kubelet/client/kubelet_client.go#L89-L126)
3. 代理 agent 在数据面拨 `10.42.2.17:10250`。响应中的 `random` 对应这一次拨号。成功返回的 `connectID` 标识后续 `DATA` 属于哪条连接。API Server 在这条通道上向 kubelet 发起 HTTPS 请求，日志原路返回。目标地址可达、kubelet 服务证书可信，以及 kubelet 接受客户端身份，分别是这一步的条件。[Konnectivity 消息定义](https://github.com/kubernetes-sigs/apiserver-network-proxy/blob/v0.36.0/konnectivity-client/proto/client/client.proto) · [agent 侧的目标拨号](https://github.com/kubernetes-sigs/apiserver-network-proxy/blob/v0.36.0/pkg/agent/client.go#L375-L525)

自建集群常用的接法是给 kube-apiserver 配置 `--egress-selector-config-file`，将 `cluster` 出口指向同机的 proxy-server。在 Kubernetes v1.36.0，`GRPC` 前端要求双方挂载同一个 Unix 域套接字，`HTTPConnect` 前端还支持 TCP。另一个监听入口给数据面代理 agent 注册。两个入口的调用方不同，配防火墙和查证书时要分别看。[上游部署示例](https://kubernetes.io/docs/tasks/extend-kubernetes/setup-konnectivity/) · [egress selector 的拨号实现](https://github.com/kubernetes/kubernetes/blob/v1.36.0/staging/src/k8s.io/apiserver/pkg/server/egressselector/egress_selector.go#L315-L369)

两条路径现在有了一个具体区别。平台 Agent 收到 `train-42`，要判断谁能提交、是否已经执行、该回报什么状态。Konnectivity agent 收到的是 `10.42.2.17:10250`，要做的是建立连接、搬运字节、返回拨号错误。两者都由远端主动建连，适合复用的是这个连接方向。

## 生产场景：托管控制面怎样访问客户 VPC 里的工作节点？

在 Red Hat OpenShift Service on AWS 的托管控制面模式（ROSA with HCP）中，控制面位于 Red Hat 的 AWS 账户，worker 位于客户账户的 VPC，节点通过 AWS PrivateLink 与控制面通信。PrivateLink 让客户侧能通过私网抵达服务入口。接下来，控制面怎样利用这条可达路径读客户节点上的日志？HyperShift 的公开实现把双方的部署位置画得很清楚。[AWS 的 ROSA 架构说明](https://docs.aws.amazon.com/rosa/latest/userguide/rosa-architecture-models.html) · [HyperShift 跨 VPC 设计](https://github.com/openshift/hypershift/blob/183a8a90245eb66863b63f6d7cdb5340d7e24ab8/docs/content/reference/konnectivity.md#why-is-it-needed)

```mermaid
flowchart TB
    subgraph M["管理集群 · 租户控制面"]
        K["租户 kube-apiserver"] -->|"本机 HTTP CONNECT"| S["同一 Pod 内的 proxy-server"]
    end
    subgraph D["客户 VPC · 租户数据面"]
        A["kube-system 的代理 agent"] -->|"TCP 10250"| N["worker-b 的 kubelet"]
    end
    A -.->|"主动建立 mTLS 连接"| S
    S -->|"沿已有连接请求拨号"| A
```

在 HyperShift `release-4.20` 里，`konnectivity-server` 是租户 kube-apiserver 的 sidecar，通过本机 HTTP CONNECT 接收拨号。在客户集群的 `kube-system` 中，`konnectivity-agent` 作为 DaemonSet 运行，并登记 `default-route=true`。管理集群的租户命名空间里也有一组 agent，登记的是托管侧聚合 API 服务的具体地址。server 配置 `destHost,defaultRoute`，先找精确地址，找不到再选默认出口。因此，看到管理侧 agent 就绪，仍然要检查客户侧 DaemonSet，以及**实际选中的 agent 到目标 kubelet** 的路由。选中的 agent 可能在另一台 worker 上。[server 的协议和选路参数](https://github.com/openshift/hypershift/blob/183a8a90245eb66863b63f6d7cdb5340d7e24ab8/control-plane-operator/controllers/hostedcontrolplane/v2/assets/kube-apiserver/deployment.yaml#L124-L150) · [客户侧 agent 的注册参数](https://github.com/openshift/hypershift/blob/183a8a90245eb66863b63f6d7cdb5340d7e24ab8/control-plane-operator/hostedclusterconfigoperator/controllers/resources/konnectivity/reconcile.go#L122-L140)

这也解释了一个看似无关的故障。假设客户在自己的集群里运行镜像准入 webhook。创建训练 Pod 时，租户 API Server 还需要通过代理访问 webhook 后端。此时最后一跳是 webhook 的 HTTPS 服务。同一时刻，即使 kubelet 日志读得出来，webhook 回调仍可能遇到后端未就绪或证书不受信。若匹配的 webhook 配置 `failurePolicy: Fail`，这次 Pod 创建也会失败。[HyperShift 的数据面服务访问场景](https://github.com/openshift/hypershift/blob/183a8a90245eb66863b63f6d7cdb5340d7e24ab8/docs/content/reference/konnectivity.md#why-is-it-needed) · [准入 webhook 的失败策略](https://kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/#failure-policy)

## 已经有 Konnectivity，还需要 WireGuard 或 IPsec 吗？

拿一张网络需求单来判断。先问一句，**除了上面的管理消息和指定的代理请求，还有哪两个地址必须直接通信？** 如果答案里只有“B 的 Agent 到中心 Gateway 的 443”，部署 mTLS、双向流和网络策略就可以交付。给这对地址再套一层 WireGuard 会多一套密钥、封装和 MTU 要维护，对“谁能在 B 上创建 Job”这个问题没有帮助。

| 新出现的需求 | 对应的设计 |
| --- | --- |
| A 集群的推理 Pod 要按私网地址访问 B 集群的服务，并要求链路透明加密 | 先设计端点可达性、地址规划和策略。两侧均使用 Cilium 且需要跨集群网络时，可评估 ClusterMesh 配合原生 WireGuard。 |
| 两个机房或云 VPC 的多个子网要互访，网络团队已有 VPN 网关 | 可在边界用 IPsec 建站点到站点隧道，由 IKEv2 协商和更新安全关联。两端均可自主管理时，带明确路由的 WireGuard 网关也是选择。 |
| GPU worker 之间要跑 NCCL | 单独确认选用的网卡和传输。走 IB/RDMA、RoCE 或独立 VF 的路径需要单独评估覆盖范围、MTU 和性能，平台 Agent 连通并不能验证训练网络。 |

如果选了 Cilium WireGuard，Cilium agent 会生成节点密钥，并通过 `CiliumNode` 发布公钥，通常无需逐台维护 peer。按 Cilium 1.20.5 文档，默认覆盖的是不同节点间由 Cilium 管理的 Pod 流量。同节点流量、宿主机流量和控制面节点要按实际模式分别核对。启用 `encryption.nodeEncryption` 扩展节点流量覆盖时，带 `node-role.kubernetes.io/control-plane` 标签的节点默认有排除规则。对绕过常规 Pod 网络的 `hostNetwork` 流量，也要核对实际经过的接口。使用 VXLAN 或 Geneve 时还会叠加封装，需要按真实路径验证 MTU。[Cilium WireGuard 透明加密](https://docs.cilium.io/en/stable/security/network/encryption-wireguard/)

跨集群时，先确保各集群的 Pod CIDR 不重叠，节点的 InternalIP 之间已经可达。在这之上为 ClusterMesh 启用 WireGuard 时，所有参与集群都要启用 WireGuard，节点之间还要允许 UDP 51871。Cilium 网络策略则可以在没有 ClusterMesh、没有节点间 VPN 的管理方案中独立使用。[Cilium ClusterMesh 前提](https://docs.cilium.io/en/stable/network/clustermesh/setup/index.html#prerequisites) · [WireGuard 的 ClusterMesh 模式](https://docs.cilium.io/en/stable/security/network/encryption-wireguard/#cluster-mesh) · [IKEv2 协议](https://www.rfc-editor.org/rfc/rfc7296) · [前文《IPsec、IKEv2 与 WireGuard》](/2026/12/03/2026-12-03-ipsec-ikev2-wireguard-cluster-network/)

## 上线怎么验，出错怎么定位？

对于平台管理链路，我会先验四件事：B 的合法证书能注册并接到任务，无证书或使用非受信 CA 的客户端在 mTLS 握手阶段被拒绝，持有 B 合法证书的会话无法订阅 A，最后在 Job 创建后、回执前断开 Agent，确认重连后只找到一个匹配的 Job。监控也按这条顺序看握手失败、活跃会话与心跳、指令等待确认时间、Job 完成状态。仅用 `curl https://gateway` 收到一次响应，覆盖不了这些条件。

对于 Kubernetes 代理链路，我在本机用 **apiserver-network-proxy v0.36.0** 的真实 proxy-server、agent 和一个 HTTP 目标跑了四个上游集成用例。下面是这四个用例的复测命令，在上游仓库的 `v0.36.0` 标签下执行。

```bash
go test -mod=vendor ./tests -count=1 -v \
  -run '^(TestBasicProxy_GRPC|TestBasicProxy_HTTPCONN|TestProxyHandleDialError_GRPC|TestProxy_Agent_Disconnect_Persistent_Connection)$'
```

| 本机测试 | 结果 | 对排查有什么用 |
| --- | --- | --- |
| gRPC 前端、HTTP CONNECT 前端分别发请求 | 两种前端均读回 `hello` | 两种前端都能复用 agent 建立的后端通道。部署时 API Server 和 server 的模式要对齐。 |
| 保留 agent，先关闭目标的监听端口 | 客户端收到 `connection refused`。agent 和 server 的日志里出现相同 `dialID` | agent 已经收到了请求，也能返回错误。先查实际目标端口、监听与网络规则。 |
| 停止唯一的 agent，再用原客户端发请求 | 后端数归零，gRPC 和 HTTP CONNECT 的持久连接用例均失败 | 查该 server 实例的后端注册。新增可用 agent 后，请求需要重新建连。 |

测试使用 macOS 和 Go 1.26.10。原测试框架会选到超过 server 校验上限的端口，本机复测通过 Go `-overlay` 把测试监听端口限定在 24000–29999，并设置 `TMPDIR=/tmp`。目标 HTTP 服务验证的是代理传输，生产环境还需用真实租户身份读一次 Pod 日志，检查 kubelet 的 HTTPS 和授权。遇到 `No agent available` 时看具体 server 实例的 `konnectivity_network_proxy_server_ready_backends`，遇到 `x509` 时先从错误中的对端地址分清是连接 Gateway、proxy-server 还是 kubelet。[gRPC、HTTP CONNECT 和拨号失败用例](https://github.com/kubernetes-sigs/apiserver-network-proxy/blob/v0.36.0/tests/proxy_test.go) · [agent 断连用例](https://github.com/kubernetes-sigs/apiserver-network-proxy/blob/v0.36.0/tests/agent_disconnect_test.go#L35-L93)

回到用户的两个按钮。“提交任务”应当能追到命令 ID 和本地 Job UID，“查看日志”应当能追到租户 API Server 选中的节点地址、代理 agent 和拨号结果。只有当需求单上真的出现了“让这两个私网端点直接通信”，才轮到 WireGuard 或 IPsec 的选型。
