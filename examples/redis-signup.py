"""Redis 7.2.11 signup lab. Python 3.10+, redis-server on PATH, no client package.
Uses only a new private Unix socket and a fresh non-persistent instance.
"""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from socket import socket, AF_UNIX, SOCK_STREAM
from subprocess import Popen, STDOUT
from tempfile import TemporaryDirectory
from threading import Barrier
from time import monotonic, sleep

LEFT = "event:42:left"
USERS = "event:42:users"
MAIL = "event:42:mail"
BOOK = "event:42:book"

UNSAFE = """redis.call('DECR', KEYS[1])
redis.call('SADD', KEYS[2], ARGV[1])
return redis.call('RPUSH', KEYS[3], ARGV[1])"""

# One fixed capacity field, plus one field for each distinct attendee.
SIGNUP = """local key = KEYS[1]
local uid = ARGV[1]
if not uid or uid == '' then return 'BAD_USER' end

local raw = redis.call('HGET', key, 'capacity')
if not raw or #raw > 6 or not raw:match('^[1-9]%d*$') then
    return 'CONFIG_ERROR'
end

local field = 'user:' .. uid
if redis.call('HEXISTS', key, field) == 1 then
    return 'ALREADY'
end
local used = redis.call('HLEN', key) - 1
if used >= tonumber(raw) then return 'FULL' end

redis.call('HSET', key, field, '1')
return 'CREATED'"""


@contextmanager
def fresh_redis():
    with TemporaryDirectory(prefix="signup-", dir="/tmp") as folder:
        path = str(Path(folder) / "redis.sock")
        with (Path(folder) / "redis.log").open("w") as log:
            p = Popen(["redis-server", "--port", "0", "--unixsocket", path,
                       "--unixsocketperm", "700", "--dir", folder, "--save", "",
                       "--appendonly", "no"], stdout=log, stderr=STDOUT)
            try:
                deadline = monotonic() + 8
                while not Path(path).exists():
                    if p.poll() is not None or monotonic() > deadline:
                        raise RuntimeError((Path(folder) / "redis.log").read_text())
                    sleep(0.02)
                yield path
            finally:
                if p.poll() is None:
                    p.terminate()
                    p.wait(timeout=8)


class ReplyError(str):
    """Keep individual errors visible even when they occur in an EXEC array."""


def read_reply(f):
    line = f.readline()
    if not line.endswith(b"\r\n"):
        raise EOFError(line)
    tag, value = line[:1], line[1:-2]
    if tag == b"+":
        return value.decode()
    if tag == b"-":
        return ReplyError(value.decode())
    if tag == b":":
        return int(value)
    n = int(value)
    if n == -1:
        return None
    if tag == b"*":
        return [read_reply(f) for _ in range(n)]
    if tag == b"$":
        payload = f.read(n)
        if len(payload) != n or f.read(2) != b"\r\n":
            raise EOFError("short reply")
        return payload.decode()
    raise ValueError(line)


@contextmanager
def connection(path):
    with socket(AF_UNIX, SOCK_STREAM) as sock:
        sock.settimeout(10)
        sock.connect(path)
        with sock.makefile("rb") as f:
            def command(*parts):
                buf = [b"*%d\r\n" % len(parts)]
                for part in parts:
                    part = str(part).encode()
                    buf.extend((b"$%d\r\n" % len(part), part, b"\r\n"))
                sock.sendall(b"".join(buf))
                return read_reply(f)
            yield command


def prepare(c, wrong=False):
    c("DEL", LEFT, USERS, MAIL, BOOK)
    assert c("SET", LEFT, 1) == "OK"
    if wrong:
        assert c("SET", USERS, "") == "OK"


def txn(c, uid, bad_arity=False):
    assert c("MULTI") == "OK"
    assert c("DECR", LEFT) == "QUEUED"
    if bad_arity:
        err = c("SADD", USERS)
        assert isinstance(err, ReplyError) and "wrong number" in err
    else:
        assert c("SADD", USERS, uid) == "QUEUED"
    assert c("RPUSH", MAIL, uid) == "QUEUED"
    return c("EXEC")


def state(c):
    kind = c("TYPE", USERS)
    users = sorted(c("SMEMBERS", USERS)) if kind == "set" else kind
    return int(c("GET", LEFT)), users, c("LRANGE", MAIL, 0, -1)


def register(c, uid):
    return c("EVAL", SIGNUP, 1, BOOK, uid)


def main(path, c):
    version = c("INFO", "server").split("redis_version:")[1].splitlines()[0]
    print("Redis", version)
    prepare(c)
    result = txn(c, "u17", bad_arity=True)
    assert isinstance(result, ReplyError) and result.startswith("EXECABORT")
    assert state(c) == (1, "none", [])
    print("bad arity: EXECABORT", state(c))

    prepare(c, wrong=True)
    result = txn(c, "u17")
    assert result[0] == 0 and result[2] == 1
    assert isinstance(result[1], ReplyError) and "WRONGTYPE" in result[1]
    assert state(c) == (0, "string", ["u17"])
    print("bad type: [0, WRONGTYPE, 1]", state(c))

    prepare(c, wrong=True)
    result = c("EVAL", UNSAFE, 3, LEFT, USERS, MAIL, "u17")
    assert isinstance(result, ReplyError) and "WRONGTYPE" in result
    assert state(c) == (0, "string", [])
    print("Lua call: WRONGTYPE", state(c))

    prepare(c)
    assert c("WATCH", LEFT) == "OK" and c("GET", LEFT) == "1"
    with connection(path) as other:
        assert txn(other, "u23") == [0, 1, 1]
    assert txn(c, "u17") is None
    assert state(c) == (0, ["u23"], ["u23"])
    print("WATCH: null", state(c))

    prepare(c)
    assert txn(c, "u17") == [0, 1, 1]
    assert txn(c, "u17") == [-1, 0, 2]
    assert state(c) == (-1, ["u17"], ["u17", "u17"])
    print("blind replay: [-1, 0, 2]", state(c))

    prepare(c)
    assert register(c, "u17") == "CONFIG_ERROR" and c("EXISTS", BOOK) == 0
    assert c("SET", BOOK, "") == "OK"
    result = register(c, "u17")
    assert isinstance(result, ReplyError) and "WRONGTYPE" in result and c("GET", BOOK) == ""
    c("DEL", BOOK)
    assert c("HSET", BOOK, "capacity", 0) == 1
    assert register(c, "u17") == "CONFIG_ERROR" and c("HLEN", BOOK) == 1
    print("hash guards: missing key, wrong type and invalid capacity rejected")

    c("HSET", BOOK, "capacity", 1)
    results = [register(c, user) for user in ("u17", "u17", "u23")]
    assert results == ["CREATED", "ALREADY", "FULL"]
    assert sorted(c("HKEYS", BOOK)) == ["capacity", "user:u17"]
    print("hash:", results, "used =", c("HLEN", BOOK) - 1)

    participants = 32
    with ThreadPoolExecutor(max_workers=participants) as pool:
        for _ in range(10):
            c("DEL", BOOK)
            c("HSET", BOOK, "capacity", 1)
            ready = Barrier(participants, timeout=15)

            def enroll(i):
                with connection(path) as client:
                    ready.wait()
                    return register(client, f"u{i}")

            replies = list(pool.map(enroll, range(participants)))
            assert Counter(replies) == {"CREATED": 1, "FULL": 31}
            winner = replies.index("CREATED")
            assert register(c, f"u{winner}") == "ALREADY"
            assert sorted(c("HKEYS", BOOK)) == ["capacity", f"user:u{winner}"]
    print("10 rounds x 32 clients: each CREATED=1 FULL=31; winner retry=ALREADY")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run this lab without Python optimization flags.")
    with fresh_redis() as endpoint, connection(endpoint) as client:
        main(endpoint, client)
