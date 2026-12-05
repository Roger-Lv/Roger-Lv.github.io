"""Two CPU ranks, two versus three batches. Requires PyTorch with Gloo."""
import argparse
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

import torch
import torch.distributed as dist
import torch.multiprocessing as mp
from torch.nn.parallel import DistributedDataParallel as DDP


def worker(rank, rendezvous, mode):
    dist.init_process_group(
        "gloo", init_method=rendezvous, rank=rank, world_size=2,
        timeout=timedelta(seconds=20),
    )
    try:
        layer = torch.nn.Linear(1, 1, bias=False)
        with torch.no_grad():
            layer.weight.fill_(10)
        model = DDP(layer)
        optimizer = torch.optim.SGD(
            model.parameters(), lr=1, momentum=0.5 if mode == "momentum" else 0,
        )
        samples = [2, 2] if rank == 0 else [2, 2, 8]
        grads = []
        try:
            with model.join(
                enable=mode != "plain",
                divide_by_initial_world_size=mode != "active",
                throw_on_early_termination=mode == "stop",
            ):
                for x in samples:
                    optimizer.zero_grad()
                    loss = model(torch.tensor([[float(x)]])).sum()
                    loss.backward()
                    grads.append(layer.weight.grad.item())
                    optimizer.step()
        except RuntimeError as exc:
            if mode not in ("plain", "stop"):
                raise
            print(f"rank={rank} grads={grads} error={exc}", flush=True)
            if mode == "stop":
                assert "exhausted" in str(exc).lower()
            else:
                assert rank == 1 and grads == [2, 2]
                assert any(s in str(exc).lower() for s in ("connection", "closed", "timed out", "timeout"))
            return
        weight = layer.weight.item()
        print(f"rank={rank} grads={grads} weight={weight:g}", flush=True)
        if mode == "plain":
            assert rank == 0 and weight == 6
        elif mode == "momentum":
            buf = optimizer.state[layer.weight]["momentum_buffer"].item()
            print(f"rank={rank} momentum_buffer={buf:g}", flush=True)
            assert weight == -0.5 and buf == (3 if rank == 0 else 5.5)
        else:
            assert mode in ("initial", "active")
            tail = 4 if mode == "initial" else 8
            assert weight == 6 - tail
            assert grads == ([2, 2] if rank == 0 else [2, 2, tail])
    finally:
        dist.destroy_process_group()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["plain", "initial", "active", "stop", "momentum"])
    args = parser.parse_args()
    with TemporaryDirectory() as folder:
        store = (Path(folder).resolve() / "rendezvous").as_uri()
        mp.spawn(worker, args=(store, args.mode), nprocs=2)
