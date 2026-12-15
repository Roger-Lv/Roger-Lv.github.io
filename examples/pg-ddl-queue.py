"""Run as a non-root user with PostgreSQL 18 binaries in PATH and psycopg 3."""
import os
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path

import psycopg

READ = "SELECT status FROM public.orders WHERE id = 104"
DDL = "ALTER TABLE public.orders ADD COLUMN delivery_note text"
LOCKS = """
SELECT a.application_name, a.state, l.mode, l.granted, pg_blocking_pids(a.pid)
FROM pg_locks AS l JOIN pg_stat_activity AS a ON a.pid = l.pid
WHERE l.locktype = 'relation' AND l.relation = 'public.orders'::regclass
  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY a.application_name
"""


def snapshot(obs, expected):
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        rows = obs.execute(LOCKS).fetchall()
        if {name: (mode, held, blockers) for name, _, mode, held, blockers in rows} == expected:
            print([(n, state, mode, held, blockers)
                   for n, state, mode, held, blockers in rows])
            return rows
        time.sleep(0.01)
    raise AssertionError(rows)


def run(directory):
    with ExitStack() as stack:
        def connect(name):
            conn = stack.enter_context(psycopg.connect(
                host=directory, port=5432, user="lab", dbname="postgres",
                application_name=name, autocommit=True, connect_timeout=5))
            conn.execute("SET statement_timeout = '10s'")
            return conn

        a, b, c, obs = map(connect, "ABCD")
        pool = stack.enter_context(ThreadPoolExecutor(max_workers=2))
        print("PostgreSQL", obs.execute("SHOW server_version").fetchone()[0])
        print("A B C PIDs:", a.info.backend_pid, b.info.backend_pid, c.info.backend_pid)
        obs.execute("CREATE TABLE public.orders(id int PRIMARY KEY, status text)")
        obs.execute("INSERT INTO public.orders VALUES (104, 'PAID')")
        a.execute("BEGIN")
        a.execute(READ).fetchone()
        print("C before migration:", c.execute(READ).fetchone())
        reader = ("AccessShareLock", True, [])
        writer_wait = ("AccessExclusiveLock", False, [a.info.backend_pid])
        c_wait = ("AccessShareLock", False, [b.info.backend_pid])

        def migrate():
            with b.transaction():
                b.execute("SET LOCAL lock_timeout = '2s'")
                b.execute(DDL)

        migration = pool.submit(migrate)
        snapshot(obs, {"A": reader, "B": writer_wait})
        query = pool.submit(lambda: c.execute(READ).fetchone())
        rows = snapshot(obs, {"A": reader, "B": writer_wait, "C": c_wait})
        assert rows[0][1] == "idle in transaction"
        try:
            migration.result()
        except psycopg.errors.LockNotAvailable as exc:
            print("B rolled back:", exc.sqlstate)
        else:
            raise AssertionError("B should time out")
        assert query.result() == ("PAID",)
        snapshot(obs, {"A": reader})
        assert not obs.execute("""SELECT 1 FROM pg_attribute
          WHERE attrelid = 'public.orders'::regclass
          AND attname = 'delivery_note' AND NOT attisdropped""").fetchall()
        print("C returned PAID while A remained open. Column absent.")
        a.execute("COMMIT")

        # Pause before committing only to make lock retention observable.
        with b.transaction():
            b.execute("SET LOCAL lock_timeout = '2s'")
            b.execute(DDL)
            query = pool.submit(lambda: c.execute(READ).fetchone())
            snapshot(obs, {"B": ("AccessExclusiveLock", True, []), "C": c_wait})
        assert query.result() == ("PAID",)
        row = obs.execute("SELECT status, delivery_note FROM public.orders").fetchone()
        assert row == ("PAID", None)
        print("After B commit:", row)


if __name__ == "__main__":
    # Fresh private Unix socket and cluster. Do not connect to an existing server.
    with tempfile.TemporaryDirectory(prefix="ddl-", dir="/tmp") as tmp:
        data = str(Path(tmp) / "data")
        for key in list(os.environ):
            if key.startswith("PG"):
                del os.environ[key]

        def command(*args):
            subprocess.run(args, check=True, stdout=subprocess.DEVNULL)

        command("initdb", "-D", data, "-U", "lab", "-A", "trust", "--no-locale", "-E", "UTF8")
        command("pg_ctl", "-D", data, "-l", tmp + "/pg.log", "-o",
                f"-k {tmp} -p 5432 -c listen_addresses=''", "-w", "start")
        try:
            run(tmp)
        finally:
            command("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")
