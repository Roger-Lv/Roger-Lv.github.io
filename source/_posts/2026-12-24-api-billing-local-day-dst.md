---
title: "API 按天计费：全年调用次数对得上，为什么两张日账单都错了？"
date: 2026-12-24 19:09:00
categories: 后端
tags: [Python, SQL, 数据库]
description: "纽约客户在晚上 11 点半又调用了 200 次 API，两天的账单都没记上。用 Python 和 SQLite 重放 365 天，分析夏令时切换时的漏计、重复计费与账单修复。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
mermaid: true
quizzes:
  boundary:
    type: 理解检查 · 1 / 2
    question: 纽约 11 月 1 日的账单按当地自然日结算。11 月 2 日 04:30 UTC 收到的 200 次调用，应该计入哪一天？
    choices:
      - answer: 11 月 2 日，因为数据库记录的日期是 2 日
        explanation: 数据库用 UTC 表示时刻。合同约定的是纽约日期，需要先换算到纽约当地时间。
      - answer: 11 月 1 日，因为当地时间还是晚上 11 点半
        correct: true
        explanation: 此时纽约比 UTC 晚 5 小时。下一天从 05:00 UTC 才开始，04:30 仍在前一天的区间内。
      - answer: 两天都计入，月底再去重
        explanation: 免费额度每天重置。两天都计入会改变每天的超额次数，月底只核对总数无法还原正确的费用。
  join:
    type: 理解检查 · 2 / 2
    question: 审计发现前一份账单的结束时间为 05:00 UTC，后一份从同一天的 04:00 UTC 开始。两个查询都包含起点、排除终点。哪项判断成立？
    choices:
      - answer: 恰好在 05:00 发生的调用会被计两次
        explanation: 前一份排除了 05:00。这个时刻只属于后一份，重复的区间在它之前。
      - answer: 只要把两个任务串行执行就能避免重复
        explanation: 执行先后不会改变查询条件。两个任务即便隔一天执行，仍会读到重叠区间内的同一批记录。
      - answer: 04:00 到 05:00 之间的记录会同时进入两份账单
        correct: true
        explanation: 04:00 已经进入后一份账单，前一份要到 05:00 才停止。应该让前一份的终点等于后一份正确的起点。
---

> 从一次 API 用量结算出发，分析夏令时怎样改变一天的起止时间，以及如何用 Python 和 SQL 划分账期、核对明细和修复历史账单。

假设我们提供一个按调用次数收费的 API（应用程序接口）。每个客户每天有 1,000 次免费额度，超过的部分按次计费。免费额度在客户当地时间零点重置。

纽约的一位客户在 11 月 1 日用完了当天的免费额度。晚上 11 点半，他又提交了一批任务，成功调用了 200 次 API。

第二天查看账单，11 月 1 日只统计了 1,000 次，计费次数为 0。再等一天，这批调用也没有出现在 11 月 2 日的明细里。

查数据库，200 条记录都在。日结任务执行成功，也没有重试。

问题出在计算账期的这行代码上。

```python
end_utc = start_utc + timedelta(hours=24)
```

**这一天，纽约从零点走到下一个零点，实际经过了 25 个小时。** 任务只查了前 24 个小时。最后一个小时里的调用，前一天已经停止统计，后一天还没开始统计。

<!-- more -->

## 1. 一张日账单是怎样生成的

假设每次成功调用都写入一条记录。`id` 是调用的唯一编号，`account_id` 表示客户，`occurred_s` 保存调用发生时的 Unix 时间戳，单位为秒。

日结任务接收客户编号和需要结算的日期，算出起止时间，然后执行一次查询。

```sql
SELECT COUNT(*) FROM calls
WHERE account_id = :account
  AND occurred_s >= :lo
  AND occurred_s <  :hi
```

查询包含起点，排除终点。这样，恰好在第二天零点发生的调用就留给第二天。

收到查询结果后，计算当天需要收费的次数。

```python
billable = max(total - 1000, 0)
```

这里有一个容易忽略的前提。只有两天的查询范围刚好接上，使用 `>=` 和 `<` 才能把边界附近的记录分干净。

[之前的对账单导出实验](/2026/12/22/2026-12-22-go-http-streaming-csv-export/)讨论了查询中途失败时，客户端怎样识别少了一部分的文件。这次我们让所有查询都成功，并且提前写好全部记录。问题发生在数据库收到查询条件之前。

## 2. 为什么一天有两个凌晨一点半

客户使用的时区是 `America/New_York`。UTC 是协调世界时。纽约实行夏令时时，当地时间比 UTC 晚 4 小时。恢复标准时间以后，时差变为 5 小时。

按[美国国家标准与技术研究院公布的规则](https://www.nist.gov/pml/time-and-frequency-division/popular-links/daylight-saving-time-dst)，2026 年 11 月 1 日，纽约的时钟走到凌晨 2 点时，会拨回凌晨 1 点。于是当天的 1 点半出现了两次。

把当天的 1,200 次调用分成三批，按实际发生顺序排列。表中的日期和时间都按各自那一列的时区表示。

| 纽约当地时间 | 对应的 UTC 时间 | 调用次数 |
| --- | --- | ---: |
| 11 月 1 日 01:30，回拨前 | 11 月 1 日 05:30 | 600 |
| 11 月 1 日 01:30，回拨后 | 11 月 1 日 06:30 | 400 |
| 11 月 1 日 23:30 | 11 月 2 日 04:30 | 200 |
| 11 月 2 日 00:00 | 11 月 2 日 05:00 | 200 |

最后一行是第二天的另一批调用，专门用来验证零点的归属。

如果把前两批的时间都保存成 `2026-11-01 01:30:00`，以后仅凭这个字符串就无法区分两次调用相隔了多久。Python 用 `fold` 区分回拨前后相同的钟表读数。将这两个 UTC 时刻分别转换到纽约，第一次的 `fold` 为 0，第二次为 1。[PEP 495](https://peps.python.org/pep-0495/) 解释了这个字段的含义。

### 2.1 真正漏掉的是哪一批

两次凌晨 1 点半都落在查询范围里。600 加上 400，正好是账单里的 1,000 次。接下来只要看看这条 SQL 在哪里停止就能找到另外 200 次。

实际程序每天都从当天的本地零点重新计算起点。11 月 1 日零点换算成 UTC 是 04:00，往后加 24 小时，得到 11 月 2 日 04:00。换回纽约时间，当时才晚上 11 点。

而 11 月 2 日的任务从纽约零点开始，换算成 UTC 是 05:00。

```mermaid
%%{init: {"flowchart":{"nodeSpacing":15,"rankSpacing":36,"padding":8}}}%%
flowchart TD
    A["11 月 2 日 04:30 UTC<br/>收到 200 次调用"] --> B["1 日的查询<br/>04:00 截止"]
    A --> C["2 日的查询<br/>05:00 开始"]
    B --> D["晚了半小时"]
    C --> E["早了半小时"]
    D --> F["两天都没统计这批调用"]
    E --> F
```

我们可以把两个任务的起止时间直接打印出来。只要前一天的终点小于后一天的起点，中间就有一段时间没有任何任务负责。

## 3. 春天会出现相反的问题

2026 年 3 月 8 日，纽约开始实行夏令时。时钟从凌晨 2 点跳到 3 点，当天只有 23 个小时。

这一天从 3 月 8 日 05:00 UTC 开始。仍然加上 24 小时，查询会一直读到 3 月 9 日 05:00 UTC。实际上，3 月 9 日的账期在 04:00 UTC 就已经开始。

下图只画出两次切换后相邻账单交接的三个小时。每格一小时，格内写出固定查询 24 小时时，哪些账单会读取这段数据。

<div role="group" aria-label="按固定 24 小时查询时相邻账单的覆盖范围，每格一小时，时间为 UTC" style="margin:1.6rem 0;padding:1.1rem 0;border-block:1px solid var(--site-rule);font-size:.92rem;line-height:1.6;font-variant-numeric:tabular-nums">
<strong>相邻两次查询覆盖的时段 · UTC</strong>
<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.28rem;text-align:center;margin:.7rem 0 1rem">
<span>03:00–04:00</span><span>04:00–05:00</span><span>05:00–06:00</span>
<b style="grid-column:1/-1;text-align:left;margin-top:.5rem">3 月 9 日 · 重叠一小时</b>
<span style="padding:.45rem 0;background:#508c8426">8 日</span><b style="padding:.45rem 0;background:#ba853636">8 日和 9 日</b><span style="padding:.45rem 0;background:#508c8426">9 日</span>
<b style="grid-column:1/-1;text-align:left;margin-top:.65rem">11 月 2 日 · 遗漏一小时</b>
<span style="padding:.45rem 0;background:#508c8426">1 日</span><b style="padding:.45rem 0;border:1px dashed currentColor">都不查</b><span style="padding:.45rem 0;background:#508c8426">2 日</span>
</div>
<small>根据纽约 2026 年的时区规则推算。每格含左端时刻，不含右端时刻。</small>
</div>

假设客户在 3 月 8 日用了 1,000 次。3 月 9 日零点，免费额度刚刚重置，客户又调用了 200 次。

这 200 次会被 9 日正常统计，同时又进入了 8 日的账单。8 日的调用次数变成 1,200，账单上多出了 200 次本来免费的调用。

即使日结任务一天只执行一次，两个不同日期的任务仍然可以读到相同的记录。给任务加一把分布式锁也改变不了这两个查询范围。

## 4. 怎样计算一个自然日的起止时间

假设把开头代码里的 `timedelta(hours=24)` 改成 `timedelta(days=1)`，会得到什么结果？\n\n仍然少了那 200 次调用。两个写法表示相同的时长，加在同一个 UTC 起点上自然也会得到相同的终点。\n\n需要调整的是计算顺序。先在客户的日历上找到结算日和次日，再分别把这两个日期的零点转换成 UTC。

```python
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

DAY = timedelta(days=1)

def bounds(d, zone):
    start = datetime.combine(d, time.min, zone)
    end = datetime.combine(d + DAY, time.min, zone)
    return start.astimezone(UTC), end.astimezone(UTC)

ny = ZoneInfo("America/New_York")
lo, hi = bounds(date(2026, 11, 1), ny)
```

`ZoneInfo` 根据地区名和日期选择相应的时差。这个例子里，两个零点分别采用 UTC−4 和 UTC−5。把两个结果转成 Unix 秒传给 SQL，查询本身不用修改。这里采用整秒精度，两个边界都落在整秒上。

```python
params = {"account": 7, "lo": int(lo.timestamp()), "hi": int(hi.timestamp())}
```

11 月 1 日的结束时间和 11 月 2 日的开始时间，现在都取自纽约 11 月 2 日零点。晚上 11 点半的 200 次进入 1 日的账单，恰好在零点的 200 次全部留给 2 日。

### 4.1 为什么直接相减，还是 24 小时

验证代码时，还有一个容易让人误判的地方。把上面的两个时间转回纽约，再做减法。

```python
print(hi.astimezone(ny) - lo.astimezone(ny))
print(hi - lo)
```

本地运行得到以下结果。

```text
1 day, 0:00:00
1 day, 1:00:00
```

第一行的两个时间共用同一个 `tzinfo` 对象。按照 [Python 对 datetime 减法的定义](https://docs.python.org/3.13/library/datetime.html#datetime-objects)，这时相减忽略时区信息。从日历上看，零点到次日零点刚好相差一天。

第二行在 UTC 上相减，得到实际经过的 25 小时。**监控账期覆盖了多少秒时，也要使用转换后的两个时刻。**

### 4.2 时区要跟着谁走

如果同一个服务给多个地区的客户结算，服务器所在的时区无法决定每个客户的账期。日结任务需要知道客户编号、业务日期和当时生效的计费时区。为了便于复核，还可以保存实际采用的 UTC 起止时间和时区数据版本。

客户变更时区时，需要约定新规则从哪个时刻生效。补算上个月的账单时，应使用上个月的约定。

上面的代码适用于本例中两个零点都存在且唯一的情况。其他地区的时钟也可能在午夜切换。对于不存在或出现两次的零点，平台要先约定哪一刻开始记账，再验证转换结果。只给时间附上一个时区对象，并不会自动检查这个时间在当地是否存在。

## 5. 用 SQLite 验证一整年的账单

我用 Python 3.13.5、SQLite 3.50.3 和 `tzdata 2025.2`（IANA 2025b）做了一次本地实验。所有调用都是构造的数据。SQLite 在内存中运行，每条调用都有独立的 ID。

实验只写入前面提到的六批数据。3 月两批，11 月四批，其他日期没有调用。两次实验使用同一条 SQL、同一张明细表，只更换查询终点的计算方法。

| 纽约账单日期 | 固定 24 小时（次） | 按自然日（次） |
| --- | ---: | ---: |
| 3 月 8 日 | 1,200 | 1,000 |
| 3 月 9 日 | 200 | 200 |
| 11 月 1 日 | 1,000 | 1,200 |
| 11 月 2 日 | 200 | 200 |

### 5.1 为什么全年总数也能对上

把 365 张账单分别相加，结果如下。计费次数先按天扣除免费额度，再汇总到全年。

| 本地实测 | 固定 24 小时 | 按自然日 |
| --- | ---: | ---: |
| 全年累计调用次数 | 2,600 | 2,600 |
| 全年计费次数 | 200 | 200 |
| 计费发生在哪一天 | 3 月 8 日 | 11 月 1 日 |
| 没进任何账单的调用数 | 200 | 0 |
| 进入两张账单的调用数 | 200 | 0 |

我特意让春天多统计的数量等于秋天漏掉的数量。两项错误在全年汇总时恰好抵消，实际业务里往往不会这么巧。

实验又做了两次检查。

1. 对每个调用 ID，统计它被多少张账单选中。这样就能找出从未出现和重复出现的记录。
2. 把每条调用的时间直接换算成纽约日期，按日期分组。用这个结果逐日核对范围查询，避免两边都用同一段计算终点的代码。

按自然日计算后，365 个日期逐日核对全部通过。其中 363 天为 24 小时，一天为 23 小时，一天为 25 小时。

### 5.2 如何复现

下载[完整实验脚本](/examples/api-billing-day.py)，在空目录下执行以下命令。脚本只在内存里创建实验表，不会请求外部 API。

```bash
python3.13 -m venv .venv
.venv/bin/python -m pip install tzdata==2025.2
.venv/bin/python api-billing-day.py
```

不同系统自带的时区数据版本可能不同。脚本在独立进程中清空系统时区搜索路径，直接使用安装的 [tzdata 包](https://pypi.org/project/tzdata/2025.2/)。这是为了固定实验条件。生产环境还需要跟踪[时区规则的变化](https://www.iana.org/time-zones)。

## 6. 已经生成的账单怎么处理

假设账单还处于草稿状态，原始调用记录完整，修复期间暂停其他写入。重新计算 3 月 8 日和 11 月 1 日两份汇总，再用新结果覆盖旧值。

实验中的汇总表用 `(account_id, bill_date)` 唯一标识一份日汇总。SQLite 的 `ON CONFLICT` 允许我们在这一天已有记录时更新它。`excluded.billable` 表示本次准备写入的新值。

```sql
INSERT INTO daily(account_id, bill_date, billable)
VALUES (?, ?, ?)
ON CONFLICT(account_id, bill_date) DO UPDATE
SET billable = excluded.billable
```

脚本把两次更新放在同一个事务里，提交后只剩 11 月 1 日有 200 次需要计费。再执行一遍，仍是 365 份日汇总，计费日期和次数都不变。

如果已经对外出账或扣费，更新这张表不会自动撤回原来的扣款。应保留原账单，按业务约定生成关联原单的调整记录，由负责结算的服务核对处理结果。调整请求本身也需要唯一编号，重试时沿用同一编号。

## 7. 生产环境如何发现这类问题

最便宜的一项检查，在查询调用明细之前就能完成。对同一个客户的两个连续账期，计算相邻边界的差值。

```python
gap_seconds = (next_start_utc - current_end_utc).total_seconds()
```

- 差值为正，中间有一段时间没有被统计。实验中 11 月 1 日的结果是 `3600` 秒。
- 差值为负，两个账期发生重叠。3 月 8 日的结果是 `-3600` 秒。
- 差值为零，两个区间在这里接上了。还要检查这个交界时刻是不是客户约定的零点。

例如每天都按 UTC 零点结算，相邻区间也能严丝合缝地接上，但纽约客户的免费额度就会在前一天晚上重置。

因此，我会同时保留三类检查。生成账期时检查相邻边界，测试时覆盖时钟切换和零点两侧的调用，出账前抽样核对调用 ID 与客户当地日期的对应关系。

回到最初那批晚上 11 点半的调用。纽约的下一个零点是 05:00 UTC。以这个时刻结束 1 日的查询，同时从这个时刻开始 2 日的查询，04:30 UTC 发生的 200 次调用就只会计入 1 日。

## 理解检查

{% self_check boundary %}

{% self_check join %}

## 参考资料

1. [NIST · 美国夏令时的起止时间](https://www.nist.gov/pml/time-and-frequency-division/popular-links/daylight-saving-time-dst)
2. [Python 3.13 · zoneinfo 的时区转换与数据来源](https://docs.python.org/3.13/library/zoneinfo.html)
3. [Python 3.13 · datetime 的加减运算](https://docs.python.org/3.13/library/datetime.html#datetime-objects)
4. [SQLite · 日期时间的存储方式](https://www.sqlite.org/datatype3.html#date_and_time_datatype)
5. [SQLite · UPSERT 与 excluded](https://www.sqlite.org/lang_upsert.html)
