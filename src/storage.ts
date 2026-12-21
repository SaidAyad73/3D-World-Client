import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";
import type { Scene } from "./types";
export type Bundle = { scene: Scene; files: Record<string, Uint8Array> };
export function validate(bundle: Bundle) {
  const { scene, files } = bundle;
  const vector = (a: number[], n = 3) =>
    Array.isArray(a) && a.length === n && a.every(Number.isFinite);
  if (scene.version !== 1 || !vector(scene.spawn) || !scene.objects?.length)
    throw Error("Unsupported or incomplete scene");
  const ids = new Set<string>();
  for (const o of scene.objects) {
    const p = o.physics;
    if (
      !o.id ||
      ids.has(o.id) ||
      !vector(o.position) ||
      !vector(o.rotation, 4) ||
      !vector(o.size) ||
      o.size.some((v) => v <= 0) ||
      !p ||
      !["fixed", "dynamic"].includes(p.body_type) ||
      ![p.mass_kg, p.restitution, p.friction].every(Number.isFinite) ||
      p.mass_kg < 0 ||
      (p.body_type === "dynamic" && !p.mass_kg) ||
      p.restitution < 0 ||
      p.restitution > 1 ||
      p.friction < 0
    )
      throw Error("Invalid scene object: " + o.id);
    ids.add(o.id);
    if (o.asset && (!/^[\w-]+\.glb$/.test(o.asset) || !files[o.asset]?.length))
      throw Error("Missing asset: " + o.asset);
  }
  return bundle;
}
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
export async function unpack(file: File) {
  const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
  if (!files["manifest.json"]) throw Error("Missing manifest.json");
  const scene = JSON.parse(strFromU8(files["manifest.json"]));
  delete files["manifest.json"];
  return validate({ scene, files });
}
