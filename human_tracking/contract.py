"""Builds the messages defined in CONTRACT.md (v1.0).
All other modules must create messages ONLY through these functions."""

VERSION = "1.0"
ACTIONS = ("move", "grab", "release", "idle")
HANDS = (None, "left", "right")


def _clamp(v, lo=-1.0, hi=1.0):
    """Clamp numeric value `v` to the inclusive range [`lo`, `hi`]."""
    return max(lo, min(hi, float(v)))


def control_event(timestamp_ms, action="idle", direction=(0.0, 0.0, 0.0),
                  hand=None, confidence=0.0, tracking_ok=True, grabbing=False, metrics=None):
    """Control event consumed by Member 6."""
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
    """Serialize a pose landmark with optional visibility."""
    return {"x": lm.x, "y": lm.y, "z": lm.z,
            "visibility": getattr(lm, "visibility", None)}


def _point(lm):
    """Serialize a 3D landmark to x/y/z coordinates."""
    return {"x": lm.x, "y": lm.y, "z": lm.z}


def landmarks_message(timestamp_ms, pose=None, pose_world=None,
                      left_hand=None, right_hand=None, *, left_world=None, right_world=None,
                      hand_scores=None, image_size=None):
    """Body and hand landmarks. Each argument is a list of MediaPipe
    landmarks or None when it was not detected."""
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