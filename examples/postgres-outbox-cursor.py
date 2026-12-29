"""PostgreSQL: seven deterministic Outbox interleavings, no broker required.

Run as a regular user with psycopg 3, initdb and pg_ctl on PATH.
Only a temporary PostgreSQL cluster on a private Unix socket is used.
Each round simulates successful sends and persists their acknowledgements.
"""
from contextlib import ExitStack
from datetime import datetime, timezone
import os
from pathlib import Path
import subprocess
import tempfile

import psycopg


SCHEMA = """
CREATE TABLE orders (order_no text PRIMARY KEY, state text NOT NULL);
INSERT INTO orders VALUES ('A', 'WAITING'), ('B', 'WAITING');
CREATE TABLE outbox (
    id bigint GENERATED ALWAYS AS IDENTITY (START WITH 101 CACHE 1) PRIMARY KEY,
    order_no text NOT NULL UNIQUE REFERENCES orders,
    created_at timestamptz NOT NULL DEFAULT now(),
    sent_at timestamptz
);
CREATE INDEX outbox_pending ON outbox (id) WHERE sent_at IS NULL;
"""


def pay(db, order):
    db.execute("UPDATE orders SET state = 'PAID' WHERE order_no = %s", (order,))
    return db.execute("INSERT INTO outbox (order_no) VALUES (%s) RETURNING id, created_at",
                      (order,)).fetchone()


def run(tmp):
    with ExitStack() as stack:
        def client():
            conn = stack.enter_context(psycopg.connect(
                host=tmp, port=5432, dbname="postgres", user="lab", autocommit=True))
            conn.execute("SET default_transaction_isolation TO 'read committed'")
            conn.execute("SET statement_timeout TO '6s'")
            return conn

        a, b, relay = client(), client(), client()
        print("PostgreSQL", relay.execute("SHOW server_version").fetchone()[0],
              "psycopg", psycopg.__version__)
        relay.execute(SCHEMA)

        def trial(name, mode, order, expected):
            relay.execute("TRUNCATE outbox RESTART IDENTITY")
            relay.execute("UPDATE orders SET state = 'WAITING'")
            last_id, last_time = 100, datetime(2000, 1, 1, tzinfo=timezone.utc)
            locked = order == "lock"

            def poll():
                nonlocal last_id, last_time
                condition, args = {
                    "id": (" AND id > %s", (last_id,)),
                    "time": (" AND (created_at, id) > (%s, %s)", (last_time, last_id)),
                    "pending": ("", ()),
                }[mode]
                sort = "created_at, id" if mode == "time" else "id"
                lock = " FOR UPDATE SKIP LOCKED" if locked else ""
                query = ("SELECT id, created_at FROM outbox WHERE sent_at IS NULL"
                         + condition + " ORDER BY " + sort + " LIMIT 10" + lock)
                # No network operations. Model successful delivery for every selected row.
                with relay.transaction():
                    batch = relay.execute(query, args).fetchall()
                    for event_id, _ in batch:
                        relay.execute("UPDATE outbox SET sent_at = now() WHERE id = %s",
                                      (event_id,))
                if batch and mode != "pending":
                    last_id, last_time = batch[-1]
                return [row[0] for row in batch]

            a.execute("BEGIN")
            aid, ta = pay(a, "A")
            if order in ("normal", "lock"):
                a.execute("COMMIT")
            with b.transaction():
                bid, tb = pay(b, "B")
            assert (aid, bid) == (101, 102) and (ta, aid) < (tb, bid)
            if locked:
                a.execute("BEGIN")
                a.execute("SELECT id FROM outbox WHERE id = 101 FOR UPDATE")
            first = poll()
            if order == "late":
                a.execute("COMMIT")
            elif order in ("abort", "lock"):
                a.execute("ROLLBACK")
            second = poll()
            assert poll() == []
            pending = [r[0] for r in relay.execute(
                "SELECT id FROM outbox WHERE sent_at IS NULL ORDER BY id")]
            paid = "".join(r[0] for r in relay.execute(
                "SELECT order_no FROM orders WHERE state = 'PAID' ORDER BY order_no"))
            assert paid == ("B" if order == "abort" else "AB")
            assert (first, second, pending) == expected, (name, first, second, pending)
            if order == "abort":
                assert relay.execute("SELECT nextval('outbox_id_seq')").fetchone()[0] == 103
            print(f"{name} {order:6} {mode:7} first={first!s:10} second={second!s:5} "
                  f"pending={pending!s:5} paid={paid}")

        trial("A", "id", "normal", ([101, 102], [], []))
        trial("B", "id", "late", ([102], [], [101]))
        trial("C", "id", "abort", ([102], [], []))
        trial("D", "time", "late", ([102], [], [101]))
        trial("E", "pending", "late", ([102], [101], []))
        trial("F", "id", "lock", ([102], [], [101]))
        trial("G", "pending", "lock", ([102], [101], []))


def main():
    if not __debug__:
        raise RuntimeError("Do not disable assertions in this lab.")
    for key in list(os.environ):
        if key.startswith("PG"):
            del os.environ[key]
    with tempfile.TemporaryDirectory(prefix="outbox-cursor-", dir="/tmp") as tmp:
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
