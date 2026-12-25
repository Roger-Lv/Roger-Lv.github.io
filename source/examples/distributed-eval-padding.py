"""CPU-only, Python 3.12 + PyTorch 2.8.0. Run: python distributed-eval-padding.py"""
from collections import Counter
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

import torch
import torch.distributed as dist
import torch.multiprocessing as mp
from torch.utils.data import DataLoader, DistributedSampler, TensorDataset

# Example IDs A..E. Only E is answered incorrectly. Scores never change.
NAMES = "ABCDE"
N = len(NAMES)
CASES = [
    # label, sampler drop_last, loader drop_last, batch size, shuffle epoch, expected bag
    ("ordered",      False, False, 2, None, "ABCDEA"),
    ("sampler-drop", True,  False, 2, None, "ABCD"),
    ("loader-drop2", False, True,  2, None, "ABCD"),
    ("loader-drop3", False, True,  3, None, "ABCDEA"),
    ("shuffle-0",    False, False, 2, 0,    "ABCDEE"),
    ("shuffle-1",    False, False, 2, 1,    "ABCDEA"),
]


def valid_slots(offset, count, rank, replicas, size):
    # Only for the in-order, strided, padded DistributedSampler in this example.
    j = torch.arange(offset, offset + count)
    return rank + replicas * j < size


def letters(ids):
    return "".join(NAMES[i] for i in ids)


def evaluate(rank, replicas, case):
    label, sampler_drop, loader_drop, batch, epoch, expected = case
    ds = TensorDataset(torch.arange(N), torch.tensor([1, 0, 1, 0, 0]),
                       torch.tensor([1, 0, 1, 0, 1]))
    sampler = DistributedSampler(ds, num_replicas=replicas, rank=rank, shuffle=epoch is not None,
                                 seed=0, drop_last=sampler_drop)
    if epoch is not None:
        sampler.set_epoch(epoch)
    loader = DataLoader(ds, batch_size=batch, sampler=sampler, drop_last=loader_drop,
                        num_workers=0)
    offset = 0
    totals = torch.zeros(4, dtype=torch.int64)
    # The per-ID counters below are a test oracle for this tiny fixture only.
    audit = torch.zeros((2, N), dtype=torch.int64)
    batches = []
    for ids, pred, target in loader:
        valid = valid_slots(offset, len(ids), rank, replicas, N)
        offset += len(ids)
        hit = pred.eq(target)
        totals[0] += hit.sum()
        totals[1] += len(ids)
        totals[2] += (hit & valid).sum()
        totals[3] += valid.sum()
        audit[0] += torch.bincount(ids, minlength=N)
        audit[1] += torch.bincount(ids[valid], minlength=N)
        batches.append(letters(ids.tolist()))

    print(f"{label:13} rank={rank} sampler={letters(list(sampler))} "
          f"batches={'|'.join(batches)}", flush=True)
    dist.all_reduce(totals, op=dist.ReduceOp.SUM)
    dist.all_reduce(audit, op=dist.ReduceOp.SUM)
    counts = Counter(expected)
    assert audit[0].tolist() == [counts[x] for x in NAMES]
    assert totals[:2].tolist() == [len(expected)-counts["E"], len(expected)]
    if not sampler_drop and not loader_drop:
        assert audit[1].tolist() == [1] * N and totals[2:].tolist() == [4, N]
    if rank == 0:
        hit, size, kept, used = totals.tolist()
        result = f"{kept}/{used}" if not sampler_drop and not loader_drop else "n/a"
        print(f"{label:13} global={hit}/{size} ({100*hit/size:.2f}%) "
              f"counts={audit[0].tolist()} masked={result}", flush=True)


def worker(rank, init):
    torch.set_num_threads(1)
    dist.init_process_group("gloo", init_method=init, rank=rank, world_size=2,
                            timeout=timedelta(seconds=60))
    try:
        for case in CASES:
            evaluate(rank, 2, case)
    finally:
        dist.destroy_process_group()


def audit_sampler():
    # No process group, network or model. Exercise actual sampler and batching.
    num_cases = 0
    for size in range(1, 17):
        ds = list(range(size))
        for replicas in range(1, 9):
            for batch in range(1, 5):
                for shuffle in (False, True):
                    seen = []
                    for rank in range(replicas):
                        sampler = DistributedSampler(ds, num_replicas=replicas, rank=rank,
                                                     shuffle=shuffle, seed=0, drop_last=False)
                        loader = DataLoader(ds, batch_size=batch, sampler=sampler,
                                            drop_last=False, num_workers=0)
                        offset = 0
                        for ids in loader:
                            valid = valid_slots(offset, len(ids), rank, replicas, size)
                            seen.extend(ids[valid].tolist())
                            offset += len(ids)
                    assert sorted(seen) == ds, (size, replicas, batch, shuffle, seen)
                    num_cases += 1
    print(f"ID coverage: {num_cases} cases passed", flush=True)


if __name__ == "__main__":
    print("PyTorch", torch.__version__, flush=True)
    with TemporaryDirectory() as tmp:
        store = (Path(tmp).resolve() / "rendezvous").as_uri()
        mp.spawn(worker, args=(store,), nprocs=2, join=True)
    audit_sampler()
