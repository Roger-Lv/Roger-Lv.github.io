"""PyTorch 2.8.0. Run once with Python, not torchrun. CPU only."""
import os
import sys
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

os.environ.setdefault("GLOO_SOCKET_IFNAME", "lo0" if sys.platform == "darwin" else "lo")
os.environ["TORCH_DISTRIBUTED_DEBUG"] = "DETAIL"

import torch
import torch.distributed as dist
import torch.multiprocessing as mp

SCHEMA = ("math", "code")
LOCAL = ({"math": 8, "code": 3}, {"math": 1, "code": 4})


def worker(rank, url):
    dist.init_process_group("gloo", init_method=url, world_size=2, rank=rank,
                            timeout=timedelta(seconds=30))
    try:
        assert dist.get_debug_level() == dist.DebugLevel.DETAIL
        reference = [sum(row[k] for row in LOCAL) for k in SCHEMA]
        for case in ("aligned", "swapped", "packed_local", "fixed"):
            keys = SCHEMA[::-1] if rank == 1 and case != "aligned" else SCHEMA
            row = {k: LOCAL[rank][k] for k in keys}
            if case in ("packed_local", "fixed"):
                # The dictionary still has the opposite insertion order on rank 1.
                columns = SCHEMA if case == "fixed" else tuple(row)
                counts = torch.tensor([row[k] for k in columns], dtype=torch.int64)
                dist.all_reduce(counts)
                totals = dict(zip(columns, counts.tolist()))
                result = [totals[k] for k in SCHEMA]
            else:
                totals = {}
                for k, value in row.items():
                    count = torch.tensor([value], dtype=torch.int64)
                    dist.all_reduce(count)
                    totals[k] = count.item()
                result = [totals[k] for k in SCHEMA]
            print(f"{case} rank={rank} input_order={list(row)} "
                  f"math={result[0]} code={result[1]} sum={sum(result)}", flush=True)
            expected = ([12, 4], [4, 12])[rank] if case in ("swapped", "packed_local") else reference
            assert result == expected
        # Last test only: the wrapper should reject differing shapes before reduction.
        try:
            dist.all_reduce(torch.ones(1 + rank, dtype=torch.int64))
        except RuntimeError as error:
            msg = str(error)
            if not all(s in msg for s in ("mismatch", "TensorShape=[1]", "TensorShape=[2]")):
                raise
            print(f"rank={rank} DETAIL detected shape mismatch [1] vs [2]", flush=True)
        else:
            raise AssertionError("Expected a shape mismatch")
    finally:
        dist.destroy_process_group()


if __name__ == "__main__":
    if torch.__version__.split("+")[0] != "2.8.0" or not dist.is_gloo_available():
        raise SystemExit("Use PyTorch 2.8.0 with Gloo (matching the article).")
    print("PyTorch", torch.__version__, "Gloo CPU, DEBUG=DETAIL")
    with TemporaryDirectory() as tmp:
        mp.spawn(worker, args=((Path(tmp) / "store").as_uri(),), nprocs=2)
