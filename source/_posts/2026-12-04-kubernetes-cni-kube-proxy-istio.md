---
title: "谁把请求送到了支付 Pod？分清 CNI、kube-proxy 和 Istio"
date: 2026-12-04 11:36:00
categories: Kubernetes
tags: [Kubernetes, CNI, Istio, Cilium]
description: "跟着订单服务访问支付服务，分别看 Pod 怎样接入网络、ClusterIP 怎样选中后端，以及启用 Istio Sidecar 后谁来执行 90/10 灰度。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
---

订单服务向 `http://payment.default.svc:80` 发起一次请求。支付服务有三个副本，刚上线的 v2 只有一个。我们希望先给 v2 送 10% 的请求。这里有三个不同的问题。

| 问题 | 看哪里 |
| --- | --- |
| 新建的支付 Pod 怎样获得 IP，让另一台节点上的订单 Pod 可以连过来？ | 容器运行时通过 **CNI** 配置 Pod 网络，集群网络实现负责节点间可达。 |
| 应用只知道一个稳定的 Service 地址，建立连接时谁来挑后端？ | 普通 ClusterIP 路径上，**kube-proxy** 根据 Service 和 EndpointSlice 配置节点转发规则。 |
| 一个新版本副本怎样接到约 10% 的 HTTP 请求？怎样验证调用方身份？ | **Istio** 将灰度路由和身份策略下发给网格数据面，由代理执行。 |

先看普通 Kubernetes 怎样把这次调用送到支付 Pod，再给同一对服务接入 Istio。对照两条路径，就能看出后端究竟在哪里被选中。

<!-- more -->

## 订单请求发出之前，支付 Pod 已经有了地址

假设订单 Pod 在节点 A，支付 v2 在节点 B，监听 `10.244.2.10:8080`。这个地址在支付 Pod 创建时就要准备好。容器运行时先给这个 Pod 准备独立的网络环境，再按 **CNI（Container Network Interface，容器网络接口）** 这套规范调用节点上的网络插件。以常见的虚拟网线对（veth）为例，插件创建接口，可把选取可用 IP 的工作交给地址管理插件（IPAM），然后配置路由。Pod 删除时，运行时通过 CNI 的 `DEL` 操作清理这次接入占用的资源。[CNI 接口规范](https://www.cni.dev/docs/spec/)

节点 A 怎样到达 `10.244.2.10`，取决于集群采用的网络实现。Calico 可以为 Pod 网段配置路由，也支持 IP-in-IP 或 VXLAN 封装；Flannel 的 VXLAN 后端把跨节点流量封装起来；Cilium 使用 eBPF，还可以单独启用 Service 负载均衡。CNI 规范约定了运行时怎样调用插件。请求到来时，数据包沿着已经配置好的接口和数据面转发，发送一个包无需重新执行一遍 CNI 插件。[Calico 封装方式](https://docs.tigera.io/calico/latest/networking/configuring/vxlan-ipip) · [Flannel 项目文档](https://github.com/flannel-io/flannel) · [Cilium Service 负载均衡](https://docs.cilium.io/en/stable/network/kubernetes/kubeproxy-free/)

## 一个 ClusterIP，怎样找到三个支付副本？

支付 Pod 重建后，IP 可能会变，订单应用却需要一个稳定的地址。Kubernetes 为此提供了 **Service**。假设三个支付 Pod 都有标签 `app: payment`，其中两个标记为 v1，一个标记为 v2。下面的 Service 同时选中这三个副本，把客户端使用的 80 端口映射到应用监听的 8080。

```yaml
apiVersion: v1
kind: Service
metadata:
  name: payment
  namespace: default
spec:
  selector:
    app: payment
  ports:
    - name: http
      port: 80
      targetPort: 8080
```

假设 Kubernetes 为这个普通 ClusterIP Service 分配了 `10.96.0.100`。订单应用解析服务名得到这个虚拟 IP。EndpointSlice 控制器根据选择器维护后端地址、端口和就绪条件；各节点上的 kube-proxy 监听 Service 和 EndpointSlice 的变化，再更新本机规则。下面只画 Linux iptables 模式，假设三个后端都已就绪，本次新连接选中了节点 B 上的 v2。[Kubernetes Service DNS](https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/) · [EndpointSlice](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/) · [Kubernetes 虚拟 IP 与 Service 代理](https://kubernetes.io/docs/reference/networking/virtual-ips/)

```mermaid
flowchart TD
    S["Service 与 EndpointSlice"] -.-> K["kube-proxy 监听变化"]
    K -.->|"配置规则"| R["节点 A 的内核转发规则"]
    A["订单 Pod 连接 10.96.0.100:80"] --> R
    R -->|"本次连接的目的地址改为 10.244.2.10:8080"| N["跨节点 Pod 网络"]
    N --> P["节点 B 的支付 v2"]
```

虚线是配置变化，实线是业务连接。kube-proxy 提前写好规则，Linux 内核在新连接建立时完成后端选择和目的地址转换（DNAT），连接跟踪让后续数据包沿用这一映射。如果订单客户端在这个 TCP 连接上连续发送十次 HTTP 请求，这十次都可以抵达同一个副本。**副本数、连接数、HTTP 请求数，是三种不同的计量口径。** [Kubernetes iptables 转发机制](https://kubernetes.io/docs/reference/networking/virtual-ips/#proxy-mode-iptables)

在 Linux 节点上，也可能见到 nftables 模式，旧集群还可能使用 IPVS（自 Kubernetes 1.35 起标记为弃用）。如果集群启用了 Cilium 的 kube-proxy replacement，节点则由 Cilium 的 eBPF 数据面实现 Service 转发。排查前先确认这台集群究竟使用哪套实现。[Kubernetes 代理模式](https://kubernetes.io/docs/reference/networking/virtual-ips/) · [Cilium kube-proxy replacement](https://docs.cilium.io/en/stable/network/kubernetes/kubeproxy-free/)

## 加入 Istio，谁来执行 90/10 灰度？

订单应用仍然访问相同的主机名和端口。现在给两边的 Pod 都注入 Envoy Sidecar，支付端口声明为 HTTP，订单出站流量由代理接管。在这个例子里，用 DestinationRule 按版本标签定义 v1、v2 两个子集，再用 VirtualService 把权重设为 90 和 10。istiod 把路由和可用端点下发给代理；源端 Envoy 收到 HTTP 请求，先按权重选子集，再从该子集选具体端点。10% 描述的是许多次请求的预期分布，任意十次请求里 v2 都可能多于或少于一次。[Istio 灰度分流示例](https://istio.io/latest/docs/tasks/traffic-management/traffic-shifting/) · [Istio 流量路由](https://istio.io/latest/docs/ops/configuration/traffic-management/traffic-routing/)

```mermaid
flowchart TD
    C["istiod 下发子集、权重与端点"] -.-> E
    O["订单应用访问 payment:80"] --> E["订单 Pod 的 Envoy"]
    E -->|"权重 90"| V1["从 v1 端点中选一个"]
    E -->|"权重 10"| V2["选中 v2 端点 10.244.2.10:8080"]
    V1 --> P1["经 Pod 网络到达所选 v1 的 Envoy"]
    V2 --> P2["经 Pod 网络到达 v2 的 Envoy"]
    P1 --> A1["支付 v1 应用"]
    P2 --> A2["支付 v2 应用"]
```

对照第一张图，第二张图里少了一次选择。源端 Envoy 已经拿到具体 Pod IP，发出的上游连接直接以该端点为目的地址，途中无需再由支付 Service 的 ClusterIP 规则重选一次。跨节点可达仍然依赖底层 Pod 网络。这也是为什么只看应用里写的 URL，还不足以画出数据包的实际路径。[Istio Sidecar 路由机制](https://istio.io/latest/docs/ops/configuration/traffic-management/traffic-routing/)

代理还能用 mTLS 加密连接并验证对端工作负载身份，按照授权策略决定订单服务能否访问支付服务，记录请求耗时和响应码。超时、重试、连接池限制和异常端点摘除也在这一层配置。对支付这类有副作用的接口，一旦打开重试，就要考虑“对端已经扣款，但响应丢失”这种情况。代理可以重新发送请求，业务还需要用幂等键等机制识别同一笔支付。[Istio 架构](https://istio.io/latest/docs/ops/deployment/architecture/) · [Istio 流量管理](https://istio.io/latest/docs/concepts/traffic-management/)

### 为什么装了主 CNI，还会看到 istio-cni？

在 Sidecar 模式下，两者在 Pod 创建期间先后工作。主 CNI 配好接口和地址，链式执行的 Istio CNI 再为需要接管的工作负载配置流量重定向。原本需要在每个工作负载中运行的 `istio-init` 可以省去，相应的网络配置权限集中在节点上的 Istio CNI 组件。真正处理后续 HTTP 请求的是 Envoy。[Istio CNI 节点代理](https://istio.io/latest/docs/setup/additional-setup/cni/)

如果集群采用 Ambient 模式，第二张图里的代理位置也会变化。每个节点上的 ztunnel 处理四层安全通信，需要 HTTP 路由等七层能力时，再给目标服务配置 waypoint。看见业务 Pod 只有一个应用容器，仍然有可能已经接入网格。[Istio Ambient 数据面](https://istio.io/latest/docs/ambient/architecture/data-plane/)

## 推理服务上线时，该从哪一层查？

把支付 v2 换成新模型版本，前面的区分就能直接用来排查上线问题。下面三种现象各自给出了不同的起点。

| 看到的现象 | 先验证什么 |
| --- | --- |
| 从另一节点连某个新副本的 Pod IP 和目标端口超时 | 先确认进程在目标地址和端口监听，再查 Pod 地址、网络策略和跨节点路由。测试时记下源 Pod 是否接入网格，直接访问 Pod IP 也可能被代理拦截。 |
| 直连后端可达，访问普通 ClusterIP 失败 | 对照 Service 的端口、选择器和 EndpointSlice 的地址、就绪条件；确认请求走的是节点 Service 规则、eBPF，还是网格端点路由。 |
| 新旧副本都健康，发送大量 HTTP 请求却始终只命中旧版本 | 在 Sidecar 示例里，从源端 Envoy 的实际路由查起，看命中的主机名、v2 子集权重和可用端点，再按版本核对请求计数。 |

例如，要区分“新模型没被选进 Service”和“它已在后端列表里，但订单代理没把流量发给它”，可以先对照下面两处。把示例中的 `order-abc` 换成实际接入 Sidecar 的源端 Pod 名。

```bash
kubectl -n default get svc payment -o yaml
kubectl -n default get endpointslice -l kubernetes.io/service-name=payment -o yaml
istioctl proxy-config endpoints order-abc.default --cluster 'outbound|80|v2|payment.default.svc.cluster.local'
```

前两条看到 Kubernetes 声明的服务和端点，最后一条看到源端 Envoy 收到的 v2 端点。若集群 DNS 域自定义过，把 `cluster.local` 换成实际域名。[Istio 代理诊断命令](https://istio.io/latest/docs/ops/diagnostic-tools/proxy-cmd/)

如果北京、上海各有一个推理集群，Karmada 的放置策略可以决定两个集群各部署哪些工作负载；控制面读取某台节点的容器日志时，又可能通过 Konnectivity 连接 kubelet。单个预测请求则要回到本文的三个问题：**目标 Pod 能否到达，谁选中了这个后端，哪一层决定新模型应分到多少请求？** 这三件事查清楚，一张架构图上的每个组件就都有了明确的位置。[站内延伸阅读：从任务下发到 Konnectivity 隧道](/2026/12/04/2026-12-04-kubernetes-konnectivity/)
