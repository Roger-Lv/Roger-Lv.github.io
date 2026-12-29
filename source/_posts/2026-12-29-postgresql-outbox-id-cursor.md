---
title: "Outbox 按 ID 轮询，为什么漏发了 101？"
title_break_after: "，"
date: 2026-12-29 14:12:00
categories: 后端
tags: [数据库, 消息队列, 事务]
description: "两笔订单都支付成功，后台却只发出了 102。用七组 PostgreSQL 实验，看看自增 ID、创建时间和 SKIP LOCKED 怎样影响 Outbox 轮询，以及如何找回被跳过的事件。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
stack_tables: true
mermaid: true
quizzes:
  gap:
    type: 理解检查 · 1 / 2
    question: 上次处理到 100，这次只查到 102。仅凭这次查询，能知道 101 发生了什么吗？
    choices:
      - answer: 101 对应的事务一定回滚了
        explanation: 也可能还没提交。实验 B 和 C 的第一次查询结果完全相同。
      - answer: 还不能确定，101 可能稍后才可见
        correct: true
        explanation: 发号与提交是两个动作。拿到 101 的事务可能仍在运行，也可能已经回滚。
      - answer: 只要等得足够久，一定能等到 101
        explanation: 已回滚的事务不会留下那条记录，序列也不会因此自动退回 101。
  lock:
    type: 理解检查 · 2 / 2
    question: 两行都已提交。发送进程甲锁住 101，乙跳过它并发完 102。甲随后回滚，乙下一轮用哪种条件能取到 101？
    choices:
      - answer: 只查询 ID 大于 102 的行
        explanation: 回滚会释放锁。101 的编号仍然小于 102。
      - answer: 查询发送时间为空且 ID 大于 102 的行
        explanation: 两个条件要同时满足。101 通过了发送状态检查，却仍会被编号过滤掉。
      - answer: 查询发送时间为空的行，按 ID 排序
        correct: true
        explanation: 甲回滚后，101 仍待发送且不再被锁住。乙已经标记了 102，下一轮只会取到 101。
---

> 从两笔订单的支付过程出发，理解 PostgreSQL 的发号顺序、事务可见性，以及后台程序应该怎样记录消息的发送进度。

用户支付成功后，订单服务把订单改成了「已支付」，同时写入一条支付成功事件。后台程序每秒查询一次事件表，通过消息队列通知库存服务。

晚上对账时，发现订单 A 和 B 都已支付，库存服务却只为 B 扣了库存。检查数据库，A 的事件还在，编号是 101。再看后台日志，程序已经处理到了 102，最近几次查询返回的都是空结果。

**后台把「已经发出 102」理解成了「102 及以前的消息都已发完」。在 PostgreSQL 里，先拿到 101 的事务，完全可以晚于 102 提交。**

<!-- more -->

## 一、用一个数字记录发送进度

在 [Transactional Outbox](/2026/12/04/2026-12-04-transactional-outbox/) 中，订单和待发送事件写在同一个数据库事务里。保存事件的表叫 Outbox，负责从表里取出事件、发送给消息队列的后台程序叫 Relay。

先看一笔正常的支付。订单服务在同一个事务里更新订单、插入事件 101，然后提交。接下来，Relay 从数据库读出 101，等消息队列确认收到它（ACK）后，再回到数据库标记发送成功。

```mermaid
%%{init: {"sequence":{"actorMargin":19,"width":58,"height":35,"diagramMarginX":6,"actorFontSize":14,"messageFontSize":13,"messageMargin":24}}}%%
sequenceDiagram
    participant D as 数据库
    participant R as Relay
    participant Q as 消息队列
    R->>D: 查询待发
    D-->>R: 返回 101
    R->>Q: 发送 101
    Q-->>R: ACK
    R->>D: 标记已发
```

为了方便对账，表里保留了每条消息的发送时间 `sent_at`。随着历史事件越来越多，有一种直观的优化办法。既然上次已经处理到 100，这次就从 100 后面开始查，每次最多取 10 条。

```sql
SELECT id, order_no
FROM outbox
WHERE sent_at IS NULL
  AND id > 100
ORDER BY id
LIMIT 10;
```

如果本次查到了 101 和 102，两条都收到确认，就把 102 保存下来，下次查询 `id > 102`。这个记录上次查询位置的值，通常称为**游标**。

假设只有一个 Relay，每一批都完整发送成功，游标也保存成功。还会漏发吗？

## 二、101 去了哪里？

接下来重新开始，游标仍为 100。让两个用户分别支付订单 A 和 B。A 先写入事件，数据库分配了 101。把 A 暂停在 `COMMIT` 前面，让 B 完成支付，再让 Relay 查一次。

Relay 第一次查询时，B 已经提交，A 还没有提交。查询只返回 102。Relay 发出这条消息，填好 `sent_at`，把游标从 100 更新为 102。

接下来让 A 提交。此时从一个新连接查表，会看到两行。最后一列是把查询条件逐行代入的结果。

| 事件 ID | 订单状态 | 发送时间 | 被过滤的原因 |
| --- | --- | --- | --- |
| 101 | A 已支付 | 空 | 101 小于 102 |
| 102 | B 已支付 | 已填写 | 已发送 |

**两次查询都没取到 101，原因却不同。第一次，数据库还不能把它返回给 Relay。第二次，数据库已经能返回它，Relay 自己加上的条件把它过滤掉了。**

这也解释了为什么重启进程没有用。只要重启后仍从保存的 102 继续，再查多少次都找不到 101。

## 三、发号和提交分别发生在什么时候？

实验中，每笔订单只产生一条支付成功事件。为便于观察，省去消息正文，让编号从 101 开始。

```sql
CREATE TABLE outbox (
    id bigint GENERATED ALWAYS AS IDENTITY
        (START WITH 101 CACHE 1) PRIMARY KEY,
    order_no text NOT NULL UNIQUE REFERENCES orders,
    created_at timestamptz NOT NULL DEFAULT now(),
    sent_at timestamptz
);
```

PostgreSQL 的 [IDENTITY 列](https://www.postgresql.org/docs/18/ddl-identity-columns.html)背后有一个序列。执行 `INSERT` 时，数据库调用 `nextval` 分配编号。事务 A 拿到 101 以后，B 就可以拿到 102，无需等 A 提交。这里已经把[序列缓存](https://www.postgresql.org/docs/18/sql-createsequence.html)设为 1。

Relay 使用 PostgreSQL 默认的 [Read Committed（读已提交）](https://www.postgresql.org/docs/18/transaction-iso.html)隔离级别。普通 `SELECT` 开始时，数据库会确定一个可见范围，也就是这条语句的快照。其他事务在此之前已经提交的修改才对这次查询可见。`ORDER BY id` 对这次能查到的行排序。

那能不能发现缺号后，停下来等 101？

把上面的实验改一个地方。第一次轮询结束后，让 A 执行 `ROLLBACK`。A 的订单回到待支付状态，事件也随之消失。已经分配的[序列值不会随事务回滚而收回](https://www.postgresql.org/docs/18/functions-sequence.html)。实验里再取一次编号，得到的是 103。

两次实验的第一批结果都是 `[102]`。一次需要回头取 101，另一次永远等不到它。单靠缺号，Relay 无法决定该等多久。

## 四、换成创建时间，或者跳过被锁住的行呢？

### 1. 用创建时间和 ID 一起翻页

[游标分页](/2026/12/05/2026-12-05-postgresql-keyset-pagination/)经常用两个字段确定一条记录的位置。假设上一批最后一条记录的创建时间和编号分别是 `$1`、`$2`。

```sql
SELECT id, order_no, created_at
FROM outbox
WHERE sent_at IS NULL
  AND (created_at, id) > ($1, $2)
ORDER BY created_at, id
LIMIT 10;
```

这里的 `created_at` 默认使用 [now()](https://www.postgresql.org/docs/18/functions-datetime.html)，它返回当前事务的开始时间。假设 A 在 10:00 开始，B 在 10:01 开始。B 先提交，Relay 保存了 `(10:01, 102)`。A 到 10:02 才提交，记录里的值依旧是 `(10:00, 101)`。

加上 ID 可以给同一时刻创建的记录排出先后。晚提交的 A 仍然排在游标前面。

### 2. 两条记录都已经提交

再换一个场景。A 和 B 都提交完了，两个 Relay 同时来取消息。甲先锁住 101，乙为了继续工作，执行下面的查询。

```sql
SELECT id, order_no
FROM outbox
WHERE sent_at IS NULL AND id > 100
ORDER BY id
LIMIT 10
FOR UPDATE SKIP LOCKED;
```

[SKIP LOCKED](https://www.postgresql.org/docs/18/sql-select.html) 允许乙略过暂时拿不到行锁的记录。乙取到了 102。假如乙把共享进度推进到 102，甲又在发送前回滚，101 虽然解锁了，后续进程也不会再查它。

这一次，101 从一开始就可见。两种故障有一个共同点，**一批查询中最大的编号，无法证明它之前的工作都已完成。**

## 五、把发送进度记在每一条消息上

先回到单个 Relay。我们保留原来的排序，只去掉编号下限。

```sql
SELECT id, order_no
FROM outbox
WHERE sent_at IS NULL
ORDER BY id
LIMIT 10;
```

第一轮取到 102 并发完后，102 的发送时间有值了。第二轮开始时，101 已经提交，发送时间仍为空。它自然成了第一条待发记录。

如果担心每次都要翻过大量已发送的历史数据，可以建立一个[部分索引](https://www.postgresql.org/docs/18/indexes-partial.html)，只为待发送的行建索引。

```sql
CREATE INDEX outbox_pending ON outbox (id)
WHERE sent_at IS NULL;
```

这样，ID 仍然负责安排取数顺序。判断还有哪些工作要做，只需看每一行的发送状态。实际查询是否采用这个索引，可以在接近生产数据分布的表上用 `EXPLAIN` 检查。

多个 Relay 并行时，还需要解决谁来发送、进程中途退出后谁来接手的问题。下面给出一种带租约的实现。租约表示某个进程在限定时间内拥有这条任务的处理权。

```mermaid
%%{init: {"flowchart":{"diagramPadding":7,"nodeSpacing":22,"rankSpacing":35,"padding":8}}}%%
flowchart TB
    A["待发送"] -->|"短事务领取"| B["登记领取编号和期限"]
    B -->|"提交后"| C["向队列发送"]
    C -->|"收到确认"| D["核对领取编号"]
    D -->|"仍由自己持有"| E["写入发送时间"]
    C -->|"进程退出"| F["租约到期"]
    F -->|"其他进程重新领取"| B
```

1. 领取时，在短事务里用 `FOR UPDATE SKIP LOCKED` 选出待发且无人领取或租约已到期的行，写入本次领取编号和到期时间，提交后释放行锁。
2. 发送时，在事务外调用消息队列。收到确认后，按事件 ID 和本次领取编号更新 `sent_at`。如果更新了零行，先检查任务是否已被重新领取，避免旧进程覆盖新进度。具体实现见[任务租约与领取代次](/2026/12/12/2026-12-12-postgresql-job-lease-generation/)。
3. 恢复时，其他进程可以重新领取到期的任务。如果队列已经收下了消息，原进程恰好在写回前退出，库存服务就可能收到两次。重试沿用相同的事件 ID，库存服务可以在扣库存的同一个事务中写入带唯一约束的消费记录，重复事件跳过扣减。

这里的两个编号各有用途。**同一条消息重试时，事件 ID 保持不变，领取编号每次都要换。**

## 六、用三个数据库连接做七组实验

本地使用 PostgreSQL 18.3 和 psycopg 3.3.11。连接 A 和 B 分别支付两笔订单，第三个连接执行轮询。程序控制每次提交和查询的先后，无需靠休眠碰运气。

数据库事务、行锁和发送时间的更新都实际执行。消息队列返回成功的步骤由程序模拟，未连接外部消息队列。最后两组用连接 A 在支付提交后另开事务持锁，模拟另一个 Relay。上节的租约方案属于生产设计，未纳入本次实验。

| 组别与条件 | 第一轮取到 | 第二轮取到 | 最后仍待发 |
| --- | --- | --- | --- |
| A · 两笔先提交，按 ID 翻页 | 101、102 | 无 | 无 |
| B · A 晚提交，按 ID 翻页 | 102 | 无 | 101 |
| C · A 回滚，按 ID 翻页 | 102 | 无 | 无 |
| D · A 晚提交，按时间和 ID 翻页 | 102 | 无 | 101 |
| E · A 晚提交，只查待发 | 102 | 101 | 无 |
| F · 跳过行锁，按 ID 翻页 | 102 | 无 | 101 |
| G · 跳过行锁，只查待发 | 102 | 101 | 无 |

对照 B 和 E，程序只改了查询条件。两组都先发出了 102，E 在第二轮找回了 101。再对照 F 和 G，同样的改动也能找回解锁后的记录。

可以下载[完整实验脚本](/examples/postgres-outbox-cursor.py)。本机需安装 PostgreSQL，普通用户可以直接运行 `initdb` 和 `pg_ctl`。在脚本所在目录执行以下命令。

```bash
python3 -m venv .venv
.venv/bin/python -m pip install "psycopg[binary]==3.3.11"
.venv/bin/python postgres-outbox-cursor.py
```

脚本会在临时目录启动一个只接受本地 Unix 套接字连接的数据库，逐组核对订单状态、两轮取数结果和剩余记录，结束后停止并清理。每组还会多查一次，验证第三轮返回空集。**B、D、F 的第三轮都是空集，表里却都还留着一条待发消息。**

## 七、线上怎样发现和补发？

如果只看 Relay 最近一次轮询是否成功，七组实验全都正常。值班时更有用的是看表里还剩什么。

- **最老一条待发消息等了多久？** 同时观察待发数量和最早的 `created_at`。数量一直是 1，也可能有一笔订单卡了几个小时。这里算出的是从事务开始算起的年龄，长事务也会计入。
- **游标已经越过了多少条待发消息？** 排查旧程序时，单独统计 `sent_at IS NULL AND id <= last_id` 的记录。结合在途任务和租约判断，持续不消失的记录值得逐笔核对。
- **重试能否给后面的事件留出机会？** 如果前 10 条始终失败，每轮都可能只取到它们。给失败事件安排下次重试时间，达到上限后单独告警和处理。

回到订单 A。先修正筛选条件，再用事件 101 核对库存服务的消费记录。若库存已经扣过，核实后修复发送记录。若尚未处理，确认消费端能按事件 ID 去重，再沿用 101 补发，最后核对库存变更和事件表里的发送状态。旧表如果只保存全局游标，没有逐条发送记录，需要结合订单、队列和消费记录对账。

[监听数据库通知](/2026/12/11/2026-12-11-postgresql-listen-notify-outbox-reconnect/)可以让 Relay 早点醒来。这里 Relay 一直醒着，关键在于它每次醒来查什么。

再看 E 组最后的发送顺序，先发 102，后发 101。两笔独立订单可以分别扣库存。如果两条事件分别是同一订单的支付和退款，业务还需要按订单维护版本，检查前一个版本是否已经处理。找回消息和保证处理顺序，是两项独立的要求。

## 八、理解检查

{% self_check gap %}
{% self_check lock %}
