""" real-time tracking module (main entry point).

camera -> Tracker (MediaPipe pose + hands, smoothing)
       -> GestureEngine (grab / release / move direction, failure handling)
       -> sinks (WebSocket stream, JSON-lines recording, console)

Every frame produces one `control` message (contract v1.0).
Every Nth frame also produces one `landmarks` message.

Examples:
    python run_tracking.py                         # preview window only
    python run_tracking.py --ws                    # + WebSocket ws://localhost:8765
    python run_tracking.py --ws --record out.jsonl # + save every message to a file
    python run_tracking.py --no-preview --ws       # headless
    python run_tracking.py --duration 60           # stop by itself after 60 s

Keys in the preview window:  q = quit,  c = re-calibrate
"""
import argparse
import copy
import dataclasses
import time

from contract import control_event, landmarks_message
from hand_identity import stabilize_hands
# The model labels the hands the other way round in our setup
# (your real right hand arrived as "left"), so we swap them once, here.
SWAP_HANDS = True


def swap_hands(result):
    """Return a copy of a tracking result with left and right hands exchanged.

    Swaps ``left_hand``/``right_hand``, ``left_score``/``right_score``, and
    ``left_hand_world``/``right_hand_world`` (when present).

    Args:
        result: Per-frame ``TrackingResult`` dataclass or compatible object.

    Returns:
        Shallow copy of ``result`` with left and right hand fields swapped.
    """
    changes = dict(left_hand=result.right_hand, right_hand=result.left_hand,
                   left_score=result.right_score, right_score=result.left_score)
    if hasattr(result, "left_hand_world"):
        changes.update(left_hand_world=result.right_hand_world, right_hand_world=result.left_hand_world)
    if dataclasses.is_dataclass(result):
        return dataclasses.replace(result, **changes)
    new = copy.copy(result)
    for k, v in changes.items():
        setattr(new, k, v)
    return new


class Stats:
    """Collects frame latency, FPS, and detection-rate statistics.

    Attributes:
        latency_ms (list[float]): Per-frame tracker + gesture processing times in ms.
        frame_dt_ms (list[float]): Intervals between consecutive recorded frames in ms.
        body_ok (int): Count of frames with a detected pose.
        hand_ok (int): Count of frames with at least one detected hand.
        frames (int): Total number of recorded frames.
    """

    def __init__(self):
        """Initialize empty latency, frame-interval, and detection counters."""
        self.latency_ms = []        # tracker + gesture processing time per frame
        self.frame_dt_ms = []       # time between consecutive frames
        self.body_ok = 0
        self.hand_ok = 0
        self.frames = 0
        self._last = None

    def record(self, now_s, latency_ms, has_body, has_hand):
        """Record metrics for a single processed frame.

        Args:
            now_s: Current monotonic timestamp in seconds.
            latency_ms: Processing duration for this frame in milliseconds.
            has_body: Truthy if a body pose was detected.
            has_hand: Truthy if at least one hand was detected.
        """
        if self._last is not None:
            self.frame_dt_ms.append((now_s - self._last) * 1000.0)
        self._last = now_s
        self.latency_ms.append(latency_ms)
        self.frames += 1
        self.body_ok += bool(has_body)
        self.hand_ok += bool(has_hand)

    def summary(self):
        """Format aggregate latency, FPS, and detection-rate statistics.

        Returns:
            str: Multi-line summary string, or ``"no frames processed"`` if empty.
        """
        if not self.frames:
            return "no frames processed"
        lat = sorted(self.latency_ms)
        p95 = lat[min(len(lat) - 1, int(0.95 * len(lat)))]
        out = [f"frames: {self.frames}",
               f"latency ms  mean {sum(lat) / len(lat):.1f}  p95 {p95:.1f}  max {lat[-1]:.1f}"]
        if self.frame_dt_ms:
            fps = [1000.0 / d for d in self.frame_dt_ms if d > 0]
            mean_fps = 1000.0 * len(self.frame_dt_ms) / sum(self.frame_dt_ms)
            out.append(f"FPS         mean {mean_fps:.1f}  min {min(fps):.1f}  max {max(fps):.1f}")
        out.append(f"body detected in {100.0 * self.body_ok / self.frames:.1f}% of frames, "
                   f"at least one hand in {100.0 * self.hand_ok / self.frames:.1f}%")
        return "\n".join(out)


class Pipeline:
    """Processes one frame into contract messages without camera or UI coupling.

    Attributes:
        tracker: Frame tracker exposing ``process(frame_bgr, ts_ms)``.
        engine: Gesture engine exposing ``update(result, aspect)``.
        sink: Message sink exposing ``send(message)``.
        landmarks_every (int): Emit a landmarks message every N frames (0 disables).
        clock (Callable[[], float]): High-resolution clock returning seconds.
        legacy_contract (bool): Omit optional v3.2 telemetry and world-hand fields.
        manual_calibration_reset (bool): Flag emitted once after a manual reset.
        stats (Stats): Running latency, FPS, and detection counters.
        last_event (dict | None): Most recently emitted control event.
        last_result: Most recent ``TrackingResult`` after hand swap/stabilization.
    """

    def __init__(self, tracker, engine, sink, landmarks_every=3, clock=time.perf_counter, legacy_contract=False):
        """Initialize the per-frame tracking pipeline.

        Args:
            tracker: Tracker instance implementing ``process(frame_bgr, ts_ms)``.
            engine: Gesture engine implementing ``update(result, aspect)``.
            sink: Sink instance implementing ``send(message)``.
            landmarks_every: Emit a landmarks message every N frames (0 = never).
                Defaults to 3.
            clock: Callable returning monotonic seconds for latency measurement.
                Defaults to ``time.perf_counter``.
            legacy_contract: If True, omit optional telemetry and world-hand
                fields for strict v1.0 consumers. Defaults to False.
        """
        self.tracker, self.engine, self.sink = tracker, engine, sink
        self.landmarks_every = landmarks_every
        self.clock = clock
        self.legacy_contract = legacy_contract
        self.manual_calibration_reset = False
        self.stats = Stats()
        self._n = 0
        self.last_event = None
        self.last_result = None
        self._last_ts = None
        self._fps = None

    def step(self, frame_bgr, ts_ms):
        """Process one mirrored BGR frame and send contract messages to ``sink``.

        Always emits one ``control`` event and emits a ``landmarks`` message
        every ``landmarks_every`` frames (when non-zero).

        Args:
            frame_bgr: Mirrored (``cv2.flip``) BGR frame array.
            ts_ms: Strictly increasing frame timestamp in milliseconds.

        Returns:
            dict: The emitted contract v1.0 ``control`` event message.
        """
        t0 = self.clock()
        result = self.tracker.process(frame_bgr, ts_ms)
        if SWAP_HANDS:
            result = swap_hands(result)
        h, w = frame_bgr.shape[:2]
        identity_corrections = stabilize_hands(result, w / h) if getattr(self.engine, "stabilize_identity", False) else 0
        state = self.engine.update(result, w / h)
        latency = (self.clock() - t0) * 1000.0
        if self._last_ts is not None and ts_ms > self._last_ts:
            instantaneous = 1000.0 / (ts_ms - self._last_ts)
            self._fps = instantaneous if self._fps is None else .9*self._fps + .1*instantaneous
        self._last_ts = ts_ms
        debug = self.engine.debug
        movement = debug.get("move", {})
        ratios = debug.get("ratios", {})
        active = debug.get("hand_active", {})
        metrics = {"processing_ms": round(latency, 3), "tracking_fps": round(self._fps, 2) if self._fps is not None else None,
                   "body_calibrated": self.engine.move.calibrated, "body_calibration_progress": self.engine.move.progress,
                   "move_mode": movement.get("mode", "displacement"),
                   "body_pose_valid": debug.get("body_valid"),
                   "lean_x": movement.get("lateral"), "lean_z": movement.get("depth"),
                   "neutral_x": movement.get("neutral_x"), "neutral_z": movement.get("neutral_z"),
                   "gesture_reason": debug.get("gesture_reason"),
                   "left_pinch_ratio": ratios.get("left", (None,None))[0],
                   "right_pinch_ratio": ratios.get("right", (None,None))[0],
                   "left_fist_ratio": ratios.get("left", (None,None))[1],
                   "right_fist_ratio": ratios.get("right", (None,None))[1],
                   "left_grabbing": active.get("left"), "right_grabbing": active.get("right"),
                   "depth_ready": movement.get("depth_ready"), "depth_reason": movement.get("depth_reason"),
                   "depth_image_delta": movement.get("depth_image_delta"), "neutral_depth_image": movement.get("neutral_depth_image"),
                   "identity_corrections": identity_corrections, "roi_recoveries": getattr(result,"roi_recoveries",0),
                   "roi_enabled": getattr(result,"roi_enabled",False), "roi_attempts": getattr(result,"roi_attempts",0),
                   "roi_processing_ms": round(getattr(result,"roi_processing_ms",0.),3),
                   "depth_calibration_progress": movement.get("depth_calibration_progress"),
                   "depth_calibration_reason": movement.get("depth_calibration_reason"),
                   "locomotion_armed": movement.get("locomotion_armed"),
                   "motion_guard_reason": movement.get("motion_guard_reason"),
                   "motion_rearm_progress": movement.get("motion_rearm_progress"),
                   "lateral_armed": movement.get("lateral_armed"),
                   "depth_armed": movement.get("depth_armed"),
                   "manual_calibration_reset": self.manual_calibration_reset}
        for side in ("left","right"):
            ev=debug.get("hand_evidence",{}).get(side,{})
            for k in ("pinch_2d","pinch_3d","palm_area","index_bend","pinch_evidence","pinch_active","fist_active","handoff_pending"):
                metrics[f"{side}_{k}"]=ev.get(k)
            metrics[f"{side}_gesture_edge"]=debug.get("hand_edges",{}).get(side)
            metrics[f"{side}_gesture_reason"]=debug.get("hand_edge_reasons",{}).get(side)
        metrics["gesture_mode"]="hybrid_v38" if any(hasattr(d,"_handoff_frames") for d in self.engine.grab.values()) else "hybrid" if any(hasattr(d,"update_observations") for d in self.engine.grab.values()) else "legacy"
        self.manual_calibration_reset=False
        event = control_event(ts_ms, **state, metrics=None if self.legacy_contract else metrics)

        self.sink.send(event)
        if self.landmarks_every and self._n % self.landmarks_every == 0:
            extra = {} if self.legacy_contract else {
                "left_world": getattr(result, "left_hand_world", None),
                "right_world": getattr(result, "right_hand_world", None),
                "hand_scores": {"left": result.left_score, "right": result.right_score},
                "image_size": {"width": w, "height": h}}
            self.sink.send(landmarks_message(ts_ms, result.pose, result.pose_world,
                                              result.left_hand, result.right_hand, **extra))
        self._n += 1

        self.stats.record(self.clock(), latency, result.pose,
                          result.left_hand or result.right_hand)
        self.last_event, self.last_result = event, result
        return event


class ConsoleSink:
    """Sink that prints grab and release control events to stdout."""

    def send(self, message):
        """Print a formatted line for ``grab`` or ``release`` control events.

        Args:
            message: Tracking message dictionary.
        """
        if message["type"] == "control" and message["action"] in ("grab", "release"):
            print(f"[{message['timestamp'] / 1000:7.2f}s] {message['action'].upper():<8} "
                  f"hand={message['hand']} conf={message['confidence']:.2f}")

    def close(self):
        """No-op closing method satisfying the sink interface."""
        pass


def _draw_preview(cv2, frame, result, event, engine, fps):
    """Draw tracked landmarks and calibration/guard status overlays onto ``frame``.

    Args:
        cv2: OpenCV module reference.
        frame: Mutable BGR image array drawn on in place.
        result: ``TrackingResult`` containing pose and hand landmarks.
        event: Most recent emitted ``control`` event dictionary.
        engine: ``GestureEngine`` supplying debug calibration and mode state.
        fps: Smoothed frames-per-second display value.
    """
    h, w = frame.shape[:2]

    def px(p):
        return int(p.x * w), int(p.y * h)

    if result.pose:
        for i in (11, 12, 13, 14, 15, 16, 23, 24):
            if result.pose[i].visibility > 0.5:
                cv2.circle(frame, px(result.pose[i]), 4, (0, 255, 0), -1)
    for hand, color in ((result.left_hand, (255, 100, 0)), (result.right_hand, (0, 0, 255))):
        if hand:
            for p in hand:
                cv2.circle(frame, px(p), 2, color, -1)

    d = event["direction"]
    if engine.debug.get("waiting"):
        status = "GET READY - stand in your neutral position"
    elif not engine.debug.get("calibrated"):
        status = f"CALIBRATING {int(100 * engine.debug.get('progress', 0))}% - stay still"
    else:
        status = (f"{event['action'].upper()}  grabbing={event['grabbing']}"
                  f"  hand={event['hand']}")
    direction_name=("MIXED" if abs(d["x"])>.01 and abs(d["z"])>.01 else
                    "RIGHT" if d["x"]>.01 else "LEFT" if d["x"]<-.01 else
                    "FORWARD" if d["z"]>.01 else "BACK" if d["z"]<-.01 else "IDLE")
    lines = [status,
             f"{direction_name}: x={d['x']:+.2f} z={d['z']:+.2f}",
             f"tracking_ok={event['tracking_ok']}  FPS {fps:.0f}",
             f"motion={engine.debug.get('move', {}).get('mode', 'displacement')}  relative to hips"
             if engine.debug.get("move", {}).get("mode") == "lean" else "motion=displacement"]
    if engine.debug.get("move",{}).get("depth_ready") is not None:
        lines.append("Depth ready" if engine.debug["move"]["depth_ready"] else "Depth: lower arms and stand upright")
    metrics=event.get("metrics") or {}
    if metrics.get("depth_calibration_reason") and not metrics.get("depth_ready"):
        lines[-1]=f"Depth {100*(metrics.get('depth_calibration_progress') or 0):.0f}%: {metrics['depth_calibration_reason']}"
    if metrics.get("locomotion_armed") is not None:
        guard=metrics.get("motion_guard_reason")
        lines.insert(0,("Movement: confirming lean" if guard=="confirming_lean" else
                        "Movement: READY") if metrics["locomotion_armed"] else
                        "Movement LOCKED: "+str(guard).replace("_"," "))
        if metrics.get("lateral_armed") is not None:
            axes=f"X {'READY' if metrics['lateral_armed'] else 'WAIT'} / Z {'READY' if metrics['depth_armed'] else 'WAIT'}"
            lines[0]=(axes+" | "+str(guard).replace("_"," ")) if not metrics["locomotion_armed"] or guard=="confirming_lean" else axes
            if metrics.get("depth_ready") and not metrics.get("depth_armed"):
                lines[-1]="Depth: return upright and wait (Z)"
    cue_lines=[]
    if metrics.get("test_cue"):
        import textwrap
        cue_lines=textwrap.wrap(f"TEST: {metrics['test_cue']}",width=max(23,int((w-20)/12)))
        if metrics.get("test_remaining_ms") is not None:cue_lines.append(f"{metrics['test_remaining_ms']/1000:.1f}s left")
    for i, text in enumerate(cue_lines+lines):
        xy=(10,25+25*i)
        cv2.putText(frame,text,xy,cv2.FONT_HERSHEY_SIMPLEX,.65,(0,0,0),5,cv2.LINE_AA)
        cv2.putText(frame,text,xy,cv2.FONT_HERSHEY_SIMPLEX,.65,
                    (64,255,255) if i<len(cue_lines) else (255,255,255),2,cv2.LINE_AA)


def main():
    """Parse CLI arguments and run the real-time camera tracking loop.

    Raises:
        SystemExit: If ROI flags are used outside ``--mode fast`` or the
            selected camera cannot be opened.
    """
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--camera", type=int, default=0)
    ap.add_argument("--ws", action="store_true", help="broadcast over WebSocket")
    ap.add_argument("--host", default="localhost")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--record", metavar="FILE", help="save all messages as JSON lines")
    ap.add_argument("--landmarks-every", type=int, default=1,
                    help="send a landmarks message every N frames (0 = never)")
    ap.add_argument("--no-preview", action="store_true")
    ap.add_argument("--legacy-contract", action="store_true", help="omit V3.2 optional telemetry/world-hand fields for strict consumers")
    ap.add_argument("--duration", type=float, default=0, help="stop after N seconds")
    ap.add_argument("--move-mode", choices=["lean", "v36-lean", "v35-lean", "legacy-lean", "displacement"], default="lean",
                    help="lean = V3.8 responsive arm-safe locomotion; v36-lean = V3.6/V3.7 baseline; v35-lean = V3.5")
    ap.add_argument("--min-conf", type=float, default=0.5)
    ap.add_argument("--mode", choices=["fast", "safe"], default="fast",
                    help="fast = 1 person, safe = ignore other people in the frame")
    ap.add_argument("--gesture-mode", choices=["hybrid","v37","v36"], default="hybrid", help="V3.8 robust hybrid (default), V3.7 hybrid, or V3.6 baseline")
    ap.add_argument("--adaptive-hand-roi", action="store_true", help="opt-in rescue after sustained missed detection (fast mode)")
    ap.add_argument("--hand-roi", action="store_true", help="experimental pose-guided crop recovery (fast mode; extra inference)")
    ap.add_argument("--width", type=int, default=640)
    ap.add_argument("--height", type=int, default=480)
    args = ap.parse_args()
    if (args.hand_roi or args.adaptive_hand_roi) and args.mode!="fast":ap.error("--hand-roi requires --mode fast")

    import cv2
    from gestures import GestureEngine, MoveEstimator, TorsoLeanEstimator, StableLeanEstimator, GuardedLeanEstimator, ResponsiveLeanEstimator, SplitGrabDetector, HybridGrabDetector, ReliableHybridGrabDetector, GrabDetector
    from output import JsonLinesSink, MultiSink, WebSocketSink
    from tracker import Tracker

    sinks = [ConsoleSink()]
    if args.record:
        sinks.append(JsonLinesSink(args.record))
    if args.ws:
        sinks.append(WebSocketSink(args.host, args.port))
    sink = MultiSink(*sinks)

    cap = cv2.VideoCapture(args.camera)
    if not cap.isOpened():
        raise SystemExit(f"Cannot open camera {args.camera}. Close other apps that use it.")
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, args.width)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, args.height)
    print(f"Camera resolution: "
          f"{int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))}x"
          f"{int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))}")
    tracker = Tracker(min_conf=args.min_conf, mode=args.mode, hand_roi=args.hand_roi or args.adaptive_hand_roi, adaptive_roi=args.adaptive_hand_roi)
    engine = GestureEngine(move=ResponsiveLeanEstimator() if args.move_mode == "lean" else GuardedLeanEstimator() if args.move_mode=="v36-lean" else StableLeanEstimator() if args.move_mode == "v35-lean" else TorsoLeanEstimator() if args.move_mode == "legacy-lean" else MoveEstimator(),
                           detector_factory=(ReliableHybridGrabDetector if args.gesture_mode=="hybrid" and args.move_mode in ("lean","v36-lean") else HybridGrabDetector if args.gesture_mode=="v37" and args.move_mode in ("lean","v36-lean") else SplitGrabDetector) if args.move_mode in ("lean","v36-lean","v35-lean") else GrabDetector)
    engine.stabilize_identity = args.move_mode in ("lean","v36-lean","v35-lean")
    pipe = Pipeline(tracker, engine, sink, args.landmarks_every, legacy_contract=args.legacy_contract)

    print("Running. Keys: q = quit, c = re-calibrate" if not args.no_preview
          else "Running headless. Press Ctrl+C to stop.")
    t0 = time.perf_counter()
    fps = 0.0
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                print("Camera returned no frame - stopping.")
                break
            frame = cv2.flip(frame, 1)               # mirror BEFORE detection
            now = time.perf_counter()
            ts_ms = int((now - t0) * 1000)
            event = pipe.step(frame, ts_ms)

            dts = pipe.stats.frame_dt_ms
            if dts:
                fps = 0.9 * fps + 0.1 * (1000.0 / dts[-1]) if fps else 1000.0 / dts[-1]

            if not args.no_preview:
                _draw_preview(cv2, frame, pipe.last_result, event, engine, fps)
                cv2.imshow("Member 5 - tracking", frame)
                key = cv2.waitKey(1) & 0xFF
                if key == ord("q"):
                    break
                if key == ord("c"):
                    engine.move.reset()
                    pipe.manual_calibration_reset=True
            if args.duration and now - t0 >= args.duration:
                break
    except KeyboardInterrupt:
        pass
    finally:
        cap.release()
        cv2.destroyAllWindows()
        tracker.close()
        sink.close()
        print("\n--- summary ---")
        print(pipe.stats.summary())


# ------------------------------------------------------------ self-test
def _self_test():
    from types import SimpleNamespace as NS
    from gestures import GestureEngine, MoveEstimator, TorsoLeanEstimator, StableLeanEstimator, GuardedLeanEstimator, ResponsiveLeanEstimator, SplitGrabDetector, HybridGrabDetector, ReliableHybridGrabDetector, GrabDetector

    class FakeFrame:
        shape = (480, 640, 3)

    class FakeTracker:                       # never detects anyone
        def process(self, frame, ts_ms):
            return NS(timestamp_ms=ts_ms, pose=None, pose_world=None,
                      left_hand=None, right_hand=None, left_score=0.0, right_score=0.0)

    class ListSink:
        def __init__(self):
            self.msgs = []

        def send(self, m):
            self.msgs.append(m)

    sink = ListSink()
    pipe = Pipeline(FakeTracker(), GestureEngine(), sink, landmarks_every=3)
    for i in range(60):
        pipe.step(FakeFrame(), i * 33)
    control = [m for m in sink.msgs if m["type"] == "control"]
    lms = [m for m in sink.msgs if m["type"] == "landmarks"]
    assert len(control) == 60, len(control)          # one control message per frame
    assert len(lms) == 20, len(lms)                  # every 3rd frame
    assert all(not m["tracking_ok"] for m in control)  # no detected torso, no motion
    assert all(m["pose"] == [] for m in lms)
    assert [m["timestamp"] for m in control] == sorted(m["timestamp"] for m in control)
    assert "frames: 60" in pipe.stats.summary()

    sink2 = ListSink()
    pipe2 = Pipeline(FakeTracker(), GestureEngine(), sink2, landmarks_every=0)
    pipe2.step(FakeFrame(), 0)
    assert [m["type"] for m in sink2.msgs] == ["control"]
    print("pipeline test OK")


if __name__ == "__main__":
    import sys
    if "--selftest" in sys.argv:
        _self_test()
    else:
        main()