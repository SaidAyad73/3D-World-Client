/**
 * Scene archive validation, ZIP export, and ZIP import using `fflate`.
 */
import { upgradeArchive, validatePhysics } from "./physics";
import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";
import type { Scene } from "./types";
/** In-memory scene manifest paired with its binary GLB asset buffers. */
export type Bundle = { scene: Scene; files: Record<string, Uint8Array> };
/**
 * Validates scene metadata, transforms, physics payloads, and binary GLB asset headers before simulation.
 * @param bundle Scene manifest and binary GLB asset map to validate.
 * @returns The validated bundle reference.
 * @throws {Error} When the manifest is incomplete, IDs collide, transforms/sizes/physics are invalid, or any GLB asset is missing or malformed.
 */
export function validate(bundle: Bundle) {
  const { scene, files } = bundle;
  const vector = (a: number[], n = 3) =>
    Array.isArray(a) && a.length === n && a.every(Number.isFinite);
  if (
    !scene ||
    scene.version !== 2 ||
    !Array.isArray(scene.objects) ||
    !["m", "relative"].includes(scene.units) ||
    !vector(scene.spawn) ||
    !scene.objects?.length
  )
    throw Error("Unsupported or incomplete scene");
  const ids = new Set<string>();
  for (const o of scene.objects) {
    if (
      typeof o.id !== "string" ||
      !o.id ||
      typeof o.label !== "string" ||
      typeof o.color !== "string" ||
      ids.has(o.id) ||
      !vector(o.position) ||
      !vector(o.rotation, 4) ||
      Math.abs(Math.hypot(...o.rotation) - 1) > 1e-4 ||
      !vector(o.size) ||
      o.size.some((v) => v <= 0) ||
      (o.volume_m3 !== undefined &&
        (!Number.isFinite(o.volume_m3) || o.volume_m3 <= 0))
    )
      throw Error("Invalid scene object: " + o.id);
    validatePhysics(o);
    ids.add(o.id);
    if (o.asset && (!/^[\w-]+\.glb$/.test(o.asset) || !files[o.asset]?.length))
      throw Error("Missing asset: " + o.asset);
    if (o.asset) {
      const bytes = files[o.asset];
      const header = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      if (
        bytes.length < 20 ||
        header.getUint32(0, true) !== 0x46546c67 ||
        header.getUint32(4, true) !== 2 ||
        header.getUint32(8, true) !== bytes.length
      )
        throw Error("Invalid or incomplete GLB: " + o.asset);
    }
  }
  return bundle;
}
/**
 * Packages a scene manifest and its GLB files into `scene.zip` and triggers a browser download.
 * @param bundle Validated scene bundle whose manifest and GLB assets are archived.
 */
export function pack({ scene, files }: Bundle) {
  const data = zipSync(
    { ...files, "manifest.json": strToU8(JSON.stringify(scene)) },
    { level: 1 },
  );
  const a = document.createElement("a");
  a.download = "scene.zip";
  a.href = URL.createObjectURL(
    new Blob([new Uint8Array(data)], { type: "application/zip" }),
  );
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
/**
 * Unzips a scene archive, upgrades legacy v1 manifests in memory, and validates the resulting bundle.
 * @param file User-selected `.zip` archive file.
 * @returns Validated scene bundle containing the parsed manifest and extracted `.glb` buffers.
 * @throws {Error} When duplicate ZIP entries exist, `manifest.json` is missing, or validation fails.
 */
export async function unpack(file: File) {
  const seen = new Set<string>();
  const files = unzipSync(new Uint8Array(await file.arrayBuffer()), {
    filter(entry) {
      if (seen.has(entry.name))
        throw Error("Duplicate ZIP entry: " + entry.name);
      seen.add(entry.name);
      return entry.name === "manifest.json" || /^[\w-]+\.glb$/.test(entry.name);
    },
  });
  if (!files["manifest.json"]) throw Error("Missing manifest.json");
  const scene = upgradeArchive(JSON.parse(strFromU8(files["manifest.json"])));
  delete files["manifest.json"];
  return validate({ scene, files });
}
