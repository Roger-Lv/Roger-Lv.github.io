---
title: "PostgreSQL 的 ON CONFLICT 跳过插入后，为什么查不到 ID？"
date: 2026-12-21 10:52:00
categories: 后端
tags: [数据库, SQL]
description: "两名客服同时创建「加急」标签，数据库里只有一条记录，一个请求却拿不到标签 ID。用 PostgreSQL 18.3 的六组实验，分析唯一性检查、语句快照和 RETURNING 的关系。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  commit:
    type: 理解检查 · 1 / 2
    question: A 插入了加急标签，B 已经在等 A。现在 A 回滚，B 继续执行原来的 WITH 语句。B 从哪里拿到 ID？
    choices:
      - answer: 从普通 SELECT 读取 A 分配的 101
        explanation: A 回滚以后，101 对应的标签没有提交。普通查询看不到这条记录。
      - answer: 从自己的 INSERT RETURNING 拿到 102
        correct: true
        explanation: 唯一键空出来了，B 可以完成插入。本实验中 101 已经分配给 A，序列不会随事务回滚。
      - answer: 两个分支都返回零行
        explanation: 只有 A 在 B 取得快照后提交并保留记录，才会在这个例子里同时出现插入被跳过、普通查询又看不见记录的情况。
  audit:
    type: 理解检查 · 2 / 2
    question: 标签已经存在。为避免触发更新审计，给 DO UPDATE 加上 WHERE false。还能靠 RETURNING 拿到已有标签的 ID 吗？
    choices:
      - answer: 不能，冲突行没有被实际更新
        correct: true
        explanation: 即使数据库锁住了冲突行，只要更新条件没有通过，这条记录就不会进入 RETURNING 的结果。
      - answer: 能，数据库已经从唯一索引中找到了冲突行
        explanation: 找到冲突行决定了下一步如何处理。只有实际插入或更新的行才会由这条 INSERT 返回。
---

> 从工单系统的标签创建接口出发，分析 PostgreSQL 的唯一性检查、查询快照，以及并发请求如何取得同一个业务 ID。

## 1. 两张工单，共用一个标签

客服在处理工单时，可以给工单添加「加急」标签。

同一个团队中，标签名称不能重复。第一次使用时，系统自动创建标签。以后再给其他工单添加「加急」，直接复用已有的标签即可。

最直观的实现分为三步。

1. 根据团队 ID 和标签名称查询标签。
2. 如果不存在，创建标签，取得数据库生成的 ID。
3. 将工单 ID 和标签 ID 写入关联表。

假设两名客服分别给工单 801 和 802 添加「加急」。如果标签 ID 是 101，最终应该有以下三条记录。

```text
labels
  id    team_id    name
  101      7       加急

ticket_labels
  ticket_id    label_id
     801          101
     802          101
```

现在，两个请求同时查询，都发现团队 7 还没有「加急」标签。接下来，两个请求都会尝试插入。

给标签表增加唯一约束，可以保证同一个团队只有一条「加急」记录。但对于工单服务来说，还有一个问题。

**创建标签的请求拿到了 101，另一个请求怎样拿到同一个 101？**

<!-- more -->

## 2. 将插入和查询合并成一条 SQL

### 2.1 冲突时跳过插入

为了便于观察，下面让标签 ID 从 101 开始分配。

```sql
CREATE TABLE labels (
    id bigint GENERATED ALWAYS AS IDENTITY (START WITH 101) PRIMARY KEY,
    team_id bigint NOT NULL,
    name text NOT NULL,
    UNIQUE (team_id, name)
);
```

PostgreSQL 提供了 `ON CONFLICT`，允许应用在插入发生唯一键冲突时指定处理方式。

```sql
INSERT INTO labels (team_id, name)
VALUES (7, '加急')
ON CONFLICT (team_id, name) DO NOTHING
RETURNING id;
```

第一次执行，数据库插入记录，返回 101。

再执行一次，数据库发现相同的团队和标签名称已经存在，跳过插入，返回零行。

`RETURNING` 返回的是这条命令实际插入或更新的记录。这里没有发生写入，自然也就没有 ID 可以返回。[PostgreSQL INSERT 文档](https://www.postgresql.org/docs/18/sql-insert.html)

在 [Transactional Outbox 的幂等消费示例](/2026/12/04/2026-12-04-transactional-outbox/) 中，消费者插入事件处理记录，发现已经处理过，就可以直接结束。工单服务还需要用已有标签的 ID 建立关联，此时直接结束，工单 802 就少了一个标签。

### 2.2 从已有记录中补查 ID

一种常见的写法是用 `WITH` 给插入结果起一个名字。这个具名的查询结果叫公用表表达式（Common Table Expression，CTE）。

```sql
WITH added AS (
    INSERT INTO labels (team_id, name)
    VALUES (7, '加急')
    ON CONFLICT (team_id, name) DO NOTHING
    RETURNING id
)
SELECT id FROM added
UNION ALL
SELECT id FROM labels
WHERE team_id = 7 AND name = '加急';
```

`UNION ALL` 把两个查询的结果合在一起。第一个查询读取本次插入返回的 ID，第二个查询直接从标签表里查找记录。

顺序执行时，这条 SQL 可以正常工作。

| 执行前的状态 | 从 added 读取 | 从 labels 读取 | 最终结果 |
| --- | --- | --- | --- |
| 尚未创建标签 | 101 | 零行 | 101 |
| 101 已经提交 | 零行 | 101 | 101 |

第一行中，为什么第二个查询没有再读到一次 101？

因为这条语句中的数据修改和主查询使用同一份快照。快照决定了普通查询能看到哪些版本的记录。主查询要取得本次插入的结果，需要通过 `RETURNING` 传给 `added` 的数据来读。[PostgreSQL 数据修改语句与 WITH](https://www.postgresql.org/docs/18/queries-with.html)

接下来只调整两个请求的执行时间。

## 3. 两个查询为什么都返回了零行？

### 3.1 A 暂时不提交

使用 PostgreSQL 默认的读已提交（Read Committed）隔离级别。请求 A 开启事务，执行插入。

```sql
BEGIN;

INSERT INTO labels (team_id, name)
VALUES (7, '加急')
RETURNING id;

-- 返回 101，暂不执行 COMMIT
```

此时 A 已经拿到了 101，其他事务的普通查询还看不到这条记录。

让请求 B 执行上一节完整的 `WITH` 语句。B 没有立即返回，它在等待 A 的事务结束。

等到确认 B 正在等待，再让 A 执行 `COMMIT`。

| 时刻 | 请求 A | 请求 B |
| --- | --- | --- |
| T1 | 插入标签，取得 101 | |
| T2 | 事务尚未提交 | 开始执行 SQL，取得快照 |
| T3 | | 检查唯一键，等待 A |
| T4 | 提交事务 | 等待结束，跳过插入 |
| T5 | | 整条 SQL 返回零行 |
| T6 | | 单独执行一次 SELECT，返回 101 |

B 在 T5 没有收到任何数据库错误。程序如果直接取结果集的第一行，就会在这里遇到空结果。

### 3.2 唯一性检查和普通查询各自看到了什么？

先看插入。

数据库需要保证 `(7, '加急')` 只能有一条记录。假如唯一性检查也仅根据 B 在 T2 能看到的记录来判断，A 和 B 就都有可能成功插入。

因此，检查唯一索引时，如果发现相同的键属于一个尚未提交的事务，PostgreSQL 会等待这个事务结束，再重新检查冲突是否存在。A 提交后，B 确认冲突，执行 `DO NOTHING`。[唯一索引的并发检查过程](https://www.postgresql.org/docs/18/index-unique-checks.html)

再看普通查询。

B 在 T2 取得快照时，A 还没有提交。即使 B 等到了 T4，**等待结束也不会给同一条 SQL 换一份查询快照**。

```mermaid
flowchart TB
  S["B 取得快照时，A 尚未提交"]
  S --> I["等待 A 提交"]
  S --> R["查询旧快照"]
  I --> C["跳过插入"]
  R --> V["读不到 101"]
  C --> Z["合并结果为零行"]
  V --> Z
  Z --> N["下一条查询取得新快照"]
  N --> O["读到标签 101"]
```

左侧是唯一性检查，右侧是普通查询。图中只展示各自的判断依据，应用不能依赖两个子查询的实际执行顺序。

[PostgreSQL 事务隔离文档](https://www.postgresql.org/docs/18/transaction-iso.html) 专门说明了这种情况。在读已提交级别，另一个事务的结果可以阻止 `ON CONFLICT DO NOTHING` 插入，即使这个结果对当前语句的快照还不可见。

### 3.3 如果 A 回滚会怎么样？

仍然让 B 等待，只把 A 的 `COMMIT` 换成 `ROLLBACK`。

这一次，A 创建的记录被撤销，唯一键冲突消失。B 完成插入，从 `added` 中拿到了 **102**。

为什么没有继续使用 101？数据库已经把 101 分配给了 A。生成自增 ID 的序列不会随着 A 的事务回滚而收回这个数字。最终表里只有一条标签记录，ID 为 102。[PostgreSQL 序列函数](https://www.postgresql.org/docs/18/functions-sequence.html)

{% self_check commit %}

## 4. 工单服务怎样可靠地取得 ID？

### 4.1 冲突后单独执行查询

如果重复使用标签不需要修改标签本身，可以把插入和查询分成两条命令。

下面用同一个读已提交事务处理工单 802。

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;

INSERT INTO labels (team_id, name)
VALUES (7, '加急')
ON CONFLICT (team_id, name) DO NOTHING
RETURNING id;

-- 仅当上面的 INSERT 没有返回记录时，由应用执行
SELECT id FROM labels
WHERE team_id = 7 AND name = '加急'
FOR KEY SHARE;

-- 应用取得 ID 后写入工单关联，再提交事务
```

这两条 SQL 可以共用一个事务。读已提交级别下，第二条命令会取得一份新快照。A 在第一条命令结束前就已经提交，因此第二条命令可以看到 101。

之前在 [PostgreSQL 游标分页](/2026/12/05/2026-12-05-postgresql-keyset-pagination/) 中，第二次查询看到刚插入的订单，会改变用户翻页时读到的内容。这里恰好利用同一个特性，读取刚刚提交的标签。

为什么查询时还加了 `FOR KEY SHARE`？

假设后台允许删除标签。B 查询到 101 以后，还要往关联表里写入 `(802, 101)`。在这两步之间，如果其他请求删除了 101，关联写入就可能违反外键约束。

`FOR KEY SHARE` 会给查到的记录加行锁。在当前事务结束前，其他事务不能删除这条记录或修改受保护的键值。关联表也应当通过外键引用 `labels.id`。[PostgreSQL 行级锁](https://www.postgresql.org/docs/18/explicit-locking.html)

### 4.2 第二次查询仍然为空怎么办？

行锁只能保护已经找到的记录。还有一种执行顺序需要考虑。

```text
A 提交标签 101
B 发现冲突，跳过插入
C 删除标签 101 并提交
B 开始第二条查询，返回零行
```

如果接口的业务含义是「标签不存在就创建」，服务可以重新尝试插入。如果用户明确选择了原来的标签 101，删除以后就应提示用户重新选择。自动创建同名标签会得到一个新的业务对象。

下面给出第一种语义的事务伪代码。示例最多尝试三次，具体次数应结合请求超时设置。

```text
BEGIN ISOLATION LEVEL READ COMMITTED
    最多尝试 3 次
        id = 尝试插入标签并取得返回值
        如果 id 为空
            id = 按团队和名称查询，并加 FOR KEY SHARE
        如果取得 id
            写入工单和标签的关联
            COMMIT
            返回 id

    ROLLBACK
    返回可重试的冲突
```

这里的循环只处理 SQL 正常执行却没有记录的情况。出现数据库异常时，应先按错误类型处理事务。关联表还可以对 `(ticket_id, label_id)` 建立联合主键，防止同一个请求重试时重复建立关联。

## 5. 另外两种处理方式

### 5.1 将名称更新成原来的值

如果希望一条 SQL 就拿到 ID，还可以使用 `ON CONFLICT DO UPDATE`。

```sql
INSERT INTO labels (team_id, name)
VALUES (7, '加急')
ON CONFLICT (team_id, name)
DO UPDATE SET name = EXCLUDED.name
RETURNING id;
```

`EXCLUDED.name` 表示本次准备插入的标签名称。这里发生冲突的条件就是团队和名称相同，因此更新前后都是「加急」。

在同样的并发顺序下，B 确实拿到了 101。

为了观察这次更新，我给标签表增加了一个行级触发器。每次执行涉及 `name` 的更新，它都会将标签 ID、旧名称和新名称写入审计表。

```sql
CREATE TRIGGER log_name
AFTER UPDATE OF name ON labels
FOR EACH ROW EXECUTE FUNCTION log_label_change();
```

实验结束后，审计表里多了一条记录。

| label_id | old_name | new_name |
| ---: | --- | --- |
| 101 | 加急 | 加急 |

对客服来说，只是给另一张工单添加了标签。对审计系统来说，标签 101 刚被编辑了一次。

如果业务本来就需要更新标签的最近使用时间，可以把这次更新写进 `DO UPDATE`。如果业务只需要读取 ID，就要考虑这次写入带来的行锁、触发器以及下游变更通知。[PostgreSQL 触发器的执行条件](https://www.postgresql.org/docs/18/sql-createtrigger.html)

{% self_check audit %}

### 5.2 将事务隔离级别提高到可重复读

保持 A 在 B 等待后提交，让 B 以可重复读（Repeatable Read）执行原来的 `WITH` 语句。

这次 B 收到的结果是数据库错误。

```text
SQLSTATE 40001
```

可重复读事务需要保持一致的数据视图。在这次实验中，B 尝试插入时遇到另一个事务刚提交的冲突记录，而这条记录对 B 的事务快照不可见。

B 回滚整个事务，重新开启事务执行相同的 SQL，取得了 101。

`40001` 表示序列化失败。应用应重新执行完整事务，包括根据查询结果决定执行哪些写入的业务逻辑。对于已经执行过的外部操作，例如发通知，还需要单独考虑重复执行的影响。[PostgreSQL 序列化失败处理](https://www.postgresql.org/docs/18/mvcc-serialization-failure-handling.html)

## 6. 用两个数据库连接复现

[下载完整实验脚本 postgres-label-id.py](/examples/postgres-label-id.py)。脚本使用临时目录初始化一个独立的 PostgreSQL 实例，只通过私有目录中的 Unix 套接字连接，结束后关闭实例并清理目录。

本地需要安装 PostgreSQL 18，确保 `initdb` 和 `pg_ctl` 位于 `PATH` 中。使用普通用户执行。

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install 'psycopg[binary]==3.3.10'
python postgres-label-id.py
```

实验使用 A、B 两条业务连接，另外用一条连接观察阻塞关系和验证行锁。每组都清空标签表和审计表，并把自增序列重置到 101。

除了第一组之外，脚本都先确认 [`pg_blocking_pids`](https://www.postgresql.org/docs/18/functions-info.html) 返回的阻塞者包含 A，再让 A 提交或者回滚。这样就能确定 B 已经开始执行，避免依靠固定的休眠时间猜测事务顺序。

以下是 PostgreSQL 18.3、Python 3.12.11 上的本地实测结果。六组实验连续执行三次，结果一致。

| 组别 | 实验条件 | B 第一条命令的结果 | 后续读到的 ID | 更新审计条数 |
| --- | --- | --- | ---: | ---: |
| early | A 提前提交，B 执行 CTE | 101 | 101 | 0 |
| late | B 等待后 A 提交，B 执行 CTE | 零行 | 101 | 0 |
| rollback | B 等待后 A 回滚 | 102 | 102 | 0 |
| split | 拆成插入和查询两条命令 | 零行 | 101 | 0 |
| update | 冲突时更新为原值 | 101 | 101 | 1 |
| rr | 可重复读，B 等待后 A 提交 | 错误 40001 | 101 | 0 |

`late` 和 `split` 的数字一样，含义有所不同。

- `late` 的零行来自整条 CTE。应用原先期望它一定能返回一个 ID，实验额外执行了一次查询来核对结果。
- `split` 的零行只来自插入命令。应用已经为这种结果准备了下一条查询。

`rr` 的 101 是回滚并重试事务后读到的。其余组别的后续查询都在 B 原来的事务内执行。

脚本还验证了 `split` 组获取的行锁。B 提交前，另一个连接执行 `FOR UPDATE NOWAIT`，要求立即取得冲突的行锁，收到错误码 `55P03`。B 提交后，再执行同一条查询就成功了。

实验覆盖的是标签 ID 的获取、更新审计和行锁。工单关联写入及并发删除属于前面的业务设计示例。

## 7. 生产环境中应该观察什么？

如果这个接口在线上偶尔报「未找到标签」，建议先区分以下几类结果。

| 观察项 | 对应的排查方向 |
| --- | --- |
| 插入返回零行，下一条查询成功 | 正常复用了已有标签 |
| 单条 CTE 返回零行 | 检查同一团队和名称是否存在并发创建 |
| 独立查询仍然返回零行 | 检查标签是否在两次操作之间被删除或改名 |
| `40001` 次数和事务重试次数增加 | 检查事务隔离级别、并发写入和重试范围 |
| 标签名称未变，更新审计量却明显增加 | 检查是否为了返回 ID 执行了额外更新 |

建议把创建标签和复用标签分别计数，并单独记录最终没有拿到 ID 的请求。正常复用越多，`DO NOTHING` 返回零行的次数也会越多，直接用这个数字告警容易误判。

## 8. 总结

同一个团队只能有一个「加急」标签，这是唯一约束负责的事情。两张工单都要关联到这个标签，还需要应用正确处理冲突以后的返回结果。

在读已提交级别下，唯一性检查可以等待另一个事务提交，而同一条 SQL 中的普通查询仍然使用原来的快照。这就解释了为什么数据库里已经有了 101，B 却拿到了空结果。

对于只需要复用标签的接口，可以先尝试插入，发生冲突后单独执行查询。需要保证记录一直存在到关联写入完成时，再在同一事务中配合行锁和外键。这样，两名客服都能给工单添加「加急」，审计系统也不会多记一次标签编辑。

## 参考资料

1. [PostgreSQL 18 · 事务隔离与读已提交](https://www.postgresql.org/docs/18/transaction-iso.html)
2. [PostgreSQL 18 · 唯一索引检查](https://www.postgresql.org/docs/18/index-unique-checks.html)
3. [PostgreSQL 18 · INSERT、ON CONFLICT 与 RETURNING](https://www.postgresql.org/docs/18/sql-insert.html)
4. [PostgreSQL 18 · WITH 中的数据修改语句](https://www.postgresql.org/docs/18/queries-with.html)
5. [PostgreSQL 18 · 序列化失败与完整事务重试](https://www.postgresql.org/docs/18/mvcc-serialization-failure-handling.html)
