"""Run on a single macOS/Linux host with PyTorch 2.8.0, Gloo and lsof."""
import json
import os
import socket
import subprocess
import sys
from datetime import timedelta

import torch
import torch.distributed as dist
import torch.multiprocessing as mp


def established_ports():
    output = subprocess.check_output(
        ["lsof", "-nP", "-a", "-p", str(os.getpid()), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"],
        text=True,
    )
    pairs = set()
    for line in output.splitlines():
        if line.startswith("n") and "->" in line:
            local, remote = line[1:].split("->", 1)
            pairs.add((int(local.rsplit(":", 1)[1]), int(remote.rsplit(":", 1)[1])))
    return pairs


def worker(rank, port, iface, broken):
    timeout = timedelta(seconds=8)
    os.environ["GLOO_SOCKET_IFNAME"] = "no_gloo_iface" if broken and rank == 1 else iface
    client = dist.TCPStore("127.0.0.1", port, None, False, timedelta(seconds=25))
    store = dist.PrefixStore("broken" if broken else "healthy", client)
    peer = 1 - rank
    store.set(f"ready/{rank}", str(rank))
    assert store.get(f"ready/{peer}").decode() == str(peer)

    before = established_ports()
    assert any(remote == port for _, remote in before)
    print(f"rank {rank}: read peer key via store port {port}", flush=True)
    try:
        dist.init_process_group("gloo", store=store, rank=rank, world_size=2, timeout=timeout)
    except RuntimeError as exc:
        if not broken:
            raise
        print(f"rank {rank}: group setup failed: {str(exc).splitlines()[0]}", flush=True)
        # Both processes report the error while the independent store is still alive.
        store.set(f"failed/{rank}", "yes")
        return

    try:
        if broken:
            raise AssertionError("Expected group setup to fail")
        value = torch.tensor(rank + 1)
        dist.all_reduce(value)
        assert value.item() == 3
        after = established_ports()
        extra = sorted((a, b) for a, b in after - before if port not in (a, b))
        store.set(f"ports/{rank}", json.dumps(extra))
        other = json.loads(store.get(f"ports/{peer}"))
        direct = [(a, b) for a, b in extra if [b, a] in other]
        assert direct, (extra, other)
        print(f"rank {rank}: sum={value.item()}, peer TCP endpoints={direct}", flush=True)
    finally:
        dist.destroy_process_group()


if __name__ == "__main__":
    interface = "lo0" if sys.platform == "darwin" else "lo"
    names = dict(socket.if_nameindex()).values()
    assert interface in names and "no_gloo_iface" not in names
    print("PyTorch", torch.__version__, "loopback", interface, flush=True)
    server = dist.TCPStore("127.0.0.1", 0, None, True, timedelta(seconds=20))
    for broken in (False, True):
        print("case:", "rank 1 has an invalid interface" if broken else "healthy", flush=True)
        mp.spawn(worker, args=(server.port, interface, broken), nprocs=2)
        if broken:
            failures = dist.PrefixStore("broken", server)
            assert failures.check(["failed/0", "failed/1"])
