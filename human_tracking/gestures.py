"""Gesture recognition: grab (pinch or fist, either hand) and body lean (move).
Includes failure handling for lost hands / lost body."""
import math
from statistics import median

L_SH, R_SH = 11, 12                                   # shoulder landmarks (pose)
FACE_IDX = (2, 5, 9, 10)                              # eyes and mouth corners (pose)
WRIST, THUMB_TIP, INDEX_TIP, MIDDLE_MCP = 0, 4, 8, 9  # hand landmarks
TIPS = (8, 12, 16, 20)                                # index..pinky fingertips
MCPS = (5, 9, 13, 17)                                 # index..pinky knuckles


def _dist(a, b, aspect=1.0, world=False):
    """Compute Euclidean distance between two landmarks.

    Args:
        a: First landmark with ``x``, ``y``, and ``z`` attributes.
        b: Second landmark with ``x``, ``y``, and ``z`` attributes.
        aspect: Width-to-height aspect correction applied to ``x``. Defaults to 1.0.
        world: Include the ``z`` component when True. Defaults to False.

    Returns:
        float: Aspect-corrected 2D distance or 3D distance.
    """
    return math.sqrt(((a.x-b.x)*aspect)**2+(a.y-b.y)**2+((a.z-b.z)**2 if world else 0.0))


def _shape(v, dead, full):
    """Apply a symmetric deadzone and linear ramp to ``[-1.0, 1.0]``.

    Args:
        v: Raw signed signal value.
        dead: Deadzone threshold below which output is 0.0.
        full: Magnitude at which output saturates at ``+-1.0``.

    Returns:
        float: Shaped control value in ``[-1.0, 1.0]``.
    """
    a = abs(v)
    if a <= dead:
        return 0.0
    return math.copysign(min(1.0, (a - dead) / (full - dead)), v)


# ----------------------------------------------------------------- grab
class GrabDetector:
    """One hand. Grab = pinch (thumb tip touches index tip)
                        OR fist (all four fingers curled).
    pinch_ratio = |thumb-index| / palm length            (open ~0.5-1.1)
    fist_ratio  = mean(|wrist-fingertip| / |wrist-knuckle|) (open ~2, fist < 1)
    Hysteresis: ON when pinch < pinch_on OR fist < fist_on;
                OFF only when BOTH are back above their off thresholds.
    Debounce: a change must hold for `debounce` consecutive frames."""

    def __init__(self, pinch_on=0.30, pinch_off=0.50,
                 fist_on=1.10, fist_off=1.40, debounce=3):
        """Initialize pinch/fist thresholds and reset latch state.

        Args:
            pinch_on: Pinch ratio threshold to enter grab. Defaults to 0.30.
            pinch_off: Pinch ratio threshold to allow release. Defaults to 0.50.
            fist_on: Fist ratio threshold to enter grab. Defaults to 1.10.
            fist_off: Fist ratio threshold to allow release. Defaults to 1.40.
            debounce: Consecutive valid frames required for a transition.
                Defaults to 3.
        """
        self.pinch_on, self.pinch_off = pinch_on, pinch_off
        self.fist_on, self.fist_off = fist_on, fist_off
        self.debounce = debounce
        self.reset()

    def reset(self):
        """Clear latched grab state and pending debounce counter."""
        self.active = False
        self._count = 0

    def interrupt(self):
        """Reset the debounce counter without altering ``active``."""
        self._count = 0

    @staticmethod
    def pinch_ratio(hand, aspect=1.0, world=False):
        """Compute thumb-to-index tip distance normalized by palm length.

        Args:
            hand: Sequence of 21 hand landmarks.
            aspect: Width-to-height ratio for 2D distance. Defaults to 1.0.
            world: Include ``z`` coordinate when True. Defaults to False.

        Returns:
            float | None: Normalized pinch ratio, or ``None`` if palm length is
            degenerate (``< 1e-6``).
        """
        palm = _dist(hand[WRIST], hand[MIDDLE_MCP], aspect, world)
        if palm < 1e-6:
            return None
        return _dist(hand[THUMB_TIP], hand[INDEX_TIP], aspect, world) / palm

    @staticmethod
    def fist_ratio(hand, aspect=1.0, world=False):
        """Compute mean wrist-to-fingertip distance normalized by wrist-to-knuckle length.

        Args:
            hand: Sequence of 21 hand landmarks.
            aspect: Width-to-height ratio for 2D distance. Defaults to 1.0.
            world: Include ``z`` coordinate when True. Defaults to False.

        Returns:
            float | None: Mean curl ratio across index through pinky, or
            ``None`` if any knuckle base distance is degenerate (``< 1e-6``).
        """
        vals = []
        for tip, mcp in zip(TIPS, MCPS):
            base = _dist(hand[WRIST], hand[mcp], aspect, world)
            if base < 1e-6:
                return None
            vals.append(_dist(hand[WRIST], hand[tip], aspect, world) / base)
        return sum(vals) / len(vals)

    def update(self, hand, aspect=1.0, world=False):
        """Update grab state from one hand observation.

        Args:
            hand: Sequence of 21 hand landmarks.
            aspect: Width-to-height ratio for 2D distance. Defaults to 1.0.
            world: Include ``z`` coordinate when True. Defaults to False.

        Returns:
            str | None: ``"grab"`` or ``"release"`` on a confirmed transition,
            otherwise ``None``.
        """
        pr = self.pinch_ratio(hand, aspect, world)
        fr = self.fist_ratio(hand, aspect, world)
        if pr is None or fr is None:
            self._count = 0
            return None
        wants = self.active
        if not self.active and (pr < self.pinch_on or fr < self.fist_on):
            wants = True
        elif self.active and pr > self.pinch_off and fr > self.fist_off:
            wants = False
        if wants != self.active:
            self._count += 1
            if self._count >= self.debounce:
                self.active, self._count = wants, 0
                return "grab" if wants else "release"
        else:
            self._count = 0
        return None


class SplitGrabDetector(GrabDetector):
    """Pinch and fist independently latch/unlatch. A partially curled hand
    cannot keep an already-open pinch latched unless a fist was confirmed.
    Each mode still requires consecutive valid frames and hysteresis.
    """
    def reset(self):
        """Reset both pinch and fist latches and their debounce counters."""
        super().reset()
        self._modes = [False, False]
        self._mode_counts = [0, 0]

    def interrupt(self):
        """Clear pending debounce counts for both pinch and fist modes."""
        super().interrupt()
        self._mode_counts = [0, 0]

    def update(self, hand, aspect=1., world=False):
        """Update pinch and fist latches independently.

        Args:
            hand: Sequence of 21 hand landmarks.
            aspect: Width-to-height ratio for 2D distance. Defaults to 1.0.
            world: Include ``z`` coordinate when True. Defaults to False.

        Returns:
            str | None: ``"grab"`` or ``"release"`` when overall latched state
            changes, otherwise ``None``.
        """
        pr=self.pinch_ratio(hand,aspect,world)
        fr=self.fist_ratio(hand,aspect,world)
        if pr is None or fr is None:
            self.interrupt()
            return None
        previous=self.active
        for i,(value,on,off) in enumerate(((pr,self.pinch_on,self.pinch_off),(fr,self.fist_on,self.fist_off))):
            wants=(value<=off) if self._modes[i] else (value<on)
            if wants==self._modes[i]:
                self._mode_counts[i]=0
            else:
                self._mode_counts[i]+=1
                if self._mode_counts[i]>=self.debounce:
                    self._modes[i]=wants
                    self._mode_counts[i]=0
        self.active=any(self._modes)
        return ("grab" if self.active else "release") if previous!=self.active else None


class HybridGrabDetector(SplitGrabDetector):
    """V3.7: keep independent pinch/fist latches; rescue projected pinch only
    with supporting metric geometry. Do not change locomotion or timeout."""
    def reset(self):
        """Reset latch state and clear the last recorded pinch evidence."""
        super().reset()
        self.evidence = {}

    @staticmethod
    def palm_area(hand, aspect):
        """Compute projected palm parallelogram area divided by squared palm length.

        Small values indicate an edge-on or degenerate palm observation.

        Args:
            hand: Sequence of 21 image-space hand landmarks.
            aspect: Frame width-to-height ratio.

        Returns:
            float: Normalized projected palm area (0.0 if palm length is tiny).
        """
        # Projected palm parallelogram area / squared palm length; small
        # values indicate an edge-on/degenerate observation.
        u = ((hand[9].x-hand[0].x)*aspect, hand[9].y-hand[0].y)
        v = ((hand[5].x-hand[17].x)*aspect, hand[5].y-hand[17].y)
        den = u[0]**2 + u[1]**2
        return abs(u[0]*v[1]-u[1]*v[0])/den if den>1e-10 else 0.

    @staticmethod
    def index_bend(points):
        """Compute the sum of the two index-finger joint flexion angles.

        Args:
            points: Sequence of 21 3D hand landmarks.

        Returns:
            float: Combined PIP + DIP bend angle in degrees.
        """
        def angle(a,b,c):
            u=[getattr(b,k)-getattr(a,k) for k in "xyz"]
            v=[getattr(c,k)-getattr(b,k) for k in "xyz"]
            den=math.hypot(*u)*math.hypot(*v)
            return math.degrees(math.acos(max(-1.,min(1.,sum(x*y for x,y in zip(u,v))/den)))) if den>1e-10 else 0.
        return angle(points[5],points[6],points[7])+angle(points[6],points[7],points[8])

    def _pinch_veto(self,p2,p3,area,active):
        """Decide whether a frontal open image observation vetoes a world pinch.

        Args:
            p2: 2D image-space pinch ratio.
            p3: 3D world-space pinch ratio.
            area: Normalized projected palm area.
            active: Whether the pinch latch is currently active.

        Returns:
            bool: ``True`` to veto the pinch reading as open.
        """
        return area>=.38 and p2>.55 and p3>.30

    def update_observations(self, image, world, aspect):
        """Update grab state from paired image and optional world landmarks.

        Populates ``self.evidence`` with diagnostic pinch geometry fields.

        Args:
            image: Sequence of 21 normalized image-space hand landmarks.
            world: Optional sequence of 21 metric world-space hand landmarks.
            aspect: Frame width-to-height ratio.

        Returns:
            str | None: ``"grab"`` or ``"release"`` on a confirmed transition,
            otherwise ``None``.
        """
        p2=self.pinch_ratio(image,aspect,False)
        p3=self.pinch_ratio(world,1.,True) if world else None
        fr=self.fist_ratio(world,1.,True) if world else self.fist_ratio(image,aspect,False)
        if p2 is None or fr is None or (world and p3 is None):
            self.interrupt(); self.evidence={}; return None
        area=self.palm_area(image,aspect)
        bend=self.index_bend(world) if world else None
        was=self.active
        active=self._modes[0]
        if p3 is None:
            pinch=p2<self.pinch_on if not active else p2<=self.pinch_off
            reason="image_only"
        else:
            pinch=p3<self.pinch_on if not active else p3<=self.pinch_off
            reason="world"
            # A frontal palm, bent index, tight image contact and moderate
            # world separation must all agree to rescue a missed pinch.
            rescue=(p2 <= (.36 if active else .24) and
                    p3 <= (.72 if active else .60) and
                    area >= (.26 if active else .38) and
                    bend >= (20. if active else 30.))
            if rescue:
                pinch=True
                reason="hybrid"
            # Strong visual opening can clear an ambiguous world latch;
            # do not override a strong metric contact or edge-on palm.
            if self._pinch_veto(p2,p3,area,active):
                pinch=False;reason="image_open"
        fist=fr<=self.fist_off if self._modes[1] else fr<self.fist_on
        for i,wants in enumerate((pinch,fist)):
            if wants==self._modes[i]:self._mode_counts[i]=0
            else:
                self._mode_counts[i]+=1
                required=2 if i==0 and not wants and reason=="image_open" and p2>.75 else self.debounce
                if self._mode_counts[i]>=required:
                    self._modes[i]=wants;self._mode_counts[i]=0
        self.active=any(self._modes)
        self.evidence={"pinch_2d":p2,"pinch_3d":p3,"palm_area":area,"index_bend":bend,
                       "pinch_evidence":reason,"pinch_active":self._modes[0],"fist_active":self._modes[1]}
        return ("grab" if self.active else "release") if self.active!=was else None

# V3.8: improve evidence consistency and bridge an in-flight mode handoff.
class ReliableHybridGrabDetector(HybridGrabDetector):
    """Hybrid grab detector with stricter pinch-start veto and mode handoff bridging."""

    def reset(self):
        """Reset latch state and mode-handoff frame counter."""
        super().reset()
        self._handoff_frames=0

    def _pinch_veto(self,p2,p3,area,active):
        """Veto contradictory pinch observations, stricter when starting a latch.

        Args:
            p2: 2D image-space pinch ratio.
            p3: 3D world-space pinch ratio.
            area: Normalized projected palm area.
            active: Whether the pinch latch is currently active.

        Returns:
            bool: ``True`` to reject the pinch observation as open.
        """
        # A visibly open frontal hand may have a spurious low metric distance,
        # particularly after occlusion. Do not START a pinch on contradictory
        # evidence. Existing latches retain V3.7's release hysteresis.
        return super()._pinch_veto(p2,p3,area,active) or (not active and area>=.38 and p2>.65)

    def update_observations(self,image,world,aspect):
        """Update grab state and bridge up to two frames during a mode handoff.

        Prevents spurious release/re-grab flicker when one latch expires while
        the opposite mode already has an in-flight debounce candidate.

        Args:
            image: Sequence of 21 normalized image-space hand landmarks.
            world: Optional sequence of 21 metric world-space hand landmarks.
            aspect: Frame width-to-height ratio.

        Returns:
            str | None: ``"grab"`` or ``"release"`` on a confirmed transition,
            otherwise ``None``.
        """
        was=self.active
        edge=super().update_observations(image,world,aspect)
        if self.active:
            self._handoff_frames=0
        elif was and self.evidence and any(self._mode_counts) and self._handoff_frames<2:
            # The old latch expired but another on-candidate is already in
            # flight. Keep logical grip for at most two more valid frames.
            # A real open observation has no on-candidate and releases now.
            self.active=True
            self._handoff_frames+=1
            self.evidence["handoff_pending"]=True
            return None
        else:
            self._handoff_frames=0
        return edge

# ----------------------------------------------------------------- move
class MoveEstimator:
    """Body lean -> direction in [-1, 1].
    After reset() it first WAITS `skip_frames` valid frames (so the user can
    settle into a relaxed posture), then averages `calib_frames` frames as the
    neutral pose.
    x: sideways shift of the shoulders (in shoulder-widths)   -> +x = right
    z: how much closer / farther you are than at calibration  -> +z = forward
       depth = median of shoulder, hip width, torso-height changes
       Face size is diagnostic only, never a movement trigger.
    """

    def __init__(self, calib_frames=30, skip_frames=30, vis_min=0.5, min_face=0.01,
                 dead_x=0.15, full_x=0.5, dead_z=0.10, full_z=0.30, debounce=3):
        """Initialize displacement-based movement calibration and shaping settings.

        Args:
            calib_frames: Number of stable neutral frames averaged for baseline.
                Defaults to 30.
            skip_frames: Initial valid frames skipped before calibration starts.
                Defaults to 30.
            vis_min: Minimum pose landmark visibility threshold. Defaults to 0.5.
            min_face: Minimum eye-to-mouth height to retain face diagnostics.
                Defaults to 0.01.
            dead_x: Lateral deadzone in shoulder widths. Defaults to 0.15.
            full_x: Lateral saturation threshold in shoulder widths. Defaults to 0.5.
            dead_z: Depth deadzone ratio. Defaults to 0.10.
            full_z: Depth saturation ratio. Defaults to 0.30.
            debounce: Consecutive frames required to start motion. Defaults to 3.
        """
        self.calib_frames, self.skip_frames = calib_frames, skip_frames
        self.vis_min, self.min_face = vis_min, min_face
        self.dead_x, self.full_x = dead_x, full_x
        self.dead_z, self.full_z = dead_z, full_z
        self.debounce = debounce
        self.reset()

    def reset(self):
        """Call this to re-calibrate."""
        self._skip = self.skip_frames
        self._samples = []
        self.cx0 = self.sw0 = self.fh0 = self.hw0 = self.th0 = None
        self._motion = [0, 0]
        self._pending = [0, 0]
        self._counts = [0, 0]
        self.last = {}

    @property
    def calibrated(self):
        """True once neutral reference values have been captured."""
        return self.sw0 is not None

    @property
    def waiting(self):
        """True during the get-ready countdown before calibration starts."""
        return not self.calibrated and self._skip > 0

    @property
    def progress(self):
        """Calibration or countdown completion fraction in [0.0, 1.0]."""
        if self.calibrated:
            return 1.0
        if self.waiting:
            return 1.0 - self._skip / self.skip_frames
        return len(self._samples) / self.calib_frames

    def _measure(self, pose):
        """Extract shoulder geometry and optional face/hip/torso metrics from a pose.

        Args:
            pose: Sequence of 33 pose landmarks with ``x``, ``y``, and ``visibility``.

        Returns:
            tuple | None: ``(cx, sw, fh, hw, th)`` where optional fields may be
            ``None``, or ``None`` if shoulders are unreliable or too narrow.
        """
        l, r = pose[L_SH], pose[R_SH]
        if min(l.visibility, r.visibility) < self.vis_min:
            return None
        cx, sw = (l.x + r.x) / 2.0, abs(l.x - r.x)
        fh = None
        if min(pose[i].visibility for i in FACE_IDX) >= self.vis_min:
            fh = (pose[9].y + pose[10].y) / 2.0 - (pose[2].y + pose[5].y) / 2.0
            if fh < self.min_face:
                fh = None
        if sw < .025:
            return None
        hp = [pose[i] for i in (23, 24)]
        hw = th = None
        if min(p.visibility for p in hp) >= self.vis_min:
            hw = abs(hp[0].x - hp[1].x)
            th = (hp[0].y + hp[1].y - l.y - r.y) / 2
            if hw < .025 or th < .05:
                hw = th = None
        return cx, sw, fh, hw, th

    def update(self, pose):
        """Advance calibration or estimate ``(x, 0.0, z)`` movement direction.

        Args:
            pose: Sequence of 33 normalized pose landmarks.

        Returns:
            tuple[float, float, float]: Shaped ``(x, 0.0, z)`` direction vector
            in ``[-1.0, 1.0]``.
        """
        zero = (0.0, 0.0, 0.0)
        m = self._measure(pose)
        if m is None:
            return zero
        if not self.calibrated:
            if self._skip > 0:                 # get-ready countdown
                self._skip -= 1
                return zero
            self._samples.append(m)
            self._samples = self._samples[-self.calib_frames:]
            if len(self._samples) >= self.calib_frames:
                n = len(self._samples)
                cx0, sw0 = (median(s[i] for s in self._samples) for i in (0, 1))
                # Reject a moving calibration window, rather than locking a
                # transient body distance into the neutral reference.
                if (max(abs(s[0]-cx0) for s in self._samples) > .10*sw0 or
                    max(abs(s[1]/sw0-1) for s in self._samples) > .10):
                    self._samples.pop(0)
                    return zero
                self.cx0, self.sw0 = cx0, sw0
                for i, attr in ((2, "fh0"), (3, "hw0"), (4, "th0")):
                    vals = [s[i] for s in self._samples if s[i] is not None]
                    setattr(self, attr, median(vals) if len(vals) >= n/2 else None)
            return zero
        cx, sw, fh, hw, th = m
        lateral = (cx - self.cx0) / self.sw0
        depth_sh = sw / self.sw0 - 1.0
        depth_face = fh / self.fh0 - 1.0 if fh is not None and self.fh0 is not None else None
        # Body scale is the primary cue. Face changes (looking up/down,
        # expression, hat, face foreshortening) cannot trigger depth alone.
        scales = [depth_sh]
        for value, base in ((hw, self.hw0), (th, self.th0)):
            if value is not None and base is not None:
                scales.append(value/base-1)
        depth = median(scales)
        self.last = {"lateral": lateral, "depth_sh": depth_sh,
                     "depth_face": depth_face, "depth": depth}
        # Start after consecutive purposeful frames. Stop as soon as the
        # signal returns inside a smaller neutral deadband.
        return (self._axis(0, lateral, self.dead_x, self.full_x), 0.0,
                self._axis(1, depth, self.dead_z, self.full_z))

    def _axis(self, i, value, dead, full):
        """Apply hysteresis, start debounce, and linear shaping to one axis.

        Returns to 0 immediately inside ``0.65 * dead``.

        Args:
            i: Axis index (0 for lateral ``x``, 1 for depth ``z``).
            value: Raw signed deviation from neutral.
            dead: Deadzone threshold required to initiate motion.
            full: Deviation magnitude mapped to ``+-1.0``.

        Returns:
            float: Shaped axis command in ``[-1.0, 1.0]``.
        """
        if abs(value) <= .65*dead:
            self._motion[i] = self._pending[i] = self._counts[i] = 0
            return 0.0
        sign = 1 if value > 0 else -1
        if self._motion[i] != sign:
            if abs(value) <= dead:
                self._pending[i] = self._counts[i] = 0
                return 0.0
            if self._pending[i] != sign:
                self._pending[i], self._counts[i] = sign, 0
            self._counts[i] += 1
            if self._counts[i] < self.debounce:
                return 0.0
            self._motion[i] = sign
        return _shape(value, .65*dead, full)



# ------------------------------------------------------ torso-relative move
class TorsoLeanEstimator(MoveEstimator):
    """Default movement: lean relative to hips, not absolute camera position.

    Lateral is an aspect-corrected image torso slope; depth is a metric
    shoulder-to-hip slope (MediaPipe z is negative toward camera).
    Positive x follows the mirrored camera preview. No metric pose = no depth.
    The legacy MoveEstimator is still available for explicit displacement control.
    """
    def __init__(self, calib_frames=30, skip_frames=30, vis_min=.5,
                 dead_x=.15, full_x=.50, dead_z=.16, full_z=.50, debounce=3):
        """Initialize torso-relative lean estimator parameters.

        Args:
            calib_frames: Neutral frames required for baseline calibration. Defaults to 30.
            skip_frames: Initial valid frames skipped before calibration. Defaults to 30.
            vis_min: Minimum visibility for shoulder and hip landmarks. Defaults to 0.5.
            dead_x: Lateral lean deadzone. Defaults to 0.15.
            full_x: Lateral lean saturation threshold. Defaults to 0.50.
            dead_z: Depth lean deadzone. Defaults to 0.16.
            full_z: Depth lean saturation threshold. Defaults to 0.50.
            debounce: Consecutive frames required to start motion. Defaults to 3.
        """
        super().__init__(calib_frames, skip_frames, vis_min,
                         dead_x=dead_x, full_x=full_x, dead_z=dead_z,
                         full_z=full_z, debounce=debounce)

    def reset(self):
        """Reset calibration baselines and clear lean state."""
        super().reset()
        self.x0 = self.z0 = None
        self.valid = False
        self.last = {"mode": "lean", "valid": False}

    @property
    def calibrated(self):
        """True once neutral lateral torso lean has been calibrated."""
        return self.x0 is not None

    def clear_motion(self):
        """Zero active motion, pending direction, and debounce counters on both axes."""
        self._motion = [0, 0]
        self._pending = [0, 0]
        self._counts = [0, 0]

    def _lean(self, pose, pose_world, aspect):
        """Compute lateral image torso slope and optional metric depth slope.

        Args:
            pose: Sequence of 33 normalized image-space pose landmarks.
            pose_world: Optional sequence of 33 metric world-space pose landmarks.
            aspect: Frame width-to-height ratio.

        Returns:
            tuple | None: ``(x, z, sw, dy)`` where ``z`` may be ``None``, or
            ``None`` if required shoulder/hip landmarks are invalid.
        """
        ids = (11, 12, 23, 24)
        if not pose or len(pose) != 33:
            return None
        l, r, hl, hr = (pose[i] for i in ids)
        if any(p.visibility is None or not math.isfinite(p.visibility) or p.visibility < self.vis_min
               or not all(math.isfinite(v) for v in (p.x, p.y))
               for p in (l, r, hl, hr)):
            return None
        dy = (hl.y + hr.y - l.y - r.y) / 2
        sw = abs(l.x - r.x) * aspect
        if dy < .05 or sw < .025:
            return None
        x = aspect * (l.x + r.x - hl.x - hr.x) / (2 * dy)
        z = None
        if pose_world and len(pose_world) == 33:
            a, b, c, d = (pose_world[i] for i in ids)
            if all(math.isfinite(v) for p in (a,b,c,d) for v in (p.x,p.y,p.z)):
                vertical = (c.y + d.y - a.y - b.y) / 2
                depth = (c.z + d.z - a.z - b.z) / 2
                if .12 <= vertical <= .9 and abs(depth) <= .7:
                    z = depth / vertical
        return x, z, sw, dy

    def update(self, pose, pose_world=None, aspect=4/3):
        """Calibrate upright neutral lean or return ``(x, 0.0, z)`` lean direction.

        Args:
            pose: Sequence of 33 normalized image-space pose landmarks, or ``None``.
            pose_world: Optional sequence of 33 metric world-space pose landmarks.
            aspect: Frame width-to-height ratio. Defaults to ``4/3``.

        Returns:
            tuple[float, float, float]: Shaped torso-relative direction vector.
        """
        zero = (0., 0., 0.)
        m = self._lean(pose, pose_world, aspect)
        self.valid = m is not None
        if m is None:
            self.clear_motion()
            if not self.calibrated:
                self._samples.clear()
            self.last = {"mode": "lean", "valid": False}
            return zero
        x, z, sw, dy = m
        self.last = {"mode": "lean", "valid": True, "lean_x": x,
                     "lean_z": z, "neutral_x": self.x0, "neutral_z": self.z0}
        if not self.calibrated:
            if self._skip > 0:
                self._skip -= 1
                return zero
            self._samples.append(m)
            self._samples = self._samples[-self.calib_frames:]
            if len(self._samples) >= self.calib_frames:
                samples = self._samples
                mx = median(a[0] for a in samples)
                mzs = [a[1] for a in samples if a[1] is not None]
                mz = median(mzs) if len(mzs) >= .8*self.calib_frames else None
                # Stable, reasonably upright neutral. Never silently calibrate
                # sustained intentional lean or a changing camera distance.
                scale_bases = {i: median(b[i] for b in samples) for i in (2,3)}
                if (abs(mx) > .30 or max(abs(a[0]-mx) for a in samples) > .09
                    or (mz is not None and (abs(mz) > .45 or
                         max(abs(v-mz) for v in mzs) > .12))
                    or any(max(abs(a[i]/scale_bases[i]-1)
                               for a in samples) > .12 for i in (2,3))):
                    self._samples.pop(0)
                    return zero
                self.x0, self.z0, self.sw0 = mx, mz, sw
                self.last.update(neutral_x=mx, neutral_z=mz)
            return zero
        dx = x-self.x0
        dz = z-self.z0 if z is not None and self.z0 is not None else None
        if dz is None:
            self._motion[1] = self._pending[1] = self._counts[1] = 0
        self.last.update(lateral=dx, depth=dz)
        return (self._axis(0, dx, self.dead_x, self.full_x), 0.,
                self._axis(1, dz, self.dead_z, self.full_z) if dz is not None else 0.)


# ------------------------------------------------------- robust depth V3.4
class StableLeanEstimator(TorsoLeanEstimator):
    """Separate lateral and depth calibration. Re-arm after long body loss.
    Corroborate metric depth with normalized image z (same Pose model, not
    independent ground truth). Only calibrate depth with visible lowered arms.
    A limited neutral correction is permitted ONLY while quiet and idle.
    """
    def __init__(self, calib_frames=30, skip_frames=30, vis_min=.5,
                 dead_x=.15, full_x=.50, dead_z=.20, full_z=.50,
                 debounce=3, loss_reset_ms=1500):
        """Initialize dual-cue lean estimator and body-loss reset timeout.

        Args:
            calib_frames: Neutral frames required for each baseline. Defaults to 30.
            skip_frames: Initial valid frames skipped before calibration. Defaults to 30.
            vis_min: Minimum shoulder/hip visibility. Defaults to 0.5.
            dead_x: Lateral lean deadzone. Defaults to 0.15.
            full_x: Lateral lean saturation threshold. Defaults to 0.50.
            dead_z: Depth lean deadzone. Defaults to 0.20.
            full_z: Depth lean saturation threshold. Defaults to 0.50.
            debounce: Consecutive frames required to start motion. Defaults to 3.
            loss_reset_ms: Duration of body loss in ms that invalidates calibration.
                Defaults to 1500.
        """
        self.loss_reset_ms=loss_reset_ms
        super().__init__(calib_frames,skip_frames,vis_min,dead_x,full_x,dead_z,full_z,debounce)

    def reset(self):
        """Reset lateral and depth calibration baselines and loss/quiet timers."""
        super().reset()
        self.z0=self.iz0=self.z_anchor=self.iz_anchor=None
        self.depth_samples=[]
        self.last_valid_ts=None
        self.quiet_since=None
        self.last_ts=None

    @staticmethod
    def image_depth(pose,aspect):
        """Compute normalized shoulder-to-hip ``z`` slope from 2D pose landmarks.

        Args:
            pose: Sequence of 33 image-space pose landmarks.
            aspect: Frame width-to-height ratio.

        Returns:
            float | None: Aspect-scaled depth slope, or ``None`` if invalid.
        """
        a,b,c,d=(pose[i] for i in (11,12,23,24))
        if not all(math.isfinite(p.z) for p in (a,b,c,d)):return None
        vertical=(c.y+d.y-a.y-b.y)/2
        if vertical<.05:return None
        return aspect*(c.z+d.z-a.z-b.z)/(2*vertical)

    @staticmethod
    def relaxed(pose):
        """Check whether both pose wrists are visible and lowered below mid-torso.

        Args:
            pose: Sequence of 33 pose landmarks.

        Returns:
            bool: ``True`` if both wrists (15, 16) have visibility >= 0.55 and
            sit at or below 55% of torso height below the shoulder line.
        """
        a,b,c,d=(pose[i] for i in (11,12,23,24))
        sh=(a.y+b.y)/2
        height=(c.y+d.y)/2-sh
        return all(pose[i].visibility is not None and pose[i].visibility>=.55
                   and pose[i].y>=sh+.55*height for i in (15,16))

    def update(self,pose,pose_world=None,aspect=4/3,timestamp_ms=None):
        """Update lateral/depth lean with dual-cue corroboration and idle drift correction.

        Args:
            pose: Sequence of 33 normalized image-space pose landmarks, or ``None``.
            pose_world: Optional sequence of 33 metric world-space pose landmarks.
            aspect: Frame width-to-height ratio. Defaults to ``4/3``.
            timestamp_ms: Optional monotonic frame timestamp in milliseconds.

        Returns:
            tuple[float, float, float]: Shaped ``(x, 0.0, z)`` direction vector.
        """
        zero=(0.,0.,0.)
        m=self._lean(pose,pose_world,aspect)
        # Timestamp-less clients use a synthetic monotonically increasing clock.
        now=timestamp_ms if timestamp_ms is not None else (0 if self.last_ts is None else self.last_ts+33)
        dt=max(0,min(100,now-self.last_ts)) if self.last_ts is not None else 0
        self.last_ts=now
        if self.last_valid_ts is not None and now-self.last_valid_ts>=self.loss_reset_ms:
            # Long absence invalidates old neutral posture; never retain movement.
            self.reset()
            self.last_ts=now
        self.valid=m is not None
        if m is None:
            self.clear_motion()
            self.quiet_since=None
            self._samples.clear()
            self.depth_samples.clear()
            self.last={"mode":"lean","valid":False,"depth_ready":False,"depth_reason":"body_lost",
                       "depth_calibration_progress":0.,"depth_calibration_reason":"body_lost"}
            return zero
        self.last_valid_ts=now
        x,z,sw,dy=m
        iz=self.image_depth(pose,aspect)
        relaxed=self.relaxed(pose)
        self.last={"mode":"lean","valid":True,"lean_x":x,"lean_z":z,
                   "neutral_x":self.x0,"neutral_z":self.z0,"depth_ready":self.z0 is not None,
                   "depth_reason":"calibrating","depth_image_delta":None,
                   "depth_calibration_progress":1. if self.z0 is not None else len(self.depth_samples)/self.calib_frames,
                   "depth_calibration_reason":"ready" if self.z0 is not None else "settling"}
        if self._skip>0:
            self._skip-=1
            return zero
        if not self.calibrated:
            self._samples.append((x,sw,dy))
            self._samples=self._samples[-self.calib_frames:]
            if len(self._samples)==self.calib_frames:
                mx,ms,md=(median(a[i] for a in self._samples) for i in range(3))
                if abs(mx)<=.30 and all(abs(a[0]-mx)<=.09 and abs(a[1]/ms-1)<=.12 and abs(a[2]/md-1)<=.12 for a in self._samples):
                    self.x0,self.sw0=mx,ms
                    self.last["neutral_x"]=mx
        if self.z0 is None:
            depth_status="collecting"
            if relaxed and z is not None and iz is not None and abs(z)<=.30 and abs(iz)<=.8 and abs(x)<=.30:
                self.depth_samples.append((z,iz,sw,dy))
                self.depth_samples=self.depth_samples[-self.calib_frames:]
                if len(self.depth_samples)==self.calib_frames:
                    mz,mi,ms,md=(median(a[i] for a in self.depth_samples) for i in range(4))
                    if all(abs(a[0]-mz)<=.10 and abs(a[1]-mi)<=.20 and abs(a[2]/ms-1)<=.12 and abs(a[3]/md-1)<=.12 for a in self.depth_samples):
                        self.z0=self.z_anchor=mz
                        self.iz0=self.iz_anchor=mi
                    else:
                        depth_status="unstable_pose"
            else:
                self.depth_samples.clear()
                depth_status=("lower_arms" if not relaxed else
                              "missing_depth" if z is None or iz is None else "stand_upright")
            self.last.update(depth_calibration_progress=1. if self.z0 is not None else len(self.depth_samples)/self.calib_frames,
                             depth_calibration_reason="ready" if self.z0 is not None else depth_status)
        if not self.calibrated:return zero
        dx=x-self.x0
        dz=z-self.z0 if z is not None and self.z0 is not None else None
        di=iz-self.iz0 if iz is not None and self.iz0 is not None else None
        mx=self._axis(0,dx,self.dead_x,self.full_x)
        mz=0.
        reason="depth_not_ready"
        if dz is not None and di is not None:
            # Start requires both depth cues to agree. Once active, a smaller
            # corroboration band retains legitimate motion; reversal re-debounces.
            active=self._motion[1] != 0 and dz*self._motion[1]>0
            corroborated=dz*di>0 and abs(di)>=(.12 if active else .24)
            if corroborated:
                mz=self._axis(1,dz,self.dead_z,self.full_z);reason="corroborated"
            else:
                self._motion[1]=self._pending[1]=self._counts[1]=0;reason="depth_disagreement"
            # Small bounded drift correction: never learn a sustained lean.
            quiet=relaxed and not mx and not mz and abs(dx)<.07 and abs(dz)<.10 and abs(di)<.18
            if quiet:
                if self.quiet_since is None:self.quiet_since=now
                if now-self.quiet_since>=1000:
                    alpha=1-math.exp(-dt/5000)
                    self.z0=max(self.z_anchor-.08,min(self.z_anchor+.08,self.z0+alpha*dz))
                    self.iz0=max(self.iz_anchor-.15,min(self.iz_anchor+.15,self.iz0+alpha*di))
            else:self.quiet_since=None
        else:
            self._motion[1]=self._pending[1]=self._counts[1]=0
            self.quiet_since=None
        self.last.update(lateral=dx,depth=dz,neutral_x=self.x0,neutral_z=self.z0,
                         depth_ready=self.z0 is not None,depth_reason=reason,
                         depth_image_delta=di,neutral_depth_image=self.iz0)
        return mx,0.,mz


# -------------------------------------------------- guarded lean V3.6
class GuardedLeanEstimator(StableLeanEstimator):
    """Conservative locomotion interlock, independent of finger/arm retargeting.

    Raised, clipped or unreliable pose wrists can bias the monocular shoulder
    and hip depth estimates together. Do not interpret that as locomotion.
    Once blocked, require lowered wrists and a continuous neutral dwell before
    allowing a new lean. No inference from hand gesture state or test labels.
    """
    def __init__(self,*args,rearm_ms=250,start_confirm_ms=180,max_frame_gap_ms=250,**kwargs):
        """Initialize guarded lean estimator with interlock timing parameters.

        Args:
            *args: Positional arguments forwarded to ``StableLeanEstimator``.
            rearm_ms: Continuous neutral dwell time in ms required to re-arm.
                Defaults to 250.
            start_confirm_ms: Continuous onset confirmation duration in ms.
                Defaults to 180.
            max_frame_gap_ms: Maximum allowed timestamp gap before re-locking.
                Defaults to 250.
            **kwargs: Keyword arguments forwarded to ``StableLeanEstimator``.
        """
        self.rearm_ms=rearm_ms
        self.start_confirm_ms=start_confirm_ms
        self.max_frame_gap_ms=max_frame_gap_ms
        super().__init__(*args,**kwargs)

    def reset(self):
        """Reset estimator state and disarm the locomotion interlock."""
        super().reset()
        self.locomotion_armed=False
        self.neutral_since=None
        self._intent_sign=[0,0]
        self._intent_since=[None,None]

    def clear_motion(self):
        """Clear active motion and pending onset-confirmation timers."""
        super().clear_motion()
        self._intent_sign=[0,0]
        self._intent_since=[None,None]

    def _confirm_intent(self,axis,value,now):
        """Require continuous onset evidence in source time before emitting motion.

        Stops (including guard closure) remain immediate.

        Args:
            axis: Axis index (0 for lateral, 1 for depth).
            value: Proposed shaped motion value on ``axis``.
            now: Current frame timestamp in milliseconds.

        Returns:
            float: ``value`` once sustained for ``start_confirm_ms``, else 0.0.
        """
        if abs(value)<=.01:
            self._intent_sign[axis]=0
            self._intent_since[axis]=None
            return 0.
        sign=1 if value>0 else -1
        if self._intent_sign[axis]!=sign:
            self._intent_sign[axis]=sign
            self._intent_since[axis]=now
        return value if now-self._intent_since[axis]>=self.start_confirm_ms else 0.

    @staticmethod
    def arms_gate(pose):
        """Check that shoulders, hips, and wrists are finite, in-frame, and lowered.

        Args:
            pose: Sequence of 33 pose landmarks, or ``None``.

        Returns:
            str | None: Blocking reason string if unsafe, otherwise ``None``.
        """
        if not pose or len(pose)!=33:return "body_lost"
        for i in (11,12,23,24,15,16):
            p=pose[i]
            if not all(isinstance(v,(int,float)) and math.isfinite(v) and 0<=v<=1
                       for v in (p.x,p.y)):
                return "landmarks_out_of_frame"
        if any(pose[i].visibility is None or not math.isfinite(pose[i].visibility)
               or pose[i].visibility<.55 for i in (15,16)):
            return "wrist_unreliable"
        if not StableLeanEstimator.relaxed(pose):return "arms_raised"
        return None

    def _lock(self,reason,progress=0.):
        """Disarm locomotion, clear motion state, and record guard telemetry.

        Args:
            reason: Human-readable guard reason recorded in ``self.last``.
            progress: Optional re-arm dwell fraction in ``[0.0, 1.0]``.

        Returns:
            tuple[float, float, float]: Always ``(0.0, 0.0, 0.0)``.
        """
        self.locomotion_armed=False
        self.clear_motion()
        self.last.update(locomotion_armed=False,motion_guard_reason=reason,
                         motion_rearm_progress=progress)
        return (0.,0.,0.)

    def update(self,pose,pose_world=None,aspect=4/3,timestamp_ms=None):
        """Update lean direction behind the arm, gap, and neutral-dwell interlock.

        Args:
            pose: Sequence of 33 normalized image-space pose landmarks, or ``None``.
            pose_world: Optional sequence of 33 metric world-space pose landmarks.
            aspect: Frame width-to-height ratio. Defaults to ``4/3``.
            timestamp_ms: Optional monotonic frame timestamp in milliseconds.

        Returns:
            tuple[float, float, float]: Confirmed ``(x, 0.0, z)`` direction vector.
        """
        prev=self.last_ts
        now=timestamp_ms if timestamp_ms is not None else (0 if prev is None else prev+33)
        proposed=super().update(pose,pose_world,aspect,now)
        reason="body_lost" if not self.valid else self.arms_gate(pose)
        if reason is not None or not self.calibrated:
            self.neutral_since=None
            return self._lock(reason or "calibrating")
        if prev is not None and (now<=prev or now-prev>self.max_frame_gap_ms):
            self.neutral_since=None
            return self._lock("frame_gap")
        if not self.locomotion_armed:
            dx=self.last.get("lateral")
            dz=self.last.get("depth")
            di=self.last.get("depth_image_delta")
            near_x=dx is not None and abs(dx)<=.65*self.dead_x
            # For lateral-only operation before depth calibration, x suffices.
            # Once calibrated, require its available depth cues to be neutral.
            near_z=(self.z0 is None or
                    (dz is not None and di is not None and
                     abs(dz)<=.65*self.dead_z and abs(di)<=.18))
            if not (near_x and near_z):
                self.neutral_since=None
                return self._lock("return_to_neutral")
            if self.neutral_since is None:self.neutral_since=now
            elapsed=now-self.neutral_since
            if elapsed<self.rearm_ms:
                return self._lock("neutral_dwell",elapsed/max(1,self.rearm_ms))
            self.clear_motion()
            self.locomotion_armed=True
            self.neutral_since=None
            self.last.update(locomotion_armed=True,motion_guard_reason="armed",motion_rearm_progress=1.)
            return (0.,0.,0.)
        self.last.update(locomotion_armed=True,motion_guard_reason="armed",motion_rearm_progress=1.)
        x=self._confirm_intent(0,proposed[0],now)
        z=self._confirm_intent(1,proposed[2],now)
        if (proposed[0] and not x) or (proposed[2] and not z):
            self.last["motion_guard_reason"]="confirming_lean"
        return x,0.,z



# ------------------------------------------------ locomotion V3.8
class ResponsiveLeanEstimator(GuardedLeanEstimator):
    """Cardinal torso-relative locomotion with independent neutral re-arm.

    Keep the raised-arm/body-loss interlock. Measure wrist height in each
    SIDE'S torso frame, rather than comparing it to the average shoulder
    height (which changes during a side lean). Depth is only enabled after
    a stable, lateral-neutral calibration and requires two agreeing cues.
    """
    def __init__(self,calib_frames=30,skip_frames=30,vis_min=.5,
                 dead_x=.15,full_x=.50,dead_z=.16,full_z=.50,
                 debounce=3,loss_reset_ms=1500,rearm_ms=220,
                 start_confirm_ms=180,max_frame_gap_ms=250):
        """Initialize responsive cardinal lean estimator parameters.

        Args:
            calib_frames: Neutral frames required for each baseline. Defaults to 30.
            skip_frames: Initial valid frames skipped before calibration. Defaults to 30.
            vis_min: Minimum shoulder/hip visibility. Defaults to 0.5.
            dead_x: Lateral lean deadzone. Defaults to 0.15.
            full_x: Lateral lean saturation threshold. Defaults to 0.50.
            dead_z: Forward depth lean deadzone. Defaults to 0.16.
            full_z: Depth lean saturation threshold. Defaults to 0.50.
            debounce: Legacy debounce parameter passed to superclass. Defaults to 3.
            loss_reset_ms: Body-loss duration in ms that invalidates calibration.
                Defaults to 1500.
            rearm_ms: Per-axis neutral dwell duration in ms before arming.
                Defaults to 220.
            start_confirm_ms: Continuous onset confirmation duration in ms.
                Defaults to 180.
            max_frame_gap_ms: Maximum allowed timestamp gap before re-locking.
                Defaults to 250.
        """
        super().__init__(calib_frames=calib_frames,skip_frames=skip_frames,
                         vis_min=vis_min,dead_x=dead_x,full_x=full_x,
                         dead_z=dead_z,full_z=full_z,debounce=debounce,
                         loss_reset_ms=loss_reset_ms,rearm_ms=rearm_ms,
                         start_confirm_ms=start_confirm_ms,max_frame_gap_ms=max_frame_gap_ms)
        self.dead_back=.16

    def reset(self):
        """Reset calibration, per-axis arming, quiet depth buffer, and active axis state."""
        super().reset()
        self._axis_ready=[False,False]
        self._neutral_at=[None,None]
        self._depth_seen_signs=set()
        self._quiet_depth=[]
        self._active_axis=None
        self._active_sign=0

    def clear_motion(self):
        """Clear active cardinal axis, direction sign, and underlying motion state."""
        super().clear_motion()
        self._active_axis=None
        self._active_sign=0

    @staticmethod
    def side_arms_gate(pose,aspect):
        """Check wrist visibility and height in each side's own torso frame.

        Avoids false blocks during a lateral lean by projecting each wrist onto
        its ipsilateral shoulder-to-hip vector.

        Args:
            pose: Sequence of 33 pose landmarks, or ``None``.
            aspect: Frame width-to-height ratio.

        Returns:
            str | None: Blocking reason string if unsafe, otherwise ``None``.
        """
        if not pose or len(pose)!=33:return "body_lost"
        for sh,hip,el,wr in ((11,23,13,15),(12,24,14,16)):
            a,b,c,d=(pose[i] for i in (sh,hip,el,wr))
            if not all(isinstance(v,(int,float)) and math.isfinite(v) and 0<=v<=1
                       for p in (a,b,d) for v in (p.x,p.y)):
                return "landmarks_out_of_frame"
            ux,uy=(b.x-a.x)*aspect,b.y-a.y
            den=ux*ux+uy*uy
            if den<.0025:return "body_lost"
            projection=lambda p:((p.x-a.x)*aspect*ux+(p.y-a.y)*uy)/den
            h=projection(d)
            v=d.visibility if d.visibility is not None and math.isfinite(d.visibility) else 0.
            # A moderate wrist observation can be supported by a visible
            # lower elbow; never infer a missing or raised wrist as lowered.
            supported=(v>=.38 and c.visibility is not None and
                       math.isfinite(c.visibility) and c.visibility>=.65 and
                       all(math.isfinite(u) and 0<=u<=1 for u in (c.x,c.y)) and
                       projection(c)>=.32 and h>=.78)
            if v<.55 and not supported:return "wrist_unreliable"
            if h<.55:return "arms_raised"
        return None

    def _blocked(self,reason):
        """Disarm both axes, clear quiet depth history, and lock locomotion.

        Args:
            reason: Blocking reason recorded in ``self.last``.

        Returns:
            tuple[float, float, float]: Always ``(0.0, 0.0, 0.0)``.
        """
        self._quiet_depth=[]
        self.quiet_since=None
        self._axis_ready=[False,False]
        self._neutral_at=[None,None]
        return self._lock(reason)

    def _announce(self,reason,depth_reason):
        """Update ``self.last`` with current arming, guard, and depth-corroboration status.

        Args:
            reason: Overall locomotion guard status string.
            depth_reason: Depth-corroboration status string.
        """
        self.locomotion_armed=any(self._axis_ready)
        self.last.update(locomotion_armed=self.locomotion_armed,
                         motion_guard_reason=reason,
                         motion_rearm_progress=1. if self.locomotion_armed else 0.,
                         lateral_armed=self._axis_ready[0],depth_armed=self._axis_ready[1],
                         depth_reason=depth_reason)

    def update(self,pose,pose_world=None,aspect=4/3,timestamp_ms=None):
        """Compute cardinal torso-relative direction with independent per-axis re-arm.

        Args:
            pose: Sequence of 33 normalized image-space pose landmarks, or ``None``.
            pose_world: Optional sequence of 33 metric world-space pose landmarks.
            aspect: Frame width-to-height ratio. Defaults to ``4/3``.
            timestamp_ms: Optional monotonic frame timestamp in milliseconds.

        Returns:
            tuple[float, float, float]: Cardinal ``(x, 0.0, 0.0)`` or
            ``(0.0, 0.0, z)`` direction vector, or ``(0.0, 0.0, 0.0)``.
        """
        zero=(0.,0.,0.)
        prev=self.last_ts
        now=timestamp_ms if timestamp_ms is not None else (0 if prev is None else prev+33)
        gap=prev is not None and (now<=prev or now-prev>self.max_frame_gap_ms)
        if self.last_valid_ts is not None and now-self.last_valid_ts>=self.loss_reset_ms:
            self.reset()
        self.last_ts=now
        m=self._lean(pose,pose_world,aspect)
        self.valid=m is not None
        self.last={"mode":"lean","valid":self.valid,"depth_ready":self.z0 is not None,
                   "depth_calibration_progress":1. if self.z0 is not None else min(1.,len(self.depth_samples)/self.calib_frames),
                   "depth_calibration_reason":"ready" if self.z0 is not None else "settling",
                   "lateral_armed":False,"depth_armed":False,"depth_reason":"calibrating",
                   "neutral_x":self.x0,"neutral_z":self.z0,"neutral_depth_image":self.iz0}
        if not m:
            self._samples.clear();self.depth_samples.clear()
            self.last.update(depth_ready=False,depth_calibration_reason="body_lost",
                             depth_calibration_progress=0.,depth_reason="body_lost")
            return self._blocked("body_lost")
        self.last_valid_ts=now
        x,z,sw,dy=m
        iz=self.image_depth(pose,aspect)
        reason=self.side_arms_gate(pose,aspect)
        if self._skip>0:
            self._skip-=1
            return self._blocked(reason or "calibrating")
        if not self.calibrated:
            # Lateral neutral requires stable torso; arms need not be seen yet.
            self._samples.append((x,sw,dy));self._samples=self._samples[-self.calib_frames:]
            if len(self._samples)==self.calib_frames:
                mx,ms,md=(median(p[i] for p in self._samples) for i in range(3))
                if abs(mx)<=.30 and all(abs(p[0]-mx)<=.09 and abs(p[1]/ms-1)<=.12 and abs(p[2]/md-1)<=.12 for p in self._samples):
                    self.x0,self.sw0=mx,ms
            if not self.calibrated:return self._blocked(reason or "calibrating")
        dx=x-self.x0
        if self.z0 is None:
            # The original absolute .30/.8 caps rejected the user's upright
            # posture. Accept a bounded, stable neutral offset, but never
            # finish depth calibration while establishing a lateral lean.
            status="collecting"
            if reason is None and not gap and abs(dx)<=.12 and z is not None and iz is not None and abs(z)<=.43 and abs(iz)<=1.20:
                self.depth_samples.append((z,iz,sw,dy));self.depth_samples=self.depth_samples[-self.calib_frames:]
                if len(self.depth_samples)==self.calib_frames:
                    mz,mi,ms,md=(median(p[i] for p in self.depth_samples) for i in range(4))
                    if all(abs(p[0]-mz)<=.12 and abs(p[1]-mi)<=.26 and abs(p[2]/ms-1)<=.12 and abs(p[3]/md-1)<=.12 for p in self.depth_samples):
                        self.z0=self.z_anchor=mz;self.iz0=self.iz_anchor=mi
                    else:status="unstable_pose"
            else:
                self.depth_samples.clear()
                status="lower_arms" if reason else "missing_depth" if z is None or iz is None else "stand_upright"
            self.last.update(depth_calibration_reason="ready" if self.z0 is not None else status,
                             depth_calibration_progress=1. if self.z0 is not None else min(1.,len(self.depth_samples)/self.calib_frames))
        dz=z-self.z0 if z is not None and self.z0 is not None else None
        di=iz-self.iz0 if iz is not None and self.iz0 is not None else None
        self.last.update(lateral=dx,depth=dz,neutral_x=self.x0,neutral_z=self.z0,
                         neutral_depth_image=self.iz0,depth_image_delta=di,depth_ready=self.z0 is not None)
        if reason or gap:return self._blocked(reason or "frame_gap")
        # A depth offset must not prevent left/right re-arm. Each axis
        # requires its OWN neutral dwell. Depth additionally needs lateral
        # neutrality so monocular sideways/depth coupling doesn't arm it.
        neutral=[abs(dx)<=.105,dz is not None and di is not None and
                 abs(dx)<=.105 and abs(dz)<=.115 and abs(di)<=.35]
        for i in range(2):
            if not self._axis_ready[i]:
                if not neutral[i]:self._neutral_at[i]=None
                else:
                    if self._neutral_at[i] is None:self._neutral_at[i]=now
                    if now-self._neutral_at[i]>=self.rearm_ms:self._axis_ready[i]=True
        if dz is None or di is None:
            self._axis_ready[1]=False;self._neutral_at[1]=None
        if not any(self._axis_ready):
            self.clear_motion()
            self._announce("neutral_dwell" if any(neutral) else "return_to_neutral","depth_not_armed")
            return zero
        # Single time-based onset, avoiding stacked frame + time delays.
        # Faster start is still >=180ms of continuously supported evidence.
        active=self._active_axis
        sign=self._active_sign
        x_limit=self.dead_x*(.65 if active==0 and dx*sign>0 else 1.)
        z_dead=self.dead_back if dz is not None and dz<0 else self.dead_z
        z_limit=z_dead*(.65 if active==1 and dz is not None and dz*sign>0 else 1.)
        eligible_x=self._axis_ready[0] and abs(dx)>x_limit
        active_depth=active==1 and dz is not None and dz*sign>0
        corroborated=dz is not None and di is not None and dz*di>0 and abs(di)>=(.12 if active_depth else (.19 if dz<0 else .23))
        eligible_z=self._axis_ready[1] and corroborated and abs(dz)>z_limit
        # Four cardinal controls. Prefer meaningful lateral tilt to spurious
        # coupled depth from camera yaw; a much stronger depth lean can win.
        candidate=None
        if eligible_x and eligible_z:
            candidate=1 if abs(dz/z_dead)>1.7*abs(dx/self.dead_x) else 0
        elif eligible_x:candidate=0
        elif eligible_z:candidate=1
        depth_reason="depth_not_armed" if not self._axis_ready[1] else "corroborated" if corroborated else "depth_disagreement"
        if candidate is None:
            self.clear_motion()
            # Bounded neutral-drift correction only during quiet, supported
            # sub-threshold torso evidence. Never learn a confirmed lean,
            # a raised arm or a missing/degraded body observation.
            quiet=(len(self._depth_seen_signs)==2 and dz is not None and di is not None and abs(dx)<=.09 and
                   abs(dz)<=.12 and abs(di)<=.50)
            if quiet:
                self._quiet_depth.append((now,z,iz))
                self._quiet_depth=[p for p in self._quiet_depth if now-p[0]<=1600]
                zs=[p[1] for p in self._quiet_depth];ims=[p[2] for p in self._quiet_depth]
                # A slowly STARTING lean must not be absorbed into neutral.
                if now-self._quiet_depth[0][0]>=1350 and max(zs)-min(zs)<=.045 and max(ims)-min(ims)<=.17:
                    dt=0 if prev is None else max(0,min(100,now-prev))
                    alpha=1-math.exp(-dt/1500)
                    self.z0=max(self.z_anchor-.12,min(self.z_anchor+.12,self.z0+alpha*(median(zs)-self.z0)))
                    self.iz0=max(self.iz_anchor-.45,min(self.iz_anchor+.45,self.iz0+alpha*(median(ims)-self.iz0)))
            else:self._quiet_depth=[]
            self._announce("armed",depth_reason);return zero
        self._quiet_depth=[]
        value=dx if candidate==0 else dz
        dead=self.dead_x if candidate==0 else z_dead
        full=self.full_x if candidate==0 else self.full_z
        new_sign=1 if value>0 else -1
        if active!=candidate or sign!=new_sign:
            self._active_axis=None;self._active_sign=0
            other=1-candidate
            self._intent_sign[other]=0;self._intent_since[other]=None
            shaped=_shape(value,.65*dead,full)
            if not self._confirm_intent(candidate,shaped,now):
                self._announce("confirming_lean",depth_reason);return zero
            self._active_axis=candidate;self._active_sign=new_sign
        if candidate==1:self._depth_seen_signs.add(new_sign)
        self._announce("armed",depth_reason)
        shaped=_shape(value,.65*dead,full)
        return (shaped,0.,0.) if candidate==0 else (0.,0.,shaped)


# --------------------------------------------------------------- engine
class GestureEngine:
    """TrackingResult -> keyword arguments for contract.control_event().

    Either hand can grab. `grabbing` is True while at least one hand grabs.
    "grab" is sent when the first hand grabs, "release" when the last one lets go.
    `direction` is ALWAYS the current lean (also while grabbing).

    Failure handling:
      - hand lost while grabbing: the grab is kept for `hand_hold_ms`, then an
        automatic "release" is sent (an object must never stay stuck).
      - lean mode: invalid/lost torso immediately stops movement.
      - legacy displacement: last direction is retained for pose_hold_ms.
    """

    SIDES = ("right", "left")

    def __init__(self, move=None, hand_hold_ms=500, pose_hold_ms=200, detector_factory=GrabDetector):
        """Initialize per-hand grab detectors, movement estimator, and hold timers.

        Args:
            move: Movement estimator instance. Defaults to a new
                ``TorsoLeanEstimator``.
            hand_hold_ms: Milliseconds to hold an active grab when a hand is
                lost before forcing an automatic release. Defaults to 500.
            pose_hold_ms: Milliseconds to retain last direction after body loss
                in legacy displacement mode. Defaults to 200.
            detector_factory: Zero-argument callable constructing a grab
                detector per hand. Defaults to ``GrabDetector``.
        """
        self.grab = {s: detector_factory() for s in self.SIDES}
        self.move = move or TorsoLeanEstimator()
        self.hand_hold_ms, self.pose_hold_ms = hand_hold_ms, pose_hold_ms
        self._grabbing = False
        self._holder = None                       # hand currently holding
        self._hand_lost_at = {s: None for s in self.SIDES}
        self._pose_lost_at = None
        self._last_direction = (0.0, 0.0, 0.0)
        self._last_score = {s: 0.0 for s in self.SIDES}
        self.debug = {}

    def update(self, result, aspect=4 / 3):
        """Process one ``TrackingResult`` into ``control_event()`` keyword args.

        Updates both hand grab detectors with lost-hand timeout handling,
        computes body-lean movement direction, and populates ``self.debug`` with
        diagnostic telemetry.

        Args:
            result: Per-frame ``TrackingResult`` (already swapped to anatomical
                left/right if applicable).
            aspect: Frame width-to-height ratio. Defaults to ``4/3``.

        Returns:
            dict: Keyword arguments matching ``contract.control_event`` (``action``,
            ``direction``, ``hand``, ``confidence``, ``tracking_ok``, ``grabbing``).
        """
        now = result.timestamp_ms
        pose = result.pose
        edges, ratios, reasons, evidence = {}, {}, {}, {}

        # ---- hands (with lost-hand handling) ----
        for side in self.SIDES:
            hand = getattr(result, f"{side}_hand")
            det = self.grab[side]
            if hand:
                world = getattr(result, f"{side}_hand_world", None)
                finite=lambda a: bool(a and len(a)==21 and all(isinstance(v,(int,float)) and math.isfinite(v) for p in a for v in (p.x,p.y,p.z)))
                if isinstance(det,SplitGrabDetector) and not finite(hand):
                    hand=None
                use_world = bool(hand and world and len(world) == 21 and
                                 (not isinstance(det,SplitGrabDetector) or finite(world)) and
                                 .018 < _dist(world[WRIST], world[MIDDLE_MCP], 1, True) < .22)
                if hand and isinstance(det,HybridGrabDetector) and GrabDetector.pinch_ratio(hand,aspect,False) is None:
                    hand=None
                if hand:
                    pts, scale = (world, 1.0) if use_world else (hand, aspect)
                    rr=(GrabDetector.pinch_ratio(pts, scale, use_world), GrabDetector.fist_ratio(pts, scale, use_world))
                    if isinstance(det,SplitGrabDetector) and any(v is None or not math.isfinite(v) for v in rr):
                        hand=None
                    else:
                        ratios[side]=rr
            if hand:
                self._hand_lost_at[side] = None
                self._last_score[side] = getattr(result, f"{side}_score")
                e = (det.update_observations(hand, world if use_world else None, aspect)
                     if isinstance(det,HybridGrabDetector) else det.update(pts, scale, use_world))
                if isinstance(det,HybridGrabDetector):evidence[side]=dict(det.evidence)
                if e:
                    edges[side] = e
                    reasons[side] = "gesture"
            elif det.active:
                det.interrupt()  # debounce requires consecutive valid observations
                if self._hand_lost_at[side] is None:
                    self._hand_lost_at[side] = now
                elif now - self._hand_lost_at[side] >= self.hand_hold_ms:
                    det.reset()                    # automatic release
                    self._hand_lost_at[side] = None
                    edges[side] = "release"
                    reasons[side] = "hand_timeout"
            else:
                det.interrupt()
                self._hand_lost_at[side] = None

        grabbing_now = any(d.active for d in self.grab.values())
        score = lambda s: getattr(result, f"{s}_score") or self._last_score[s]
        grab_sides = [s for s, e in edges.items() if e == "grab"]
        release_sides = [s for s, e in edges.items() if e == "release"]

        edge_action = edge_hand = None
        if not self._grabbing and grabbing_now and grab_sides:
            edge_action, edge_hand = "grab", max(grab_sides, key=score)
        elif self._grabbing and not grabbing_now and release_sides:
            edge_action, edge_hand = "release", release_sides[0]

        active = [s for s in self.SIDES if self.grab[s].active]
        if edge_action == "grab":
            self._holder = edge_hand
        elif self._holder not in active:
            self._holder = active[0] if active else None

        # ---- body (with lost-body handling) ----
        if pose:
            self._pose_lost_at = None
            if isinstance(self.move, StableLeanEstimator):
                direction = self.move.update(pose, getattr(result, "pose_world", None), aspect, now)
                tracking_ok = self.move.valid
            elif isinstance(self.move, TorsoLeanEstimator):
                direction = self.move.update(pose, getattr(result, "pose_world", None), aspect)
                tracking_ok = self.move.valid
            else:
                direction = self.move.update(pose)
                tracking_ok = self.move._measure(pose) is not None
            self._last_direction = direction
        else:
            if isinstance(self.move, TorsoLeanEstimator):
                # Stop locomotion immediately when torso evidence disappears.
                self.move.update(None,timestamp_ms=now) if isinstance(self.move,StableLeanEstimator) else self.move.update(None)
                self._last_direction = (0., 0., 0.)
            if self._pose_lost_at is None:
                self._pose_lost_at = now
            if now - self._pose_lost_at < self.pose_hold_ms:
                direction, tracking_ok = self._last_direction, not isinstance(self.move, TorsoLeanEstimator)
            else:
                direction, tracking_ok = (0.0, 0.0, 0.0), False
                self._last_direction = direction

        shoulder_vis = ((pose[L_SH].visibility + pose[R_SH].visibility) / 2.0
                        if pose else 0.0)

        if edge_action:
            action, confidence, hand = edge_action, score(edge_hand), edge_hand
        elif any(abs(v) > 0 for v in direction):
            action, confidence, hand = "move", shoulder_vis, self._holder
        else:
            action, confidence, hand = "idle", shoulder_vis, self._holder

        self._grabbing = grabbing_now
        self.debug = {"ratios": ratios,
                      "hand_evidence": evidence,
                      "hand_edges": edges,
                      "hand_edge_reasons": reasons,
                      "calibrated": self.move.calibrated,
                      "waiting": self.move.waiting,
                      "progress": self.move.progress,
                      "move": self.move.last,
                      "body_valid": tracking_ok,
                      "gesture_reason": reasons.get(edge_hand),
                      "hand_active": {s: d.active for s,d in self.grab.items()}}
        return {
            "action": action,
            "direction": direction,
            "hand": hand,
            "confidence": confidence,
            "tracking_ok": tracking_ok,
            "grabbing": grabbing_now,
        }


# ------------------------------------------------------------ self-test
def _self_test():
    from collections import namedtuple
    from types import SimpleNamespace
    P = namedtuple("P", "x y z")
    PP = namedtuple("PP", "x y z visibility")

    def fake_hand(pinch=None, fist=2.0):
        """palm length = 0.2. `fist` = fingertip/knuckle ratio (2.0 = open)."""
        pts = [P(0.5, 0.5, 0.0)] * 21
        pts[WRIST] = P(0.5, 0.8, 0.0)
        for m in MCPS:
            pts[m] = P(0.5, 0.6, 0.0)
        tip_y = 0.8 - 0.2 * fist
        for t in TIPS:
            pts[t] = P(0.5, tip_y, 0.0)
        tx = 0.9 if pinch is None else 0.5 + pinch * 0.2
        pts[THUMB_TIP] = P(tx, tip_y, 0.0)
        return pts

    # pinch: open -> pinch -> in-between (hysteresis) -> open
    det = GrabDetector()
    hands = ([fake_hand()] * 5 + [fake_hand(pinch=0.1)] * 5 +
             [fake_hand(pinch=0.4)] * 5 + [fake_hand(pinch=0.8)] * 5)
    got = [e for e in (det.update(h) for h in hands) if e]
    assert got == ["grab", "release"], got
    print("pinch test OK:", got)

    # fist: open -> fist -> in-between (hysteresis) -> open
    det = GrabDetector()
    hands = ([fake_hand(fist=2.0)] * 5 + [fake_hand(fist=0.8)] * 5 +
             [fake_hand(fist=1.25)] * 5 + [fake_hand(fist=2.0)] * 5)
    got = [e for e in (det.update(h) for h in hands) if e]
    assert got == ["grab", "release"], got
    print("fist test OK:", got)

    def fake_pose(cx, sw, fh=0.0):
        """fh = face height (eyes->mouth). 0.0 means the face is unusable."""
        pts = [PP(0.5, 0.5, 0.0, 1.0)] * 33
        pts[L_SH] = PP(cx - sw / 2, 0.4, 0.0, 1.0)
        pts[R_SH] = PP(cx + sw / 2, 0.4, 0.0, 1.0)
        pts[2] = PP(0.45, 0.3, 0.0, 1.0)
        pts[5] = PP(0.55, 0.3, 0.0, 1.0)
        pts[9] = PP(0.47, 0.3 + fh, 0.0, 1.0)
        pts[10] = PP(0.53, 0.3 + fh, 0.0, 1.0)
        return pts

    # get-ready countdown: frames during the countdown must NOT be used
    mv = MoveEstimator(skip_frames=10)
    for _ in range(10):
        mv.update(fake_pose(0.9, 0.5))               # "leaning in" while reading
    assert mv.waiting is False and not mv.calibrated
    for _ in range(30):
        mv.update(fake_pose(0.5, 0.2))               # relaxed posture
    assert mv.calibrated and abs(mv.sw0 - 0.2) < 1e-6, mv.sw0
    print("countdown test OK")

    # shoulders only (face unusable)
    mv = MoveEstimator(skip_frames=0, debounce=1, full_z=.25)
    for _ in range(30):
        mv.update(fake_pose(0.5, 0.2))
    assert mv.calibrated and mv.fh0 is None
    assert mv.update(fake_pose(0.5, 0.2)) == (0.0, 0.0, 0.0)
    x, _, z = mv.update(fake_pose(0.6, 0.2))        # lean right
    assert abs(x - 1.0) < 1e-3 and z == 0.0, (x, z)
    x, _, z = mv.update(fake_pose(0.5, 0.25))       # closer (shoulders +25%)
    assert x == 0.0 and abs(z - 1.0) < 1e-3, (x, z)
    x, _, z = mv.update(fake_pose(0.5, 0.1))        # farther (shoulders -50%)
    assert abs(z + 1.0) < 1e-3, z
    x, _, z = mv.update(fake_pose(0.48, 0.2))       # small shift = inside deadzone
    assert x == 0.0, x
    print("move test (shoulders) OK")

    # shoulders + face
    mv = MoveEstimator(skip_frames=0, debounce=1, full_z=.25)
    for _ in range(30):
        mv.update(fake_pose(0.5, 0.2, 0.05))
    assert mv.calibrated and mv.fh0 is not None
    x, _, z = mv.update(fake_pose(0.5, 0.2, 0.075))  # shoulders +0%, face +50%
    assert z == 0.0, z  # face-only change must not trigger a step
    x, _, z = mv.update(fake_pose(0.5, 0.2, 0.05))   # back to neutral
    assert z == 0.0, z
    print("move test (shoulders + face) OK")

    open_h, pinch_h = fake_hand(), fake_hand(pinch=0.1)
    NEUTRAL = fake_pose(0.5, 0.2, 0.05)

    def frame(eng, left, right, ts, pose="neutral"):
        return eng.update(SimpleNamespace(
            timestamp_ms=ts, pose=NEUTRAL if pose == "neutral" else pose,
            left_hand=left, right_hand=right, left_score=0.9, right_score=0.9))

    def new_engine():
        eng = GestureEngine()
        eng.move = mv
        return eng

    # engine: two hands, one event per transition
    eng = new_engine()
    actions = []
    seq = ([(None, open_h)] * 4 +
           [(open_h, pinch_h)] * 4 +       # right grabs
           [(pinch_h, pinch_h)] * 4 +      # left grabs too: no new event
           [(open_h, pinch_h)] * 4 +       # left lets go: still grabbing
           [(open_h, open_h)] * 4)         # right lets go: release
    for i, (left, right) in enumerate(seq):
        out = frame(eng, left, right, i * 33)
        actions.append((out["action"], out["hand"], out["grabbing"]))
    events = [a for a in actions if a[0] in ("grab", "release")]
    assert events == [("grab", "right", True), ("release", "right", False)], events
    print("engine test OK:", events)

    # hand lost while grabbing: kept 500 ms, then automatic release
    eng = new_engine()
    outs = [frame(eng, None, pinch_h, i * 50) for i in range(4)]       # grab
    outs += [frame(eng, None, None, i * 50) for i in range(4, 20)]     # hand lost
    events = [(o["action"], o["hand"]) for o in outs
              if o["action"] in ("grab", "release")]
    assert events == [("grab", "right"), ("release", "right")], events
    assert outs[13]["grabbing"]                                        # 450 ms
    assert outs[14]["action"] == "release" and not outs[14]["grabbing"]  # 500 ms
    print("lost-hand release test OK")

    # short flicker (100 ms): the grab must survive
    eng = new_engine()
    outs = [frame(eng, None, pinch_h, i * 50) for i in range(4)]
    outs += [frame(eng, None, None, i * 50) for i in (4, 5)]
    outs += [frame(eng, None, pinch_h, i * 50) for i in range(6, 10)]
    assert all(o["action"] != "release" for o in outs)
    assert outs[-1]["grabbing"]
    print("hand flicker test OK")

    # body lost: direction held 200 ms, then zero + tracking_ok False
    eng = new_engine()
    out = frame(eng, None, None, 0, pose=fake_pose(0.6, 0.2, 0.05))    # lean right
    assert out["direction"][0] > 0.99 and out["tracking_ok"]
    out = frame(eng, None, None, 100, pose=None)                       # lost
    assert out["direction"][0] > 0.99 and out["tracking_ok"]
    out = frame(eng, None, None, 250, pose=None)                       # 150 ms
    assert out["direction"][0] > 0.99 and out["tracking_ok"]
    out = frame(eng, None, None, 320, pose=None)                       # 220 ms
    assert out["direction"] == (0.0, 0.0, 0.0) and not out["tracking_ok"]
    out = frame(eng, None, None, 400)                                  # back
    assert out["tracking_ok"]
    print("lost-body test OK")


if __name__ == "__main__":
    _self_test()