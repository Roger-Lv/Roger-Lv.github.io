"""Reproduce the two-direction experiment. Requires Python 3 and PyTorch."""
import torch

DTYPE = torch.float64
EPS = 1e-7


def ns_step(x, coefficients):
    a, b, c = coefficients
    gram = x @ x.T
    return a * x + (b * gram + c * (gram @ gram)) @ x


def lengths(x):
    # Column j is the image of basis vector j. Keep the original axis order.
    return x[:, 0].norm().item(), x[:, 1].norm().item()


def main():
    m = torch.tensor([[0, -1], [3, 0]], dtype=DTYPE)
    u, singular, vh = torch.linalg.svd(m, full_matrices=False)
    q = u @ vh  # Full rank in this experiment.
    torch.testing.assert_close(singular, torch.tensor([3, 1], dtype=DTYPE))
    torch.testing.assert_close(q, torch.tensor([[0, -1], [1, 0]], dtype=DTYPE))

    simple = m / torch.linalg.matrix_norm(m, ord=2)
    for name, direction in [('scalar rescale', simple), ('polar factor', q)]:
        assert abs(torch.linalg.matrix_norm(direction, ord=2).item() - 1) < 1e-12
        print(f'{name:15s} first-order change: {(-m * direction).sum().item():.6f}')

    cubic = (1.5, -0.5, 0.0)
    quintic = (3.4445, -4.7750, 2.0315)
    x = m / (m.norm() + EPS)
    y = x.clone()
    print('step     cubic e1/e2      quintic e1/e2')
    for k in range(6):
        print(f'{k:>4}   {lengths(x)[0]:.6f} {lengths(x)[1]:.6f}'
              f'   {lengths(y)[0]:.6f} {lengths(y)[1]:.6f}')
        if k < 5:
            x = ns_step(x, cubic)
            y = ns_step(y, quintic)

    zero_direction = torch.tensor([[0, 0], [3, 0]], dtype=DTYPE)
    z = zero_direction / (zero_direction.norm() + EPS)
    for _ in range(5):
        z = ns_step(z, quintic)
    assert torch.count_nonzero(z[:, 1]) == 0
    print('rank-one case, length along e2:', lengths(z)[1])


if __name__ == '__main__':
    main()
