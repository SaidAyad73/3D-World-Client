"""Builds the messages defined in CONTRACT.md (v1.0).
All other modules must create messages ONLY through these functions."""

VERSION = "1.0"
ACTIONS = ("move", "grab", "release", "idle")
HANDS = (None, "left", "right")


def _clamp(v, lo=-1.0, hi=1.0):
    """Clamp a numeric value to the inclusive range ``[lo, hi]``.

    Args:
        v: Numeric value to clamp.
        lo: Inclusive lower bound. Defaults to -1.0.
        hi: Inclusive upper bound. Defaults to 1.0.

    Returns:
        float: ``float(v)`` clamped to ``[lo, hi]``.
    """
    return max(lo, min(hi, float(v)))


def control_event(timestamp_ms, action="idle", direction=(0.0, 0.0, 0.0),
                  hand=None, confidence=0.0, tracking_ok=True, grabbing=False, metrics=None):
    """Build a v1.0 control event message consumed by Member 6.

    Args:
        timestamp_ms: Frame timestamp in milliseconds (coerced to ``int``).
        action: Action name; must be one of ``ACTIONS`` (``"move"``, ``"grab"``,
            ``"release"``, or ``"idle"``). Defaults to ``"idle"``.
        direction: 3-tuple ``(x, y, z)`` movement direction. Each component is
            clamped to ``[-1.0, 1.0]``. Defaults to ``(0.0, 0.0, 0.0)``.
        hand: Active or transitioning hand; must be one of ``HANDS`` (``None``,
            ``"left"``, or ``"right"``). Defaults to ``None``.
        confidence: Confidence score clamped to ``[0.0, 1.0]``. Defaults to 0.0.
        tracking_ok: Whether body tracking is currently valid. Defaults to True.
        grabbing: Whether at least one hand is currently grabbing. Defaults to False.
        metrics: Optional telemetry dictionary attached under the ``"metrics"``
            key when not ``None``. Defaults to ``None``.

    Returns:
        dict: Contract v1.0 ``"control"`` message dictionary.

    Raises:
        ValueError: If ``action`` is not in ``ACTIONS`` or ``hand`` is not in ``HANDS``.
    """
    if action not in ACTIONS:
        raise ValueError(f"invalid action: {action}")
    if hand not in HANDS:
        raise ValueError(f"invalid hand: {hand}")
    x, y, z = (_clamp(v) for v in direction)
    message = {
        "version": VERSION,
        "type": "control",
        "timestamp": int(timestamp_ms),
        "action": action,
        "direction": {"x": x, "y": y, "z": z},
        "hand": hand,
        "confidence": _clamp(confidence, 0.0, 1.0),
        "tracking_ok": bool(tracking_ok),
        "grabbing": bool(grabbing),
    }
    if metrics is not None:
        message["metrics"] = metrics
    return message


def _pose_point(lm):
    """Serialize a pose landmark with optional visibility metadata.

    Args:
        lm: Landmark object exposing ``x``, ``y``, ``z``, and optionally
            ``visibility``.

    Returns:
        dict: Dictionary with keys ``"x"``, ``"y"``, ``"z"``, and ``"visibility"``.
    """
    return {"x": lm.x, "y": lm.y, "z": lm.z,
            "visibility": getattr(lm, "visibility", None)}


def _point(lm):
    """Serialize a 3D landmark to coordinate keys.

    Args:
        lm: Landmark object exposing ``x``, ``y``, and ``z``.

    Returns:
        dict: Dictionary with keys ``"x"``, ``"y"``, and ``"z"``.
    """
    return {"x": lm.x, "y": lm.y, "z": lm.z}


def landmarks_message(timestamp_ms, pose=None, pose_world=None,
                      left_hand=None, right_hand=None, *, left_world=None, right_world=None,
                      hand_scores=None, image_size=None):
    """Build a v1.0 body and hand landmarks message.

    Each landmark argument accepts a sequence of MediaPipe-style landmarks or
    ``None`` when not detected (serialized as an empty list).

    Args:
        timestamp_ms: Frame timestamp in milliseconds (coerced to ``int``).
        pose: Normalized image-space pose landmarks, or ``None``.
        pose_world: Metric world-space pose landmarks, or ``None``.
        left_hand: Normalized image-space left hand landmarks, or ``None``.
        right_hand: Normalized image-space right hand landmarks, or ``None``.
        left_world: Optional world-space left hand landmarks. When either
            ``left_world`` or ``right_world`` is not ``None``, ``"hands_world"``
            is included in the message.
        right_world: Optional world-space right hand landmarks.
        hand_scores: Optional dictionary of handedness confidence scores.
        image_size: Optional dictionary describing frame dimensions.

    Returns:
        dict: Contract v1.0 ``"landmarks"`` message dictionary.
    """
    message = {
        "version": VERSION,
        "type": "landmarks",
        "timestamp": int(timestamp_ms),
        "pose": [_pose_point(l) for l in pose] if pose else [],
        "pose_world": [_point(l) for l in pose_world] if pose_world else [],
        "hands": {
            "left": [_point(l) for l in left_hand] if left_hand else [],
            "right": [_point(l) for l in right_hand] if right_hand else [],
        },
    }
    if left_world is not None or right_world is not None:
        message["hands_world"] = {"left": [_point(p) for p in left_world or []],
                                  "right": [_point(p) for p in right_world or []]}
    if hand_scores is not None:
        message["hand_scores"] = hand_scores
    if image_size is not None:
        message["image_size"] = image_size
    return message


if __name__ == "__main__":
    import json
    print(json.dumps(control_event(1000, "move", (0, 0, 1.5), "right", 0.95), indent=2))