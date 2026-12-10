"""Reproduce WAL checkpoint behavior with Python 3 and its bundled sqlite3."""
from contextlib import closing
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory


def count_orders(conn):
    return conn.execute("SELECT count(*) FROM orders").fetchone()[0]


def run_case(path, hold_snapshot):
    def connect():
        return closing(sqlite3.connect(path, isolation_level=None, timeout=0))

    wal = Path(str(path) + "-wal")

    def size():
        return wal.stat().st_size if wal.exists() else 0

    with connect() as writer, connect() as reader:
        writer.execute("PRAGMA page_size=4096")
        writer.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY)")
        assert writer.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("INSERT INTO orders VALUES (1)")
        reader.execute("BEGIN")
        assert count_orders(reader) == 1
        if not hold_snapshot:
            reader.execute("COMMIT")

        for order_id in range(2, 7):
            writer.execute("INSERT INTO orders VALUES (?)", (order_id,))
        assert count_orders(writer) == 6
        visible = count_orders(reader)
        first = writer.execute("PRAGMA wal_checkpoint(PASSIVE)").fetchone()
        size_at_six = size()

        writer.execute("INSERT INTO orders VALUES (7)")
        second = writer.execute("PRAGMA wal_checkpoint(PASSIVE)").fetchone()
        size_at_seven = size()
        if hold_snapshot:
            assert count_orders(reader) == 1
            reader.execute("COMMIT")
        assert count_orders(reader) == 7

        after = writer.execute("PRAGMA wal_checkpoint(PASSIVE)").fetchone()
        after_size = size()
        truncated = writer.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        assert truncated == (0, 0, 0) and size() == 0
        assert visible == (1 if hold_snapshot else 6)
        if hold_snapshot:
            assert first[2] < first[1] and second[2] < second[1]
            assert size_at_seven > size_at_six
        else:
            assert first[2] == first[1] and second[2] == second[1]
            assert size_at_seven == size_at_six
        assert after[1] == after[2]
        print("snapshot:", "held" if hold_snapshot else "released")
        print("after order 6: reader count, PASSIVE, bytes:", visible, first, size_at_six)
        print("after order 7: PASSIVE, bytes:", second, size_at_seven)
        print("all readers done: PASSIVE, bytes:", after, after_size)
        print("TRUNCATE, bytes:", truncated, size())


if __name__ == "__main__":
    print("SQLite", sqlite3.sqlite_version)
    with TemporaryDirectory() as tmp:
        run_case(Path(tmp) / "held.db", True)
        run_case(Path(tmp) / "released.db", False)
