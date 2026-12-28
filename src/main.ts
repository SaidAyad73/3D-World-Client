import { play } from "./world";
import type { TrackingController, TrackingMonitorSnapshot } from "./avatar";
import { pack, unpack, validate, type Bundle } from "./storage";
import { sampleScene } from "./demo";
import { Service, TrackingService } from "./api";
import type { Candidate, Job } from "./types";

const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const svgEl = document.getElementById("trackSkeleton") as unknown as SVGSVGElement;
const SVG_NS = "http://www.w3.org/2000/svg";
const POSE_EDGES: [number, number][] = [
  [0, 1], [0, 2], [1, 3], [2, 4], [5, 6], [5, 7], [7, 9],
  [6, 8], [8, 10], [5, 11], [6, 12], [11, 12], [11, 13],
  [13, 15], [12, 14], [14, 16],
];
const HAND_EDGES: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
];
const poseLines = POSE_EDGES.map(() => {
  const line = document.createElementNS(SVG_NS, "line");
  line.setAttribute("stroke-width", "6");
  line.setAttribute("stroke-linecap", "round");
  svgEl.append(line);
  return line;
});
const poseDots = Array.from({ length: 17 }, () => {
  const dot = document.createElementNS(SVG_NS, "circle");
  dot.setAttribute("r", "7");
  svgEl.append(dot);
  return dot;
});
const handLayers = (["left", "right"] as const).map((side) => {
  const color = side === "left" ? "#7dd3fc" : "#fcd34d";
  const lines = HAND_EDGES.map(() => {
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("stroke", color);
    line.setAttribute("stroke-width", "3");
    svgEl.append(line);
    return line;
  });
  const dots = Array.from({ length: 21 }, () => {
    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("r", "3.5");
    dot.setAttribute("fill", color);
    svgEl.append(dot);
    return dot;
  });
  return { side, lines, dots };
});
const videoEl = el<HTMLImageElement>("trackVideo");
const cameraSelect = el<HTMLSelectElement>("cameraSelect");
function renderMonitor(m: TrackingMonitorSnapshot) {
  const box = el("trackMonitor");
  const label = el("trackMonitorLabel");
  box.hidden = !m.connected;
  if (!m.connected) {
    if (videoEl.getAttribute("src")) videoEl.removeAttribute("src");
    return;
  }
  const desiredSrc = trackingApi ? `${trackingApi.videoUrl()}?t=${videoSession}` : "";
  if (desiredSrc && videoEl.getAttribute("src") !== desiredSrc) {
    videoEl.setAttribute("src", desiredSrc);
  }
  label.textContent = m.label;
  label.className = m.level === "ok" ? "ok" : m.level === "warn" ? "warn" : "";
  const pct = m.calibrationTarget > 0
    ? Math.round((m.calibrationSamples / m.calibrationTarget) * 100)
    : 0;
  el("calBarFill").style.width = `${pct}%`;
  el("calBar").setAttribute("aria-valuenow", String(pct));

  const step1 = el("calStep1");
  const step2 = el("calStep2");
  const step3 = el("calStep3");
  const guide = el("calGuide");
  const cue = el("calCue");

  step1.className = m.inFrame ? "done" : "active";
  step2.className = m.mismatch
    ? "warn"
    : m.orientationConfirmed
      ? "done"
      : m.inFrame
        ? "active"
        : "";
  step3.className = m.calibrated
    ? "done"
    : m.orientationConfirmed
      ? "active"
      : "";
  guide.hidden = m.calibrated;
  el("calBar").hidden = m.calibrated;

  if (!m.inFrame) {
    cue.textContent = "Step back so your head, shoulders, and hips are inside the frame.";
  } else if (m.mismatch) {
    cue.textContent = "Left/right mismatch detected. Click Recalibrate and face the camera.";
  } else if (!m.orientationConfirmed) {
    cue.textContent = "Keep facing straight ahead so left and right lock in.";
  } else if (!m.calibrated) {
    cue.textContent = `Hold still upright (${m.calibrationSamples}/${m.calibrationTarget}).`;
  } else {
    cue.textContent = "Calibrated. Lean to move · Pinch or fist to grab · Open to drop.";
  }

  svgEl.setAttribute("viewBox", `0 0 ${m.width} ${m.height}`);
  poseLines.forEach((line, i) => {
    const a = m.keypoints?.[POSE_EDGES[i][0]];
    const b = m.keypoints?.[POSE_EDGES[i][1]];
    const show = Boolean(a && b && a[2] > 0 && b[2] > 0);
    line.style.display = show ? "" : "none";
    if (!show || !a || !b) return;
    line.setAttribute("x1", String(a[0] * m.width));
    line.setAttribute("y1", String(a[1] * m.height));
    line.setAttribute("x2", String(b[0] * m.width));
    line.setAttribute("y2", String(b[1] * m.height));
    line.setAttribute("stroke", Math.min(a[2], b[2]) < 0.5 ? "#f4b266" : "#6ee7b7");
  });
  poseDots.forEach((dot, i) => {
    const p = m.keypoints?.[i];
    const show = Boolean(p && p[2] > 0);
    dot.style.display = show ? "" : "none";
    if (!show || !p) return;
    dot.setAttribute("cx", String(p[0] * m.width));
    dot.setAttribute("cy", String(p[1] * m.height));
    dot.setAttribute("fill", p[2] < 0.5 ? "#f4b266" : "#a7f3d0");
  });
  for (const layer of handLayers) {
    const pts = m.hands?.[layer.side];
    const show = Boolean(pts && pts.length === 21);
    layer.lines.forEach((line, i) => {
      line.style.display = show ? "" : "none";
      if (!show || !pts) return;
      const a = pts[HAND_EDGES[i][0]];
      const b = pts[HAND_EDGES[i][1]];
      line.setAttribute("x1", String(a.x * m.width));
      line.setAttribute("y1", String(a.y * m.height));
      line.setAttribute("x2", String(b.x * m.width));
      line.setAttribute("y2", String(b.y * m.height));
    });
    layer.dots.forEach((dot, i) => {
      dot.style.display = show ? "" : "none";
      if (!show || !pts) return;
      dot.setAttribute("cx", String(pts[i].x * m.width));
      dot.setAttribute("cy", String(pts[i].y * m.height));
    });
  }
}
window.setInterval(() => {
  if (!tracking) {
    el("trackMonitor").hidden = true;
    return;
  }
  const m = tracking.getMonitor();
  renderMonitor(m);
  if (m.connected) el("trackStatus").textContent = m.label;
}, 100);
const input = (id: string) => el<HTMLInputElement>(id);
const dialog = document.querySelector("dialog")!;
const game = el<HTMLCanvasElement>("game"),
  canvas = el<HTMLCanvasElement>("mask");
const ctx = canvas.getContext("2d")!;
const frame = el<HTMLSelectElement>("frame"),
  tool = el<HTMLSelectElement>("tool");
let bundle: Bundle,
  cleanup: (() => void) | undefined,
  tracking: TrackingController | undefined,
  trackingApi: TrackingService | undefined,
  videoSession = 0,
  service: Service,
  job: Job;
let candidates: Candidate[] = [],
  active: Candidate | undefined;
const excluded = new Set<string>();
const status = (text: string) => (el("progress").textContent = text);
if (import.meta.env.VITE_SERVER_URL) input("url").value = import.meta.env.VITE_SERVER_URL;
if (import.meta.env.VITE_SESSION_TOKEN) input("token").value = import.meta.env.VITE_SESSION_TOKEN;
if (import.meta.env.VITE_REQUEST_TIMEOUT) input("timeout").value = import.meta.env.VITE_REQUEST_TIMEOUT;
if (import.meta.env.VITE_TRACKING_URL) input("trackingUrl").value = import.meta.env.VITE_TRACKING_URL;
let busy = false;
async function run(fn: () => Promise<void>) {
  if (busy) return;
  busy = true;
  el("progress").className = "";
  status("");
  el("review").inert = true;
  try {
    await fn();
  } catch (error) {
    console.error(error);
    el("progress").className = "error";
    status(String(error));
  } finally {
    busy = false;
    el("review").inert = false;
  }
}
function reviewing(on: boolean) {
  for (const id of [
    "home",
    "game",
    "cross",
    "hint",
    "keys",
    "save",
    "settings",
  ])
    el(id).hidden = on;
  canvas.hidden = el("review").hidden = !on;
}
async function show(next: Bundle, title: string) {
  validate(next);
  cleanup?.();
  reviewing(false);
  const warnings = new Set<string>();
  el("trackStatus").textContent = "";
  el("track").textContent = "Track";
  el("recalibrate").hidden = true;
  const session = await play(
    game,
    next.scene,
    next.files,
    (text) => (el("hint").textContent = text),
    warnings,
    (text) => {
      el("trackStatus").textContent = text;
      const connected = tracking?.isConnected() ?? false;
      el("track").textContent = connected ? "Stop tracking" : "Track";
      el("recalibrate").hidden = !connected;
    },
  );
  cleanup = session.cleanup;
  tracking = session.tracking;
  bundle = next;
  el("title").textContent = title;
  status(
    warnings.size
      ? "Saved but unsupported physics fields: " + [...warnings].join(", ")
      : "",
  );
}
async function loadCameras() {
  const url = input("trackingUrl").value.trim();
  if (!url) return;
  try {
    const api = new TrackingService(url);
    const { cameras } = await api.cameras();
    if (!cameras.length) return;
    const prev = cameraSelect.value;
    cameraSelect.replaceChildren(
      ...cameras.map((c) => new Option(c.name, String(c.index))),
    );
    if (cameras.some((c) => String(c.index) === prev)) {
      cameraSelect.value = prev;
    }
  } catch {
    /* keep default option until user connects */
  }
}
void loadCameras();
input("trackingUrl").addEventListener("change", () => void loadCameras());

el("track").onclick = () =>
  run(async () => {
    if (!tracking) return;
    if (tracking.isConnected()) {
      tracking.disconnect();
      videoEl.removeAttribute("src");
      await trackingApi?.stop();
      void loadCameras();
      return;
    }
    const url = input("trackingUrl").value.trim();
    if (!url) {
      dialog.showModal();
      status(
        "Set Tracking Service URL in Connection settings to start human tracking.",
      );
      return;
    }
    trackingApi = new TrackingService(url);
    el("trackStatus").textContent = "Starting tracker…";
    const camera = Number(cameraSelect.value) || 0;
    const state = await trackingApi.start({ camera });
    if (!state.running || !state.ws_url)
      throw Error(state.error || "Tracking service did not return a WebSocket URL.");
    videoSession++;
    tracking.connect(state.ws_url);
  });
el("recalibrate").onclick = () => tracking?.recalibrate();
el("settings").onclick = () => dialog.showModal();
el("save").onclick = () => pack(bundle);
el("open").onclick = () => input("archive").click();
input("archive").onchange = () =>
  run(async () => {
    const file = input("archive").files![0];
    input("archive").value = "";
    await show(await unpack(file), "LOCAL SCENE");
  });
input("media").onchange = () => {
  const count = input("media").files!.length;
  el("choice").textContent = count
    ? count + " file" + (count === 1 ? "" : "s") + " selected"
    : "Choose photos or a video";
};
async function bitmap(ref: string) {
  const bytes = await service.artifact(ref);
  return createImageBitmap(
    new Blob([new Uint8Array(bytes)], { type: "image/png" }),
  );
}
async function draw() {
  const photo = await bitmap(frame.value);
  canvas.width = photo.width;
  canvas.height = photo.height;
  ctx.drawImage(photo, 0, 0);
  photo.close();
  if (!active?.mask) return;
  const mask = await bitmap(active.mask);
  const scratch = document.createElement("canvas");
  scratch.width = mask.width;
  scratch.height = mask.height;
  const paint = scratch.getContext("2d")!;
  paint.drawImage(mask, 0, 0);
  mask.close();
  const pixels = paint.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < pixels.data.length; i += 4) {
    pixels.data[i + 3] = pixels.data[i] ? 128 : 0;
    pixels.data[i] = 41;
    pixels.data[i + 1] = 245;
    pixels.data[i + 2] = 172;
  }
  paint.putImageData(pixels, 0, 0);
  ctx.drawImage(scratch, 0, 0);
}
function list() {
  const container = el("objects");
  container.replaceChildren();
  candidates.forEach((item, index) => {
    const row = document.createElement("div");
    row.className = item === active ? "selected" : "";
    const include = document.createElement("input");
    include.type = "checkbox";
    include.checked = !excluded.has(item.id);
    include.ariaLabel = "Include object " + (index + 1);
    include.onchange = () =>
      include.checked ? excluded.delete(item.id) : excluded.add(item.id);
    const name = document.createElement("input");
    name.type = "text";
    name.placeholder = "Object " + (index + 1);
    name.maxLength = 100;
    name.value = item.label === "unknown" ? "" : item.label;
    name.oninput = () => (item.label = name.value.trim() || "unknown");
    const edit = document.createElement("button");
    edit.textContent = "Edit " + (index + 1);
    edit.onclick = () =>
      run(async () => {
        active = item;
        frame.value = item.frame;
        tool.value = "positive";
        list();
        await draw();
      });
    row.append(include, name, edit);
    container.append(row);
  });
}
frame.onchange = () =>
  run(async () => {
    active = undefined;
    tool.value = "add";
    list();
    await draw();
  });
el("build").onclick = () =>
  run(async () => {
    const files = Array.from(input("media").files!);
    if (!files.length)
      throw Error("Select a photo, a set of photos or one video.");
    if (
      !input("url").value ||
      !input("token").value ||
      !input("timeout").value
    ) {
      dialog.showModal();
      status("Apply connection settings, then start reconstruction.");
      return;
    }
    service = new Service(
      input("url").value,
      input("token").value,
      Number(input("timeout").value),
    );
    status("Uploading capture…");
    job = await service.build(files, status);
    if (job.status !== "awaiting_selection")
      throw Error("Expected object selection");
    candidates = job.candidates ?? [];
    excluded.clear();
    frame.replaceChildren(
      ...(job.result!.frames as string[]).map(
        (id, i) => new Option("View " + (i + 1), id),
      ),
    );
    active = candidates[0];
    if (active) frame.value = active.frame;
    tool.value = active ? "positive" : "add";
    reviewing(true);
    list();
    await draw();
    status("");
  });
let start: number[] | undefined;
function position(event: PointerEvent) {
  const r = canvas.getBoundingClientRect(),
    scale = Math.min(r.width / canvas.width, r.height / canvas.height);
  return [
    Math.floor(
      (event.clientX - r.left - r.width / 2) / scale + canvas.width / 2,
    ),
    Math.floor(
      (event.clientY - r.top - r.height / 2) / scale + canvas.height / 2,
    ),
  ];
}
canvas.onpointerdown = (event) => {
  if (busy) return;
  canvas.setPointerCapture(event.pointerId);
  start = position(event);
};
canvas.onpointerup = (event) =>
  run(async () => {
    if (!start) return;
    const [x, y] = position(event),
      [u, v] = start;
    start = undefined;
    if (
      Math.min(x, y, u, v) < 0 ||
      Math.max(x, u) >= canvas.width ||
      Math.max(y, v) >= canvas.height
    )
      throw Error("Select inside the image.");
    status("Refining mask…");
    if (tool.value === "add") {
      if (x === u || y === v)
        throw Error("Drag a rectangle around the object.");
      active = await service.refine(
        frame.value,
        undefined,
        [],
        [Math.min(u, x), Math.min(v, y), Math.max(u, x), Math.max(v, y)],
      );
      candidates.push(active);
      tool.value = "positive";
    } else {
      if (!active) throw Error("Choose Edit or draw a new box.");
      active.mask = (
        await service.refine(frame.value, active.mask, [
          [x, y, tool.value === "positive" ? 1 : 0],
        ])
      ).mask;
    }
    list();
    await draw();
    status("");
  });
el("cancel").onclick = () => {
  reviewing(false);
  status("");
};
el("finish").onclick = () =>
  run(async () => {
    const selected = candidates.filter((item) => !excluded.has(item.id));
    if (!selected.length) throw Error("Select at least one object.");
    await show(
      await service.finish(job.id, selected, status),
      "RECONSTRUCTED SCENE",
    );
  });
run(() => show(sampleScene(), "SAMPLE SCENE"));
