---
title: "HTTP 流式导出：对账单少了一笔，为什么下载仍然返回 200？"
date: 2026-12-22 14:02:00
categories: 后端
tags: [Go, http, 架构设计]
description: "第三笔明细读取失败，客户端却成功下载了一份格式正确的 CSV。通过 Go 的七组 HTTP/1.1 实验，理解响应提交、分块传输、失败中断和对账文件发布。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  end:
    type: 理解检查 · 1 / 2
    question: 状态码是 200，响应体读完没有报错，CSV 也能解析出两笔。现在能确定什么？
    choices:
      - answer: 数据库查询一定正常结束了
        explanation: 服务端读第三笔出错后直接返回，也能得到同样的响应。协议没有传递查询结果集的结束原因。
      - answer: 这条分块响应正常结束，收到的两笔符合 CSV 格式
        correct: true
        explanation: 这两项检查都成立。要判断是否漏单，还需核对本账期应当包含的明细。
      - answer: 再下载一次，两份内容相同就能证明没有漏单
        explanation: 如果同一个故障稳定发生在第三笔，重试仍会得到前两笔。两次结果相同只说明它们彼此一致。
  retry:
    type: 理解检查 · 2 / 2
    question: 客户端拿到 27 字节和 unexpected EOF，服务重试后提供了一份完整的 36 字节文件。应该怎样保存？
    choices:
      - answer: 另写一份临时文件，完整接收并核对后再替换
        correct: true
        explanation: 第二次给出的是从头开始的整份文件。验证通过前，旧的正式文件仍应保持可用。
      - answer: 把 36 字节追加到原来的 27 字节后面
        explanation: 这样会得到 63 字节，把表头和前两笔各写两次。重试接口没有约定从中断位置续传。
      - answer: 先发布能解析的两笔，稍后再补一笔
        explanation: 使用方可能在补齐之前就拿这份文件入账。只允许下载已完成的账单，临时文件才不会被当成正式结果。
---

> 从一次对账单下载出发，分析 Go 服务在发送部分数据后遇到查询错误时，客户端能观察到什么，以及如何避免发布一份不完整的文件。

财务人员在后台查看昨天的收款记录。页面上有 3 笔，合计 80 元。

点击「导出对账单」，浏览器提示下载完成。用表格软件打开文件，里面只有 2 笔，合计 64 元。

负责导出接口的同事检查了访问日志，这次请求返回了 `200 OK`。负责下载程序的同事也确认，读取响应体和解析 CSV 都没有报错。

少的 16 元去哪了？

这笔钱仍然在账上。导出服务读到第三笔时出现了错误，记录日志后直接返回。前两笔已经发给客户端，HTTP 服务又按正常流程结束了响应。

**客户端完整地接收了服务端发出的内容，但服务端没有生成完整的对账单。**

<!-- more -->

## 1. 一次对账单导出

假设商户昨天有以下三笔收款。账期已经结束，明细不再变化，导出时按流水号排序。

| 流水号 | 金额（分） | 金额（元） |
| --- | ---: | ---: |
| 101 | 3900 | 39 |
| 102 | 2500 | 25 |
| 103 | 1600 | 16 |

CSV 是一种用逗号分隔字段的文本格式。为了方便对照，文件只保留流水号和以分为单位的金额。

```text
id,cents
101,3900
102,2500
103,1600
```

这份文件很小，一次查完就可以了。如果一个商户每天有上百万条流水，把所有记录都放在应用内存里，再生成一份同样大的文件，导出请求多了就容易占用大量内存。

一种常见的做法是，**每查到一批记录，就把这一批写入 HTTP 响应**。客户端收到前一批数据时，服务端还可以继续查询。这就是流式导出。

### 1.1 先发送前两笔

为了观察两批数据之间发生了什么，把每批大小设为两笔。下面是第一批的 Go 代码，`w` 是当前请求的 `http.ResponseWriter`，服务端通过它向客户端写入响应。

```go
w.Header().Set("Content-Type", "text/csv")
out := csv.NewWriter(w)

err := out.WriteAll([][]string{
    {"id", "cents"},
    {"101", "3900"},
    {"102", "2500"},
})
if err != nil {
    panic(http.ErrAbortHandler)
}
if err := http.NewResponseController(w).Flush(); err != nil {
    panic(http.ErrAbortHandler)
}
```

这里有两层缓冲。

- `csv.Writer` 负责把字段编码成一行行文本。`WriteAll` 写完这批记录后，会把缓冲的数据交给底层的 `w`，并返回写入错误。
- HTTP 服务还可以暂存这些字节。调用 `Flush`，要求它把已缓冲的数据向客户端发送。实际经过代理时，代理仍可能缓冲响应。

为了看清分界，后面的实验用 Go 客户端直接连接本机服务。第一批发出后，文件表头和前两笔各占 9 字节，每行末尾都有一个换行符 `\n`，共 27 字节。

[Go 1.23.1 的 CSV 写入实现](https://github.com/golang/go/blob/go1.23.1/src/encoding/csv/writer.go#L122-L146) · [HTTP 刷新响应的接口](https://pkg.go.dev/net/http@go1.23.1#Flusher)

### 1.2 查询下一批时发生错误

现在，服务端准备读取流水 103。假设此时查询出错，处理请求的函数执行下面的代码。

```go
if err != nil {
    log.Printf("read statement: %v", err)
    return
}
```

从业务代码来看，发现错误、记录日志、结束处理，似乎没有遗漏。问题出在最后一个 `return`。

Go 的 HTTP 处理函数通常写成 `func(w http.ResponseWriter, r *http.Request)`。这个函数没有返回值。HTTP 服务无法从一次普通的返回中得知查询失败。查询失败后直接返回，与所有记录写完后正常返回，在调用方看来是同一种退出方式。

## 2. 为什么 HTTP 和 CSV 都没有报错？

先看状态码，再看响应体，最后看文件内容。三者的判断依据各不相同。

### 2.1 第一批数据已经确定了状态码

Go 服务没有显式调用 `WriteHeader` 时，第一次向 `ResponseWriter` 写入正文，会隐式提交 `200 OK`。这里说的提交，是指本次响应的最终状态码已经确定。字节实际发到网络上还可能经过缓冲。

当读取流水 103 失败时，这个决定早已做完。即使换成下面的代码，也无法把已经发出的 `200` 改成 `500`。

```go
if err != nil {
    w.WriteHeader(http.StatusInternalServerError)
    return
}
```

在 Go 1.23.1 中，[第一次写入会设置默认状态码](https://github.com/golang/go/blob/go1.23.1/src/net/http/server.go#L1687-L1692)。[重复提交最终状态码](https://github.com/golang/go/blob/go1.23.1/src/net/http/server.go#L1193-L1204)时，标准库记录一条日志，随后忽略这次调用。

这里还要注意一个区别。上面只调用了 `WriteHeader`。如果换成 `http.Error(w, "export failed", 500)`，它还会[向正文写入错误文本](https://github.com/golang/go/blob/go1.23.1/src/net/http/server.go#L2235-L2252)。前面的 CSV 已经发出，这段文字可能被拼到文件末尾。

### 2.2 谁给这 27 字节补上了结尾？

这次请求使用 HTTP/1.1。服务端事先没有声明正文长度，又在写完之前刷新了响应。实验中，Go 选择了分块传输，响应头中可以看到 `Transfer-Encoding: chunked`。

分块传输允许服务端一边生成内容，一边告诉客户端接下来这一块有多长。每块数据前面写一个十六进制长度。最后发出一个长度为 0 的块，表示数据发完了。

第一块有 27 字节，十六进制写成 `1b`。如果读取第三笔成功，还会有一个 9 字节的数据块。下面是本地实验取到的响应体，保留了分块标记，用转义字符显示换行。

```text
1b\r\nid,cents\n101,3900\n102,2500\n\r\n
9\r\n103,1600\n\r\n
0\r\n\r\n
```

前两行分别表示两个数据块。CSV 自己的换行是 `\n`，外层分块使用 `\r\n`。最后一行是本例中没有尾部字段时的结束标记。为方便阅读，每块单独排了一行。

如果服务端读取第三笔失败，直接 `return`，客户端会收到什么？

```text
1b\r\nid,cents\n101,3900\n102,2500\n\r\n
0\r\n\r\n
```

**第二个数据块消失了，结束标记却还在。**

沿着 Go 1.23.1 的 HTTP/1.1 源码，可以看到三个连续动作。

1. [请求处理函数正常返回](https://github.com/golang/go/blob/go1.23.1/src/net/http/server.go#L2091-L2098)后，服务端调用 `finishRequest`。
2. [`finishRequest` 刷新剩余数据](https://github.com/golang/go/blob/go1.23.1/src/net/http/server.go#L1708-L1718)，并调用分块写入器的 `close` 方法。
3. [`chunkWriter.close` 写入零长度块](https://github.com/golang/go/blob/go1.23.1/src/net/http/server.go#L406-L421)，随后结束这条响应。

对 HTTP 客户端来说，这是一条正常结束的消息。[HTTP/1.1 分块传输规范](https://www.rfc-editor.org/rfc/rfc9112.html#section-7.1)规定了怎样识别数据块的结尾，并不知道商户当天有几笔收款。

### 2.3 只有两笔的对账单也符合 CSV 格式

客户端拿到的文件如下。

```text
id,cents
101,3900
102,2500
```

每行都有两个字段，金额可以正常解析，最后一行也完整结束了。如果这个商户当天本来就只有两笔收款，这份文件完全正确。

这就带来了一个更具体的问题。**只有这份文件，能否判断第三笔到底是不存在，还是没有导出来？**

{% self_check end %}


## 3. 已经发出 200，怎样让客户端发现失败？

如果客户端一定要边生成边下载，第三笔出错时，我们仍然可以中断正在发送的响应，让客户端在读取正文时发现错误。

对于 Go 标准库的 HTTP 服务，可以在当前请求的处理函数中使用 `http.ErrAbortHandler`。

```go
// 仅用于本例中已经发送了部分正文的错误分支。
if err != nil {
    log.Printf("statement=%s export failed: %v", statementID, err)
    panic(http.ErrAbortHandler)
}
```

这里的 `panic` 有明确的处理方。Go 的 HTTP 服务会在请求处理函数外层捕获它。在本例的 HTTP/1.1 连接中，服务端关闭连接，跳过正常返回时写结束块的流程。使用这个特定的值，还可以避免标准库为这次主动中断打印调用栈，因此业务代码需要自己记录原因。

![同一笔导出在正常写完、出错后返回和主动中断时的分块差异。直接返回仍有结束块，主动中断没有。](/figures/csv-chunked-end.svg)

客户端已经收完第一块，接下来还要读下一块的长度。连接却在这时关闭了。Go 的[分块读取器](https://github.com/golang/go/blob/go1.23.1/src/net/http/internal/chunked.go#L155-L166)会把此处遇到的文件结束信号 `EOF` 转换为 `io.ErrUnexpectedEOF`，表示数据提前结束。

这个做法有几个条件。

- 服务使用 Go 的 `net/http`，中断发生在处理请求的同一个 goroutine 中。不要在另一个后台 goroutine 里照搬这行代码。
- 如果框架的恢复中间件提前捕获了 `panic`，需要让 `http.ErrAbortHandler` 继续传到外层。吞掉它再正常返回，很可能重新写出结束块。
- 图中画的是一次直接连接的 HTTP/1.1 分块响应。HTTP/2 对应的是重置流。经过网关时，需要另外验证网关和最终下载端如何处理上游中断。

[Go HTTP Handler 的中断约定](https://github.com/golang/go/blob/go1.23.1/src/net/http/server.go#L78-L89) · [RFC 9112 对不完整消息的处理](https://www.rfc-editor.org/rfc/rfc9112.html#section-8)

### 3.1 客户端要检查哪一个错误？

下面这段 Go 代码里，有两次容易混淆的错误检查。

```go
resp, err := client.Get(url)
if err != nil {
    return err
}
defer resp.Body.Close()

if resp.StatusCode != http.StatusOK {
    return fmt.Errorf("export: %s", resp.Status)
}

n, err := io.Copy(tmp, resp.Body)
if err != nil {
    return fmt.Errorf("downloaded %d bytes: %w", n, err)
}
```

`client.Get` 拿到响应头后就可以返回。此时，即使 `err == nil`，正文也可能还没读完。对于上面的中断场景，真正报告错误的是后面的正文读取。

`tmp` 是一个新建的临时文件。即使 `io.Copy` 返回错误，前 27 字节也可能已经写了进去。调用方需要负责关闭和清理失败的临时文件。只有正文读取、文件关闭和业务校验都成功后，才把它放到正式位置。

这与[上次讨论的 Go 服务停机问题](/2026/12/09/2026-12-09-go-http-graceful-shutdown/)有一个区别。上次请求已经写入订单，客户端还没收到响应头。这次客户端已经拿到了 `200`，仍然需要判断后续数据有没有传完。

[Go 客户端读取响应体的时机](https://github.com/golang/go/blob/go1.23.1/src/net/http/response.go#L30-L67) · [`io.Copy` 的返回值](https://pkg.go.dev/io@go1.23.1#Copy)

## 4. 七组本地实验

为了验证前面的过程，我用 Go 1.23.1 在本机启动了一个 HTTP/1.1 服务。程序给客户端的 TCP 连接加了一层记录逻辑，在 HTTP 库去掉分块标记之前，先保留服务端实际发回的字节。

下载 [完整的 Go 实验程序](/examples/http-csv-export.go)，在文件所在目录执行以下命令。示例只依赖标准库。

```bash
go run http-csv-export.go
```

明细及第三笔读取失败的条件由代码模拟。CSV 编码、HTTP 服务、回环连接、响应读取和文件内容解析均实际执行。最后两组先在内存中生成文件，下一节会说明这种做法。

下表是本机连续运行 10 次得到的一致结果。字节数只计算去掉 HTTP 分块标记后的正文，笔数不含表头。为方便观察，实验会尝试解析读取出错时已经收到的字节，正式下载程序应当丢弃这份结果。

| 场景 | 状态码 | 正文字节数 | 可解析笔数 | 读取正文 |
| --- | ---: | ---: | ---: | --- |
| `three`，正常导出三笔 | 200 | 36 | 3 | 正常 |
| `two`，账期确实只有两笔 | 200 | 27 | 2 | 正常 |
| `return`，读第三笔失败后返回 | 200 | 27 | 2 | 正常 |
| `late500`，失败后再写 500 | 200 | 27 | 2 | 正常 |
| `abort`，失败后中断响应 | 200 | 27 | 2 | `unexpected EOF` |
| `prepare`，生成阶段失败 | 500 | 14 | — | 正常读完错误信息 |
| `retry`，重新生成成功 | 200 | 36 | 3 | 正常 |

最值得比较的是 `two` 和 `return`。两种情况下，客户端收到的 27 字节正文完全一样，连外层的分块长度和结束标记都一样。

再看 `abort` 和 `prepare`。前者的状态码是 200，读正文时却报了错。后者状态码是 500，正文 `export failed\n` 共 14 字节，可以正常读完。

**请求返回什么状态、HTTP 消息有没有传完、账单明细有没有导全，分别需要不同的证据。**

{% self_check retry %}

## 5. 什么时候可以安全地提供下载？

假设财务人员下载对账单后，会直接把文件交给另一个系统入账。这个系统未必会像我们自己的 Go 客户端一样检查每一次读取错误。对于这类业务，更稳妥的办法是把生成文件和提供下载分成两个步骤。

### 5.1 小文件先在内存中生成

仍然使用刚才的三笔流水，只改变第一批数据写入的位置。

```go
var tmp bytes.Buffer
if err := generate(&tmp, nil, mode); err != nil {
    http.Error(w, "export failed", http.StatusInternalServerError)
    return
}

w.Header().Set("Content-Type", "text/csv")
w.Header().Set("Content-Length", strconv.Itoa(tmp.Len()))
if _, err := tmp.WriteTo(w); err != nil {
    panic(http.ErrAbortHandler)
}
```

这里沿用实验中的 `generate` 函数，第二个参数传 `nil`，表示生成过程中不刷新 HTTP 响应。`mode` 只负责选择实验场景。

第三笔读取失败时，27 字节仍然只在服务端的内存里。此时还没有向 `w` 写入任何正文，可以返回一个完整的 500 响应。

重新生成成功后，服务端知道本次文件有 36 字节，可以设置 `Content-Length: 36`。如果传输中途断开，客户端只收到 27 字节，就能根据声明的长度发现异常。

这里有一个前提。生成函数要能识别数据源的错误。如果程序把查询中断当成正常结束，最终写入 `Content-Length: 27`，客户端仍然会接受这 27 字节。

例如，使用 Go 的 `database/sql` 时，`rows.Next()` 返回 `false` 有两种原因。结果集读完了，或者准备下一行时出错了。需要在循环后调用 `rows.Err()` 区分两者。

```go
defer rows.Close()
for rows.Next() {
    var id, cents int64
    if err := rows.Scan(&id, &cents); err != nil {
        return err
    }
    record := []string{strconv.FormatInt(id, 10), strconv.FormatInt(cents, 10)}
    if err := out.Write(record); err != nil {
        return err
    }
}
if err := rows.Err(); err != nil {
    return err
}
out.Flush()
return out.Error()
```

这段代码展示单个查询结果集的处理方式。`rows.Err()` 检查读取明细时的错误，`out.Error()` 检查 CSV 写入时的错误。如果底层是文件或对象存储，还要检查关闭文件或完成上传时返回的错误。

[`Rows.Next` 与 `Rows.Err`](https://pkg.go.dev/database/sql@go1.23.1#Rows.Next) · [`csv.Writer.Flush` 与 `Error`](https://pkg.go.dev/encoding/csv@go1.23.1#Writer.Flush) · [HTTP/1.1 消息长度](https://www.rfc-editor.org/rfc/rfc9112.html#section-6.3)

### 5.2 大文件先写到私有位置

如果文件有几个 GB，把全部内容留在内存里又回到了最初的问题。可以让后台进程分批查询、分批写入私有文件。文件生成期间，下载接口只返回任务状态。

假设任务 701 对应一份已经封账的明细。封账时，结算系统独立记录了这个账期共有 3 笔收款，总金额为 8000 分。两次导出尝试使用不同的文件路径。

```text
statements/701/
├── attempt-a/statement.csv    2 笔，生成失败
└── attempt-b/statement.csv    3 笔，核对通过
```

后台进程完成写入、关闭文件并核对结果后，在同一次数据库更新中记录文件地址和就绪状态。下载接口只允许访问就绪记录指向的文件。即使第一次的临时文件还没有清理，用户也拿不到它。

如果后台进程在文件写完后、更新任务之前退出，调度器可以在租约过期后重新分配任务。新进程重新生成一份文件，旧进程恢复后也不能覆盖新结果。有关如何在更新条件中校验领取版本，可以参考[之前的导出任务租约实验](/2026/12/12/2026-12-12-postgresql-job-lease-generation/)。

还要注意核对数据的来源。假设程序一边写 CSV，一边累加了两笔得到 6400 分，再拿这个数字与刚写出的文件比较，当然能对上。

本例可以发现少了 1600 分，是因为我们还有一份**同一商户、同一账期、同一统计口径下独立生成的封账汇总**。笔数和总金额也有局限，两笔金额相同的流水发生一笔重复、一笔遗漏时，这两项仍然可能相等。要求逐笔一致时，还要按流水号核对明细及金额。

## 6. 生产环境中怎样发现这类问题？

访问日志里只统计 HTTP 500 的数量，会漏掉前面的 `return`、`late500` 和 `abort` 三种情况。可以用同一个导出任务 ID 关联以下记录。

| 观察位置 | 建议记录的内容 | 用途 |
| --- | --- | --- |
| 数据源 | 账期、预期笔数及金额、最后成功读取的流水号、查询错误 | 判断从哪一笔开始缺失 |
| 生成过程 | 实际写入笔数及金额、文件关闭或上传结果 | 判断文件是否生成成功 |
| HTTP 服务 | 状态码、已写字节、提交响应后发生的错误 | 找到返回 200 后仍失败的请求 |
| 下载程序 | 实收字节数、正文读取错误、临时文件是否转为正式文件 | 确认失败的文件有没有流入下游 |

上线前可以做一次故障测试。先让前两笔正常发出，再让第三笔查询失败。测试时经过实际使用的网关、恢复中间件和下载程序，最后检查正式目录里有没有多出一份只有 64 元的账单。

接着恢复查询，重新导出同一个账期。正式文件里应当只有 101、102、103 三笔流水，每笔出现一次，金额分别为 3900、2500、1600 分。

对于财务人员来说，导出成功有一个很具体的标准。**后台能够查到的三笔收款，在下载的对账单里也能逐笔找到。**
