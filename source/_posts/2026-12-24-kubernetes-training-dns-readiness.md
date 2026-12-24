---
title: "两个训练 Pod 都在 Running，为什么查不到 rank 0？"
date: 2026-12-24 09:10:00
categories: AI Infra
tags: [Kubernetes, 分布式训练, DNS]
description: "两个训练进程要先找到彼此才能就绪，DNS 却要等它们就绪才公布地址。用 Kubernetes 和 CoreDNS 的真实代码做 18 次查询，拆开 Pod 创建、地址发布和训练建组这三步。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
mermaid: true
quizzes:
  peer:
    type: 理解检查 · 1 / 2
    question: 在 train-1 里查 peers，只得到 10.42.1.11。能确认 rank 0 的地址已经公布了吗？
    choices:
      - answer: 能，Service 已经返回了 IP
        explanation: 这个 IP 属于 train-1 自己。查整个 Service 时，能拿到一条记录并不能证明另一条也存在。
      - answer: 不能，还得查 train-0 的完整域名
        correct: true
        explanation: 查 train-0.peers.lab.svc.cluster.local. 并和 train-0 当前的 Pod IP 对照，才能验证训练程序要找的那个名字。
      - answer: 不能，需要先把两个 Pod 放在同一台机器
        explanation: 同一个集群域里的名字可以指向另一台节点上的 Pod。两台机器之间的网络是否可达要另做连接测试。
  create:
    type: 理解检查 · 2 / 2
    question: 发现服务已经提前公布地址，train-0 仍要等两人建组才就绪。新建的 StatefulSet 用默认顺序启动，只有 train-0，连第二个 Pod 对象都没有。先核对什么？
    choices:
      - answer: DNS 是否缓存了旧的查询失败
        explanation: 缓存会影响已经创建的 Pod 何时能被查到。它不负责创建第二个 Pod。
      - answer: 29500 端口是否需要换一个
        explanation: 改端口不会让 StatefulSet 控制器跳过等待前一个 Pod 就绪的条件。
      - answer: 控制器是否在等 train-0 就绪才创建 train-1
        correct: true
        explanation: 默认 OrderedReady 会等前一位就绪。两个人必须一起启动时，要让控制器能先把两个人都创建出来。
---

给两台机器各分配一张 GPU，启动同一个训练任务。十分钟过去了，第一步训练还没开始。看 Kubernetes 里的两个 Pod，状态都是 `Running`。

```text
NAME      READY   STATUS    RESTARTS
train-0   0/1     Running   0
train-1   0/1     Running   0
```

从 `train-1` 里查 `train-0` 的地址，DNS 回了 `NXDOMAIN`，意思是查不到这个名字。可打开 Kubernetes 的后端地址清单，`train-0` 的名字和 IP 明明都在。

**这里有个循环。训练程序要先找到同伴，组好队才会报告就绪。负责公布地址的服务却要等同伴就绪，才让 DNS 把地址告诉它。**

上面是一个示意故障。下面用两个固定的 IP，把 Kubernetes 生成地址清单、CoreDNS 回答查询这两步放到本地跑一遍。只改一个开关，看看同一个名字会得到什么答案。

<!-- more -->

## 谁在等谁

先把训练任务缩小到两个进程。每个 Pod 里跑一个进程，启动脚本给它们编号。这个编号叫 **rank**，`train-0` 是 0 号，`train-1` 是 1 号。两个人都知道要凑齐两人才能开工。

这里用 PyTorch 2.8 的静态配置。两个进程调用 `dist.init_process_group()`，从环境变量读取组员总数和集合地点。0 号负责提供一个让大家交换初始化信息的小服务 TCPStore。我们把 0 号的名字和端口填给两个进程。

```bash
# 两边相同，另外各自设置 RANK=0 或 RANK=1
export WORLD_SIZE=2
export MASTER_ADDR=train-0.peers.lab.svc.cluster.local
export MASTER_PORT=29500
```

为了让外部知道训练什么时候准备好，程序在建组函数返回后写一个文件。Kubernetes 定期检查文件是否存在，这个检查叫**就绪探针**。文件没出现，表里就还是 `0/1`。此时容器完全可以在运行，里面的进程正在等同伴。

这里的就绪条件是我们自己定的。换一个应用，探针可能只检查端口。这个区别会决定下面的循环能不能形成。

[PyTorch 的环境变量初始化方式](https://docs.pytorch.org/docs/2.8/distributed.html#environment-variable-initialization) · [Kubernetes 的 Pod 阶段和就绪条件](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/)

[之前的 Gloo 建组实验](/2026/12/07/2026-12-07-pytorch-gloo-store-and-peers/)里，大家已经连上了 TCPStore，后续两两连接仍可能失败。这次把时间再往前拨一步。1 号还没查到 0 号的 IP，连发往 0 号端口的第一个连接请求都没法发出去。

## 清单里明明有 IP，为什么 DNS 不给？

把 `train-0.peers.lab.svc.cluster.local` 从左往右拆开。`train-0` 是要找的同伴，`peers` 是这组同伴的服务名，`lab` 是命名空间，`svc.cluster.local` 是本例的集群服务域名后缀。

这里的 `peers` 是一个[无头服务（Headless Service）](https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/)。它不分配一个统一的虚拟 IP。查整个服务，可以拿到一组 Pod IP。把 `train-0` 写在最前面，就可以单独找 0 号。建组要求大家去同一个地点，所以这里要查后一个名字。

[上篇集群运维入门](/2026/12/23/2026-12-23-linux-kubernetes-cluster-ops/)里，我们查过 **EndpointSlice**。这是 Kubernetes 保存服务后端地址和状态的清单，一组后端可以分成多份。CoreDNS 读取这些清单，回答名字对应哪个 IPv4 地址，这种查询叫 A 记录查询。现在再往下追一步，看清单里的一个字段怎样改变查询结果。

我们拿同一份 Pod 状态做两组实验。A 组用默认值，B 组只打开 `peers` 上的 `publishNotReadyAddresses`。这个长名字的意思是「也公布尚未就绪的地址」。

```mermaid
%%{init: {"flowchart":{"nodeSpacing":20,"rankSpacing":36,"padding":9}}}%%
flowchart TD
    P["train-0 已分到 IP<br/>10.42.0.10"] --> E["写入清单<br/>Pod 尚未就绪"]
    E -->|A · 默认| A["ready = false"]
    E -->|B · 提前公布| B["ready = true"]
    A --> X["跳过此项<br/>NXDOMAIN"]
    B --> Y["保留此项<br/>10.42.0.10"]
```

| 0 号实测 | A · 默认关闭 | B · 打开 |
| --- | --- | --- |
| Pod 自己报告就绪了吗 | 否 | 否 |
| 清单里的名字 | train-0 | train-0 |
| 清单里的 IP | 10.42.0.10 | 10.42.0.10 |
| 端点的 `serving` | false | false |
| 端点的 `ready` | false | true |
| 查 0 号的 A 记录 | NXDOMAIN | 10.42.0.10 |

最容易误读的是 B 列。**Pod 还是没就绪，地址已经能查到了。** 两个看起来都表示「准备好了」的字段，为什么不一样？

在 Kubernetes 1.34.1 自带的控制器里，`serving` 取自 Pod 的就绪状态。对这里没有进入删除流程的 Pod，默认会把这个值也写给 `ready`。一旦服务要求提前公布地址，控制器就把这个服务下的端点标为 `ready=true`，保留原来的 `serving`。

接下来，CoreDNS 1.13.1 的 Kubernetes 插件读取清单时，会跳过明确标记为 `ready=false` 的项，再从留下的地址中匹配主机名。A 组里连候选地址都没有，B 组里才有机会匹配到 `train-0`。

这一步可以对照 [Kubernetes 写入两个条件的代码](https://github.com/kubernetes/kubernetes/blob/v1.34.1/staging/src/k8s.io/endpointslice/utils.go#L37-L69)、[CoreDNS 过滤端点](https://github.com/coredns/coredns/blob/v1.13.1/plugin/kubernetes/object/endpoint.go#L85-L98)和[匹配主机名的代码](https://github.com/coredns/coredns/blob/v1.13.1/plugin/kubernetes/kubernetes.go#L487-L505)。

## 让同伴先找到彼此，什么时候才能接流量？

给这次训练单独建一个用于发现同伴的 Service。假设 `lab` 里只有这两个 Pod 带 `app: train` 标签，实际平台上要用能区分每次作业的标签，避免选中隔壁的训练任务。

```yaml
apiVersion: v1
kind: Service
metadata:
  name: peers
  namespace: lab
spec:
  clusterIP: None
  publishNotReadyAddresses: true
  selector:
    app: train
  ports:
    - name: store
      port: 29500
      targetPort: 29500
```

提前公布地址去掉了循环里的一条等待关系。假设节点间网络正常，1 号查到地址后立刻发起连接，0 号却晚了一步才启动 TCPStore。第一次连接仍会失败。

```mermaid
%%{init: {"sequence":{"width":96,"actorMargin":68,"diagramMarginX":6}}}%%
sequenceDiagram
    participant B as train-1
    participant A as train-0
    Note over B,A: 已查到 0 号的 10.42.0.10
    B->>A: 连接 29500
    A-->>B: 还没监听，拒绝连接
    Note over B,A: 0 号启动 TCPStore
    B->>A: 稍后重试
    A-->>B: 连接成功
    Note over B,A: 建组完成，各自写就绪文件
```

第一次连接被拒绝时，DNS 已经完成了工作。给启动过程留出有限的重试时间，分别记录最后一次解析结果和连接错误。若查不到名字的时间持续很长，还要检查集群 DNS 或本地解析器是否暂时记住了之前的失败。这叫[负缓存](https://coredns.io/plugins/cache/)，有效期取决于部署配置。

**只在同伴发现服务上提前公布地址。** 如果另有一个 Service 把用户请求送给已就绪的进程，就保留它原来的就绪筛选。两个 Service 可以选中同一批 Pod，各有自己的端点清单。

## 为什么有时连第二个 Pod 都没有？

前面有个前提，控制器已经把两个人都创建出来了。这里用 StatefulSet 给每个 Pod 分配稳定的编号和主机名。开头的例子在创建时就允许并行启动，相关配置只有下面几行。

```yaml
# StatefulSet 节选，名称为 train，位于 lab
spec:
  replicas: 2
  serviceName: peers
  podManagementPolicy: Parallel
  # 省略 selector 和 template
```

保留刚才那个提前公布地址的 Service，只把新任务的创建策略换回默认的 `OrderedReady`。这次 0 号有 IP，名字也能查到，可 1 号迟迟没有出现。

```mermaid
%%{init: {"flowchart":{"nodeSpacing":16,"rankSpacing":34,"padding":8}}}%%
flowchart TD
    A["先创建 train-0"] --> B{"何时创建 1 号？"}
    B -->|OrderedReady| C["等 0 号就绪"]
    C --> D["0 号等 1 号"]
    D --> E["1 号尚未创建"]
    E --> C
    B -->|Parallel| F["不等 0 号就绪"]
    F --> G["创建 1 号"]
```

两个开关各管一步。`Parallel` 允许控制器先创建第二个 Pod，至于它能否拿到 GPU，还要看调度。`publishNotReadyAddresses` 允许公布已经存在的地址，凭空变不出一个 Pod。

可以对照 [StatefulSet 的两种创建策略](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/#pod-management-policies)和 [StatefulSet 控制器的等待条件](https://github.com/kubernetes/kubernetes/blob/v1.34.1/pkg/controller/statefulset/stateful_set_control.go#L418-L435)。Kubernetes 1.34.1 [限制原地修改创建策略](https://github.com/kubernetes/kubernetes/blob/v1.34.1/pkg/apis/apps/validation/validation.go#L238-L269)。先在新任务上验证，已有任务要单独规划重建和数据保留。

## 查到一个 IP，怎样确认找对了人？

再做几次查询。这次把两个 Pod 的名字和整个服务名都查一遍。表中三列分别查询 0 号、1 号和服务的完整域名。用 IP 尾号简写结果，`.10` 代表 `10.42.0.10`，`.11` 代表 `10.42.1.11`。空表示本次返回 `NXDOMAIN`。

| 实验条件 | 0 号 | 1 号 | peers |
| --- | --- | --- | --- |
| A · 均未就绪，默认 | 空 | 空 | 空 |
| B · 均未就绪，提前发布 | .10 | .11 | .10 和 .11 |
| C · 仅 1 号就绪，默认 | 空 | .11 | .11 |
| D · 在 B 中改错子域 | 空 | 空 | .10 和 .11 |
| E · 从 B 中移除 1 号 | .10 | 空 | .10 |
| F · 均已就绪，默认 | .10 | .11 | .10 和 .11 |

C 组很容易让人提前结束排查。站在 1 号里查 `peers`，确实拿到了一个 IP，仔细一看，**那就是自己**。

D 组更隐蔽。两个人都在，查服务名也有两个 IP，可点名找谁都找不到。实验里把 Pod 的 `subdomain` 从 `peers` 改成了 `wrong`，标签仍然匹配。控制器照样写入 IP，却没有把 `train-0` 和 `train-1` 写进端点的 `hostname` 字段。

正常情况下，StatefulSet 把自己的 `serviceName` [写入 Pod 的子域](https://github.com/kubernetes/kubernetes/blob/v1.34.1/pkg/controller/statefulset/stateful_set_utils.go#L437-L442)。同一命名空间里，Pod 有主机名且子域与 Service 名相同，控制器才[把主机名放进清单](https://github.com/kubernetes/kubernetes/blob/v1.34.1/staging/src/k8s.io/endpointslice/util/controller_utils.go#L116-L118)。这里采用 [CoreDNS 默认的端点命名方式](https://coredns.io/plugins/kubernetes/)，未开启用 Pod 名兜底的 `endpoint_pod_names`。

### 这 18 次查询实际跑了什么？

上表是六组独立输入的实测结果。为了单独观察某个条件，C 组直接给定了只有 1 号就绪的状态。E 组直接只传入一个 Pod。这些快照不代表一次训练会按 A 到 F 依次运行。

本地使用 Go 1.25.8。我把已经按标签选好的 Pod 交给 `k8s.io/endpointslice v0.34.1` 的协调器生成清单，用内存里的模拟 Kubernetes 客户端接住结果。接着把清单传给 CoreDNS 1.13.1 的 Kubernetes 插件，调用它的 `ServeDNS` 处理每组的三次 A 记录查询。程序逐项检查了全部 18 个回答。

测试代码和依赖清单分别是 [main.go](/examples/train-dns/main.go)、[go.mod](/examples/train-dns/go.mod) 和 [go.sum](/examples/train-dns/go.sum)。第一次运行需要下载依赖。

```bash
mkdir train-dns && cd train-dns
for f in main.go go.mod go.sum; do
  curl -fsSLO "https://roger-lv.github.io/examples/train-dns/$f"
done
go run -mod=readonly .
```

测试使用 `cluster.local` 域，插件直接回答查询，没有把找不到的名字[转交给其他插件](https://github.com/coredns/coredns/blob/v1.13.1/plugin/kubernetes/handler.go#L65-L74)。我用内存索引模拟已同步的集群数据，没有启动真实集群、探针或训练进程，也没测网络传播和缓存时间。前面的启动顺序图是依据各组件行为画的示意。

## 回到现场，按什么顺序查？

先确认人齐了没有，再看 0 号在清单里叫什么。下面的命令都在读状态。

```bash
kubectl -n lab get pods -l app=train -o wide
kubectl -n lab get sts train -o yaml
kubectl -n lab get svc peers -o yaml
kubectl -n lab get endpointslices \
  -l kubernetes.io/service-name=peers -o yaml
```

只有 0 号时，先区分 1 号还没创建，还是已经创建却在 `Pending` 等资源。两人都有 IP 时，找到 `addresses` 含 0 号当前 IP 的那一项，在**同一项**里核对 `hostname`、`conditions.ready` 和 `conditions.serving`。

接着从发起连接的 1 号查完整名字。下面假设容器有 `dig` 和 `nc`，集群域名是 `cluster.local`。查询末尾的点表示域名已经写全，`+comments` 能保留失败时的返回码。

```bash
kubectl -n lab exec train-1 -- dig +noall +comments +answer \
  train-0.peers.lab.svc.cluster.local. A
```

拿到 0 号当前的 IP 后，再单独验证这个 IP 的端口。示例里的 IP 要换成现场的值。

```bash
kubectl -n lab exec train-1 -- nc -vz -w 2 10.42.0.10 29500
```

解析成功，连接却失败，就去查监听地址、端口和两台机器之间的网络策略。端口能连也只说明 TCP 握手能完成。最终验收时，让两边各自在建组返回后打印 rank，再把 0 号的数字 1 和 1 号的数字 2 交给一次求和通信（AllReduce）。**两边都拿到 3**，才验证了这次训练所需的一次实际通信。

## 两道自测

{% self_check peer %}

{% self_check create %}
