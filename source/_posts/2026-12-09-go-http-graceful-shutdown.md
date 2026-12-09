---
title: "订单已经写入，客户端为什么收到 EOF？Go HTTP 服务的优雅停机"
date: 2026-12-09 14:00:00
categories: 后端
tags: [Go, http, 架构设计]
description: "把订单请求停在写入成功、尚未回包的一行，用本地 HTTP/1.1 实验比较 Close、Shutdown 和排空超时，说明上线时应由谁等待最后一个请求。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  timeout:
    type: 理解检查
    question: 订单 42 已写入。Shutdown 等到超时，进程还在运行，也没有调用 Close。此时能否直接告诉用户下单失败？
    choices:
      - answer: 可以，超时会撤销这次写入
        explanation: 写入已经完成。停机上下文到期只结束这次等待，不能撤销业务状态。
      - answer: 还不能。原请求仍可能返回 201，客户端也可以按同一业务标识查回订单
        correct: true
        explanation: 要分别观察订单状态、handler 是否完成、客户端是否收到了响应。实验第三组就出现了停机超时后仍收到 201 的结果。
---

> 把一个下单请求停在写入成功、尚未回包的瞬间，看发布新版本时，Go 的 HTTP 服务怎样处理最后一个请求。

用户点了「提交订单」。服务刚把 42 号订单写入数据库，还没来得及返回订单号，旧实例就收到了发布系统的终止信号。客户端报了一个 `EOF`：连接上的字节流结束了，它没读到预期的 HTTP 响应。用户重新打开订单列表，第 42 号订单却已经在那里。

这两件事可以同时发生。**订单提交和客户端收到确认是两个时刻。** 旧实例在两者之间关闭连接，写入仍然有效，丢掉的是这次确认。Go 的 `http.Server.Shutdown` 可以停止接受新连接，并给正在处理的请求留出回包时间。要让这段时间真正可用，主进程也得等。

<!-- more -->

## 1. 把发布卡在两行代码之间

订单接口最直观的写法大致如下。这里假设 `Create` 成功返回时，数据库事务已经提交。

```go
id, err := orders.Create(r.Context(), input)
if err != nil {
    // 返回业务错误
    return
}
// 订单已经存在，响应还没写。
w.WriteHeader(http.StatusCreated)
fmt.Fprint(w, id)
```

先只看这条已经建立的 HTTP/1.1 连接。新版本上线后，负载均衡器可以把后续请求送往新实例。已经进入旧实例的这个请求，仍由旧实例的处理函数（handler）负责。新实例不会接过它正在使用的连接，替它补上那几个字节。

```mermaid
sequenceDiagram
    participant C as 客户端
    participant S as 旧实例
    participant D as 数据库
    C->>S: POST /orders
    S->>D: 创建订单 42
    D-->>S: 提交成功
    Note over S: 此刻开始停机
    alt 活动连接立即关闭
        S--xC: 连接结束，未收到状态码
    else 等当前请求完成
        S-->>C: 201 Created，订单号 42
    end
```

从业务侧查，两条路径里都有订单 42。只看服务端的一条「创建成功」日志，无法分辨用户看见了哪种结果。

## 2. Close 和 Shutdown 分别在等什么？

一个 HTTP 服务至少有两样东西可以关闭。**监听器**负责接受新的 TCP 连接；已经建立的连接可以处于空闲状态，也可能正承载一次请求。停止监听以后，已有连接仍有机会把响应写完。

| Go 接口 | 新连接 | 正在处理订单 42 的连接 |
| --- | --- | --- |
| `srv.Close()` | 关闭监听器 | 直接关闭活动连接，客户端可能读不到响应 |
| `srv.Shutdown(ctx)` | 关闭监听器，同时关闭空闲连接 | 等活动连接变为空闲后再结束；等待受 `ctx` 的期限约束 |

最容易写错的是谁来等待。假设主 goroutine 停在 `ListenAndServe()`，另一个 goroutine 收到信号后调用 `Shutdown()`。停机一开始，前者就可能返回 `http.ErrServerClosed`。如果 `main` 此时随即返回，Go 进程会退出，后台的 `Shutdown()` 即使还有 20 秒预算，也拿不到这 20 秒。监听循环退出只说明入口关了。[Go 1.23.1 的 Server.Shutdown 文档](https://pkg.go.dev/net/http@go1.23.1#Server.Shutdown) · [Go 语言规范中的程序退出](https://go.dev/ref/spec#Program_execution)

下面把 `Serve` 放到后台，由主流程等待 `Shutdown`。参数 `ln` 是已成功绑定的监听器，`stopping` 可以传入由 `signal.NotifyContext` 生成的信号上下文的 `Done()`。这段示例为排空留 20 秒，超时后显式关闭剩余连接，并将错误交给调用方记录。

```go
func serveUntilStop(srv *http.Server, ln net.Listener, stopping <-chan struct{}) error {
    served := make(chan error, 1)
    go func() { served <- srv.Serve(ln) }()

    select {
    case err := <-served:
        return err
    case <-stopping:
    }

    drain, cancel := context.WithTimeout(context.Background(), 20*time.Second)
    defer cancel()
    if err := srv.Shutdown(drain); err != nil {
        return errors.Join(err, srv.Close())
    }
    return nil
}
```

这里从 `context.Background()` 创建排空期限有个具体原因：收到终止信号时，用来监听信号的上下文已经取消了。如果把它原样传给 `Shutdown`，遇到仍在处理的请求时，等待就会提前结束。关闭数据库连接池等收尾动作，也应安排在依赖它们的请求处理完之后。[Go 1.23.1 的停机实现](https://github.com/golang/go/blob/go1.23.1/src/net/http/server.go#L3000-L3085)

## 3. 用一个真实的 HTTP 客户端看三种结局

在 macOS arm64、Go 1.23.1 上，我用回环地址启动了一个 HTTP/1.1 服务。为把时序固定下来，handler 先把 `42` 写入临时文件，通知测试程序「写入已完成」，再停在一个 Go channel 上，等测试放行后才返回 `201` 和正文 `42`。文件代表已经发生的业务写入，本实验测量的是 HTTP 连接和进程内的停机行为。

客户端每轮只发一次 POST。三组都等到监听循环返回，再尝试新建 TCP 连接。开启竞态检测，各组重复十次，结果如下。

| 写入以后怎样停机 | 新 TCP 连接 | 原客户端观察到什么 | 最后读到的文件 |
| --- | --- | --- | --- |
| 调用 `Close()`，handler 仍在等 | 被拒绝 | `EOF`，没有 HTTP 状态码 | `42` |
| 调用 `Shutdown()`，确认仍在等待，再放行 handler | 被拒绝 | `201`，正文为 `42`；排空成功 | `42` |
| 给 `Shutdown()` 50 ms，等它超时返回后再放行，进程继续运行 | 被拒绝 | 仍收到 `201` 和 `42` | `42` |

第三组区分了两个上下文。到期的是传给 `Shutdown` 的等待期限，它返回了 `context deadline exceeded`。在放行订单请求之前，测试确认 handler 仍未退出。它随后写出了完整响应。如果此时主进程退出，或调用方像上一节的示例那样继续执行 `Close()`，活动连接就可能来不及交付这个响应。

可以下载单文件测试，在空目录里复现。它只依赖 Go 标准库。观察同一行的 `shutdown_err` 和 `client_status`：第三组会同时打印超时错误和 `201`。[下载复现实验](/examples/http-order-shutdown_test.go)

```bash
go test -race -count=10 -timeout=90s -v http-order-shutdown_test.go
```

## 4. 在发布现场给最后一个请求留出时间

**先算旧实例实际能用的预算。** Kubernetes 终止 Pod 时，宽限期已经开始计时，`preStop` 钩子也会占用其中的时间。举例说，若总预算是 30 秒，钩子用了 8 秒，再为退出前收尾预留 2 秒，留给 HTTP 排空的预算约为 20 秒。这是配置示例。流量入口更新和节点本地终止可以并行发生，老连接、代理配置传播和客户端超时也会影响结果。前文讲过信号如何到达容器进程，这里还要接着追踪信号到达后最后一个响应是否送出。[Kubernetes 的 Pod 终止流程](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination-flow) · [前文：容器 PID 1 与信号转发](/2026/07/22/2026-07-22-容器PID1与僵尸进程-dumb-init-tini-pause/)

**发布验收时，同时看三个信号。** 在旧实例记录开始排空时的在途请求数、排空耗时及超时后强制关闭的次数；在入口或测试客户端观察同期有多少响应被截断；用订单标识核对最终业务状态。可以复用实验的顺序：发起慢请求，确认写入完成，再触发一次真实滚动发布，要求原客户端读到完整的状态码和订单号。应用日志显示 `Shutdown` 返回成功，也值得再核对客户端的观测。

**给结果未知的客户端一条恢复路径。** 生产网络可能在服务端写完之后断开。对于创建订单这类有副作用的接口，可以让客户端为同一次下单保留同一个请求标识，服务端在事务内保存该标识与订单的对应关系。这样客户端超时重试时，仍能找回 42 号订单。优雅停机缩小了丢失确认的窗口；请求标识解决的是窗口真的撞上以后，用户怎样找回结果。

{% self_check timeout %}
