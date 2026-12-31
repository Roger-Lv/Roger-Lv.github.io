"""PyTorch 2.8.0, Python 3.12, CPU + Gloo. Run as a file, without torchrun.
Two workers save and exit. Two fresh workers read the checkpoints.
Files outside A/B/C/D are only the test oracle, never recovery inputs.
"""
import json
import os
import socket
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

import torch
import torch.distributed as dist
import torch.distributed.checkpoint as dcp
import torch.multiprocessing as mp

WORLD, SEED, STEP = 2, 7, 410
CASES = "ABCD"


def draw():
    return int(torch.randint(0, 100, (1,)).item())


def byte_string(state):
    return bytes(state.tolist())


def record(root, name, value):
    (root / name).write_text(json.dumps(value))


def save(rank, root):
    # Two streams deliberately start with the same seed for easy comparison.
    torch.manual_seed(SEED)
    history = [draw() for _ in range((2, 5)[rank])]
    state = torch.get_rng_state()
    expected = [draw() for _ in range(4)]  # uninterrupted reference
    record(root, f"ref{rank}", [history, expected])
    (root / f"expected{rank}").write_bytes(byte_string(state))

    rows = [torch.empty_like(state) for _ in range(WORLD)]
    dist.all_gather(rows, state)
    step = torch.tensor([STEP], dtype=torch.int64)
    cases = {
        "A": {"rng": state, "step": step},
        "B": {"step": step, "rng": state},
        "C": {"step": step, "rng": state},
        "D": {"step": step, "rng": torch.stack(rows)},
    }
    plans = {}
    for name, obj in cases.items():
        planner = dcp.DefaultSavePlanner(dedup_save_to_lowest_rank=(name == "C"))
        dcp.save(obj, checkpoint_id=root / name, planner=planner)
        if rank == 0:
            plans[name] = [[item.index.fqn for item in plan.items]
                           for plan in planner.global_plan]
    if rank == 0:
        record(root, "plans", plans)


def resume(rank, root):
    results = {}
    n = torch.get_rng_state().numel()
    for name in CASES:
        shape = (WORLD, n) if name == "D" else (n,)
        target = {"step": torch.empty(1, dtype=torch.int64),
                  "rng": torch.empty(shape, dtype=torch.uint8)}
        dcp.load(target, checkpoint_id=root / name)
        assert target["step"].item() == STEP
        state = target["rng"]
        if name == "D":
            state = state[rank].clone()
            local_row = state
        torch.set_rng_state(state)
        results[name] = probe(root, rank, name)

    # Two further controls using D's correctly loaded row.
    torch.manual_seed(SEED)
    results["E"] = probe(root, rank, "E")
    torch.set_rng_state(local_row)
    draw()
    results["F"] = probe(root, rank, "F")
    record(root, f"got{rank}", results)


def probe(root, rank, name):
    before = torch.get_rng_state()
    numbers = [draw() for _ in range(4)]
    (root / f"actual{name}{rank}").write_bytes(byte_string(before))
    return numbers


def worker(rank, directory, phase):
    root = Path(directory)
    torch.set_num_threads(1)
    dist.init_process_group("gloo", init_method=(root / phase).as_uri(),
                            rank=rank, world_size=WORLD, timeout=timedelta(seconds=60))
    try:
        (save if phase == "write" else resume)(rank, root)
    finally:
        dist.destroy_process_group()


def compare(root):
    read = lambda name: json.loads((root / name).read_text())
    ref = [read(f"ref{i}") for i in range(WORLD)]
    states = [(root / f"expected{i}").read_bytes() for i in range(WORLD)]
    outputs = [read(f"got{i}") for i in range(WORLD)]
    plans = read("plans")
    assert states[0] != states[1]
    print("CPU RNG bytes per rank:", len(states[0]))
    for i, (prefix, following) in enumerate(ref):
        print(f"rank {i}: {prefix} -> {following}")
    for name in CASES:
        meta = dcp.FileSystemReader(root / name).read_metadata()
        chunks = meta.state_dict_metadata["rng"].chunks
        assert len(chunks) == 1
        layout = list(chunks[0].sizes)
        assert layout == ([WORLD, len(states[0])] if name == "D" else [len(states[0])])
        dst = [i for i, p in enumerate(plans[name]) if "rng" in p]
        assert len(dst) == 1
        print(name, "plan:", plans[name], "rng shape:", layout)
        if name == "C":
            assert dst == [0]
        for i in range(WORLD):
            source = i if name == "D" else dst[0]
            assert (root / f"actual{name}{i}").read_bytes() == states[source]
            assert outputs[i][name] == ref[source][1]
    pixels = torch.arange(199)
    for name in "ABCDEF":
        same = [(root / f"actual{name}{i}").read_bytes() == states[i] for i in range(WORLD)]
        draws = [out[name] for out in outputs]
        print(f"{name} same={same} next={[d[0] for d in draws]} four={draws}")
        crops = [pixels[x:x + 100] for x in (row[0] for row in draws)]
        expected = [pixels[x:x + 100] for x in (r[1][0] for r in ref)]
        print("  pixels", [(int(c[0]), int(c[-1])) for c in crops])
        assert [torch.equal(a, b) for a, b in zip(crops, expected)] == same
        if name in "ABC":
            assert sum(same) == 1
        elif name == "D":
            assert all(same)
        elif name == "E":
            assert not any(same)
            assert all(row[0] == ref[0][0][0] for row in draws)
        else:
            assert not any(same)
            assert all(row[:3] == ref[i][1][1:] for i, row in enumerate(draws))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without -O to enable checks.")
    for _, iface in socket.if_nameindex():
        if iface in ("lo", "lo0"):
            os.environ["GLOO_SOCKET_IFNAME"] = iface
            break
    print("PyTorch", torch.__version__, flush=True)
    with TemporaryDirectory() as tmp:
        for phase in ("write", "read"):
            mp.spawn(worker, (tmp, phase), nprocs=WORLD, join=True)
        compare(Path(tmp))
