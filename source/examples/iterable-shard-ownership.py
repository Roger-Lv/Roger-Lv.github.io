"""Run on one machine: python iterable-shard-ownership.py (PyTorch 2.8.0)."""
from collections import Counter, defaultdict
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import torch
from torch.multiprocessing import spawn
from torch.utils.data import DataLoader, IterableDataset, get_worker_info


class Shards(IterableDataset):
    def __init__(self, files, rank, ranks, split_workers):
        self.files = files
        self.rank = rank
        self.ranks = ranks
        self.split_workers = split_workers

    def __iter__(self):
        files = self.files[self.rank::self.ranks]
        info = get_worker_info()
        worker = info.id if info else 0
        if self.split_workers and info:
            files = files[worker::info.num_workers]
        for path in files:
            with path.open() as stream:
                for line in stream:
                    yield self.rank, worker, int(line)


CASES = [('single', 0, False), ('rank_only', 2, False), ('rank_and_worker', 2, True)]


def run_rank(rank, root, ranks):
    root = Path(root)
    files = sorted(root.glob('shard-*.txt'))
    results = {}
    for name, workers, split_workers in CASES:
        dataset = Shards(files, rank, ranks, split_workers)
        loader = DataLoader(dataset, batch_size=None, num_workers=workers)
        results[name] = list(loader)
    (root / f'rank-{rank}.json').write_text(json.dumps(results))


def main():
    ranks = 2
    print('PyTorch', torch.__version__)
    with TemporaryDirectory() as directory:
        root = Path(directory)
        for sample_id in range(8):
            (root / f'shard-{sample_id:02d}.txt').write_text(f'{sample_id}\n')
        spawn(run_rank, args=(directory, ranks), nprocs=ranks, join=True)
        reports = [json.loads((root / f'rank-{r}.json').read_text()) for r in range(ranks)]

    for name, _, _ in CASES:
        owners = defaultdict(list)
        counts = Counter()
        for report in reports:
            for rank, worker, sample in report[name]:
                owners[(rank, worker)].append(sample)
                counts[sample] += 1
        copies = 2 if name == 'rank_only' else 1
        assert counts == Counter({i: copies for i in range(8)})
        print(f'{name}: records={sum(counts.values())}, unique={len(counts)}, copies_per_id={copies}')
        for key, ids in sorted(owners.items()):
            print(f'  rank={key[0]} reader={key[1]} ids={sorted(ids)}')


if __name__ == '__main__':
    main()
