import { play } from "./world";
import { pack, unpack, validate, type Bundle } from "./storage";
import { sampleScene } from "./demo";
import { Service } from "./api";
import type { Candidate, Job } from "./types";

const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const input = (id: string) => el<HTMLInputElement>(id);
const dialog = document.querySelector("dialog")!;
const game = el<HTMLCanvasElement>("game"),
  canvas = el<HTMLCanvasElement>("mask");
const ctx = canvas.getContext("2d")!;
const frame = el<HTMLSelectElement>("frame"),
  tool = el<HTMLSelectElement>("tool");
let bundle: Bundle,
  cleanup: (() => void) | undefined,
  service: Service,
  job: Job;
let candidates: Candidate[] = [],
  active: Candidate | undefined;
const excluded = new Set<string>();
const status = (text: string) => (el("progress").textContent = text);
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
  cleanup = await play(
    game,
    next.scene,
    next.files,
    (text) => (el("hint").textContent = text),
    warnings,
  );
  bundle = next;
  el("title").textContent = title;
  status(
    warnings.size
      ? "Saved but unsupported physics fields: " + [...warnings].join(", ")
      : "",
  );
}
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
