import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chromium, devices } from "playwright";
import { createStudyPointer } from "../apps/docs/pointer.js";

// Deterministic source checks: one clock, live preferences, cleanup and handoff.
class Host extends EventTarget {
  innerWidth = 390;
  innerHeight = 844;
  document = Object.assign(new EventTarget(), {
    hidden: false,
    hasFocus: () => true,
  });
  media = new Map();
  frames = new Map();
  id = 0;
  matchMedia(query) {
    if (!this.media.has(query))
      this.media.set(
        query,
        Object.assign(new EventTarget(), { matches: false }),
      );
    return this.media.get(query);
  }
  requestAnimationFrame = (fn) => {
    const id = ++this.id;
    this.frames.set(id, fn);
    return id;
  };
  cancelAnimationFrame = (id) => this.frames.delete(id);
  tick(now) {
    const frames = [...this.frames.values()];
    this.frames.clear();
    frames.forEach((fn) => fn(now));
  }
  emit(type, props) {
    this.dispatchEvent(Object.assign(new Event(type), props));
  }
}
const host = new Host();
const source = createStudyPointer(host);
const read = () => source.inputs.pointer.getSnapshot().position;
assert.deepEqual(read(), { x: 195, y: 422 });
const off = source.inputs.pointer.subscribe(() => {});
const off2 = source.inputs.pointer.subscribe(() => {});
assert.equal(host.frames.size, 1);
host.tick(0);
host.tick(3000);
assert.notDeepEqual(read(), { x: 195, y: 422 });
const beforeBlur = read();
host.emit("blur", {});
host.tick(5000);
assert.equal(host.frames.size, 0);
assert.deepEqual(read(), beforeBlur);
host.emit("focus", {});
const reduced = host.matchMedia("(prefers-reduced-motion: reduce)");
reduced.matches = true;
reduced.dispatchEvent(new Event("change"));
assert.equal(host.frames.size, 0);
reduced.matches = false;
reduced.dispatchEvent(new Event("change"));
assert.equal(host.frames.size, 1);
host.document.hidden = true;
host.document.dispatchEvent(new Event("visibilitychange"));
assert.equal(host.frames.size, 0);
host.document.hidden = false;
host.document.dispatchEvent(new Event("visibilitychange"));
assert.equal(host.frames.size, 1);
host.innerWidth = 430;
host.emit("resize", {});
assert.deepEqual(read(), { x: 215, y: 422 });
host.emit("touchstart", {
  changedTouches: [{ identifier: 1 }],
  touches: [{ identifier: 1, clientX: 70, clientY: 90 }],
});
assert.deepEqual(read(), { x: 70, y: 90 });
assert.equal(host.frames.size, 0);
host.emit("touchmove", {
  touches: [
    { identifier: 2, clientX: 10, clientY: 20 },
    { identifier: 1, clientX: 80, clientY: 100 },
  ],
});
assert.deepEqual(read(), { x: 80, y: 100 });
host.emit("touchcancel", { changedTouches: [{ identifier: 1 }] });
host.document.dispatchEvent(new Event("visibilitychange"));
assert.equal(host.frames.size, 0);
off();
off2();
host.emit("pointermove", {
  isPrimary: true,
  pointerType: "mouse",
  clientX: 0,
  clientY: 0,
});
assert.deepEqual(read(), { x: 80, y: 100 });
const reconnect = source.inputs.pointer.subscribe(() => {});
assert.equal(host.frames.size, 0);
host.emit("pointermove", {
  isPrimary: true,
  pointerType: "mouse",
  clientX: 30,
  clientY: 40,
});
assert.deepEqual(read(), { x: 30, y: 40 });
assert.equal(source.showCursor(), false);
reconnect();
const idleHost = new Host();
const stopIdle = createStudyPointer(idleHost).inputs.pointer.subscribe(
  () => {},
);
stopIdle();
assert.equal(idleHost.frames.size, 0);

const server = spawn(
  process.execPath,
  [
    "node_modules/vite/bin/vite.js",
    "preview",
    "apps/docs",
    "--outDir",
    "out",
    "--host",
    "127.0.0.1",
    "--port",
    "5197",
    "--strictPort",
  ],
  { stdio: "pipe" },
);
let output = "";
server.stdout.on("data", (chunk) => (output += chunk));
server.stderr.on("data", (chunk) => (output += chunk));
const url = "http://127.0.0.1:5197";
let browser;
try {
  for (let i = 0; ; i++) {
    if (server.exitCode !== null) throw Error(output);
    try {
      if ((await fetch(url)).ok) break;
    } catch {}
    if (i > 100) throw Error("Site server did not start: " + output);
    await new Promise((r) => setTimeout(r, 100));
  }
  browser = await chromium.launch({ headless: true, channel: "chrome", args: ["--use-fake-device-for-media-stream"] });
  const page = await browser.newPage({
    ...devices["iPhone 13"],
    reducedMotion: "reduce",
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(url);
  assert.equal(await page.locator("html").evaluate(el => getComputedStyle(el).overscrollBehavior), "none");
  assert.equal(await page.getByText("UI you can feel.", { exact: true }).isVisible(), true);
  const cursor = page.locator("[data-study-cursor]");
  await cursor.waitFor({ state: "visible" });
  const position = () =>
    cursor.evaluate((node) => {
      const m = new DOMMatrix(getComputedStyle(node).transform);
      return [m.m41, m.m42];
    });
  assert.deepEqual(await position(), [195, 332]);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForTimeout(1200);
  assert.notDeepEqual(await position(), [195, 332]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const frozen = await position();
  await page.waitForTimeout(100);
  assert.deepEqual(await position(), frozen);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: 120, y: 50 }],
  });
  assert.deepEqual(await position(), [120, 50]);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: 140, y: 80 }],
  });
  await page.waitForTimeout(60);
  assert.deepEqual(await position(), [140, 80]);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await page.waitForTimeout(250);
  assert.deepEqual(await position(), [140, 80]);
  await page.goto(url);
  const instrument = page.locator(".field-recorder");
  assert.equal(await instrument.locator("#take").innerText(), "TAKE 01");
  await instrument.locator(".display[data-oyn-active] canvas").waitFor();
  assert.equal(await instrument.locator(".display canvas").count(), 1);
  const materials = instrument.getByRole("switch", { name: "Material layer" });
  assert.equal(await materials.isChecked(), true);
  await materials.tap();
  assert.equal(await materials.isChecked(), false);
  assert.ok(await instrument.getByText(/We added a border/).isVisible());
  assert.equal(await instrument.locator(".bridge").count(), 0);
  for (const n of [1, 2, 4, 3]) {
    const key = instrument.getByRole("button", {name: "Take " + n});
    await key.tap();
    assert.equal(await key.getAttribute("aria-pressed"), "true");
    assert.equal(await instrument.locator(".display").evaluate(el => [...el.querySelectorAll("*")].map(child => child.localName).join(" ")), "span strong small");
  }
  assert.equal(await instrument.locator("#take").innerText(), "TAKE 03");
  await instrument.getByRole("button", { name: "Take 1" }).tap();
  assert.equal(await instrument.locator(".annotation code").innerText(), "<button>");
  const samples = page.getByRole("region", { name: "Component samples" });
  assert.equal(await samples.locator("figure").count(), 5);
  const favorite = samples.getByRole("button", { name: "Favorite" });
  await favorite.tap();
  assert.equal(await favorite.getAttribute("aria-pressed"), "true");
  await favorite.tap();
  assert.equal(await favorite.getAttribute("aria-pressed"), "false");
  await samples.locator(".sample-card[data-oyn-active]").waitFor();
  assert.ok(await samples.locator("code span").count() > 1);
  await samples.getByRole("tab", { name: "03" }).tap();
  assert.ok(await samples.getByRole("tabpanel", { name: "03" }).isVisible());
  await page.getByRole("tab", { name: "Dark" }).tap();
  assert.equal(await samples.evaluate(el => getComputedStyle(el).colorScheme), "dark");
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 740 });
    await page.reload();
    await page.locator(".field-recorder").getByRole("button", { name: "Play" }).waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      width,
    );
  }
  const reader = await browser.newPage({ javaScriptEnabled: false });
  await reader.goto(url);
  await reader.getByRole("link", { name: "Docs", exact: true }).click();
  assert.equal(
    await reader.getByRole("heading", { level: 1 }).innerText(),
    "Getting started",
  );
  await reader.getByRole("link", { name: "Explore components" }).click();
  await reader.getByRole("link", { name: "Button", exact: true }).click();
  assert.equal(
    await reader.locator('link[rel="canonical"]').getAttribute("href"),
    "https://oyn.dev/components/button/",
  );
  assert.match(
    await reader.locator("pre").first().innerText(),
    /shadcn@latest add/,
  );
  await reader.close();
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await desktop.addInitScript(() => {
    const add = Worklet.prototype.addModule;
    Worklet.prototype.addModule = async function(url, ...options) {
      await add.call(this, url, ...options);
      if (String(url).includes("disc-audio")) window.discReady = true;
    };
  });
  await desktop.goto(url);
  await desktop.waitForFunction(() => window.discReady);
  assert.equal(await desktop.locator("iframe").count(), 0);
  const recorder = desktop.locator(".field-recorder");
  const play = recorder.getByRole("button", { name: "Play" });
  await recorder.locator(".cast[data-oyn-active]").waitFor({ state: "attached" });
  await desktop.context().grantPermissions(["microphone"]);
  await recorder.getByRole("button", {name:"Record", exact:true}).click();
  await recorder.locator("#elapsed").filter({hasText:/0:0[1-5]/}).waitFor();
  const recording = await recorder.evaluate(async root => {
    const rotor = root.querySelector(".rotor canvas");
    const display = root.querySelector(".display canvas");
    let discFrames = 0, displayFrames = 0, staticFrames = 0, layoutWrites = 0;
    const proto = GPUCanvasContext.prototype, original = proto.getCurrentTexture;
    proto.getCurrentTexture = function() {
      if (this.canvas === rotor) discFrames++;
      else if (this.canvas === display) displayFrames++;
      else if (root.contains(this.canvas)) staticFrames++;
      return original.call(this);
    };
    const observer = new MutationObserver(rs => layoutWrites += rs.length);
    observer.observe(root, {subtree:true, childList:true, attributes:true, attributeFilter:["style","class"]});
    try {
      for (let i=0; i<30; i++) await new Promise(requestAnimationFrame);
      return { discFrames, displayFrames, staticFrames, layoutWrites };
    } finally { proto.getCurrentTexture = original; observer.disconnect(); }
  });
  assert.ok(recording.discFrames > 15 && recording.displayFrames > 15, JSON.stringify(recording));
  assert.equal(recording.staticFrames, 0);
  assert.equal(recording.layoutWrites, 0);
  await recorder.getByRole("button", {name:"Stop", exact:true}).click();
  await recorder.getByText("TAKE 01", {exact:true}).waitFor();
  await recorder.getByRole("switch", { name: "Material layer" }).click();
  assert.equal(await recorder.locator(".housing canvas").count(), 0);
  assert.equal(await recorder.locator(".signature, .well-floor, .grip").count(), 0);
  const deck = recorder.locator(".deck");
  await deck.hover({position:{x:20,y:20}});
  await deck.locator(".plate-face[data-oyn-active] canvas").waitFor();
  await recorder.locator(".panel").hover({position:{x:22,y:4}});
  await recorder.locator(".panel .plate-face[data-oyn-active] canvas").waitFor();
  assert.equal(await recorder.locator(".housing canvas").count(), 1);
  await play.hover();
  await recorder.locator('[aria-label="Play"][data-oyn-active]').waitFor();
  assert.equal(await recorder.locator(".housing canvas").count(), 1);
  await play.click();
  await recorder.locator("#elapsed").filter({ hasText: /0:0[1-5]/ }).waitFor();
  await recorder.getByRole("button", { name: "Stop" }).click();
  await recorder.getByRole("switch", { name: "Material layer" }).click();
  await recorder.locator(".cast[data-oyn-active]").waitFor({ state: "attached" });
  const theme = desktop.getByRole("tablist", { name: "Color scheme" });
  for (const name of ["Dark", "Light"]) {
    await theme.getByRole("tab", { name, exact: true }).click();
    const dimensions = await theme.getByRole("tab").evaluateAll(tabs =>
      tabs.map(tab => [tab.offsetWidth, tab.offsetHeight]),
    );
    assert.deepEqual(dimensions, [[26, 26], [26, 26]]);
  }
  await desktop.goto(url + "/docs/");
  const picker = desktop.getByRole("tablist", { name: "Time range" });
  assert.equal(await picker.getByRole("tab", { selected: true }).innerText(), "Week");
  await picker.getByRole("tab", { name: "Day" }).click();
  assert.equal(await picker.getByRole("tab", { selected: true }).innerText(), "Day");
  await desktop.keyboard.press("ArrowLeft");
  assert.equal(await picker.getByRole("tab", { selected: true }).innerText(), "Month");
  assert.equal(await desktop.getByRole("tabpanel", { includeHidden: true }).count(), 0);
  assert.match(await desktop.locator("pre").first().innerText(), /shadcn@latest add .*\/r\/tabs\.json/);

  await desktop.goto(url + "/components/button/");
  const save = desktop.getByRole("button", { name: "Save", exact: true });
  const saving = save.and(desktop.locator('[aria-busy="true"]'));
  await save.click();
  await saving.waitFor();
  assert.ok(await save.isDisabled());
  await saving.waitFor({ state: "detached" });
  assert.ok(await save.isEnabled());
  await page.goto(url + "/components/button-group/");
  const touchGroup = page.getByRole("group", { name: "Clipboard actions", exact: true });
  await touchGroup.locator("button[data-oyn-active]").last().waitFor();
  await touchGroup.scrollIntoViewIfNeeded();
  const points = await touchGroup.getByRole("button").evaluateAll(buttons => buttons.map(button => {
    const r = button.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }));
  const clicked = await touchGroup.evaluateHandle(group => {
    const clicks = [];
    group.addEventListener("click", event => {
      const button = event.target.closest("button");
      if (button) clicks.push(button.textContent);
    });
    return clicks;
  });
  async function touchKey(end) {
    await cdp.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [points[0]]});
    if (end) await cdp.send("Input.dispatchTouchEvent", {type: "touchMove", touchPoints: [end]});
    await cdp.send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});
  }
  await touchKey(null);
  await touchKey(points[2]);
  await touchKey({ x: points[2].x + 45, y: points[2].y });
  assert.deepEqual(await clicked.jsonValue(), ["Cut", "Paste"]);

  await desktop.goto(url + "/components/tabs/");
  await desktop.locator("[data-study-cursor]").waitFor({ state: "attached" });
  assert.equal(await desktop.locator("[data-study-cursor]").isVisible(), false);
  await desktop.mouse.move(400, 300);
  assert.equal(await desktop.locator("[data-study-cursor]").isVisible(), false);
  const rail = desktop.getByRole("tablist", { name: "Ceramic details" });
  await desktop.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(
    await rail
      .locator("[data-oyn-indicator]")
      .evaluate((el) => getComputedStyle(el).transitionDuration),
    "0s",
  );
  const transparent = "rgba(0, 0, 0, 0)";
  assert.equal(await rail.evaluate(el => getComputedStyle(el).backgroundColor), transparent);
  assert.ok(await rail.getByRole("tab").evaluateAll(
    (tabs, clear) => tabs.every(tab => getComputedStyle(tab).backgroundColor === clear),
    transparent,
  ));
  assert.notEqual(await rail.locator("[data-oyn-indicator]").evaluate(
    el => getComputedStyle(el).backgroundColor,
  ), transparent);
  const ghostTabs = rail.locator('[role="tab"][data-oyn-control]');
  assert.deepEqual(await ghostTabs.allTextContents(), ["Light", "Motion"]);
  await rail.getByRole("tab", { name: "Motion" }).focus();
  await desktop.keyboard.press("ArrowLeft");
  assert.ok(await desktop.getByRole("tabpanel", { name: "Light" }).isVisible());
  assert.deepEqual(await ghostTabs.allTextContents(), ["Surface", "Motion"]);
  await desktop.goto(url + "/components/side-nav/");
  const basicNav = desktop.getByRole("navigation", { name: "Workspace", exact: true });
  const indicator = basicNav.locator("[data-oyn-nav-indicator]");
  assert.equal(await indicator.evaluate(el => getComputedStyle(el).transitionDuration), "0s");
  await desktop.emulateMedia({ reducedMotion: "no-preference" });
  await indicator.evaluate(el => {
    el.addEventListener("transitionend", event => {
      if (event.target === el && event.propertyName === "transform") el.dataset.slideFinished = "";
    }, { once: true });
  });
  await basicNav.getByRole("link", { name: "Projects" }).click();
  assert.equal(await basicNav.locator("[aria-current=page]").innerText(), "Projects");
  await basicNav.locator("[data-oyn-nav-indicator][data-slide-finished]").waitFor();
  assert.ok(await basicNav.evaluate(nav => {
    const indicator = nav.querySelector("[data-oyn-nav-indicator]");
    const current = nav.querySelector("[aria-current=page]");
    return Math.abs(indicator.getBoundingClientRect().top - current.getBoundingClientRect().top) < 1;
  }));
  assert.equal(await basicNav.locator("[aria-busy=true]").count(), 0);
  const contrastNav = desktop.getByRole("navigation", { name: "High contrast workspace" });
  await contrastNav.getByRole("link", { name: "Favorites" }).click();
  assert.equal(await contrastNav.locator("[aria-current=page]").innerText(), "Favorites");
  // Native CSS and the app input remain usable without a GPU; no backend retry.
  const fallback = await browser.newPage({ ...devices["iPhone 13"] });
  await fallback.addInitScript(() =>
    Object.defineProperty(navigator, "gpu", { value: undefined }),
  );
  await fallback.goto(url);
  const nativeRecorder = fallback.locator(".field-recorder");
  await nativeRecorder.getByRole("switch", { name: "Material layer" }).tap();
  await nativeRecorder.getByRole("button", { name: "Take 4" }).tap();
  assert.equal(await nativeRecorder.locator("#take").innerText(), "TAKE 04");
  assert.equal(await nativeRecorder.locator("canvas").count(), 0);
  await fallback.goto(url + "/docs/");
  const nativePicker = fallback.getByRole("tablist", { name: "Time range" });
  await nativePicker.getByRole("tab", { name: "Month" }).tap();
  assert.equal(await nativePicker.getByRole("tab", { selected: true }).innerText(), "Month");
  assert.equal(await nativePicker.locator("canvas").count(), 0);
  await fallback.goto(url + "/components/tabs/");
  await fallback.locator("[data-study-cursor]").waitFor({ state: "visible" });
  await fallback
    .getByLabel("Ceramic details")
    .getByRole("tab", { name: "Light" })
    .tap();
  assert.equal(
    await fallback.getByRole("tabpanel", { name: "Light" }).isVisible(),
    true,
  );
  assert.equal(await fallback.locator("[data-oyn-active]").count(), 0);
  assert.equal(await fallback.getByRole("tabpanel", { name: "Light" })
    .evaluate(el => getComputedStyle(el).transitionDuration), "0s");
  await fallback.goto(url + "/components/side-nav/");
  const nav = fallback.getByRole("navigation", { name: "Workspace with loading" });
  const projects = nav.getByRole("link", { name: "Projects" });
  const favorites = nav.getByRole("link", { name: "Favorites" });
  await projects.focus();
  assert.equal(await nav.locator("[aria-current=page]").innerText(), "Overview");
  await fallback.keyboard.press("Enter");
  await nav.locator('[href="#projects"][aria-busy=true]').waitFor();
  await favorites.tap();
  await nav.locator('[href="#favorites"][aria-busy=true]').waitFor();
  await nav.locator('[href="#favorites"][aria-current=page]').waitFor();
  assert.equal(await nav.locator("[aria-busy=true]").count(), 0);
  assert.equal(await projects.getAttribute("aria-current"), null);
  await fallback.emulateMedia({ reducedMotion: "reduce" });
  assert.deepEqual(errors, []);
  console.log(
    "PASS: site center, arrow, idle motion, reduced motion, visibility, touch takeover/cancel, cleanup, native controls, desktop, narrow layouts and CSS fallback.",
  );
} finally {
  await browser?.close();
  server.kill();
}
