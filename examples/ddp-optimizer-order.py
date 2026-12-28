"""Reproduce the post-checkpoint SGD order trap. Run with Python 3.12 and torch==2.8.0."""
from datetime import timedelta
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import torch
import torch.distributed as dist
import torch.multiprocessing as mp
from torch import nn
from torch.nn.parallel import DistributedDataParallel as DDP


class Pair(nn.Module):
    def __init__(self):
        super().__init__()
        self.left = nn.Parameter(torch.tensor(12.0))
        self.right = nn.Parameter(torch.tensor(28.0))

    def forward(self, x):
        return self.left * x[0] + self.right * x[1]


def make_sgd(named):
    return torch.optim.SGD(named, lr=1.0, momentum=0.5, foreach=False)


def in_saved_order(named, saved):
    """Only for one named group covering this entire model, no tied parameters."""
    groups = saved["param_groups"]
    if len(groups) != 1:
        raise ValueError("expected one group")
    names = groups[0].get("param_names")
    ids = groups[0]["params"]
    by_name = dict(named)
    if (not names or len(names) != len(ids) or len(set(ids)) != len(ids)
            or len(named) != len(by_name) or len(names) != len(by_name)
            or set(names) != set(by_name)):
        raise ValueError("missing, duplicate or incompatible parameter names/IDs")
    for name, key in zip(names, ids):
        buf = saved["state"][key]["momentum_buffer"]
        if buf.shape != by_name[name].shape or buf.dtype != by_name[name].dtype:
            raise ValueError(f"incompatible momentum for {name}")
    return [(name, by_name[name]) for name in names]


def weights(model):
    return tuple(p.item() for p in model.parameters())


def buffers(model, opt):
    return tuple(opt.state[p]["momentum_buffer"].item() for p in model.parameters())


def step(ddp, opt, rank, targets):
    opt.zero_grad(set_to_none=True)
    x = torch.eye(2)[rank]
    loss = (ddp(x) - targets[rank]).square() / 2
    loss.backward()
    grad = tuple(p.grad.item() for p in ddp.module.parameters())
    opt.step()
    return loss.item(), grad


def next_step(ddp, opt, rank, label):
    model = ddp.module
    names = {id(p): name for name, p in model.named_parameters()}
    group = opt.param_groups[0]
    actual = [names[id(p)] for p in group["params"]]
    reported = group["param_names"]
    before, history = weights(model), buffers(model, opt)
    loss, grad = step(ddp, opt, rank, (8, 18))
    after = weights(model)
    records = [None, None]
    dist.all_gather_object(records, (before, actual, reported, history, loss, grad, after))
    assert records[0] == records[1]
    assert before == (10, 20) and loss == 2 and grad == (1, 1)
    assert reported == ["left", "right"]
    if label == "reversed":
        assert actual == ["right", "left"] and history == (8, 2) and after == (5, 18)
    else:
        assert actual == reported and history == (2, 8) and after == (8, 15)
    if rank == 0:
        print(f"{label:12} actual={actual} param_names={reported} momentum={history} "
              f"loss={loss} grad={grad} rank0={records[0][-1]} rank1={records[1][-1]}", flush=True)


def worker(rank, root, phase):
    torch.set_num_threads(1)
    dist.init_process_group("gloo", rank=rank, world_size=2, timeout=timedelta(seconds=90),
                            init_method=(root / phase).as_uri())
    path = root / "step1.pt"
    try:
        if phase == "train":
            ddp = DDP(Pair())
            model = ddp.module
            opt = make_sgd(list(model.named_parameters()))
            loss, grad = step(ddp, opt, rank, (8, 12))
            assert grad == (2, 8) and buffers(model, opt) == (2, 8)
            assert weights(model) == (10, 20)
            if rank == 0:
                state = opt.state_dict()
                assert state["param_groups"][0]["params"] == [0, 1]
                torch.save({"model": model.state_dict(), "optimizer": state, "step": 1}, path)
                print("step=1 weights=(10, 20) momentum=(2, 8) ids=[0, 1]", flush=True)
            dist.barrier()
            next_step(ddp, opt, rank, "continuous")
        else:
            for label in ("same", "reversed", "reordered"):
                ckpt = torch.load(path, map_location="cpu", weights_only=True)
                model = Pair()
                model.load_state_dict(ckpt["model"], strict=True)
                ddp = DDP(model)
                named = list(model.named_parameters())
                if label != "same":
                    named.reverse()  # Only the optimizer order changes.
                if label == "reordered":
                    named = in_saved_order(named, ckpt["optimizer"])
                opt = make_sgd(named)
                opt.load_state_dict(ckpt["optimizer"])
                next_step(ddp, opt, rank, label)
    finally:
        dist.destroy_process_group()


if __name__ == "__main__":
    if sys.platform == "darwin":
        os.environ.setdefault("GLOO_SOCKET_IFNAME", "lo0")
    print(f"torch={torch.__version__} cpu gloo world_size=2", flush=True)
    with TemporaryDirectory() as folder:
        for phase in ("train", "resume"):
            mp.spawn(worker, args=(Path(folder).resolve(), phase), nprocs=2)
