"""Run with Python 3.11 and PyTorch 2.8.0. Uses CPU, Gloo and a temporary directory."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import torch
import torch.distributed as dist
import torch.distributed.checkpoint as dcp
import torch.multiprocessing as mp
from torch.distributed.device_mesh import init_device_mesh
from torch.distributed.tensor import DTensor, Shard

SIZE = 12


class RecordingReader(dcp.FileSystemReader):
    """Observe the plan and each decoded source tensor in the 2.8 filesystem backend."""

    def read_data(self, plan, planner):
        self.requests = []
        for item in plan.items:
            self.requests.append({
                "file": self.storage_data[item.storage_index].relative_path,
                "source_start": item.storage_index.offset[0],
                "within_source": item.storage_offsets[0],
                "within_target": item.dest_offsets[0],
                "length": item.lengths[0],
            })
        self.decoded = []
        load_tensor = torch.load

        def record_tensor(*args, **kwargs):
            tensor = load_tensor(*args, **kwargs)
            self.decoded.append(tensor.numel())
            return tensor

        with patch.object(torch, "load", record_tensor):
            return super().read_data(plan, planner)


def worker(rank, root, phase, world):
    root = Path(root)
    dist.init_process_group("gloo", init_method=(root / phase).as_uri(),
                            rank=rank, world_size=world)
    try:
        width = SIZE // world
        start = rank * width
        expected = torch.arange(start, start + width)
        local = expected.clone() if phase == "save" else torch.full_like(expected, -1)
        mesh = init_device_mesh("cpu", (world,))
        weights = DTensor.from_local(local, mesh, [Shard(0)],
                                     shape=torch.Size([SIZE]), stride=(1,))
        snapshot = root / "checkpoint"
        if phase == "save":
            dcp.save({"weight": weights}, checkpoint_id=snapshot)
            return
        reader = RecordingReader(snapshot)
        dcp.load({"weight": weights}, storage_reader=reader)
        actual = weights.to_local()
        torch.testing.assert_close(actual, expected)
        expected_slices = []
        for source in (0, 6):
            left = max(start, source)
            right = min(start + width, source + 6)
            if left < right:
                expected_slices.append((source, left - source, left - start, right - left))
        observed = sorted((r["source_start"], r["within_source"], r["within_target"],
                           r["length"]) for r in reader.requests)
        assert observed == expected_slices
        assert reader.decoded == [6] * len(expected_slices)
        record = dict(rank=rank, result=actual.tolist(), requests=reader.requests,
                      decoded_elements=reader.decoded)
        (root / f"{phase}-{rank}.json").write_text(json.dumps(record))
    finally:
        dist.destroy_process_group()


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        for phase, world in [("save", 2), ("load-two", 2), ("load-three", 3)]:
            mp.spawn(worker, args=(tmp, phase, world), nprocs=world)
            if phase != "save":
                print(phase)
                for rank in range(world):
                    print((Path(tmp) / f"{phase}-{rank}.json").read_text())
