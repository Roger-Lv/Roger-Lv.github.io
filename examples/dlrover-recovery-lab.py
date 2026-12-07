"""CPU lab for DLRover 0.6.1. Run in a fresh virtual environment."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


def rendezvous():
    from dlrover.python.master.elastic_training.rdzv_manager import (
        ElasticTrainingRendezvousManager,
    )

    for minimum, expected in [(2, ()), (1, (0,))]:
        manager = ElasticTrainingRendezvousManager()
        manager.update_rdzv_params(minimum, 2, 0, 1)
        manager.join_rendezvous(0, 0, 2)
        _, _, members = manager.get_comm_world(0)
        assert tuple(members) == expected
        print(f"min={minimum}, only node 0 joined: {list(members)}", flush=True)
        if minimum == 2:
            manager.join_rendezvous(2, 1, 2)
            _, _, members = manager.get_comm_world(0)
            assert [(m.node_id, m.process_num) for m in members.values()] == [(0, 2), (2, 2)]
            print("replacement joined: node IDs [0, 2], training processes 2 + 2", flush=True)


def trainer():
    import torch
    model = torch.nn.Linear(1, 1, bias=False)
    with torch.no_grad():
        model.weight.fill_(0.25)
    return model, torch.optim.SGD(model.parameters(), lr=0.02, momentum=0.9)


def update(model, optimizer, sample):
    import torch
    target = (sample * 7 % 13) / 10
    optimizer.zero_grad()
    loss = (model(torch.ones(1, 1)) - target).square().sum()
    loss.backward()
    optimizer.step()


def await_commit(directory, step):
    tracker = directory / "dlrover_latest.txt"
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if tracker.exists() and tracker.read_text().strip() == str(step):
            return
        time.sleep(0.05)
    raise TimeoutError(f"step {step} was not committed")


def worker(action, directory):
    import torch
    from dlrover.trainer.torch.flash_checkpoint.checkpointer import StorageType
    from dlrover.trainer.torch.flash_checkpoint.ddp import DdpCheckpointer

    ckpt = DdpCheckpointer(str(directory), replica_count=0)
    model, opt = trainer()
    if action == "write":
        for step in range(1, 109):
            update(model, opt, step)
            if step in (100, 105):
                state = dict(step=step, cursor=step, model=model.state_dict(), optimizer=opt.state_dict())
                storage = StorageType.DISK if step == 100 else StorageType.MEMORY
                ckpt.save_checkpoint(step, state, storage_type=storage)
                if step == 100:
                    await_commit(directory, step)
        print("writer exits at step 108; storage tracker = 100", flush=True)
        sys.exit(17)

    saved = ckpt.load_checkpoint()
    expected = int(action)
    assert saved["cursor"] == saved["step"] == expected
    model.load_state_dict(saved["model"])
    weights_only, fresh_opt = trainer()
    weights_only.load_state_dict(saved["model"])
    update(weights_only, fresh_opt, saved["cursor"] + 1)
    opt.load_state_dict(saved["optimizer"])
    update(model, opt, saved["cursor"] + 1)
    ref_model, ref_opt = trainer()
    for step in range(1, expected + 2):
        update(ref_model, ref_opt, step)
    assert torch.equal(model.weight, ref_model.weight)
    assert torch.equal(opt.state[model.weight]["momentum_buffer"],
                       ref_opt.state[ref_model.weight]["momentum_buffer"])
    assert not torch.equal(weights_only.weight, ref_model.weight)
    print(f"restored {expected}; step {expected + 1} matches uninterrupted training", flush=True)


def host(mode, directory):
    from dlrover.python.elastic_agent.torch.ckpt_saver import AsyncCheckpointSaver

    AsyncCheckpointSaver.start_async_saving_ckpt()
    try:
        actions = [("write", 17), ("105", 0)] if mode == "warm" else [("100", 0)]
        for action, expected_code in actions:
            result = subprocess.run([sys.executable, __file__, action, str(directory)], timeout=75)
            if result.returncode != expected_code:
                raise RuntimeError(f"{action} returned {result.returncode}")
    finally:
        saver = AsyncCheckpointSaver.get_ckpt_saver()
        if saver:
            saver.close()


def main():
    if len(sys.argv) == 3:
        from dlrover.python.common import multi_process
        action, directory = sys.argv[1], Path(sys.argv[2])
        # Keep this experiment's Unix sockets separate from other local jobs.
        multi_process.SOCKET_TMP_DIR = str(directory.parent / "sock")
        if action in ("warm", "cold"):
            host(action, directory)
        else:
            worker(action, directory)
        return

    rendezvous()
    with tempfile.TemporaryDirectory(prefix="dlr-", dir="/tmp") as tmp:
        directory = Path(tmp) / "ckpt"
        directory.mkdir()
        for mode in ("warm", "cold"):
            env = dict(os.environ, ROLE_NAME="dlrover-trainer", LOCAL_RANK="0",
                       TORCHELASTIC_RUN_ID=Path(tmp).name + mode)
            subprocess.run([sys.executable, __file__, mode, str(directory)],
                           env=env, check=True, timeout=180)


if __name__ == "__main__":
    main()
