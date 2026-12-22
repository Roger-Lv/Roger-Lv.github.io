"""A three-rank top-1 MoE routing test. Run with Python 3.12 and PyTorch 2.8.0."""
import os
import sys
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

os.environ["GLOO_SOCKET_IFNAME"] = "lo0" if sys.platform == "darwin" else "lo"

import torch
import torch.distributed as dist
import torch.multiprocessing as mp

ROUTES = {
    "balanced": [[1, 0, 2, 2], [2, 1, 0, 1], [0, 2, 1, 0]],
    "hot":      [[1, 0, 1, 1], [2, 1, 0, 1], [1, 2, 1, 0]],
}
WORLD = 3


def exchange(rank, name, routes):
    dest = torch.tensor(routes[rank], dtype=torch.int64)
    token = torch.arange(4 * rank, 4 * rank + 4, dtype=torch.int64)
    # The order maps a packed slot to its original local position.
    order = torch.argsort(dest, stable=True)
    packed = token[order]
    send = torch.bincount(dest, minlength=WORLD)
    recv = torch.empty_like(send)
    dist.all_to_all_single(recv, send)  # one count per peer

    incoming = token.new_empty(int(recv.sum()))
    dist.all_to_all_single(incoming, packed,
                           output_split_sizes=recv.tolist(),
                           input_split_sizes=send.tolist())
    # The token ID is a tracer. Expert e stamps a row by adding 100*e.
    computed = incoming + 100 * rank
    back = torch.empty_like(packed)
    dist.all_to_all_single(back, computed,
                           output_split_sizes=send.tolist(),
                           input_split_sizes=recv.tolist())
    restored = torch.empty_like(back)
    restored[order] = back

    # Independent oracle in original order, without any collective or sort.
    expected = token + 100 * dest
    expected_in = [4 * r + i for r, row in enumerate(routes)
                   for i, expert in enumerate(row) if expert == rank]
    assert incoming.tolist() == expected_in
    assert torch.equal(restored, expected)
    assert sorted(back.tolist()) == sorted(expected.tolist())
    report = torch.tensor([
        incoming.numel(), int(send.sum() - send[rank]),
        int((back != expected).sum()), int((back[order] != expected).sum()),
        int((restored != expected).sum()),
    ])
    rows = [torch.empty_like(report) for _ in range(WORLD)]
    dist.all_gather(rows, report)
    if rank == 0:
        stats = torch.stack(rows)
        loads = stats[:, 0].tolist()
        remote, raw, reapplied, fixed = stats[:, 1:].sum(0).tolist()
        print(f"{name}: load={loads} remote={remote} raw={raw} "
              f"reapplied={reapplied} fixed={fixed}", flush=True)
        assert remote == 8 and fixed == 0
        if name == "hot":
            assert loads == [3, 7, 2]
            assert raw == 8 and reapplied == 6
        else:
            assert loads == [4, 4, 4]
    if name == "hot":
        print(f"rank={rank} send={send.tolist()} recv={recv.tolist()} "
              f"order={order.tolist()} in={incoming.tolist()} "
              f"back={back.tolist()} restored={restored.tolist()}", flush=True)


def worker(rank, store):
    torch.set_num_threads(1)
    dist.init_process_group("gloo", init_method=store, rank=rank,
                            world_size=WORLD, timeout=timedelta(seconds=30))
    try:
        for name, routes in ROUTES.items():
            exchange(rank, name, routes)
    finally:
        dist.destroy_process_group()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without -O to enable all assertions")
    print("PyTorch", torch.__version__, "Gloo / CPU")
    with TemporaryDirectory() as tmp:
        store = (Path(tmp) / "store").as_uri()
        mp.spawn(worker, args=(store,), nprocs=WORLD)
