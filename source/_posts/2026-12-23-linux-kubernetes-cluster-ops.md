---
title: "Linux 与 Kubernetes 集群运维入门"
date: 2026-12-23 10:49:30
categories: Kubernetes
tags: [Linux, Kubernetes, GPU, 故障排查]
description: "Pod 刚重启、服务访问超时，或 8 张 GPU 同时停下时，第一条命令该在哪儿跑？从管理机、节点和 Pod 三个位置读懂输出，附值班速查表和 6 字节文件实验。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
ops_index: true
---
# Linux 与 Kubernetes 集群运维入门

**从故障现象选命令，读懂输出，再决定下一步。** 适用于 Linux 节点、Kubernetes 工作负载和 NVIDIA GPU 训练集群。整理于 2026-12-23。

## 值班时先翻这一页

| 你遇到的问题 | 在哪里先查 | 第一条命令 | 重点看什么 | 章节 |
| --- | --- | --- | --- | --- |
| 一个服务还是一台机器出了问题 | 管理机 | `kubectl get pods -n demo -o wide` | 异常副本是否集中在同一个 NODE | 1 |
| Pod 迟迟起不来 | 管理机 | `kubectl describe pod api-0 -n demo` | Node、Events、挂载、拉镜像、调度 | 1 |
| Pod 刚才崩过，现在又正常了 | 管理机 | `kubectl logs -n demo api-0 -c api -p --tail=100` | 上一轮容器退出前最后几行 | 1 |
| 从另一个 Pod 访问超时 | 调用方 Pod | `curl -v --connect-timeout 3 --max-time 5 http://api:80/healthz` | 在解析、连接还是等待响应时卡住 | 2 |
| 应用声称在监听 8080 | 服务端 Pod | `ss -lntp 'sport = :8080'` | 实际绑定的是回环地址还是 Pod 可达地址 | 2 |
| 机器突然变慢 | 节点 | `vmstat 1 6` | 运行队列、阻塞任务、换页、CPU 空闲 | 3 |
| 哪个进程吃资源 | 节点 | `pidstat -u -r -d 1 5` | 同一时段的 CPU、常驻内存与读写速率 | 3 |
| 报磁盘满、写不进文件 | 报错的容器或节点 | `df -hT /data` 和 `df -i /data` | 字节和 inode 哪个用尽了 | 4 |
| 数据集读得慢 | 任务所在容器 | `findmnt -T /data` | 本地盘、网络文件系统还是 FUSE | 4 |
| Node 变成 NotReady | 管理机 | `kubectl describe node gpu-01` | Ready、压力条件、时间与事件 | 5 |
| 镜像或容器状态不对 | 目标节点 | `sudo crictl ps -a` | 容器所属 Pod、退出状态、尝试次数 | 5 |
| 训练卡住，显存没释放 | GPU 节点 | `nvidia-smi dmon -s u -d 1 -c 10` | 多张卡的计算活动是否同时下降 | 6 |
| 想亲手验证文件删除后还占空间 | 个人电脑 | 用 Python 和 `lsof` 做一个 6 字节实验 | 文件名、链接数和打开的 FD | 7 |

### 先分清三个执行位置

- **管理机**可以是配置好 kubeconfig 的 Mac 或跳板机。`kubectl` 通过 API Server 查询集群。这里运行 `top` 看到的是管理机自己。
- **节点**是 Pod 所在的 Linux 主机。登录有权限访问的目标节点后，才能直接查看它的系统服务、内核、块设备和容器运行时。
- **Pod 内**适合验证应用实际看到的文件、网络和 DNS。普通 Pod 里的容器共享网络命名空间和端口，进程列表却不一定共享。应用容器里的 `127.0.0.1` 指向这个 Pod。`hostNetwork: true` 的 Pod 使用宿主机网络。

下面统一使用示例命名空间 `demo`、调用方 `web-0`、服务端 `api-0`、容器 `web` 和 `api`、节点 `gpu-01`。Service 是服务在集群内的稳定入口。这里的 `api` Service 使用端口 80，后端应用监听 8080。请先通过 `get` 确认真实名称。示意输出是为了练习判断，来自本地实验的结果会特别标明。

**执行命令前，先确认集群、主机、时间和时区。**默认从查询入手。`kubectl exec` 会在容器里启动进程，`curl` 会发出请求，只对自己有权测试的健康检查路径使用。大目录扫描可能给存储带来负载。日志和命令行可能带有令牌、地址和用户数据，分享前先脱敏。

**读命令时先拆开看。** 以 `kubectl get pods -n demo -o wide` 为例，`kubectl` 是工具，`get` 是动作，`pods` 是对象，`-n demo` 选范围，`-o wide` 调整输出。Linux 命令中的 `|` 把左边的输出交给右边继续处理。例如 `grep` 筛选行，`sort` 排序，`head -n 10` 只看前 10 行，`wc -l` 统计行数。不同工具的同一个短参数可能含义不同。

## 1. 从 Kubernetes 找到出问题的对象

### 1.1 日常巡检和发布检查

刚接触 Kubernetes 时，先记住四个对象。Node 是运行工作负载的节点，Pod 是一组一起运行的容器，Deployment 等控制器负责管理这些 Pod，Namespace 把集群中的资源按名称空间分组。

```bash
kubectl config current-context
kubectl get nodes -o wide
kubectl get pods -n demo -o wide
kubectl get deploy,sts,ds,job -n demo
kubectl events -n demo --types=Warning
kubectl top nodes
kubectl top pods -n demo --sort-by=memory
```

| 命令里的词 | 要解决的问题 | 如何读 |
| --- | --- | --- |
| `current-context` | 我连的是哪套集群 | 确认上下文名，尤其是测试和生产并存时 |
| `get nodes` | 有多少节点可用 | 看 STATUS、版本、内部 IP 和容器运行时 |
| `get pods` | 哪些实例异常 | `-n` 选命名空间，`-A` 查所有命名空间，需要相应权限。`-o wide` 补充 Pod IP 和节点 |
| `deploy,sts,ds,job` | 受影响的工作负载有哪些 | 分别是 Deployment、StatefulSet、DaemonSet 和 Job。看目标数与就绪数，Job 看完成数 |
| `events` | 集群管理组件最近报过什么 | Warning 是线索。事件会过期，同一类事件也可能被合并 |
| `top` | 哪些节点或 Pod 最近用量高 | `500m` CPU 约为半个逻辑 CPU，`1024Mi` 等于 1 GiB。依赖资源指标 API，通常由 Metrics Server 提供 |

如果客户端没有 `kubectl events`，可用 `kubectl get events -n demo --sort-by=.metadata.creationTimestamp`。它按事件对象的创建时间排序，重复事件的最后发生时间需要单独看。

假设你看到下面的输出，省略了几列。

```text
NAME    READY   STATUS             RESTARTS   IP           NODE
api-0   0/1     CrashLoopBackOff   8          10.42.1.9    gpu-01
api-1   1/1     Running            0          10.42.2.8    gpu-02
web-0   1/1     Running            0          10.42.2.15   gpu-02
```

先查 `api-0` 的退出原因。仅有它异常，还不足以判断 `gpu-01` 故障。补一条命令，看看同一节点上其他业务是否同时异常。

```bash
kubectl get pods -A -o wide --field-selector spec.nodeName=gpu-01
```

如果多种无关应用同时在这一台机器报错，转到第 5 节。若同一版本在多台机器上同时失败，优先看发布时间、共享配置和下游依赖。

发布后可以用下面两条命令跟踪名为 `frontend` 的 Deployment。`--timeout` 限制本次等待时间，超时不会自动回滚。

```bash
kubectl rollout status deployment/frontend -n demo --timeout=60s
kubectl rollout history deployment/frontend -n demo
```

**怎样持续观察和核对镜像？** 发布时可以用 `kubectl get pods -n demo -o wide -w` 监听变更。用 Ctrl+C 停止观察。在 Linux 节点上，`watch -n 2 'ip -s link show dev eth0'` 每两秒重新执行一次命令，适合观察短时变化。

想确认一个 Pod 里有哪些业务容器和 sidecar，可以把对象里的容器名称与镜像逐行打印出来。

```bash
kubectl get pod api-0 -n demo -o jsonpath='{range .spec.containers[*]}{.name}{"\t"}{.image}{"\n"}{end}'
```

`range` 遍历常规容器，`.name` 和 `.image` 取出名称与声明的镜像。核对实际拉取的镜像标识时，再查 `kubectl describe pod` 中的 Image ID。同一个可变标签在不同时间可能指向不同镜像。

### 1.2 把状态、事件和应用日志对齐

```bash
kubectl describe pod api-0 -n demo
kubectl events -n demo --for pod/api-0
kubectl logs -n demo api-0 -c api --since=15m --tail=150 --timestamps
kubectl logs -n demo api-0 -c api --previous --tail=150 --timestamps
kubectl top pod api-0 -n demo --containers
```

- `describe` 先看 Node、State、Last State、Reason、Exit Code、Restart Count 和底部 Events。事件由调度器、kubelet 等组件报告。
- `logs` 读取容器的标准输出和标准错误。`-c` 指定容器，`--since` 限定时间，`--tail` 限定行数，`--timestamps` 加时间，`-f` 持续跟踪，按 Ctrl+C 停止跟踪。
- `--previous` 简写为 `-p`，读同一个 Pod 中这个容器上一次终止实例的日志。若 Pod 已重建、日志已轮转或没有上一次实例，去集中日志平台按时间和旧 Pod 身份查。
- `top pod --containers` 可以区分业务容器和 sidecar 的用量。它给的是近期采样，容器重启后的低值无法排除此前出现过峰值。

| 看到的现象 | 怎么理解 | 接下来查什么 |
| --- | --- | --- |
| `Pending`，Node 为空 | 可能还没调度成功 | Events 有无 `FailedScheduling`，看资源请求、污点容忍、亲和性、PVC |
| `Pending`，已经有 Node | 可能正在准备容器 | 看拉镜像、挂卷、创建 Pod 网络和初始化容器的事件 |
| `ImagePullBackOff` | 拉取失败，正在退避重试 | 从事件区分镜像名或标签错误、认证失败、网络超时 |
| `Running` 但 `0/1` | 容器在运行，还未就绪 | 查 readiness probe 的路径、端口、应用依赖与启动日志 |
| `CrashLoopBackOff` | 容器重复退出，系统延迟下一次启动 | 查 `Last State` 和 `logs -p`，也看启动或存活探针有没有失败 |
| `OOMKilled` | 发生过内存不足导致的终止 | 对照容器内存限制、节点内核日志和历史内存曲线。只有退出码 137 时，证据还不够 |
| 长时间 `Terminating` | 删除流程还没有完成 | 看删除时间、宽限期、preStop、finalizers、节点连接和卸卷事件，先保留现场 |

**为什么 Pod 只用了 240 MiB 还会被 OOM 杀掉？** 假设上一轮 `Reason: OOMKilled`，容器限制 2 GiB，当前 `kubectl top` 只有 240 MiB。两者可以同时成立。先对齐上一轮的结束时间，看当时容器和节点的用量，查内核 OOM 记录。直接提高限制可能掩盖内存持续增长的问题。

参考 [kubectl get](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_get/)、[watch](https://man7.org/linux/man-pages/man1/watch.1.html)、[kubectl 快速参考](https://kubernetes.io/zh-cn/docs/reference/kubectl/quick-reference/)、[Pod 生命周期](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/)、[kubectl logs](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_logs/)、[kubectl top](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_top/)、[资源请求和限制](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)。

## 2. 服务访问不通，怎么判断是哪一段有问题

### 2.1 把熟悉的 netstat 换成更常用的 Linux 工具

| 以前常用 | 现在可用 | 适合回答的问题 |
| --- | --- | --- |
| `netstat -lntp` | `sudo ss -lntp` | 当前网络命名空间里，哪个进程监听了哪个 TCP 端口 |
| `netstat -ant` | `ss -ant` | 当前有哪些 TCP 连接及状态 |
| `netstat -rn` | `ip route` | 默认网关和主要路由是什么 |
| `netstat -i` | `ip -s link` | 哪个网卡有错误或丢包计数 |
| `ip addr` | `ip -br addr` | 多网卡机器上，快速对照网卡名称、状态和 IP |

`ss -lntp` 中，`l` 只看监听，`n` 直接显示数字地址和端口，`t` 选 TCP，`p` 尝试显示进程。查 UDP 使用 `ss -lunp`。权限不足可能看不到其他用户进程的名称。`ss -s` 可先看连接总览，避免一次列出数万条记录。

### 2.2 怎样排查 web 请求 api 超时

假设是普通 IPv4 ClusterIP Service，无服务网格代理。先取得真实的 Service 端口和后端地址。以下命令均从管理机发起，`exec` 后面的命令在指定容器里执行。

**第一步，核对 Kubernetes 记录。**

```bash
kubectl get svc api -n demo -o wide
kubectl describe svc api -n demo
kubectl get pods -n demo --show-labels
kubectl get endpointslices -n demo -l kubernetes.io/service-name=api -o yaml
```

在 Service 上核对 selector、port、targetPort。在 EndpointSlice 中核对 `addresses`、`ports` 和每个后端的 `conditions.ready`。普通带 selector 的 Service 没有匹配地址时，先比对 selector 与 Pod 标签。有地址却未就绪时，查 Pod 的就绪状态和探针。特殊配置如 `publishNotReadyAddresses` 会影响判断。

**第二步，在真正发起调用的 web 容器里测试。**

```bash
kubectl exec -n demo web-0 -c web -- getent ahostsv4 api
kubectl exec -n demo web-0 -c web -- cat /etc/resolv.conf
kubectl exec -n demo web-0 -c web -- curl -v --connect-timeout 3 --max-time 5 http://api:80/healthz
```

- `--` 分隔 kubectl 参数与容器中要执行的命令。`getent` 走容器的系统名称解析配置，可能包含 `/etc/hosts`。诊断纯 DNS 时可另用 `nslookup api`，跨命名空间可试 `api.demo`。
- `curl -v` 展示连接过程和请求响应头。`--connect-timeout 3` 给连接阶段最多 3 秒，包括名称解析及必要的握手。`--max-time 5` 把整次操作限制在 5 秒内。先确认应用协议和健康检查路径，敏感请求不要直接粘贴详细输出。
- 工具不存在时，`executable file not found` 只能说明镜像缺工具。可用团队已有的诊断环境，留意诊断 Pod 的标签、网络策略和身份可能不同。

**第三步，从同一个调用方分别访问 Service IP 和某个就绪后端。** 假设查到 ClusterIP 是 `10.96.0.50`，就绪后端是 `10.42.2.8:8080`。这里沿用相同的 HTTP Host，避免虚拟主机影响结果。

```bash
kubectl exec -n demo web-0 -c web -- curl -sv --max-time 5 -H 'Host: api' http://10.96.0.50:80/healthz
kubectl exec -n demo web-0 -c web -- curl -sv --max-time 5 -H 'Host: api' http://10.42.2.8:8080/healthz
kubectl exec -n demo api-1 -c api -- ss -lntp 'sport = :8080'
```

这里 `api-1` 对应上面的 `10.42.2.8`。后端有多个时抽查不同节点上的实例。HTTPS 的 Host、SNI 和证书校验有关，不能照抄这组 HTTP 测法来判断证书是否正常。

| 观察结果 | 目前可以判断 | 下一步 |
| --- | --- | --- |
| `Could not resolve host`，用 Service IP 正常 | 名称解析路径可疑 | 查拼写、命名空间、搜索域和 DNS 服务。确认 curl 没走意外的代理 |
| `Connection refused` | 收到明确拒绝 | 对照监听地址、目标端口、后端是否存在，以及是否有主动拒绝规则 |
| 一直在 `Trying`，没有 `Connected` | 连接没有在时限内建立 | 查路由、网络策略、跨节点网络。超时本身定位不了具体丢包点 |
| 已显示 `Connected`，发出请求后等待超时 | TCP 已连上，尚未收到完整响应 | 查应用线程池、代理、数据库或下游超时 |
| HTTP 404、401、503 | 某个 HTTP 组件已经响应 | 分别优先核对路径、认证、后端可用性，同时确认响应由代理还是应用发出 |
| 后端直连正常，Service IP 失败 | 问题集中在服务访问路径或其他后端 | 先核对全部就绪后端和端口，再查流量策略、kube-proxy 或实际使用的 eBPF 实现 |

**先看监听结果中的本地地址。** 例如 `LISTEN 0 128 127.0.0.1:8080 0.0.0.0:*` 中的 `127.0.0.1:8080` 就是本地地址。程序只绑定了 IPv4 回环地址，同 Pod 的容器可通过 localhost 访问，普通的其他 Pod 无法直接通过 Pod IP 连到这个监听端口。若本地地址为 `0.0.0.0:8080`，表示监听本网络命名空间内全部本地 IPv4 地址。能否跨 Pod 通信还取决于网络策略和转发路径。

### 2.3 多网卡机器如何查路由和丢包

以下在要诊断的网络命名空间中执行。把 IP 换成已知的目标节点或后端 IP，把 `eth0` 换成真实网卡名。

```bash
ip -br addr
ip route get 10.42.2.8
ip -s link show dev eth0
ping -c 3 10.42.2.8
nc -vz -w 3 10.42.2.8 8080
```

- `ip route get` 让内核查一次路由。`via` 是下一跳，`dev` 是出口，`src` 是选择的源地址。直连时可能没有 `via`。路由查得到仅表示本机有转发决策。
- `ip -s link` 中 RX 是接收，TX 是发送。间隔 10 秒看两次 errors、dropped 增量，再和故障时刻对齐。节点物理网卡还可用 `ethtool eth0` 看链路、速率，`ethtool -S eth0` 看驱动计数。
- `ping` 测 ICMP，可能被禁用。ClusterIP 也不要求响应 ICMP。`nc` 示例采用 OpenBSD 版本，只尝试一次已知目标的 TCP 端口，不验证 HTTP 内容。不同版本参数略有差异。
- 网络流量较大时，可以用 `sar -n DEV,EDEV 1 5` 连续看网卡吞吐、错误和丢包速率。比较问题节点与相同业务的正常节点更有意义。

参考 [netstat](https://man7.org/linux/man-pages/man8/netstat.8.html)、[ss](https://man7.org/linux/man-pages/man8/ss.8.html)、[ip route](https://man7.org/linux/man-pages/man8/ip-route.8.html)、[网卡统计](https://docs.kernel.org/networking/statistics.html)、[curl](https://curl.se/docs/manpage.html)、[调试 Service](https://kubernetes.io/zh-cn/docs/tasks/debug/debug-application/debug-service/)、[EndpointSlice](https://kubernetes.io/zh-cn/docs/concepts/services-networking/endpoint-slices/)。

## 3. 节点变慢，先确定 CPU、内存还是 I/O

### 3.1 用几秒钟做第一轮判断

```bash
hostname
date -Is
uptime
lscpu
free -h
vmstat 1 6
```

`uptime` 末尾是 1、5、15 分钟平均负载。Linux 会把正在运行、等待 CPU 和处于不可中断睡眠的任务算进去。`lscpu` 用来确认逻辑 CPU 数和 NUMA 拓扑。容器还可能受到 CPU 配额限制。

`free -h` 先读 `available`，它估算不发生交换时还能为新应用提供多少内存。Linux 可能把空闲内存用于文件缓存，所以 `free` 很小是常见现象。

`vmstat 1 6` 每秒输出一次，共 6 次。第一行许多速率和 CPU 指标来自开机以来的平均值，进程和内存项是即时值。排查当下问题以接下来的 5 行为主。

| 列 | 含义 | 值得跟进的组合 |
| --- | --- | --- |
| `r` | 正在运行或排队等 CPU 的任务 | 长期明显超过可用 CPU 数，且 `id` 很低，查 CPU 消耗者 |
| `b` | 等待 I/O 完成而阻塞的任务 | 持续升高时查 D 状态、挂载和块设备延迟 |
| `us / sy / id` | 用户态、内核态、空闲 CPU 时间占比 | `us` 高看应用，`sy` 高再查系统调用、网络和内核活动 |
| `wa` | CPU 统计中的 I/O 等待时间占比 | 配合 `b` 和存储延迟看，不能直接当成磁盘利用率 |
| `si / so` | 每秒换入、换出的内存量 | 持续换页且 available 很低时查内存压力。没启用 swap 时两列可一直为 0 |

**为什么负载相同的两台机器，排查方向会不同？** 假设两台机器都有 16 个逻辑 CPU，最近一分钟 load 都在 30 左右。下面是多个采样周期中反复出现的数值，已省略无关列。

| 节点 | r | b | us | sy | id | wa | 下一条命令 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| A | 31 | 0 | 90 | 9 | 1 | 0 | `pidstat -u 1 5` 找 CPU 消耗者 |
| B | 2 | 27 | 5 | 4 | 43 | 48 | `ps` 查 D 状态，再用 `findmnt` 区分本地盘和远端挂载 |

两台机器的负载相似，处置方向完全不同。B 即使增加 CPU，也不一定能缩短等待。

### 3.2 从进程找到具体线程、父进程和文件

```bash
top
ps -eo pid,ppid,stat,pcpu,pmem,rss,comm --sort=-rss | head -n 11
pidstat -u -r -d 1 5
ps -eo pid,ppid,stat,wchan:28,comm | awk 'NR==1 || $3 ~ /^D/'
```

- `top` 中按大写 P 按 CPU 排序，大写 M 按内存排序，数字 1 切换每个逻辑 CPU，q 退出。常见默认模式下，多线程进程的 %CPU 可超过 100%。
- `ps` 是快照。示例中的 `-e` 选择全部进程，`-o` 指定列，`--sort=-rss` 按常驻内存从大到小排列。PID 是进程号，PPID 是父进程号，RSS 是常驻物理内存，单位通常为 KiB。共享页可能被多个进程重复统计。`ps` 的 CPU 百分比通常按进程生存期计算，短时突增优先用 `pidstat`。
- STAT 首字母 R 表示运行或可运行，S 是可中断睡眠，D 是不可中断睡眠，通常在等待 I/O，Z 是已经退出、等待父进程回收的僵尸进程。上面 `awk` 保留了表头和第三列以 D 开头的进程。`wchan` 是内核等待位置的线索，受权限和内核配置限制。
- `pidstat -u -r -d` 分别显示 CPU、内存和 I/O 活动。若已知道 PID，可以缩小采样范围。

假设已定位 PID 4321，下面每条各回答一个问题。

```bash
pidstat -p 4321 -u -r -d 1 5
top -H -p 4321
pstree -sp 4321
ls -l /proc/4321/fd | head
ls -1 /proc/4321/fd | wc -l
grep 'Max open files' /proc/4321/limits
cat /proc/4321/cgroup
```

`top -H` 能看到哪个线程繁忙。`pstree -sp` 沿父进程向上找启动者。`/proc/4321/fd` 的每个数字项对应一个打开的描述符，可能指向普通文件、socket 或 pipe。遇到 `Too many open files`，对照描述符数量趋势和目标进程自己的软限制。`ulimit -n` 只告诉你当前 Shell 的限制。

### 3.3 为什么节点很空，容器却很慢

使用 cgroup v2 的环境里，先用 `cat /proc/self/cgroup` 和 `findmnt -T /sys/fs/cgroup` 确认视图。只有确认以下目录对应目标容器时，才这样读。

```bash
cat /sys/fs/cgroup/cpu.max
cat /sys/fs/cgroup/cpu.stat
cat /sys/fs/cgroup/memory.current
cat /sys/fs/cgroup/memory.max
cat /sys/fs/cgroup/memory.events
```

`cpu.max` 若是 `50000 100000`，代表每 100 毫秒最多使用 50 毫秒 CPU 时间，合计相当于半个 CPU。对照相同时间内 `cpu.stat` 的 `nr_periods`、`nr_throttled` 和 `throttled_usec` 增量判断是否频繁受限。`memory.current` 和 `memory.max` 以字节为单位，`max` 表示本层没有设置该上限，祖先层级仍可能有限制。`memory.events` 的 `oom_kill` 增长说明该统计范围内发生过 OOM 杀进程事件，还需对照时间及内核日志。

在节点上直接读根 cgroup 会把范围扩大到整机。某些容器运行时、虚拟机沙箱或 cgroup v1 使用不同视图和文件名。

参考 [uptime](https://man7.org/linux/man-pages/man1/uptime.1.html)、[free](https://man7.org/linux/man-pages/man1/free.1.html)、[vmstat](https://man7.org/linux/man-pages/man8/vmstat.8.html)、[top](https://man7.org/linux/man-pages/man1/top.1.html)、[ps](https://man7.org/linux/man-pages/man1/ps.1.html)、[pidstat](https://man7.org/linux/man-pages/man1/pidstat.1.html)、[cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html)。

## 4. 磁盘满、目录占用和存储延迟要分开查

### 4.1 写文件报 No space left on device

在报错进程能看到的文件系统中查具体路径。如果应用写的是 `/data/checkpoints`，不要只查根目录。

```bash
findmnt -T /data/checkpoints -o TARGET,SOURCE,FSTYPE,OPTIONS
df -hT /data/checkpoints
df -i /data/checkpoints
lsblk -f
```

| 工具 | 统计对象 | 输出怎么看 |
| --- | --- | --- |
| `findmnt -T` | 包含这个路径的挂载 | TARGET 是挂载点，SOURCE 是来源，FSTYPE 是类型，OPTIONS 可检查 ro 或 rw |
| `df -hT` | 整个文件系统的空间 | 看 Avail、Use% 和 Mounted on。`-h` 以易读单位显示，`-T` 显示类型 |
| `df -i` | 文件系统的 inode | IFree 接近 0 时，即使还有字节空间，也可能无法创建新文件。某些远端文件系统的统计方式不同 |
| `lsblk -f` | 本机块设备、分区、文件系统 | 在节点上把磁盘设备和挂载对应起来。NFS、FUSE 等远端挂载可能没有对应的本地块设备 |

确认是本地 `/var` 所在文件系统后，可按目录向下找。只在确有必要且有权限的节点执行。

```bash
sudo du -xhd1 /var | sort -hr | head -n 12
sudo du -xhd1 /var/log | sort -hr | head -n 12
sudo lsof -nP +L1
```

`du` 从给定目录递归统计可见文件的磁盘占用。`-x` 限制在同一文件系统，`-h` 用易读单位，`-d1` 只展示一层汇总。它仍要遍历下层文件。在海量小文件目录或故障中的共享存储上，先查监控或配额，避免全目录遍历。

**如何解释 df 和 du 差几十 GiB？** 先确认比较的是同一挂载和相同范围，检查目录权限、被覆盖的挂载、快照等。然后看 `lsof +L1`。`-nP` 跳过主机名与端口服务名解析，`+L1` 筛选硬链接数小于 1 的打开文件。注意 PID、FD、DEVICE、NODE、SIZE/OFF 和 NLINK，同一个文件可能出现在多行。文件名删掉后，进程仍可通过 FD 访问文件。通常要等最后的打开引用释放，空间才可能回收。先确认持有者及服务支持的日志重开方式。

如果字节、inode 都充足，继续确认用户或项目配额、PVC 容量、容器可写层和应用实际写入路径。`Permission denied` 和 `Read-only file system` 分别优先查权限和只读挂载。

### 4.2 磁盘有剩余空间，为什么训练还在等数据

```bash
iostat -xz -y 1 5
pidstat -d 1 5
cat /proc/pressure/io
```

- `iostat` 按块设备采样。`-x` 看扩展列，`-z` 忽略当前无活动的设备，`-y` 跳过从开机以来的第一份报告。`r_await / w_await` 是读写请求平均耗时，包含排队和处理，单位毫秒。`aqu-sz` 是平均队列长度。对照历史正常值、吞吐和队列一起读。
- `%util` 接近 100% 说明设备在采样期间几乎一直有 I/O 活动。对于能并行处理请求的 NVMe 或 RAID，仅靠它不能证明设备已到性能上限。
- `pidstat -d` 按进程看 `kB_rd/s` 和 `kB_wr/s`。缓存、异步回写、共享存储可能让进程读写量和某个设备的数据对不上。
- 内核支持 PSI 时，`/proc/pressure/io` 的 `some avg10` 表示最近约 10 秒中至少有部分任务因 I/O 停顿的时间占比。与正常基线对比，判断延迟是否影响任务运行。

**如果训练读数据很慢，本地盘却很空闲怎么办？** 假设 `findmnt -T /data` 显示 FUSE 或 NFS。此时查客户端日志和缓存、节点网卡错误、远端元数据或对象存储延迟，并对比同一数据集在另一节点的读取表现。本地块设备指标只覆盖其中一部分。Kubernetes 里还可以先查卷声明。

```bash
kubectl get pvc -n demo
kubectl describe pvc dataset -n demo
kubectl describe pod api-0 -n demo
```

PVC 是申请持久存储的对象。`Bound` 说明声明已绑定卷，实际挂载及读写仍需用 Pod 事件和应用路径验证。遇到 `FailedMount`，先读完整事件里的卷名和错误。

参考 [持久卷](https://kubernetes.io/docs/concepts/storage/persistent-volumes/)、[df](https://man7.org/linux/man-pages/man1/df.1.html)、[du](https://man7.org/linux/man-pages/man1/du.1.html)、[findmnt](https://man7.org/linux/man-pages/man8/findmnt.8.html)、[lsblk](https://man7.org/linux/man-pages/man8/lsblk.8.html)、[lsof](https://man7.org/linux/man-pages/man8/lsof.8.html)、[iostat](https://man7.org/linux/man-pages/man1/iostat.1.html)、[PSI](https://docs.kernel.org/accounting/psi.html)。

## 5. 节点 NotReady，系统服务和容器该去哪里查

### 5.1 管理机先看集群记录

```bash
kubectl describe node gpu-01
kubectl get pods -A -o wide --field-selector spec.nodeName=gpu-01
```

看 Conditions 中的 Ready、MemoryPressure、DiskPressure、PIDPressure 及其 Reason、Message 和变更时间。Ready 为 False 时读节点报告的具体异常。Unknown 时要考虑控制面已收不到节点状态。比较同一时刻多个节点的表现，帮助区分单机故障与共享网络或控制面问题。

### 5.2 登录目标节点，查服务与内核日志

下面假设节点使用 systemd，服务名为 kubelet 和 containerd。不同发行版或托管集群的服务名可能不同。

```bash
hostname
date -Is
systemctl --failed
systemctl status kubelet containerd --no-pager
sudo journalctl -u kubelet -u containerd --since '30 min ago' -n 200 --no-pager
sudo journalctl -k --since '30 min ago' --no-pager | grep -Ei 'oom|out of memory|killed process|I/O error|NVRM: Xid|blocked for more than'
```

| 用法 | 什么时候用 |
| --- | --- |
| `systemctl --failed` | 看哪些 systemd 单元处于失败状态。状态为 active 的服务也可能持续报业务错误 |
| `systemctl status` | 看服务当前状态、主 PID、启动时间和最近几行日志 |
| `journalctl -u` | 过滤服务。可以指定多个单元，按时间交叉看 kubelet 与容器运行时的报错 |
| `journalctl -k` | 查当前启动周期内的内核消息，定位 OOM、磁盘错误、驱动异常 |
| `sudo journalctl -b -1 -u kubelet -n 100 --no-pager` | 机器重启过，回查上一次启动周期。需要日志仍有留存 |
| `sudo dmesg -T \| tail -n 80` | 快看当前内核环形缓冲区，较早消息可能已被覆盖，时间转换也可能有偏差 |

如果业务写入普通文件，使用 `tail -n 100 -F /var/log/app.log` 追踪文件名，适合日志轮转。`grep -inC 3 'timeout' /var/log/app.log` 忽略大小写并打印行号与上下各 3 行。把路径替换成实际文件。筛选结果为空时回到原始日志核对时间和关键词。

### 5.3 在节点上看容器运行时

kubelet 通过 CRI（容器运行时接口）管理容器。使用 containerd 或 CRI-O 的节点上，优先使用配置好对应端点的 `crictl`。这些命令仅查看当前节点。

```bash
sudo crictl info
sudo crictl pods --name api
sudo crictl ps -a
```

先从 `pods` 找 Pod 沙箱 ID，再从 `ps -a` 取目标容器 ID。注意名称相近的 Pod、重启次数和创建时间。以下两行 ID 是示例，执行时换成现场值。

```bash
sudo crictl ps -a --pod 123456789abc
sudo crictl logs --tail=100 abcdef123456
```

如果连接运行时失败，先核对运行时进程、权限、`/etc/crictl.yaml` 中的 endpoint 以及当前发行版约定。`docker ps` 只显示当前 Docker 守护进程管理的容器，可能看不到 Kubernetes 通过另一套运行时创建的工作负载。

如果是独立的 Docker 测试机，可按下列顺序检查。

```bash
docker ps -a
docker inspect --format '{{.Config.Image}} {{.State.Status}} {{.State.ExitCode}}' api
docker logs --since 15m --tail 100 api
docker stats --no-stream
docker system df
```

依次查看所有容器、指定容器的镜像与状态、近期日志、资源快照和 Docker 管理的数据占用。`docker system df` 不覆盖整台机器的所有文件。

参考 [节点状态](https://kubernetes.io/docs/reference/node/node-status/)、[systemctl](https://man7.org/linux/man-pages/man1/systemctl.1.html)、[journalctl](https://man7.org/linux/man-pages/man1/journalctl.1.html)、[使用 crictl 调试节点](https://kubernetes.io/zh-cn/docs/tasks/debug/debug-cluster/crictl/)、[Docker 容器命令](https://docs.docker.com/reference/cli/docker/container/ls/)、[Docker 空间统计](https://docs.docker.com/reference/cli/docker/system/df/)。

## 6. 如何检查 GPU 分配、计算和通信

### 6.1 有空闲显卡，为什么训练 Pod 还在 Pending

```bash
kubectl describe pod train-0 -n demo
kubectl describe node gpu-01
```

在传统 NVIDIA Device Plugin 模式下，先看 Pod 事件中是否出现 `Insufficient nvidia.com/gpu`。对照节点的 Capacity、Allocatable 和 Allocated resources。Allocatable 是可供 Pod 使用的资源总量，已经分给其他 Pod 的请求还要算进去。检查申请的资源名、GPU 数量、节点选择约束和污点。

一张卡的计算利用率暂时为 0%，它仍可能分配给某个正在等数据的任务。MIG、共享 GPU 或其他设备分配模式下，调度资源名和物理卡数的关系还会不同。

### 6.2 显存很高，训练 step 却不动了

在装有 NVIDIA 驱动和工具的目标节点执行。

```bash
nvidia-smi
nvidia-smi -L
nvidia-smi --query-gpu=index,uuid,pci.bus_id,utilization.gpu,memory.used,memory.total --format=csv
nvidia-smi dmon -s u -d 1 -c 10
nvidia-smi topo -m
sudo journalctl -k --since '1 hour ago' --no-pager | grep -i 'NVRM: Xid'
```

| 观察项 | 如何判断 |
| --- | --- |
| `nvidia-smi` 和 `-L` | 先核对卡数、型号、UUID 和进程。容器可能只看见分配给它的卡，索引可能与节点不同，跨视图用 UUID 核对 |
| `utilization.gpu` 与 `memory.used` | 前者反映采样期间 GPU 计算活动，后者是显存占用。模型和缓存可以一直驻留在显存中 |
| `dmon -s u -d 1 -c 10` | 每秒采样，共 10 次。`sm` 看计算活动，`mem` 看显存读写活动。`mem` 不等于显存容量占比。不支持的指标可能显示短横线 |
| `topo -m` | 看 GPU、网卡、CPU 和 NUMA 拓扑。NV 表示 NVLink 路径，PIX、PXB、PHB、SYS 表示不同的互连路径。拓扑只能提示潜在差异 |
| `NVRM: Xid` | 记录发生时间、PCI 地址、错误码和相邻日志，按 NVIDIA 指引核对。Xid 有多种原因，单条记录不足以决定重置 GPU |

**如果 8 张卡的计算活动同时降到零，先看哪里？** 假设 8 卡任务显存一直占用 70 GiB/卡，但连续 10 次采样的 sm 都接近 0。先看所有训练进程最后完成的 step。分布式训练里每个参与进程称为一个 rank，一次集体通信可能需要所有 rank 都到达才能继续。

1. 某个 rank 的日志最先出现 IOError、OOM 或进程退出，其他 rank 随后才通信超时。先查最早出错的进程和节点。
2. 某个 rank 长时间停在读数据，所在节点出现大量 D 状态。回到第 4 节，确认数据目录的挂载与存储耗时。
3. 多个 rank 在通信初始化时报错。对照日志中实际选用的网络接口和 RDMA 设备，在对应节点查链路。
4. 只有某张卡或某台节点出现同期 Xid。用 PCI 地址对应显卡，再与训练报错时间和节点系统日志核对。

### 6.3 ping 通了，NCCL 为什么还可能卡住

```bash
ip -br addr
rdma link show
ibstat
```

`ip -br addr` 显示 IP 网络接口。`rdma link show` 显示 RDMA 设备和端口，关注 `state ACTIVE`、`physical_state LINK_UP` 以及关联的 netdev。`ibstat` 可看端口状态、链路层和速率。两端都要检查，并与同一集群的正常节点比较。

`ping` 验证的是 ICMP 路径。NCCL 可能通过普通 IP 网络建立连接和交换信息，再用 InfiniBand 或 RoCE 传递数据。只有普通网卡名或没有 `ib0`，都不足以判断训练任务是否可以使用 RDMA。端口为 ACTIVE 也只表明本地链路状态，实际数据路径还要对照任务可见的设备、NCCL 日志和两端计数器。带宽压测会占用共享链路，应在约定的测试窗口执行。

参考 [Kubernetes GPU 调度](https://kubernetes.io/docs/tasks/manage-gpus/scheduling-gpus/)、[NVIDIA SMI](https://docs.nvidia.com/deploy/nvidia-smi/index.html)、[Xid 错误](https://docs.nvidia.com/deploy/xid-errors/working-with-xid-errors.html)、[NCCL 网络排障](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/networking_troubleshooting.html)、[rdma link](https://man7.org/linux/man-pages/man8/rdma-link.8.html)。

## 7. 动手验证文件删除后为何仍能读取

这个实验在安装了 Python 3 和 lsof 的 macOS 或 Linux 终端里运行。只创建一个新的临时目录和 6 字节文件。删除操作只针对本次新建的 demo.log。程序退出时自动关闭描述符和清理临时目录。

```bash
python3 - <<'PY'
import os
import subprocess
import tempfile
from pathlib import Path

with tempfile.TemporaryDirectory() as folder:
    path = Path(folder) / "demo.log"
    with path.open("w+b") as f:
        f.write(b"hello\n")
        f.flush()
        print("删除前", path.exists(), os.fstat(f.fileno()).st_nlink, flush=True)
        path.unlink()
        f.seek(0)
        print("删除后", path.exists(), os.fstat(f.fileno()).st_nlink, f.read(), flush=True)
        subprocess.run(["lsof", "-nP", "-a", "-p", str(os.getpid()), "+L1"])
PY
```

在本地实验中，关键结果如下。进程号、文件描述符和文件名显示格式会变化。

```text
删除前 True 1
删除后 False 0 b'hello\n'
```

`True / False` 表示原路径是否存在，`1 / 0` 是硬链接数。第二行还能读出 hello，因为文件仍然打开。`lsof` 输出中找 `SIZE/OFF` 为 6、`NLINK` 为 0 的记录。`-a` 把筛选条件取交集，`-p` 只看本次 Python 进程。某些 Shell 会额外出现一个用于输入脚本的临时文件。

现在回到线上现象。`du` 沿目录项遍历，找不到刚删除的文件名。`df` 统计整个文件系统，仍会计入尚未释放的块。用 `lsof +L1` 就可以把这个差额与持有文件的进程联系起来。

参考 [unlink 系统调用](https://man7.org/linux/man-pages/man2/unlink.2.html)、[lsof 参数](https://man7.org/linux/man-pages/man8/lsof.8.html)。

## 8. 命令不存在时，先确认执行环境

| 命令 | 常见来源 | 提示 |
| --- | --- | --- |
| `ss`、`ip`、`rdma` | iproute2 或发行版拆分包 | macOS 默认不提供 Linux 的这套命令 |
| `top`、`ps`、`free`、`vmstat` | procps / procps-ng | macOS 与 BusyBox 版本的字段和参数不同 |
| `pidstat`、`iostat`、`sar` | sysstat | 实时采样可以现场执行，查看历史数据需此前就启用采集 |
| `findmnt`、`lsblk`、`lscpu` | util-linux | 在极简容器镜像中常常缺失 |
| `systemctl`、`journalctl` | systemd | 通常在宿主机执行 |
| `kubectl`、`crictl` | Kubernetes 客户端、cri-tools | 前者需要 kubeconfig 和相应权限，后者需要目标节点上的 CRI 访问权限 |
| `nvidia-smi`、`ibstat` | NVIDIA 驱动工具、infiniband-diags 等 | 视设备、发行版、驱动和容器映射而定 |

用 `command -v iostat` 查命令是否存在，`man iostat` 查本机版本的参数，`kubectl logs --help` 查客户端用法。遇到 `Forbidden` 先核对身份和权限范围，遇到 `command not found` 先区分是本机缺工具还是容器内缺工具。

### 三道自测题

1. 同一个 Pod 里 `curl http://127.0.0.1:8080` 正常，另一个 Pod 直连该 Pod IP 的 8080 被拒绝。第一条查什么？
2. 节点还有 60 GiB 可用内存，容器上一轮却显示 OOMKilled。应该对照哪三类证据？
3. `df -h` 显示使用率 65%，创建新文件仍报空间不足。接下来怎么查？

**参考答案**

1. 在服务端 Pod 内执行 `ss -lntp 'sport = :8080'`。重点看本地绑定地址。若只监听回环地址，先核对应用监听配置。如果监听覆盖 Pod IP，再查协议和网络路径。
2. 查上一轮退出时间与原因、容器或上级 cgroup 的限制与历史峰值、当时的节点内核日志。当前空闲内存无法还原故障时刻。
3. 对报错的具体目录执行 `findmnt -T`、`df -hT` 和 `df -i`。先确认看的是同一个挂载，再检查 inode、配额和容器可写层。

**记录故障时**，写下发生时间与时区、影响范围、集群和节点、Pod 与容器身份、关键命令输出，以及已验证和仍待核实的判断。这样下一位接手的人能直接复查证据。

