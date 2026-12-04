---
title: "Transactional Outbox：构建可靠的数据库与消息队列通信机制"
date: 2026-12-04 19:25:00
categories: 后端
tags: [架构设计, 消息队列, Kafka]
description: "从双写一致性问题出发，深入理解事务性发件箱模式的设计原理、Relay 实现、CDC、消息幂等、顺序保证与故障恢复。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# Transactional Outbox：构建可靠的数据库与消息队列通信机制

> 从双写一致性问题出发，深入理解事务性发件箱模式的设计原理、Relay 实现、CDC、消息幂等、顺序保证与故障恢复。

## 1. 引言

在分布式系统中，一个非常常见的业务场景是：

用户发起一次操作，服务需要更新数据库，同时通知其他服务发生了变化。

例如，用户完成订单支付后，系统需要：

1. 更新订单状态为已支付。
2. 发布一条订单支付成功事件。
3. 通知库存服务、物流服务和消息通知服务。

看起来只需要执行两次操作：

```go
updateDatabase()
publishKafkaMessage()
```

但这实际上隐藏着一个非常经典的分布式系统问题：**双写一致性问题（Dual Write Problem）**。

数据库和消息队列属于两个独立的系统，它们各自拥有事务边界。即使两次操作都很简单，也无法通过一个普通的本地数据库事务保证两者同时成功。

Transactional Outbox（事务性发件箱模式）就是为了解决这个问题而提出的一种可靠消息投递模式。

它的核心思想是：

**将业务数据变更和待发送事件写入同一个数据库事务，再由独立的后台 Relay 将事件异步投递到消息队列。**

本文以 PostgreSQL、Kafka 和 Go 为例，介绍 Transactional Outbox 的完整实现。

## 2. 双写一致性问题

### 2.1 先更新数据库，再发送消息

最直观的实现方式：

```go
func PayOrder(orderID string) error {
    // 1. 更新数据库
    if err := db.UpdateOrderStatus(
        orderID,
        "PAID",
    ); err != nil {
        return err
    }

    // 2. 发送 Kafka 消息
    if err := kafka.Publish(
        "order_paid",
        orderID,
    ); err != nil {
        return err
    }

    return nil
}
```

这段代码存在一个问题：

```text
更新数据库成功
       |
       v
发送 Kafka 消息
       |
       X
     发送失败
```

最终：

- 数据库中的订单已经是 PAID。
- Kafka 没有收到支付成功事件。
- 下游服务不知道订单已经支付。

即使在内存中增加重试机制，也无法解决进程突然崩溃的问题。

例如：

```text
数据库提交成功
       |
       v
应用进程崩溃
       |
       v
Kafka 消息永远没有发送
```

因为重试状态保存在应用进程中，进程退出后就丢失了。

### 2.2 先发送消息，再更新数据库

如果调整顺序：

```go
func PayOrder(orderID string) error {
    if err := kafka.Publish(
        "order_paid",
        orderID,
    ); err != nil {
        return err
    }

    if err := db.UpdateOrderStatus(
        orderID,
        "PAID",
    ); err != nil {
        return err
    }

    return nil
}
```

也会出现问题：

```text
Kafka 消息发送成功
       |
       v
数据库更新失败
```

下游已经收到支付成功事件，但订单实际上没有完成支付。

因此，无论采用哪种顺序，只要数据库和消息队列是两个独立的写入目标，就存在部分成功的风险。

### 2.3 为什么不直接使用分布式事务？

理论上，可以考虑两阶段提交（2PC），让多个参与者共同完成一个分布式事务。

但这通常会带来：

- 分布式事务协调器。
- 参与者之间的协议耦合。
- 额外的网络交互和延迟。
- 协调器故障时的恢复复杂度。
- 对数据库和消息系统事务能力的要求。

对于大量采用数据库加消息队列的微服务架构来说，Transactional Outbox 通常是一种更容易落地的方案。

## 3. Transactional Outbox 的核心设计

### 3.1 什么是 Outbox？

Outbox 的字面意思是发件箱。

可以将它理解为数据库中的一张待发送事件表。

业务系统不再直接向 Kafka 发送消息，而是先把需要发送的事件保存到 Outbox 中。

整体结构：

```text
              业务请求
                  |
                  v
             业务服务
                  |
                  v
           PostgreSQL Transaction
                  |
             +----+----+
             |         |
             v         v
          业务数据   Outbox 事件
             |         |
             +----+----+
                  |
                COMMIT
                  |
                  v
              Outbox 表
                  |
                  v
              Relay
                  |
                  v
                Kafka
                  |
                  v
              下游 Consumer
```

这里最重要的是：

**业务数据更新和 Outbox 事件插入发生在同一个数据库事务中。**

因此只有两种结果：

| 事务结果 | 业务数据 | Outbox 事件 |
|---|---|---|
| COMMIT | 成功 | 成功 |
| ROLLBACK | 回滚 | 回滚 |

这样就保证了业务变更和待发送事件意图之间的原子性。

注意，这并不代表 Kafka 也参与了 PostgreSQL 事务。Kafka 的实际投递仍然是异步完成的。

### 3.2 Outbox 表结构设计

下面是一个通用的 PostgreSQL 表结构：

```sql
CREATE TABLE outbox_events (
    id UUID PRIMARY KEY,

    aggregate_type VARCHAR(100) NOT NULL,
    aggregate_id VARCHAR(255) NOT NULL,

    event_type VARCHAR(100) NOT NULL,
    payload JSONB NOT NULL,

    status VARCHAR(20) NOT NULL DEFAULT 'pending',

    retry_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at TIMESTAMPTZ,

    claim_token UUID,
    lease_until TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at TIMESTAMPTZ
);
```

字段职责：

| 字段 | 作用 |
|---|---|
| id | 事件唯一标识 |
| aggregate_type | 业务对象类型 |
| aggregate_id | 业务对象标识 |
| event_type | 事件类型 |
| payload | 事件内容 |
| status | 投递状态 |
| retry_count | 重试次数 |
| next_retry_at | 下次允许重试的时间 |
| claim_token | 本次领取的唯一凭证 |
| lease_until | 领取租约到期时间 |
| created_at | 事件创建时间 |
| published_at | 成功投递时间 |

这里的 aggregate 是领域驱动设计（DDD）中的聚合概念。

例如，一个订单可以作为一个聚合根，订单支付、取消等事件都属于这个订单。

使用 aggregate_id 可以帮助系统识别同一个业务对象产生的不同事件。

### 3.3 在同一个事务中写入业务数据和事件

Go + GORM 伪代码：

```go
func PayOrder(orderID string) error {
    return db.Transaction(func(tx *gorm.DB) error {

        // 1. 更新业务数据
        result := tx.Model(&Order{}).
            Where("id = ?", orderID).
            Update("status", "PAID")

        if result.Error != nil {
            return result.Error
        }

        if result.RowsAffected == 0 {
            return errors.New("order not found")
        }

        // 2. 构建领域事件
        event := OutboxEvent{
            ID:            uuid.New(),
            AggregateType: "Order",
            AggregateID:   orderID,
            EventType:     "OrderPaid",
            Payload:       buildOrderPaidPayload(orderID),
            Status:        "pending",
        }

        // 3. 插入 Outbox
        if err := tx.Create(&event).Error; err != nil {
            return err
        }

        return nil
    })
}
```

整个事务提交后：

- 订单状态变成 PAID。
- Outbox 中出现一条待发送事件。

如果插入 Outbox 失败，整个事务回滚，订单状态也不会发生变化。

这是 Transactional Outbox 最核心的实现。

## 4. Message Relay：如何将事件发送到 Kafka？

Outbox 只解决了事件的可靠落库问题。

现在还需要有人把事件从数据库发送到 Kafka。

这个组件叫 Message Relay。

Relay 通常有两种实现方式：

1. Polling Publisher：轮询数据库。
2. Transaction Log Tailing：订阅数据库事务日志，也就是 CDC。

### 4.1 方式一：Polling Publisher

这是最直接的实现方式。

Relay 后台启动一个循环，周期性查询尚未发送的事件。

```text
Relay Worker
    |
    v
定时触发
    |
    v
查询待发送事件
    |
    v
发送 Kafka
    |
    v
更新投递状态
    |
    v
下一轮轮询
```

例如：

```sql
SELECT *
FROM outbox_events
WHERE status = 'pending'
ORDER BY created_at
LIMIT 100;
```

但生产环境不能只这样查询。

因为可能同时存在多个 Relay 实例，它们可能领取到相同的事件。

### 4.2 多个 Relay 如何避免重复领取？

PostgreSQL 提供了 `FOR UPDATE SKIP LOCKED`。

例如：

```sql
BEGIN;

SELECT *
FROM outbox_events
WHERE status = 'pending'
ORDER BY created_at
LIMIT 100
FOR UPDATE SKIP LOCKED;

-- 更新所领取事件的状态和租约

COMMIT;
```

`SKIP LOCKED` 表示：

如果某条记录已经被其他事务锁住，当前事务跳过它，继续领取其他记录。

例如：

```text
Outbox Table
    |
    +-- Event A → Relay 1
    |
    +-- Event B → Relay 2
    |
    +-- Event C → Relay 3
```

不同 Relay 可以并行处理不同事件。

需要特别注意：数据库行锁在事务提交后就会释放。

因此，必须在领取事务中持久化处理中状态、领取凭证或租约。不能仅仅依赖 SELECT 时的行锁来保证整个 Kafka 发送过程中的所有权。

### 4.3 为什么需要 Lease？

假设 Relay 1 领取了一批事件：

```text
Event A
Event B
Event C
```

然后 Relay 1 突然宕机。

如果事件一直保持 processing 状态，就会永久无法处理。

因此可以给事件设置租约：

```text
Event A
status = processing

lease_until = 12:30:00
```

如果当前时间超过租约时间，其他 Relay 可以重新领取。

这就实现了故障接管。

但需要配合领取凭证，防止旧 Relay 恢复后覆盖新 Relay 的状态。

### 4.4 Kafka 发送成功后如何确认？

Relay 应当等待 Kafka Producer 返回符合配置要求的发送确认，再更新 Outbox 状态。

```go
func PublishEvent(event OutboxEvent) error {
    // 1. 发送 Kafka
    err := producer.SendAndWaitAck(event)
    if err != nil {
        return err
    }

    // 2. 确认当前领取凭证仍然有效
    return repository.MarkPublishedIfOwned(
        event.ID,
        event.ClaimToken,
    )
}
```

注意，Kafka 确认和 PostgreSQL 状态更新仍然是两个独立操作。

这里必然存在一个特殊窗口：

```text
Kafka 发送成功
       |
       v
Relay 崩溃
       |
       v
数据库状态还没有更新
```

恢复后，Relay 可能再次发送同一条消息。

这意味着：

**Polling Publisher 通常提供的是至少一次投递，而不是天然的恰好一次投递。**

### 4.5 轮询模式的优缺点

优点：

- 实现简单。
- 不依赖数据库日志订阅。
- 可以控制批量大小、并发数和重试策略。
- 适用于大多数关系型数据库。

缺点：

- 需要持续查询数据库。
- 存在轮询间隔带来的延迟。
- 需要自行维护领取、租约和重试逻辑。
- 多实例并发和消息顺序需要额外设计。

参考：microservices.io 的 Polling Publisher 模式。

## 5. CDC：通过数据库日志实现 Relay

Polling Publisher 是主动查询 Outbox 表。

另一种方式是直接订阅数据库变更日志。

这就是 CDC（Change Data Capture）。

### 5.1 CDC 的基本原理

数据库在执行数据修改时，会产生相应的事务日志。

不同数据库的日志机制不同：

| 数据库 | 日志 |
|---|---|
| PostgreSQL | WAL |
| MySQL | Binlog |
| Oracle | Redo Log |
| SQL Server | Transaction Log |

以 PostgreSQL 为例：

```text
业务事务提交
     |
     v
PostgreSQL WAL
     |
     v
Logical Decoding
     |
     v
Debezium Connector
     |
     v
Outbox Event Router
     |
     v
Kafka
```

CDC 不需要定期执行 SQL 查询，而是读取数据库日志中的已提交变更。

### 5.2 Debezium 如何实现 Outbox？

Debezium 提供了专门的 Outbox Event Router。

它通过 Kafka Connect Connector 捕获 Outbox 表的变更，再通过 SMT（Single Message Transform）将数据库变更转换为 Kafka 消息。

典型配置：

```properties
transforms=outbox
transforms.outbox.type=io.debezium.transforms.outbox.EventRouter
```

Debezium 可以根据事件类型和聚合标识进行消息路由。

例如：

```text
Outbox Event
     |
     v
Debezium
     |
     v
Event Router
     |
     +----> Kafka Topic A
     |
     +----> Kafka Topic B
```

其中：

- 事件 ID 可以用于下游去重。
- 聚合类型可以用于决定目标 Topic。
- 聚合 ID 可以作为 Kafka Message Key。
- Payload 作为消息内容。

使用聚合 ID 作为消息 Key，可以让同一聚合的消息进入同一个 Kafka Partition，从而为分区内的顺序处理提供基础。

具体行为可以通过 Debezium Outbox Event Router 配置调整。

### 5.3 Polling 与 CDC 对比

| 对比 | Polling Publisher | CDC |
|---|---|---|
| 数据发现 | 查询 Outbox 表 | 读取数据库日志 |
| 事件延迟 | 取决于轮询周期 | 通常较低 |
| 数据库查询压力 | 有 | 不需要反复扫描 Outbox |
| 实现方式 | 自己编写 Relay | Debezium 等 CDC 工具 |
| 运行复杂度 | 需要维护轮询和租约 | 需要维护复制槽和 Connector |
| 消息重复 | 可能发生 | 同样可能发生 |
| 适用场景 | 中小规模、逻辑简单 | 持续高吞吐、已有 CDC 基础设施 |

CDC 并不是 Transactional Outbox 的替代品。

两者是不同层次：

- Outbox 解决业务数据与事件记录的原子性。
- CDC 解决如何发现已经提交的事件。
- Kafka 负责传递事件。

## 6. LISTEN / NOTIFY：数据库通知机制

除了轮询和 CDC，PostgreSQL 还有一个轻量级的通知机制：

`LISTEN / NOTIFY`。

它可以理解为数据库提供的事件通知能力。

例如：

```sql
LISTEN outbox_wakeup;
```

Relay 监听指定通知频道。

当数据库事务执行：

```sql
NOTIFY outbox_wakeup;
```

监听连接就能收到通知。

典型架构：

```text
业务事务
   |
   +---- 写入 Outbox
   |
   +---- NOTIFY
             |
             v
          Relay
             |
             v
       查询 Outbox
             |
             v
          Kafka
```

但是，LISTEN/NOTIFY 不是完整的 CDC 系统。

它不会自动记录所有历史通知，也不能让断线客户端通过 offset 补收之前的通知。

因此更推荐将它作为唤醒机制：

- 收到通知：立即查询 Outbox。
- 没有通知：周期性扫描。
- 监听断开：重连后先扫描积压事件。

这样既能降低轮询延迟，又不会把通知机制当成唯一的可靠消息来源。

## 7. 为什么消息重复不可避免？——幂等消费

Transactional Outbox 解决的是业务数据与事件记录的原子性，并不能保证 Kafka 端绝对不出现重复消息。

考虑以下场景：

```text
Relay
  |
  v
读取 Event 001
  |
  v
发送 Kafka
  |
  v
Kafka 确认成功
  |
  v
Relay 崩溃
  |
  v
数据库状态没有更新
  |
  v
Relay 重启
  |
  v
重新发送 Event 001
```

Kafka 可能收到两条相同的事件。

所以消费者必须具备幂等处理能力。

### 7.1 什么是幂等？

幂等意味着：

同一个操作执行一次或多次，最终业务结果保持一致。

例如：

```text
Event 001
订单状态 → PAID
```

如果重复收到：

```text
Event 001
订单状态 → PAID
```

不应该重复扣减库存、重复发放积分或重复创建业务记录。

### 7.2 使用事件 ID 去重

消费者可以建立已处理事件记录：

```sql
CREATE TABLE processed_events (
    event_id UUID PRIMARY KEY,
    processed_at TIMESTAMPTZ DEFAULT NOW()
);
```

消费逻辑：

```go
func Consume(event Event) error {
    return db.Transaction(func(tx *gorm.DB) error {

        // 插入事件处理记录
        result := tx.Exec(`
            INSERT INTO processed_events(event_id)
            VALUES (?)
            ON CONFLICT DO NOTHING
        `, event.ID)

        if result.Error != nil {
            return result.Error
        }

        // 已经处理过，直接返回
        if result.RowsAffected == 0 {
            return nil
        }

        // 执行实际业务操作
        return updateBusinessState(tx, event)
    })
}
```

这里需要注意：

事件去重记录与业务操作必须放在同一个事务中。

否则可能发生：

```text
记录事件已处理成功
       |
       v
业务更新失败
```

之后重复消息会被错误地忽略。

## 8. 消息顺序：另一个容易忽略的问题

假设同一个订单产生了两个事件：

```text
Event A：OrderCreated
Event B：OrderPaid
```

业务要求：

```text
OrderCreated → OrderPaid
```

但如果多个 Relay 并发处理，可能出现：

```text
Event B 先发送
Event A 后发送
```

因此，事件去重和事件排序是两个不同问题。

### 8.1 使用 Kafka Message Key

通常可以将业务聚合 ID 作为 Kafka Message Key：

```text
Message Key = aggregate_id
```

这样同一个聚合的消息会被路由到同一个 Partition。

Kafka 可以保证同一个 Partition 内的消息顺序。

但是，这只解决消息进入 Kafka 后的分区内顺序。

如果 Relay 在发送之前就把事件顺序弄乱，Kafka 不会自动帮你恢复业务顺序。

### 8.2 使用聚合版本号

可以给每个业务聚合维护递增版本：

```text
Order A

Event 1: version = 1
Event 2: version = 2
Event 3: version = 3
```

消费者记录当前已经应用的版本。

如果收到：

```text
当前版本：2
新事件版本：1
```

就可以识别这是过期事件，而不是覆盖当前状态。

对于严格有序的业务，还需要保证生产端按聚合串行发送，或由消费者检测版本缺口并等待后续补齐。

## 9. Outbox 的可靠性与一致性边界

理解 Transactional Outbox 时，最重要的是不要误以为它提供了端到端 Exactly Once。

它真正提供的是：

**业务状态变更与待发布事件记录之间的原子性。**

完整链路可以理解为：

```text
业务事务
   |
   v
业务数据 + Outbox
   |
   v
原子提交
   |
   v
异步 Relay
   |
   v
Kafka
   |
   v
幂等 Consumer
   |
   v
下游业务事务
```

每一段都需要单独处理失败。

| 环节 | 可能出现的问题 | 解决机制 |
|---|---|---|
| 业务写入 | 业务更新成功但事件没写入 | 本地事务 |
| Relay 领取 | 多个实例重复领取 | 行锁、SKIP LOCKED、租约 |
| Kafka 发送 | 发送失败或超时 | 重试、发送确认 |
| Relay 回写 | Kafka 成功但状态未更新 | 允许重复投递 |
| Consumer | 收到重复事件 | 事件 ID 去重 |
| Consumer 顺序 | 事件乱序 | 聚合 Key、版本号、顺序控制 |
| 长期运行 | Outbox 表持续增长 | 清理、归档、分区 |

因此，Transactional Outbox 的可靠性并不来自某一个组件，而是来自整个链路的设计。

## 10. 生产环境中的工程实践

### 10.1 事件模型应该稳定

不要直接把数据库整行记录作为消息内容。

建议定义明确的事件结构：

```json
{
  "event_id": "uuid",
  "aggregate_type": "Order",
  "aggregate_id": "order_001",
  "event_type": "OrderPaid",
  "event_version": 2,
  "occurred_at": "2026-12-04T10:00:00Z",
  "payload": {
    "status": "PAID"
  }
}
```

这样可以将内部数据库 Schema 与下游事件契约解耦。

### 10.2 重试应该有退避策略

不要在失败时无限高速重试。

可以使用指数退避：

\[
delay_n = \min(delay_{max}, delay_{base} \times 2^n)
\]

并加入随机抖动（Jitter），避免大量失败事件同时重试。

对于持续失败的事件，需要有告警、人工核查和受控重放机制。

### 10.3 监控 Outbox 积压

建议至少监控：

- Pending 事件数量。
- 最老未投递事件的等待时间。
- Relay 成功发送数量。
- 发送失败数量。
- 重试次数分布。
- 过期租约数量。
- Kafka 发送延迟。
- CDC 复制槽积压和 Connector 延迟（如果采用 CDC）。

其中，最老待发送事件的年龄通常比单纯的 Pending 数量更能反映系统是否出现持续性故障。

### 10.4 设计事件清理机制

Outbox 表不能无限增长。

对于轮询模式，可以在成功投递后保留一段时间，再归档或删除。

对于 CDC 模式，事件表的清理策略需要考虑连接器的读取位置、重放需求和历史审计要求。

不能在不了解 CDC 配置的情况下随意清理或修改事件记录。

## 11. 如何测试 Transactional Outbox？

建议至少覆盖以下故障场景：

| 测试场景 | 预期结果 |
|---|---|
| 业务事务提交成功 | 业务数据和 Outbox 事件同时存在 |
| 业务事务回滚 | 两者同时不存在 |
| Kafka 不可用 | 事件保留，后续可以重试 |
| Relay 领取后宕机 | 租约过期后可以重新领取 |
| Kafka 成功但 Relay 回写前宕机 | 允许重复发送，消费者正确去重 |
| Consumer 重复消费 | 不产生重复业务副作用 |
| 多 Relay 并发 | 不会永久遗漏待发送事件 |
| 消息乱序 | 业务版本校验能够识别过期事件 |

特别建议做一次故障注入测试：

```text
1. Relay 发送 Kafka 成功
2. 人为终止 Relay
3. 不执行数据库成功回写
4. 重启 Relay
5. 观察是否重复发送
6. 观察 Consumer 是否正确去重
```

这项测试能够验证系统是否真正理解并实现了至少一次投递和幂等消费。

## 12. 总结

Transactional Outbox 是解决微服务双写一致性问题的一种经典设计模式。

它通过在同一个本地数据库事务中写入业务数据和待发送事件，将原本无法原子提交的两个独立操作拆成：

1. 数据库内部的原子提交。
2. 数据库到消息队列的异步可靠投递。

其中：

- Outbox 负责持久化待发送事件。
- Relay 负责将事件发送到消息队列。
- Polling Publisher 通过查询数据库发现事件。
- CDC 通过读取 WAL、Binlog 等事务日志发现事件。
- Kafka 负责事件传输。
- Consumer 通过幂等机制处理重复消息。

需要特别记住：

**Transactional Outbox 不等于 Exactly Once。它保证的是业务状态和发布意图的原子性，而实际投递通常采用 At-least-once，最终通过幂等消费、版本控制和故障恢复实现可靠的业务效果。**

在复杂分布式系统中，真正重要的不是假设故障不会发生，而是保证故障发生后，系统仍然能够知道哪些事情已经完成、哪些事情尚未完成，以及应该如何安全地继续执行。

---

## 参考资料

1. [Transactional Outbox Pattern — microservices.io](https://microservices.io/patterns/data/transactional-outbox)
2. [Polling Publisher — microservices.io](https://microservices.io/patterns/data/polling-publisher.html)
3. [Transaction Log Tailing — microservices.io](https://microservices.io/patterns/data/transaction-log-tailing.html)
4. [Debezium Outbox Event Router Documentation](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html)
5. [PostgreSQL SELECT — Locking Clause](https://www.postgresql.org/docs/current/sql-select.html)
6. [PostgreSQL Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html)
