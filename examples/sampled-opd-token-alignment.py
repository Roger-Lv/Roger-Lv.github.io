"""Verify sampled-token OPD scoring with two tiny causal models (CPU, PyTorch)."""
import torch
from torch.nn import functional as F

TOKENS = "ABCDEF"
DTYPE = torch.float64


class TinyCausalLM:
    def __init__(self, seed):
        rng = torch.Generator().manual_seed(seed)
        self.embedding = torch.randn(6, 8, generator=rng, dtype=DTYPE)
        self.head = torch.randn(8, 6, generator=rng, dtype=DTYPE) / 8**0.5

    def log_probs(self, ids):
        hidden = self.embedding[ids][None, None, :, :]
        context = F.scaled_dot_product_attention(hidden, hidden, hidden, is_causal=True)
        return (context[0, 0] @ self.head).log_softmax(dim=-1)


@torch.no_grad()
def main():
    student, teacher = TinyCausalLM(11), TinyCausalLM(29)
    sample_rng = torch.Generator().manual_seed(7)
    prompt = [0, 1]
    ids = prompt.copy()
    rollout_scores = []
    for _ in range(3):
        log_p = student.log_probs(ids)[-1]
        token = torch.multinomial(log_p.exp(), 1, generator=sample_rng).item()
        rollout_scores.append(log_p[token])
        ids.append(token)

    # Row j predicts position j+1. The first target is at len(prompt).
    m = len(prompt)
    positions = torch.arange(m, len(ids))
    targets = torch.tensor(ids)[positions]
    full = teacher.log_probs(ids)
    parallel = full[positions - 1].gather(1, targets[:, None]).squeeze(1)
    sequential = torch.stack([teacher.log_probs(ids[:i])[-1, ids[i]]
                              for i in range(m, len(ids))])
    wrong = full[positions, targets]
    torch.testing.assert_close(parallel, sequential, atol=1e-12, rtol=0)
    assert (parallel - wrong).abs().max().item() > 1e-3

    print(f"PyTorch {torch.__version__}, prompt={''.join(TOKENS[i] for i in prompt)}")
    print("token  row  rollout     teacher(full)  teacher(prefix)  wrong row   gap")
    for j, pos in enumerate(positions.tolist()):
        print(f"{TOKENS[ids[pos]]:5} {pos-1:4}  {rollout_scores[j]:+.6f}   "
              f"{parallel[j]:+.6f}      {sequential[j]:+.6f}        "
              f"{wrong[j]:+.6f}   {parallel[j]-rollout_scores[j]:+.6f}")
    print(f"max absolute difference: {(parallel-sequential).abs().max().item():.3e}")


if __name__ == "__main__":
    main()
