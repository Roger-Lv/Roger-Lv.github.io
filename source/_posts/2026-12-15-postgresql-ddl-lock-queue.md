---
title: "PostgreSQL 锁等待队列：加列还没拿到锁，为什么订单查询也被堵住了？"
date: 2026-12-15 13:58:00
categories: 后端
tags: [数据库, 故障排查]
description: "一张只有一行数据的订单表，两个普通查询，中间插入一条 ALTER TABLE。用 PostgreSQL 18.3 复现等待中的变更怎样阻塞新查询，以及 lock_timeout 能保护哪一段。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  queue:
    type: 理解检查
    question: 订单查询 C 的阻塞者是 B。仅凭这个信息，能确定 B 已经拿到了排他锁吗？
    choices:
      - answer: 能，只有持有锁的事务才会出现在阻塞者列表中
        explanation: 第一次实验里，B 还在等 A，自己的 granted 为 false。它排在 C 前面，申请的锁又和 C 冲突，因此也会出现在列表里。
      - answer: 还要看 B 在订单表上的锁是否已经获准
        correct: true
        explanation: 两次实验中 C 都在等 B。第一次 B 正在排队，第二次 B 已经持锁。只有第一次可以靠缩短 B 的等锁时间限制这段等待。
---

> 从订单表增加配送备注字段开始，介绍 PostgreSQL 如何处理排队中的锁请求，以及怎样为数据库变更设置合理的等待时间。

## 1. 给订单表增加一个字段

用户下单时，可以填写一句配送备注，例如“放在门口”。

订单服务需要保存这段文字。对于已经创建的订单，备注可以为空。最直接的实现是在订单表中增加一个字段。

```sql
ALTER TABLE public.orders ADD COLUMN delivery_note text;
```

发布时，先执行这条 SQL，成功后再上线读写新字段的代码。

实际执行时，变更脚本一直没有返回。接着，用户打开订单详情页，连下面这条查询也开始等待。

```sql
SELECT status FROM public.orders WHERE id = 104;
```

这条查询只读取订单状态，根本用不到配送备注。查看数据库时还能发现，`ALTER TABLE` 自己也在等锁。

它还没有拿到锁，为什么会影响其他请求？

**在 PostgreSQL 中，一个排在前面、尚未获得锁的请求，也可能阻塞后面与它冲突的请求。** 即使当前持有锁的事务允许其他人读表，后来的查询仍可能需要排队。

<!-- more -->

## 2. 两个普通查询之间发生了什么？

### 2.1 客服先查了一次订单

假设客服打开订单 104 的详情页。后台服务使用连接 A 开启事务，读取订单状态。

```sql
BEGIN;
SELECT status FROM public.orders WHERE id = 104;
-- 已经返回 PAID，应用还没有提交事务
```

此时，应用正在等待另一个服务返回物流信息。

数据库已经执行完查询，但还没有收到 `COMMIT` 或 `ROLLBACK`。在 PostgreSQL 中，这种连接状态叫作 `idle in transaction`，表示连接当前没有执行 SQL，事务仍然处于打开状态。

普通查询会在订单表上取得一把共享锁，名称是 `ACCESS SHARE`。在这个例子里，查询结束后，锁会一直保留到事务结束。

另外一名用户通过连接 C 查询相同的订单。两个普通查询需要的锁彼此兼容，C 可以直接读到 `PAID`。

### 2.2 发布程序开始加列

保持 A 的事务不变。现在让发布程序使用连接 B 执行加列操作。

修改表结构的 SQL 通常称为 DDL（Data Definition Language，数据定义语言）。本例的 `ADD COLUMN` 需要在订单表上取得 `ACCESS EXCLUSIVE` 锁。这种锁与普通查询取得的共享锁冲突。

因此，B 只能等待 A 结束事务。

这里容易混淆两个问题。

- **需要重写历史数据吗？** 本例新增的是允许为空、没有指定默认值的普通文本列。PostgreSQL 18 无需逐行改写已有订单。
- **需要等其他事务吗？** 需要。修改表定义之前，仍然要取得相应的表锁。

即使订单表里只有一行数据，第二个问题仍然存在。[PostgreSQL 18 的 ALTER TABLE 说明](https://www.postgresql.org/docs/18/sql-altertable.html)

### 2.3 用户再次打开订单详情页

等 B 已经进入等待队列，再让 C 发起一次新的查询。C 上一次查询使用自动提交，事务已经结束，因此这次需要重新申请共享锁。

```mermaid
flowchart TB
  C["C · 用户查询订单<br/>申请共享锁"] -->|"等前面排队的 B"| B["B · 增加配送备注<br/>申请排他锁"]
  B -->|"等 A 释放锁"| A["A · 客服已查完订单<br/>持有共享锁"]
```

如果只看 A 和 C，两把共享锁可以同时存在。但现在它们之间多了一个正在申请排他锁的 B。

假如后来的读请求都可以越过 B，只要订单查询持续到达，B 就可能一直等不到某个没有读者的时刻。

PostgreSQL 的 `pg_blocking_pids()` 函数可以查询一个数据库进程正在等谁。它会报告两种阻塞关系。

| 阻塞关系 | 原因 | 本例 |
|---|---|---|
| 硬阻塞（Hard Block） | 对方已经持有冲突的锁 | B 等 A |
| 软阻塞（Soft Block） | 对方排在前面，正在申请与自己冲突的锁 | C 等 B |

这里的“软”描述的是阻塞者尚未获得这把锁。对用户而言，订单详情页仍然要等。[PostgreSQL 对两种阻塞关系的定义](https://www.postgresql.org/docs/18/functions-info.html#FUNCTIONS-INFO-SESSION)

## 3. 怎样查出这条等待链？

排查时，可以另外打开一条数据库连接，组合使用三个信息来源。

- `pg_stat_activity` 提供连接状态、事务开始时间等信息。
- `pg_locks` 列出已获得和正在申请的锁。
- `pg_blocking_pids(pid)` 返回直接阻塞当前进程的进程编号。这里的 PID 指数据库服务进程的编号。

下面的 SQL 只查看当前数据库中订单表本身的锁，便于观察这个例子。

```sql
SELECT a.pid, a.application_name, a.state,
       a.xact_start, l.mode, l.granted, l.waitstart,
       pg_blocking_pids(a.pid) AS blocked_by
FROM pg_locks AS l
JOIN pg_stat_activity AS a ON a.pid = l.pid
WHERE l.locktype = 'relation'
  AND l.relation = 'public.orders'::regclass
  AND l.database = (
      SELECT oid FROM pg_database
      WHERE datname = current_database()
  )
ORDER BY a.pid;
```

在本机 PostgreSQL 18.3 中创建一张只包含订单 104 的表，按前面的顺序执行。下表保留了这次实测的进程编号，省略了时间列。

| 连接与 PID | 锁模式 | granted | blocked_by |
|---|---|---|---|
| A · 5710 | AccessShareLock | true | {} |
| B · 5711 | AccessExclusiveLock | false | {5710} |
| C · 5712 | AccessShareLock | false | {5711} |

从出现超时风险的 C 往回查。

1. C 正在等 5711，也就是发布程序 B。
2. B 的 `granted` 为 `false`，说明它也没拿到锁。继续查，B 正在等 5710。
3. A 的 `granted` 为 `true`，状态是 `idle in transaction`。它已经拿到锁，正在等应用发来下一条指令。

如果只筛选正在执行 SQL 的连接，就可能把 A 漏掉。如果只查看已经持有锁的进程，又会漏掉直接挡住 C 的 B。

这也是为什么单看慢查询列表很难解释这个现象。客服查询本身可能很快，耗时发生在查询返回以后、事务提交以前。

## 4. 两种恢复方式

### 4.1 让正在排队的变更退出

可以给本次迁移设置一个较短的等锁时间。

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.orders ADD COLUMN delivery_note text;
COMMIT;
```

`SET LOCAL` 只在当前事务内生效。上面展示的是成功路径。如果加列失败，迁移程序应回滚这次事务，记录失败并停止依赖新字段的发布步骤。

实验中，A 一直没有提交。B 等锁超时后返回错误码 `55P03`，脚本回滚了这次迁移。随后检查数据库，得到三个结果。

- A 的事务仍然打开，订单表上的共享锁依然存在。
- C 已经返回 `PAID`。
- 订单表中没有 `delivery_note` 字段。

**用户查询恢复和数据库变更成功是两件事。** B 退出等待队列后，C 只需要与 A 共享这张表，订单查询就可以继续。发布程序仍然需要择机重试。

### 4.2 让变更取得锁并提交

接下来让 A 提交事务，再由 B 重试加列。

这次加列语句顺利返回。为了观察锁的释放时机，实验特意让 B 暂时停在 `COMMIT` 之前，再让 C 查询订单。

| 连接 | 当前状态 | 锁模式 | granted |
|---|---|---|---|
| B | idle in transaction | AccessExclusiveLock | true |
| C | active | AccessShareLock | false |

C 仍然在等 B。但这一次，B 已经持有排他锁。即使再等两秒，B 也不会因为之前设置的 `lock_timeout` 自动提交。

脚本让 B 提交后，C 读到 `PAID`。再次查询订单，配送备注列已经存在，订单 104 的备注值为 `NULL`。

因此，将加列和耗时的数据回填放进同一个事务会有额外风险。即使加列只花了很短的时间，排他锁也可能一直保留到整批回填结束。

## 5. 生产环境怎样安排表结构变更？

### 5.1 分开控制等锁时间和持锁时间

`lock_timeout` 限制每一次获取锁的等待时间。语句可能需要取得多把锁，这个值并不代表整个迁移最多执行多久。

`statement_timeout` 限制单条语句的执行时间，包含这条语句的等锁时间。若希望优先看到等锁超时，应将它设得比 `lock_timeout` 更长。两个参数都无法替应用提交一个已经执行完 SQL、正在空闲的事务。

本次实验选择两秒，是为了留出观察等待队列的时间。假如订单接口只能容忍 300 毫秒延迟，两秒就已经足够让一批请求超时。应结合业务延迟预算设置迁移的等待时间，并限制重试次数，避免脚本失败后立刻重新排队。

### 5.2 缩短事务，分阶段发布

对于配送备注这个需求，可以采用以下步骤。

1. 客服服务读完订单后尽快结束数据库事务，再调用物流接口。前提是后续流程允许把两次读取拆开。
2. 发布程序在短事务中增加可空列，成功后立即提交。
3. 确认变更已经提交，再发布读写新字段的应用版本。旧订单的备注允许为空。
4. 如果还需要补充历史数据，单独安排分批任务，每批独立提交。

迁移失败后，由发布程序负责重试。若提交时连接断开，程序无法确认提交结果，应先核对迁移记录以及实际列名、类型和约束，再决定是否重跑。

### 5.3 监控哪些信号？

发布期间，可以把下面几项指标放在同一条时间线上观察。

| 信号 | 需要确认的问题 |
|---|---|
| 最早的未结束事务及其状态 | 查询返回以后，应用是否还在事务中等待其他服务？ |
| 排他锁请求的等待时间 | 变更卡在获取锁，还是已经持锁执行？ |
| 等待同一个 PID 的连接数 | 有多少业务请求开始在变更后面排队？ |
| 连接池等待时间和订单接口高分位延迟 | 数据库内的等待是否已经影响到更多请求？ |

一个长读事务在不同系统中会造成不同的现象。之前的 [SQLite WAL 实验](/2026/12/10/2026-12-10-sqlite-wal-long-reader/)里，旧快照限制了检查点的回写进度。这里，A 单独存在时，另一个普通查询一直可以执行。只有 B 进入等待队列以后，新的订单查询才开始等待。

## 6. 本地复现

[下载 PostgreSQL 锁等待实验脚本](/examples/pg-ddl-queue.py)。本次使用 macOS、PostgreSQL 18.3、Python 3.12 和 Psycopg 3.3.10。Psycopg 是 Python 连接 PostgreSQL 的驱动。

准备好 PostgreSQL 18 的 `initdb`、`pg_ctl` 和 `postgres` 命令，以普通用户执行以下命令。

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install 'psycopg[binary]==3.3.10'
.venv/bin/python pg-ddl-queue.py
```

脚本创建临时数据库实例，只使用私有目录中的 Unix 套接字，不连接现有业务库。三条连接模拟请求，第四条连接观察锁。脚本确认 B 已经排队才发起 C 的查询，结束后关闭实例并清理临时目录。

复现时，进程编号会变化。最值得核对的是两份快照中的 `granted`。同样是 C 等 B，第一次 B 还在排队，第二次 B 已经拿到锁。前者需要限制变更等锁的时间，后者需要尽快结束持锁事务。

{% self_check queue %}

## 参考资料

1. [PostgreSQL 18 · 表锁模式和冲突关系](https://www.postgresql.org/docs/18/explicit-locking.html#LOCKING-TABLES)
2. [PostgreSQL 18 · pg_locks 的字段与等待状态](https://www.postgresql.org/docs/18/view-pg-locks.html)
3. [PostgreSQL 18 · pg_stat_activity 的连接状态](https://www.postgresql.org/docs/18/monitoring-stats.html#MONITORING-PG-STAT-ACTIVITY-VIEW)
4. [PostgreSQL 18 · 语句超时和锁等待超时](https://www.postgresql.org/docs/18/runtime-config-client.html#GUC-LOCK-TIMEOUT)
5. [PostgreSQL 18 · SET LOCAL 的作用范围](https://www.postgresql.org/docs/18/sql-set.html)
6. [PostgreSQL 18 · SQLSTATE 错误码](https://www.postgresql.org/docs/18/errcodes-appendix.html)
