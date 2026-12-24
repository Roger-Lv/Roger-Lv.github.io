"""New York daily billing, 2026. Run in a clean Python 3.13 environment:
python -m pip install tzdata==2025.2
python api-billing-day.py
Only uses an in-memory SQLite database. No API requests or payments.
"""
from collections import Counter
from datetime import UTC, date, datetime, time, timedelta
import sqlite3
import sys
from zoneinfo import ZoneInfo, reset_tzpath

import tzdata

# Use the pinned tzdata package, independent of the host's time-zone files.
reset_tzpath(())
NY = ZoneInfo.no_cache("America/New_York")
DAY = timedelta(days=1)


def bounds(d, zone):
    start = datetime.combine(d, time.min, zone)
    end = datetime.combine(d + DAY, time.min, zone)
    return start.astimezone(UTC), end.astimezone(UTC)


def fixed(d, zone):
    start, _ = bounds(d, zone)
    return start, start + timedelta(hours=24)


# Synthetic inputs. Each call has its own id, even when timestamps coincide.
batches = [
    ("2026-03-08T12:00:00Z", 1000),
    ("2026-03-09T04:00:00Z", 200),
    ("2026-11-01T05:30:00Z", 600),
    ("2026-11-01T06:30:00Z", 400),
    ("2026-11-02T04:30:00Z", 200),
    ("2026-11-02T05:00:00Z", 200),
]
db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE calls (
  id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, occurred_s INTEGER NOT NULL
);
CREATE INDEX calls_by_time ON calls(account_id, occurred_s);
CREATE TABLE daily (
  account_id INTEGER NOT NULL, bill_date TEXT NOT NULL, billable INTEGER NOT NULL,
  PRIMARY KEY(account_id, bill_date)
);
""")
truth = Counter()
for text, n in batches:
    dt = datetime.fromisoformat(text)
    local = dt.astimezone(NY)
    truth[local.date()] += n
    print(text, local.isoformat(), f"fold={local.fold}", n)
    db.executemany("INSERT INTO calls(account_id, occurred_s) VALUES (7, ?)",
                   [(int(dt.timestamp()),)] * n)

print("Python", sys.version.split()[0], "SQLite", sqlite3.sqlite_version,
      "tzdata", tzdata.__version__, "IANA", tzdata.IANA_VERSION)
nov = date(2026, 11, 1)
lo, hi = bounds(nov, NY)
print("November hours, local and UTC:",
      (hi.astimezone(NY) - lo.astimezone(NY)).total_seconds() / 3600,
      (hi - lo).total_seconds() / 3600)
assert (hi.astimezone(NY) - lo.astimezone(NY)) == DAY
assert hi - lo == timedelta(hours=25)
query = """
SELECT COUNT(*) FROM calls
WHERE account_id = :account AND occurred_s >= :lo AND occurred_s < :hi
"""


def calculate(rule):
    matches, daily, lengths = Counter(), {}, Counter()
    gaps = {}
    days = (date(2027, 1, 1) - date(2026, 1, 1)).days
    for i in range(days):
        d = date(2026, 1, 1) + i * DAY
        start, end = rule(d, NY)
        tomorrow, _ = rule(d + DAY, NY)
        if end != tomorrow:
            gaps[str(d)] = int((tomorrow - end).total_seconds())
        lengths[int((end - start).total_seconds() / 3600)] += 1
        params = dict(account=7, lo=int(start.timestamp()), hi=int(end.timestamp()))
        n = db.execute(query, params).fetchone()[0]
        ids = [r[0] for r in db.execute(query.replace("COUNT(*)", "id"), params)]
        assert len(ids) == n
        matches.update(ids)
        daily[d] = n
        if n:
            print(rule.__name__, d, start.isoformat(), end.isoformat(), n, max(n - 1000, 0))
    missing = sum(1 for (i,) in db.execute("SELECT id FROM calls") if matches[i] == 0)
    duplicate = sum(1 for count in matches.values() if count > 1)
    total = sum(daily.values())
    billable = sum(max(n - 1000, 0) for n in daily.values())
    print(rule.__name__, "hours", dict(lengths), "gaps_s", gaps)
    print(rule.__name__, "total", total, "billable", billable,
          "missing", missing, "duplicate", duplicate)
    assert (total, billable) == (2600, 200)
    if rule is fixed:
        assert gaps == {"2026-03-08": -3600, "2026-11-01": 3600}
        assert (missing, duplicate) == (200, 200)
    else:
        assert not gaps and (missing, duplicate) == (0, 0)
        assert lengths == {23: 1, 24: 363, 25: 1}
        assert all(n == truth[d] for d, n in daily.items())
    return daily


incorrect = calculate(fixed)
correct = calculate(bounds)
changed = [d for d in correct if correct[d] != incorrect[d]]
assert changed == [date(2026, 3, 8), nov]

# Only update unpublished, mutable summaries. No external side effects.
def save(rows):
    with db:
        db.executemany("""
            INSERT INTO daily(account_id, bill_date, billable) VALUES (?, ?, ?)
            ON CONFLICT(account_id, bill_date) DO UPDATE
            SET billable = excluded.billable
        """, [(7, str(d), max(n - 1000, 0)) for d, n in rows.items()])


def charged():
    return db.execute("SELECT bill_date,billable FROM daily WHERE billable>0").fetchall()


save(incorrect)
assert charged() == [("2026-03-08", 200)]
for attempt in (1, 2):
    save({d: correct[d] for d in changed})
    assert charged() == [("2026-11-01", 200)]
    assert db.execute("SELECT COUNT(*) FROM daily").fetchone()[0] == 365
    print("repair", attempt, charged())
db.close()
