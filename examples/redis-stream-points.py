"""Use Python 3.10+ and Redis 7.2 (server and CLI) on PATH. Run without -O."""
from contextlib import closing, contextmanager
import json
from multiprocessing import get_context
import os
from pathlib import Path
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep


@contextmanager
def temporary_redis():
    with TemporaryDirectory(prefix="points-", dir="/tmp") as directory:
        socket = Path(directory) / "redis.sock"
        with (Path(directory) / "server.log").open("w") as log:
            server = subprocess.Popen(
                ["redis-server", "--port", "0", "--unixsocket", str(socket),
                 "--unixsocketperm", "700", "--save", "", "--appendonly", "no",
                 "--dir", directory], stdout=log, stderr=subprocess.STDOUT)
            try:
                deadline = monotonic() + 8
                while not socket.exists():
                    if server.poll() is not None or monotonic() >= deadline:
                        raise RuntimeError((Path(directory) / "server.log").read_text())
                    sleep(0.02)
                yield str(socket)
            finally:
                if server.poll() is None:
                    server.terminate()
                    server.wait(timeout=5)


def redis(sock, *args):
    data = subprocess.check_output(
        ["redis-cli", "-s", sock, "--json", *args], text=True, timeout=5
    )
    return json.loads(data)


def apply(path, fields, dedup, crash=False):
    event = dict(zip(fields[::2], fields[1::2]))
    db = sqlite3.connect(path, isolation_level=None)
    try:
        db.execute("BEGIN IMMEDIATE")
        if dedup:
            inserted = db.execute(
                "INSERT INTO credits(event_id) VALUES (?) "
                "ON CONFLICT(event_id) DO NOTHING",
                (event["event_id"],),
            )
            if inserted.rowcount == 0:
                db.execute("COMMIT")
                return "duplicate"
        changed = db.execute(
            "UPDATE members SET points = points + ? WHERE id = ?",
            (int(event["points"]), int(event["member"])),
        )
        if changed.rowcount != 1:
            raise RuntimeError("missing member")
        if crash:
            os._exit(17)  # Exit after the UPDATE, before COMMIT. No cleanup.
        db.execute("COMMIT")
        return "credited"
    finally:
        db.close()


def worker_a(sock, path, case):
    answer = redis(sock, "XREADGROUP", "GROUP", "rewards", "A", "STREAMS", "paid", ">")
    [(mid, fields)] = answer["paid"]
    if case == "ack-first":
        acked = redis(sock, "XACK", "paid", "rewards", mid)
        assert acked == 1
        os._exit(17)
    apply(path, fields, dedup=case != "no-dedup", crash=case in ("before", "deleted"))
    os._exit(17)  # Exit after COMMIT, before XACK.


def balance(path):
    with closing(sqlite3.connect(path)) as db:
        points = db.execute("SELECT points FROM members WHERE id=7").fetchone()[0]
        credits = db.execute("SELECT count(*) FROM credits").fetchone()[0]
        return points, credits


def run(case):
    with temporary_redis() as sock:
        path = Path(sock).parent / "points.db"
        with closing(sqlite3.connect(path)) as db:
            db.executescript("""
                CREATE TABLE members(id INTEGER PRIMARY KEY, points INTEGER NOT NULL);
                INSERT INTO members VALUES (7, 0);
                CREATE TABLE credits(event_id TEXT PRIMARY KEY NOT NULL);
            """)

        def call(*args):
            return redis(sock, *args)

        def snapshot():
            group, = call("XINFO", "GROUPS", "paid")
            return group["lag"], group["pending"], group["last-delivered-id"]

        call("XGROUP", "CREATE", "paid", "rewards", "0", "MKSTREAM")
        call("XADD", "paid", "1-0", "event_id", "pay-104", "member", "7", "points", "100")
        assert snapshot() == (1, 0, "0-0")
        worker = get_context("spawn").Process(target=worker_a, args=(sock, path, case))
        worker.start()
        worker.join(10)
        if worker.is_alive():
            worker.kill()
            worker.join()
        assert worker.exitcode == 17

        lag, pending, last = snapshot()
        assert (lag, pending, last) == (0, int(case != "ack-first"), "1-0")
        before, records = balance(path)
        assert before == (100 if case in ("after", "no-dedup") else 0)
        assert records == int(case == "after")
        if pending:
            (mid, owner, idle, times), = call("XPENDING", "paid", "rewards", "-", "+", "10")
            assert (mid, owner, times) == ("1-0", "A", 1)
            deadline = monotonic() + 3
            while not call("XPENDING", "paid", "rewards", "IDLE", "100", "-", "+", "1"):
                if monotonic() > deadline:
                    raise TimeoutError("expected an idle entry")
                sleep(0.02)
        # Consumer B is the parent process. Neither read can see A's pending item.
        for offset in (">", "0"):
            reply = call("XREADGROUP", "GROUP", "rewards", "B", "STREAMS", "paid", offset)
            assert not reply or not reply["paid"]
        if case == "deleted":
            removed = call("XDEL", "paid", "1-0")
            assert removed == 1
            assert snapshot()[1] == 1

        cursor, messages, deleted = call(
            "XAUTOCLAIM", "paid", "rewards", "B", "100", "0-0", "COUNT", "10"
        )
        assert cursor == "0-0"
        assert deleted == (["1-0"] if case == "deleted" else [])
        assert len(messages) == int(case not in ("ack-first", "deleted"))
        result = "missing-body" if deleted else "empty"
        if messages:
            (mid, fields), = messages
            (pid, owner, idle, times), = call("XPENDING", "paid", "rewards", "-", "+", "10")
            assert (mid, pid, owner, times) == ("1-0", "1-0", "B", 2)
            result = apply(path, fields, dedup=case != "no-dedup")
            acked = call("XACK", "paid", "rewards", mid)
            assert acked == 1
        final, count = balance(path)
        assert snapshot() == (0, 0, "1-0")
        assert call("XLEN", "paid") == int(case != "deleted")
        assert (final, count) == {
            "before": (100, 1), "after": (100, 1), "no-dedup": (200, 0),
            "ack-first": (0, 0), "deleted": (0, 0),
        }[case]
        print(f"{case:10} lag={lag} pending={pending} points={before} "
              f"B={result} final={final} pending_after=0")


def scan_test():
    # Reproduce an empty first batch with a nonzero continuation cursor.
    with temporary_redis() as sock:
        def call(*args):
            return redis(sock, *args)

        call("XGROUP", "CREATE", "paid", "rewards", "0", "MKSTREAM")
        for i in range(1, 102):
            call("XADD", "paid", f"{i}-0", "item", str(i))
        call("XREADGROUP", "GROUP", "rewards", "A", "STREAMS", "paid", ">")
        # Artificially age only the last item, without a two-minute sleep.
        call("XCLAIM", "paid", "rewards", "A", "0", "101-0", "IDLE", "120000", "JUSTID")
        cursor = "0-0"
        for expected in (("101-0", []), ("0-0", ["101-0"])):
            cursor, entries, deleted = call(
                "XAUTOCLAIM", "paid", "rewards", "B", "60000", cursor, "COUNT", "10"
            )
            ids = [row[0] for row in entries]
            assert (cursor, ids) == expected and not deleted
            print(f"scan       cursor={cursor} claimed={ids}")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run without Python -O")
    for scenario in ("before", "after", "no-dedup", "ack-first", "deleted"):
        run(scenario)
    scan_test()
