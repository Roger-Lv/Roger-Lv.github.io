"""Compare JuiceFS chunk, slice and block boundaries in a temporary volume."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile


MIB = 1024 * 1024
BLOCK = 4 * MIB
CHUNK = 64 * MIB
CASES = {
    "exact.bin": (BLOCK, [0], [BLOCK], [BLOCK]),
    "plus-one.bin": (BLOCK + 1, [0], [BLOCK + 1], [BLOCK, 1]),
    "next-chunk.bin": (CHUNK + 1, [0, 1], [CHUNK, 1], [BLOCK] * 16 + [1]),
}


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def experiment(binary, root):
    source, bucket, target = (root / name for name in ("input", "objects", "output"))
    for directory in (source, bucket, target):
        directory.mkdir()
    name = "jfsblocklab"
    metadata = "sqlite3://" + str(root / "meta.db")
    env = {**os.environ, name: metadata}

    def run(*args):
        subprocess.run([binary, *args], env=env, check=True, timeout=120)

    pattern = bytes(range(256)) * (MIB // 256)
    for filename, (size, *_) in CASES.items():
        with (source / filename).open("wb") as f:
            for _ in range(size // MIB):
                f.write(pattern)
            f.write(b"X" * (size % MIB))

    run("format", "--storage", "file", "--bucket", str(bucket), "--block-size", "4096",
        "--compress", "none", metadata, name)
    run("sync", "--threads", "1", str(source) + "/", "jfs://" + name + "/")
    snapshot = root / "dump.json"
    run("dump", metadata, str(snapshot))
    run("sync", "--threads", "1", "jfs://" + name + "/", str(target) + "/")

    entries = json.loads(snapshot.read_text())["FSTree"]["entries"]
    objects = {}
    for path in (bucket / name / "chunks").rglob("*"):
        if path.is_file():
            slice_id, block_index, length = map(int, path.name.split("_"))
            assert length == path.stat().st_size
            objects[slice_id, block_index] = length

    for filename, (size, indices, lengths, expected_blocks) in CASES.items():
        entry = entries[filename]
        assert entry["attr"]["length"] == size
        chunks = sorted(entry["chunks"], key=lambda item: item["index"])
        assert [c["index"] for c in chunks] == indices
        slices = [s for c in chunks for s in c["slices"]]
        assert [s["len"] for s in slices] == lengths
        blocks = [length for s in slices for (sid, idx), length in sorted(objects.items()) if sid == s["id"]]
        assert blocks == expected_blocks
        checksum = digest(target / filename)
        assert checksum == digest(source / filename)
        print(f"{filename}: chunks={indices}, slices={len(slices)}, blocks={len(blocks)}, "
              f"tail={blocks[-1]} B, sha256={checksum}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--juicefs", default="juicefs", help="path to the JuiceFS 1.2.3 executable")
    options = parser.parse_args()
    subprocess.run([options.juicefs, "version"], check=True)
    with tempfile.TemporaryDirectory(prefix="jfs-blocks-") as tmp:
        experiment(options.juicefs, Path(tmp).resolve())
