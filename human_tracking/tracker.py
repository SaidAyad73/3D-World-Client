"""MediaPipe tracking module: frame in -> smoothed landmarks out.
Only the closest person (widest shoulders) is tracked, and only hands that
belong to that person are used.

mode="fast": lite pose model, 1 person, 2 hands   (default, real-time)
mode="safe": lite pose model, 2 people, 4 hands   (use when others are in the frame)
Pose and hands run in parallel threads to save time."""
import math
import os
import urllib.request
from collections import namedtuple
from concurrent.futures import ThreadPoolExecutor
from tracking_result import TrackingResult

import cv2
import mediapipe as mp
from mediapipe.tasks import python as mpp
from mediapipe.tasks.python import vision

from filters import LandmarkSmoother
from hand_roi import recover_missing_hand, AdaptiveRoiSchedule

BASE = "https://storage.googleapis.com/mediapipe-models/"
POSE_MODEL = "pose_landmarker_lite.task"
MODELS = {
    POSE_MODEL:
        BASE + "pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task",
    "hand_landmarker.task":
        BASE + "hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task",
}
MODES = {            # mode -> (num_poses, num_hands)
    "fast": (1, 2),
    "safe": (2, 4),
}

Pt = namedtuple("Pt", "x y z")
PosePt = namedtuple("PosePt", "x y z visibility")


def ensure_models():
    """Download required MediaPipe task model files if they are missing locally."""
    for name, url in MODELS.items():
        if not os.path.exists(name):
            print("Downloading", name, "...")
            urllib.request.urlretrieve(url, name)


# ------------------------------------------------ multi-person helpers
def shoulder_width(pose):
    """Return normalized horizontal distance between left and right pose shoulders."""
    return abs(pose[11].x - pose[12].x)


def pick_primary(poses):
    """Index of the closest person = the one with the widest shoulders."""
    return max(range(len(poses)), key=lambda i: shoulder_width(poses[i]))


def hand_belongs(hand, pose, aspect, factor=0.9):
    """True if the hand's wrist is near one of this person's pose wrists
    (distance <= factor * shoulder width). Side-agnostic on purpose."""
    sw = shoulder_width(pose) * aspect
    if sw < 1e-6:
        return True
    w = hand[0]
    d = min(math.hypot((w.x - pose[i].x) * aspect, w.y - pose[i].y)
            for i in (15, 16))
    return d <= factor * sw




class Tracker:
    """Runs MediaPipe pose and hand landmarkers in parallel with One Euro smoothing."""

    def __init__(self, min_conf=0.5, mode="fast", hand_roi=False, adaptive_roi=False, **smooth_kwargs):
        if mode not in MODES:
            raise ValueError(f"mode must be one of {list(MODES)}")
        num_poses, num_hands = MODES[mode]
        ensure_models()
        self._pose = vision.PoseLandmarker.create_from_options(
            vision.PoseLandmarkerOptions(
                base_options=mpp.BaseOptions(model_asset_path=POSE_MODEL),
                running_mode=vision.RunningMode.VIDEO,
                num_poses=num_poses,         # >1: detect several, keep the closest
                min_pose_detection_confidence=min_conf,
                min_pose_presence_confidence=min_conf,
                min_tracking_confidence=min_conf,
            )
        )
        self._hands = vision.HandLandmarker.create_from_options(
            vision.HandLandmarkerOptions(
                base_options=mpp.BaseOptions(model_asset_path="hand_landmarker.task"),
                running_mode=vision.RunningMode.VIDEO,
                num_hands=num_hands,         # extra slots: bystanders' hands are filtered
                min_hand_detection_confidence=min_conf,
                min_hand_presence_confidence=min_conf,
                min_tracking_confidence=min_conf,
            )
        )
        self._roi = None
        self._adaptive_roi = AdaptiveRoiSchedule() if adaptive_roi else None
        self._roi_last = {"left":-1000,"right":-1000}
        if hand_roi or adaptive_roi:
            if mode!="fast":raise ValueError("Hand ROI rescue is available in single-person fast mode only")
            self._roi=vision.HandLandmarker.create_from_options(
                vision.HandLandmarkerOptions(base_options=mpp.BaseOptions(model_asset_path="hand_landmarker.task"),
                running_mode=vision.RunningMode.IMAGE,num_hands=1,
                min_hand_detection_confidence=min_conf,min_hand_presence_confidence=min_conf))
        self._pool = ThreadPoolExecutor(max_workers=2)   # pose + hands in parallel
        self._s_pose = LandmarkSmoother(33, **smooth_kwargs)
        self._s_world = LandmarkSmoother(33, **smooth_kwargs)
        self._s_hand_world = {s: LandmarkSmoother(21, **smooth_kwargs) for s in ("left", "right")}
        self._s_hand = {"left": LandmarkSmoother(21, **smooth_kwargs),
                        "right": LandmarkSmoother(21, **smooth_kwargs)}

    def process(self, frame_bgr, ts_ms):
        """frame_bgr: MIRRORED (selfie) camera frame. ts_ms must increase."""
        h, w = frame_bgr.shape[:2]
        aspect = w / h
        rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
        image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        t = ts_ms / 1000.0
        result = TrackingResult(timestamp_ms=ts_ms, roi_enabled=self._roi is not None)

        # run both models at the same time
        pose_job = self._pool.submit(self._pose.detect_for_video, image, ts_ms)
        hand_job = self._pool.submit(self._hands.detect_for_video, image, ts_ms)
        pose_res, hand_res = pose_job.result(), hand_job.result()

        # ---- body: keep only the closest person ----
        raw_pose = None
        if pose_res.pose_landmarks:
            idx = pick_primary(pose_res.pose_landmarks)
            raw_pose = pose_res.pose_landmarks[idx]
            world = pose_res.pose_world_landmarks[idx]
            sm = self._s_pose([(l.x, l.y, l.z) for l in raw_pose], t)
            result.pose = [PosePt(x, y, z, l.visibility)
                           for (x, y, z), l in zip(sm, raw_pose)]
            sw = self._s_world([(l.x, l.y, l.z) for l in world], t)
            result.pose_world = [Pt(*p) for p in sw]
        else:
            self._s_pose.reset()
            self._s_world.reset()

        # ---- hands: keep only hands that belong to that person ----
        worlds = getattr(hand_res, "hand_world_landmarks", None) or []
        worlds = (list(worlds) + [None] * len(hand_res.hand_landmarks))[:len(hand_res.hand_landmarks)]
        candidates = list(zip(hand_res.hand_landmarks, hand_res.handedness, worlds))
        if raw_pose is not None:
            candidates = [(lms, hd, world) for lms, hd, world in candidates
                          if hand_belongs(lms, raw_pose, aspect)]

        best = {}  # side -> (score, landmarks); keep the best per side
        for lms, handed, world in candidates:
            side = handed[0].category_name.lower()   # "left" / "right"
            score = handed[0].score
            if side not in best or score > best[side][0]:
                best[side] = (score, lms, world)

        # Optional real-pixel rescue when the full-frame detector misses a wrist.
        # Raw hand labels match raw pose 15/16 here; Pipeline swaps both later.
        # One crop per frame, per-side 220ms cooldown; never hallucinate a hand.
        if self._roi is not None and raw_pose is not None:
            def detect_crop(roi):
                x,y,x2,y2=roi
                crop=mp.Image(image_format=mp.ImageFormat.SRGB,data=rgb[y:y2,x:x2].copy())
                return self._roi.detect(crop)
            eligible=self._adaptive_roi.eligible(best,ts_ms) if self._adaptive_roi else None
            recover_missing_hand(raw_pose,best,result,w,h,ts_ms,self._roi_last,detect_crop,eligible)
            if self._adaptive_roi and result.roi_attempts:self._adaptive_roi.attempted(ts_ms)
        elif self._adaptive_roi:
            self._adaptive_roi.reset()

        for side in ("left", "right"):
            if side in best:
                score, lms, world = best[side]
                sm = self._s_hand[side]([(l.x, l.y, l.z) for l in lms], t)
                setattr(result, f"{side}_hand", [Pt(*p) for p in sm])
                setattr(result, f"{side}_score", score)
                if world and len(world) == 21:
                    smw = self._s_hand_world[side]([(l.x, l.y, l.z) for l in world], t)
                    setattr(result, f"{side}_hand_world", [Pt(*p) for p in smw])
                else:
                    self._s_hand_world[side].reset()
            else:
                self._s_hand[side].reset()
                self._s_hand_world[side].reset()
        return result

    def close(self):
        """Shut down the worker thread pool and release MediaPipe landmarker resources."""
        self._pool.shutdown(wait=True)
        self._pose.close()
        self._hands.close()
        if self._roi is not None:self._roi.close()


# ------------------------------------------------------------ self-test
def _self_test():
    P = namedtuple("P", "x y z")

    def fake_pose(cx, sw):
        pts = [P(0.5, 0.5, 0.0)] * 33
        pts[11] = P(cx - sw / 2, 0.4, 0.0)
        pts[12] = P(cx + sw / 2, 0.4, 0.0)
        pts[15] = P(cx - sw / 2, 0.7, 0.0)     # wrists
        pts[16] = P(cx + sw / 2, 0.7, 0.0)
        return pts

    near, far = fake_pose(0.5, 0.4), fake_pose(0.8, 0.15)
    assert pick_primary([far, near]) == 1 and pick_primary([near, far]) == 0
    print("primary person test OK")

    def hand_at(x, y):
        return [P(x, y, 0.0)] * 21

    assert hand_belongs(hand_at(0.32, 0.68), near, 4 / 3)       # my hand
    assert not hand_belongs(hand_at(0.95, 0.2), near, 4 / 3)    # a bystander's hand
    print("hand ownership test OK")


if __name__ == "__main__":
    _self_test()