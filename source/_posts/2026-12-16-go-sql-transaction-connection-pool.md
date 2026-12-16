---
title: "Go 连接池：支付回执查询超时，为什么多开一条连接又读到了旧状态？"
date: 2026-12-16 14:03:00
categories: 后端
tags: [Go, 数据库, 事务]
description: "一笔支付、两条 SQL。用 Go 和 PostgreSQL 做四组实验，对照连接池等待次数、数据库日志和回执内容，找出查询是在哪一步离开事务的。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  pool:
    type: 理解检查
    question: 把连接池上限改成 20，只有一个支付请求。更新通过 tx 执行，提交前仍通过 db 查询回执。在本文的实验条件下会读到什么？
    choices:
      - answer: PAID，因为两次调用使用了同一个请求上下文
        explanation: 上下文能传递取消信号和截止时间。database/sql 不会根据上下文把 db 上的查询自动加入已有事务。
      - answer: PENDING，因为另一条连接只能看到已经提交的版本
        correct: true
        explanation: 连接充足时，查询可以立刻执行。它在支付事务提交前开始，普通 SELECT 读到上一次提交的 PENDING。
      - answer: 一直等到支付事务提交
        explanation: 本文使用普通 SELECT。PostgreSQL 可以通过旧版本完成读取。换成 SELECT FOR UPDATE 才需要另外讨论行锁等待。
  wait:
    type: 理解检查
    question: 服务实例的 WaitCount 在一分钟内增加了 50，能据此判断有 50 个支付请求超时吗？
    choices:
      - answer: 不能，要分别统计连接等待和请求结果
        correct: true
        explanation: 排过队又成功拿到连接也会计数。一个业务请求可以申请多次连接，同一连接池也可能被多个接口共用。
      - answer: 能，只有超时退出时才增加计数
        explanation: Go 1.23.1 在开始排队时就增加 WaitCount。此时还不知道等待会以什么结果结束。
---

> 从一笔订单支付开始，介绍 Go 的 database/sql 如何分配数据库连接，以及事务中的一次普通查询怎样影响支付回执。

## 1. 一张显示“待支付”的回执

用户完成付款后，支付平台通知订单服务扣款成功。订单服务需要更新订单状态，并返回一张支付回执。

假设订单号为 104，支付前的状态是 `PENDING`。最直观的实现分为三步。

1. 开启事务，将订单状态更新为 `PAID`。
2. 查询更新后的订单，生成回执。
3. 提交事务，提交成功后返回回执。

订单详情页已经有一个查询订单的方法，第二步可以直接复用。为了简化示例，回执只保留订单状态这一个字段。

```go
func pay(ctx context.Context, db *sql.DB, id int) (string, error) {
    tx, err := db.BeginTx(ctx, nil)
    if err != nil {
        return "", err
    }
    defer tx.Rollback()

    _, err = tx.ExecContext(ctx,
        "UPDATE orders SET status = 'PAID' WHERE id = $1", id)
    if err != nil {
        return "", err
    }

    status, err := orderStatus(ctx, db, id)
    if err != nil {
        return "", err
    }
    if err := tx.Commit(); err != nil {
        return "", err
    }
    return status, nil
}
```

在测试环境中，把连接池上限设为 1，只发起一次支付请求。更新执行成功，查询却一直等到超时。

把上限改成 2，再试一次。这次请求很快就成功了，用户看到的回执却是“待支付”。刷新订单详情页，状态又变成了“已支付”。

**两个现象都出在同一行。更新使用了事务 `tx`，查询却通过 `db` 重新申请了一条连接。**

<!-- more -->

## 2. 一次请求为什么要用两条连接？

先看订单详情页复用的查询方法。

```go
func orderStatus(ctx context.Context, db *sql.DB, id int) (string, error) {
    var status string
    err := db.QueryRowContext(ctx,
        "SELECT status FROM orders WHERE id = $1", id,
    ).Scan(&status)
    return status, err
}
```

单独打开订单详情页时，这段代码可以正常工作。放到支付流程中，需要先弄清楚 `db` 和 `tx` 分别持有什么。

| 对象 | 负责什么 | 执行查询时使用哪条连接 |
| --- | --- | --- |
| `*sql.DB` | 管理一组可以复用的数据库连接 | 从池中申请一条可用连接，必要时在上限内新建 |
| `*sql.Tx` | 管理一次数据库事务 | 使用开启事务时取得的那条连接 |

调用 `db.BeginTx` 后，Go 从池中取出连接 A，在这条连接上开启事务。即使 `UPDATE` 已经执行完，事务仍然占用 A，直到提交或回滚。

这时，`orderStatus` 调用了 `db.QueryRowContext`。连接池看到 A 正在使用，只能安排另一条连接来执行查询。

两次调用传入了相同的 `ctx`。这个上下文可以传递请求的截止时间和取消信号。Go 的 `database/sql` 通过调用方法的对象来确定查询是否属于这次事务。

### 2.1 连接池里只有一个名额

设置 `db.SetMaxOpenConns(1)` 后，连接池没有空闲连接，也不能新建连接。

```mermaid
flowchart TB
  A["事务占用 A"] -->|"等回执"| B["回执查询走 db"]
  B -->|"池已满"| C["等 A 归还"]
  C -->|"等事务结束"| A
```

整个过程只需要一个请求就能形成循环等待。即使数据库执行更新只用了 1 毫秒，剩下的时间也可能全部花在等连接上。

在后面的实验里，我们给回执查询单独设置了 500 毫秒的超时。时间到了，查询返回 `context deadline exceeded`，支付方法退出，延迟执行的 `tx.Rollback()` 回滚更新并归还连接。

**此时订单表里仍然是 `PENDING`。** 如果没有超时、取消或其他方式打破这个循环，请求就可能一直等下去。

### 2.2 再增加一个名额

保持代码不变，只把上限调整为 2。连接池现在可以新建连接 B。

```text
时间      连接 A（支付事务）             连接 B（回执查询）
 t1      BEGIN
 t2      UPDATE 写入 PAID
 t3                                    SELECT 读到 PENDING
 t4      COMMIT
 t5                                    再次查询读到 PAID
```

这里使用 PostgreSQL 的读已提交（Read Committed）隔离级别。对于本文这种没有加锁子句的普通 `SELECT`，可以记住两条规则。

- 在自己的事务里，可以看到前面已经执行成功的更新。
- 在另一个事务里，只能看到这条查询开始前已经提交的版本。

在 t3，A 的更新还没有提交。PostgreSQL 保留着这行订单之前的版本，B 可以直接读到 `PENDING`。等到 t4 提交完成，Go 变量 `status` 里保存的字符串仍然是 `PENDING`。

这就解释了为什么回执和详情页会显示两个结果。它们分别在提交前后读了两次数据库。即使整个系统只有一个数据库实例，也能出现这个现象。

## 3. 怎样让订单查询复用支付事务？

如果这个方法只在事务内使用，最简单的做法是把参数类型改为 `*sql.Tx`。但订单详情页也需要查询，专门为它再写一份相同的 SQL，维护起来并不方便。

Go 的 `*sql.DB` 和 `*sql.Tx` 都提供了 `QueryRowContext` 方法。我们可以只把查询需要的这个方法提取为接口。

```go
type QueryRower interface {
    QueryRowContext(context.Context, string, ...any) *sql.Row
}

func orderStatus(ctx context.Context, q QueryRower, id int) (string, error) {
    var status string
    err := q.QueryRowContext(ctx,
        "SELECT status FROM orders WHERE id = $1", id,
    ).Scan(&status)
    return status, err
}
```

由调用方传入查询对象。下面两行分别出现在两个方法中。

```go
// 用户单独打开详情页
status, err := orderStatus(ctx, db, id)

// 支付方法里，在 UPDATE 之后、Commit 之前
status, err := orderStatus(ctx, tx, id)
```

支付流程传入 `tx` 后，查询沿用连接 A，可以看到自己刚才写入的 `PAID`。即使连接池上限只有 1，也能完成整个流程。

接口解决了复用问题，调用方仍然有可能误传 `db`。如果一个方法必须在事务里调用，直接要求传入 `*sql.Tx`，编译器就能帮我们发现这类错误。

### 3.1 这笔订单还能少执行一次查询吗？

如果回执只需要刚刚更新的订单字段，PostgreSQL 可以在更新时直接返回结果。

```go
var status string
err := tx.QueryRowContext(ctx, `
    UPDATE orders SET status = 'PAID'
    WHERE id = $1
    RETURNING status
`, id).Scan(&status)
```

`RETURNING` 返回本次更新后的字段。按主键更新时，如果没有匹配的订单，`Scan` 会返回 `sql.ErrNoRows`。业务代码需要处理这个错误，并且仍然要等 `Commit` 成功后才能返回成功回执。

如果还要查询订单明细、发票信息等其他表，就可以继续通过同一个 `tx` 执行后续查询。

## 4. 用四组实验验证

为了确认查询究竟在哪一步停了下来，我们给回执 SQL 增加一条注释，并且多查一个字段。

```sql
SELECT /* receipt */ pg_backend_pid(), status
FROM orders
WHERE id = $1;
```

`pg_backend_pid()` 返回当前数据库会话对应的服务端进程号。实验直接连接 PostgreSQL，更新时也通过 `RETURNING pg_backend_pid()` 记录进程号。这样，就能看到更新与查询是否使用了同一条连接。

另外，我们在临时数据库中开启 `log_statement = 'all'`，只统计带有 `/* receipt */` 标记的 SQL。回滚或提交之后，再单独查一次订单，确认数据库中的最终状态。

### 4.1 实测结果

本地使用 Go 1.23.1、驱动 lib/pq 1.10.9 和 PostgreSQL 18.3。每组开始前都把订单 104 重置为 `PENDING`，整个实验连续运行了三轮。下面是第一轮的记录，三轮的状态和计数一致。

| 连接上限 | 查询对象 | 更新 / 查询进程号 | 回执 SQL 日志条数 | 回执查询结果 | 事务结束后 |
| --- | --- | --- | --- | --- | --- |
| 1 | `db` | 53180 / 无 | 0 | 超时 | 回滚，PENDING |
| 2 | `db` | 53181 / 53182 | 1 | PENDING | 提交，PAID |
| 2 | `tx` | 53183 / 53183 | 1 | PAID | 提交，PAID |
| 1 | `tx` | 53184 / 53184 | 1 | PAID | 提交，PAID |

先比较第一行和第二行。增加连接解决了排队问题，更新和查询却由两个数据库进程执行。再比较第二行和第三行。保持连接上限不变，只把 `db` 换成 `tx`，回执才和订单状态一致。

第一行还可以结合 Go 连接池的统计信息来看。

```text
查询超时时间                    500 ms
等待连接的次数增量                1
等待连接的累计时长增量          502 ms
带有 receipt 标记的 SQL 日志     0 条
```

500 毫秒是设置的超时预算，502 毫秒是这次实际记录到的等待时间。结合只有一个连接名额、该连接仍由支付事务持有这两个条件，就能确认查询一直在 Go 进程里等待。

### 4.2 在本地复现

[下载完整 Go 实验程序](/examples/tx-pool.go)。在 macOS 或 Linux 上准备好 Go 和 PostgreSQL，确认当前普通用户可以运行 `initdb` 和 `pg_ctl`。把文件放到空目录，在该目录执行以下命令。

```bash
go mod init example.com/poolcheck
go get github.com/lib/pq@v1.10.9
go run tx-pool.go
```

程序在临时目录里初始化一个 PostgreSQL 实例，只通过该目录下的 Unix 套接字连接，运行结束后停止实例并清理目录。每组都会检查回执状态、进程号关系、排队次数、日志条数和最终订单状态。输出里的 `reader=0` 表示没有取得查询进程号。

实验给整个事务留了 10 秒，给回执查询单独派生了一个 500 毫秒的子上下文。因此第一次超时后，仍然可以观察连接池统计，再由程序显式回滚事务。

{% self_check pool %}

## 5. 生产环境中怎样定位？

在[上一篇 PostgreSQL 锁等待实验](/2026/12/15/2026-12-15-postgresql-ddl-lock-queue/)里，查询已经到达数据库，可以通过 `pg_blocking_pids()` 找到阻塞它的会话。这次第一组实验里，数据库甚至没有收到回执查询。排查时，先确认请求在等哪一步。

### 5.1 观察连接池

Go 的 `db.Stats()` 可以返回当前连接池的状态。

| 指标 | 含义 |
| --- | --- |
| `MaxOpenConnections` | 配置的最大打开连接数，0 表示不设上限 |
| `InUse` 和 `Idle` | 当前正在使用和空闲的连接数 |
| `WaitCount` | 从这个池创建以来，因申请连接而排队的累计次数 |
| `WaitDuration` | 所有调用等待连接的累计时长 |

例如，某个实例连接上限为 20，`InUse` 长时间为 20，`Idle` 为 0，`WaitCount` 还在持续增长。可以先确定有调用在排队，再去查这 20 条连接分别被谁占用。

慢 SQL、事务中等待外部接口、查询结果集没有及时关闭，都可能产生相似的现象。要把连接池指标与同一时间段的请求记录、事务耗时、数据库会话状态结合起来看。并发环境下，两个时刻的统计差值包含整个池里的其他调用。

### 5.2 为什么连接池上限已经很大，仍然可能出现同样的问题？

假设服务同时处理 20 笔不同订单的支付请求，连接池上限也是 20。考虑下面一种执行顺序。

1. 20 个请求分别开启事务，刚好占满 20 条连接。
2. 每个请求都更新了自己的订单，接着通过 `db` 查询回执。
3. 每个事务都要等查询返回后才会结束。此时没有任何空闲连接可以执行查询。

这是根据连接分配规则推导的并发场景。它说明了为什么单请求测试通过后，上线遇到一批同时到达的请求，仍然可能出现超时。

在 Go 1.23.1 的源码中，[DB.conn](https://github.com/golang/go/blob/go1.23.1/src/database/sql/sql.go#L1348-L1391) 在达到上限且没有可用连接时登记等待请求，增加 `waitCount`，然后等待连接或上下文取消。[Tx.grabConn](https://github.com/golang/go/blob/go1.23.1/src/database/sql/sql.go#L2237-L2254) 检查事务状态后，直接返回事务持有的连接。

可以用同一个回归测试覆盖第一组和第四组，分别在修复前后运行。把连接上限压到 1，要求支付成功、回执为 `PAID`，并且提交后重新查询仍为 `PAID`。这样，后续即使有人把底层查询改回了 `db`，单个请求也能暴露问题。

{% self_check wait %}

## 6. 订单回滚之后，谁来恢复？

回到最开始的支付场景。用户已经扣款成功，本地事务回滚只能撤销订单表里的更新。支付平台上的扣款仍然有效。

如果双方约定通知失败后重试，订单服务就应在本地更新失败时返回约定的失败响应，由支付平台重新投递通知。订单服务需要按支付流水号做幂等处理，使同一笔成功通知重复到达时只产生一次业务效果。对于重试结束后仍然处于待支付状态的订单，还需要通过主动查单或对账补齐结果。

本文的实验只验证本地订单事务，没有模拟外部扣款和通知重试。

这笔订单有两个值得分别检查的结果。一个是数据库提交后保存的状态，另一个是用户拿到的回执。只检查前者，第二组实验也会通过。把两者一起检查，才能发现那张显示“待支付”的成功回执。

## 参考资料

1. [Go 官方文档 · 管理数据库连接](https://go.dev/doc/database/manage-connections)
2. [Go 官方文档 · 执行数据库事务](https://go.dev/doc/database/execute-transactions)
3. [Go database/sql · DBStats](https://pkg.go.dev/database/sql#DBStats)
4. [PostgreSQL 18 · 读已提交隔离级别](https://www.postgresql.org/docs/18/transaction-iso.html#XACT-READ-COMMITTED)
5. [PostgreSQL 18 · 使用 RETURNING 返回修改后的数据](https://www.postgresql.org/docs/18/dml-returning.html)
6. [PostgreSQL 18 · 会话信息函数](https://www.postgresql.org/docs/18/functions-info.html)
7. [PostgreSQL 18 · SQL 语句日志](https://www.postgresql.org/docs/18/runtime-config-logging.html#GUC-LOG-STATEMENT)
