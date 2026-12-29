"""Optional pose-guided crop rescue; no predicted or synthetic landmarks."""
import math
from types import SimpleNamespace as NS

def wrist_roi(pose,idx,width,height):
    """Compute a square pixel crop box around a pose wrist for hand rescue.

    Requires a 33-point pose with visible shoulders and target wrist inside
    the frame, sufficient shoulder span, and non-overlapping wrists. Biases the
    crop center toward the corresponding pose index-knuckle landmark when
    visible and nearby.

    Args:
        pose: Sequence of 33 pose landmarks with ``x``, ``y``, and ``visibility``.
        idx: Pose wrist landmark index (15 or 16).
        width: Frame width in pixels.
        height: Frame height in pixels.

    Returns:
        tuple[int, int, int, int] | None: Clamped pixel bounding box
        ``(x1, y1, x2, y2)``, or ``None`` if the wrist is ineligible for cropping.
    """
    if not pose or len(pose)!=33:return None
    wrist=pose[idx]
    if wrist.visibility is None or wrist.visibility<.65 or not (0<=wrist.x<=1 and 0<=wrist.y<=1):return None
    if min(pose[11].visibility or 0,pose[12].visibility or 0)<.65:return None
    shoulder_px=abs(pose[11].x-pose[12].x)*width
    if shoulder_px<35:return None
    other=pose[16 if idx==15 else 15]
    if (other.visibility or 0)>=.65 and math.hypot((wrist.x-other.x)*width,(wrist.y-other.y)*height)<.5*shoulder_px:return None
    side=int(min(width,height,max(80,min(280,1.3*shoulder_px))))
    target=pose[19 if idx==15 else 20]
    center_x,center_y=wrist.x,wrist.y
    if (target.visibility or 0)>=.6 and math.hypot((target.x-wrist.x)*width,(target.y-wrist.y)*height)<.45*shoulder_px:
        center_x=.65*wrist.x+.35*target.x;center_y=.65*wrist.y+.35*target.y
    x=max(0,min(width-side,round(center_x*width-side/2)))
    y=max(0,min(height-side,round(center_y*height-side/2)))
    return x,y,x+side,y+side

def remap_crop(points,roi,width,height):
    """Map normalized landmarks from a crop ROI back to full-frame coordinates.

    Args:
        points: Hand landmarks normalized to the cropped region ``[0, 1]``.
        roi: Crop bounding box ``(x1, y1, x2, y2)`` in full-frame pixels.
        width: Full frame width in pixels.
        height: Full frame height in pixels.

    Returns:
        list[SimpleNamespace]: Landmarks with ``x``, ``y``, and ``z`` scaled
        and offset into full-frame normalized coordinates.
    """
    x,y,x2,y2=roi
    return [NS(x=(x+p.x*(x2-x))/width,y=(y+p.y*(y2-y))/height,z=p.z*(x2-x)/width) for p in points]

def matching_wrist(points,pose,idx,aspect):
    """Check whether detected hand landmarks unambiguously match a pose wrist.

    Args:
        points: Candidate hand landmarks (must contain 21 points).
        pose: Sequence of 33 pose landmarks.
        idx: Expected pose wrist index (15 or 16).
        aspect: Frame width-to-height ratio.

    Returns:
        bool: ``True`` if the hand wrist lies within ``0.35 * shoulder_width``
        of pose wrist ``idx`` and is well separated from the opposite visible
        wrist; otherwise ``False``.
    """
    if len(points)!=21:return False
    sw=abs(pose[11].x-pose[12].x)*aspect
    actual=pose[idx];other=pose[16 if idx==15 else 15]
    p=points[0]
    dist=lambda a:math.hypot((a.x-p.x)*aspect,a.y-p.y)
    if dist(actual)>.35*sw:return False
    return (other.visibility or 0)<.65 or dist(actual)+.15*sw<dist(other)


def recover_missing_hand(pose,best,result,width,height,ts_ms,last_attempt,detect_crop,eligible_sides=None):
    """Attempt at most one pose-guided crop rescue for a missing hand per frame.

    Checks missing sides in least-recently-attempted order, respecting a
    220 ms per-side cooldown and an optional eligibility filter. Validates
    recovered landmarks against the pose wrist and existing detections before
    updating ``best`` and incrementing audit counters on ``result``. Raw image
    labels are converted later by ``Pipeline``.

    Args:
        pose: Sequence of 33 pose landmarks.
        best: Mutable mapping ``side -> (score, landmarks, world_landmarks)``
            updated in place on successful recovery.
        result: ``TrackingResult`` whose ``roi_attempts``, ``roi_recoveries``,
            and ``roi_processing_ms`` counters are updated.
        width: Frame width in pixels.
        height: Frame height in pixels.
        ts_ms: Current frame timestamp in milliseconds.
        last_attempt: Mutable mapping ``side -> timestamp_ms`` updated when a
            crop attempt is run.
        detect_crop: Callable taking ``roi`` ``(x1, y1, x2, y2)`` and returning
            a MediaPipe-style detection result with ``hand_landmarks``,
            ``handedness``, and optional ``hand_world_landmarks``.
        eligible_sides: Optional collection restricting which sides may be
            rescued on this frame.
    """
    import time
    aspect=width/height
    for side in sorted(("left","right"),key=lambda s:last_attempt[s]):
        if side in best or ts_ms-last_attempt[side]<220 or (eligible_sides is not None and side not in eligible_sides):continue
        idx=15 if side=="left" else 16
        roi=wrist_roi(pose,idx,width,height)
        if roi is None:continue
        last_attempt[side]=ts_ms
        result.roi_attempts+=1
        start=time.perf_counter()
        found=detect_crop(roi)
        if found.hand_landmarks and found.handedness:
            pts=remap_crop(found.hand_landmarks[0],roi,width,height)
            if matching_wrist(pts,pose,idx,aspect):
                sw=abs(pose[11].x-pose[12].x)*aspect
                duplicate=any(math.hypot((pts[0].x-b[1][0].x)*aspect,pts[0].y-b[1][0].y)<.12*sw for b in best.values())
                if not duplicate:
                    world=(getattr(found,"hand_world_landmarks",None) or [None])[0]
                    best[side]=(found.handedness[0][0].score,pts,world)
                    result.roi_recoveries+=1
        result.roi_processing_ms+=(time.perf_counter()-start)*1000
        break


class AdaptiveRoiSchedule:
    """Rate-limits ROI rescue so crops run only after sustained misses.

    Requires a side to remain missing for at least ``miss_ms`` before becoming
    eligible, and enforces a global minimum ``interval_ms`` between rescue
    attempts across both sides.

    Attributes:
        miss_ms (int): Continuous missing duration in milliseconds required
            before a side is eligible for rescue.
        interval_ms (int): Minimum global interval in milliseconds between
            consecutive rescue attempts.
        missing (dict[str, int]): Mapping of currently missing sides to the
            timestamp when each miss began.
        last_attempt (int): Timestamp in milliseconds of the last rescue attempt.
    """

    def __init__(self, miss_ms=90, interval_ms=140):
        """Initialize the adaptive ROI schedule.

        Args:
            miss_ms: Minimum missing duration in milliseconds before a side
                becomes eligible. Defaults to 90.
            interval_ms: Minimum cooldown in milliseconds between any two ROI
                inference calls. Defaults to 140.
        """
        self.miss_ms=miss_ms
        self.interval_ms=interval_ms
        self.missing={}
        self.last_attempt=-1000
    def eligible(self,best,ts_ms):
        """Update miss tracking and return sides eligible for ROI rescue.

        Args:
            best: Mapping of currently detected hand sides.
            ts_ms: Current frame timestamp in milliseconds.

        Returns:
            set[str]: Subset of ``{"left", "right"}`` missing for at least
            ``miss_ms``, or an empty set if within the global cooldown.
        """
        for side in ("left","right"):
            if side in best:self.missing.pop(side,None)
            else:self.missing.setdefault(side,ts_ms)
        if ts_ms-self.last_attempt<self.interval_ms:return set()
        return {s for s,t in self.missing.items() if ts_ms-t>=self.miss_ms}
    def attempted(self,ts_ms):
        """Record the timestamp of a completed ROI rescue attempt.

        Args:
            ts_ms: Frame timestamp in milliseconds when the attempt occurred.
        """
        self.last_attempt=ts_ms
    def reset(self):
        """Clear recorded missing-hand start timestamps."""
        self.missing.clear()
