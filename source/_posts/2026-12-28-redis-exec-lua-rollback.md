---
title: "报名失败却扣了名额，Redis 事务会回滚吗？"
title_break_after: "，"
date: 2026-12-28 10:39:00
categories: 后端
tags: [Redis, 事务, 架构设计]
description: "一次报名需要扣减名额、写入名单和创建通知任务。用 Redis 7.2.11 复现 EXEC 返回错误后仍然生效的两次写入，再对照 WATCH、Lua 脚本和重复提交的处理方式。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
mermaid: true
stack_tables: true
quizzes:
  exec:
    type: 理解检查 · 1 / 2
    question: 客户端收到了完整的 EXEC 回复，依次是 0、WRONGTYPE、1。邮件服务还没开始消费。此时应该怎样处理？
    choices:
      - answer: 直接重发整组命令
        explanation: 第一次扣减和入队已经生效。重发可能继续扣减名额，再增加一条通知。
      - answer: 先核对名额、名单和待发通知
        correct: true
        explanation: 0 是扣减后的余量，1 是入队后的队列长度。只有中间的名单写入失败，应该按实际状态修复。
      - answer: 在原连接上发送 DISCARD
        explanation: EXEC 已经执行完毕。DISCARD 只能放弃还在排队的命令，不能撤销已完成的写入。
  retry:
    type: 理解检查 · 2 / 2
    question: 新方案中，u17 报名占了唯一的名额，但没有收到响应。使用同一身份重试，为什么要先调用 HEXISTS？
    choices:
      - answer: 因为 HLEN 会把一个用户重复计算两次
        explanation: 同一个 Hash 字段只计一次。计算人数时只需要扣除固定的 capacity 字段。
      - answer: 因为 HEXISTS 可以锁定用户，直到收到响应
        explanation: HEXISTS 只查询字段。并发请求之间的执行顺序由整段 Lua 脚本保证，网络响应仍可能丢失。
      - answer: 因为已经报名和没有名额可以同时成立
        correct: true
        explanation: 报名成功的用户再次查询时，活动已经满员。先检查身份，才能告诉他名额已经属于他。
---

> 从一次活动报名出发，分析 Redis 事务在命令入队和执行阶段的错误处理，以及如何利用 Lua 脚本实现并发报名和幂等重试。

## 1. 一次活动报名

假设我们正在开发一个技术分享会的报名系统。用户点击报名后，服务需要完成三件事。

1. 将活动的剩余名额减一。
2. 将用户 ID 加入报名名单。
3. 创建一条通知任务，提醒邮件服务发送确认邮件。

活动 42 只开放一个名额。用户 `u17` 是第一个报名的人。

如果把这三份数据都保存在 Redis 中，很容易想到用一个事务完成这三次写入。

```text
MULTI
DECR  event:42:left
SADD  event:42:users u17
RPUSH event:42:mail u17
EXEC
```

`DECR` 对剩余名额做减法，`SADD` 将用户加入集合，`RPUSH` 把通知任务追加到列表末尾。

先假设只收到这一次请求。服务收到 Redis 的回复后，发现第二条写入报错，于是向用户返回「报名失败」。

用户刷新页面，发现剩余名额已经变成了 0。更奇怪的是，邮件服务还能从队列中取到一条发给他的确认通知。

**Redis 在执行事务时，如果其中一条命令报错，之前成功的写入会保留，后面的命令也会继续执行。**

<!-- more -->

问题出在活动创建时的一段初始化代码。为了表示报名名单为空，程序执行了下面两条命令。

```text
SET event:42:left 1
SET event:42:users ""
```

第二条命令创建了一个值为空字符串的键。报名服务却把这个键当作集合使用。

在 Redis 中，空字符串也有明确的数据类型。一个新活动还没有报名者时，可以先不创建名单键。第一次执行 `SADD` 时，Redis 会创建集合并加入第一个成员。对已经存在的字符串执行 `SADD`，则会收到 `WRONGTYPE` 错误。

## 2. 为什么三条命令都返回了 QUEUED？

`MULTI` 使当前连接进入事务状态。随后的命令经过入队检查，Redis 返回 `QUEUED`，表示它已经接受了这条命令。直到收到 `EXEC`，Redis 才逐条执行这些命令。图中展示的是 Redis 内部的执行过程，其他客户端无法在事务执行到一半时插入查询。

这次 `EXEC` 返回的是一个包含三个元素的数组。把错误信息简写后，结果如下。

```text
1) 0
2) WRONGTYPE
3) 1
```

第一个 `0` 表示扣减成功，剩余名额为 0。第二项是名单写入错误。第三个 `1` 表示追加成功，通知列表现在有一条记录。

因此，即使客户端把这次操作包装成一个异常，服务端也已经完成了两次写入。排查时需要保留命令的排列顺序，才能知道每一项回复对应哪次操作。

[Redis 事务的执行规则](https://redis.io/docs/latest/develop/using-commands/transactions/) · [SADD 对不存在的键和已有成员的处理](https://redis.io/docs/latest/commands/sadd/)

## 3. 哪些情况下整组命令都不会执行？

### 3.1 命令入队失败

重新创建活动。这次把剩余名额设为 1，先不创建报名名单。只改一处，发送 `SADD` 时漏掉用户 ID。

```text
MULTI
DECR  event:42:left
SADD  event:42:users
RPUSH event:42:mail u17
EXEC
```

即使不读取名单，Redis 也能判断这条命令缺少参数。客户端在发送 `SADD` 时就会收到参数数量错误。如果继续提交，`EXEC` 返回 `EXECABORT`。

此时名额仍然是 1，通知队列也是空的。排在最前面的 `DECR` 从未执行。客户端如果在入队时就发现错误，也可以在提交前用 `DISCARD` 放弃队列。`EXEC` 执行完毕后再调用它，无法撤销已经完成的写入。

### 3.2 WATCH 发现其他请求修改了数据

再考虑另外一种情况。两个人同时报名，服务需要根据剩余名额决定是否接受请求。

Redis 提供了 `WATCH`，允许客户端在读取之前监视一个键。如果在提交事务之前，这个键被其他客户端修改了，Redis 就会放弃当前事务中的命令。这种先读取、提交时再检查冲突的方式叫做乐观并发控制。

```mermaid
%%{init: {"sequence":{"actorMargin":24,"width":68,"diagramMarginX":5,"actorFontSize":14,"messageFontSize":13}}}%%
sequenceDiagram
    participant A as u17
    participant R as Redis
    participant B as u23
    A->>R: WATCH
    A->>R: GET
    R-->>A: 余量 1
    B->>R: 提交报名
    R-->>B: 余量 0
    A->>R: EXEC
    R-->>A: 空值
```

图里的两位用户分别对应报名服务中的两条 Redis 连接。`u17` 使用同一条连接完成 `WATCH`、读取和提交。`u23` 用另一条连接先完成报名。

`u17` 收到的空值表示本次事务没有执行。此时重新读取会发现余量为 0。这个 0 来自 `u23` 的成功报名。

这里为了说明冲突，只监视了余量。如果业务判断还依赖报名名单，使用 `WATCH` 实现时也要把相应的键纳入监视范围，并在冲突后重新读取和判断。

### 3.3 三种结果的区别

| 发生了什么 | 客户端看到的结果 | 本次事务执行了什么 |
| --- | --- | --- |
| 入队时缺少参数 | EXECABORT | 整组都没执行 |
| 监视的余量已被修改 | EXEC 返回空值 | 整组都没执行 |
| 执行时名单类型错误 | 回复数组中有 WRONGTYPE | 扣减和通知入队成功 |

从 Redis 7.2.11 的实现也可以看到这个区别。`execCommand` 先检查入队错误和 `WATCH` 冲突，命中这两个条件时会提前返回。通过检查后，它才遍历事务队列，依次调用各条命令的实现。

[提交前的检查](https://github.com/redis/redis/blob/7.2.11/src/multi.c#L159-L179) · [执行事务队列的循环](https://github.com/redis/redis/blob/7.2.11/src/multi.c#L186-L243)

## 4. 把三条命令改成 Lua 脚本会怎样？

之前在[商品价格缓存的例子](/2026/12/14/2026-12-14-redis-cache-stale-fill-generation/)中，我们把检查缓存代次和写入价格放进一段 Lua 脚本，避免另一个请求在两次操作之间修改数据。

那么，同样把报名操作放进 Lua，是不是也能保证失败时退回名额？

恢复最初的错误条件。余量为 1，名单键又被初始化成了空字符串。将三个键依次传给脚本，`ARGV[1]` 是用户 ID。

```lua
redis.call('DECR', KEYS[1])
redis.call('SADD', KEYS[2], ARGV[1])
return redis.call('RPUSH', KEYS[3], ARGV[1])
```

执行第二行时，`redis.call` 抛出错误。脚本没有捕获这个错误，因而终止执行。最后一行不会再向队列写入通知。

但第一行已经把名额从 1 减到了 0。

```mermaid
flowchart TB
    A["事务<br/>扣减成功"] --> B["名单写入失败"]
    B --> C["继续执行<br/>通知入队"]
    C --> D["余量 0<br/>通知 1 条"]
    E["Lua 脚本<br/>扣减成功"] --> F["名单写入失败"]
    F --> G["脚本中止<br/>跳过通知"]
    G --> H["余量 0<br/>通知 0 条"]
```

两种方式都能保证执行期间其他客户端的命令不会插入。至于某条命令失败以后，已经成功的操作能不能自动撤销，这是另一个问题。

`redis.pcall` 可以把命令错误作为返回值交给脚本处理。已经写入的数据仍然保留，后面应该怎么做由脚本决定。

[Redis Lua 的执行语义](https://redis.io/docs/latest/develop/programmability/eval-intro/) · [redis.call 与 redis.pcall](https://redis.io/docs/latest/develop/programmability/lua-api/) · [Redis 7.2.11 的错误处理代码](https://github.com/redis/redis/blob/7.2.11/src/script_lua.c#L973-L999)

## 5. 如何设计一个可以重试的报名接口？

### 5.1 名额和名单需要分别保存吗？

先把名单类型修好，考虑一次更加常见的失败。

用户 `u17` 的报名事务已经执行成功，但客户端在收到回复之前发生了超时。假设服务直接把原来的三条命令再发一次。

```text
第一次 EXEC    [ 0, 1, 1]
第二次 EXEC    [-1, 0, 2]
```

第二次 `SADD` 发现用户已经在集合里，返回 0。这个结果完全合法。前面的 `DECR` 仍然扣了一个名额，后面的 `RPUSH` 也多创建了一条通知。

**集合保证了同一个用户只出现一次，整个报名流程却执行了两次。**

对于容量固定、每人限报一次、活动期间不取消的分享会，可以简化数据模型。只保留活动容量和报名名单，剩余名额通过计算得到。

```text
剩余名额 = 活动容量 − 已报名人数
```

Redis 的散列（Hash）可以在一个键中保存多个字段。我们用它来保存活动容量和报名名单。创建活动时只写入一个固定字段 `capacity`，以后每位报名者占用一个以 `user:` 开头的字段。

```text
HSET event:42:book capacity 1

报名成功后的数据

event:42:book
    capacity    1
    user:u17    1
```

`HLEN` 返回 Hash 中的字段总数。当前一共有两个字段，扣除 `capacity`，恰好有一位报名者。这里有一项明确约束，活动名称、日期等其他信息需要放在别处，否则也会被算成人数。

[Redis Hash 的写入命令](https://redis.io/docs/latest/commands/hset/) · [HLEN 的计数规则](https://redis.io/docs/latest/commands/hlen/)

### 5.2 在第一次写入前完成业务判断

报名服务从登录身份获取用户 ID，将活动键传给 `KEYS[1]`，将用户 ID 传给 `ARGV[1]`。下面是实验中实际执行的脚本。示例约定容量为不超过六位的正整数。

```lua
local key = KEYS[1]
local uid = ARGV[1]
if not uid or uid == '' then return 'BAD_USER' end

local raw = redis.call('HGET', key, 'capacity')
if not raw or #raw > 6 or not raw:match('^[1-9]%d*$') then
    return 'CONFIG_ERROR'
end

local field = 'user:' .. uid
if redis.call('HEXISTS', key, field) == 1 then
    return 'ALREADY'
end
local used = redis.call('HLEN', key) - 1
if used >= tonumber(raw) then return 'FULL' end

redis.call('HSET', key, field, '1')
return 'CREATED'
```

如果活动键的类型错误，读取容量时就会失败。如果整个键已经丢失，也读不到容量，脚本会返回配置错误。两种情况下都不接受新的报名。

```mermaid
%%{init: {"flowchart":{"nodeSpacing":20,"padding":9}}}%%
flowchart TB
    A["容量校验通过"] --> B{"已报名？"}
    B -->|是| C["ALREADY<br/>已有记录"]
    B -->|否| D{"还有名额？"}
    D -->|是| E["写入用户字段<br/>CREATED"]
    D -->|否| F["FULL<br/>没有名额"]
```

为什么先检查用户是否已经报名，再检查剩余名额？

假设 `u17` 刚好占用了最后一个名额。他的第一次请求已经成功，第二次请求到达时，活动也确实已经满员。如果先检查人数，用户会看到「报名失败，活动已满」。

现在，第一次调用返回 `CREATED`，同一个人再次请求返回 `ALREADY`。接口可以把这两个结果都解释为报名成功。此时另一个用户 `u23` 来报名，才会收到 `FULL`。

**检查和写入放在同一段脚本里，真正改变报名状态的操作只有最后一次 HSET。** 这个保证依赖于同一活动的写入都经过该脚本，活动容量固定，数据在整个报名期间保持完整。若允许取消后重新报名，还需要区分同一用户的不同报名操作。

### 5.3 确认邮件由谁负责？

前面的脚本没有把 `RPUSH` 补回去。把邮件入队放在 `HSET` 后面，仍然会留下报名成功、通知创建失败的可能。

对这个小型活动，报名名单可以作为补发依据。后台任务定期核对报名记录和发信记录，按活动 ID、用户 ID 和通知类型生成唯一的任务标识，为缺少确认邮件的用户补建任务。即使报名请求超时，后台任务仍能发现这位用户。

发信服务已经接受请求、本地却没有记下结果时，重试仍可能重复发信。需要结合服务商提供的幂等标识或回执查询处理。只在本地给任务加唯一约束，无法判断一封邮件有没有被外部服务接受。

如果业务要求报名记录和发信任务一起持久化，可以改用关系数据库作为报名的权威数据源。在同一个数据库事务里完成容量检查与占用、写入报名记录和待发送事件，再由后台进程负责投递。具体流程可以参考[《Transactional Outbox》](/2026/12/04/2026-12-04-transactional-outbox/)。

## 6. 在 Redis 7.2.11 上验证

本次实验使用 Python 3.13.5 和 Redis 7.2.11。实验程序临时启动一个独立的 Redis 实例，通过本机 Unix 套接字访问，直接读取每一项命令回复。每组实验开始前重新初始化数据。

| 实验条件 | 实际结果 |
| --- | --- |
| SADD 漏传用户 ID | EXECABORT，余量 1，通知 0 条 |
| 名单键为字符串，执行事务 | 余量 0，名单写入失败，通知 1 条 |
| 名单键为字符串，执行 Lua | 余量 0，名单写入失败，通知 0 条 |
| 另一条连接先完成报名 | 原连接的 EXEC 返回空值，名单只有 u23 |
| 同一事务连续提交两次 | 余量 −1，名单 1 人，通知 2 条 |
| 新方案缺少活动键、键类型错误或容量为 0 | 均未新增报名记录 |
| 新方案依次提交 u17、u17、u23 | 依次返回 CREATED、ALREADY、FULL |

最后再做一次并发测试。活动容量设为 1，建立 32 条独立连接，每条连接使用不同的用户 ID。等所有连接就绪后，同时放行报名请求。

连续执行 10 轮，每轮都有 1 个请求返回 `CREATED`，31 个返回 `FULL`。用成功用户的 ID 再提交一次，每轮都返回 `ALREADY`，名单仍然只有一个用户。

[下载完整实验程序 redis-signup.py](/examples/redis-signup.py)。在 macOS 或 Linux 上准备好 Python 3.10 以上版本和 `redis-server`，执行 `python3 redis-signup.py` 即可复验。

实验用重复提交模拟客户端没有拿到第一次结果后的重试。没有实际切断网络，也没有测试主从切换、持久化恢复和邮件投递。

## 7. 生产环境中的检查与恢复

遇到开头的故障，最危险的处理方式是看到报名接口报错，就无条件把余量加一。入队失败时根本没有扣减，网络超时时报名又可能已经成功。

对于已经出现数据不一致的旧系统，先暂停受影响活动的写入和通知发送，保留原始数据。根据可靠的报名记录逐笔核对，再重算余量、撤销没有对应报名的待发通知。若没有独立记录可以判断用户是否报名成功，需要人工核实。只看一个余量值，无法还原当时的操作。

上线后可以分别观察以下信号。

- **命令执行结果**。分别统计入队错误、`WATCH` 冲突和 `EXEC` 数组中的单条命令错误，记录失败命令的位置。
- **报名状态**。核对活动容量与实际报名人数。单独告警键类型错误、容量缺失和活动数据意外过期。
- **通知积压**。统计已经报名但还没有发信记录的人数，以及其中等待时间最长的一条记录。

Redis 事务和 Lua 脚本都可以把一组操作连续执行。设计报名接口时，更值得先问的是，**如果下一条命令失败，前面已经成功的写入会让系统处于什么状态？**

在这个例子里，把剩余名额改成由名单计算，报名就只剩下一次写入。用户重试时有记录可查，后台补发邮件时也有名单可核对。

{% self_check exec %}

{% self_check retry %}
