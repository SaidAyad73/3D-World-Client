/**
 * Application entry point wiring the playable 3D viewport, reconstruction review canvas,
 * physics editor panel, and live human tracking monitor overlay.
 */
import { play } from "./world";
import type { TrackingController, TrackingMonitorSnapshot } from "./avatar";
import { pack, unpack, validate, type Bundle } from "./storage";
import { sampleScene } from "./demo";
import { validatePhysics } from "./physics";
import { Service, TrackingService, type CandidateExt, type PhysicsData, type ProgressUpdate } from "./api";
import type { Job } from "./types";

type MaskEditState = {
  history: (string | undefined)[];
  points: [number, number, number][];
};

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => el<HTMLInputElement>(id);
const select = (id: string) => el<HTMLSelectElement>(id);

const svgEl = document.getElementById("trackSkeleton") as unknown as SVGSVGElement;
const SVG_NS = "http://www.w3.org/2000/svg";
const POSE_EDGES: [number, number][] = [
  [0, 1], [0, 2], [1, 3], [2, 4], [5, 6], [5, 7], [7, 9], [6, 8],
  [8, 10], [5, 11], [6, 12], [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
];
const HAND_EDGES: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
];

const makeSvg = (tag: string, attrs: Record<string, string>) => {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  svgEl.append(n);
  return n;
};
const poseLines = POSE_EDGES.map(() => makeSvg("line", { "stroke-width": "6", "stroke-linecap": "round" }));
const poseDots = Array.from({ length: 17 }, () => makeSvg("circle", { r: "7" }));
const handLayers = (["left", "right"] as const).map((side) => {
  const color = side === "left" ? "#7dd3fc" : "#fcd34d";
  return {
    side,
    lines: HAND_EDGES.map(() => makeSvg("line", { stroke: color, "stroke-width": "3" })),
    dots: Array.from({ length: 21 }, () => makeSvg("circle", { r: "3.5", fill: color })),
  };
});

const videoEl = el<HTMLImageElement>("trackVideo");
const cameraSelect = select("cameraSelect");
const game = el<HTMLCanvasElement>("game");
const canvas = el<HTMLCanvasElement>("mask");
const ctx = canvas.getContext("2d")!;
const frame = select("frame");
const tool = select("tool");

let bundle: Bundle;
let currentTitle = "SAMPLE SCENE";
let cleanup: (() => void) | undefined;
let tracking: TrackingController | undefined;
let trackingApi: TrackingService | undefined;
let videoSession = 0;
let service: Service | undefined;
let job: Job;
let candidates: CandidateExt[] = [];
let active: CandidateExt | undefined;
let busy = false;
let buildStartAt = 0;
let buildTimer: number | undefined;

const excluded = new Set<string>();
const editStates = new Map<string, MaskEditState>();
const bitmapCache = new Map<string, ImageBitmap>();
const tintCache = new Map<string, HTMLCanvasElement>();
const objectMaterials = new Map<string, string>();

const status = (text: string) => (el("progress").textContent = text);

/**
 * Updates the tracking monitor overlay, calibration guide, and SVG pose/hand skeleton.
 * @param m Latest tracking monitor snapshot reported by the avatar controller.
 */
function renderMonitor(m: TrackingMonitorSnapshot) {
  const box = el("trackMonitor");
  const label = el("trackMonitorLabel");
  box.hidden = !m.connected;
  if (!m.connected) {
    if (videoEl.getAttribute("src")) videoEl.removeAttribute("src");
    return;
  }
  const desiredSrc = trackingApi ? `${trackingApi.videoUrl()}?t=${videoSession}` : "";
  if (desiredSrc && videoEl.getAttribute("src") !== desiredSrc) videoEl.setAttribute("src", desiredSrc);
  label.textContent = m.label;
  label.className = m.level === "ok" ? "ok" : m.level === "warn" ? "warn" : "";
  const pct = m.calibrationTarget > 0 ? Math.round((m.calibrationSamples / m.calibrationTarget) * 100) : 0;
  el("calBarFill").style.width = `${pct}%`;
  el("calBar").setAttribute("aria-valuenow", String(pct));

  el("calStep1").className = m.inFrame ? "done" : "active";
  el("calStep2").className = m.mismatch ? "warn" : m.orientationConfirmed ? "done" : m.inFrame ? "active" : "";
  el("calStep3").className = m.calibrated ? "done" : m.orientationConfirmed ? "active" : "";
  el("calGuide").hidden = m.calibrated;
  el("calBar").hidden = m.calibrated;
  el("calCue").textContent = !m.inFrame
    ? "Step back so your head, shoulders, and hips are inside the frame."
    : m.mismatch
      ? "Left/right mismatch detected. Click Recalibrate and face the camera."
      : !m.orientationConfirmed
        ? "Keep facing straight ahead so left and right lock in."
        : !m.calibrated
          ? `Hold still upright (${m.calibrationSamples}/${m.calibrationTarget}).`
          : "Calibrated. Lean to move · Pinch or fist to grab · Open to drop.";

  svgEl.setAttribute("viewBox", `0 0 ${m.width} ${m.height}`);
  poseLines.forEach((line, i) => {
    const a = m.keypoints?.[POSE_EDGES[i][0]], b = m.keypoints?.[POSE_EDGES[i][1]];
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
      const a = pts[HAND_EDGES[i][0]], b = pts[HAND_EDGES[i][1]];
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

/**
 * Reads backend connection settings from Vite env vars and constructs a `Service` instance.
 * @returns Configured backend REST client.
 * @throws {Error} When `VITE_SERVER_URL`, `VITE_SESSION_TOKEN`, or a positive `VITE_REQUEST_TIMEOUT` is missing.
 */
function ensureService(): Service {
  const url = String(import.meta.env.VITE_SERVER_URL ?? "").trim();
  const token = String(import.meta.env.VITE_SESSION_TOKEN ?? "").trim();
  const timeout = Number(String(import.meta.env.VITE_REQUEST_TIMEOUT ?? "").trim());
  if (!url || !token || !Number.isFinite(timeout) || timeout <= 0) {
    throw Error("Configure VITE_SERVER_URL, VITE_SESSION_TOKEN, and VITE_REQUEST_TIMEOUT in client/.env.");
  }
  service = new Service(url, token, timeout);
  return service;
}

const STAGE_ORDER = ["decode", "geometry", "segmentation", "objects", "assembly"] as const;
/**
 * Initializes and displays the build progress tracker UI and starts the elapsed-time counter.
 * @param initialStage Initial pipeline stage name shown before the first poll response.
 */
function startBuildTracker(initialStage: string) {
  buildStartAt = performance.now();
  el("buildTracker").hidden = false;
  el("stageObjectsDetail").textContent = "";
  el("stageAssemblyDetail").textContent = "";
  window.clearInterval(buildTimer);
  buildTimer = window.setInterval(() => {
    el("buildElapsed").textContent = `${((performance.now() - buildStartAt) / 1000).toFixed(1)}s`;
  }, 200);
  updateBuildTracker({ phase: "queued", stage: initialStage });
}

/**
 * Updates the build progress bar, stage checklist, and status message from a server progress snapshot.
 * @param u Progress update emitted during upload, server construction, or scene download.
 */
function updateBuildTracker(u: ProgressUpdate) {
  el("buildPhase").textContent = u.phase === "queued" ? "QUEUED ON SERVER" : u.phase === "downloading" ? "DOWNLOADING SCENE" : "CONSTRUCTING";
  const raw = u.stage;
  let activeIdx = 0;
  if (raw.startsWith("geometry")) activeIdx = 1;
  else if (raw.startsWith("segmentation")) activeIdx = 2;
  else if (raw.startsWith("objects")) {
    activeIdx = 3;
    const match = raw.match(/\((.+)\)/);
    el("stageObjectsDetail").textContent = match ? match[1] : "";
  } else if (raw.startsWith("assembly") || raw === "manifest" || raw === "assets") {
    activeIdx = 4;
    el("stageAssemblyDetail").textContent = u.detail ?? (raw.startsWith("assembly") ? "Estimating physics" : "");
  }
  const pct = Math.min(98, Math.round(((activeIdx + (u.phase === "queued" ? 0.2 : 0.75)) / STAGE_ORDER.length) * 100));
  el("buildBarFill").style.width = `${pct}%`;
  el("buildBar").setAttribute("aria-valuenow", String(pct));
  document.querySelectorAll<HTMLLIElement>("#stageList li").forEach((li, idx) => {
    li.className = idx < activeIdx ? "done" : idx === activeIdx ? "active" : "";
  });
  el("buildJobMeta").textContent = u.detail ? u.detail : `Stage: ${raw}${u.jobId ? ` · Job ${u.jobId.slice(0, 8)}` : ""}`;
  status(u.detail ?? `Server ${u.phase}: ${raw}`);
}

function stopBuildTracker() {
  window.clearInterval(buildTimer);
  el("buildTracker").hidden = true;
}

/**
 * Runs an async UI action with mutual exclusion, panel locking, and error reporting.
 * @param fn Asynchronous callback to execute while UI action panels are set inert.
 */
async function run(fn: () => Promise<void>) {
  if (busy) return;
  busy = true;
  el("progress").className = "";
  status("");
  el("review").inert = true;
  el("physicsPanel").inert = true;
  try {
    await fn();
  } catch (error) {
    console.error(error);
    el("progress").className = "error";
    status(String(error));
  } finally {
    busy = false;
    el("review").inert = false;
    el("physicsPanel").inert = false;
  }
}

function clearMaskCaches() {
  for (const bmp of bitmapCache.values()) bmp.close();
  bitmapCache.clear();
  tintCache.clear();
  editStates.clear();
}

/**
 * Switches the visible UI workspace mode between play, mask review, and physics editing.
 * @param mode Target view mode (`"play"`, `"review"`, or `"physics"`).
 */
function setMode(mode: "play" | "review" | "physics") {
  const isReview = mode === "review";
  for (const id of ["game", "cross", "hint", "keys", "save", "physicsBtn"]) el(id).hidden = isReview;
  canvas.hidden = !isReview;
  el("review").hidden = !isReview;
  el("physicsPanel").hidden = mode !== "physics";
  el("home").hidden = mode !== "play";
}

/**
 * Validates and mounts a scene bundle in the playable viewport, replacing any active session.
 * @param next Scene manifest and GLB asset map to launch.
 * @param title Display title shown in the viewport header.
 * @param keepSidebar When `true`, preserves the currently open sidebar panel instead of switching to `"play"`.
 * @throws {Error} When bundle validation fails or scene initialization errors occur.
 */
async function show(next: Bundle, title: string, keepSidebar = false) {
  validate(next);
  cleanup?.();
  if (!keepSidebar) setMode("play");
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
  currentTitle = title;
  el("title").textContent = title;
  populateScenePhysicsSelect();
  status(warnings.size ? "Saved but unsupported physics fields: " + [...warnings].join(", ") : "");
}

async function loadCameras() {
  const url = String(import.meta.env.VITE_TRACKING_URL ?? "").trim();
  if (!url) return;
  try {
    const { cameras } = await new TrackingService(url).cameras();
    if (!cameras.length) return;
    const prev = cameraSelect.value;
    cameraSelect.replaceChildren(...cameras.map((c) => new Option(c.name, String(c.index))));
    if (cameras.some((c) => String(c.index) === prev)) cameraSelect.value = prev;
  } catch {
    /* keep default option until user connects */
  }
}
void loadCameras();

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
    const url = String(import.meta.env.VITE_TRACKING_URL ?? "").trim();
    if (!url) throw Error("Configure VITE_TRACKING_URL in client/.env to start human tracking.");
    trackingApi = new TrackingService(url);
    el("trackStatus").textContent = "Starting tracker...";
    const state = await trackingApi.start({ camera: Number(cameraSelect.value) || 0 });
    if (!state.running || !state.ws_url) throw Error(state.error || "Tracking service did not return a WebSocket URL.");
    videoSession++;
    tracking.connect(state.ws_url);
  });

el("recalibrate").onclick = () => tracking?.recalibrate();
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
  el("choice").textContent = count ? `${count} file${count === 1 ? "" : "s"} selected` : "Choose photos or a video";
};

/**
 * Fetches and caches a server-side PNG artifact as an `ImageBitmap`.
 * @param ref Artifact reference formatted as `<jobId>/<artifactName>`.
 * @returns Decoded `ImageBitmap` cached by artifact reference.
 * @throws {Error} When the artifact request or bitmap decoding fails.
 */
async function getBitmap(ref: string): Promise<ImageBitmap> {
  const cached = bitmapCache.get(ref);
  if (cached) return cached;
  const bytes = await service!.artifact(ref);
  const bmp = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
  bitmapCache.set(ref, bmp);
  return bmp;
}

/**
 * Renders and caches a binary mask artifact tinted with the given RGBA overlay color.
 * @param maskRef Artifact reference for the source binary mask PNG.
 * @param r Red channel value (`0`–`255`).
 * @param g Green channel value (`0`–`255`).
 * @param b Blue channel value (`0`–`255`).
 * @param alpha Opacity applied to foreground mask pixels (`0`–`255`).
 * @returns Offscreen canvas containing the tinted mask overlay.
 */
async function getTintedMask(maskRef: string, r: number, g: number, b: number, alpha: number): Promise<HTMLCanvasElement> {
  const key = `${maskRef}:${r},${g},${b},${alpha}`;
  const hit = tintCache.get(key);
  if (hit) return hit;
  const mask = await getBitmap(maskRef);
  const scratch = document.createElement("canvas");
  scratch.width = mask.width;
  scratch.height = mask.height;
  const paint = scratch.getContext("2d")!;
  paint.drawImage(mask, 0, 0);
  const pixels = paint.getImageData(0, 0, scratch.width, scratch.height);
  for (let i = 0; i < pixels.data.length; i += 4) {
    pixels.data[i + 3] = pixels.data[i] ? alpha : 0;
    pixels.data[i] = r;
    pixels.data[i + 1] = g;
    pixels.data[i + 2] = b;
  }
  paint.putImageData(pixels, 0, 0);
  tintCache.set(key, scratch);
  return scratch;
}

function getEditState(item: CandidateExt): MaskEditState {
  let s = editStates.get(item.id);
  if (!s) {
    s = { history: [], points: [] };
    editStates.set(item.id, s);
  }
  return s;
}

let dragStart: [number, number] | undefined;
let dragCurrent: [number, number] | undefined;

async function draw() {
  if (!frame.value || !service) return;
  const photo = await getBitmap(frame.value);
  if (canvas.width !== photo.width || canvas.height !== photo.height) {
    canvas.width = photo.width;
    canvas.height = photo.height;
  }
  ctx.drawImage(photo, 0, 0);

  for (const item of candidates) {
    if (item.frame !== frame.value || !item.mask || excluded.has(item.id) || item === active) continue;
    ctx.drawImage(await getTintedMask(item.mask, 56, 189, 248, 76), 0, 0);
  }
  if (active && active.frame === frame.value && active.mask) {
    ctx.drawImage(await getTintedMask(active.mask, 41, 245, 172, 136), 0, 0);
    for (const [px, py, sign] of getEditState(active).points) {
      ctx.save();
      ctx.fillStyle = sign === 1 ? "#10b981" : "#ef4444";
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(2, canvas.width / 320);
      const rad = Math.max(5, canvas.width / 110);
      ctx.beginPath();
      ctx.arc(px, py, rad, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }
  if (dragStart && dragCurrent && tool.value === "add") {
    const [u, v] = dragStart, [x, y] = dragCurrent;
    ctx.save();
    ctx.strokeStyle = "#29f5ac";
    ctx.fillStyle = "rgba(41, 245, 172, 0.14)";
    ctx.lineWidth = Math.max(2, canvas.width / 280);
    ctx.setLineDash([8, 6]);
    const rx = Math.min(u, x), ry = Math.min(v, y), rw = Math.abs(x - u), rh = Math.abs(y - v);
    ctx.fillRect(rx, ry, rw, rh);
    ctx.strokeRect(rx, ry, rw, rh);
    ctx.restore();
  }
  el<HTMLButtonElement>("undoMask").disabled = !active || getEditState(active).history.length === 0;
  el<HTMLButtonElement>("deleteCand").disabled = !active;
}

function renderCandidatePhysics() {
  const box = el("candPhysicsBox");
  box.hidden = !active;
  if (!active) return;
  input("candMaterial").value = active.material && active.material !== "unknown" ? active.material : "";
  const custom = Boolean(active.physics);
  select("candPhysMode").value = custom ? "custom" : "auto";
  el("candPhysFields").hidden = !custom;
  const rb = active.physics?.rigid_body;
  const ct = active.physics?.contact;
  const bodyType = rb?.body_type ?? "dynamic";
  select("candBodyType").value = bodyType;
  input("candMass").disabled = bodyType === "fixed";
  input("candMass").value = String(rb?.mass_kg ?? 1.0);
  input("candFriction").value = String(ct?.friction ?? 0.5);
  input("candRestitution").value = String(ct?.restitution ?? 0.1);
}

function syncCandidatePhysicsFromInputs() {
  if (!active) return;
  active.material = input("candMaterial").value.trim() || "unknown";
  if (select("candPhysMode").value === "auto") {
    delete active.physics;
    el("candPhysFields").hidden = true;
    return;
  }
  el("candPhysFields").hidden = false;
  const bodyType = select("candBodyType").value as "dynamic" | "fixed";
  input("candMass").disabled = bodyType === "fixed";
  const mass = Math.max(0.01, Number(input("candMass").value) || 1.0);
  const friction = Math.max(0, Number(input("candFriction").value) || 0);
  const restitution = Math.min(1, Math.max(0, Number(input("candRestitution").value) || 0));
  active.physics = {
    rigid_body: bodyType === "dynamic" ? { body_type: "dynamic", mass_kg: mass } : { body_type: "fixed" },
    contact: { friction, restitution },
  };
}

for (const id of ["candPhysMode", "candMaterial", "candBodyType", "candMass", "candFriction", "candRestitution"]) {
  el(id).addEventListener("input", syncCandidatePhysicsFromInputs);
  el(id).addEventListener("change", syncCandidatePhysicsFromInputs);
}

el("candEstimate").onclick = () =>
  run(async () => {
    if (!active) return;
    const svc = ensureService();
    status(`Estimating physics for "${active.label}" with Gemini...`);
    const est = await svc.estimatePhysics(active.label, [0.5, 0.5, 0.5], "relative", active.material || "unknown");
    active.physics = est;
    renderCandidatePhysics();
    status(`Estimated physics applied for "${active.label}".`);
  });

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
    include.onchange = () => {
      if (include.checked) excluded.delete(item.id);
      else excluded.add(item.id);
      void draw();
    };
    const name = document.createElement("input");
    name.type = "text";
    name.placeholder = "Object " + (index + 1);
    name.maxLength = 100;
    name.value = item.label === "unknown" ? "" : item.label;
    name.oninput = () => (item.label = name.value.trim() || "unknown");
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "Edit " + (index + 1);
    edit.onclick = () =>
      run(async () => {
        active = item;
        frame.value = item.frame;
        if (tool.value === "add") tool.value = "positive";
        list();
        renderCandidatePhysics();
        await draw();
      });
    row.append(include, name, edit);
    container.append(row);
  });
  renderCandidatePhysics();
}

frame.onchange = () =>
  run(async () => {
    active = candidates.find((c) => c.frame === frame.value && !excluded.has(c.id));
    tool.value = active ? "positive" : "add";
    list();
    await draw();
  });

el("addByText").onclick = () =>
  run(async () => {
    const prompt = input("textPrompt").value.trim();
    if (!prompt) throw Error("Enter an object name or phrase to segment.");
    const svc = ensureService();
    status(`Finding "${prompt}" with SAM 3...`);
    const found = await svc.refine(frame.value, undefined, [], undefined, prompt);
    for (const c of found) candidates.push({ ...c, label: prompt });
    active = candidates[candidates.length - 1];
    input("textPrompt").value = "";
    tool.value = "positive";
    list();
    await draw();
    status(`Added ${found.length} mask${found.length === 1 ? "" : "s"} for "${prompt}".`);
  });

el("undoMask").onclick = () =>
  run(async () => {
    if (!active) return;
    const st = getEditState(active);
    if (!st.history.length) return;
    active.mask = st.history.pop();
    st.points.pop();
    await draw();
  });

el("deleteCand").onclick = () =>
  run(async () => {
    if (!active) return;
    excluded.delete(active.id);
    editStates.delete(active.id);
    candidates = candidates.filter((c) => c !== active);
    active = candidates.find((c) => c.frame === frame.value) ?? candidates[0];
    if (active) frame.value = active.frame;
    else tool.value = "add";
    list();
    await draw();
  });

el("build").onclick = () =>
  run(async () => {
    const files = Array.from(input("media").files!);
    if (!files.length) throw Error("Select a photo, a set of photos or one video.");
    const svc = ensureService();
    clearMaskCaches();
    startBuildTracker("upload");
    try {
      job = await svc.build(files, updateBuildTracker);
    } finally {
      stopBuildTracker();
    }
    if (job.status !== "awaiting_selection") throw Error("Expected object selection");
    candidates = (job.candidates ?? []).map((c) => ({ ...c }));
    excluded.clear();
    frame.replaceChildren(...(job.result!.frames as string[]).map((id, i) => new Option("View " + (i + 1), id)));
    active = candidates[0];
    if (active) frame.value = active.frame;
    tool.value = active ? "positive" : "add";
    setMode("review");
    list();
    await draw();
    status(`Ready for review: ${candidates.length} candidate object${candidates.length === 1 ? "" : "s"} detected.`);
  });

/**
 * Converts a pointer event in viewport coordinates to integer image pixel coordinates.
 * @param event Pointer event originating from the mask review canvas.
 * @returns Image-space pixel coordinates `[x, y]` accounting for object-fit letterboxing.
 */
function position(event: PointerEvent): [number, number] {
  const r = canvas.getBoundingClientRect();
  const scale = Math.min(r.width / canvas.width, r.height / canvas.height);
  return [
    Math.floor((event.clientX - r.left - r.width / 2) / scale + canvas.width / 2),
    Math.floor((event.clientY - r.top - r.height / 2) / scale + canvas.height / 2),
  ];
}

canvas.onpointerdown = (event) => {
  if (busy) return;
  canvas.setPointerCapture(event.pointerId);
  dragStart = dragCurrent = position(event);
};

canvas.onpointermove = (event) => {
  if (!dragStart || busy || tool.value !== "add") return;
  dragCurrent = position(event);
  void draw();
};

canvas.onpointerup = (event) =>
  run(async () => {
    if (!dragStart) return;
    const [x, y] = position(event);
    const [u, v] = dragStart;
    dragStart = dragCurrent = undefined;
    if (Math.min(x, y, u, v) < 0 || Math.max(x, u) >= canvas.width || Math.max(y, v) >= canvas.height) {
      await draw();
      throw Error("Select inside the image.");
    }
    status("Refining mask...");
    if (tool.value === "add") {
      if (Math.abs(x - u) < 3 || Math.abs(y - v) < 3) {
        await draw();
        throw Error("Drag a rectangle around the object.");
      }
      const [created] = await service!.refine(frame.value, undefined, [], [Math.min(u, x), Math.min(v, y), Math.max(u, x), Math.max(y, y)]);
      active = { ...created };
      candidates.push(active);
      tool.value = "positive";
    } else {
      if (!active) throw Error("Choose Edit or draw a new box.");
      const sign = tool.value === "positive" ? 1 : 0;
      const st = getEditState(active);
      const nextPoints: [number, number, number][] = [...st.points, [x, y, sign]];
      const [updated] = await service!.refine(frame.value, active.mask, [[x, y, sign]]);
      st.history.push(active.mask);
      st.points = nextPoints;
      active.mask = updated.mask;
    }
    list();
    await draw();
    status("");
  });

el("cancel").onclick = () => {
  setMode("play");
  status("");
};

el("finish").onclick = () =>
  run(async () => {
    const selected = candidates.filter((item) => !excluded.has(item.id));
    if (!selected.length) throw Error("Select at least one object.");
    setMode("play");
    startBuildTracker("objects");
    try {
      const built = await service!.finish(job.id, selected, updateBuildTracker);
      for (const c of selected) if (c.material && c.material !== "unknown") objectMaterials.set(c.id, c.material);
      await show(built, "RECONSTRUCTED SCENE");
    } catch (err) {
      setMode("review");
      throw err;
    } finally {
      stopBuildTracker();
    }
  });

function populateScenePhysicsSelect() {
  if (!bundle) return;
  const sel = select("physSelect");
  const prev = sel.value;
  const editable = bundle.scene.objects.filter((o) => o.id !== "shell-floor");
  const listObjs = editable.length ? editable : bundle.scene.objects;
  sel.replaceChildren(...listObjs.map((o) => new Option(`${o.label} (${o.id})`, o.id)));
  if (listObjs.some((o) => o.id === prev)) sel.value = prev;
  loadSelectedSceneObjectPhysics();
}

function loadSelectedSceneObjectPhysics() {
  if (!bundle) return;
  const prop = bundle.scene.objects.find((o) => o.id === select("physSelect").value) ?? bundle.scene.objects[0];
  if (!prop) return;
  const isFloor = prop.id === "shell-floor";
  input("physLabel").value = prop.label;
  input("physMaterial").value = objectMaterials.get(prop.id) ?? "";
  const bodyType = prop.physics.rigid_body?.body_type ?? "fixed";
  select("physBodyType").value = bodyType;
  select("physBodyType").disabled = isFloor;
  input("physMass").disabled = isFloor || bodyType === "fixed";
  input("physMass").value = String(prop.physics.rigid_body?.mass_kg ?? 1.0);
  input("physFriction").value = String(prop.physics.contact?.friction ?? 0.5);
  input("physRestitution").value = String(prop.physics.contact?.restitution ?? 0.1);
  const dims = prop.size.map((v) => v.toFixed(2)).join(" x ");
  el("physMeta").textContent = `Dimensions: ${dims} (${bundle.scene.units})`;
}

select("physSelect").onchange = loadSelectedSceneObjectPhysics;
select("physBodyType").onchange = () => {
  input("physMass").disabled = select("physBodyType").value === "fixed";
};

el("physicsBtn").onclick = () => {
  const opening = el("physicsPanel").hidden;
  setMode(opening ? "physics" : "play");
  if (opening) populateScenePhysicsSelect();
};
el("closePhysics").onclick = () => setMode("play");

el("physEstimate").onclick = () =>
  run(async () => {
    if (!bundle) return;
    const svc = ensureService();
    const prop = bundle.scene.objects.find((o) => o.id === select("physSelect").value);
    if (!prop) return;
    const label = input("physLabel").value.trim() || prop.label;
    const mat = input("physMaterial").value.trim() || "unknown";
    status(`Requesting Gemini physics estimate for "${label}"...`);
    const est: PhysicsData = await svc.estimatePhysics(
      label,
      prop.size as [number, number, number],
      bundle.scene.units,
      mat,
    );
    const bt = est.rigid_body?.body_type ?? "fixed";
    select("physBodyType").value = bt;
    input("physMass").disabled = prop.id === "shell-floor" || bt === "fixed";
    if (est.rigid_body?.mass_kg !== undefined) input("physMass").value = String(est.rigid_body.mass_kg);
    if (est.contact?.friction !== undefined) input("physFriction").value = String(est.contact.friction);
    if (est.contact?.restitution !== undefined) input("physRestitution").value = String(est.contact.restitution);
    status(`Gemini estimated ${bt}${est.rigid_body?.mass_kg ? ` (${est.rigid_body.mass_kg} kg)` : ""} for "${label}". Click Apply to scene.`);
  });

el("physApply").onclick = () =>
  run(async () => {
    if (!bundle) return;
    const prop = bundle.scene.objects.find((o) => o.id === select("physSelect").value);
    if (!prop) return;
    const nextLabel = input("physLabel").value.trim() || prop.label;
    const mat = input("physMaterial").value.trim();
    if (mat) objectMaterials.set(prop.id, mat);
    const bt = (prop.id === "shell-floor" ? "fixed" : select("physBodyType").value) as "dynamic" | "fixed";
    const mass = Number(input("physMass").value);
    const friction = Number(input("physFriction").value);
    const restitution = Number(input("physRestitution").value);
    const candidatePhysics: PhysicsData = {
      ...prop.physics,
      rigid_body: bt === "dynamic" ? { body_type: "dynamic", mass_kg: mass } : { body_type: "fixed" },
      contact: { friction, restitution },
    };
    validatePhysics({ ...prop, label: nextLabel, physics: candidatePhysics });
    prop.label = nextLabel;
    prop.physics = candidatePhysics;
    await show(bundle, currentTitle, true);
    status(`Updated physics for "${prop.label}" (${bt}${bt === "dynamic" ? `, ${mass} kg` : ""}).`);
  });

run(() => show(sampleScene(), "SAMPLE SCENE"));
