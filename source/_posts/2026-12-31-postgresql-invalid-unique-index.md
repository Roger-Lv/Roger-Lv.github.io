---
title: "PostgreSQL 唯一索引创建失败，谁拦住了重复领券？"
title_break_after: "，"
date: 2026-12-31 14:09:57
categories: 后端
tags: [数据库, SQL, 故障排查]
description: "同一次领券，直接插入报重复，写上 ON CONFLICT 却找不到唯一索引。用 PostgreSQL 18.3 的六组实验，分析并发建索引的提交过程、INVALID 状态和失败后的恢复方式。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
stack_tables: true
mermaid: true
quizzes:
  diagnose:
    type: 理解检查 · 1 / 2
    question: 发布工具重试后显示成功。索引名称正确，ready 为真、valid 为假，构建进度里还有一行 waiting for old snapshots。现在应该怎么做？
    choices:
      - answer: 立即删除索引，因为它已经失效
        explanation: 这也是正常构建会经过的状态。还有活动的构建进程，先查它在等待哪个事务。
      - answer: 查清持有旧快照的事务，再确认构建的最终状态
        correct: true
        explanation: 等待期间新写入已经可能触发唯一性检查，但带列名的 ON CONFLICT 还不能依赖这个索引。
      - answer: 直接上线依赖新索引的写法
        explanation: IF NOT EXISTS 可以因为同名对象存在而跳过创建。它没有验证索引是否已经可用。
  retry:
    type: 理解检查 · 2 / 2
    question: 将带列名的冲突处理改成 ON CONFLICT DO NOTHING，接口不再报错。能否据此判定用户没有重复领券？
    choices:
      - answer: 能，语句成功就代表 PostgreSQL 检查了活动和用户
        explanation: 在 B 组中，同名索引没有参与新写入。这条语句成功插入了第二条记录。
      - answer: 能，只要日志里没有 23505
        explanation: 真正跳过冲突和直接插入新行都可以不报错。两种结果对业务的含义完全不同。
      - answer: 不能，要确认唯一规则、受影响行数和实际领券记录
        correct: true
        explanation: B 组插入一行，C 组插入零行。即便是零行，表上还有其他唯一规则时也要确认冲突来自哪里。
---

> 从一次重复领券出发，用六组实验解释 PostgreSQL 并发创建唯一索引的过程，以及构建中断后如何判断索引是否生效。

## 1. 一次重复领券

一个活动允许每位用户领取一张优惠券。

用户 42 已经在网页上领过活动 7 的优惠券。稍后，他又在 App 里点击了领取按钮。

领券表里已经有一条记录。

```sql
CREATE TABLE public.coupon_issue (
    campaign_id int NOT NULL,
    user_id bigint NOT NULL,
    channel text NOT NULL
);

INSERT INTO public.coupon_issue VALUES (7, 42, 'web');
```

最直观的实现是先按活动和用户查询。如果查到了，就返回“已经领取”。如果没查到，就插入一条记录。

这能处理先后到达的请求。但如果第一次领券时，网页和 App 同时发起请求，两个请求可能都查不到记录，随后各自插入一行。

因此，我们准备给 `(campaign_id, user_id)` 增加一个唯一索引。无论用户从哪个渠道进入，同一个活动下只能保留一条该用户的领券记录。

线上一直有人领券。为了允许其他请求在建索引期间继续写入，迁移脚本使用了 `CONCURRENTLY`。

```sql
CREATE UNIQUE INDEX CONCURRENTLY uq_coupon_once
ON public.coupon_issue (campaign_id, user_id);
```

现在假设迁移执行到一半，被取消了。发布工具记录了失败，业务服务还在运行。

这时用户 42 又来领券。服务直接执行下面的语句。

```sql
INSERT INTO public.coupon_issue VALUES (7, 42, 'app');
```

数据库返回 `23505`，表示违反唯一性要求。错误中指出的索引正是 `uq_coupon_once`。

既然已经能检测到冲突，我们把重复领券改成直接跳过。

```sql
INSERT INTO public.coupon_issue VALUES (7, 42, 'app')
ON CONFLICT (campaign_id, user_id) DO NOTHING;
```

这一次，数据库却返回了另一个错误。

```text
42P10
there is no unique or exclusion constraint matching the ON CONFLICT specification
```

同一张表、同一对列、同一条记录。前一条 SQL 说记录重复，后一条 SQL 却找不到可以处理这次冲突的唯一索引。

**在 PostgreSQL 中，并发创建的唯一索引可以先参与新数据的写入，稍后才对查询和指定列的冲突处理生效。如果创建过程在这两步之间中断，前一步的结果可能已经提交。**

<!-- more -->

## 2. 创建一个索引，为什么要分几次提交？

普通的 `CREATE INDEX` 在构建期间会阻挡表上的写入。并发创建索引允许业务继续修改数据，同时也带来了一个问题。

假设数据库已经扫描过领券表的某个位置，随后有一笔新的领券记录写了进去。第一次扫描得到的索引里，可能没有这条记录。

PostgreSQL 需要处理两类数据。

1. 扫描过程中，已经写入表、但可能遗漏在新索引之外的记录。
2. 从某个时间点开始，后续业务请求不断插入或更新的记录。

解决第二个问题，可以先要求新的写入维护索引。再回过头来检查第一个问题，补齐构建期间可能遗漏的记录。

### 2.1 索引的两个状态

PostgreSQL 在系统目录 `pg_index` 中记录索引状态。这里先看两个字段。

| 字段 | 作用 |
| --- | --- |
| `indisready` | 执行插入和更新时，是否需要维护这个索引 |
| `indisvalid` | 这个索引是否已经通过验证，可以供查询规划器使用 |

下文将它们分别简称为 `ready` 和 `valid`。查询规划器负责决定一条查询应该怎样执行，例如直接扫描整张表，或者从某个索引定位记录。

### 2.2 从登记到可用

沿着一次成功的并发构建，观察其他连接在不同阶段能看到什么。图中的 1 表示真，0 表示假。特别留意第二步和第三步。

**第一步，登记索引。** 数据库先把索引定义写入系统目录并提交。用索引名已经能查到它，此时两个字段都是 `false`。

**第二步，构建索引。** 等待可能影响第一次扫描的写事务结束，扫描领券表并建立索引。这个阶段提交后，`ready` 变成 `true`。后续新写入开始维护它，`valid` 仍然是 `false`。

**第三步，校验历史数据。** 数据库等待可能遗漏索引维护的旧写事务结束，再次检查表和索引，补上缺失的索引项。

即便校验完成，还有一个问题。较早开始的查询可能仍然看到旧版本的行，而新索引不一定包含这些旧版本。因此，构建进程还要等待可能受影响的旧快照释放。快照可以理解为一次查询所能看到的那一版数据。

**第四步，标记有效。** 满足上述条件后，数据库将 `valid` 设为 `true` 并提交。新查询可以考虑使用这个索引。

这里最容易忽略的是第二步结束时的那次提交。后面的校验或等待被取消，已经提交的 `ready` 不会跟着撤销。

这也是为什么 `CREATE INDEX CONCURRENTLY` 需要在显式事务块之外单独执行。使用迁移工具时，要确认它是否默认给整份脚本包了一层事务。

[PostgreSQL 18 的并发建索引说明](https://www.postgresql.org/docs/18/sql-createindex.html) · [18.3 源码中的阶段提交](https://github.com/postgres/postgres/blob/REL_18_3/src/backend/commands/indexcmds.c#L1704-L1734) · [等待旧快照并标记有效](https://github.com/postgres/postgres/blob/REL_18_3/src/backend/commands/indexcmds.c#L1755-L1808)

## 3. 同样是取消，结果一样吗？

我们把正常完成的构建记作 A 组。再做两次实验，只改变取消构建的时机。B 组在第一次扫描前取消，C 组在校验后的等待阶段取消。

两次实验都从同一条领券记录开始。我们让两个连接分别保留一个未结束的事务。

- **写入连接**替用户 99 领取一张券，暂不提交。
- **查询连接**在可重复读隔离级别下查一次用户 42 的领券记录，保持事务打开。这样它会一直保留这次读取使用的快照。

第三个连接开始创建唯一索引。第四个连接只负责观察进度，在指定阶段取消本次实验的构建命令。

```mermaid
sequenceDiagram
    participant W as 写入连接
    participant I as 建索引
    participant R as 查询连接
    R->>R: 读取 42，保留快照
    W->>W: 插入 99，暂不提交
    I->>W: 等待旧写事务
    Note over W,I: B 组在此取消
    W-->>I: C 组回滚 99
    I->>I: 完成初建并提交，随后校验
    I->>R: 等待旧快照
    Note over I,R: C 组在此取消
```

图中的跨连接箭头表示等待关系和等待解除。整个实验没有让用户 99 的领券记录提交。

### 3.1 第一次扫描前取消

B 组等到构建进度显示 `waiting for writers before build`，也就是在等用户 99 所在的写事务结束。此时取消命令。

索引名称已经存在，`ready=false`，`valid=false`。

等实验连接释放事务后，重复插入用户 42 的记录，数据库返回 `INSERT 0 1`。最后一个数字表示插入了一行。如果业务提交这次写入，用户 42 就会有两条领券记录。

### 3.2 等待旧快照时取消

C 组的初始条件完全相同。区别在于这次先让写入连接回滚，允许构建继续。

等到进度显示 `waiting for old snapshots`，并确认它在等待前面的查询连接，再取消命令。

此时 `ready=true`，`valid=false`。同样插入用户 42 的记录，结果变成了 `23505`。换成还没有领过券的用户 43，仍然可以正常插入。

**两次取消的错误码都是 `57014`，查看索引也都能看到 `INVALID`。仅凭这两个信息，无法判断重复领券会不会被拦住。**

另一个需要注意的边界是，C 组证明了这次重复写入会被拒绝。只要索引还没有通过验证，就不能据此推断全表的历史数据已经满足唯一性要求。[`pg_index` 字段定义](https://www.postgresql.org/docs/18/catalog-pg-index.html)

## 4. 为什么 ON CONFLICT 反而报错？

再看 C 组。保留同一个无效索引，只改变插入语句的写法。

![同一份 ready 为真、valid 为假的唯一索引。普通插入报 23505，指定冲突列报 42P10，省略冲突目标则跳过了本次重复写入。](/figures/pg-invalid-unique-probes.svg)

### 4.1 普通 INSERT

执行器把一行记录写入表时，还要为需要维护的索引写入索引项。

C 组的唯一索引已经进入这个过程。插入 `(7, 42)` 时，索引里存在相同的键，唯一性检查失败，整条插入语句失败。

### 4.2 指定冲突列

`ON CONFLICT (campaign_id, user_id)` 多了一步。

数据库在生成执行计划时，需要根据这两列找出能够判断冲突的唯一索引。PostgreSQL 将选出来负责判断冲突的索引称为 **Arbiter Index**。

在 PostgreSQL 18.3 的[索引推断代码](https://github.com/postgres/postgres/blob/REL_18_3/src/backend/optimizer/util/plancat.c#L810-L837)中，`indisvalid=false` 的候选索引会被跳过。

实验表上没有第二个满足要求的索引。因此，数据库在生成计划时就报了 `42P10`，还没有执行到写入记录的那一步。

[之前的标签创建案例](/2026/12/21/2026-12-21-postgresql-on-conflict-returning/)中，数据库已经找到了有效的唯一索引，问题发生在跳过插入后，当前查询能否读到标签 ID。这里连负责判断冲突的索引都没有选出来。

### 4.3 省略冲突列

还有一种写法。

```sql
INSERT INTO public.coupon_issue VALUES (7, 42, 'app')
ON CONFLICT DO NOTHING;
```

这条语句没有指定要匹配的列。在这张表上，执行器会直接检查已经参与写入的唯一索引，无需先按列名选出一个索引。C 组的索引已经参与写入检查，实验结果是 `INSERT 0 0`，没有新增记录。

把同一条语句放到 B 组，结果却是 `INSERT 0 1`。此时唯一索引还没有参与新写入。

这两次请求都没有报错。一次阻止了重复领券，另一次却允许插入。

生产环境中，如果表上还有其他唯一索引，省略冲突目标还可能跳过其他类型的冲突。因此，不建议为了消除 `42P10` 就直接删掉列名。

[PostgreSQL 18 的冲突目标说明](https://www.postgresql.org/docs/18/sql-insert.html) · [执行器如何选择需要检查的索引](https://github.com/postgres/postgres/blob/REL_18_3/src/backend/executor/execIndexing.c#L580-L609)

## 5. 迁移重试成功，索引修好了吗？

实际的迁移脚本经常会加上 `IF NOT EXISTS`，方便重复执行。

```sql
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_coupon_once
ON public.coupon_issue (campaign_id, user_id);
```

D 组直接在 C 组留下的数据库上执行这条语句。

客户端收到 `CREATE INDEX` 完成标记，同时收到一条 `NOTICE`，提示同名对象已经存在，本次创建被跳过。

再次检查，索引的对象编号没有变化。`ready` 仍然为真，`valid` 仍然为假。指定冲突列的插入依旧报 `42P10`。

**`IF NOT EXISTS` 检查同名对象是否存在。它不会替迁移工具验证索引定义，也不会接着上一次中断的位置继续构建。**

因此，一次索引迁移至少需要分别确认三件事。

1. 目标表上是否有预期的索引。
2. 索引定义是否符合业务要求，包括唯一性、列和过滤条件。
3. 索引是否已经构建完成，业务依赖的 SQL 能否正常执行。

## 6. 生产环境如何排查和恢复？

### 6.1 先看构建是否仍在进行

发现 `INVALID` 时，先查 [`pg_stat_progress_create_index`](https://www.postgresql.org/docs/18/progress-reporting.html)。正常构建期间也会经过无效状态。

```sql
SELECT pid, command, phase, current_locker_pid,
       index_relid::regclass AS index_name
FROM pg_stat_progress_create_index
WHERE relid = 'public.coupon_issue'::regclass;
```

如果还在等待，结合 `phase` 和 `current_locker_pid` 确认正在等谁。必要时按[锁等待排查方法](/2026/12/15/2026-12-15-postgresql-ddl-lock-queue/)查看相关会话和事务的持续时间。

查询进度时，还要结合当前连接的监控权限和迁移任务日志。一次没有查到进度，不能单独作为清理依据。

### 6.2 核对索引和业务数据

确认构建已经结束后，按目标表查询索引。

```sql
SELECT indexrelid::regclass AS index_name,
       indisunique, indisready, indisvalid,
       pg_get_indexdef(indexrelid) AS definition
FROM pg_index
WHERE indrelid = 'public.coupon_issue'::regclass;
```

再按业务规则检查重复记录。

```sql
SELECT campaign_id, user_id, count(*) AS copies
FROM public.coupon_issue
GROUP BY campaign_id, user_id
HAVING count(*) > 1;
```

这条查询适用于本文的两个非空列和无过滤条件的唯一索引。大表执行前要评估扫描成本。并发写入仍在继续时，这次查询也只能反映当前快照里的数据。

```mermaid
flowchart TD
    A["发现无效索引"] --> B{"构建仍在运行？"}
    B -->|是| C["核对阶段和等待会话"]
    B -->|已确认结束| D{"定义正确且数据无重复？"}
    D -->|否| E["核对流水，修正数据或定义"]
    D -->|是| F["重建并验证索引"]
    E --> G["按修正后的方案重新迁移"]
    G --> H["复查领券请求和记录数"]
    F --> H
```

### 6.3 定义正确，数据没有重复

E 组保留前面的索引定义，单独执行了并发重建。

```sql
REINDEX INDEX CONCURRENTLY public.uq_coupon_once;
```

在 PostgreSQL 18.3 的这次实验中，重建后索引名称相同，对象编号发生变化。`ready` 和 `valid` 都变成了 `true`。这时，指定两列的 `ON CONFLICT` 可以正常跳过重复领取。

如果要并发重建一个无效索引，PostgreSQL 18 支持使用这里的 `REINDEX INDEX` 形式。它也需要在显式事务块之外执行。重建需要额外的存储空间，也可能再次等待旧事务或失败。[REINDEX 的限制和失败处理](https://www.postgresql.org/docs/18/sql-reindex.html)

### 6.4 定义错误，或者历史数据已经重复

如果索引建错了列，按原定义重建也得不到想要的规则。需要设计正确的索引，并安排新旧规则切换的顺序。

如果同一用户已经有两笔发券记录，需要先核对发券流水、券码和核销情况。数据库里删除一行，并不会自动收回已经发出去的券。

在确认业务处理方式之前，领券服务可以暂时关闭受影响活动的发放入口。对于可能仍在阻止重复写入的无效索引，先评估移除它会留下多长的保护空档，再决定如何替换。数据核对和迁移完成后，再恢复发放。

## 7. 六组 PostgreSQL 实验

[下载完整实验脚本](/examples/pg-invalid-unique.py)。本次实测使用 PostgreSQL 18.3、Python 3.12 和 psycopg 3.3.11。

脚本会创建临时数据库实例，只监听独立目录中的 Unix 套接字。请使用普通用户运行，确保 `initdb` 和 `pg_ctl` 来自同一套 PostgreSQL 18 安装。

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install 'psycopg[binary]==3.3.11'
.venv/bin/python pg-invalid-unique.py
```

下面是三次独立运行都得到的结果。表中的两个状态依次为 `ready` 和 `valid`，1 表示真，0 表示假。每条测试写入单独执行，观察结果后回滚，避免上一条测试改变下一条测试的条件。

| 实验条件 | 状态 | 普通重复插入 | 指定两列跳过冲突 |
| --- | --- | --- | --- |
| A · 正常完成 | 1 / 1 | 23505 | 跳过 |
| B · 第一次扫描前取消 | 0 / 0 | 插入一行 | 42P10 |
| C · 等待旧快照时取消 | 1 / 0 | 23505 | 42P10 |
| D · 在 C 上按同名重试 | 1 / 0 | 23505 | 42P10 |
| E · 在 D 上并发重建 | 1 / 1 | 23505 | 跳过 |
| F · 建索引前已有两张券 | 0 / 0 | 插入一行 | 42P10 |

F 组没有主动取消。创建前，表里已经有两条 `(7, 42)` 记录。建索引本身报了 `23505`，残留索引的 `ready` 为假。它与 C 组的区别在于，失败发生在第一次扫描建立唯一索引的过程中。

脚本还做了一次查询对照。按活动和用户读取 `channel` 时，A、E 使用了 `Index Scan`，其余四组都使用了 `Seq Scan`，也就是顺序扫描。

由于实验表只有一两行，为了观察索引能否参与查询，我在测试事务里临时设置了 [`enable_seqscan=off`](https://www.postgresql.org/docs/18/runtime-config-query.html)。这个设置降低规划器选择顺序扫描的倾向。上述结果用于验证索引可用性，不能拿来比较性能。线上看到一次顺序扫描，也不能反推出索引失效。

## 8. 上线后应该观察什么？

对于领券服务，我会把迁移和业务指标放在一起看。

- **迁移任务**记录目标表、索引定义、执行结果和数据库通知。命令结束后回查状态，避免把同名跳过当成构建成功。
- **数据库监控**关注长期处于等待阶段的构建任务，以及任务结束后仍然无效的索引。
- **领券接口**按操作和索引名称区分 `23505`，单独统计 `42P10`。同时记录新增行数和跳过次数。
- **业务核对**按活动和用户检查发券流水。一次重复请求应当保留原来的券，再给一位新用户发券应当只增加一条记录。

回到活动 7。用户 42 再次领取时，接口能返回原来的领取结果，表里仍然只有一条记录。用户 43 第一次领取时，能正常得到一张券。再结合索引定义和状态，才能确认这次迁移达到了业务目的。

## 9. 理解检查

{% self_check diagnose %}
{% self_check retry %}

## 参考资料

1. [PostgreSQL 18 · 并发创建索引](https://www.postgresql.org/docs/18/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY)
2. [PostgreSQL 18 · INSERT 与冲突处理](https://www.postgresql.org/docs/18/sql-insert.html#SQL-ON-CONFLICT)
3. [PostgreSQL 18 · 系统目录 pg_index](https://www.postgresql.org/docs/18/catalog-pg-index.html)
4. [PostgreSQL 18 · SQLSTATE 错误码](https://www.postgresql.org/docs/18/errcodes-appendix.html)
5. [PostgreSQL 18.3 · 查询规划器对无效索引的处理](https://github.com/postgres/postgres/blob/REL_18_3/src/backend/optimizer/util/plancat.c#L257-L270)
