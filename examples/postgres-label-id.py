"""PostgreSQL 18 lab. Run as a non-root user with initdb and pg_ctl in PATH.

Requires Python 3 and psycopg 3. Uses a fresh private cluster and Unix socket.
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
CREATE TABLE labels (
    id bigint GENERATED ALWAYS AS IDENTITY (START WITH 101) PRIMARY KEY,
    team_id bigint NOT NULL,
    name text NOT NULL,
    UNIQUE (team_id, name)
);
CREATE TABLE changes (label_id bigint, old_name text, new_name text);
CREATE FUNCTION log_label_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO changes VALUES (NEW.id, OLD.name, NEW.name);
    RETURN NEW;
END;
$$;
CREATE TRIGGER log_name AFTER UPDATE OF name ON labels
    FOR EACH ROW EXECUTE FUNCTION log_label_change();
"""
INSERT = "INSERT INTO labels(team_id, name) VALUES (7, '加急')"
TRY = INSERT + " ON CONFLICT (team_id, name) DO NOTHING RETURNING id"
READ = "SELECT id FROM labels WHERE team_id = 7 AND name = '加急'"
CTE = f"""
WITH added AS ({TRY})
SELECT id FROM added
UNION ALL
{READ}
"""
UPDATE = INSERT + " ON CONFLICT (team_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id"


def wait_for_block(observer, a, b):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        blockers = observer.execute("SELECT pg_blocking_pids(%s)",
                                    (b.info.backend_pid,)).fetchone()[0]
        if a.info.backend_pid in blockers:
            return
        time.sleep(0.01)
    raise RuntimeError("B did not wait for A")


def ids(conn, sql):
    return [row[0] for row in conn.execute(sql).fetchall()]


def run(tmp):
    with ExitStack() as stack:
        def connect():
            c = stack.enter_context(psycopg.connect(
                host=tmp, port=5432, user="lab", dbname="postgres",
                autocommit=True, connect_timeout=5))
            c.execute("SET statement_timeout = '12s'")
            return c

        a, b, obs = connect(), connect(), connect()
        pool = stack.enter_context(ThreadPoolExecutor(max_workers=1))
        print("PostgreSQL", obs.execute("SHOW server_version").fetchone()[0])
        obs.execute(SCHEMA)
        # Each case starts from an empty table with a fresh identity sequence.
        for case, sql, expected in [
            ("early", CTE, [101]), ("late", CTE, []),
            ("rollback", CTE, [102]), ("split", TRY, []),
            ("update", UPDATE, [101]), ("rr", CTE, "40001"),
        ]:
            obs.execute("TRUNCATE labels, changes RESTART IDENTITY")
            a.execute("BEGIN")
            initial = ids(a, INSERT + " RETURNING id")
            assert initial == [101]
            if case == "early":
                a.execute("COMMIT")
            level = "REPEATABLE READ" if case == "rr" else "READ COMMITTED"
            b.execute("BEGIN ISOLATION LEVEL " + level)
            future = pool.submit(ids, b, sql)
            if case != "early":
                try:
                    wait_for_block(obs, a, b)
                except Exception:
                    a.execute("ROLLBACK")
                    raise
                a.execute("ROLLBACK" if case == "rollback" else "COMMIT")
            try:
                result = future.result()
            except psycopg.errors.SerializationFailure as exc:
                result = exc.sqlstate
                b.execute("ROLLBACK")
                assert case == "rr"
                b.execute("BEGIN ISOLATION LEVEL REPEATABLE READ")
                retried = ids(b, CTE)
                assert retried == [101]
            assert result == expected, (case, result)
            if case == "split":
                next_read = ids(b, READ + " FOR KEY SHARE")
                # A conflicting lock cannot be taken before B commits.
                try:
                    obs.execute(READ + " FOR UPDATE NOWAIT")
                except psycopg.errors.LockNotAvailable as exc:
                    assert exc.sqlstate == "55P03"
                else:
                    raise AssertionError("Expected a row lock")
            else:
                next_read = ids(b, READ)
            b.execute("COMMIT")
            assert next_read == ([102] if case == "rollback" else [101])
            if case == "split":
                after_commit = ids(obs, READ + " FOR UPDATE NOWAIT")
                assert after_commit == next_read
            assert ids(obs, "SELECT id FROM labels") == next_read
            changes = obs.execute("SELECT * FROM changes").fetchall()
            assert changes == ([(101, "加急", "加急")] if case == "update" else [])
            print(f"{case:8s} first={str(result):5s} read={next_read} audit={len(changes)}")


def main():
    if not __debug__:
        raise RuntimeError("Run without -O so that all lab checks are enabled.")
    for name in list(os.environ):
        if name.startswith("PG"):
            del os.environ[name]
    with tempfile.TemporaryDirectory(prefix="labels-", dir="/tmp") as tmp:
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
