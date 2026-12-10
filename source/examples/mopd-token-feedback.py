"""One sampled token, two possible teachers. PyTorch CPU; no model downloads."""
import math
import torch


def step(teacher_p):
    # Reset student for every teacher, using a binary vocabulary (A and B).
    logits = torch.zeros(2, dtype=torch.float64, requires_grad=True)
    log_pa = logits.log_softmax(dim=0)[0]
    rollout_log_pa = log_pa.detach().clone()
    gap = math.log(teacher_p) - rollout_log_pa.item()
    advantage = max(-0.5, min(0.5, gap))

    ratio = (log_pa - rollout_log_pa).exp()
    weight = ratio.detach().clamp(max=1.2)
    loss = -weight * advantage * log_pa
    loss.backward()
    with torch.no_grad():
        logits -= 0.2 * logits.grad
        new_p = logits.softmax(dim=0)[0].item()
    expected = 1 / (1 + math.exp(-0.2 * advantage))
    assert abs(new_p - expected) < 1e-12
    return gap, advantage, new_p


if __name__ == "__main__":
    print("PyTorch", torch.__version__)
    for p in (0.8, 0.2):
        gap, advantage, prob = step(p)
        print(f"teacher={p:.1f}  log_ratio={gap:+.6f}  "
              f"advantage={advantage:+.6f}  student_after={prob:.6f}")
