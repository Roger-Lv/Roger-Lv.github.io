"""Python 3.12 + PyTorch 2.8.0, CPU only. Run using python, not torchrun."""
import os
import sys
import tempfile
from datetime import timedelta
from pathlib import Path

os.environ["GLOO_SOCKET_IFNAME"] = "lo0" if sys.platform == "darwin" else "lo"
os.environ["OMP_NUM_THREADS"] = "1"
import torch
import torch.distributed as dist
import torch.multiprocessing as mp
from torch.nn.parallel import DistributedDataParallel as DDP
from torch.utils.data import DataLoader, DistributedSampler, Sampler


class CountingSampler(Sampler):
    def __init__(self, indices, start=0):
        self.indices = indices
        self.issued = start

    def __iter__(self):
        while self.issued < len(self.indices):
            pos = self.issued
            self.issued += 1
            yield self.indices[pos]


def train(rank, folder, run, factor):
    torch.set_num_threads(1)
    root = Path(folder)
    dist.init_process_group("gloo", init_method=(root / run).as_uri(),
                            rank=rank, world_size=2, timeout=timedelta(seconds=90))
    try:
        data = list(range(1, 33))
        order = list(DistributedSampler(data, shuffle=False))
        model = DDP(torch.nn.Linear(1, 1, bias=False, dtype=torch.float64))
        with torch.no_grad():
            model.module.weight.zero_()
        optim = torch.optim.SGD(model.parameters(), lr=0.25)
        checkpoint = root / f"f{factor}-rank{rank}.pt"
        start = done = 0
        seen, weights = [], []
        if run.startswith("resume"):
            state = torch.load(checkpoint, map_location="cpu", weights_only=True)
            model.module.load_state_dict(state["model"])
            optim.load_state_dict(state["optim"])
            seen, weights = state["seen"], state["weights"]
            done = state["done"]
            start = state[run.split("-")[1]]
        sampler = CountingSampler(order, start)
        loader = DataLoader(data, sampler=sampler, batch_size=2, num_workers=2,
                            prefetch_factor=factor, in_order=True,
                            multiprocessing_context="spawn", timeout=60)
        batches = iter(loader)
        trace = [sampler.issued]
        for y in batches:
            optim.zero_grad()
            pred = model(torch.ones((2, 1), dtype=torch.float64)).view(-1)
            loss = 0.5 * (pred - y).square().mean()
            loss.backward()
            optim.step()
            seen.extend(y.tolist())
            done += len(y)
            weights.append(model.module.weight.item())
            trace.append(sampler.issued)
            if run.startswith("save") and done == 4:
                assert trace == [4 * factor + k for k in (0, 2, 4)]
                torch.save(dict(model=model.module.state_dict(), optim=optim.state_dict(),
                                seen=seen, weights=weights, done=done,
                                issued=sampler.issued), checkpoint)
                print(f"{run} rank={rank} issued={trace} done={done} ids={seen}", flush=True)
                break
        del batches
        torch.save((seen, weights), root / f"{run}-{rank}.pt")
        dist.barrier()
    finally:
        dist.destroy_process_group()


def main(folder):
    reference = []
    for name, factor in [("reference", 2), ("save2", 2), ("resume-issued-2", 2),
                         ("resume-done-2", 2), ("save1", 1), ("resume-issued-1", 1)]:
        mp.spawn(train, args=(folder, name, factor), nprocs=2)
        (a, wa), (b, wb) = [torch.load(Path(folder) / f"{name}-{r}.pt", weights_only=True)
                             for r in range(2)]
        assert wa == wb and len(a) == len(b)
        if name.startswith("save"):
            assert wa == reference[:2]
            continue
        actual = [i for pair in zip(a, b) for i in pair]
        gap = 8 * factor if name.startswith("resume-issued") else 0
        assert actual == list(range(1, 9)) + list(range(9 + gap, 33))
        if name == "reference":
            reference = wa
        if gap:
            assert wa[2] == reference[2] + gap / 4
        else:
            assert wa == reference
        print(f"{name}: step3={actual[8:12]} weight3={wa[2]} "
              f"samples={len(actual)} steps={len(wa)} last={wa[-1]}", flush=True)


if __name__ == "__main__":
    print("torch", torch.__version__, "world_size=2")
    with tempfile.TemporaryDirectory() as folder:
        main(folder)
