---
title: "errgroup.Wait 成功了，为什么报价没保存？"
title_break_after: "，"
date: 2026-12-30 14:00:00
categories: 后端
tags: [Go, 并发, http]
description: "商品 99 元，运费 7 元。Go 服务并发查到了两个数，保存报价时却收到 context canceled。用七组本地 HTTP 实验，分清任务组结束、用户取消和写入已经完成三种情况。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
stack_tables: true
mermaid: true
quizzes:
  ctx:
    type: 理解检查 · 1 / 2
    question: 两个查询都成功，Wait 返回 nil。用户仍在等，原请求还有两秒预算。接下来要给保存操作最多一秒，应该从哪里派生超时？
    choices:
      - answer: 从查询组的 lookupCtx 派生
        explanation: Wait 返回时这个上下文已经取消。给它的子上下文设置一秒期限，子上下文依然会立即取消。
      - answer: 从原请求的 reqCtx 派生
        correct: true
        explanation: 保存属于这次请求。它最多等一秒，若原请求先取消，保存也会收到取消信号。
      - answer: 从 context.Background() 派生
        explanation: 这样能限制一秒，但用户提前离开时，原请求的取消信号无法再传给保存操作。
  write:
    type: 理解检查 · 2 / 2
    question: 日志只记录了 POST 返回 context canceled。报价服务可能已经接受了请求。此时怎样避免同一次结算生成两份报价？
    choices:
      - answer: 换一个新的报价编号，立即重试
        explanation: G 组已经写入了 106 元。换编号重试会让接收方把同一笔业务当成两笔。
      - answer: 看到取消就把本次写入标为失败
        explanation: D 和 G 的客户端错误相同，服务端结果不同。还缺少本次报价的落库证据。
      - answer: 按原业务编号查结果，需要重试时沿用原幂等键
        correct: true
        explanation: 若接收方原子地去重并保存结果，同一请求重复到达时可以返回已有报价。即使第一次请求仍在处理，重试也不会再建第二份。
---

> 从一次结算报价出发，沿着两次并发查询和一次 HTTP 写入，理解 Go 的 errgroup 在什么时候取消上下文，以及调用方如何判断写入结果。

用户在购物车里点了「去结算」。商品 99 元，运费 7 元。结算服务需要算出合计金额，保存一份报价，再把报价编号返回给页面。

商品价格和运费可以同时查。于是我们启动两个并发任务，等它们都完成后，再向报价服务发送一次 `POST /quotes`。

把这次调用的结果整理成四行日志。

```text
查询商品价格    99 元
查询运费         7 元
等待查询完成    <nil>
保存报价       context canceled
```

用户还在等，整个请求也没超时。报价服务的访问日志里，甚至找不到这次 POST。

**保存报价时沿用了并发查询的上下文。用 `errgroup.WithContext` 创建任务组后，即使所有查询都成功，`Wait` 返回时，这个上下文也已经取消了。**

<!-- more -->

## 一、代码里只有一个 ctx

Go 服务通常会给一次请求传递一个 `context.Context`，简称上下文。通过它，下游可以知道这次请求还能等多久，以及调用方是否已经放弃等待。

`errgroup` 用来管理一组并发任务。每次调用 `g.Go` 都会启动一个任务，`g.Wait()` 等待这组任务全部返回，并报告组内遇到的第一个非空错误。

下面是结算接口的简化代码。金额用整数元表示，省略三个 HTTP 客户端函数的实现。

```go
func quote(ctx context.Context) error {
    g, ctx := errgroup.WithContext(ctx)
    var price, freight int

    g.Go(func() error {
        n, err := getPrice(ctx)
        price = n
        return err
    })
    g.Go(func() error {
        n, err := getFreight(ctx)
        freight = n
        return err
    })

    if err := g.Wait(); err != nil {
        return err
    }
    return saveQuote(ctx, price+freight)
}
```

先看函数体的第一行。右边的 `ctx` 是调用方传进来的请求上下文。`WithContext` 返回两个值，一个是任务组 `g`，另一个是从原请求派生出来的子上下文。

由于 `g` 是新变量，Go 允许这条[短变量声明](https://go.dev/ref/spec#Short_variable_declarations)复用同一作用域里的参数 `ctx`。执行完这一行，`ctx` 已经指向子上下文。后面三个函数拿到的都是它。

把两个上下文分别叫作 `reqCtx` 和 `lookupCtx`，就能看清原来这段代码的关系。

```mermaid
%%{init: {"flowchart":{"diagramPadding":6,"nodeSpacing":16,"rankSpacing":36,"padding":7}}}%%
flowchart TB
    P["整次结算 · reqCtx"] -->|"派生"| L["并发查询 · lookupCtx"]
    L --> A["查商品"]
    L --> B["查运费"]
    L --> C["存报价"]
```

图中的连线表示上下文的来源。保存报价虽然写在 `Wait` 后面，却和两个查询使用了同一份取消信号。

## 二、两个查询都成功，谁发出了取消信号？

先让用户保持在线。沿着下面的四个步骤，观察商品价格、运费和查询上下文各自在哪一步发生变化。

把任务是否成功和上下文是否有效分开看，就能解释这次调用的结果。

| 检查项 | 它回答的问题 | 本次结果 |
| --- | --- | --- |
| `g.Wait()` | 组内任务有没有返回错误？ | `nil` |
| `lookupCtx.Err()` | 查询阶段的上下文还有效吗？ | `context.Canceled` |
| `reqCtx.Err()` | 整次结算请求还有效吗？ | `nil` |

99 和 7 已经写进本地变量。取消查询上下文不会清空这两个数，所以合计金额仍然是 106。出问题的是发送这 106 元时传给 HTTP 客户端的上下文。

在 [golang.org/x/sync v0.12.0 的实现](https://github.com/golang/sync/blob/v0.12.0/errgroup/errgroup.go#L43-L61)中，`Wait` 先等组内任务全部返回。如果组有取消函数，就用组内记录的错误调用它，然后才把这个错误返回给调用方。

这次没有任务报错，传给取消函数的值是 `nil`。Go 的 [WithCancelCause](https://github.com/golang/go/blob/go1.23.1/src/context/context.go#L252-L266) 明确规定，传入 `nil` 也会执行取消，原因记为 `context.Canceled`。

所以在同一行日志里看到 `waitErr=nil` 和 `lookupCtx.Err()=context canceled` 完全合理。

## 三、保存报价该用哪个上下文？

保留原始请求，给查询组的上下文单独命名。两个查询仍使用 `lookupCtx`。等它们成功，再用 `reqCtx` 调用报价服务。

```go
func quote(reqCtx context.Context) error {
    g, lookupCtx := errgroup.WithContext(reqCtx)
    var price, freight int

    g.Go(func() error {
        n, err := getPrice(lookupCtx)
        price = n
        return err
    })
    g.Go(func() error {
        n, err := getFreight(lookupCtx)
        freight = n
        return err
    })

    if err := g.Wait(); err != nil {
        return err
    }
    return saveQuote(reqCtx, price+freight)
}
```

如果希望保存报价最多用一秒，可以在 `Wait` 成功后，把最后一行换成下面三行。

```go
saveCtx, cancel := context.WithTimeout(reqCtx, time.Second)
defer cancel()
return saveQuote(saveCtx, price+freight)
```

这一秒是给保存阶段的上限。假设原请求只剩 300 毫秒，保存操作也只剩这 300 毫秒。如果从已经取消的 `lookupCtx` 派生，再多给五秒也没有用。父上下文一旦取消，取消信号会传给子上下文。[Go 的取消与期限传播](https://pkg.go.dev/context@go1.23.1#WithTimeout)

之前写 [singleflight 合并查询](/2026/12/07/2026-12-07-go-singleflight-cache-miss/) 时，多个用户共享同一次回源，需要决定某个用户离开后，其他用户能否继续等。这次只有一个用户。要分清的是，同一次结算里哪些工作随查询结束，哪些还要继续。

## 四、如果运费接口先返回 503 呢？

让商品接口先收到请求，暂时不返回价格。此时运费接口返回 HTTP 503，查询函数检查状态码，返回错误 `freight 503`。

```mermaid
%%{init: {"sequence":{"actorMargin":15,"width":56,"height":34,"diagramMarginX":4,"actorFontSize":14,"messageFontSize":13,"messageMargin":23}}}%%
sequenceDiagram
    participant P as 商品任务
    participant G as 任务组
    participant F as 运费任务
    G->>P: 查价格
    G->>F: 查运费
    F-->>G: 报错 503
    G->>P: 取消查询
    P-->>G: 退出
```

这里的取消发生得更早。[任务组记录第一个错误](https://github.com/golang/sync/blob/v0.12.0/errgroup/errgroup.go#L63-L87)时，立即取消查询上下文。商品任务使用了这个上下文，正在等待响应的 HTTP 请求随之结束。等商品任务也退出，`Wait` 才返回运费错误。

**取消是通知，等待结束还需要任务自己返回。** 如果商品任务一直阻塞在一个没有监听取消信号的通道上，另一个任务即使早已失败，`Wait` 也可能一直等下去。

这个案例还有一个排障细节。商品和运费都查到时，`lookupCtx.Err()` 是 `context.Canceled`。运费报错时，它仍然是 `context.Canceled`。想知道是哪一种情况，可以同时记录 `g.Wait()` 的返回值和 [context.Cause(lookupCtx)](https://pkg.go.dev/context@go1.23.1#Cause)。在本例的版本中，后者分别是 `context canceled` 和 `freight 503`。

## 五、用七组 HTTP 请求验证

本地使用 Go 1.23.1 和 `golang.org/x/sync v0.12.0`。用 `httptest.NewServer` 启动一个本地 HTTP 服务，分别提供商品价格、运费和保存报价三个接口。客户端通过真实的 HTTP 连接调用它们。

每组都重新启动服务。保存接口先统计收到的 POST 次数，读到金额 106 后，再写入内存中的报价记录。这个实验没有连接数据库。原请求由程序创建，用户离开的时刻由测试代码调用 `cancel()` 模拟。

| 组别与改变的条件 | Wait 返回值 | 保存调用的结果 | 服务端收到 POST | 已保存金额 |
| --- | --- | --- | --- | --- |
| A · 沿用查询上下文 | `nil` | 已取消 | 0 次 | 无 |
| B · 使用原请求 | `nil` | HTTP 201 | 1 次 | 106 元 |
| C · 给查询上下文再加 5 秒 | `nil` | 已取消 | 0 次 | 无 |
| D · 发送前取消原请求 | `nil` | 已取消 | 0 次 | 无 |
| E · 同 D，再用 WithoutCancel | `nil` | HTTP 201 | 1 次 | 106 元 |
| F · 运费查询失败 | `freight 503` | 跳过保存 | 0 次 | 无 |
| G · 服务端写入后取消原请求 | `nil` | 已取消 | 1 次 | 106 元 |

先对照 A 和 B。两组都查到了 99 和 7，只改变保存函数接收的上下文，服务端收到的请求就从 0 次变成了 1 次。

在 A 组里，`http.NewRequestWithContext` 可以成功构造请求。真正执行 `client.Do` 时，Go 1.23.1 的 [HTTP 传输实现](https://github.com/golang/go/blob/go1.23.1/src/net/http/transport.go#L613-L634)在获取连接前先检查了取消信号，直接返回错误。所以客户端调用过保存函数，服务端却查不到访问记录。

再对照 D 和 E。E 组调用了 `context.WithoutCancel(reqCtx)`。这确实让报价写进去了，但来自原请求的取消信号和截止时间也一起丢掉了。[WithoutCancel 的实现](https://github.com/golang/go/blob/go1.23.1/src/context/context.go#L568-L578)可以直接看到这一点。如果业务要求用户取消结算后不再发起保存，E 组就违背了这个要求。

## 六、收到 context canceled，可以直接重试吗？

把 D 和 G 放在一起。两组都使用正确的 `reqCtx`。我们只移动取消发生的位置。

![D 组在发出请求前取消，接口没有收到请求。G 组在服务端记录 106 元后取消，客户端没有等到响应。](/figures/errgroup-quote-order.svg)

G 组在服务端写入 106 后，通过一个通道通知测试程序。测试程序收到通知，立即取消原请求。此时服务端还没有发送响应。这样无需猜测网络延迟，就能稳定地把取消放在写入和应答之间。

Go 的[出站请求上下文](https://github.com/golang/go/blob/go1.23.1/src/net/http/request.go#L884-L898)会影响获取连接、发送请求和读取响应等多个阶段。客户端等响应时也可能收到取消。客户端可以用 `errors.Is(err, context.Canceled)` 识别被包装过的取消错误。**仅凭这条错误，无法确定报价有没有写入。**

在[订单写入后遇到服务停机](/2026/12/09/2026-12-09-go-http-graceful-shutdown/)的例子里，连接中断也会让调用方拿不到结果。这次服务端始终在运行，调用方提前结束等待，同样没拿到结果。

对于创建报价的 POST，可以给同一次结算分配一个稳定的请求编号，例如 `checkout-42`。

1. 首次提交时，报价服务将请求编号、报价内容和结果一起提交，并对请求编号建立唯一约束。
2. 如果结算服务没拿到响应，先按 `checkout-42` 查询已有结果。即使暂时没查到，原请求也可能还在执行。
3. 业务仍需要这份报价时，沿用同一个编号重试。报价服务遇到重复编号，应核对请求内容，返回原结果或等待原操作完成。同一编号对应的商品或金额发生变化时，应拒绝复用。

这样，即使两次请求先后到达，也只会生成一份报价。这个保证依赖接收方把去重和写入做成一个原子操作。给请求多加一个编号，本身无法防止重复写入。[HTTP 规范对重试的约束](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2)

## 七、如何在生产环境定位？

遇到报价保存失败，可以按同一个请求编号把三个位置的日志串起来。

- **查询结束时**，记录 `Wait` 返回值、`reqCtx.Err()` 和 `context.Cause(lookupCtx)`。如果运费查询已经报错，先查运费接口。
- **发起 POST 前**，记录实际传给 HTTP 客户端的上下文状态和剩余时间。若原请求仍有效，保存使用的上下文却已经取消，重点检查它从哪里派生。
- **报价服务端**，分别记录接收请求和写入提交的结果。没有拿到响应时，按请求编号核实业务记录，再决定是否重试。

可以下载[完整的 Go 实验程序](/examples/errgroup-quote.go)，把它保存到一个空目录，在该目录执行以下命令。最后一行启用了 Go 的数据竞争检测，需要当前平台支持并已安装 C 编译器。若只想复现请求结果，可以去掉 `-race`。

```bash
go mod init example.com/quote
go get golang.org/x/sync@v0.12.0
go run -race errgroup-quote.go
```

脚本会检查两个查询的结果、任务组的取消原因、保存请求的返回值、服务端收到的 POST 次数和最终金额。这里选出最值得放在一起看的三行。`hits` 代表保存接口收到的请求次数，`saved` 为 0 表示没有报价记录。

```text
  Wait  Cause     parent    POST      hits  saved
A ok    canceled  ok        canceled     0      0
D ok    canceled  canceled  canceled     0      0
G ok    canceled  canceled  canceled     1    106
```

A 组可以通过修正传参解决。D 组按用户意愿停止了发送。到了 G 组，报价已经生成，接下来要核对的是这份报价的处理结果。

## 八、理解检查

{% self_check ctx %}
{% self_check write %}
