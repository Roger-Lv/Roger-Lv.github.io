"""Compare two CPU DDP ranks with one serial cross-entropy update (PyTorch 2.8)."""
from datetime import timedelta
import math
import os
from pathlib import Path
import sys
import tempfile

import torch
import torch.distributed as dist
import torch.multiprocessing as mp
from torch import nn
from torch.nn import functional as F
from torch.nn.parallel import DistributedDataParallel as DDP


IGNORE = -100
LR = 0.4
WORLD = 2
CASES = [
    ("1+3", ((1, IGNORE, IGNORE), (0, 0, 0)), "local", 0.0),
    ("1+3", ((1, IGNORE, IGNORE), (0, 0, 0)), "global", 0.25),
    ("2+2", ((1, 0, IGNORE), (0, 0, IGNORE)), "local", 0.25),
    ("0+3", ((IGNORE, IGNORE, IGNORE), (0, 0, 0)), "global", 0.5),
    ("0+0", ((IGNORE, IGNORE, IGNORE), (IGNORE, IGNORE, IGNORE)), "global", None),
]


class TwoScores(nn.Module):
    def __init__(self):
        super().__init__()
        self.w = nn.Parameter(torch.tensor(0.0, dtype=torch.float64))

    def forward(self, positions):
        scores = torch.stack((torch.zeros_like(self.w), self.w))
        return scores.expand(positions, 2)


def serial_gradient(batches):
    labels = torch.tensor(batches).flatten()
    model = TwoScores()
    F.cross_entropy(model(labels.numel()), labels, ignore_index=IGNORE).backward()
    return model.w.grad.item()


def worker(rank, rendezvous):
    torch.set_num_threads(1)
    dist.init_process_group("gloo", init_method=rendezvous, rank=rank, world_size=WORLD,
                            timeout=timedelta(seconds=30))
    try:
        for case, batches, mode, expected in CASES:
            model = DDP(TwoScores())
            optimizer = torch.optim.SGD(model.parameters(), lr=LR)
            labels = torch.tensor(batches[rank])
            total = labels.ne(IGNORE).sum()
            dist.all_reduce(total, op=dist.ReduceOp.SUM)
            if total.item() == 0:
                assert expected is None and model.module.w.item() == 0.0
                if rank == 0:
                    print(f"{case} {mode}: both ranks skipped the update", flush=True)
                continue

            logits = model(labels.numel())
            loss_sum = F.cross_entropy(logits, labels, ignore_index=IGNORE, reduction="sum")
            logged_sum = loss_sum.detach().clone()
            dist.all_reduce(logged_sum, op=dist.ReduceOp.SUM)
            logged_mean = (logged_sum / total).item()
            if mode == "local":
                # Only used for cases in which both ranks have valid labels.
                loss = F.cross_entropy(logits, labels, ignore_index=IGNORE, reduction="mean")
            else:
                loss = loss_sum * dist.get_world_size() / total
            loss.backward()
            grad = model.module.w.grad.item()
            optimizer.step()
            weight = model.module.w.item()
            serial = serial_gradient(batches)
            assert math.isclose(logged_mean, math.log(2), abs_tol=1e-12)
            assert math.isclose(grad, expected, abs_tol=1e-12)
            assert math.isclose(weight, -LR * expected, abs_tol=1e-12)
            if mode == "global" or case == "2+2":
                assert math.isclose(grad, serial, abs_tol=1e-12)
            else:
                assert not math.isclose(grad, serial, abs_tol=1e-12)
            if rank == 0:
                print(f"{case} {mode}: loss={logged_mean:.6f}, grad={grad:.4f}, "
                      f"w={weight:.4f}, serial_grad={serial:.4f}", flush=True)
    finally:
        dist.destroy_process_group()


if __name__ == "__main__":
    if sys.platform == "darwin":
        os.environ.setdefault("GLOO_SOCKET_IFNAME", "lo0")
    print(f"PyTorch {torch.__version__}, CPU, Gloo, {WORLD} ranks")
    with tempfile.TemporaryDirectory() as tmp:
        address = (Path(tmp).resolve() / "rendezvous").as_uri()
        mp.spawn(worker, args=(address,), nprocs=WORLD, join=True)
