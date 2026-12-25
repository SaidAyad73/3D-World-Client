import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL,
  args: ["--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.newPage();
  await page.goto(process.env.CLIENT_URL);
  await page.getByText("Click to explore").waitFor();
  const data = await page.evaluate(async () => {
    const { behavior, validatePhysics, defaultPhysics } = await import("/src/physics.ts");
    const { sampleScene } = await import("/src/demo.ts");
    const defaults = defaultPhysics();
    validatePhysics({ id: "def", physics: defaults });
    const warnings = new Set();
    const prop = { id: "prop", volume_m3: 0.25, physics: {} };
    const resolve = (physics, units = "relative", handlers) => {
      prop.physics = physics;
      validatePhysics(prop);
      return behavior(prop, units, warnings, handlers);
    };
    const dynamic = { body_type: "dynamic", density_kg_m3: 20 };
    const results = [
      resolve({}),
      resolve({ rigid_body: { mass_kg: 1 } }),
      resolve({ rigid_body: dynamic }),
      resolve({ rigid_body: dynamic }, "m"),
      resolve({ rigid_body: { ...dynamic, mass_kg: 3 } }, "m"),
      resolve({ contact: { friction: 0, restitution: 0 } }),
      resolve({ contact: { future: true }, future: { value: 8 } }),
      resolve(
        { test: { coefficient: 0.75 } },
        "m",
        new Map([
          [
            "test",
            (data, _prop, _units, out) => {
              out.friction = data.coefficient;
            },
          ],
        ]),
      ),
    ];
    let error;
    try {
      resolve({ contact: { restitution: 1.1 } });
    } catch (cause) {
      error = cause.message;
    }
    return {
      defaults,
      results,
      warnings: [...warnings],
      error,
      scene: sampleScene().scene,
    };
  });
  assert.deepEqual(data.defaults, {
    rigid_body: { body_type: "fixed" },
    contact: { friction: 0.5, restitution: 0.1 },
  });
  assert.deepEqual(data.results, [
    {},
    {},
    {},
    { mass: 5 },
    { mass: 3 },
    { friction: 0, restitution: 0 },
    {},
    { friction: 0.75 },
  ]);
  assert.match(data.error, /contact\/restitution/);
  assert.deepEqual(data.warnings, ["contact.future", "future"]);
  const open = async (scene) =>
    page.locator("#archive").setInputFiles({
      name: "test.zip",
      mimeType: "application/zip",
      buffer: Buffer.from(
        zipSync({ "manifest.json": strToU8(JSON.stringify(scene)) }),
      ),
    });
  const legacy = structuredClone(data.scene);
  legacy.version = 1;
  for (const o of legacy.objects)
    o.physics = { mass_kg: 0, ...o.physics.rigid_body, ...o.physics.contact };
  await open(legacy);
  await page
    .getByText("LOCAL SCENE", { exact: true })
    .waitFor({ timeout: 5000 });
  data.scene.objects[0].physics.extra = { custom: true };
  await open(data.scene);
  await page
    .locator("#progress")
    .filter({ hasText: "extra" })
    .waitFor({ timeout: 5000 });
  const download = page.waitForEvent("download");
  await page.locator("#save").click();
  const files = unzipSync(await readFile(await (await download).path()));
  assert.deepEqual(JSON.parse(strFromU8(files["manifest.json"])), data.scene);
  console.log(
    "Physics behavior, component extension and archive compatibility passed",
  );
} finally {
  await browser.close();
}
