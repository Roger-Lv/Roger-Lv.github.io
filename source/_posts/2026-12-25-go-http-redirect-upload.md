---
title: "Go HTTP 重定向：上传时，POST 为何变成 GET？"
date: 2026-12-25 14:04:00
categories: 后端
tags: [Go, http, 架构设计]
description: "上传调价表收到 200，任务列表却是空的。用 Go 复现少写一个斜杠引起的重定向，再解释为什么改用 307 后，内存里的 CSV 能提交，磁盘上的同一份文件却停在原地。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
mermaid: true
quizzes:
  response:
    type: 理解检查 · 1 / 2
    question: 调价工具发出了 POST，最后拿到 200 和空列表。想确认这个 200 对应哪次请求，先看哪里？
    choices:
      - answer: 最初传给 Do 的 req.Method
        explanation: 它记录了调用方想发出的 POST。客户端跟随重定向时会构造另一个请求。
      - answer: 响应里的 resp.Request.Method 和 resp.Request.URL.Path
        correct: true
        explanation: 它们描述产生最终响应的请求。若看到 GET 和 /imports/，就能解释为什么收到的是列表。
      - answer: 上传前计算的 CSV 长度
        explanation: 长度能说明第一份请求准备了多少数据，无法说明最后一次请求用了什么方法。
  replay:
    type: 理解检查 · 2 / 2
    question: 入口返回 307。CSV 由 os.Open 打开，已准确设置 ContentLength，未提供 GetBody。按文中的 Go 版本，目标接口能收到几次 POST？
    choices:
      - answer: 一次，307 要求保留原方法
        explanation: 只有跟随重定向时才需要保留方法。客户端还得能重新取得请求体。
      - answer: 一次，客户端可以按长度把文件指针移回开头
        explanation: 长度没有提供重新读取数据的方法。Go 不会在这里自动调用文件的 Seek。
      - answer: 零次，调用方拿到原来的 307
        correct: true
        explanation: 客户端发现请求体非空且缺少 GetBody，直接返回第一份响应。这一次甚至不会调用 CheckRedirect。
---

> 从一次商品调价表上传，理解 HTTP 重定向中的请求方法、请求体重放，以及 Go 客户端如何判断一次写入是否成功。

运营同学上传了一份调价表。页面提示提交成功，接口日志里也有一条 `200 OK`。几分钟后打开任务列表，里面却一条记录都没有。

如果负责创建任务的函数连一次都没有执行，这个 200 是谁返回的？

**这次上传触发了重定向。Go 客户端随后发起了一次 GET，成功的是查询任务列表。**

<!-- more -->

## 1. 一个没有创建的调价任务

假设我们给商品系统提供一个批量调价接口。这次只调整两件商品的价格，金额以分为单位。下面这份 CSV 连同最后一个换行符，一共 30 字节。

```csv
sku,price_cents
A,1290
B,1590
```

同一个地址 `/imports/` 支持两种操作。

- `POST /imports/` 接收 CSV，创建导入任务，返回 `201 Created` 和 `{"id":"I-101"}`。
- `GET /imports/` 查询任务列表。还没有任务时，返回 `200 OK` 和 `{"items":[]}`。

后台会异步处理调价任务。这里先把成功的标准定清楚，拿到任务编号表示任务已经创建，价格什么时候生效要再看任务状态。

服务端使用 Go 标准库的 HTTP 路由器 `ServeMux`。它根据请求路径找到对应的处理函数。

```go
mux := http.NewServeMux()
mux.HandleFunc("/imports/", handler)
```

注意路径末尾的 `/`。客户端配置里少写了这一个字符，请求发往 `/imports`。

只注册了以斜杠结尾的子树路径时，Go 的路由器会检查补上斜杠能否匹配。在这个例子里可以匹配，于是路由器直接返回 `301 Moved Permanently`，并在响应头 `Location` 里写入 `/imports/`。创建任务的函数还没有收到请求。[Go 1.23.1 的路由匹配实现](https://github.com/golang/go/blob/go1.23.1/src/net/http/server.go#L2603-L2669)

接下来很容易产生一个误解，认为服务端只是帮忙补上了斜杠，然后继续执行原来的 POST。

实际上，第一轮请求到这里已经结束了。接下来由客户端决定是否访问新地址，以及用什么方式访问。打开服务端的访问日志，可以把两次请求分开看。

```text
POST /imports   301
GET  /imports/  200
```

调价工具只调用了一次 `client.Do(req)`，默认情况下它会跟随这次跳转。调用方拿到的是第二行的响应。此时即使把判断条件从 `err == nil` 改为“状态码属于 2xx”，空列表仍然会被当作上传成功。

排查时可以在 `Do` 返回后打印几项信息。

```go
resp, err := client.Do(req)
if err != nil {
    return err
}
defer resp.Body.Close()

log.Printf("sent=%s %s final=%s %s status=%d",
    req.Method, req.URL.Path,
    resp.Request.Method, resp.Request.URL.Path,
    resp.StatusCode)
```

最初的 `req` 和最终的 `resp.Request` 放在一起，能直接看出方法从 POST 变成了 GET。要还原中间每一跳，还需要查看入口日志。

{% self_check response %}

## 2. 哪些重定向会保留 POST？

HTTP 用不同的 3xx 状态码表达重定向的目的。下面只讨论一次带有 `Location` 的同站跳转，起始请求是带文件的 POST，客户端使用 Go 1.23.1 的 `net/http`。

| 状态码 | 服务端希望表达什么 | Go 客户端跟随时发出什么 |
| --- | --- | --- |
| 301 / 302 | 地址永久 / 临时变更 | GET，不带原文件 |
| 303 | 到另一个地址查看结果 | GET，不带原文件 |
| 307 / 308 | 地址临时 / 永久变更，保留方法 | POST，需要重新提供原文件 |

出于历史兼容性考虑，HTTP 规范允许客户端在跟随 301、302 时把 POST 改成 GET。Go 选择了这一行为。307、308 则明确要求客户端在自动跟随时保留请求方法。[RFC 9110 第 15.4 节](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.4) · [Go 的 redirectBehavior](https://github.com/golang/go/blob/go1.23.1/src/net/http/client.go#L508-L537)

那么，POST 之后改用 GET 有什么实际用途？

假设运营同学通过浏览器提交表单。我们希望提交完成后展示任务详情，刷新页面时只需重新查询任务。服务端可以在**已经创建任务之后**返回 303，将浏览器引导到这条任务的详情页。这种做法通常称为 Post/Redirect/Get。

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant S as 调价服务
    participant D as 任务表
    B->>S: POST /imports/
    S->>D: 写入任务 I-101
    D-->>S: 提交成功
    S-->>B: 303 指向任务详情
    B->>S: GET /imports/I-101
    S-->>B: 200 返回任务详情
```

这张图和前面的故障都有 POST、GET 和最后的 200。区别在于返回重定向时，任务表里有没有那一行记录。

如果直接把入口的 301 换成 303，任务依然不会创建。因为负责补斜杠的路由器还没有执行写入。要让新地址接收文件，可以试试 307。

## 3. 同样是 307，为什么只有内存里的 CSV 传到了新地址？

我们暂时不改客户端的地址，在服务端显式注册 `/imports`，让它返回 307。目标地址仍然是 `/imports/`。

```go
mux.Handle("/imports",
    http.RedirectHandler("/imports/", http.StatusTemporaryRedirect))
```

第一次测试时，用 `bytes.NewReader(data)` 读取内存里的 30 字节。新地址收到 POST，任务创建成功。

第二次测试把相同的内容保存到磁盘，用 `os.Open` 打开文件，直接把得到的 `*os.File` 传给 `http.NewRequest`。两次都指定 `ContentLength = 30`，这一次客户端却拿到了入口的 307。目标地址没有收到任何请求。

### 3.1 发送过的请求体从哪里再读一次？

可以把请求体理解成一条顺序读取的数据流。第一轮发送时，HTTP 客户端从流里读出 CSV。等响应回来，这条流可能已经读到了末尾，甚至已经被关闭。

如果要向新地址再发一次 POST，就需要从第一个字节重新读取文件。这个过程叫作**请求体重放**。

Go 在 `http.Request` 中提供了一个可选函数 `GetBody`。每次调用它，都应当得到一份可以独立读取相同内容的新请求体。

```mermaid
flowchart TB
    A["收到 307 或 308"] --> B{"能重新取得请求体吗？"}
    B -->|"没有 GetBody"| C["返回原响应"]
    B -->|"有 GetBody"| D["打开一份新的请求体"]
    D -->|"打开失败"| E["返回错误"]
    D -->|"打开成功"| F{"跳转策略允许吗？"}
    F -->|"允许"| G["向新地址发送 POST"]
    F -->|"主动停止"| H["保留原响应"]
```

图里假定原请求体非空、目标地址有效，跳转策略只考虑允许和主动保留原响应两种情况。Go 先决定能否重放，然后才会调用 `CheckRedirect` 检查跳转策略。缺少 `GetBody` 时，客户端直接把 307 或 308 交回调用方，`err` 仍为 `nil`。因此，只在 `CheckRedirect` 里打日志，还会漏掉这一类响应。[Go 客户端跟随重定向的顺序](https://github.com/golang/go/blob/go1.23.1/src/net/http/client.go#L658-L699) · [停止跟随时的返回值](https://github.com/golang/go/blob/go1.23.1/src/net/http/client.go#L731-L743)

### 3.2 为什么换个读取方式就改变了行为？

`http.NewRequest` 能识别 `*bytes.Buffer`、`*bytes.Reader` 和 `*strings.Reader`，并为它们设置 `GetBody`。如果把 `*os.File` 直接传进去，即使文件支持 `Seek`，构造函数也不会自动设置这个字段。[Go 1.23.1 请求构造源码](https://github.com/golang/go/blob/go1.23.1/src/net/http/request.go#L927-L972)

还可以做一个更小的对照实验。文件都不用落盘，只把 `bytes.NewReader(data)` 换成 `io.NopCloser(bytes.NewReader(data))`。里面仍然是同一份数据，但构造函数看到的具体类型变了，自动设置 `GetBody` 的逻辑也就没有执行。

**`ContentLength` 回答的是有多少字节，`GetBody` 回答的是如何重新取得这些字节。**

如果协议确实要求跟随 307，应先限定可信的跳转目标，避免把调价表发给其他站点。对于较大的文件，可以保存一份本次请求独占的文件快照。首次请求读取它，重放时再打开一次。

```go
// req 的初始 Body 来自这份快照，size 是快照的字节数。
req.ContentLength = size
req.GetBody = func() (io.ReadCloser, error) {
    return os.Open(snapshot)
}
```

这里有一个前提。第一次打开文件到所有请求结束期间，快照的路径和内容都要保持不变。假如所有人都上传到同一个 `prices.csv`，第二次打开时就可能读到另一批商品的价格。即使两份文件一样长，客户端也发现不了这次替换。

{% self_check replay %}

## 4. 用 12 组本地实验验证

[下载完整的 Go 实验程序](/examples/import-redirect.go)。程序只使用标准库，运行时通过 `httptest.NewServer` 启动本地 HTTP 服务，无需准备数据库或 CSV 文件。

```bash
go run import-redirect.go
```

我在 macOS arm64 上使用 Go 1.23.1 运行了下面 12 组用例。每组从零个任务开始，创建操作由计数器模拟。程序在路由器前读取并校验每次到达的请求体，记录方法、路径和字节数，再把内容交还给路由器。跳转策略除了专门拦截 301 的一组，都会放行本例的单次跳转。

| 入口与请求体 | 下一跳 | 状态码 | 任务数 |
| --- | --- | --- | --- |
| 直接请求 `/imports/`，文件 | 无 | 201 | 1 |
| 自动补斜杠 301，内存 | GET，0 B | 200 | 0 |
| 显式 302，内存 | GET，0 B | 200 | 0 |
| 写入前返回 303，内存 | GET，0 B | 200 | 0 |
| 307，内存 | POST，30 B | 201 | 1 |
| 308，内存 | POST，30 B | 201 | 1 |
| 307，文件 | 无 | 307 | 0 |
| 308，文件 | 无 | 308 | 0 |
| 307，内存外包一层 `NopCloser` | 无 | 307 | 0 |
| 307，重新打开快照 | POST，30 B | 201 | 1 |
| 收到 301 后主动停止 | 无 | 301 | 0 |
| 两个路径共用处理函数，文件 | 无 | 201 | 1 |

截取其中三行输出。`replay` 表示请求是否设置了 `GetBody`，`hooks` 是 `CheckRedirect` 的调用次数，`jobs` 是实际创建的任务数。

```text
307-bytes       replay=true  hooks=1 | POST /imports 30B -> POST /imports/ 30B | 201 jobs=1
307-file        replay=false hooks=0 | POST /imports 30B | 307 jobs=0
307-reopened    replay=true  hooks=1 | POST /imports 30B -> POST /imports/ 30B | 201 jobs=1
```

三组实验中，第一次 POST 都带着完整的文件到达了入口。第二组连检查跳转策略的机会都没有。给它补上 `GetBody` 后，第三组才出现第二次 POST。

还有一笔容易漏算的开销。第三组虽然只建了一个任务，服务端却读到了 `30 + 30 = 60` 字节的请求体。直接访问目标地址只读到 30 字节。

这是本实验在 HTTP 请求体层面观察到的字节数，未计入请求头和传输协议开销。为了验证内容，实验服务在返回跳转前读完了整个文件。真实网关可能提前响应，不能据此推断每次重定向都会让上传耗时翻倍。

## 5. 如何设计上传接口？

### 5.1 尽量让一次上传只发送一次文件

回到最初的问题。如果服务端和客户端都由我们维护，最简单的修复就是把调价工具里的地址改成 `/imports/`。

如果还有一批旧客户端在使用 `/imports`，可以在服务端把两个入口交给同一个处理函数。下面用 Go 1.22 引入的 `{$}` 标记路径结尾，避免把 `/imports/I-101` 这样的详情路径也匹配进来。[ServeMux 路径规则](https://pkg.go.dev/net/http@go1.23.1#ServeMux)

```go
mux.HandleFunc("/imports", handler)
mux.HandleFunc("/imports/{$}", handler)
```

```mermaid
flowchart TB
    A["旧客户端 POST /imports"] --> C["创建任务的处理函数"]
    B["新客户端 POST /imports/"] --> C
    C --> D["校验调价表"]
    D -->|"通过"| E["提交任务记录"]
    D -->|"不通过"| F["返回校验错误"]
    E -->|"提交成功"| G["201 和任务编号"]
```

图中两个入口是两种可选的调用方式。无论哪种，单次操作都只经过一个入口。实验最后一组直接拿磁盘文件请求旧地址。只发送了 30 字节，拿到了 201 和任务编号。

### 5.2 让客户端核对创建回执

调价接口约定成功后直接返回 201 和任务编号。对于这种不需要跳转的写接口，可以给它单独配置一个客户端，把意料之外的跳转暴露出来。

```go
client := &http.Client{
    Timeout: 30 * time.Second,
    CheckRedirect: func(next *http.Request, via []*http.Request) error {
        return http.ErrUseLastResponse
    },
}
```

`http.ErrUseLastResponse` 会让调用方拿到上一份响应，响应体仍然打开，返回的错误为 `nil`。要记得关闭响应体，并继续检查状态码。[Go Client 与 CheckRedirect 文档](https://pkg.go.dev/net/http@go1.23.1#Client)

调价工具可以按下面的顺序处理回执。

1. 检查 `Do` 返回的错误。发生超时或断连时，先把这次提交标记为结果待确认。
2. 收到响应后，核对最终请求的方法、目标路径和约定的 `201`。若收到 3xx，记录跳转目标的站点和路径，检查路由配置。
3. 解析响应体，确认任务编号存在，再向运营同学展示“已创建任务 I-101”。如果响应不完整，保留本次提交记录以便对账。

### 5.3 没拿到编号，能直接再传一次吗？

考虑另一种失败。任务表已经写入 `I-101`，服务端还没来得及把编号发回来，连接就断开了。这时调价工具同样拿不到编号，再提交一次就可能创建两个任务。

`GetBody` 只能帮我们重新读取文件。要保证同一批调价只创建一个任务，还得让服务端识别重复提交。

一种做法是由调价工具在第一次发送前生成批次号，重试时沿用。服务端为“商户编号、批次号”建立联合唯一约束，在创建任务时一并写入文件摘要。再次收到同一批次时，若摘要相同就返回已有任务编号，若摘要不同就拒绝本次提交。

客户端超时后可以先按批次号查询。即使查询时第一次写入还没提交，用相同批次号重试时，数据库的唯一约束仍然能防止创建两个任务。至于后台调价执行到一半失败后怎样恢复，还需要任务执行器另外处理。

## 6. 线上排查的三处日志

如果又有同学反馈“上传成功却找不到任务”，我会先用同一个批次号核对三处记录。

- **调价工具**记录最初和最终的请求方法、路径、响应码，以及解析到的任务编号。
- **入口网关**记录两种路径各自的访问量、3xx 状态码和脱敏后的跳转目标。日志里不需要保存 CSV 内容和带签名的查询参数。
- **任务服务**记录创建请求是否到达、事务是否提交，以及批次号最终对应的任务编号。

如果入口出现大量 `POST /imports 301`，紧接着是 `GET /imports/ 200`，先检查路径和客户端的跳转行为。如果只看到 `POST /imports 307`，就检查请求体能否重放，以及客户端是否允许跟随。若已经查到任务编号，则继续看任务执行记录。

之前写过的[对账单流式导出](/2026/12/22/2026-12-22-go-http-streaming-csv-export/)中，200 发出后，文件还有可能没写完。[服务停机时的在途请求](/2026/12/09/2026-12-09-go-http-graceful-shutdown/)里，数据库已经提交，响应却可能没送达。这次的情况更早，创建任务的代码一次都没有执行。

排查这类问题时，先把状态码和请求对应起来。**这次调价操作里，唯一返回 200 的请求，根本没有携带调价表。**
