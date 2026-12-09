"""Single-host CPU experiment, tested with dlrover 0.6.1 and torch 2.8.0."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


private_value = 7


def inspect_memory(name, result):
    from multiprocessing.shared_memory import SharedMemory
    global private_value
    view = SharedMemory(name=name)
    try:
        initial = private_value
        private_value = 123
        view.buf[0] += 1
        result.send((initial, private_value))
    finally:
        result.close()
        view.close()


def memory_case(method):
    from multiprocessing import get_context
    from multiprocessing.shared_memory import SharedMemory
    global private_value
    private_value = 99
    ctx = get_context(method)
    read_end, write_end = ctx.Pipe(duplex=False)
    segment = SharedMemory(create=True, size=1)
    child = ctx.Process(target=inspect_memory, args=(segment.name, write_end))
    try:
        segment.buf[0] = 17
        child.start()
        write_end.close()
        child.join(30)
        assert child.exitcode == 0
        initial, changed = read_end.recv()
        assert (initial, changed) == ((99 if method == "fork" else 7), 123)
        assert (private_value, segment.buf[0]) == (99, 18)
        print(method, f"child={initial}->123 parent=99 shared=17->18", flush=True)
    finally:
        if child.is_alive():
            child.terminate()
            child.join()
        read_end.close()
        write_end.close()
        segment.close()
        segment.unlink()


def wait_for(path, timeout=60):
    deadline = time.monotonic() + timeout
    while not path.exists():
        if time.monotonic() >= deadline:
            raise TimeoutError(str(path))
        time.sleep(0.03)


def rank_task(rank, directory):
    root = Path(directory)
    (root / f"ready-{rank}").write_text(str(os.getpid()))
    wait_for(root / "release")
    if rank == 1:
        sys.exit(17)
    while True:
        time.sleep(1)


def process_case(directory, external):
    from torch.distributed.elastic.multiprocessing import DefaultLogsSpecs, start_processes

    directory.mkdir()
    entry = sys.executable if external else rank_task
    args = {}
    for rank in range(2):
        args[rank] = (str(Path(__file__).resolve()), "rank", str(rank), str(directory)) if external else (rank, str(directory))
    ctx = start_processes(name="process-lab", entrypoint=entry, args=args,
                          envs={0: {}, 1: {}}, logs_specs=DefaultLogsSpecs(log_dir=str(directory)),
                          start_method="spawn")
    try:
        for rank in range(2):
            wait_for(directory / f"ready-{rank}")
        pids = ctx.pids()
        assert len(set(pids.values())) == 2
        assert all(int((directory / f"ready-{i}").read_text()) == pid for i, pid in pids.items())
        assert ctx.wait(timeout=0) is None
        (directory / "release").touch()
        result = ctx.wait(timeout=60, period=0.1)
        assert result is not None
        failures = {rank: item.exitcode for rank, item in result.failures.items()}
        assert failures == {1: 17}, failures
        for pid in pids.values():
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                continue
            raise AssertionError(f"worker {pid} still present")
        print(type(ctx).__name__, "ranks=2 wait_before=None failures=", failures, "remaining=0", flush=True)
    finally:
        ctx.close()


def checkpoint_module(directory):
    from dlrover.python.common import multi_process
    multi_process.SOCKET_TMP_DIR = str(directory / "sock")
    from dlrover.python.elastic_agent.torch import ckpt_saver
    return ckpt_saver


def write_snapshot(directory, interrupt):
    import torch
    saver = checkpoint_module(directory)
    client = saver.SharedMemoryHandler(0, host=False)
    state = {saver.DLROVER_CKPT_CONFIG_KEY: saver.CheckpointConfig(step=42),
             "weights": torch.tensor([1., 2., 3., 4.], dtype=torch.float32),
             "updates": torch.tensor([42], dtype=torch.int64)}
    if interrupt:
        # Stop at a deterministic boundary immediately after the first tensor copy.
        original = saver._write_shared_memory

        def copy_then_exit(value, meta, buffer):
            original(value, meta, buffer)
            os._exit(17)

        saver._write_shared_memory = copy_then_exit
    client.save_state_dict(state)
    os._exit(17)


def snapshot_case(directory, interrupt):
    directory.mkdir()
    os.environ["TORCHELASTIC_RUN_ID"] = directory.parent.name + ("a" if interrupt else "b")
    saver = checkpoint_module(directory)
    host = saver.SharedMemoryHandler(0, host=True)
    try:
        run = subprocess.run([sys.executable, __file__, "writer", str(directory), str(int(interrupt))], timeout=60)
        assert run.returncode == 17, run.returncode
        metadata = host.metadata.get()
        writing = metadata[saver.DLROVER_CKPT_CONFIG_KEY].writing_shm
        assert writing == interrupt
        state = host.load_state_dict()
        if interrupt:
            assert state == {}
            print("after first tensor: exit=17 writing_shm=True state={}", flush=True)
        else:
            weights, updates = state["weights"].tolist(), state["updates"].tolist()
            assert weights == [1., 2., 3., 4.] and updates == [42]
            layout = [(metadata[k].offset, metadata[k].numel) for k in ("weights", "updates")]
            assert layout == [(0, 4), (16, 1)]
            assert state[saver.DLROVER_CKPT_CONFIG_KEY].step == 42
            print("after save: exit=17 writing_shm=False step=42", weights, updates, "offsets=0,16", flush=True)
        del state
    finally:
        host.unlink()
        host.close()


def main():
    if len(sys.argv) > 1:
        if sys.argv[1] == "rank":
            rank_task(int(sys.argv[2]), sys.argv[3])
        elif sys.argv[1] == "writer":
            write_snapshot(Path(sys.argv[2]), bool(int(sys.argv[3])))
        return
    # Run fork only in this fresh interpreter, before importing torch or starting threads.
    for method in ("fork", "spawn"):
        memory_case(method)
    with tempfile.TemporaryDirectory(prefix="dlp", dir="/tmp") as tmp:
        directory = Path(tmp)
        for external in (False, True):
            process_case(directory / ("external" if external else "callable"), external)
        for interrupt in (False, True):
            snapshot_case(directory / ("partial" if interrupt else "complete"), interrupt)


if __name__ == "__main__":
    main()
