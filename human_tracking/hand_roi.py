"""Optional pose-guided crop rescue; no predicted or synthetic landmarks."""
import math
from types import SimpleNamespace as NS

def wrist_roi(pose,idx,width,height):
    """Compute a pixel bounding box (x1, y1, x2, y2) around pose wrist `idx`, or None."""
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
    """Map normalized landmarks from a cropped ROI back to full-frame normalized coordinates."""
    x,y,x2,y2=roi
    return [NS(x=(x+p.x*(x2-x))/width,y=(y+p.y*(y2-y))/height,z=p.z*(x2-x)/width) for p in points]

def matching_wrist(points,pose,idx,aspect):
    """Return True if the 21-point hand wrist matches pose wrist `idx` unambiguously."""
    if len(points)!=21:return False
    sw=abs(pose[11].x-pose[12].x)*aspect
    actual=pose[idx];other=pose[16 if idx==15 else 15]
    p=points[0]
    dist=lambda a:math.hypot((a.x-p.x)*aspect,a.y-p.y)
    if dist(actual)>.35*sw:return False
    return (other.visibility or 0)<.65 or dist(actual)+.15*sw<dist(other)


def recover_missing_hand(pose,best,result,width,height,ts_ms,last_attempt,detect_crop,eligible_sides=None):
    """At most one eligible crop per frame. Update best and auditable counters.
    The injected detector is tested independently of MediaPipe/OpenCV.
    Raw image labels are converted by Pipeline after recovery.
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
    """Opt-in: require a persistent miss before spending extra inference;
    never run more than one rescue call per 140 ms across both sides."""
    def __init__(self, miss_ms=90, interval_ms=140):
        self.miss_ms=miss_ms
        self.interval_ms=interval_ms
        self.missing={}
        self.last_attempt=-1000
    def eligible(self,best,ts_ms):
        """Return sides missing for at least `miss_ms`, or empty set if inside cooldown."""
        for side in ("left","right"):
            if side in best:self.missing.pop(side,None)
            else:self.missing.setdefault(side,ts_ms)
        if ts_ms-self.last_attempt<self.interval_ms:return set()
        return {s for s,t in self.missing.items() if ts_ms-t>=self.miss_ms}
    def attempted(self,ts_ms):
        """Record that an ROI rescue attempt ran at `ts_ms`."""
        self.last_attempt=ts_ms
    def reset(self):
        """Clear tracked missing-hand start timestamps."""
        self.missing.clear()
