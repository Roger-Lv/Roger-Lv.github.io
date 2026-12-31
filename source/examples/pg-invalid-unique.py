"""PostgreSQL 18.3 / Python 3.12 / psycopg 3.3.11.

Run as a regular user with initdb and pg_ctl on PATH. Only the private,
temporary database below is used. No TCP listener, no external DSN.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import os
from pathlib import Path
import subprocess
import tempfile
import time

import psycopg


CREATE = """CREATE UNIQUE INDEX CONCURRENTLY uq_coupon_once
            ON public.coupon_issue (campaign_id, user_id)"""
RETRY = CREATE.replace("CONCURRENTLY", "CONCURRENTLY IF NOT EXISTS")
DUP = "INSERT INTO public.coupon_issue VALUES (7, 42, 'app')"
HANDLED = DUP + " ON CONFLICT (campaign_id, user_id) DO NOTHING"
LOOKUP = "SELECT channel FROM public.coupon_issue WHERE campaign_id=7 AND user_id=42"
EARLY = "waiting for writers before build"
LATE = "waiting for old snapshots"


def scalar(conn, sql, params=None):
    return conn.execute(sql, params).fetchone()[0]


def catalog(conn):
    return conn.execute("""
        SELECT i.indexrelid, i.indisunique, i.indisready, i.indisvalid
        FROM pg_index AS i
        WHERE i.indexrelid = 'public.uq_coupon_once'::regclass
    """).fetchone()


def execute(conn, sql, *, undo=False):
    # Probe writes in separate transactions; never change the test fixture.
    try:
        if undo:
            with conn.transaction(force_rollback=True):
                result = conn.execute(sql).statusmessage
            return result
        return conn.execute(sql).statusmessage
    except psycopg.Error as exc:
        if exc.sqlstate == "23505":
            assert exc.diag.constraint_name == "uq_coupon_once"
        return exc.sqlstate


def prepare(db, *, duplicate=False):
    db.execute("DROP TABLE IF EXISTS public.coupon_issue")
    db.execute("""CREATE TABLE public.coupon_issue (
                    campaign_id int NOT NULL, user_id bigint NOT NULL,
                    channel text NOT NULL)""")
    db.execute("INSERT INTO public.coupon_issue VALUES (7, 42, 'web')")
    if duplicate:
        db.execute(DUP)
    db.execute("ANALYZE public.coupon_issue")


def wait_for(observer, future, pid, phase, blocker):
    deadline = time.monotonic() + 10
    last = None
    while time.monotonic() < deadline:
        if future.done():
            raise RuntimeError(f"DDL finished too soon: {future.result()}")
        last = observer.execute("""
            SELECT phase, current_locker_pid
            FROM pg_stat_progress_create_index WHERE pid = %s
        """, (pid,)).fetchone()
        if last == (phase, blocker):
            return
        time.sleep(0.01)
    raise TimeoutError((phase, last))


def interrupt(observer, migration, writer, reader, stop):
    # Both runs start with the same transactions. The observed PostgreSQL
    # phase and blocking backend, not an arbitrary sleep, select the cut.
    pid = migration.info.backend_pid
    reader.execute("BEGIN ISOLATION LEVEL REPEATABLE READ")
    writer.execute("BEGIN")
    with ThreadPoolExecutor(max_workers=1) as pool:
        try:
            assert scalar(reader, LOOKUP) == "web"
            writer.execute("INSERT INTO public.coupon_issue VALUES (7, 99, 'web')")
            future = pool.submit(execute, migration, CREATE)
            wait_for(observer, future, pid, EARLY, writer.info.backend_pid)
            assert catalog(observer)[1:] == (True, False, False)
            if stop == LATE:
                writer.execute("ROLLBACK")
                wait_for(observer, future, pid, LATE, reader.info.backend_pid)
                assert catalog(observer)[1:] == (True, True, False)
            assert scalar(observer, "SELECT pg_cancel_backend(%s)", (pid,))
            result = future.result(timeout=10)
            assert result == "57014", result
            print(f"cancel: {stop} -> {result}")
        finally:
            if writer.info.transaction_status != psycopg.pq.TransactionStatus.IDLE:
                writer.execute("ROLLBACK")
            reader.execute("ROLLBACK")
    assert scalar(observer, "SELECT count(*) FROM pg_stat_progress_create_index WHERE pid=%s",
                  (pid,)) == 0


def check(label, db, flags, *, initial=1):
    oid, unique, ready, valid = catalog(db)
    assert unique and flags == (ready, valid)
    with db.transaction():
        db.execute("SET LOCAL enable_seqscan = off")
        plan = scalar(db, "EXPLAIN (FORMAT JSON) " + LOOKUP)[0]["Plan"]
    method = plan["Node Type"]
    if valid:
        assert plan["Index Name"] == "uq_coupon_once"
    else:
        assert method == "Seq Scan"
    plain = execute(db, DUP, undo=True)
    other = execute(db, HANDLED, undo=True)
    any_key = execute(db, DUP + " ON CONFLICT DO NOTHING", undo=True)
    assert any_key == ("INSERT 0 0" if ready else "INSERT 0 1"), any_key
    new = execute(db, "INSERT INTO public.coupon_issue VALUES (7, 43, 'app')", undo=True)
    assert plain == ("23505" if ready else "INSERT 0 1")
    assert other == ("INSERT 0 0" if valid else "42P10")
    assert new == "INSERT 0 1"
    assert scalar(db, "SELECT count(*) FROM public.coupon_issue") == initial
    assert scalar(db, "SELECT count(*) FROM public.coupon_issue WHERE campaign_id=7 AND user_id=42") == initial
    print(f"{label} ready={int(ready)} valid={int(valid)} plain={plain} "
          f"target={other} any={any_key} lookup={method} rows={initial}")
    return oid


def lab(directory):
    with ExitStack() as stack:
        def connect():
            db = stack.enter_context(psycopg.connect(
                host=directory, port=5432, dbname="postgres", user="lab",
                autocommit=True, prepare_threshold=None))
            db.execute("SET statement_timeout = '30s'")
            return db

        db, migration, writer, reader = (connect() for _ in range(4))
        print("PostgreSQL", scalar(db, "SHOW server_version").split()[0],
              "psycopg", psycopg.__version__)
        prepare(db)
        assert execute(migration, CREATE) == "CREATE INDEX"
        check("A", db, (True, True))
        prepare(db)
        interrupt(db, migration, writer, reader, EARLY)
        check("B", db, (False, False))
        prepare(db)
        interrupt(db, migration, writer, reader, LATE)
        old = check("C", db, (True, False))
        notices = []
        migration.add_notice_handler(lambda message: notices.append(message.sqlstate))
        assert execute(migration, RETRY) == "CREATE INDEX"
        assert "42P07" in notices
        assert old == check("D", db, (True, False))
        print("D notice=42P07 same_oid=True")
        assert execute(migration, "REINDEX INDEX CONCURRENTLY public.uq_coupon_once") == "REINDEX"
        assert old != check("E", db, (True, True))
        prepare(db, duplicate=True)
        result = execute(migration, CREATE)
        assert result == "23505", result
        print("existing duplicates: CREATE ->", result)
        check("F", db, (False, False), initial=2)


def main():
    if not __debug__:
        raise RuntimeError("Run without -O to enable checks.")
    for key in list(os.environ):
        if key.startswith("PG"):
            del os.environ[key]
    with tempfile.TemporaryDirectory(prefix="index-lab-", dir="/tmp") as tmp:
        data = str(Path(tmp) / "data")

        def command(*args):
            subprocess.run(args, check=True, stdout=subprocess.DEVNULL)

        command("initdb", "-D", data, "-U", "lab", "--no-locale", "-E", "UTF8",
                "--auth-local=trust", "--auth-host=reject")
        command("pg_ctl", "-D", data, "-l", tmp + "/pg.log", "-o",
                f"-k {tmp} -p 5432 -c listen_addresses=''", "-w", "start")
        try:
            lab(tmp)
        finally:
            command("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")


if __name__ == "__main__":
    main()
