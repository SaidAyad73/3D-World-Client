"""Transport-independent per-frame result (importable without MediaPipe)."""
from dataclasses import dataclass

@dataclass
class TrackingResult:
    """Per-frame pose and hand landmarks, scores, and optional ROI rescue counters."""

    timestamp_ms: int
    pose: list = None
    pose_world: list = None
    left_hand: list = None
    right_hand: list = None
    left_hand_world: list = None
    right_hand_world: list = None
    left_score: float = 0.0
    right_score: float = 0.0
    roi_enabled: bool = False
    roi_attempts: int = 0
    roi_recoveries: int = 0
    roi_processing_ms: float = 0.0
