"""Temporal smoothing for landmarks (One Euro Filter)."""
import math


class OneEuroFilter:
    """Smooths one number over time.
    min_cutoff: lower = smoother when still (less jitter).
    beta:       higher = less lag when moving fast.
    """

    def __init__(self, min_cutoff=1.0, beta=5.0, d_cutoff=1.0):
        self.min_cutoff = min_cutoff
        self.beta = beta
        self.d_cutoff = d_cutoff
        self.reset()

    def reset(self):
        """Clear stored filter state and timestamp."""
        self._x = None
        self._dx = 0.0
        self._t = None

    @staticmethod
    def _alpha(cutoff, dt):
        """Compute the exponential smoothing factor for cutoff frequency and step size."""
        tau = 1.0 / (2.0 * math.pi * cutoff)
        return 1.0 / (1.0 + tau / dt)

    def __call__(self, x, t):
        """x: new value, t: time in seconds (must increase)."""
        if self._t is None:
            self._x, self._dx, self._t = x, 0.0, t
            return x
        dt = t - self._t
        if dt <= 0:
            return self._x
        dx = (x - self._x) / dt
        self._dx += self._alpha(self.d_cutoff, dt) * (dx - self._dx)
        cutoff = self.min_cutoff + self.beta * abs(self._dx)
        self._x += self._alpha(cutoff, dt) * (x - self._x)
        self._t = t
        return self._x


class LandmarkSmoother:
    """Smooths a list of (x, y, z) points, one filter per coordinate."""

    def __init__(self, n_points, **filter_kwargs):
        self._filters = [[OneEuroFilter(**filter_kwargs) for _ in range(3)]
                         for _ in range(n_points)]

    def reset(self):
        """Reset all per-point coordinate filters."""
        for fs in self._filters:
            for f in fs:
                f.reset()

    def __call__(self, points, t):
        """Filter each (x, y, z) point at timestamp `t` (seconds)."""
        return [tuple(f(v, t) for f, v in zip(fs, p))
                for fs, p in zip(self._filters, points)]


if __name__ == "__main__":
    # Self-test: a still point with noise, 30 fps for 10 seconds.
    import numpy as np
    rng = np.random.default_rng(0)
    raw = 0.5 + rng.normal(0, 0.01, 300)
    f = OneEuroFilter()
    smooth = np.array([f(x, i / 30) for i, x in enumerate(raw)])
    print(f"jitter (std) before: {raw.std():.5f}")
    print(f"jitter (std) after : {smooth.std():.5f}")