"""Run with Python 3, redis-server and redis-cli 7.2 on PATH."""
from contextlib import contextmanager
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from uuid import uuid4

PRICE = "product:{42}:price"
GENERATION = "product:{42}:generation"

INVALIDATE = """
redis.call('SET', KEYS[1], ARGV[1])
return redis.call('DEL', KEYS[2])
"""

FILL = """
local generation = redis.call('GET', KEYS[1])
if not generation or generation ~= ARGV[1] then
    return 0
end
redis.call('SET', KEYS[2], ARGV[2], 'EX', 60)
return 1
"""


@contextmanager
def temporary_redis():
    with TemporaryDirectory(prefix="redis-price-", dir="/tmp") as directory:
        socket = Path(directory) / "redis.sock"
        with (Path(directory) / "server.log").open("w") as log:
            server = subprocess.Popen(
                ["redis-server", "--port", "0", "--unixsocket", str(socket),
                 "--unixsocketperm", "700", "--save", "", "--appendonly", "no",
                 "--dir", directory], stdout=log, stderr=subprocess.STDOUT)
            try:
                deadline = monotonic() + 8
                while not socket.exists():
                    if server.poll() is not None or monotonic() >= deadline:
                        raise RuntimeError((Path(directory) / "server.log").read_text())
                    sleep(0.02)
                yield str(socket)
            finally:
                if server.poll() is None:
                    server.terminate()
                    server.wait(timeout=5)


def run(socket):
    def redis(*args):
        out = subprocess.check_output(
            ["redis-cli", "-s", socket, "--json", *args], text=True)
        return json.loads(out)

    for use_guard in (False, True):
        redis("DEL", PRICE, GENERATION)
        redis("SET", GENERATION, uuid4().hex)
        assert redis("GET", PRICE) is None
        generation_read_by_a = redis("GET", GENERATION)
        simulated_database_price = "99"
        a_price = simulated_database_price

        simulated_database_price = "119"
        if use_guard:
            redis("EVAL", INVALIDATE, "2", GENERATION, PRICE, uuid4().hex)
            filled = redis("EVAL", FILL, "2", GENERATION, PRICE,
                           generation_read_by_a, a_price)
        else:
            redis("DEL", PRICE)
            filled = redis("SET", PRICE, a_price, "EX", "60") == "OK"

        first_read = redis("GET", PRICE)
        assert first_read == (None if use_guard else "99")
        print(f"guard={use_guard}, A_filled={int(filled)}, next_cache_read={first_read}")
        if use_guard:
            current_generation = redis("GET", GENERATION)
            assert redis("EVAL", FILL, "2", GENERATION, PRICE,
                         current_generation, simulated_database_price) == 1
            assert redis("GET", PRICE) == "119"
            assert 0 < redis("TTL", PRICE) <= 60
            print("fresh_fill=119, ttl_at_most=60")

            redis("DEL", GENERATION, PRICE)
            assert redis("EVAL", FILL, "2", GENERATION, PRICE,
                         current_generation, simulated_database_price) == 0
            redis("SET", GENERATION, uuid4().hex, "NX")
            assert redis("EVAL", FILL, "2", GENERATION, PRICE,
                         current_generation, simulated_database_price) == 0
            print("missing_generation=reject, recreated_generation=reject")


if __name__ == "__main__":
    with temporary_redis() as redis_socket:
        run(redis_socket)
