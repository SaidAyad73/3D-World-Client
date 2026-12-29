"""Transport-independent per-frame result (importable without MediaPipe)."""
from dataclasses import dataclass

@dataclass
class TrackingResult:
    """Per-frame tracking output independent of MediaPipe types.

    Attributes:
        timestamp_ms: Frame timestamp in milliseconds.
        pose: Smoothed normalized image-space pose landmarks, or ``None``.
        pose_world: Smoothed metric world-space pose landmarks, or ``None``.
        left_hand: Smoothed normalized left-hand landmarks, or ``None``.
        right_hand: Smoothed normalized right-hand landmarks, or ``None``.
        left_hand_world: Smoothed metric world-space left-hand landmarks, or ``None``.
        right_hand_world: Smoothed metric world-space right-hand landmarks, or ``None``.
        left_score: Handedness confidence score for the left hand.
        right_score: Handedness confidence score for the right hand.
        roi_enabled: Whether pose-guided hand ROI rescue is enabled.
        roi_attempts: Number of ROI rescue inferences run on this frame.
        roi_recoveries: Number of hands recovered via ROI rescue on this frame.
        roi_processing_ms: Elapsed ROI rescue processing time in milliseconds.
    """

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
