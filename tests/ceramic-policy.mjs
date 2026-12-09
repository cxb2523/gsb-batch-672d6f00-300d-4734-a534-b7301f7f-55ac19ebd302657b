import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chromium } from "playwright";
import { createCeramicMaterial } from "../packages/materials/dist/ceramic/index.js";
import { resolveCeramicParameters } from "../packages/materials/dist/ceramic/parameters.js";

const options = { shadowStrength: 1, darkFrost: 0.25 };
const finish = resolveCeramicParameters(options);
assert.ok(finish.values[23] > 0, "Ceramic lights the face by default");
assert.equal(resolveCeramicParameters({ pointerGlowStrength: 0 }).values[23], 0);
assert.equal(finish.values[19], 0);
assert.deepEqual(finish.values.slice(4, 8), [0, 0, 0, 0]);
for (const [key, value] of [
  ["pointerGlowStrength", -0.01],
  ["coreRadius", -1],
  ["mainDiffuserRadius", -1],
  ["sideDiffuserRadius", -1],
  ["sideLightHeight", -1],
]) {
  assert.throws(() => createCeramicMaterial({ [key]: value }), new RegExp(key));
}
const independent = resolveCeramicParameters({ sideLightHeight: 24, coreRadius: 3.04, mainDiffuserRadius: 0, sideDiffuserRadius: 100 });
assert.equal(independent.values[20], 24);
assert.deepEqual(independent.values.slice(24, 27), [100, 0, 3.04]);
const fixtureUrl =
  "http://127.0.0.1:5199/tests/fixtures/material-lifecycle.html";
const server = spawn(
  process.execPath,
  [
    "node_modules/vite/bin/vite.js",
    "--host",
    "127.0.0.1",
    "--port",
    "5199",
    "--strictPort",
  ],
  { stdio: "pipe" },
);
let browser;
try {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(fixtureUrl)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ colorScheme: "light" });
  await page.goto(fixtureUrl);
  await page.evaluate(async () => {
    const { createEngine } = await import("/packages/core/src/engine.ts");
    const { createCeramicMaterial } = await import("/packages/materials/src/ceramic/material.ts");
    const engine = createEngine();
    const source = createCeramicMaterial({ elevation: 8 });
    const hosts = ["light dark", "only dark"].map(colorScheme => {
      const element = document.createElement("div");
      element.style.cssText = "width:40px;height:40px;--brand:oklch(1 0 0);--oyn-surface-color:light-dark(var(--brand), #123)";
      element.style.colorScheme = colorScheme;
      element.className = "policy-surface";
      document.body.append(element);
      let binding, snapshot, reads = 0;
      const material = Object.create(source);
      material.bind = context => {
        const readColors = () => {
          const next = context.readColors();
          if (next !== snapshot) reads++;
          return snapshot = next;
        };
        return binding = source.bind({ ...context, readColors });
      };
      engine.entries.set(element, { element, material });
      return () => ({
        reads, color: [...binding.material.parameters.snapshot().slice(4, 8)].map(x => Math.round(x * 255)),
        height: binding.material.parameters.get(1),
      });
    });
    window.policy = { engine, source, read: () => hosts.map(host => host()) };
    engine.start();
  });
  const states = () => page.evaluate(() => policy.read());
  await page.waitForFunction(() => {
    try { return policy.read().every(host => host.reads === 1); } catch { return false; }
  });
  assert.deepEqual((await states()).map(host => host.color), [[255,255,255,255], [17,34,51,255]]);
  await page.evaluate(() => { policy.source.setElevation(-4); policy.engine.requestMeasure(); });
  await page.waitForTimeout(80);
  assert.deepEqual((await states()).map(host => [host.height, host.reads]), [[-4,1], [-4,1]]);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => policy.read()[0].reads === 2);
  assert.deepEqual((await states()).map(host => host.color), [[17,34,51,255], [17,34,51,255]]);
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => policy.read()[0].reads === 3);
  assert.deepEqual((await states())[0].color, [255,255,255,255]);
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = "html.dark .policy-surface { --oyn-surface-color: rgb(255 128 0 / .5) !important }";
    document.head.append(style);
    document.documentElement.classList.add("dark");
  });
  await page.waitForFunction(() => policy.read()[0].reads === 4);
  assert.deepEqual((await states())[0].color, [255,128,0,128]);
  await page.evaluate(() => {
    document.documentElement.classList.add("unrelated");
    policy.engine.requestMeasure();
  });
  await page.waitForTimeout(80);
  assert.equal((await states())[0].reads, 4);
  await page.evaluate(() => {
    const host = document.querySelector(".policy-surface");
    host.classList.remove("policy-surface");
    host.style.removeProperty("--oyn-surface-color");
    host.parentElement.style.setProperty("--oyn-surface-color", "red");
    policy.engine.refreshColors();
  });
  await page.waitForFunction(() => policy.read()[0].reads === 5);
  assert.deepEqual((await states())[0].color, [0, 0, 0, 0], "An uncolored host inside a colored parent has transparent pigment");
  await page.evaluate(() => policy.engine.stop());
  console.log("PASS Ceramic CSS colors, shared targets, system theme changes and cached reads.");
} finally {
  await browser?.close();
  server.kill();
}
