"""Local HTTP control server for human tracking (OpenAPI endpoints).

Exposes:
  GET  /tracking/status
  POST /tracking/start
  POST /tracking/stop

Starts the existing Tracker + GestureEngine + Pipeline + WebSocketSink in a
background thread so the browser client can control tracking over REST and then
connect to the returned WebSocket URL.

Run:
  python client/human_tracking/server.py --host 127.0.0.1 --port 8766
"""

import argparse
import os
import threading
import time
from typing import Literal, Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from output import WebSocketSink
from run_tracking import Pipeline, ConsoleSink
from output import MultiSink


class TrackingConfig(BaseModel):
    """Request payload configuring camera capture, tracker, and WebSocket stream.

    Attributes:
        camera: OpenCV camera device index (>= 0).
        width: Requested frame width in pixels (> 0).
        height: Requested frame height in pixels (> 0).
        ws_host: Host/interface for the tracking WebSocket server.
        ws_port: TCP port for the tracking WebSocket server (1..65535).
        landmarks_every: Emit a landmarks message every N frames (0 disables).
        min_conf: Minimum MediaPipe confidence threshold in ``[0.0, 1.0]``.
        mode: Tracker mode (``"fast"`` or ``"safe"``).
        move_mode: Locomotion estimator variant.
        gesture_mode: Grab detector variant.
        hand_roi: Enable experimental pose-guided ROI hand rescue.
        adaptive_hand_roi: Enable adaptive scheduling for ROI hand rescue.
        legacy_contract: Omit optional v3.2 telemetry and world-hand fields.
    """

    camera: int = Field(default=0, ge=0)
    width: int = Field(default=640, gt=0)
    height: int = Field(default=480, gt=0)
    ws_host: str = Field(default="127.0.0.1")
    ws_port: int = Field(default=8765, gt=0, le=65535)
    landmarks_every: int = Field(default=1, ge=0)
    min_conf: float = Field(default=0.5, ge=0.0, le=1.0)
    mode: Literal["fast", "safe"] = "fast"
    move_mode: Literal["lean", "v36-lean", "v35-lean", "legacy-lean", "displacement"] = "lean"
    gesture_mode: Literal["hybrid", "v37", "v36"] = "hybrid"
    hand_roi: bool = False
    adaptive_hand_roi: bool = False
    legacy_contract: bool = False


class TrackingStatus(BaseModel):
    """Status snapshot for the background tracking worker.

    Attributes:
        running: Whether the tracking thread is currently alive.
        ws_url: Active WebSocket URL while running, otherwise ``None``.
        error: Last worker startup or runtime error message, if any.
    """

    running: bool
    ws_url: Optional[str] = None
    error: Optional[str] = None


class CameraInfo(BaseModel):
    """Metadata describing an accessible camera device.

    Attributes:
        index: OpenCV camera index.
        name: Display name for the camera device.
    """

    index: int
    name: str


class CamerasResponse(BaseModel):
    """Response payload listing available camera devices.

    Attributes:
        cameras: Detected accessible cameras.
    """

    cameras: list[CameraInfo]


class TrackingWorker:
    """Manages a background camera-tracking thread and its latest JPEG preview frame."""

    def __init__(self) -> None:
        """Initialize synchronization primitives and empty worker state."""
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._ws_url: Optional[str] = None
        self._error: Optional[str] = None
        self._latest_jpeg: Optional[bytes] = None
        self._frame_seq: int = 0
        self._frame_cond = threading.Condition()

    def status(self) -> TrackingStatus:
        """Return current worker running state, WebSocket URL, and last error.

        Clears ``ws_url`` if the worker thread is no longer alive.

        Returns:
            TrackingStatus: Snapshot of the worker's state.
        """
        with self._lock:
            alive = self._thread is not None and self._thread.is_alive()
            if not alive:
                self._ws_url = None
            return TrackingStatus(running=alive, ws_url=self._ws_url, error=self._error)

    def get_frame(self, last_seq: int, timeout: float = 1.0) -> tuple[int, Optional[bytes]]:
        """Wait for a preview frame newer than ``last_seq``.

        Args:
            last_seq: Last frame sequence number already consumed by the caller.
            timeout: Maximum seconds to wait for a new frame. Defaults to 1.0.

        Returns:
            tuple[int, bytes | None]: Updated sequence number and JPEG-encoded
            frame bytes (or ``None`` if no frame has been captured yet).
        """
        with self._frame_cond:
            if self._frame_seq == last_seq:
                self._frame_cond.wait(timeout=timeout)
            return self._frame_seq, self._latest_jpeg

    def start(self, config: TrackingConfig) -> TrackingStatus:
        """Start the background tracking pipeline with the given configuration.

        If a worker thread is already alive, returns its current status without
        starting a second instance. Waits up to 15 seconds for initialization.

        Args:
            config: Camera, tracker, estimator, and WebSocket configuration.

        Returns:
            TrackingStatus: Running status including the active ``ws_url``.

        Raises:
            HTTPException: With status 400 if ROI options are requested outside
                ``mode='fast'``, or status 500 if worker startup fails.
        """
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return TrackingStatus(running=True, ws_url=self._ws_url, error=None)

            if (config.hand_roi or config.adaptive_hand_roi) and config.mode != "fast":
                raise HTTPException(
                    status_code=400,
                    detail="hand_roi and adaptive_hand_roi require mode='fast'.",
                )

            self._stop.clear()
            self._error = None
            ready = threading.Event()
            self._ws_url = f"ws://{config.ws_host}:{config.ws_port}"

            def run() -> None:
                cap = None
                tracker = None
                sink = None
                try:
                    import cv2
                    from gestures import (
                        GestureEngine,
                        GrabDetector,
                        GuardedLeanEstimator,
                        HybridGrabDetector,
                        MoveEstimator,
                        ReliableHybridGrabDetector,
                        ResponsiveLeanEstimator,
                        SplitGrabDetector,
                        StableLeanEstimator,
                        TorsoLeanEstimator,
                    )
                    from tracker import Tracker

                    cap = cv2.VideoCapture(config.camera)
                    if not cap.isOpened():
                        raise RuntimeError(
                            f"Cannot open camera {config.camera}. Close other apps using it."
                        )
                    cap.set(cv2.CAP_PROP_FRAME_WIDTH, config.width)
                    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, config.height)

                    tracker = Tracker(
                        min_conf=config.min_conf,
                        mode=config.mode,
                        hand_roi=config.hand_roi or config.adaptive_hand_roi,
                        adaptive_roi=config.adaptive_hand_roi,
                    )

                    move = (
                        ResponsiveLeanEstimator()
                        if config.move_mode == "lean"
                        else GuardedLeanEstimator()
                        if config.move_mode == "v36-lean"
                        else StableLeanEstimator()
                        if config.move_mode == "v35-lean"
                        else TorsoLeanEstimator()
                        if config.move_mode == "legacy-lean"
                        else MoveEstimator()
                    )
                    detector_factory = (
                        (
                            ReliableHybridGrabDetector
                            if config.gesture_mode == "hybrid"
                            and config.move_mode in ("lean", "v36-lean")
                            else HybridGrabDetector
                            if config.gesture_mode == "v37"
                            and config.move_mode in ("lean", "v36-lean")
                            else SplitGrabDetector
                        )
                        if config.move_mode in ("lean", "v36-lean", "v35-lean")
                        else GrabDetector
                    )
                    engine = GestureEngine(move=move, detector_factory=detector_factory)
                    engine.stabilize_identity = config.move_mode in (
                        "lean",
                        "v36-lean",
                        "v35-lean",
                    )

                    sink = MultiSink(ConsoleSink(), WebSocketSink(config.ws_host, config.ws_port))
                    pipe = Pipeline(
                        tracker,
                        engine,
                        sink,
                        config.landmarks_every,
                        legacy_contract=config.legacy_contract,
                    )

                    ready.set()
                    t0 = time.perf_counter()
                    while not self._stop.is_set():
                        ok, frame = cap.read()
                        if not ok:
                            raise RuntimeError("Camera returned no frame.")
                        frame = cv2.flip(frame, 1)
                        ts_ms = int((time.perf_counter() - t0) * 1000)
                        pipe.step(frame, ts_ms)
                        ok_jpg, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 70])
                        if ok_jpg:
                            with self._frame_cond:
                                self._latest_jpeg = buf.tobytes()
                                self._frame_seq += 1
                                self._frame_cond.notify_all()
                except Exception as exc:
                    with self._lock:
                        self._error = str(exc)
                        self._ws_url = None
                    ready.set()
                finally:
                    if cap is not None:
                        cap.release()
                    if tracker is not None:
                        tracker.close()
                    if sink is not None:
                        sink.close()

            self._thread = threading.Thread(target=run, name="tracking-worker", daemon=True)
            self._thread.start()

        ready.wait(timeout=15.0)
        current = self.status()
        if not current.running:
            raise HTTPException(
                status_code=500,
                detail=current.error or "Tracking worker failed to start.",
            )
        return current

    def stop(self) -> TrackingStatus:
        """Signal the tracking thread to stop, wait for exit, and clear cached frame.

        Returns:
            TrackingStatus: Stopped status preserving any recorded error.
        """
        with self._lock:
            thread = self._thread
            self._stop.set()
        if thread is not None and thread.is_alive():
            thread.join(timeout=5.0)
        with self._lock:
            self._thread = None
            self._ws_url = None
            self._latest_jpeg = None
            return TrackingStatus(running=False, ws_url=None, error=self._error)


def list_cameras(max_index: int = 5) -> list[CameraInfo]:
    """Probe camera indices ``0`` through ``max_index - 1`` via OpenCV.

    Args:
        max_index: Exclusive upper bound on camera indices to probe. Defaults to 5.

    Returns:
        list[CameraInfo]: Metadata entries for every camera index that opened.
    """
    import cv2

    found: list[CameraInfo] = []
    for idx in range(max_index):
        cap = cv2.VideoCapture(idx)
        try:
            if cap.isOpened():
                found.append(CameraInfo(index=idx, name=f"Camera {idx}"))
        finally:
            cap.release()
    return found


def create_app() -> FastAPI:
    """Create and configure the FastAPI control server for human tracking.

    Configures CORS origins from ``TRACKING_CORS_ORIGINS`` (comma-separated,
    defaulting to ``*``) and registers ``/tracking/*`` REST and MJPEG endpoints.

    Returns:
        FastAPI: Configured FastAPI application instance.
    """
    app = FastAPI(title="Human Tracking Control API", version="1.0.0")
    raw_origins = os.environ.get("TRACKING_CORS_ORIGINS", "")
    origins = [o.strip() for o in raw_origins.split(",") if o.strip()]
    if not origins:
        origins = ["*"]

    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type"],
    )

    worker = TrackingWorker()

    @app.get("/tracking/status", response_model=TrackingStatus)
    def get_status() -> TrackingStatus:
        return worker.status()

    @app.post("/tracking/start", response_model=TrackingStatus)
    def start_tracking(config: Optional[TrackingConfig] = None) -> TrackingStatus:
        return worker.start(config or TrackingConfig())

    @app.post("/tracking/stop", response_model=TrackingStatus)
    def stop_tracking() -> TrackingStatus:
        return worker.stop()

    @app.get("/tracking/cameras", response_model=CamerasResponse)
    def get_cameras() -> CamerasResponse:
        if worker.status().running:
            return CamerasResponse(cameras=[])
        return CamerasResponse(cameras=list_cameras())

    @app.get("/tracking/video")
    def get_video() -> StreamingResponse:
        if not worker.status().running:
            raise HTTPException(status_code=409, detail="Tracking is not running.")

        def generate():
            seq = -1
            while worker.status().running:
                seq, jpg = worker.get_frame(seq, timeout=0.5)
                if jpg is None:
                    continue
                yield (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n\r\n" + jpg + b"\r\n"
                )

        return StreamingResponse(
            generate(),
            media_type="multipart/x-mixed-replace; boundary=frame",
        )

    return app


app = create_app()


def main() -> None:
    """Parse CLI host/port flags and run the control API under uvicorn.

    Defaults are read from ``TRACKING_HOST`` (``127.0.0.1``) and
    ``TRACKING_PORT`` (``8766``).
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=os.environ.get("TRACKING_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("TRACKING_PORT", "8766")))
    args = parser.parse_args()

    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
