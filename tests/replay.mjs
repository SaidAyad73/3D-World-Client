import { chromium } from "playwright";
import { zipSync } from "fflate";
import assert from "node:assert/strict";
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL,
  args: ["--enable-unsafe-swiftshader"],
});
try {
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  p.on("pageerror", (err) => errors.push(err.message));
  await p.goto(process.env.CLIENT_URL);
  await p.getByText("Click to explore").waitFor();
  const hint = p.locator("#hint");
  await p.locator("#game").click();
  await p.waitForTimeout(600);
  console.log("Target", await hint.innerText());
  await p.keyboard.press("e");
  await p.waitForTimeout(400);
  assert.match(await hint.innerText(), /throw/);
  await p.mouse.click(800, 400);
  await p.waitForTimeout(350);
  assert.doesNotMatch(await hint.innerText(), /throw/);
  await p.keyboard.down("w");
  await p.waitForTimeout(350);
  await p.keyboard.up("w");
  await p.evaluate(() => document.exitPointerLock());
  const download = p.waitForEvent("download");
  await p.locator("#save").click();
  const file = await (await download).path();
  await p.reload();
  await p.getByText("Click to explore").waitFor();
  await p.context().setOffline(true);
  await p.locator("#archive").setInputFiles({
    name: "scene.zip",
    mimeType: "application/zip",
    buffer: await (await import("node:fs/promises")).readFile(file),
  });
  await p.getByText("LOCAL SCENE", { exact: true }).waitFor({ timeout: 5000 });
  await p.locator("#archive").setInputFiles({
    name: "incomplete.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(zipSync({})),
  });
  await p
    .getByText("Error: Missing manifest.json", { exact: true })
    .waitFor({ timeout: 5000 });

  // Build minimal valid glTF 2.0 binary (GLB) helper in Node so browser tests need no bare module imports.
  const makeBoxGlb = (boxes) => {
    const positions = [];
    const indices = [];
    let vBase = 0;
    for (const [cx, cy, cz, sx, sy, sz] of boxes) {
      const hx = sx / 2, hy = sy / 2, hz = sz / 2;
      const verts = [
        [cx - hx, cy - hy, cz - hz], [cx + hx, cy - hy, cz - hz],
        [cx + hx, cy + hy, cz - hz], [cx - hx, cy + hy, cz - hz],
        [cx - hx, cy - hy, cz + hz], [cx + hx, cy - hy, cz + hz],
        [cx + hx, cy + hy, cz + hz], [cx - hx, cy + hy, cz + hz],
      ];
      for (const v of verts) positions.push(...v);
      const tris = [
        0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
        0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6,
        0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
      ];
      for (const t of tris) indices.push(vBase + t);
      vBase += 8;
    }
    const posBuf = Buffer.from(new Float32Array(positions).buffer);
    const idxBuf = Buffer.from(new Uint16Array(indices).buffer);
    const idxPad = (4 - (idxBuf.length % 4)) % 4;
    const bin = Buffer.concat([posBuf, idxBuf, Buffer.alloc(idxPad)]);
    let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i += 3) {
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], positions[i + a]);
        max[a] = Math.max(max[a], positions[i + a]);
      }
    }
    const gltf = {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      buffers: [{ byteLength: bin.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
        { buffer: 0, byteOffset: posBuf.length, byteLength: idxBuf.length, target: 34963 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: positions.length / 3, type: "VEC3", min, max },
        { bufferView: 1, componentType: 5123, count: indices.length, type: "SCALAR" },
      ],
    };
    const jsonRaw = Buffer.from(JSON.stringify(gltf));
    const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
    const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
    const total = 12 + 8 + jsonChunk.length + 8 + bin.length;
    const header = Buffer.alloc(12);
    header.writeUInt32LE(0x46546c67, 0);
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(total, 8);
    const jsonHdr = Buffer.alloc(8);
    jsonHdr.writeUInt32LE(jsonChunk.length, 0);
    jsonHdr.writeUInt32LE(0x4e4f534a, 4);
    const binHdr = Buffer.alloc(8);
    binHdr.writeUInt32LE(bin.length, 0);
    binHdr.writeUInt32LE(0x004e4942, 4);
    return Array.from(Buffer.concat([header, jsonHdr, jsonChunk, binHdr, bin]));
  };
  const benchGlbBytes = makeBoxGlb([
    [0, -0.75, 0, 2, 0.5, 2],
    [0, 0, 0.75, 2, 2.0, 0.5],
  ]);
  const cupGlbBytes = makeBoxGlb([[0, 0, 0, 0.3, 0.4, 0.3]]);

  // Verify concave fixed trimesh + dynamic convexHull prop resting inside seating cavity
  const concaveResult = await p.evaluate(async ({ benchGlbBytes, cupGlbBytes }) => {
    const { play } = await import("/src/world.ts");
    const canvas = document.getElementById("game");
    const scene = {
      version: 2,
      units: "m",
      spawn: [0, 0, -2.5],
      objects: [
        {
          id: "shell-floor",
          label: "Ground",
          color: "#b89979",
          position: [0, -0.05, 0],
          size: [10, 0.1, 10],
          rotation: [0, 0, 0, 1],
          physics: { rigid_body: { body_type: "fixed" } },
        },
        {
          id: "bench",
          label: "bench",
          color: "#dad4c8",
          position: [0, 1, 0],
          size: [2, 2, 2],
          rotation: [0, 0, 0, 1],
          asset: "bench.glb",
          physics: { rigid_body: { body_type: "fixed" }, contact: { friction: 0.7, restitution: 0.1 } },
        },
        {
          id: "cup",
          label: "cup",
          color: "#dad4c8",
          position: [0, 0.72, -0.25],
          size: [0.3, 0.4, 0.3],
          rotation: [0, 0, 0, 1],
          asset: "cup.glb",
          physics: { rigid_body: { body_type: "dynamic", mass_kg: 0.4 }, contact: { friction: 0.6, restitution: 0.1 } },
        },
      ],
    };
    const warnings = new Set();
    const stop = await play(
      canvas,
      scene,
      { "bench.glb": new Uint8Array(benchGlbBytes), "cup.glb": new Uint8Array(cupGlbBytes) },
      () => {},
      warnings,
    );
    await new Promise((r) => setTimeout(r, 900));
    stop();
    return { warnings: [...warnings] };
  }, { benchGlbBytes, cupGlbBytes });
  assert.deepEqual(concaveResult.warnings, []);
  assert.deepEqual(errors, []);
  console.log("Playback, pickup, throw, concave collider and offline ZIP replay passed");
} finally {
  await browser.close();
}
