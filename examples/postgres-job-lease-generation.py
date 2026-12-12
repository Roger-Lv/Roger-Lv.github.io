"""Requires PostgreSQL tools on PATH, Python 3 and psycopg[binary]==3.2.10."""
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import psycopg


@contextmanager
def temporary_database():
    with TemporaryDirectory(prefix="job-lease-", dir="/tmp") as root:
        data = Path(root) / "data"
        subprocess.run(["initdb", "-D", data, "-U", "demo", "-A", "trust",
                        "--no-locale", "-E", "UTF8"], check=True, stdout=subprocess.DEVNULL)
        options = f"-c listen_addresses='' -k {root}"
        subprocess.run(["pg_ctl", "-D", data, "-l", Path(root) / "server.log",
                        "-o", options, "-w", "start"], check=True, stdout=subprocess.DEVNULL)
        try:
            yield dict(host=root, user="demo", dbname="postgres", autocommit=True)
        finally:
            subprocess.run(["pg_ctl", "-D", data, "-m", "fast", "-w", "stop"],
                           check=True, stdout=subprocess.DEVNULL)


CLAIM = """
WITH candidate AS (
    SELECT id FROM export_job
    WHERE status = 'queued' OR (status = 'running' AND lease_until <= %s)
    ORDER BY id
    LIMIT 1
    FOR UPDATE SKIP LOCKED
)
UPDATE export_job AS j
SET status = 'running', lease_until = %s,
    lease_generation = j.lease_generation + 1
FROM candidate AS c
WHERE j.id = c.id
RETURNING j.id, j.lease_generation
"""

FINISH = """
UPDATE export_job
SET status = 'done', result_key = %s, lease_until = NULL
WHERE id = %s AND status = 'running'
"""

START = datetime(2026, 12, 12, tzinfo=timezone.utc)


def claim(conn, seconds):
    now = START + timedelta(seconds=seconds)
    return conn.execute(CLAIM, (now, now + timedelta(seconds=30))).fetchone()


def finish(conn, lease, key, guard):
    if guard:
        return conn.execute(FINISH + " AND lease_generation = %s",
                            (key, *lease)).rowcount
    return conn.execute(FINISH, (key, lease[0])).rowcount


def run(conn_a, conn_b):
    print("PostgreSQL", conn_a.execute("SHOW server_version").fetchone()[0])
    conn_a.execute("""
        CREATE TABLE export_job (
            id bigint PRIMARY KEY,
            status text NOT NULL,
            lease_until timestamptz,
            lease_generation bigint NOT NULL DEFAULT 0,
            result_key text
        )
    """)
    for guard in (False, True):
        conn_a.execute("TRUNCATE export_job")
        conn_a.execute("INSERT INTO export_job (id, status) VALUES (701, 'queued')")
        lease_a = claim(conn_a, seconds=0)
        assert claim(conn_b, seconds=29) is None
        lease_b = claim(conn_b, seconds=31)
        assert (lease_a, lease_b) == ((701, 1), (701, 2))
        result_a = finish(conn_a, lease_a, "exports/701/1.csv", guard)
        result_b = finish(conn_b, lease_b, "exports/701/2.csv", guard)
        final = conn_b.execute(
            "SELECT status, lease_generation, result_key FROM export_job WHERE id = 701"
        ).fetchone()
        expected = (0, 1, ("done", 2, "exports/701/2.csv")) if guard else (
            1, 0, ("done", 2, "exports/701/1.csv"))
        assert (result_a, result_b, final) == expected
        print(f"check_generation={guard} A_updated={result_a} B_updated={result_b} final={final}")


if __name__ == "__main__":
    with temporary_database() as settings:
        with psycopg.connect(**settings) as a, psycopg.connect(**settings) as b:
            run(a, b)
