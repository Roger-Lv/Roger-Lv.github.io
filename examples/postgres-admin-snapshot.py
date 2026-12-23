"""A two-request PostgreSQL lab. Tested with PostgreSQL 18 and psycopg 3.

Run as a regular user with initdb and pg_ctl on PATH. The cluster is temporary
and accepts connections only through a Unix socket in its private directory.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import os
from pathlib import Path
import subprocess
import tempfile
import time

import psycopg


SCHEMA = """
CREATE TABLE teams (id integer PRIMARY KEY);
CREATE TABLE team_admins (
    team_id integer REFERENCES teams(id),
    user_id integer,
    PRIMARY KEY (team_id, user_id)
);
INSERT INTO teams VALUES (7);
"""
GUARD = "SELECT id FROM teams WHERE id = 7 FOR UPDATE"
COUNT = "SELECT count(*) FROM team_admins WHERE team_id = 7"
COMBINED = f"SELECT count(*) FROM team_admins WHERE team_id = ({GUARD})"
DELETE = "DELETE FROM team_admins WHERE team_id = 7 AND user_id = %s"
RC = "READ COMMITTED"
RR = "REPEATABLE READ"
SER = "SERIALIZABLE"


def begin(conn, isolation):
    conn.execute("BEGIN ISOLATION LEVEL " + isolation)


def check_admins(conn, style, xid=None):
    if style == "split":
        guard = conn.execute(GUARD).fetchone()
        assert guard == (7,)
    sql = COMBINED if style == "combined" else COUNT
    if xid is None:
        return conn.execute(sql).fetchone()[0]
    # Observe the same snapshot the count used, without issuing an earlier SELECT.
    sql = sql.replace("count(*)", "count(*), pg_visible_in_snapshot(%s::xid8, pg_current_snapshot())")
    return conn.execute(sql, (xid,)).fetchone()


def wait_for_block(observer, pid_a, pid_b):
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        blockers = observer.execute("SELECT pg_blocking_pids(%s)", (pid_b,)).fetchone()[0]
        if pid_a in blockers:
            return
        time.sleep(0.01)
    raise TimeoutError("B did not wait for A")


def drop_admin(conn, user_id, count):
    if count > 1:
        removed = conn.execute(DELETE, (user_id,)).rowcount
        assert removed == 1


def run(tmp):
    with ExitStack() as stack:
        def connect():
            c = stack.enter_context(psycopg.connect(host=tmp, port=5432, user="lab",
                                      dbname="postgres", autocommit=True, connect_timeout=5))
            c.execute("SET statement_timeout = '15s'")
            return c

        a, b, obs = connect(), connect(), connect()
        pid_a, pid_b = a.info.backend_pid, b.info.backend_pid
        pool = stack.enter_context(ThreadPoolExecutor(max_workers=1))
        print("PostgreSQL", obs.execute("SHOW server_version").fetchone()[0],
              "psycopg", psycopg.__version__)
        obs.execute(SCHEMA)
        for name, iso, style, finish, expected in [
            # Expected: B's count, visibility of A, diagnostic count, final user IDs.
            ("plain-rc", RC, "plain", "COMMIT", (2, False, 2, [])),
            ("plain-rr", RR, "plain", "COMMIT", (2, False, 2, [])),
            ("split-rc", RC, "split", "COMMIT", (1, True, 1, [102])),
            ("split-rr", RR, "split", "COMMIT", (2, False, 2, [])),
            ("combined-rc", RC, "combined", "COMMIT", (2, False, 1, [])),
            ("rollback-rc", RC, "split", "ROLLBACK", (2, True, 2, [101])),
            ("serial", SER, "plain", "COMMIT", (2, False, 2, [102])),
        ]:
            obs.execute("TRUNCATE team_admins")
            obs.execute("INSERT INTO team_admins VALUES (7, 101), (7, 102)")
            begin(a, iso)
            count_a = check_admins(a, style)
            assert count_a == 2
            drop_admin(a, 101, count_a)
            xid = a.execute("SELECT pg_current_xact_id()::text").fetchone()[0]
            begin(b, iso)
            guarded = style != "plain"
            if guarded:
                pending = pool.submit(check_admins, b, style, xid)
                wait_for_block(obs, pid_a, pid_b)
                a.execute(finish)
                count_b, visible = pending.result(timeout=10)
            else:
                count_b, visible = check_admins(b, style, xid)
            # Diagnostic only. The service still bases its decision on count_b.
            probe = b.execute(COUNT).fetchone()[0]
            drop_admin(b, 102, count_b)
            if not guarded:
                a.execute(finish)
            outcome = "removed" if count_b > 1 else "kept"
            try:
                b.execute("COMMIT")
            except psycopg.errors.SerializationFailure as exc:
                assert iso == SER and exc.sqlstate == "40001"
                # A failed COMMIT on this explicit transaction has already rolled it back.
                assert b.info.transaction_status == psycopg.pq.TransactionStatus.IDLE
                begin(b, iso)
                retry_count = check_admins(b, style)
                assert retry_count == 1
                drop_admin(b, 102, retry_count)
                b.execute("COMMIT")
                outcome = f"{exc.sqlstate} at COMMIT, retry count={retry_count}, kept"
            remaining = [r[0] for r in obs.execute(
                "SELECT user_id FROM team_admins WHERE team_id = 7 ORDER BY user_id")]
            result = (count_b, visible, probe, remaining)
            assert result == expected, (name, result, expected)
            print(f"{name:12} waited={int(guarded)} count={count_b} visible={visible!s:5} "
                  f"probe={probe} final={remaining} B={outcome}")


def main():
    if not __debug__:
        raise RuntimeError("Do not disable assertions in this lab.")
    for key in list(os.environ):
        if key.startswith("PG"):
            del os.environ[key]
    with tempfile.TemporaryDirectory(prefix="admin-snapshot-", dir="/tmp") as tmp:
        data = str(Path(tmp) / "data")

        def command(*args):
            subprocess.run(args, check=True, stdout=subprocess.DEVNULL)

        command("initdb", "-D", data, "-U", "lab", "--no-locale", "-E", "UTF8",
                "--auth-local=trust", "--auth-host=reject")
        command("pg_ctl", "-D", data, "-l", tmp + "/pg.log", "-o",
                f"-k {tmp} -p 5432 -c listen_addresses=''", "-w", "start")
        try:
            run(tmp)
        finally:
            command("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")


if __name__ == "__main__":
    main()
