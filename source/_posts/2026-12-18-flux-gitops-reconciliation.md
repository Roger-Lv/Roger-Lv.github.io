---
title: "Flux GitOps：手动扩容到 6 个副本，谁又改回了 2 个？"
date: 2026-12-18 18:00:00
categories: Kubernetes
tags: [Flux, GitOps, Kubernetes]
description: "从一次被撤回的扩容开始，跟着四次 Git 提交，看 Flux 怎样拉取配置、纠正漂移，以及为什么两次发布都显示失败，只有一次改动了 Deployment。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  drift:
    type: 理解检查 · 1 / 2
    question: Git 里声明 2 个副本。手动扩到 6 个后，暂停 GitRepository 的拉取，保留现有制品，Kustomization 仍正常调谐。下一轮会怎样？
    choices:
      - answer: 保留 6 个，只有 Git 出现新提交时才会调谐
        explanation: 定期调谐可以重复使用已经存在的制品。Git 提交号没有变化，集群里的字段也可能已经发生变化。
      - answer: 恢复到 2 个，因为应用清单的控制器仍能读取现有制品
        correct: true
        explanation: 两个控制器各自工作。只要制品仍可访问，副本数字段仍由这份清单管理，暂停获取新版本就不会阻止纠偏。
      - answer: 自动把 6 写回 Git
        explanation: 本例的两个控制器都不会把手动扩容反向提交到仓库。要保留 6 个副本，需要更新清单或调整字段的管理方式。
  health:
    type: 理解检查 · 2 / 2
    question: 最新提交是 D，lastAppliedRevision 仍然是 B，Ready 的原因为 HealthCheckFailed。现在能断定集群还保留着 B 的副本数吗？
    choices:
      - answer: 不能，先读取 Deployment 的 spec 和 status
        correct: true
        explanation: 本例在检查健康状态前已经提交了 D 的配置。检查超时后，成功版本仍记着 B，Deployment 的期望副本数却已经是 4。
      - answer: 能，只要成功版本是 B，D 就还没有写入集群
        explanation: 控制器完成资源写入之后才进行健康检查。成功版本号无法代替对实际资源的查询。
      - answer: 能，健康检查一失败，Flux 就会自动撤销本轮的所有写入
        explanation: 这里使用的是 Flux Kustomization。整批资源的应用和健康检查没有组成一个可以整体回滚的数据库事务。
---

> 从结算服务的一次扩容出发，介绍 Flux 如何把 Git 中的配置应用到 Kubernetes，以及怎样判断一次发布究竟停在了哪一步。

## 1. 一次成功的扩容

假设促销活动即将开始，结算服务 `checkout` 需要从 2 个副本扩到 6 个。值班同学执行了下面的命令。

```bash
kubectl -n shop scale deployment/checkout --replicas=6
# deployment.apps/checkout scaled
```

再查一次 Deployment，`spec.replicas` 确实是 6。过了一会儿，这个数字又变成了 2。

期间没有人发布新版本，Git 仓库也没有新的提交。谁改了这个数字？

**这次实验中，改回副本数的是 Flux 的 kustomize-controller。** 扩容命令修改了 Kubernetes 里的 Deployment，Git 仓库中的配置仍然要求 2 个副本。Flux 再次检查这份配置时，把 Deployment 的期望副本数改回了 2。

这里先区分两个数字。Deployment 的 `spec.replicas` 表示希望运行多少个副本，`status.readyReplicas` 表示已经就绪的副本数。扩容命令返回成功，只能说明接口接受了这次修改。

后面我们会遇到一个更容易误判的现象。两次发布都显示失败，Flux 记录的上一次成功版本也完全相同，但一次留下了 6 个副本的配置，另一次已经改成了 4 个。

<!-- more -->

## 2. Git 中的 YAML 怎样进入集群？

很多团队最初的发布流程是由流水线构建镜像，修改部署文件，然后执行一次 `kubectl apply`。流水线结束后，假如有人直接修改了集群，之前结束的那次任务不会再回来检查。

采用 GitOps 时，团队把希望系统保持的状态写成配置，提交到有版本记录的仓库。集群里的控制器主动获取这些配置，反复比较期望状态和实际状态，并处理差异。这个过程叫**调谐（Reconciliation）**。两边出现的差异通常称为**配置漂移（Drift）**。

本例中，持续集成流水线仍然负责测试和构建镜像。Flux 负责根据配置仓库里的清单交付应用。即使镜像一个字节都没变，修改副本数也可以单独走一次 Git 提交。

### 2.1 两个控制器各自做什么？

Flux 由多个运行在 Kubernetes 中的控制器组成。为了看清开头的扩容过程，我们只使用其中两个。

```mermaid
flowchart TB
  G["Git 仓库 · main 分支"] -->|"读取指定版本"| S["source-controller"]
  S --> A["制品 Artifact<br/>仓库快照和版本号"]
  A -->|"取出 apps/shop"| K["kustomize-controller<br/>构建清单并检查差异"]
  K -->|"通过 API 写入"| D["Deployment<br/>期望副本数为 2"]
  D -->|"由 Kubernetes 执行"| P["ReplicaSet 管理 Pod"]
```

**source-controller 负责取得配置。** 它根据一个叫 `GitRepository` 的 Kubernetes 对象找到仓库和分支，把选定版本的文件打成归档，供其他控制器下载。这份带有版本和摘要的归档叫作 [Artifact（制品）](https://fluxcd.io/flux/components/source/gitrepositories/#artifact)。这里打包的是配置文件，应用镜像仍在镜像仓库中。

**kustomize-controller 负责应用配置。** 它根据一个叫 `Kustomization` 的对象取到制品，进入指定目录，生成最终要提交的 Kubernetes 资源。随后它通过 API Server 检查并应用变更。这个过程使用 Kubernetes 的服务端应用机制（Server-Side Apply），API Server 会记录各个管理者负责的字段。

再往下，[Deployment 控制器](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)根据期望副本数调整 ReplicaSet，后者负责创建或删除 Pod。Flux 改的是上图中的 Deployment。真正把新 Pod 跑起来还需要调度器、节点上的 kubelet 等组件。

### 2.2 两份同名的 Kustomization

第一次打开 Flux 仓库，很容易看到两份都写着 `kind: Kustomization` 的文件。可以从这棵目录树开始读。

```text
flux-shop/
├── apps/shop/
│   ├── deployment.yaml
│   └── kustomization.yaml
└── sync/
    ├── source.yaml
    └── shop.yaml
```

先看 `sync/source.yaml`。它告诉 Flux 要跟踪哪个仓库。示例地址需要替换为控制器可读取的配置仓库地址。

```yaml
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: shop-config
  namespace: flux-system
spec:
  interval: 1m
  url: https://example.com/team/shop-config.git
  ref:
    branch: main
```

接下来是 `sync/shop.yaml`。这份 **Flux Kustomization** 要提交给 Kubernetes，告诉控制器使用上面的 `shop-config`，并从制品中找到 `apps/shop` 目录。

```yaml
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: shop
  namespace: flux-system
spec:
  interval: 5m
  retryInterval: 1m
  timeout: 15s
  path: ./apps/shop
  sourceRef:
    kind: GitRepository
    name: shop-config
  prune: true
  wait: false
```

最后打开 `apps/shop/kustomization.yaml`。这份文件由 **Kustomize 构建工具**读取，告诉它当前目录下要组合哪些资源。

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - deployment.yaml
```

区分它们最简单的办法是看 `apiVersion`。前者决定**从哪里取配置、多久检查一次**，后者决定**哪些文件参与构建**。后面只在这份文件里多写一行不存在的文件名，就能让一次发布停在构建阶段。

实验中预先创建了 `shop` 命名空间。两份 `sync/` 配置直接提交给 API Server，Flux 只管理 `apps/shop` 里的资源。因此修改 `sync/shop.yaml` 后还需要重新应用它。团队如果希望连 Flux 自身的配置也纳入 Git 管理，可以用 [flux bootstrap](https://fluxcd.io/flux/installation/) 安装控制器，并建立从集群到配置仓库的初始同步关系。

## 3. 为什么没有新提交，副本数也会改变？

### 3.1 两个 interval

上面的配置里出现了两个时间间隔。它们对应两个独立的问题。

| 配置 | 本例取值 | 控制器定期检查什么 |
|---|---|---|
| GitRepository 的 interval | 1 分钟 | main 分支有没有新版本 |
| Kustomization 的 interval | 5 分钟 | 集群资源是否仍符合当前制品中的清单 |

当 source-controller 发现新提交并更新制品版本，kustomize-controller 可以[在周期之外收到事件并开始调谐](https://fluxcd.io/flux/components/kustomize/kustomizations/#interval)。因此一次发布的等待时间不能简单地按 1 分钟加 5 分钟来算。

反过来，即使 main 分支一直没变，第二个控制器仍然可以使用原来的制品进行检查。手动扩容就是这样被发现的。

### 3.2 同样改成 6，分别改在两个地方

我在本机启动了独立的 Git 仓库、Kubernetes v1.35.0 API Server 和 etcd，并运行了 [Flux v2.10.2](https://github.com/fluxcd/flux2/releases/tag/v2.10.2) 对应的 source-controller 和 kustomize-controller，两个控制器的版本均为 v1.10.3。

实验运行了真实的 Git 拉取、清单构建和 Kubernetes API 写入。环境没有运行 Deployment 控制器和工作节点，因此下面记录的是 **Deployment 对象中的期望副本数**，没有测试容器启动或请求吞吐。

第一次提交记作 A，清单中写着 `replicas: 2`。手动扩到 6 后，为了不用等满一个周期，我主动触发了一次调谐。

```bash
kubectl -n shop scale deployment/checkout --replicas=6
flux reconcile kustomization shop -n flux-system
kubectl -n shop get deployment checkout -o jsonpath='{.spec.replicas}'
# 2
```

第二次，直接把仓库中 `deployment.yaml` 的 `replicas` 改为 6，提交并推送到 main，记作 B。为这次调谐加上 `--with-source`，让 Flux 先刷新来源。

```bash
flux reconcile kustomization shop -n flux-system --with-source
kubectl -n shop get deployment checkout -o jsonpath='{.spec.replicas}'
# 6
```

下表是两次操作的实测记录，提交号只保留前七位。`metadata.generation` 是 Kubernetes 为这份 Deployment 记录的期望配置代数。在这个实验里，每次实际改写副本数，它都会增加。

| 观察时刻 | 制品版本 | Git 中的副本数 | 集群中的期望副本数 | generation |
|---|---|---:|---:|---:|
| 初次应用 A | `21512f1` | 2 | 2 | 1 |
| 手动扩容后 | `21512f1` | 2 | 6 | 2 |
| 再次调谐 A | `21512f1` | 2 | 2 | 3 |
| 提交并调谐 B | `8467a24` | 6 | 6 | 4 |

第二行和第三行的 Git 版本相同，Deployment 的代数却从 2 变成了 3。这就是一次没有新提交的配置纠偏。

我在后续实验中还单独验证了定时检查。那时仓库要求 4 个副本，我把 Kustomization 的间隔改成 1 分钟，手动扩到 6，之后只观察对象。17:57:30 扩容，17:58:27 观察到期望值恢复为 4。约 57 秒是这次的观测结果，手动操作发生在周期中的哪个时刻也会影响等待时间。

{% self_check drift %}

## 4. 两次调谐都失败了，线上配置一样吗？

活动结束后，准备把结算服务从 6 个副本调整到 4 个。我们连续做两次提交，观察同一个 Deployment。

### 4.1 提交 C：文件已经拉取，清单构建失败

这次把 `replicas` 改为 4，同时在构建文件里引用了一个忘记提交的文件。

```yaml
resources:
  - deployment.yaml
  - missing.yaml
```

source-controller 顺利取得了提交 C。它的职责是取得仓库快照，这个步骤不会检查每一份应用清单是否都能构建成功。

到了 kustomize-controller，Kustomize 找不到 `missing.yaml`，返回 `BuildFailed`。本轮还没进入资源写入阶段。Deployment 保持 6 个副本，代数仍然是 4。

### 4.2 提交 D：配置已经写入，健康检查失败

接下来，先在 Flux 的 `sync/shop.yaml` 中把 `wait` 改成 `true` 并重新应用。再提交 D，从构建文件中删除对 `missing.yaml` 的引用，保留 `replicas: 4`。

[启用 wait](https://fluxcd.io/flux/components/kustomize/kustomizations/#wait) 后，控制器会在应用资源后等待它们通过健康检查。实验环境里没有组件能让 Deployment 对应的 Pod 就绪，正好可以观察超时后的状态。

这一次，API Server 接受了 4 个副本的配置。约 30 秒后，Flux 报告了下面的错误。

```text
health check failed after 30.02476075s:
timeout waiting for: [Deployment/shop/checkout status: 'InProgress']
```

配置文件明明写的是 `timeout: 15s`，为什么等了 30 秒？在本次使用的 v1.10.3 中，[GetTimeout 方法](https://github.com/fluxcd/kustomize-controller/blob/v1.10.3/api/v1/kustomization_types.go#L382-L391) 会将短于 30 秒的超时值提高到 30 秒。实际部署时应结合拉取镜像、启动容器和就绪探测需要的时间设置超时。

### 4.3 对照三个版本号

排查一次发布时，可以沿着下面三个字段向下看。

| 对象 | 状态字段 | 能确认的事情 |
|---|---|---|
| GitRepository | `status.artifact.revision` | 当前可供下载的制品对应哪次提交 |
| Kustomization | `status.lastAttemptedRevision` | 控制器最近记录的尝试版本 |
| Kustomization | `status.lastAppliedRevision` | 最近一次完成应用及所配置检查的版本 |

把实验结果并排放在一起。B、C、D 分别对应提交 `8467a24`、`8a27c5d` 和 `06aa2f7`。

| 观察时刻 | 制品 | 最近尝试 | 最近成功 | Ready 的原因 | 期望副本数 |
|---|---|---|---|---|---:|
| B 应用成功 | B | B | B | ReconciliationSucceeded | 6 |
| C 缺少文件 | C | C | B | BuildFailed | 6 |
| D 等待超时 | D | D | B | HealthCheckFailed | 4 |

**最容易看错的是最后两行。** 只看最近成功版本，两行都是 B。如果据此回答“线上还是 6 个副本”，在 D 这一步就答错了。

从 [kustomize-controller 的调谐顺序](https://github.com/fluxcd/kustomize-controller/blob/v1.10.3/internal/controller/kustomization_controller.go#L498-L577) 可以看到，控制器先执行 `apply`，再调用 `checkHealth`。健康检查通过后，才更新 `LastAppliedRevision`。检查超时会返回错误，前面写入的副本数仍然保留。

为了核对这个结论，我保留提交 D，只在实验环境中关闭等待，再次调谐。成功版本变成了 D，Deployment 的代数仍是 5，副本数也仍是 4。这次改动只改变了 Flux 的成功判定，集群里依然没有就绪的 Pod。

{% self_check health %}

## 5. 线上出现问题时，按什么顺序查？

先查来源和应用对象，确认它们各自看到哪个版本。

```bash
flux get sources git -n flux-system
flux get kustomizations -n flux-system
flux tree kustomization shop -n flux-system
```

第一条命令显示制品的版本和状态。第二条命令中的版本可能仍停在上一次成功的位置。第三条命令可以核对 `shop` 这份配置实际管理了哪些资源。

需要区分 C 和 D 这两种故障时，再把最近尝试的版本和失败原因一起取出来。

```bash
kubectl -n flux-system get kustomization shop \
  -o jsonpath='{.status.lastAttemptedRevision}{"\n"}{.status.lastAppliedRevision}{"\n"}{.status.conditions[?(@.type=="Ready")].reason}{"\n"}'

kubectl -n flux-system describe kustomization shop
kubectl -n shop get deployment checkout
kubectl -n shop describe deployment checkout
```

接下来根据观察结果决定处理方式。

- **来源还停在旧提交。** 核对仓库地址、跟踪的分支、访问凭据及 GitRepository 的事件。先确认新提交有没有成为制品。
- **制品已更新，清单构建失败。** 在对应提交上检查路径和文件引用。提交 C 只要在发布前执行一次本地构建，就能发现缺少文件。
- **资源已经写入，健康检查超时。** 先核对 Deployment 的期望值、可用副本和事件。在有工作节点的集群中，继续检查 Pod 调度、镜像拉取和就绪探测。如果需要恢复到 B，请把应用目录恢复成 B 的内容，生成新提交并验证实际就绪情况。

生产中还要留意 `prune: true`。Flux 会清理此前由这份 Kustomization 管理、在新版本里已移除且没有被排除清理的资源。从构建清单里删掉 `deployment.yaml`，可能导致整个 Deployment 被删除。提交 C 中缺少文件导致构建失败，与成功构建出一份不再包含 Deployment 的清单，后果不同。

## 6. 如果副本数应该由自动扩缩容决定呢？

用 Git 固定副本数，适合开头那次有计划的促销扩容。如果团队已经启用了水平自动扩缩容器（HPA），它需要根据负载改变副本数。此时再让 Flux 反复把副本数设回 2，两个控制器就会互相干扰。

对于新接入 HPA 的工作负载，可以在部署清单里省略固定的 `spec.replicas`，由 HPA 负责调整。已有应用迁移时要注意字段管理权的交接，避免直接删掉字段导致副本数意外回落。

本例版本还支持在 **Flux Kustomization** 中配置[字段忽略规则](https://fluxcd.io/flux/components/kustomize/kustomizations/#ignore-rules)。下面是加到 `sync/shop.yaml` 的 `spec` 下的片段，仅对结算服务的副本数生效。

```yaml
spec:
  ignore:
    - target:
        group: apps
        kind: Deployment
        name: checkout
        namespace: shop
      paths:
        - /spec/replicas
```

我在提交 D 上做了最后一组对照。Git 里始终写着 4，实验用 `kubectl scale` 代替一次外部扩容。

| 操作 | 再次调谐后的期望副本数 |
|---|---:|
| 加入忽略规则，手动扩到 6 | 6 |
| 移除忽略规则，重新调谐 | 4 |

这组实验验证了 Flux 对该字段的处理，没有运行 HPA。对于其他版本，可以先执行 `kubectl explain kustomization.spec.ignore`，检查集群安装的资源定义是否支持这个字段。

如果只是紧急排障，需要暂时停止整组资源的调谐，可以使用 `flux suspend kustomization shop -n flux-system`。暂停期间，这组资源也不会应用新提交。恢复前要先处理好 Git 里的配置，再执行 `flux resume kustomization shop -n flux-system`。如果上层还有另一份配置在管理 `shop`，也要检查上层是否会覆盖这次暂停。

## 7. 在本地复现实验

[下载 Flux 结算服务实验包](/examples/flux-shop.zip)。里面包含完整的 Deployment、两份同步配置、离线检查脚本，以及从实验中提取的 11 组状态记录。示例使用 nginx 作为占位容器。

装好 [Flux CLI](https://fluxcd.io/flux/installation/) 后，先在本地验证清单。下面的操作不会连接集群。

```bash
unzip flux-shop.zip
cd flux-shop
sh check.sh
```

脚本在临时目录里依次构建 A、B、C、D 四种配置。使用 Flux CLI 2.10.2 得到的结果如下。

```text
replicas=2
replicas=6
missing.yaml: build failed as expected
replicas=4
```

这四行只验证了清单能否构建。要观察副本数被改回去的过程，可以按包里的 README 将示例接入独立测试集群。在有正常工作节点的环境里，提交 D 的 Deployment 如果及时就绪，健康检查就能通过。

回到开头的值班场景。临时执行一次 `kubectl scale` 后，最值得查的是**接下来还有哪个控制器会写这个字段，它手里拿的配置是什么**。如果扩容计划要一直生效到活动结束，就把 6 写进配置仓库。如果副本数应随流量变化，就把调整它的职责交给自动扩缩容器。最后，再回到 Deployment 和 Pod 上确认实际可用的容量。
