---
title: "拿到了 PostgreSQL 行锁，为什么还会删掉最后一位管理员？"
date: 2026-12-23 14:05:50
categories: 后端
tags: [数据库, 事务, 并发]
description: "两个人同时取消自己的管理员权限。把加锁和计数合并成一条 SQL 后，第二个请求明明等到了锁，却仍然数出两个人。用 PostgreSQL 18.3 的七组实验追踪行锁与快照的生效时间。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  rollback:
    type: 理解检查 · 1 / 2
    question: 两个请求都用读已提交，先锁团队行，再单独统计人数。A 删除 101 后回滚，B 等到锁。此时 B 能取消 102 的权限吗？
    choices:
      - answer: 不能，A 执行过删除，B 只能查到 102
        explanation: A 已经回滚，101 的管理员身份仍然有效。B 的计数语句能看到 101 和 102。
      - answer: 可以，B 查到 2 人，操作后还剩 101
        correct: true
        explanation: B 等到的是 A 的事务结束。提交和回滚都会释放这把锁，实际人数需要重新查询。
      - answer: 不能，等待行锁一定会收到 40001
        explanation: 这个例子中 A 在团队表上只加了行锁，最后又回滚了事务。B 可以正常继续。
  retry:
    type: 理解检查 · 2 / 2
    question: 可串行化实验中，A 提交，B 在提交时收到 40001。B 应该从哪里重新开始？
    choices:
      - answer: 再发一次 COMMIT
        explanation: 原事务的删除已经回滚。再发送提交命令无法恢复那次操作。
      - answer: 新开事务，直接删除 102
        explanation: 上一轮读到的 2 人已经过时。直接删除 102 会让团队失去最后一位管理员。
      - answer: 新开事务，重新查询并判断是否允许删除
        correct: true
        explanation: 这一轮只有 102 还在名单中，服务应拒绝本次操作。重试事务也可能得到正常的业务拒绝。
---

> 从一次团队权限变更出发，分析 PostgreSQL 的写偏差、行锁与事务快照，以及并发请求应该如何检查同一条业务规则。

## 1. 取消管理员权限

假设我们正在开发一个团队协作平台。

用户可以在成员管理页面取消自己的管理员权限，继续以普通成员的身份使用这个团队。

平台要求**每个团队至少保留一位管理员**。

目前，团队 7 有两位管理员，用户 ID 分别是 101 和 102。

| team_id | user_id |
| --- | --- |
| 7 | 101 |
| 7 | 102 |

我们用 `team_admins` 表保存这份名单。一条记录代表一个用户在这个团队拥有管理员权限。取消权限时，删除对应的记录即可。

最直观的实现分为三步。

1. 查询这个团队有多少位管理员。
2. 如果只剩一位，提示用户先指定其他管理员。
3. 如果还有其他管理员，删除当前用户的记录。

以 101 的请求为例，服务在一个事务里执行下面的操作。

```sql
BEGIN;

SELECT count(*) FROM team_admins WHERE team_id = 7;

-- 应用查到 2 人，允许继续
DELETE FROM team_admins
WHERE team_id = 7 AND user_id = 101;

COMMIT;
```

如果 101 操作完成后，102 再申请取消权限，第二次查询只能查到 1 人，服务会拒绝这次操作。

现在让两个人同时点击按钮。两个请求都返回成功，团队的管理员名单却空了。

给团队加锁能解决这个问题吗？实验中，第二个请求确实等到了第一个请求提交，却依然查到了 2 人。

**行锁决定第二个请求什么时候能继续执行，快照决定它能看到哪一份管理员名单。** 如果查询在等锁之前就取得了快照，拿到锁以后仍然可能读到旧名单。

<!-- more -->

### 1.1 两个请求都查到了 2 人

请求 A 来自 101，请求 B 来自 102。我们从最初没有显式加锁的实现看起。使用 PostgreSQL 默认的读已提交（Read Committed）隔离级别，让 A 执行完删除，暂时不提交。

此时，A 在自己的事务里再查一次，只能查到 102。与此同时，B 执行普通的 `SELECT count(*)`，仍然能查到 101 和 102。

因为 A 还没有提交，B 看不到这次删除。

接下来，B 根据查询结果删除 102。两次删除各自修改一行，都可以执行成功。等两个事务都提交后，团队里就没有管理员了。

### 1.2 什么是写偏差？

如果 A 先完成，B 就应该被拒绝。如果 B 先完成，A 就应该被拒绝。

无论谁先执行，按顺序处理这两个请求，最后都应该还剩一位管理员。

并发执行却得到了 0 人。

这种现象称为 **写偏差（Write Skew）**。两个事务读取了一组相关的数据，各自根据读取结果修改其中一部分。一个事务所做的修改，恰好影响了另一个事务做决定的依据。

[在之前的商品改价案例中](/2026/12/06/2026-12-06-http-if-match-postgres-conditional-write/)，两个请求都想修改商品 42 的价格。给这行记录加一个版本号，就能判断价格是否被其他人改过。

这里即使给 102 的记录加上版本号，A 删除 101 时，102 的版本号也不会发生变化。**B 真正依赖的是 101 仍然拥有管理员权限。**

## 2. 为同一个团队加锁

既然两次操作都依赖团队 7 的管理员名单，可以让它们先锁住同一条记录。

`teams` 表中每个团队都有一行数据。无论 101 还是 102 取消权限，都先执行下面的语句。

```sql
SELECT id FROM teams WHERE id = 7 FOR UPDATE;
```

`FOR UPDATE` 会锁住查询返回的行。A 持有团队 7 的行锁时，B 再对这行执行相同的加锁查询，就要等待 A 的事务结束。[PostgreSQL 行级锁](https://www.postgresql.org/docs/18/explicit-locking.html#LOCKING-ROWS)

### 2.1 先加锁，再单独查询

下面是 A 成功取消权限的执行过程。这些操作都在同一个数据库连接上完成，取得锁后一直持有到事务结束。

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;

-- 第一次查询取得团队 7 的行锁
SELECT id FROM teams WHERE id = 7 FOR UPDATE;

-- 加锁成功后，发起第二次查询
SELECT count(*) FROM team_admins WHERE team_id = 7;

-- 服务检查人数，大于 1 才执行删除
DELETE FROM team_admins
WHERE team_id = 7 AND user_id = 101;

COMMIT;
```

B 按照完全相同的步骤处理 102 的请求。

```mermaid
sequenceDiagram
    participant A as 请求 A
    participant T as 团队 7 的行
    participant B as 请求 B
    A->>T: 取得行锁
    Note over A: 查到 2 人，删除 101
    B->>T: 申请同一把锁
    Note over B: 等待
    A->>T: 提交，释放锁
    T-->>B: 加锁查询返回
    Note over B: 另发查询，查到 1 人
    B->>T: 保留 102，结束事务
```

为什么 B 这一次能查到 1 人？

数据库执行查询时，需要确定哪些事务的修改对本次查询可见。用来做这项判断的信息称为**快照（Snapshot）**。

在读已提交级别下，B 的两条查询分别取得快照。

- 加锁查询开始时，A 还没有提交。B 在这条语句里等锁。
- 计数查询开始时，A 已经提交。B 取得新的快照，能看到 101 已经被删除。

因此，B 查到 1 人，保留 102 的权限，结束事务。[PostgreSQL 读已提交](https://www.postgresql.org/docs/18/transaction-iso.html#XACT-READ-COMMITTED)

### 2.2 锁住团队行，能自动保护管理员名单吗？

`teams` 和 `team_admins` 是两张表。锁住 `teams` 中的一行，其他事务仍然可以直接删除 `team_admins` 中的记录。

这套方案有一个前提。**所有可能减少管理员人数的操作，都要先锁住同一个团队，再检查变更后的名单。**

例如，管理员主动降级、后台移除成员、账号注销时清理权限，都可能减少管理员人数。只要有一条路径绕过这项检查，其他请求排队执行也无法保证名单始终非空。

另外，批量移除两个人时，需要计算整批操作完成后还剩几个人。前面的 `count > 1` 只适用于每次移除一位现有管理员的场景。

## 3. 把两次查询合并成一条 SQL

上面的接口需要先查团队，再查人数。为了少一次数据库往返，有人可能会把加锁查询写进子查询。

```sql
SELECT count(*)
FROM team_admins
WHERE team_id = (
    SELECT id FROM teams
    WHERE id = 7
    FOR UPDATE
);
```

加锁的对象仍然是团队 7。隔离级别仍然是读已提交。外层查询需要拿到团队 ID 才能确定应该统计哪个团队的管理员。

让 A 删除 101，保持事务打开。B 发出这条 SQL，在团队行上等待。确认 B 已经被阻塞后，让 A 提交。

这一次，B 的查询返回了 **2**。

在 B 的连接里，紧接着再单独执行一次 `SELECT count(*) FROM team_admins WHERE team_id = 7`，结果是 **1**。

两次返回之间，没人再修改过管理员名单。

### 3.1 为什么先返回 2，紧接着又返回 1？

把 B 的两次查询放到时间线上，问题就很清楚了。

| 时刻 | 发生的操作 | B 用来统计人数的快照 |
| --- | --- | --- |
| T1 | A 删除 101，尚未提交 | — |
| T2 | B 开始执行合并查询，随后等锁 | 此时 101 和 102 都可见 |
| T3 | A 提交，B 取得团队行锁 | 仍沿用 T2 的快照 |
| T4 | B 的合并查询返回 | 2 人 |
| T5 | B 另发一条普通计数查询 | 新快照中只剩 102 |

子查询和外层查询属于同一条 SQL。子查询结束时，外层对管理员表的普通读取仍然使用这条语句开始时取得的快照。

A 在 `teams` 表上只加了锁，实际删除的是 `team_admins` 中的记录。即使加锁查询要等待，**等锁结束后，外层查询仍然按原来的快照读取管理员名单**。[PostgreSQL 关于显式锁与一致性检查的说明](https://www.postgresql.org/docs/18/applevel-consistency.html)

如果服务像原来一样，拿第一次返回的 2 做判断，B 就会继续删除 102。最后两位管理员都被移除了。实验里额外执行的第二次计数，只用来观察这次差异。

## 4. 改用可重复读会怎样？

我们恢复第 2 节的写法，把加锁和计数拆成两条 SQL。这一次只修改事务的隔离级别。

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ;

SELECT id FROM teams WHERE id = 7 FOR UPDATE;
SELECT count(*) FROM team_admins WHERE team_id = 7;
```

可重复读（Repeatable Read）允许同一事务中的多次查询使用同一份快照。在这个例子中，B 执行第一条 `SELECT ... FOR UPDATE` 时就取得了事务快照。那时 A 尚未提交。

等到 B 获得锁，再单独发起计数查询，仍然能查到 2 人。

这里可能会有一个疑问。在可重复读下，如果另一笔事务已经修改了要锁的记录，PostgreSQL 有时会报并发更新错误。为什么这里没有报错？

再看一下 A 实际执行的操作。

| 记录 | A 做了什么 | B 随后做什么 |
| --- | --- | --- |
| 团队 7 | 加锁，未修改团队数据 | 锁住同一行 |
| 管理员 101 | 删除 | 通过旧快照读到这行 |
| 管理员 102 | 读取 | 删除 |

A 没有更新或删除团队行，B 可以在 A 提交后正常取得这把锁。两个人又分别删除了不同的管理员记录，因此这组操作没有触发同一行的并发更新错误。[PostgreSQL 可重复读](https://www.postgresql.org/docs/18/transaction-iso.html#XACT-REPEATABLE-READ)

对于这个接口，读已提交的两条语句恰好满足业务需要。第一条让请求排队，第二条在轮到自己时重新查看名单。

## 5. 如何验证 B 真的等过锁？

只看两条请求日志，很难确定 B 是在 A 提交之前还是之后开始执行查询的。

我们可以再开一个数据库连接，专门观察这两个事务。下面的实验使用本地 PostgreSQL 18.3 和 Psycopg 3.3.10。Psycopg 是 Python 连接 PostgreSQL 的驱动程序。

### 5.1 先确认阻塞关系

实验脚本从客户端连接中取得 A 和 B 对应的数据库进程 ID。观察连接调用 `pg_blocking_pids`，查询正在阻塞 B 的进程。

```python
blockers = obs.execute(
    "SELECT pg_blocking_pids(%s)",
    (pid_b,),
).fetchone()[0]

if pid_a in blockers:
    return
```

对于需要等待的实验，脚本会反复检查这个条件。只有确认 A 正在阻塞 B，才让 A 提交或回滚。如果在限定时间内没有观察到阻塞，实验就报错退出。

这样即使两台机器执行脚本的速度不同，也不用靠预估的休眠时间来安排两个请求的先后顺序。[PostgreSQL 会话信息函数](https://www.postgresql.org/docs/18/functions-info.html#FUNCTIONS-INFO-SESSION)

### 5.2 再确认计数使用了哪份快照

A 删除 101 后，在提交之前调用 `pg_current_xact_id()` 取得当前事务的编号。脚本把这个编号交给 B，让 B 在统计人数的同时多返回一列。

下面是 B 的合并查询在实验中的写法。`%s` 是驱动程序绑定参数的位置。

```sql
SELECT count(*),
       pg_visible_in_snapshot(
           %s::xid8, pg_current_snapshot()
       ) AS a_finished
FROM team_admins
WHERE team_id = (
    SELECT id FROM teams
    WHERE id = 7
    FOR UPDATE
);
```

`pg_current_snapshot()` 取得当前查询使用的快照。对于本例的顶层事务，`pg_visible_in_snapshot` 可以判断取得快照时，A 是否已经结束。

为什么放到同一条查询里？如果等计数返回后再查，读已提交下取得的可能已经是下一份快照了。[PostgreSQL 事务与快照信息函数](https://www.postgresql.org/docs/18/functions-info.html#FUNCTIONS-PG-SNAPSHOT)

### 5.3 七组实验结果

每组实验都从 101、102 两位管理员开始。A 先删除 101，暂时不提交。B 用第一次计数决定是否删除 102。观察用的第二次计数始终在 B 尝试删除之前执行。

下表是本机实测结果。「等锁」表示观察连接确认过 B 在等待 A。「A 已结束」按 B 首次计数的快照判断。「人数」一列依次列出首次计数和第二次计数，最后一列是留在名单里的用户 ID。

| 实验 | <span style="white-space:nowrap">等锁</span> | A 已<span style="white-space:nowrap">结束</span> | <span style="white-space:nowrap">人数</span> | <span style="white-space:nowrap">留任</span> |
| --- | --- | --- | --- | --- |
| 读已提交，<span style="white-space:nowrap">不加锁</span> | 否 | 否 | 2→2 | 无 |
| 可重复读，<span style="white-space:nowrap">不加锁</span> | 否 | 否 | 2→2 | 无 |
| 读已提交，<span style="white-space:nowrap">分开查</span> | 是 | 是 | 1→1 | 102 |
| 可重复读，<span style="white-space:nowrap">分开查</span> | 是 | 否 | 2→2 | 无 |
| 读已提交，<span style="white-space:nowrap">合并查</span> | 是 | 否 | **2→1** | 无 |
| 读已提交，<span style="white-space:nowrap">分开查</span><br/>A 回滚 | 是 | 是 | 2→2 | 101 |
| 可串行化，<span style="white-space:nowrap">不加锁</span> | 否 | 否 | 2→2 | 102 |

表中的「不加锁」指没有显式锁住团队行。对于这三组实验，A 等到 B 执行删除后才提交。最后一行的两次计数都发生在 B 第一次提交之前，最终名单则记录了 B 重试后的结果。

注意第六行。A 回滚和 A 提交都会让 B 取得行锁，`a_finished` 也都会返回真。**这个值能告诉我们 A 是否已经结束。要知道删除有没有生效，还得看实际查到的记录。**

[下载完整实验脚本 postgres-admin-snapshot.py](/examples/postgres-admin-snapshot.py)

在安装了 PostgreSQL 18 的 macOS 或 Linux 上，确认普通用户可以运行 `initdb` 和 `pg_ctl`。将脚本下载到当前目录后执行下面的命令。

```bash
python3 -m venv .venv
.venv/bin/python -m pip install "psycopg[binary]==3.3.10"
.venv/bin/python postgres-admin-snapshot.py
```

脚本在临时目录初始化独立的数据库实例，关闭 TCP 监听，通过私有目录下的 Unix 套接字连接。运行完成后关闭实例并清理临时目录。

运行后，先比较下面两行输出。`count` 是 B 用来做决定的人数，`probe` 是额外查询的人数，`final` 是两个事务结束后的管理员 ID 列表。

```text
split-rc     waited=1 count=1 visible=True  probe=1 final=[102] B=kept
combined-rc  waited=1 count=2 visible=False probe=1 final=[] B=removed
```

两组的 `waited` 都是 1。只查锁等待日志，很容易漏掉这个差异。

## 6. 使用可串行化事务

如果业务规则涉及多张表，所有操作都需要精心安排加锁顺序，维护起来可能比较复杂。PostgreSQL 还提供了另一种方案，使用可串行化（Serializable）隔离级别。

可串行化要求，成功提交的事务放在一起，其执行结果应当能够用某一种串行顺序解释。

回到最初的实现。去掉对团队行的显式加锁，让两个请求都在可串行化事务里查询人数，判断是否允许取消权限，然后执行删除。

### 6.1 为什么有一个事务无法提交？

A 读到了 102 的记录，随后 B 删除了 102。要解释 A 的读取结果，A 就应该排在 B 前面。

B 同样读到了 101 的记录。要解释 B 的读取结果，B 又应该排在 A 前面。

两个顺序要求互相矛盾。PostgreSQL 会跟踪并发事务之间的读写依赖。当检测到可能破坏可串行化的依赖关系时，数据库可以中止其中一个事务，返回 SQLSTATE `40001`，即序列化失败。[PostgreSQL 可串行化隔离级别](https://www.postgresql.org/docs/18/transaction-iso.html#XACT-SERIALIZABLE)

在这次实验中，两条 `DELETE` 都返回了影响 1 行。A 先提交成功，B 在执行 `COMMIT` 时收到 `40001`，之前删除 102 的操作被回滚。

```text
serial       waited=0 count=2 visible=False probe=2 final=[102] B=40001 at COMMIT, retry count=1, kept
```

换一个执行顺序，失败的事务和报错的位置都可能变化。应用需要检查整个事务执行过程中的错误，包括最后的提交。

### 6.2 重试时为什么要重新统计人数？

假设服务收到 `40001` 后，新开一个事务，只重试之前的删除操作。

```sql
DELETE FROM team_admins
WHERE team_id = 7 AND user_id = 102;
```

这时 101 已经被删除。直接执行这条语句，数据库完全可以允许它成功。因为这次请求没有再检查团队里还剩多少位管理员。

正确的重试范围应当包含查询、业务判断和写入。

第一次，B 查到 2 人，尝试删除 102，提交失败。第二次，B 在新事务里查到 1 人，服务应该提示用户先指定其他管理员。

**数据库重试成功，接口最终仍然可以返回业务拒绝。**

生产环境中应该限制重试次数，结合请求剩余时间做退避。依赖这项保证的读写路径都需要采用相应的可串行化事务，并且各条路径单独执行时就应该遵守业务规则。[PostgreSQL 序列化失败处理](https://www.postgresql.org/docs/18/mvcc-serialization-failure-handling.html)

如果取消权限后还要通知用户，可以把待发送的通知和权限变更写入同一笔事务，再由后台任务发送。这样，失败那一轮写入的通知也会一起回滚。具体实现可以参考 [Transactional Outbox](/2026/12/04/2026-12-04-transactional-outbox/)。

## 7. 生产环境中的检查与恢复

对于这个团队管理接口，如果权限变更的入口比较集中，可以使用读已提交，在同一事务中先锁团队行，再单独读取管理员名单。代码评审时，尤其要留意有人把两次查询合并成一次，或者把第二次查询交给只读副本。

如果采用可串行化事务，建议在监控里区分第一次尝试、事务重试和最终业务结果。一次正常的业务拒绝与一次重试耗尽，需要不同的处理方式。

| 观察项 | 出现异常后优先检查 |
| --- | --- |
| 团队行的锁等待时间 | 是否有批处理长时间占锁，事务中是否包含外部请求 |
| `40001` 次数和重试耗尽次数 | 哪类权限变更同时发生，失败后是否重新执行了检查 |
| 取消最后一位管理员的拒绝次数 | 是否有批量操作在反复提交相同请求 |
| 没有管理员的有效团队数 | 是否存在绕过检查的脚本、注销流程或历史数据 |

如果线上已经出现了没有管理员的团队，修复接口以后，旧数据仍然需要处理。

在本文的简化模型里，可以从团队表出发，查找没有任何管理员记录的团队。

```sql
SELECT t.id
FROM teams AS t
WHERE NOT EXISTS (
    SELECT 1
    FROM team_admins AS a
    WHERE a.team_id = t.id
);
```

从 `team_admins` 表直接按团队分组会漏掉最需要找的那批数据。管理员人数为 0 的团队，在这张表里连一行记录都没有。

实际排查时还要排除已经解散或尚未完成初始化的团队。由平台运维人员结合变更审计和团队归属确认恢复对象，再通过经过授权的恢复流程补回管理员，最后重新执行查询核对结果。

## 8. 自测

{% self_check rollback %}

{% self_check retry %}

回到最初的问题。排查这类并发故障时，可以把两个时刻分别标出来。**请求在什么时候拿到了锁？决定能否删除的那条查询，又在什么时候取得了快照？** 这两个时刻之间，可能正好发生了另一个事务的提交。

## 参考资料

1. [PostgreSQL 18 · 事务隔离与快照](https://www.postgresql.org/docs/18/transaction-iso.html)
2. [PostgreSQL 18 · 显式锁与行锁冲突](https://www.postgresql.org/docs/18/explicit-locking.html)
3. [PostgreSQL 18 · 应用层一致性检查](https://www.postgresql.org/docs/18/applevel-consistency.html)
4. [PostgreSQL 18 · 事务 ID 与快照信息函数](https://www.postgresql.org/docs/18/functions-info.html)
5. [PostgreSQL 18 · 序列化失败与事务重试](https://www.postgresql.org/docs/18/mvcc-serialization-failure-handling.html)
