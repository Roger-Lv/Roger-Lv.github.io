---
title: "两个人同时改价，谁的保存该成功？从 HTTP If-Match 到数据库条件更新"
date: 2026-12-06 14:03:00
categories: 后端
tags: [架构设计, 数据库, SQL]
description: "从一件 99 元商品的两次改价出发，用 PostgreSQL 双连接验证行锁、版本条件和事务回滚，再把结果映射到 HTTP 412 与表单冲突处理。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  rollback:
    type: 理解检查
    question: 两个人读到的都是第 7 版。甲已执行改价但随后回滚，乙带着第 7 版一直在等锁。原价还能被乙更新吗？
    choices:
      - answer: 能，甲回滚后，已提交的行仍然是第 7 版
        correct: true
        explanation: 乙取得继续执行的机会时，版本条件仍然成立。乙写入 95 元，自己把版本推进到 8。
      - answer: 不能，甲一执行 UPDATE 就永久占用了第 8 版
        explanation: 本例的版本号是行中一个普通字段。价格和版本号一起提交，也一起回滚。
      - answer: 不能，只要发生过等锁就必须让用户重新修改
        explanation: 等待只能说明两次写入有重叠。是否能保存，取决于条件在数据库执行更新时是否仍然成立。
---

> 跟着一件 99 元商品走完读取、改价、等锁和重试，看看浏览器里的旧版本怎样成为数据库真正执行的一条约束。

两位运营同时打开商品 42 的编辑页，看到的价格都是 99 元。甲把价格改成 89 元，先点保存。乙还看着原来的页面，打算把 99 元调整到 95 元，随后也点了保存。最直观的接口会执行两次这样的 SQL：

```sql
UPDATE product SET price_cents = $1 WHERE id = 42;
```

数据库可以把两次写入排好顺序，也可以给两位运营都返回成功。最终价格是 95 元。问题在于，**乙决定写入 95 元时，根本没见过甲定下的 89 元**。如果业务要求运营知晓他人的改动后再决定，服务端就需要多知道一件事：乙当时编辑的是哪个版本。

<!-- more -->

## 1. 把「我看到的是第几版」随请求带回来

给商品增加一个整数版本号。最初它是 7，每次成功修改这份商品表示，价格和版本号都在同一次数据库更新中写入。读商品时，接口可以把版本编码进 HTTP 的 **ETag（实体标签）**。对客户端来说，这是一个应原样带回的字符串。下面是本例约定的 HTTP 报文节选。

```http
HTTP/1.1 200 OK
Content-Type: application/json
ETag: "p42-v7"

{"id":42,"price_cents":9900}
```

乙提交新价格时，把原标签放进 **If-Match** 请求头。它表达的条件是「请在当前表示仍匹配这个标签时，应用这次修改」。甲当初拿到的也是同一个标签。[HTTP 条件请求规范](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.1) · [PATCH 与条件更新](https://www.rfc-editor.org/rfc/rfc5789.html#section-2)

```http
PATCH /products/42 HTTP/1.1
Host: shop.example
Content-Type: application/merge-patch+json
If-Match: "p42-v7"

{"price_cents":9500}
```

这里更新的是 JSON 中指定的价格字段。把整个表单改成只发送变化的字段，确实可以避免无意覆盖其他字段；两个人都在改价格时，冲突依然存在。[JSON Merge Patch](https://www.rfc-editor.org/rfc/rfc7396.html#section-2)

## 2. 把判断放进最终写入的那条 SQL

一种容易写出来的实现是先 `SELECT version`，在业务代码里和请求版本比较，通过后再执行开头那条 `UPDATE`。如果是普通读取，甲和乙完全可以先后读到 7，又都通过判断。**检查与写入之间，留出了另一个事务修改商品的机会。**

本例中，服务端识别出本商品的强标签，得到预期版本 7，把它作为绑定参数交给数据库。价格使用整数分。

```sql
UPDATE product
SET price_cents = $1, version = version + 1
WHERE id = $2 AND version = $3
RETURNING price_cents, version;
-- 乙的三个参数依次为 9500、42、7
```

这条语句一次完成比较和更新。对于本例这件持续存在的商品，返回一行，表示该版本的改价已执行，接口应在事务**提交成功后**告诉客户端保存成功。返回零行，说明提交者读到的版本已经不匹配，接口可以返回 **412 Precondition Failed**（前置条件失败）。数据库连接错误、语句超时或提交失败要走各自的错误处理，不能统统报成版本冲突。[PostgreSQL UPDATE 与 RETURNING](https://www.postgresql.org/docs/18/sql-update.html) · [HTTP 412](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5.13)

## 3. 两次 UPDATE 同时到达，行锁到底做了什么？

在 PostgreSQL 18.3 的默认读已提交（Read Committed）隔离级别下做一次对照。两个写入连接事先都读到商品 42 的价格为 9,900 分、版本为 7。甲先执行改价，保持事务打开。乙随后执行自己的 UPDATE。第三个连接通过 `pg_blocking_pids()` 确认乙确实被甲阻塞，再让甲提交或回滚。[PostgreSQL 读已提交语义](https://www.postgresql.org/docs/18/transaction-iso.html#XACT-READ-COMMITTED) · [查询阻塞连接](https://www.postgresql.org/docs/18/functions-info.html#FUNCTIONS-INFO-SESSION)

```mermaid
sequenceDiagram
    participant A as 甲的事务
    participant D as 商品 42
    participant B as 乙的事务
    A->>D: 依据 v7 写入 89 元，暂不提交
    B->>D: 依据 v7 尝试写入 95 元
    Note over D,B: 乙等待甲释放行锁
    alt 甲提交
        A->>D: 89 元、v8 生效
        D-->>B: 版本条件失配，更新 0 行
    else 甲回滚
        A->>D: 撤销本次修改，仍是 99 元、v7
        D-->>B: 条件成立，乙写入 95 元、v8
    end
```

每组重新从 99 元、版本 7 开始。第一组也递增版本号，只去掉 `WHERE` 里的版本条件。表里是实际执行结果。

| 乙等待期间，甲做了什么 | UPDATE 是否检查版本 | 乙收到的数据库结果 | 最终状态 |
| --- | --- | --- | --- |
| 甲提交 | 否，只按商品编号更新 | 返回 1 行 | 95 元，版本 9 |
| 甲提交 | 是，要求版本 7 | 返回 0 行 | 89 元，版本 8 |
| 甲回滚 | 是，要求版本 7 | 返回 1 行 | 95 元，版本 8 |

第一、二组中，行锁都按顺序放行了写入。区别在于乙被唤醒后，PostgreSQL 会用甲刚提交的行重新检查更新条件。`id = 42` 依然成立，`version = 7` 已经失效。第三组里甲回滚了，价格和版本的变更都被撤销，乙仍然可以更新第 7 版。

站内的分布式系统基础文章介绍过乐观锁。这次把它落实到一次实际等待上：**锁决定乙何时可以继续；版本条件决定乙继续后能不能改那一行。** 这里的实测使用读已提交。如果服务采用可重复读或可串行化隔离级别，还要按所用级别处理并发更新引起的序列化失败。[站内旧文《深入理解分布式系统（三）分布式系统基础》](/2024/06/26/%E6%B7%B1%E5%85%A5%E7%90%86%E8%A7%A3%E5%88%86%E5%B8%83%E5%BC%8F%E7%B3%BB%E7%BB%9F%EF%BC%88%E4%B8%89%EF%BC%89%E5%88%86%E5%B8%83%E5%BC%8F%E7%B3%BB%E7%BB%9F%E5%9F%BA%E7%A1%80/) · [PostgreSQL 事务隔离](https://www.postgresql.org/docs/18/transaction-iso.html)

## 4. 收到 412，编辑页该怎么办？

保留乙输入的 95 元，重新读取商品，让页面同时呈现「你打开时 99 元」「现在 89 元」「你准备保存 95 元」。乙可以接受 89 元，也可以确认覆盖。只有确认后，前端才带上新取得的标签再次提交。期间如果有人又改了价格，同一条 SQL 仍会保护新的修改。

| 请求情况 | 本例的接口约定 |
| --- | --- |
| 已提供的具体强标签仍匹配 | 提交更新后返回成功与新标签 |
| 商品存在，但提供的标签已过期 | 返回 412，客户端重新取得当前表示 |
| 请求缺少条件，接口要求带条件修改 | 可返回 428 Precondition Required，说明需要先读取标签 |

428 是服务端选择要求条件请求时可以采用的状态码。它和「提供了条件但条件失败」是两条不同的处理路径。如果资源可能不存在，或用户没有编辑权限，接口也要按正常的资源与权限检查处理；`UPDATE` 返回零行本身无法区分全部原因。[HTTP 428](https://www.rfc-editor.org/rfc/rfc6585.html#section-3) · [HTTP 前置条件的评估顺序](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.2.1)

还有两个实现细节会直接影响这个保证：

- **强标签要覆盖它标识的表示。** `If-Match` 使用强比较，`W/"p42-v7"` 不能与强标签 `"p42-v7"` 强匹配。本例只有一种编辑用 JSON 表示，所有改变该表示的写入路径都要推进版本。若商品删除后能用同一编号重建，标签还要避免和旧商品重用；若不同格式或编码生成不同表示，也要正确区分标签。[HTTP 强验证器](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.3)
- **表单必须携带它实际读到的版本。** `If-Match: *` 在协议里只要求目标有当前表示；标签列表则允许任一强标签匹配。只要运营需要看到最新价格再作决定，这个编辑流程就应要求具体的已读版本，也不要在收到 412 后自动换上新标签重发旧值。[If-Match 的取值和匹配规则](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.1)

## 5. 怎样知道它在生产里真的保护了修改？

**分别看三类信号。** 统计缺少条件的 428，可以发现还有哪些旧客户端绕开了新编辑流程。记录过期标签导致的 412，以及重新读取后用户确认或放弃的次数，可以看出多人改同一商品有多频繁。行锁等待时长则回答另一个问题：服务端实际写事务有没有拖得过长。乙把页面打开一小时后才保存，也可能立即收到 412，数据库全程没有锁等待。

**验收时专门测一次回滚。** 只覆盖「甲先保存，乙随后收到冲突」的串行用例，还看不出等待中的事务会怎么走。下面的脚本用两个写连接和一个观察连接，分别验证表里的三行结果。脚本实测的是 PostgreSQL 的状态变化，文中的 HTTP 报文是对应的接口设计示例。[下载双连接复现实验](/examples/postgres-conditional-price.py)

```bash
python -m pip install 'psycopg[binary]>=3.2,<4'
python postgres-conditional-price.py 'dbname=edit_lab'
```

在有建表权限的 PostgreSQL 测试库中运行即可。脚本会创建随机命名的实验表，确认乙进入等待后再放行甲，最后校验数据库里真正留下的价格和版本。

{% self_check rollback %}
