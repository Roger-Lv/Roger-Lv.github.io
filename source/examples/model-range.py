"""Two ranges, two versions, one safetensors file. Run with Python 3.12.
python -m pip install numpy==2.2.6 safetensors==0.6.2
python model-range.py
Requires Go on PATH and model-range-server.go in the same directory.
"""
import hashlib
import http.client
import json
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from safetensors.numpy import load_file, save


def sha(data):
    return hashlib.sha256(data).hexdigest()


files = {
    version: save({"w": np.array(values, dtype=np.float32)})
    for version, values in {"A": [1, 9], "B": [9, 1]}.items()
}
current = "/latest/model.safetensors"
pinned = "/releases/A/model.safetensors"
header_size = int.from_bytes(files["A"][:8], "little")
data_start = 8 + header_size
split = data_start + 4
size = len(files["A"])
assert files["A"][:data_start] == files["B"][:data_start]
assert len(files["B"]) == size == split + 4


def get(port, path, start, end, condition=None, tag=None):
    headers = {"Range": f"bytes={start}-{end}", "Accept-Encoding": "identity"}
    if condition:
        headers[condition] = tag
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("GET", path, headers=headers)
        response = conn.getresponse()
        body = response.read()
        if response.status == 206:
            assert response.getheader("Content-Range") == f"bytes {start}-{end}/{size}"
            assert len(body) == end - start + 1
        return response.status, response.getheader("ETag"), body
    finally:
        conn.close()


def score(data, directory):
    path = directory / "test.safetensors"
    path.write_bytes(data)
    weights = load_file(path)["w"]
    x = np.ones(2, dtype=np.float32)
    y = float(weights @ x)
    print(f"  {len(data)} bytes  sha256={sha(data)[:12]}  w={weights.tolist()}  y={y}")
    return y


def trial(port, directory, name, path, latest, condition, expected):
    (directory / "latest").write_text("A")
    first, tag, prefix = get(port, path, 0, split - 1)
    assert first == 206 and tag == '"A"'
    (directory / "latest").write_text(latest)
    code, tag2, tail = get(port, path, split, size - 1, condition, tag)
    print(f"{name}: {first} {tag} + {code} {tag2 or '-'} ({len(tail)} bytes)")
    assert code == expected
    if code == 412:
        print("  version changed, no file assembled")
    elif code == 200:
        # Inspect the complete replacement independently. Do not append to A.
        assert tag2 == '"B"' and tail == files["B"]
        value = score(tail, directory)
        assert value == 10
    elif code == 206:
        if condition:
            assert tag2 == tag
        # In the unsafe trial this deliberately ignores the changed ETag.
        combined = prefix + tail
        if tag != tag2:
            assert sha(combined) not in {sha(f) for f in files.values()}
            value = score(combined, directory)
            assert value == 2
        else:
            assert combined == files["A"]
            value = score(combined, directory)
            assert value == 10
    else:
        raise RuntimeError(f"unexpected response {code}")


def main():
    print("header:", header_size, json.loads(files["A"][8:data_start]))
    print("ranges:", (0, split - 1), (split, size - 1))
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        for version, raw in files.items():
            (directory / f"{version}.safetensors").write_bytes(raw)
            print(version)
            value = score(raw, directory)
            assert value == 10
        source = Path(__file__).resolve().with_name("model-range-server.go")
        binary = directory / "origin"
        subprocess.run(["go", "build", "-o", str(binary), str(source)], cwd=directory, check=True)
        server = subprocess.Popen([str(binary)], cwd=directory, stdout=subprocess.PIPE, text=True)
        try:
            port = int(server.stdout.readline())
            trial(port, directory, "stable", current, "A", None, 206)
            trial(port, directory, "unsafe", current, "B", None, 206)
            trial(port, directory, "match-A", current, "A", "If-Match", 206)
            trial(port, directory, "match-B", current, "B", "If-Match", 412)
            trial(port, directory, "if-range", current, "B", "If-Range", 200)
            trial(port, directory, "pinned", pinned, "B", None, 206)
        finally:
            server.terminate()
            server.wait(timeout=5)
            server.stdout.close()


if __name__ == "__main__":
    main()
