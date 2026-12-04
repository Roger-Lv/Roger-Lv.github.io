"""Reproduce the PyTorch 2.8.0 DCP filesystem commit boundary on two CPU ranks."""

from hashlib import sha256
from pathlib import Path
import tempfile

import torch
import torch.distributed as dist
import torch.distributed.checkpoint as dcp
import torch.multiprocessing as mp
from torch.distributed.device_mesh import init_device_mesh
from torch.distributed.tensor import Shard, distribute_tensor


class StopBeforeMetadata(dcp.FileSystemWriter):
    def finish(self, metadata, results):
        raise OSError("stop before metadata commit")


def save_versions(rank, root, reuse):
    dist.init_process_group("gloo", init_method=(root / "rendezvous").as_uri(),
                            rank=rank, world_size=2)
    try:
        mesh = init_device_mesh("cpu", (2,))
        for step in (410, 420):
            dest = root / ("same" if reuse else f"step-{step}")
            tensor = distribute_tensor(torch.tensor([step, step + 1]), mesh, [Shard(0)])
            writer = (dcp.FileSystemWriter if step == 410 else StopBeforeMetadata)(dest)
            try:
                dcp.save({"weight": tensor}, storage_writer=writer)
            except dcp.CheckpointException as exc:
                if step != 420 or "stop before metadata commit" not in str(exc):
                    raise
            else:
                assert step == 410
                if rank == 0:
                    (root / "old-hash").write_text(sha256((dest / ".metadata").read_bytes()).hexdigest())
            dist.barrier()
    finally:
        dist.destroy_process_group()


def inspect(root, name):
    path = root / name
    meta = path / ".metadata"
    result = {"weight": torch.zeros(2, dtype=torch.int64)}
    try:
        dcp.load(result, storage_reader=dcp.FileSystemReader(path), no_dist=True)
        value = result["weight"].tolist()
    except dcp.CheckpointException as exc:
        if "FileNotFoundError" not in str(exc):
            raise
        value = "FileNotFoundError"
    same_metadata = meta.is_file() and (
        sha256(meta.read_bytes()).hexdigest() == (root / "old-hash").read_text()
    )
    print(name, len(list(path.glob("*.distcp"))), meta.is_file(), value,
          "old_metadata=", same_metadata)
    if name == "same":
        assert same_metadata
    return value


if __name__ == "__main__":
    print(torch.__version__, flush=True)
    for reuse in (False, True):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            mp.spawn(save_versions, args=(root, reuse), nprocs=2)
            if reuse:
                assert inspect(root, "same") == [420, 421]
            else:
                assert inspect(root, "step-410") == [410, 411]
                assert inspect(root, "step-420") == "FileNotFoundError"
