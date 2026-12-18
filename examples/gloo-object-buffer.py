"""Measure PyTorch 2.8.0 object collective buffers on four local Gloo ranks.

Run with Python 3.12, torch==2.8.0 and numpy. No GPU or external data needed.
The probes target private implementation details and check their assumptions.
"""
import hashlib
import json
import os
import sys
import tempfile
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("GLOO_SOCKET_IFNAME", "lo0" if sys.platform == "darwin" else "lo")
import torch
import torch.distributed as dist
import torch.distributed.distributed_c10d as c10d
import torch.multiprocessing as mp

MIB = 1024 * 1024
WORLD = 4
EVEN = (2, 2, 2, 2)
SKEW = (1, 1, 1, 5)
CASES = [("all-even", EVEN), ("all-skew", SKEW), ("root-skew", SKEW), ("files", SKEW)]


def record(i):
    prefix = ('{"sample":%d,"text":"' % i).encode()
    end = b'"}\n'
    return prefix + bytes([65 + i]) * (MIB - len(prefix) - len(end)) + end


def collect(rank, mode, value):
    # Observe the tensors passed to the real collectives without changing them.
    stats = {}
    real_all, real_gather = c10d.all_gather, c10d.gather

    def observe(x, views):
        assert x.dtype == torch.uint8
        stats["input"] = x.numel()
        # Output slices share one storage. Count each storage only once.
        stores = {v.untyped_storage().data_ptr(): v.untyped_storage().nbytes()
                  for v in views}
        stats["output"] = sum(stores.values())

    def trace_all(tensor_list, tensor, *args, **kwargs):
        result = real_all(tensor_list, tensor, *args, **kwargs)
        if tensor.dtype == torch.long:
            stats["sizes"] = [int(t.item()) for t in tensor_list]
        else:
            observe(tensor, tensor_list)
        return result

    def trace_gather(tensor, gather_list=None, **kwargs):
        result = real_gather(tensor, gather_list=gather_list, **kwargs)
        observe(tensor, gather_list or [])
        return result

    everyone = mode.startswith("all-")
    out = [None] * WORLD if everyone or rank == 0 else None
    with patch.object(c10d, "all_gather", trace_all), patch.object(c10d, "gather", trace_gather):
        if everyone:
            dist.all_gather_object(out, value)
        else:
            dist.gather_object(value, object_gather_list=out, dst=0)
    assert stats["input"] == max(stats["sizes"])
    assert stats["output"] == (WORLD * stats["input"] if out is not None else 0)
    return stats, out


def verify(directory, mode, results):
    combined = hashlib.sha256()
    for item in results:
        if mode != "files":
            combined.update(item)
            continue
        name, size, checksum = item
        path = directory / name
        assert path.stat().st_size == size
        digest = hashlib.sha256()
        with path.open("rb") as fh:
            while chunk := fh.read(64 * 1024):
                digest.update(chunk)
                combined.update(chunk)
        assert digest.hexdigest() == checksum
    return combined.hexdigest()


def worker(rank, directory):
    torch.set_num_threads(1)
    dist.init_process_group("gloo", init_method=(directory / "store").as_uri(),
                            rank=rank, world_size=WORLD, timeout=timedelta(seconds=90))
    try:
        report = []
        for mode, counts in CASES:
            start = sum(counts[:rank])
            payload = b"".join(record(i) for i in range(start, start + counts[rank]))
            if mode == "files":
                path = directory / f"rank-{rank}.jsonl"
                path.write_bytes(payload)
                value = (path.name, len(payload), hashlib.sha256(payload).hexdigest())
            else:
                value = payload
            stats, out = collect(rank, mode, value)
            if out is not None:
                stats["digest"] = verify(directory, mode, out)
            report.append(stats)
            del payload, value, out
        (directory / f"{rank}.json").write_text(json.dumps(report))
    finally:
        dist.destroy_process_group()


if __name__ == "__main__":
    print("Python", sys.version.split()[0], "PyTorch", torch.__version__)
    with tempfile.TemporaryDirectory() as temp:
        directory = Path(temp).resolve()
        mp.spawn(worker, args=(directory,), nprocs=WORLD)
        reports = [json.loads((directory / f"{rank}.json").read_text()) for rank in range(WORLD)]
        expected = hashlib.sha256()
        for i in range(8):
            expected.update(record(i))
        for (mode, counts), rows in zip(CASES, zip(*reports)):
            assert all(r["sizes"] == rows[0]["sizes"] for r in rows)
            assert [r.get("digest") for r in rows] == [
                expected.hexdigest() if rank == 0 or mode.startswith("all-") else None
                for rank in range(WORLD)]
            print(mode, "sizes", rows[0]["sizes"], "input", [r["input"] for r in rows],
                  "output", [r["output"] for r in rows])
        print("All receiving ranks verified SHA-256:", expected.hexdigest())
