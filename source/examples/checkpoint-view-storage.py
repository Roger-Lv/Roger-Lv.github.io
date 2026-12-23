"""Check PyTorch 2.8.0 view serialization on CPU. No downloads or training data."""
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_STORED
import re

import torch
import torch.distributed.checkpoint as dcp


MIB = 1024**2
N = MIB // 4  # 262144 float32 values per row
torch.set_num_threads(1)


def inspect_pt(path):
    """Count tensor storage bytes only, excluding pickle, alignment and ZIP overhead."""
    with ZipFile(path) as z:
        records = [i for i in z.infolist() if re.search(r"/data/[0-9]+$", i.filename)]
        assert records and all(i.compress_type == ZIP_STORED for i in records)
        return len(records), sum(i.file_size for i in records)


def run(root):
    print("torch", torch.__version__, "device=cpu")
    w = torch.arange(4 * N, dtype=torch.float32).reshape(4, N)
    rows = [w[i] for i in range(4)]
    assert all(t.is_contiguous() and t.contiguous() is t for t in rows)
    print("row 2: offset, logical bytes, storage bytes =", rows[2].storage_offset(),
          rows[2].numel() * rows[2].element_size(), rows[2].untyped_storage().nbytes())
    print("case | pt files | data records | storage bytes | file bytes | loaded offsets")
    for case in ("view", "contiguous", "clone", "together"):
        directory = root / case
        directory.mkdir()
        if case == "together":
            files = [directory / "rows.pt"]
            torch.save(rows, files[0])
            back = torch.load(files[0], weights_only=True)
        else:
            files = []
            for i, t in enumerate(rows):
                path = directory / f"row-{i}.pt"
                if case == "contiguous":
                    t = t.contiguous()
                elif case == "clone":
                    t = t.clone()
                torch.save(t, path)
                files.append(path)
            back = [torch.load(p, weights_only=True) for p in files]

        assert torch.equal(torch.stack(back), w)
        offsets = [t.storage_offset() for t in back]
        assert offsets == ([0] * 4 if case == "clone" else [i * N for i in range(4)])
        records, payload = map(sum, zip(*(inspect_pt(p) for p in files)))
        assert payload == (16 if case in ("view", "contiguous") else 4) * MIB
        assert records == len(files)
        pointers = {t.untyped_storage().data_ptr() for t in back}
        assert len(pointers) == (1 if case == "together" else 4)
        print(case, len(files), records, payload, sum(p.stat().st_size for p in files),
              offsets, sep=" | ")

    # Isolate the effect of the number of calls. Keep record boundaries explicitly.
    stream = root / "stream.pt"
    boundaries = [0]
    with stream.open("wb") as out:
        for row in rows:
            torch.save(row, out)
            boundaries.append(out.tell())
    again = []
    with stream.open("rb") as src:
        for lo, hi in zip(boundaries, boundaries[1:]):
            src.seek(lo)
            record = BytesIO(src.read(hi - lo))
            assert inspect_pt(record) == (1, 4 * MIB)
            record.seek(0)
            again.append(torch.load(record, weights_only=True))
    assert torch.equal(torch.stack(again), w)
    print("4 saves, 1 file: boundaries =", boundaries)

    # A different writer: four named, regular CPU tensors, no process group.
    dest = root / "dcp"
    state = {f"row_{i}": t for i, t in enumerate(rows)}
    meta = dcp.save(state, storage_writer=dcp.FileSystemWriter(dest), no_dist=True)
    recovered = {name: torch.full_like(t, -1) for name, t in state.items()}
    dcp.load(recovered, checkpoint_id=dest, no_dist=True)
    assert all(torch.equal(t, recovered[name]) for name, t in state.items())
    print("DCP record lengths:", sorted(info.length for info in meta.storage_data.values()))
    for info in meta.storage_data.values():
        with (dest / info.relative_path).open("rb") as f:
            f.seek(info.offset)
            assert inspect_pt(BytesIO(f.read(info.length))) == (1, MIB)
    print("DCP files:", {p.name: p.stat().st_size for p in sorted(dest.iterdir())})

    # Equal values alone do not prove that a shared region still exists.
    for copy in (False, True):
        pair = [w[0], w[0, :5]]
        filename = root / "overlap.pt"
        torch.save([t.clone() for t in pair] if copy else pair, filename)
        row, first_five = torch.load(filename, weights_only=True)
        row[0] = -1
        assert first_five[0].item() == (0 if copy else -1)
        print("overlap, clone =", copy, "first_five[0] =", first_five[0].item())
    print("all checks passed")


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        run(Path(tmp))
