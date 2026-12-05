"""Run in a PostgreSQL test database: python postgres-keyset-pagination.py 'dbname=...'."""
import argparse
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import psycopg
from psycopg import sql


START = datetime(2026, 12, 5, 10, tzinfo=timezone.utc)
ROWS = [(101, 1), (102, 2), (103, 4), (104, 4), (105, 5), (106, 6)]
FIRST = """SELECT id, created_at FROM orders WHERE shop_id = 7
           ORDER BY created_at DESC, id DESC LIMIT 3"""
AFTER = """SELECT id, created_at FROM orders
           WHERE shop_id = 7 AND (created_at, id) < (%s, %s)
           ORDER BY created_at DESC, id DESC LIMIT 3"""


def load_orders(conn):
    with conn.transaction():
        conn.execute("DELETE FROM orders")
        with conn.cursor() as cur:
            cur.executemany(
                "INSERT INTO orders (id, shop_id, created_at) VALUES (%s, 7, %s)",
                [(order, START + timedelta(minutes=m)) for order, m in ROWS],
            )


def insert(conn, order, minute):
    conn.execute("INSERT INTO orders VALUES (%s, 7, %s)", (order, START + timedelta(minutes=minute)))


def ids(rows):
    return [row[0] for row in rows]


def first_boundary(reader):
    page = reader.execute(FIRST).fetchall()
    assert ids(page) == [106, 105, 104]
    order, stamp = page[-1]
    return stamp, order


def compare_pages(reader, writer):
    for change, expected in [("insert", [104, 103, 102]), ("delete", [102, 101])]:
        load_orders(writer)
        key = first_boundary(reader)
        if change == "insert":
            insert(writer, 107, 7)
        else:
            writer.execute("DELETE FROM orders WHERE id = 106")
        offset = ids(reader.execute(FIRST + " OFFSET 3").fetchall())
        cursor = ids(reader.execute(AFTER, key).fetchall())
        print(change, "offset", offset, "cursor", cursor)
        assert offset == expected and cursor == [103, 102, 101]

    load_orders(writer)
    key = first_boundary(reader)
    single = reader.execute("""SELECT id FROM orders WHERE shop_id = 7 AND created_at < %s
                               ORDER BY created_at DESC, id DESC LIMIT 3""", (key[0],))
    assert ids(single.fetchall()) == [102, 101]

    for fixed in (False, True):
        load_orders(writer)
        with reader.transaction():
            isolation = "REPEATABLE READ" if fixed else "READ COMMITTED"
            reader.execute(sql.SQL("SET TRANSACTION ISOLATION LEVEL {} READ ONLY").format(sql.SQL(isolation)))
            key = first_boundary(reader)
            insert(writer, 108, 3)
            result = ids(reader.execute(AFTER, key).fetchall())
            print(isolation, "after backfill", result)
            assert result == ([103, 102, 101] if fixed else [103, 108, 102])


def compare_index_work(reader):
    reader.execute("CREATE TEMP TABLE bench (shop_id integer, k integer, id integer)")
    reader.execute("INSERT INTO bench SELECT 7, n, n FROM generate_series(1, 100000) AS n")
    reader.execute("CREATE INDEX ON bench (shop_id, k DESC, id DESC)")
    reader.execute("VACUUM ANALYZE bench")
    cases = [
        ("offset", "SELECT id FROM bench WHERE shop_id=7 ORDER BY k DESC,id DESC LIMIT 3 OFFSET 90000"),
        ("cursor", "SELECT id FROM bench WHERE shop_id=7 AND (k,id)<(10001,10001) ORDER BY k DESC,id DESC LIMIT 3"),
    ]
    for name, query in cases:
        assert ids(reader.execute(query).fetchall()) == [10000, 9999, 9998]
        plan = reader.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + query).fetchone()[0][0]["Plan"]
        child = plan["Plans"][0]
        print(name, "child of Limit:", child["Node Type"], "actual rows:", child["Actual Rows"])


def run(dsn):
    schema = sql.Identifier("pagination_" + uuid4().hex)
    table = sql.SQL("{}.orders").format(schema)
    with psycopg.connect(dsn, autocommit=True) as writer, psycopg.connect(dsn, autocommit=True) as reader:
        with writer.transaction():
            writer.execute(sql.SQL("CREATE SCHEMA {}").format(schema))
            writer.execute(sql.SQL("""CREATE TABLE {} (
                id bigint PRIMARY KEY, shop_id integer NOT NULL, created_at timestamptz NOT NULL
            )""").format(table))
        try:
            for conn in (writer, reader):
                conn.execute(sql.SQL("SET search_path TO {}").format(schema))
            writer.execute("CREATE INDEX ON orders (shop_id, created_at DESC, id DESC)")
            print("PostgreSQL", writer.execute("SHOW server_version").fetchone()[0])
            compare_pages(reader, writer)
            compare_index_work(reader)
        finally:
            with writer.transaction():
                writer.execute(sql.SQL("DROP TABLE {}").format(table))
                writer.execute(sql.SQL("DROP SCHEMA {}").format(schema))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dsn", help="Connection string for a test database with CREATE SCHEMA permission")
    run(parser.parse_args().dsn)
