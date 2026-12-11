"""Requires PostgreSQL 18 server tools on PATH, Python 3 and psycopg[binary]==3.2.10.
Run as an ordinary user. Creates a temporary cluster with a private Unix socket.
"""
from contextlib import closing, contextmanager
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import psycopg


@contextmanager
def temporary_database():
    with TemporaryDirectory(prefix="listen-", dir="/tmp") as root:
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


def pay(writer, *orders, rollback=False):
    with writer.transaction(force_rollback=rollback):
        for order in orders:
            changed = writer.execute(
                "UPDATE orders SET paid = true WHERE id = %s AND NOT paid", (order,))
            assert changed.rowcount == 1
            writer.execute("INSERT INTO outbox (order_id) VALUES (%s)", (order,))
            writer.execute("NOTIFY outbox_wakeup, 'scan'")


def pending(conn):
    return [r[0] for r in conn.execute(
        "SELECT order_id FROM outbox WHERE NOT sent ORDER BY order_id")]


def notifications(listener, writer):
    # This marker commits after all test events. Seeing it bounds the observation.
    writer.execute("NOTIFY outbox_wakeup, 'end-of-case'")
    messages = []
    with closing(listener.notifies(timeout=5)) as stream:
        for notice in stream:
            if notice.payload == "end-of-case":
                return messages
            messages.append(notice.payload)
    raise TimeoutError("Did not receive the control notification")


def run(settings):
    with psycopg.connect(**settings) as writer:
        print("PostgreSQL", writer.execute("SHOW server_version").fetchone()[0])
        writer.execute("CREATE TABLE orders (id integer PRIMARY KEY, paid boolean NOT NULL)")
        writer.execute("""CREATE TABLE outbox (
            order_id integer PRIMARY KEY REFERENCES orders(id),
            sent boolean NOT NULL DEFAULT false)""")
        for case in ("scan-first", "listen-first", "reconnect", "two-orders", "rollback"):
            writer.execute("TRUNCATE orders, outbox")
            writer.execute("INSERT INTO orders VALUES (701, false), (702, false)")
            if case == "reconnect":
                with psycopg.connect(**settings) as old:
                    old.execute("LISTEN outbox_wakeup")
                pay(writer, 701)
            with psycopg.connect(**settings) as listener:
                if case == "scan-first":
                    first_scan = pending(listener)
                    pay(writer, 701)
                listener.execute("LISTEN outbox_wakeup")
                if case == "listen-first":
                    pay(writer, 701)
                elif case == "two-orders":
                    pay(writer, 701, 702)
                elif case == "rollback":
                    pay(writer, 701, rollback=True)
                if case != "scan-first":
                    first_scan = pending(listener)
                messages = notifications(listener, writer)
                remaining = pending(writer)
                paid = [r[0] for r in writer.execute("SELECT id FROM orders WHERE paid ORDER BY id")]
                expected = {
                    "scan-first": ([], [], [701]),
                    "listen-first": ([701], ["scan"], [701]),
                    "reconnect": ([701], [], [701]),
                    "two-orders": ([701, 702], ["scan"], [701, 702]),
                    "rollback": ([], [], []),
                }[case]
                assert (first_scan, messages, remaining) == expected
                assert paid == remaining
                print(f"{case:12} first_scan={first_scan} notifications={messages} pending={remaining}")


if __name__ == "__main__":
    with temporary_database() as settings:
        run(settings)
