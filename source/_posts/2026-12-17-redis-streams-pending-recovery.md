---
title: "Redis Streams：消费组 lag 已经归零，为什么 100 积分还没到账？"
date: 2026-12-17 19:18:00
categories: 后端
tags: [Redis, 消息队列, 数据库]
description: "让积分服务分别在数据库提交前后退出。两次都留下 lag=0、pending=1，账户余额却不同。用五组实验看清 Redis Streams 的消息交接、确认时机和重复入账问题。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  read:
    type: 理解检查 · 1 / 2
    question: A 领取了唯一一条消息后退出。B 换了一个新名字启动，先读 0，再读 >。假设没有其他消息，B 能拿到哪一条？
    choices:
      - answer: 读 0 时拿到 A 尚未确认的消息
        explanation: 在 XREADGROUP 中，普通 ID 查询当前消费者名下的待确认记录。B 的历史里没有 A 的消息。
      - answer: 读 > 时拿到这条消息，因为 A 已经断开
        explanation: Redis 7.2.11 中，断开连接不会把已经投递的消息重新变成组内的新消息。
      - answer: 两次都拿不到，需要另外接管 A 的待确认消息
        correct: true
        explanation: B 可以定期用 XAUTOCLAIM 扫描组内空闲足够久的记录，取回仍有正文的消息并处理。
  debit:
    type: 理解检查 · 2 / 2
    question: B 接管后发现 pay-104 已经在入账记录表中。按本文的事务设计，接下来该怎么办？
    choices:
      - answer: 跳过余额更新，成功结束事务后确认这条消息
        correct: true
        explanation: 事件号对应的入账记录和加分在同一个数据库事务中提交。确认是同一笔业务事件后，B 可以安全地跳过重复入账。
      - answer: 重新加 100 分，因为投递次数已经变成 2
        explanation: 投递次数统计 Redis 发出了几次消息。它无法说明上一次数据库事务的结果。
      - answer: 保留待确认记录，直到 A 恢复
        explanation: 这笔入账已有数据库记录，B 可以完成确认。等待已经退出的实例会让待确认记录长期滞留。
---

> 从支付成功后赠送积分的场景出发，介绍 Redis Streams 如何记录消息投递进度，以及消费者异常退出后，其他实例怎样接手未完成的工作。

## 1. 用户付完款，积分却没有到账

用户支付订单 104，按活动规则可以获得 100 积分。为了让支付接口尽快返回，支付服务把支付成功的消息写入 Redis，积分服务在后台处理。

最直观的实现只需要三步。

```python
message = read_order_paid()
add_points(message.member, message.points)
ack(message.id)
```

积分服务部署了两个实例 A 和 B。这次 A 读到消息，刚执行完更新余额的 SQL，进程就退出了。B 还在正常运行，监控里的消费组 `lag` 也降到了 0。用户等了几分钟，积分余额仍然是 0。

**`lag` 降到 0，说明这个组已经领完了新消息。那笔 100 积分是否入账，要看数据库事务有没有提交。**

我把 A 退出的位置向后挪了一行，放到数据库提交之后。两次都没来得及调用 `ack`，观察到的结果如下。

| A 退出的时刻 | 消费组 lag | 待确认数 pending | 账户余额 |
| --- | ---: | ---: | ---: |
| 更新执行完，事务尚未提交 | 0 | 1 | 0 |
| 事务已经提交，消息尚未确认 | 0 | 1 | 100 |

这两行是本地实验结果。对 B 来说，第一种情况需要补发 100 积分，第二种情况再加一次就会变成 200。B 怎样拿到 A 留下的消息？拿到以后，又怎么判断这笔积分该不该发？

<!-- more -->

## 2. Redis 怎样记录一条消息的进度？

本文使用 Redis 7.2.11。我们从一个空的 Stream 开始。可以把 Stream 理解为一份按顺序追加的消息列表，每条消息都有自己的编号。

下面的命令在 `redis-cli` 交互界面中执行。

```text
XGROUP CREATE paid rewards 0 MKSTREAM
XADD paid 1-0 event_id pay-104 member 7 points 100
```

第一条命令创建消费组 `rewards`。A 和 B 都属于这个组，共同处理 `paid` 里的消息。`0` 表示从头开始读，`MKSTREAM` 让 Redis 在消息列表还不存在时创建它。

第二条命令写入一条消息。为了便于复现，实验手动指定了编号 `1-0`。实际业务通常让 Redis 用 `*` 自动生成这个编号。

这里有两个编号，后面各有用处。

- `1-0` 是这条记录在 Stream 里的 ID。消费者用它向 Redis 确认消息。
- `pay-104` 是支付服务分配的业务事件号。如果支付服务重发同一次支付成功事件，业务事件号应保持不变，即使新记录在 Stream 里拿到了另一个 ID。

### 2.1 第一次投递

让 A 读取一条新消息。

```text
XREADGROUP GROUP rewards A COUNT 1 STREAMS paid >
```

末尾的 `>` 表示领取这个消费组还没有投递过的新消息。Redis 把 `1-0` 交给 A，同时更新两处记录。

1. 把消费组的投递位置 `last-delivered-id` 推进到 `1-0`。
2. 把 `1-0` 放进待确认列表，记下领取它的消费者是 A。

待确认列表的英文名称是 Pending Entries List，简称 **PEL**。一条消息拿到手后，到执行 `XACK` 确认之前，Redis 通过这份列表跟踪它。这里使用默认的确认机制，没有开启 `NOACK`。

整个过程中，可以随时执行 `XINFO GROUPS paid` 查看消费组信息。

| 观察时刻 | last-delivered-id | lag | pending |
| --- | --- | ---: | ---: |
| 写入消息，尚未领取 | `0-0` | 1 | 0 |
| A 领取消息 | `1-0` | 0 | 1 |
| A 退出，B 尚未接管 | `1-0` | 0 | 1 |
| B 接管消息 | `1-0` | 0 | 1 |
| B 确认消息 | `1-0` | 0 | 0 |

在这条没有发生删除的消息流上，`lag` 从 1 变成 0 的时刻，积分服务甚至还没有开始执行 SQL。

Redis 在投递阶段就会[更新消费组位置并登记待确认记录](https://github.com/redis/redis/blob/7.2.11/src/t_stream.c#L1713-L1785)。在更一般的情况下，`lag` 是 Redis 对尚未投递条数的估计。删除消息或人为调整组的起始位置可能使它暂时无法计算。监控采集到空值时，应保留“未知”这个状态。[XINFO GROUPS 文档](https://redis.io/docs/latest/commands/xinfo-groups/) · [Redis 7.2.11 的 lag 计算](https://github.com/redis/redis/blob/7.2.11/src/t_stream.c#L1455-L1494)

### 2.2 B 为什么一直读不到？

A 退出后，让 B 依次执行两次读取。

```text
XREADGROUP GROUP rewards B STREAMS paid >
XREADGROUP GROUP rewards B STREAMS paid 0
```

两次都拿不到 `1-0`，原因却不同。

第一条命令问的是“组里还有新消息吗？”唯一一条已经交给 A 了。

第二条命令问的是“之前交给 B、还没有确认的消息有哪些？”B 刚启动，自己名下没有任何记录。

如果重启后的实例继续使用消费者名 A，可以用 `0` 从自己的待确认历史中读取。对于一个长期运行的服务，还要考虑 A 永远不再启动的情况。比如原来的容器被销毁，新副本使用了新的消费者名。[Redis Streams 消费组的读取规则](https://redis.io/docs/latest/develop/data-types/streams/) · [XREADGROUP](https://redis.io/docs/latest/commands/xreadgroup/)

## 3. 由另一个消费者接管消息

先确认消息还在谁的名下。

```text
XPENDING paid rewards - + 10
```

这个命令从头到尾查看待确认记录，最多返回 10 条。每条记录有四个字段。下面的空闲时间用示意值表示。

```text
消息 ID    消费者    距上次投递的毫秒数    投递次数
1-0        A        1250                 1
```

假设约定消息空闲至少 1 秒后可以接手，B 可以执行下面的命令。

```text
XAUTOCLAIM paid rewards B 1000 0-0 COUNT 10
```

`1000` 是空闲时间门槛，单位为毫秒。`0-0` 表示从待确认列表开头扫描。Redis 找到符合条件的消息后，把它交给 B，重置空闲时间，并在这次普通接管中把投递次数增加到 2。

```mermaid
flowchart TB
  S["组内新消息 · 1-0"] -->|"A 领取"| A["待确认 · 属于 A"]
  A -->|"A 退出，记录保留"| P["空闲时间达到门槛"]
  P -->|"B 执行 XAUTOCLAIM"| B["待确认 · 属于 B"]
  B -->|"入账事务成功后 XACK"| D["组内待确认数归零"]
```

注意图中有一个主动操作。即使已经过去一小时，只要 B 一直用 `>` 读新消息，没有任何实例处理历史记录，`1-0` 仍然会留在 A 名下。

### 3.1 一次接管能把所有旧消息都找出来吗？

Redis 7.2.11 的 `XAUTOCLAIM` 返回三部分内容。

1. 下一次扫描的起点。
2. 本次成功接管的消息及其内容。
3. 仍有待确认记录、但原文已经不存在的消息 ID。

`COUNT 10` 限制本次返回的数量。为避免一次命令扫描太多记录，这个版本的实现最多检查 `10 × COUNT` 条。我又做了一组独立实验。让 A 领取 101 条消息，用 [XCLAIM 的 IDLE 参数](https://redis.io/docs/latest/commands/xclaim/)把最后一条的空闲时间设成 120 秒，其余 100 条保持刚刚投递的状态。接管门槛设为 60 秒，两次调用都使用 `COUNT 10`。

```text
第一次从 0-0   开始，返回游标 101-0，领到 []
第二次从 101-0 开始，返回游标 0-0，  领到 [101-0]
```

如果遇到空列表就退出，这一轮就会漏掉第 101 条消息。

所以恢复程序需要保存游标，也就是 Redis 返回的下一次扫描位置。下面是一次扫描的伪代码。

```python
cursor = "0-0"
while True:
    cursor, messages, missing = claim(cursor)
    record_missing_ids(missing)
    for message in messages:
        process_and_ack(message)
    if cursor == "0-0":
        break
```

一轮结束后，定时任务还要再从头扫描。上一轮刚刚投递的消息，下一轮可能已经满足接管条件。[XAUTOCLAIM 文档](https://redis.io/docs/latest/commands/xautoclaim/) · [扫描上限和返回游标的实现](https://github.com/redis/redis/blob/7.2.11/src/t_stream.c#L3351-L3515)

{% self_check read %}

## 4. 接管成功，积分应该加几次？

B 拿到的消息正文仍然是给会员 7 增加 100 积分。假设它直接执行下面的 SQL。

```sql
UPDATE members SET points = points + 100 WHERE id = 7;
```

如果 A 已经提交，这个操作就会让余额从 100 变成 200。投递次数显示 2，也只能说明 Redis 把消息交出去两次。A 在哪一行退出，Redis 并不知道。

### 4.1 给每笔入账保留一条记录

可以在积分数据库里增加一张表。为了突出处理过程，实验只保存业务事件号。

```sql
CREATE TABLE credits (
    event_id TEXT PRIMARY KEY NOT NULL
);
```

每次处理消息，都先尝试插入这笔入账记录。

```sql
INSERT INTO credits(event_id)
VALUES ('pay-104')
ON CONFLICT(event_id) DO NOTHING;
```

`event_id` 是主键。同一个事件号第一次插入会新增一行，以后再次插入会跳过。我们把这种重复执行多次仍只产生一次业务效果的性质称为**幂等性**。[SQLite UPSERT 文档](https://www.sqlite.org/lang_upsert.html)

下面是 A 和 B 共用的处理逻辑，省略了字段解析和数据库连接代码。

```python
with transaction() as tx:
    inserted = insert_credit(tx, event_id)
    if inserted:
        changed = add_points(tx, member_id, points)
        if changed != 1:
            raise RuntimeError("会员不存在")

# 成功提交后再确认，包括已经处理过的重复事件
ack(stream, group, message_id)
```

这里有两个容易遗漏的条件。

第一，入账记录和余额更新必须在**同一个数据库事务**里完成。如果先独立提交了入账记录，后面加分失败，B 再次处理时就会把一笔没有到账的积分当成已经处理。

第二，重发同一业务事件时，生产者必须沿用同一个事件号，会员和积分数也应保持一致。实际业务可以在入账表中同时保存会员、分值和入账时间。遇到相同事件号、不同分值时，应记录异常并核对原始支付流水。

### 4.2 把 A 退出的位置移动一行

再看开头的两种情况。

**第一次，A 更新余额后、提交前退出。** 数据库恢复后，`credits` 中没有 `pay-104`，余额仍是 0。B 插入记录成功，增加 100 积分，提交事务。

**第二次，A 提交后、确认前退出。** 数据库里已经有 `pay-104`，余额是 100。B 插入影响了 0 行，跳过余额更新，正常结束事务。

两种情况下，B 最后都执行同一条命令。

```text
XACK paid rewards 1-0
```

本次实验中命令返回 1，表示移除了一条待确认记录。再执行 `XLEN paid`，结果仍然是 1。确认完成后，这条消息的正文还保留在 Stream 中。[XACK 文档](https://redis.io/docs/latest/commands/xack/) · [Redis 7.2.11 的确认实现](https://github.com/redis/redis/blob/7.2.11/src/t_stream.c#L2833-L2875)

在 [Transactional Outbox 一文](/2026/12/04/2026-12-04-transactional-outbox/)里，支付服务把订单变更和待发送事件一起提交，解决订单已经更新、消息却没发出去的问题。这里消息已经到达 Redis，接下来要保证消费实例退出后，有人能找到这笔积分，并且知道是否还需要入账。

## 5. 五组故障实验

我用 Redis 7.2.11、Python 3.13.5 和 SQLite 3.50.3 做了下面的实验。每组从空的 Redis 和余额为 0 的积分数据库开始。A 是一个独立子进程，在指定位置通过 `os._exit` 直接退出。父进程等待 A 结束，重新打开数据库读取余额，然后以消费者 B 的身份接管。

实验把接管门槛缩短到 100 毫秒。脚本先用 `XPENDING ... IDLE 100` 确认消息已满足时间条件，再让 B 分别用 `>` 和 `0` 尝试读取。两次都没有读到 A 的消息。随后才调用 `XAUTOCLAIM`。

| 实验 | A 退出时的情况 | 接管前余额 | B 的处理 | 最终余额 |
| --- | --- | ---: | --- | ---: |
| 1 | 更新后未提交 | 0 | 补发一次 | 100 |
| 2 | 提交后未确认 | 100 | 命中入账记录，跳过加分 | 100 |
| 3 | 同实验 2，关闭去重 | 100 | 再加一次 | 200 |
| 4 | 先确认，尚未入账 | 0 | 没有待确认记录 | 0 |
| 5 | 同实验 1，接管前删除消息正文 | 0 | 只拿到已删除的 ID | 0 |

五组实验各运行三次，结果一致。这里验证了消费者进程退出时的行为，Redis 在每组实验中始终运行，未模拟 Redis 重启或主从切换。[SQLite 的原子提交与崩溃恢复](https://www.sqlite.org/atomiccommit.html)

### 5.1 为什么提前确认会丢掉一次补发机会？

实验 4 把 `XACK` 移到积分事务之前。A 确认完就退出了。此时 `lag=0`、`pending=0`，账户余额也是 0。

这条消息还在 Stream 中，但组内的新消息读取已经越过它，待确认列表里也找不到它。只靠现在的消费循环，B 无从得知还欠用户 100 积分。

这时需要由对账任务核对支付流水与积分入账记录，找出缺失的 `pay-104`，再带着原业务事件号补发。

### 5.2 待确认记录还在，正文去哪儿了？

实验 5 让 A 在提交前退出，再执行 `XDEL paid 1-0`。删除后，`XPENDING` 对应的待确认数量仍然是 1。

B 发起接管，返回结果中的消息列表为空，第三项里出现了 `1-0`。Redis 7.2.11 在扫描时发现 Stream 中已经找不到这条记录，就把它从待确认列表中清除。[处理已删除消息的源码](https://github.com/redis/redis/blob/7.2.11/src/t_stream.c#L3435-L3455)

如果只保存了 `1-0`，这时连该给哪位会员加多少分都查不到。生产环境需要保留能重建事件的支付流水或事件归档。若要按 Stream ID 精确追查，还要在投递时记录 Stream ID 与业务事件号之间的对应关系。

**五组实验结束时，`pending` 全部为 0。账户余额却分别是 100、100、200、0、0。**

### 5.3 在本地复现

[下载完整实验程序 redis-stream-points.py](/examples/redis-stream-points.py)。在 macOS 或 Linux 上准备好 Python 3.10 及以上版本、Redis 7.2 的服务端和命令行工具。在脚本所在目录执行以下命令。

```bash
redis-server --version
redis-cli --version
python3 redis-stream-points.py
```

脚本只使用 Python 标准库。它在临时目录里启动独立 Redis，通过本地 Unix 套接字连接，关闭 TCP 监听。五组故障实验之后，还会执行前面的 101 条消息扫描实验。运行完成后关闭临时服务并清理目录。

## 6. 生产环境应该观察什么？

### 6.1 把领取、确认和入账分别统计

| 观察项 | 值班时需要回答的问题 |
| --- | --- |
| 消费组 `lag` | 新消息有没有及时被领走？ |
| `pending`、空闲时长和投递次数 | 哪些消息长时间未确认？是否反复被接管？ |
| 接管时返回的已删除 ID | 有多少条消息在恢复前已经失去正文？ |
| 已支付但未入账的事件数和等待时长 | 用户实际还有多少积分没到账？ |

可以用 `XPENDING paid rewards IDLE 60000 - + 10` 找出最多 10 条空闲至少一分钟的记录。结果按消息 ID 扫描。这是一批排查样本，要统计整个组的超时情况还需要继续分页。[XPENDING 文档](https://redis.io/docs/latest/commands/xpending/)

### 6.2 怎样选接管时间？

Redis 记录的是距离消息上一次投递或接管过去了多久。A 正在等待数据库返回时，这个数也会继续增加。

假设每次批量领取 100 条消息，单线程逐条执行，每条恰好花 50 毫秒。最后一条要等前 99 条完成，约 `99 × 50 = 4950` 毫秒后才开始处理。若接管门槛只有 3 秒，A 一直在正常工作，B 也可能提前接走这批消息中的一部分。

这是按处理顺序推算的示例。确定门槛时，可以测量从**批量领取到逐条确认**的耗时分布，计入本地排队、数据库等待和重试。门槛越短，故障后的等待时间越短，两个实例同时处理同一事件的机会也越多。

接管也不会中止 A 已经开始的数据库事务。上一篇[任务租约实验](/2026/12/12/2026-12-12-postgresql-job-lease-generation/)用领取版本号拒绝旧实例提交导出结果。发积分时，两个实例处理的是同一笔固定金额的入账，数据库只允许同一个业务事件号成功登记一次。

最后还要检查消息保留策略。恢复程序能够接手一笔积分，前提是它需要的消息仍可读取。容量规划时应考虑高峰写入速率、最长故障时间和恢复积压需要的时间，并为超过保留范围的事件准备独立的对账与补发流程。

{% self_check debit %}
