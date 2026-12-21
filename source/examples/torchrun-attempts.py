"""One host, two torchrun workers. Tested with Python 3.12 and PyTorch 2.8.0.

Run: python torchrun-attempts.py
Creates a new directory under the current working directory. No GPUs required.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

BAD = 'shard-037.jsonl line 2: missing text'
CASES = [
    # mode, restart budget, expected launcher code, number of attempts, JSON files
    ("plain", 0, 1, 1, 0),
    ("record", 0, 1, 1, 1),
    ("repair", 1, 0, 2, 1),
    ("repeat", 1, 1, 2, 2),
    ("exit17", 0, 1, 1, 0),
]


def worker(mode, folder):
    rank = int(os.environ["LOCAL_RANK"])
    attempt = int(os.environ["TORCHELASTIC_RESTART_COUNT"])
    print(f"attempt={attempt} local_rank={rank} start", flush=True)
    marker = folder / f"rank0-ready-{attempt}"
    if rank == 0:
        print("rank 0 finished its input check", flush=True)
        marker.touch()
        return
    # Wait until rank 0 has reported. No distributed collective is involved.
    deadline = time.monotonic() + 60
    while not marker.exists():
        if time.monotonic() >= deadline:
            raise TimeoutError("rank 0 did not report")
        time.sleep(0.05)
    if mode == "exit17":
        raise SystemExit(17)
    # Only the repair case switches to a valid input on the second attempt.
    version = "fixed" if mode == "repair" and attempt == 1 else "broken"
    path = folder / version / "shard-037.jsonl"
    print(f"input={version}/{path.name}", flush=True)
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if "text" not in json.loads(line):
            raise ValueError(f"{path.name} line {number}: missing text")
    print("rank 1 accepted both records", flush=True)


def run_case(root, mode, budget, code, rounds, count):
    folder = root / mode
    for version, second in [("broken", {"id": 2}), ("fixed", {"id": 2, "text": "B"})]:
        sub = folder / version
        sub.mkdir(parents=True)
        (sub / "shard-037.jsonl").write_text(
            '{"id": 1, "text": "A"}\n' + json.dumps(second) + "\n", encoding="utf-8")
    # Port 0 is only for this single-node launcher test. The workers never
    # initialize a process group or connect back to the store.
    cmd = [sys.executable, "-m", "torch.distributed.run",
           "--nnodes=1", "--nproc-per-node=2", "--rdzv-backend=static",
           "--master-addr=127.0.0.1", "--master-port=0", f"--rdzv-id={mode}",
           f"--max-restarts={budget}", "--log-dir", str(folder / "logs"),
           "--redirects=3", str(Path(__file__).resolve()), "--worker", mode, str(folder)]
    with (folder / "launcher.log").open("w") as out:
        result = subprocess.run(cmd, stdout=out, stderr=subprocess.STDOUT,
                                env=dict(os.environ, OMP_NUM_THREADS="1"))
    log = (folder / "launcher.log").read_text(errors="replace")
    attempts = sorted((folder / "logs").glob("*/attempt_*"))
    assert result.returncode == code and len(attempts) == rounds, folder
    files = sorted(folder.rglob("error.json"))
    assert len(files) == count, folder
    for i, attempt in enumerate(attempts):
        for rank in range(2):
            output = (attempt / str(rank) / "stdout.log").read_text()
            assert f"attempt={i} local_rank={rank} start" in output
        failed = not (mode == "repair" and i == 1)
        stderr = (attempt / "1/stderr.log").read_text()
        assert (BAD in stderr) == (failed and mode != "exit17")
        report = attempt / "1/error.json"
        assert report.exists() == (failed and mode not in ("plain", "exit17"))
        if report.exists():
            info = json.loads(report.read_text())["message"]
            assert info["message"] == f"ValueError: {BAD}"
            assert BAD in info["extraInfo"]["py_callstack"]
    assert ("ChildFailedError:" in log) == (code != 0)
    if mode == "exit17":
        assert "exitcode: 17" in log or "exitcode  : 17" in log
    if mode in ("record", "repeat"):
        assert f"attempt_{rounds - 1}{os.sep}1{os.sep}error.json" in log
    if mode in ("plain", "record"):
        assert (BAD in log) == (mode == "record")
    print(f"{mode:7s} launcher={code} attempts={rounds} error.json={count}", flush=True)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--worker"]:
        from torch.distributed.elastic.multiprocessing.errors import record
        entry = worker if sys.argv[2] == "plain" else record(worker)
        entry(sys.argv[2], Path(sys.argv[3]))
    else:
        root = Path(tempfile.mkdtemp(prefix="torchrun-lab-", dir=".")).resolve()
        print("Logs:", root, flush=True)
        for case in CASES:
            run_case(root, *case)
