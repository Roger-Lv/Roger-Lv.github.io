"""Count DDP gradient reductions per microbatch. Tested on PyTorch 2.8.0.
Run as a script on a machine with CPU profiling and Gloo. No GPU required.
"""
from contextlib import nullcontext
from datetime import timedelta
import json
import os
from pathlib import Path
import socket
from tempfile import TemporaryDirectory

import torch
import torch.distributed as dist
import torch.multiprocessing as mp
from torch.nn.parallel import DistributedDataParallel as DDP
from torch.profiler import profile, ProfilerActivity, record_function


# Label, microbatches per rank, loss divisor, no_sync scope, extra metric
CASES = [
    ("A", 4, 4, "none", "off"),
    ("B", 4, 4, "backward", "off"),
    ("C", 4, 4, "both", "off"),
    ("D", 4, 4, "all", "off"),
    ("E", 4, 4, "both", "each"),
    ("F", 4, 4, "both", "end"),
    ("G", 2, 2, "both", "off"),
    ("H", 2, 4, "both", "off"),
]


def new_model():
    layer = torch.nn.Linear(1, 1, bias=False)
    with torch.no_grad():
        layer.weight.fill_(20)
    return layer


def run(rank, case):
    name, size, divisor, mode, metrics = case
    model = DDP(new_model())
    weight = model.module.weight
    opt = torch.optim.SGD(model.parameters(), lr=1.0)
    x = torch.ones(1, 1)
    target = (16, 8)[rank]
    opt.zero_grad(set_to_none=True)
    grads = []
    subtotal = torch.zeros(())
    reports = []
    with profile(activities=[ProfilerActivity.CPU]) as prof:
        for i in range(size):
            early = i < size - 1
            skip = mode == "all" or (mode == "both" and early)
            with model.no_sync() if skip else nullcontext():
                output = model(x)
                loss = 0.5 * (output - target).square().mean() / divisor
                with record_function(f"backward_{i}"):
                    if mode == "backward" and early:
                        with model.no_sync():
                            loss.backward()
                    else:
                        loss.backward()
                grads.append(weight.grad.item())
                if metrics != "off":
                    subtotal.add_(loss.detach())
                if metrics == "each" or (metrics == "end" and not early):
                    with record_function(f"metric_{i}"):
                        dist.all_reduce(subtotal)
                        reports.append(subtotal.item() / dist.get_world_size())
                        subtotal.zero_()
        opt.step()

    # Attribute each host-side dispatch to its enclosing user range.
    calls = {f"{kind}_{i}": 0 for kind in ("backward", "metric") for i in range(size)}
    for event in prof.events():
        if event.name != "c10d::allreduce_":
            continue
        parent = event.cpu_parent
        while parent is not None and parent.name not in calls:
            parent = parent.cpu_parent
        if parent is None:
            raise RuntimeError(f"Unassigned AllReduce in {name}")
        calls[parent.name] += 1
    return dict(grads=grads, weight=weight.item(), reports=reports,
                backward=[calls[f"backward_{i}"] for i in range(size)],
                metric=[calls[f"metric_{i}"] for i in range(size)])


def worker(rank, directory):
    torch.set_num_threads(1)
    root = Path(directory)
    dist.init_process_group("gloo", init_method=(root / "store").as_uri(),
                            rank=rank, world_size=2, timeout=timedelta(seconds=30))
    try:
        results = {case[0]: run(rank, case) for case in CASES}
        (root / f"rank{rank}.json").write_text(json.dumps(results))
    finally:
        dist.destroy_process_group()


def reference(size):
    model = new_model()
    opt = torch.optim.SGD(model.parameters(), lr=1.0)
    x = torch.ones(2 * size, 1)
    targets = torch.tensor([16., 8.] * size).view(-1, 1)
    loss = 0.5 * (model(x) - targets).square().mean()
    loss.backward()
    opt.step()
    return model.weight.grad.item(), model.weight.item()


def check(rows):
    for name, size, divisor, mode, metrics in CASES:
        pair = [r[name] for r in rows]
        weights = [r["weight"] for r in pair]
        grads = [r["grads"] for r in pair]
        b, m = pair[0]["backward"], pair[0]["metric"]
        print(f"{name} grad_calls={b} metric_calls={m} grads={grads} w={weights}", flush=True)
        assert (b, m) == (pair[1]["backward"], pair[1]["metric"])
        assert b == ([1] * size if mode in ("none", "backward")
                     else [0] * (size - 1) + [int(mode != "all")])
        assert m == [int(metrics == "each" or (metrics == "end" and i == size - 1))
                     for i in range(size)]
        for row in pair:
            expected = {"off": [], "each": [10.] * 4, "end": [40.]}[metrics]
            assert row["reports"] == expected
        if metrics != "off":
            print(f"  loss contributions={pair[0]['reports']} mean={sum(pair[0]['reports'])}")
        for rank in (0, 1):
            expected = []
            for j in range(1, size + 1):
                synced = mode in ("none", "backward") or (mode != "all" and j == size)
                expected.append(j * (8 if synced else (4, 12)[rank]) / divisor)
            assert grads[rank] == expected
        assert weights == ([16., 8.] if name == "D" else [16., 16.] if name == "H" else [12., 12.])
        assert reference(size) == (8., 12.)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without -O to enable checks.")
    for _, iface in socket.if_nameindex():
        if iface in ("lo", "lo0"):
            os.environ["GLOO_SOCKET_IFNAME"] = iface
            break
    os.environ["TORCH_DISTRIBUTED_DEBUG"] = "OFF"
    print("PyTorch", torch.__version__, flush=True)
    with TemporaryDirectory() as directory:
        mp.spawn(worker, (directory,), nprocs=2, join=True)
        check([json.loads((Path(directory) / f"rank{r}.json").read_text()) for r in (0, 1)])
