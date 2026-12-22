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
  assert.deepEqual(errors, []);
  console.log("Playback, pickup, throw and offline ZIP replay passed");
} finally {
  await browser.close();
}
