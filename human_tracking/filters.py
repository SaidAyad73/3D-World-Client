"""Temporal smoothing for landmarks (One Euro Filter)."""
import math


class OneEuroFilter:
    """Adaptive low-pass filter that smooths a scalar signal over time.

    Uses a lower cutoff frequency when the signal is slow or still to reduce
    jitter, and raises the cutoff proportionally to speed to reduce lag.

    Attributes:
        min_cutoff (float): Minimum cutoff frequency in Hz when stationary.
        beta (float): Speed coefficient controlling responsiveness to fast motion.
        d_cutoff (float): Cutoff frequency in Hz for the derivative filter.
    """

    def __init__(self, min_cutoff=1.0, beta=5.0, d_cutoff=1.0):
        """Initialize filter parameters and reset internal state.

        Args:
            min_cutoff: Minimum cutoff frequency in Hz (lower = smoother when
                still). Defaults to 1.0.
            beta: Speed coefficient (higher = less lag during fast movement).
                Defaults to 5.0.
            d_cutoff: Derivative smoothing cutoff frequency in Hz. Defaults to 1.0.
        """
        self.min_cutoff = min_cutoff
        self.beta = beta
        self.d_cutoff = d_cutoff
        self.reset()

    def reset(self):
        """Clear the stored filtered value, derivative estimate, and timestamp."""
        self._x = None
        self._dx = 0.0
        self._t = None

    @staticmethod
    def _alpha(cutoff, dt):
        """Compute the exponential smoothing factor for a cutoff and time step.

        Args:
            cutoff: Filter cutoff frequency in Hz.
            dt: Elapsed time since the previous sample in seconds.

        Returns:
            float: Smoothing factor in ``(0.0, 1.0)``.
        """
        tau = 1.0 / (2.0 * math.pi * cutoff)
        return 1.0 / (1.0 + tau / dt)

    def __call__(self, x, t):
        """Filter a new scalar sample at timestamp ``t``.

        On the first call, initializes the filter state and returns ``x``
        unchanged. If ``t`` does not advance (``dt <= 0``), returns the
        previous filtered value without updating state.

        Args:
            x: New scalar measurement.
            t: Monotonically increasing timestamp in seconds.

        Returns:
            float: Smoothed value.
        """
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
    """Smooths a fixed-length sequence of 3D landmark points.

    Maintains three independent ``OneEuroFilter`` instances (for ``x``, ``y``,
    and ``z``) per landmark index.
    """

    def __init__(self, n_points, **filter_kwargs):
        """Create per-coordinate filters for ``n_points`` landmarks.

        Args:
            n_points: Number of 3D landmarks to smooth per frame.
            **filter_kwargs: Keyword arguments forwarded to each
                ``OneEuroFilter`` instance (e.g., ``min_cutoff``, ``beta``,
                ``d_cutoff``).
        """
        self._filters = [[OneEuroFilter(**filter_kwargs) for _ in range(3)]
                         for _ in range(n_points)]

    def reset(self):
        """Reset all coordinate filters across every landmark."""
        for fs in self._filters:
            for f in fs:
                f.reset()

    def __call__(self, points, t):
        """Smooth a sequence of ``(x, y, z)`` landmark tuples at timestamp ``t``.

        Args:
            points: Iterable of ``(x, y, z)`` landmark coordinate tuples.
            t: Monotonically increasing timestamp in seconds.

        Returns:
            list[tuple[float, float, float]]: Smoothed ``(x, y, z)`` tuples.
        """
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