---
title: "同一间会议室，为什么能订两次？用 PostgreSQL 排斥约束处理时段冲突"
date: 2026-12-08 14:02:00
categories: 后端
tags: [数据库, SQL, 架构设计]
description: "两个请求都查到 301 会议室空闲，为什么放进事务仍然会重复预约？用 PostgreSQL 双连接实验，追踪重叠、回滚、相邻时段与取消预约的结果。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  reinstate:
    type: 理解检查
    question: 甲取消了 14:00 到 15:00 的预约。乙随后订走同一间会议室的 14:15 到 14:45。客服现在能直接恢复甲的预约吗？
    choices:
      - answer: 可以，甲的预约编号更早
        explanation: 编号只标识记录。两条生效预约能否共存，取决于会议室和实际占用时段。
      - answer: 恢复会失败，乙的预约仍然有效
        correct: true
        explanation: 清空甲的取消时间会让旧记录重新参与约束检查。两段时间重叠，数据库拒绝这次更新。
---

> 从两个人同时预约 301 会议室开始，看数据库怎样在写入时判断两个时间段能否共存。

周五下午，甲想订 301 会议室的 14:00 到 15:00，乙想订 14:30 到 15:30。两个人几乎同时打开日历，都看到了空档。几秒钟后，两个人又各自收到了一封预约成功的邮件。到了 14:30，门口出现了两拨人。

查日志能找到两次空闲检查，也能找到两个成功提交的事务。服务没有漏掉任何一步。它漏掉的是一条写入规则：**同一间会议室的两条生效预约，只要时间重叠，最多只能提交一条。** 在 PostgreSQL 里，可以用排斥约束把这条规则交给数据库。

<!-- more -->

## 1. 两个事务为什么都能查到空闲？

先把时间边界说清楚。甲到 15:00 交还会议室，下一场可以在 15:00 准时开始。我们把甲的时段写成 `[14:00, 15:00)`，包含开始，不包含结束。

给定这个约定，查冲突只要两个条件：旧预约在新预约结束前已经开始，而且在新预约开始时尚未结束。服务最容易写成这样：

```sql
SELECT id
FROM booking
WHERE room_id = $1
  AND cancelled_at IS NULL
  AND starts_at < $3    -- 新预约的结束时间
  AND ends_at > $2;     -- 新预约的开始时间
```

如果查询返回零行，服务就插入预约。把查询和插入包进同一个事务，在 PostgreSQL 默认的 Read Committed（读已提交）隔离级别下，仍允许下面这个顺序发生。

| 顺序 | 甲的事务 | 乙的事务 |
| --- | --- | --- |
| ① | 查 14:00–15:00，返回零行 | |
| ② | | 查 14:30–15:30，也返回零行 |
| ③ | 插入甲的预约 | 插入乙的预约 |
| ④ | 提交成功 | 提交成功 |

甲和乙要创建的是两条全新的记录。给查询加上 `FOR UPDATE`，在这个例子里也锁不到任何预约行。给 `(room_id, starts_at)` 加唯一约束同样挡不住：14:00 和 14:30 是两个不同的值。这个问题和两个人编辑同一条商品记录不同，预约服务需要比较的是**两条记录覆盖的时间**。[PostgreSQL 的事务隔离](https://www.postgresql.org/docs/18/transaction-iso.html) · [前文：两个人同时改价，谁的保存该成功？](/2026/12/06/2026-12-06-http-if-match-postgres-conditional-write/)

## 2. 把「同一间，而且有重叠」写进表里

PostgreSQL 用 `tstzrange` 表示两个带时区时间点之间的范围，用 `&&` 判断两个范围是否重叠。排斥约束（exclusion constraint）检查一对记录。下面给它两个条件：房间号相等，预约时间重叠。**两个条件同时成立，数据库就拒绝让这两条生效记录共存。**

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE booking (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    room_id integer NOT NULL,
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    cancelled_at timestamptz,
    CHECK (starts_at < ends_at),
    CONSTRAINT booking_room_slot EXCLUDE USING gist (
        room_id WITH =,
        tstzrange(starts_at, ends_at, '[)') WITH &&
    ) WHERE (cancelled_at IS NULL)
);
```

`GiST` 是 PostgreSQL 为这条约束建立的索引类型。`btree_gist` 扩展让整数房间号的相等比较也能放进这棵索引。开始、结束时间都必须填写，且结束要晚于开始，避免空时段被当作有效预约。[范围类型与排斥约束](https://www.postgresql.org/docs/18/rangetypes.html#RANGETYPES-CONSTRAINT) · [btree_gist 扩展](https://www.postgresql.org/docs/18/btree-gist.html)

现在可以逐项读这张表。假设甲已经订下 301 的 14:00–15:00：

| 乙想订什么 | 能否提交 | 决定结果的条件 |
| --- | --- | --- |
| 301，14:30–15:30 | 冲突 | 同一房间，重叠半小时 |
| 301，15:00–16:00 | 可以 | 两段只在端点相接 |
| 302，14:30–15:30 | 可以 | 两个房间可以同时使用 |

最后那句 `WHERE (cancelled_at IS NULL)` 让取消过的预约保留在表里，同时释放对应时段。客服改时间、恢复旧预约，或批量导入新预约，只要写进同一张表，都要经过相同的检查。

## 3. 甲还没提交，乙会立刻收到冲突吗？

这时给乙返回冲突还太早。甲可能回滚。下面的双连接实验只改变一步：甲最后执行 `COMMIT` 还是 `ROLLBACK`。

在同一个测试库建好上一节的表，打开两个 SQL 会话。会话 A 先写入甲的预约，保持事务开启：

```sql
BEGIN;
INSERT INTO booking (room_id, starts_at, ends_at)
VALUES (301, '2026-12-11 14:00+08', '2026-12-11 15:00+08');
```

在会话 B 执行乙的请求。这里让 B 使用自动提交：

```sql
INSERT INTO booking (room_id, starts_at, ends_at)
VALUES (301, '2026-12-11 14:30+08', '2026-12-11 15:30+08');
```

B 会停在这条语句上。回到 A 执行 `COMMIT`，观察 B 的结果。然后清空**实验表**，重复这两步，把 A 的最后一条指令改成 `ROLLBACK`。

```mermaid
flowchart TD
    A["甲写入，事务尚未结束"] --> B["乙写入重叠时段，等待甲"]
    B --> C["甲提交"]
    B --> D["甲回滚"]
    C --> E["乙收到 23P01，保留甲的预约"]
    D --> F["乙提交成功，保留乙的预约"]
```

我在本地 PostgreSQL 18.3 上用了两个写连接，再用第三个连接调用 `pg_blocking_pids`，确认 B 确实在等待 A 后，才结束 A 的事务。去掉排斥约束时，两次预查都返回空闲，最终表里有两行。加回约束，两轮实验都只留下一行：甲提交时留下 14:00 那行，甲回滚时留下 14:30 那行。前者中，B 收到的错误码是 `23P01`，约束名是 `booking_room_slot`。[PostgreSQL 错误码](https://www.postgresql.org/docs/18/errcodes-appendix.html)

## 4. 数据库守住了时段，接口该告诉用户什么？

日历仍然可以做空闲预查，帮助用户挑时间。点击「确认预约」后，接口以写事务的结果为准。

- **提交成功。** 返回预约编号，再向用户展示成功。需要可靠投递确认邮件时，可以把待发送事件一起写进这个事务。[前文：Transactional Outbox](/2026/12/04/2026-12-04-transactional-outbox/)
- **命中时段冲突。** 按数据库返回的错误码 `23P01` 和约束名 `booking_room_slot` 识别这个业务分支。显式事务先回滚，接口可返回 HTTP 409，告诉用户「这个时段刚被订走，请重新选择」。反复提交相同的时段只会增加等待。
- **等待超时。** 甲可能还没决定提交或回滚。单独记录超时并提示稍后重新查询，把它当作「已被订走」会误报。若客户端在提交后丢了响应，还需要请求标识来查回原预约；时段约束本身无法辨认一次请求的重试。

上线前，我会把第一节的两次并发请求、两种事务结局和 15:00 整点交接都放进回归用例。上线后分开看**时段冲突次数**和**预约写入等待时长**。前者集中在一间热门会议室，说明很多人在争同一时段；后者在许多房间一起拉长，就值得先检查是否有事务写完预约后仍在等待网络调用，迟迟没有提交。

这条规则适用于一次只能接待一场会议的房间。如果业务改成「同一时段最多容纳三组」，就得把三个可分配名额建模出来，或者在事务里核算容量。直接放宽时间比较，会连第四组也放进去。

{% self_check reinstate %}
