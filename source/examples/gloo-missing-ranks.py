"""Four local CPU processes, PyTorch 2.8.0. Run as a file, not in a notebook.
Negative cases deliberately produce Gloo errors on stderr. No GPU required.
"""
from datetime import timedelta
import json
import os
from pathlib import Path
import re
import socket
from time import monotonic_ns
from tempfile import TemporaryDirectory

import torch
import torch.distributed as dist
import torch.multiprocessing as mp

# name, source in pair B, stall source, probe site, wait_all_ranks, expected report
CASES = [
    ("A", 3, False, "after",  True,  []),
    ("B", 3, True,  "after",  False, [2]),
    ("C", 3, True,  "after",  True,  [2, 3]),
    ("D", 3, True,  "before", True,  [3]),
    ("E", 2, True,  "after",  True,  [2, 3]),
    ("F", 2, True,  "before", True,  [2]),
]
STAGES = ["start", "read", "broadcast", "probe", "done"]
LIMIT = timedelta(seconds=8)


def worker(rank, case, root, release, state):
    name, leader, stall, site, collect, expected = case
    folder = Path(root)
    torch.set_num_threads(1)
    dist.init_process_group("gloo", init_method=(folder / "store").as_uri(),
                            rank=rank, world_size=4, timeout=LIMIT)
    # All four ranks create both groups in the same order.
    a = dist.new_group([0, 1], timeout=LIMIT, backend="gloo")
    b = dist.new_group([2, 3], timeout=LIMIT, backend="gloo")
    pair, src = (a, 0) if rank < 2 else (b, leader)
    value = torch.tensor([-1], dtype=torch.int64)
    dist.barrier()  # setup only, before the simulated read

    def probe():
        state[rank] = 3
        started = monotonic_ns()
        try:
            dist.monitored_barrier(timeout=timedelta(seconds=2),
                                   wait_all_ranks=collect)
        except RuntimeError as exc:
            elapsed_ms = (monotonic_ns() - started) / 1e6
            if not stall:
                raise
            if rank != 0 and "successfully reached monitoredBarrier" not in str(exc):
                raise
            if rank == 0:
                # Record what was blocked BEFORE releasing the artificial gate.
                snapshot = [STAGES[x] for x in state[:]]
                line = str(exc).splitlines()[0]
                match = re.search(r"Ranks? ([0-9, ]+) failed to pass", line)
                if not match:
                    raise
                reported = [int(x) for x in match.group(1).split(",")]
                (folder / "report").write_text(json.dumps([reported, snapshot, line, elapsed_ms]))
                release.set()
            return False
        return True

    try:
        if rank == src:
            state[rank] = 1
            if stall and rank == leader:
                # Hold only the input for pair B. The wait is synthetic.
                if not release.wait(25):
                    raise TimeoutError("rank 0 did not end the experiment")
            value[0] = int((folder / ("a.txt" if src == 0 else "b.txt")).read_text())

        if site == "before" and (release.is_set() or not probe()):
            return
        # In an 'after' failure, finish only the independent pair operation
        # so the blocked receiver can exit. Never retry the failed barrier.
        state[rank] = 2
        dist.broadcast(value, src=src, group=pair)
        if site == "after" and (release.is_set() or not probe()):
            return
        state[rank] = 4
        (folder / str(rank)).write_text(str(int(value.item())))
    finally:
        dist.destroy_process_group()


def run(case):
    name, leader, stall, site, collect, expected = case
    ctx = mp.get_context("spawn")
    with TemporaryDirectory() as root:
        folder = Path(root)
        (folder / "a.txt").write_text("7")
        (folder / "b.txt").write_text("14")
        release, state = ctx.Event(), ctx.Array("i", 4)
        mp.spawn(worker, (case, root, release, state), nprocs=4, join=True)
        if stall:
            got, stages, message, elapsed = json.loads((folder / "report").read_text())
            wanted = ["probe"] * 4
            wanted[leader] = "read"
            if site == "after":
                wanted[3 if leader == 2 else 2] = "broadcast"
            assert got == expected and stages == wanted, (got, stages, message)
            print(name, *stages, "|", message, f"| rank0 {elapsed:.1f} ms", flush=True)
        else:
            values = [int((folder / str(rank)).read_text()) for rank in range(4)]
            assert values == [7, 7, 14, 14], values
            print(name, "passed", values, flush=True)


if __name__ == "__main__":
    for _, iface in socket.if_nameindex():
        if iface in ("lo", "lo0"):
            os.environ["GLOO_SOCKET_IFNAME"] = iface
            break
    os.environ["TORCH_DISTRIBUTED_DEBUG"] = "OFF"
    print("torch", torch.__version__, flush=True)
    for case in CASES:
        run(case)
