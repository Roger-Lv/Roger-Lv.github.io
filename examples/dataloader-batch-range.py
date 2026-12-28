"""Python 3.12 + torch==2.8.0. One local, immutable object and real HTTP range reads."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from itertools import product
import re
from threading import Thread
from urllib.request import Request, ProxyHandler, build_opener

import torch
from torch.utils.data import Dataset, DataLoader

SIZE = 1024
ORDER = [6, 1, 5, 2, 6, 8]
ETAG = '"demo-v1"'
OBJECT = b"".join(bytes([i]) * SIZE for i in range(10))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path != "/train.bin":
            return self.send_error(404)
        if self.headers.get("If-Match") != ETAG:
            return self.send_error(412)
        match = re.fullmatch(r"bytes=(\d+)-(\d+)", self.headers.get("Range", ""))
        if not match:
            return self.send_error(400)
        first, last = map(int, match.groups())
        if not 0 <= first <= last < len(OBJECT):
            return self.send_error(416)
        body = OBJECT[first:last+1]
        self.server.log.append((first, last, len(body)))
        self.send_response(206)
        self.send_header("ETag", ETAG)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Range", f"bytes {first}-{last}/{len(OBJECT)}")
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def local_object():
    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        server.log = []
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server, f"http://127.0.0.1:{server.server_port}/train.bin"
        finally:
            server.shutdown()
            thread.join()


def plan(ids, gap):
    """Inclusive record ranges. A None gap disables merging but still deduplicates."""
    ranges = []
    for i in sorted(set(ids)):
        if gap is not None and ranges and i - ranges[-1][1] - 1 <= gap:
            ranges[-1] = (ranges[-1][0], i)
        else:
            ranges.append((i, i))
    return ranges


class OneAtATime(Dataset):
    def __init__(self, url):
        self.url = url
        self.calls = []

    def __len__(self):
        return len(OBJECT) // SIZE

    def read(self, lo, hi):
        first, last = lo * SIZE, (hi + 1) * SIZE - 1
        req = Request(self.url, headers={"Range": f"bytes={first}-{last}",
                                         "If-Match": ETAG, "Accept-Encoding": "identity"})
        with build_opener(ProxyHandler({})).open(req, timeout=5) as response:
            expected = f"bytes {first}-{last}/{len(OBJECT)}"
            if (response.status != 206 or response.headers.get("Content-Range") != expected
                    or response.headers.get("ETag") != ETAG):
                raise ValueError("unexpected range or version")
            data = response.read()
            if len(data) != last - first + 1:
                raise ValueError("short body")
            return data

    def __getitem__(self, i):
        self.calls.append(i)
        return self.read(i, i)


class LoopOnly(OneAtATime):
    def __getitems__(self, ids):
        self.calls.append(tuple(ids))
        return [self.read(i, i) for i in ids]


class Batched(OneAtATime):
    def __init__(self, url, gap):
        super().__init__(url)
        self.gap = gap

    def __getitems__(self, ids):
        self.calls.append(tuple(ids))
        raw = {}
        for lo, hi in plan(ids, self.gap):
            data = self.read(lo, hi)
            for i in range(lo, hi + 1):
                pos = (i - lo) * SIZE
                raw[i] = data[pos:pos + SIZE]
        return [raw[i] for i in ids]


def check_plans():
    # Pure in-memory check. No HTTP calls are made here.
    tests = 0
    for ids in product(range(5), repeat=4):
        for gap in (None, 0, 1, 2):
            ranges = plan(ids, gap)
            pieces = [i for lo, hi in ranges for i in range(lo, hi + 1)]
            assert pieces == sorted(set(pieces))
            assert set(ids) <= set(pieces)
            if gap in (None, 0):
                assert set(ids) == set(pieces)
            expected_calls = len(set(ids))
            unique = sorted(set(ids))
            if gap is not None:
                expected_calls = 1 + sum(b - a - 1 > gap for a, b in zip(unique, unique[1:]))
            assert len(ranges) == expected_calls
            tests += 1
    print(f"in-memory range plans checked={tests}")


def experiment():
    print("torch", torch.__version__)
    with local_object() as (server, url):
        cases = [
            ("single", OneAtATime(url), 1, 6, 6),
            ("batch", OneAtATime(url), 6, 6, 6),
            ("loop", LoopOnly(url), 6, 6, 6),
            ("unique", Batched(url, None), 6, 5, 5),
            ("adjacent", Batched(url, 0), 6, 3, 5),
            ("gap1", Batched(url, 1), 6, 2, 6),
            ("gap2", Batched(url, 2), 6, 1, 8),
        ]
        expected = [bytes([i]) * SIZE for i in ORDER]
        for label, ds, size, gets, kib in cases:
            server.log.clear()
            loader = DataLoader(ds, batch_size=size, sampler=ORDER, num_workers=0)
            batches = list(loader)
            output = [record for batch in batches for record in batch]
            assert output == expected
            assert ds.calls == (ORDER if type(ds) is OneAtATime else [tuple(ORDER)])
            body = sum(n for _, _, n in server.log)
            assert len(server.log) == gets and body == kib * SIZE
            print(f"{label:9} batches={len(batches)} calls={len(ds.calls)} GET={gets} "
                  f"body={body} B order={[b[0] for b in output]}")
            print(" " * 10, " ".join(f"{a}-{b}" for a, b, _ in server.log))

        # Negative control: sorting the output preserves count and sum but loses order.
        wrong = sorted(output)
        assert len(wrong) == len(expected) and sum(b[0] for b in wrong) == sum(ORDER)
        assert wrong != expected
        print("sorted output fails order check:", [b[0] for b in wrong])
    check_plans()


if __name__ == "__main__":
    experiment()
