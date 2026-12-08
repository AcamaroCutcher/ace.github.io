"""
mock_minimal.py: the MOCK algorithm (Rielly et al., TMLR 2025, arXiv:2306.10189) in about 60 lines of NumPy.

Written for the study page acamaro.com/projects/paper-reviews/mock/ as a readable companion to the authors'
code. It follows Algorithms 1 and 2 of the paper with an I-separable kernel K(x, y) = k(x, y) I:

    1. reshape every trajectory into N two-point segments (z0_i -> z1_i over a time step T_i)
    2. build the N x N matrix  G_ij = T_i T_j / 4 * [k(z0_i,z0_j) + k(z0_i,z1_j) + k(z1_i,z0_j) + k(z1_i,z1_j)]
    3. solve (G + lambda N I) alpha = delta, where delta_i = z1_i - z0_i      (alpha is N x d)
    4. the learned vector field is  f(y) = sum_i T_i / 2 * [k(y, z0_i) + k(y, z1_i)] alpha_i

Run it:  python3 mock_minimal.py      (needs numpy and scipy)
"""
import numpy as np
from scipy.integrate import solve_ivp
from scipy.linalg import cho_factor, cho_solve


# ---------- scalar kernels (paper, appendix C.2) ----------
def sqdist(A, B):
    """Matrix of squared distances between the rows of A (n x d) and B (m x d)."""
    return np.maximum((A * A).sum(1)[:, None] + (B * B).sum(1)[None, :] - 2.0 * A @ B.T, 0.0)

def gaussian(A, B, sigma):
    return np.exp(-sqdist(A, B) / (2.0 * sigma ** 2))

def laplace(A, B, sigma):
    return np.exp(-np.sqrt(sqdist(A, B)) / sigma)


# ---------- Algorithm 1: learning ----------
def segments(trajs):
    """trajs: list of (times (m,), states (m, d)). Returns z0 (N, d), z1 (N, d), T (N,)."""
    z0 = np.vstack([x[:-1] for _, x in trajs])
    z1 = np.vstack([x[1:] for _, x in trajs])
    T = np.hstack([np.diff(t) for t, _ in trajs])
    return z0, z1, T

def mock_fit(trajs, kernel, sigma, lam):
    z0, z1, T = segments(trajs)
    N = len(T)
    k = lambda A, B: kernel(A, B, sigma)
    # double trapezoid rule for the double integral (paper eq. 27)
    G = (k(z0, z0) + k(z0, z1) + k(z1, z0) + k(z1, z1)) * np.outer(T, T) / 4.0
    G[np.diag_indices(N)] += lam * N          # (M + lambda N I), paper eq. 24
    delta = z1 - z0                           # right-hand side: N x d, one column per state dimension
    alpha = cho_solve(cho_factor(G), delta)   # ONE factorization shared by all d columns
    return dict(z0=z0, z1=z1, T=T, alpha=alpha, k=k)

def mock_field(model, Y):
    """Learned vector field at the rows of Y (paper eq. 22 with the single trapezoid rule, eq. 26)."""
    m = model
    W = (m["k"](Y, m["z0"]) + m["k"](Y, m["z1"])) * m["T"] / 2.0
    return W @ m["alpha"]


# ---------- Algorithm 2: inference ----------
def mock_predict(model, x0, times):
    f = lambda t, y: mock_field(model, y[None, :])[0]
    sol = solve_ivp(f, (times[0], times[-1]), x0, t_eval=times, method="LSODA", rtol=1e-6, atol=1e-8)
    return sol.y.T


# ---------- error of paper eq. 28 ----------
def err(times, y, yhat):
    return np.sqrt(np.sum(np.diff(times) * np.sum((y[1:] - yhat[1:]) ** 2, axis=1)))


# ---------- demo: Van der Pol oscillator ----------
if __name__ == "__main__":
    rng = np.random.default_rng(0)
    vdp = lambda t, x: [x[1], (1.0 - x[0] ** 2) * x[1] - x[0]]
    times = np.linspace(0.0, 6.0, 31)                     # 31 snapshots, dt = 0.2

    def simulate(n, noise):
        out = []
        for _ in range(n):
            x0 = rng.uniform([-3, -3], [3, 3])
            x = solve_ivp(vdp, (0, 6), x0, t_eval=times, rtol=1e-9, atol=1e-9).y.T
            out.append((times, x + noise * rng.standard_normal(x.shape)))
        return out

    train = simulate(20, noise=0.02)
    test = simulate(5, noise=0.0)

    for name, kern, sigma, lam in [("Gaussian", gaussian, 1.0, 1e-7), ("Laplace", laplace, 4.0, 1e-7)]:
        model = mock_fit(train, kern, sigma, lam)
        e = np.mean([err(t, x, mock_predict(model, x[0], t)) for t, x in test])
        null = np.mean([err(t, x, np.repeat(x[:1], len(t), 0)) for t, x in test])
        grid = rng.uniform(-2, 2, size=(400, 2))
        truth = np.array([vdp(0, g) for g in grid])
        rel = np.linalg.norm(mock_field(model, grid) - truth) / np.linalg.norm(truth)
        print(f"{name:8s} N={len(model['T'])}  test Err={e:.3f}  (null model {null:.3f})  "
              f"relative field error on [-2,2]^2 = {rel:.3f}")
