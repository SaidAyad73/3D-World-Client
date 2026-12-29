"""Conservative one-to-one anatomical hand assignment after the selfie swap.

Raw mirrored Pose labels: wrist 16 = anatomical left, 15 = anatomical right.
We use strongly separated *visible* body wrists as corroboration, not a new
hand detector. Image/world landmarks and handedness score always move together.
"""
import math

SIDES=("left","right")
WRISTS={"left":16,"right":15}

def stabilize_hands(result,aspect=4/3):
    """Reassign left/right hands when visible body wrists strongly indicate a swap.

    Compares each detected hand wrist against both anatomical pose wrists
    (index 16 for left, 15 for right after the selfie swap). Only reassigns
    when shoulders and both wrists are sufficiently visible, wrists are not
    crossing ambiguously, and the proposed mapping is strictly one-to-one.
    Mutates ``result`` in place so image landmarks, world landmarks, and
    handedness score move together.

    Args:
        result: Per-frame ``TrackingResult`` containing ``pose``,
            ``left_hand``/``right_hand``, optional ``*_hand_world``, and
            ``*_score`` attributes.
        aspect: Frame width-to-height ratio used for aspect-corrected 2D
            distances. Defaults to ``4/3``.

    Returns:
        int: Number of hand sides reassigned (0 if unchanged, incomplete, or
        ambiguous).
    """
    pose=result.pose
    if not pose or len(pose)!=33:return 0
    if any(getattr(pose[i],"visibility",0.) is None or pose[i].visibility<.65 for i in (11,12,15,16)):return 0
    sw=abs(pose[11].x-pose[12].x)*aspect
    if sw<.08:return 0
    def dist(a,b):
        return math.hypot((a.x-b.x)*aspect,a.y-b.y)/sw
    if dist(pose[15],pose[16])<.45:return 0 # ambiguous crossings
    proposals={}
    for s in SIDES:
        hand=getattr(result,s+"_hand",None)
        if not hand:continue
        other=SIDES[1-SIDES.index(s)]
        d=dist(hand[0],pose[WRISTS[s]])
        alt=dist(hand[0],pose[WRISTS[other]])
        proposals[s]=other if alt<.35 and d-alt>.20 else s
    if len(set(proposals.values()))!=len(proposals):return 0 # no clobbering
    changed=sum(a!=b for a,b in proposals.items())
    if not changed:return 0
    payload={s:(getattr(result,s+"_hand",None),getattr(result,s+"_hand_world",None),getattr(result,s+"_score",0.)) for s in SIDES}
    for s in SIDES:
        setattr(result,s+"_hand",None)
        setattr(result,s+"_hand_world",None)
        setattr(result,s+"_score",0.)
    for original,s in proposals.items():
        for suffix,v in zip(("_hand","_hand_world","_score"),payload[original]):setattr(result,s+suffix,v)
    return changed
