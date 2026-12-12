---
title: "任务租约过期后，怎样挡住旧 Worker 的迟到回写？"
date: 2026-12-12 20:02:00
categories: 后端
tags: [数据库, SQL, 架构设计]
description: "同一个 CSV 导出任务被重新领取，第一次执行却抢先回写。用 PostgreSQL 双连接实验说明领取版本号怎样保护结果，以及保护范围在哪里。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  generation:
    type: 理解检查
    question: 任务被同一个 Worker 实例重新领取，领取版本从 1 增到 2。旧执行拿着版本 1 回写，会更新几行？
    choices:
      - answer: 更新一行，因为 Worker 实例没变
        explanation: 同一实例可以先后拿到两次领取凭证。完成语句检查的是执行时领到的版本。
      - answer: 更新零行，因为任务行已经是版本 2
        correct: true
        explanation: 版本 1 的结果失去了发布资格。数据库只接受当前这次领取持有的版本。
---

> 从一次 CSV 导出任务交接出发，说明 PostgreSQL 怎样用领取版本保护完成回写，以及怎样把这项保护延伸到文件发布。

## 1. 任务已经交给 B，为什么 A 还能完成它？

用户点击「导出订单」。接口插入任务 701，后台进程（Worker）领取它，生成 CSV，然后把文件地址和完成状态写回任务表。前端只要查到任务完成，就显示下载链接。

为了让任务在进程意外退出后还能继续，领取时写入一个到期时间。比如 A 领取后有 30 秒处理，超过期限，其他进程可以接手。这段有期限的领取权叫**租约**。

假设 A 生成文件时卡住了几秒。租约到期后，B 重新领取任务。B 还在导出，A 恢复运行，先把旧结果写回数据库。最直观的语句如下。

```sql
UPDATE export_job
SET status = 'done', result_key = $1, lease_until = NULL
WHERE id = $2 AND status = 'running';
```

此刻任务确实是 `running`。A 的更新成功，页面指向 A 的文件。B 真正完成时再运行这条语句，查到的状态已经是 `done`，更新了零行。**只检查任务状态，会让第一次执行的结果占用第二次领取的完成机会。**

站内的 Outbox 文章介绍过用行锁和租约领取待发事件。这里进一步追踪租约交接之后的写入，具体看迟到的旧执行能否修改任务结果。[Transactional Outbox 的领取与重试](/2026/12/04/2026-12-04-transactional-outbox/)

## 2. 给每一次领取一个版本号

在任务行上加一个从 0 开始的整数 `lease_generation`。每次成功领取，包括超时接手，都把它加 1，并把新值返回给领取者。A 拿到 `(701, 1)`，B 拿到 `(701, 2)`。这两个数字一起标识任务和本次执行。

领取要在一条语句或一个短事务里完成。下面的语句选出一行，锁住它，更新租约与版本，再返回凭证。这里用数据库的语句开始时间计算 30 秒租期。执行者在领取提交后才开始生成文件。

```sql
WITH candidate AS (
    SELECT id
    FROM export_job
    WHERE status = 'queued'
       OR (status = 'running' AND lease_until <= statement_timestamp())
    ORDER BY id
    LIMIT 1
    FOR UPDATE SKIP LOCKED
)
UPDATE export_job AS j
SET status = 'running',
    lease_until = statement_timestamp() + interval '30 seconds',
    lease_generation = j.lease_generation + 1
FROM candidate AS c
WHERE j.id = c.id
RETURNING j.id, j.lease_generation;
```

`FOR UPDATE SKIP LOCKED` 让其他领取者跳过已经被锁住的候选行。事务提交后，行锁释放，任务仍靠表里的租约和版本记录归属。长时间的文件生成在事务外进行。[PostgreSQL 的行锁与 SKIP LOCKED](https://www.postgresql.org/docs/18/sql-select.html#SQL-FOR-UPDATE-SHARE) · [RETURNING 如何返回更新结果](https://www.postgresql.org/docs/18/dml-returning.html)

完成时，把领取返回的版本加进同一条更新语句。

```sql
UPDATE export_job
SET status = 'done', result_key = $1, lease_until = NULL
WHERE id = $2
  AND status = 'running'
  AND lease_generation = $3
RETURNING result_key;
```

A 带着版本 1 到达时，任务行已经是版本 2，`RETURNING` 返回空集。B 带着版本 2 到达时，才有资格更新结果。即使两条更新撞在一起，在 PostgreSQL 默认的 Read Committed 隔离级别下，等待行锁的更新会对前一个事务提交后的行重新检查条件。把版本校验与写放在同一条语句里，才能覆盖等待期间的交接。若用更高的隔离级别，还需要让调用方按相应规则处理事务重试。[PostgreSQL 的更新条件重检](https://www.postgresql.org/docs/18/transaction-iso.html#XACT-READ-COMMITTED)

## 3. 只加一个条件，结果会怎样？

本地实验用 PostgreSQL 18.3 的两条连接分别扮演 A 和 B，用固定时间推进领取。A 在第 0 秒领取。第 29 秒，B 尝试领取，数据库返回空。第 31 秒，B 再次尝试，领取成功，版本变成 2。两个分支都在 B 领取提交后让 A 先完成，再让 B 完成。

```mermaid
sequenceDiagram
    participant A as Worker A
    participant DB as PostgreSQL
    participant B as Worker B
    A->>DB: 第 0 秒领取 701
    DB-->>A: 版本 1
    B->>DB: 第 31 秒重新领取
    DB-->>B: 版本 2
    A->>DB: 带版本 1 提交结果
    DB-->>A: 更新 0 行
    B->>DB: 带版本 2 提交结果
    DB-->>B: 更新 1 行
```

| 完成语句的检查 | A 更新行数 | B 更新行数 | 最终下载地址 |
| --- | ---: | ---: | --- |
| 任务 ID、运行状态 | 1 | 0 | `exports/701/1.csv` |
| 任务 ID、运行状态、领取版本 | 0 | 1 | `exports/701/2.csv` |

这两行是数据库执行结果，秒数是脚本传给 SQL 的示意时间。脚本同时断言最终版本为 2，以及页面会拿到哪一份结果。环境需要 PostgreSQL 的 `initdb`、`pg_ctl` 和 Python。装好 `psycopg[binary]==3.2.10` 后，用普通用户运行 `python postgres-job-lease-generation.py`。[下载双连接实验](/examples/postgres-job-lease-generation.py)

## 4. 版本号保护到哪里？

**到期表示任务可以被接手。** 这份实现把完成权限交给当前版本，所以 A 晚于到期时间、早于 B 接手时，仍可完成。如果业务要求到点立即拒绝完成，可以在完成语句中追加有效期条件，并接受临界时刻有些已经算出的结果需要重做。续租、标记失败和重新排队也要带上本次版本。否则一次迟到的续租就可能改变 B 的到期时间。

**数据库保护的是用户最终看到的文件地址。** 假如 A 和 B 都直接写同一个 `exports/701.csv`，A 即使被数据库拒绝，也可能晚一步覆盖 B 的文件。让两次领取各写自己的路径，再由带版本的更新发布获胜路径。旧执行上传的未引用文件可以异步清理。若外部系统会直接执行不可逆操作，它也需要对该操作提供幂等或验证凭证的能力。

上线后可以观察每分钟的超时接手次数、旧版本回写被拒绝次数，以及运行最长的任务年龄。验证时固定做一次交接：让 B 先拿到新版本，再放行 A 完成，并实际下载最终文件。期望看到 A 更新零行，页面只引用 B 的文件。

{% self_check generation %}
