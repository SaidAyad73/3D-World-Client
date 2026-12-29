"""Output sinks: where the tracking messages (contract v1.0) are delivered.

    JsonLinesSink   - writes one JSON message per line to a file (recording)
    WebSocketSink   - broadcasts every message to all connected WebSocket clients
    MultiSink       - sends the same message to several sinks

Every sink has: send(message_dict) and close().
"""
import json
import os
import time


class JsonLinesSink:
    """Sink that writes each tracking message as one JSON line to a file."""

    def __init__(self, path):
        """Open ``path`` for writing, creating parent directories if needed.

        Args:
            path: Destination file path for the JSON-lines recording.
        """
        folder = os.path.dirname(path)
        if folder:
            os.makedirs(folder, exist_ok=True)
        self._f = open(path, "w", encoding="utf-8")
        self._last_flush = time.monotonic()
        print("Recording JSONL:", os.path.abspath(path), flush=True)

    def send(self, message):
        """Serialize and write a single message line, flushing once per second.

        Args:
            message: JSON-serializable message dictionary.
        """
        self._f.write(json.dumps(message) + "\n")
        now=time.monotonic()
        if now-self._last_flush>=1:
            self._f.flush();self._last_flush=now

    def close(self):
        """Close the underlying output file handle."""
        self._f.close()


class WebSocketSink:
    """Broadcasts tracking messages as JSON text over a background WebSocket server.

    Runs its asyncio event loop in a daemon thread so ``send()`` does not block
    the camera capture loop.
    """

    def __init__(self, host="localhost", port=8765):
        """Start the WebSocket broadcast server on ``ws://{host}:{port}``.

        Args:
            host: Interface hostname or IP address to bind. Defaults to
                ``"localhost"``.
            port: TCP port to bind. Defaults to 8765.

        Raises:
            SystemExit: If ``websockets`` is missing/too old or the server fails
                to bind the requested port.
        """
        try:
            from websockets.asyncio.server import broadcast, serve
        except ImportError:
            raise SystemExit("WebSocket library missing or too old. Run:\n"
                             "    pip install --upgrade websockets")
        import asyncio
        import threading

        self._clients = set()
        self._broadcast = broadcast
        self._loop = asyncio.new_event_loop()
        self._server = None
        self._error = None
        ready = threading.Event()

        async def handler(ws):
            self._clients.add(ws)
            try:
                await ws.wait_closed()
            finally:
                self._clients.discard(ws)

        async def main():
            try:
                self._server = await serve(handler, host, port)
            except OSError as e:               # e.g. port already in use
                self._error = e
                ready.set()
                return
            ready.set()
            await self._server.wait_closed()

        def run():
            asyncio.set_event_loop(self._loop)
            self._loop.run_until_complete(main())

        self._thread = threading.Thread(target=run, daemon=True)
        self._thread.start()
        ready.wait(timeout=5)
        if self._error:
            raise SystemExit(f"Could not start the WebSocket server on port {port}: "
                             f"{self._error}")
        print(f"WebSocket server running: ws://{host}:{port}")

    def send(self, message):
        """Serialize ``message`` and schedule a non-blocking broadcast to clients.

        Silently skips sending if the background event loop has already closed.

        Args:
            message: JSON-serializable message dictionary.
        """
        text = json.dumps(message)
        try:
            self._loop.call_soon_threadsafe(self._broadcast, self._clients, text)
        except RuntimeError:                    # loop already closed
            pass

    def close(self):
        """Request shutdown of the background WebSocket server.

        Silently ignores ``RuntimeError`` if the event loop has already closed.
        """
        if self._server is not None:
            try:
                self._loop.call_soon_threadsafe(self._server.close)
            except RuntimeError:
                pass


class MultiSink:
    """Composite sink that fans out each message to multiple child sinks."""

    def __init__(self, *sinks):
        """Store the child sinks that will receive forwarded messages.

        Args:
            *sinks: Sink objects implementing ``send(message)`` and ``close()``.
        """
        self._sinks = list(sinks)

    def send(self, message):
        """Forward ``message`` to every configured child sink.

        Args:
            message: Message dictionary to deliver.
        """
        for s in self._sinks:
            s.send(message)

    def close(self):
        """Close every configured child sink in order."""
        for s in self._sinks:
            s.close()


# ------------------------------------------------------------ self-test
def _self_test():
    import tempfile

    from contract import control_event, landmarks_message

    path = os.path.join(tempfile.mkdtemp(), "out", "events.jsonl")
    a = JsonLinesSink(path)
    b = JsonLinesSink(path + ".copy")
    sink = MultiSink(a, b)
    sink.send(control_event(1000, "grab", hand="right", confidence=0.9, grabbing=True))
    sink.send(landmarks_message(1033))
    sink.close()

    for p in (path, path + ".copy"):
        with open(p, encoding="utf-8") as f:
            msgs = [json.loads(line) for line in f]
        assert [m["type"] for m in msgs] == ["control", "landmarks"], msgs
        assert msgs[0]["action"] == "grab" and msgs[0]["grabbing"] is True
        assert msgs[1]["pose"] == [] and msgs[1]["hands"] == {"left": [], "right": []}
    print("file sink test OK")


if __name__ == "__main__":
    _self_test()