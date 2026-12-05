// Xvfb acceptance for the independent native plugin surfaces (ADR 0074 §2, ADR 0077 §3):
//   * the cgs-plugin:// asset protocol (same-plugin only, traversal/symlink/disabled rejection)
//   * real sandboxed plugin BrowserWindows (geometry, destruction, preload bridge, no cgsDesktop)
//   * permissions and CSP (window:overlay, ui:style, network deny-by-default/exact domains)
//   * literal-CSS overlays (rigorous rejection, reversible removal, never applied to plugin windows)
//   * followMainWindow and display-removal recovery
//
// Usage: xvfb-run -a electron test/desktop/surfaces-smoke.mjs --no-sandbox
// No build is required: the main window is served from a temporary `cgs://app/` fixture.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain, protocol, screen, session } from "electron";
import { APP_URL, handleAppRequests, registerAppScheme } from "../../desktop/app-protocol.mjs";
import { PLUGIN_SCHEME, createPluginSurfaces, pluginScheme } from "../../desktop/plugins/surfaces.mjs";

const project = path.resolve(import.meta.dirname, "../..");
const root = mkdtempSync(path.join(os.tmpdir(), "cgs-plugin-surfaces-"));
const mainDir = path.join(root, "main");
const assetsDir = path.join(root, "assets");
const normalDir = path.join(assetsDir, "normal");
const overlayDir = path.join(assetsDir, "overlay");
const preload = path.join(project, "desktop/plugins/window-preload.cjs");

app.disableHardwareAcceleration();
app.setPath("userData", path.join(root, "user-data"));
app.on("window-all-closed", () => {});
registerAppScheme(protocol, [pluginScheme]);

const windows = [];
let surfaces;

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function until(check, label, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

function write(relative, content) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function pluginHtml(page) {
  return `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="./app.css"></head>
<body><div data-page="${page}"></div><script src="./app.js"></script></body></html>`;
}

function prepareAssets() {
  write("main/index.html", '<!doctype html><html><head><meta charset="utf-8"><style>html{background:#101014}body{margin:0}</style></head><body><div id="main">main</div></body></html>');
  write("assets/normal/index.html", pluginHtml("index"));
  write("assets/normal/follow.html", pluginHtml("follow"));
  write("assets/normal/second.html", pluginHtml("second"));
  write("assets/normal/app.css", "body{background:#123456}");
  write("assets/normal/app.js", 'document.documentElement.dataset.pluginReady = "1";');
  write("assets/overlay/theme.css", ':root{--cgs-overlay-test:1}body{background-image:url("cgs-plugin://overlay/bg.png")}');
  writeFileSync(path.join(overlayDir, "bg.png"), PNG_1X1);
  write("assets/overlay/import.css", '@import url("https://example.com/theme.css");');
  write("assets/overlay/external.css", 'body{background-image:url("https://example.com/bg.png")}');
  write("assets/overlay/escaped.css", 'body{background-image:u\\72l("https://example.com/bg.png")}');
  write("assets/overlay/javascript.css", 'body{background-image:url("javascript:alert(1)")}');
  write("secret.txt", "outside the plugin asset root");
  symlinkSync(path.join(root, "secret.txt"), path.join(normalDir, "leak.txt"));
}

function pluginWindows(pluginId) {
  return BrowserWindow.getAllWindows().filter((win) =>
    !win.isDestroyed() && win.webContents.getURL().startsWith(`${PLUGIN_SCHEME}://${pluginId}/`));
}

function findPluginWindow(pluginId, asset) {
  return BrowserWindow.getAllWindows().find((win) =>
    !win.isDestroyed() && win.webContents.getURL() === `${PLUGIN_SCHEME}://${pluginId}/${asset}`);
}

function intersects(a, b) {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)) > 0;
}

function insideAnyDisplay(bounds) {
  return screen.getAllDisplays().some((display) => intersects(display.workArea, bounds));
}

function evaluate(win, script) {
  return win.webContents.executeJavaScript(script);
}

async function run() {
  prepareAssets();
  handleAppRequests({ protocol, root: mainDir });

  const rpcCalls = [];
  async function rendererRpc(pluginId, windowId, action, payload) {
    rpcCalls.push({ pluginId, windowId, action, payload });
    if (action === "fail") throw new Error("host_rejected");
    return { ok: true, pluginId, windowId, action, payload };
  }

  surfaces = createPluginSurfaces({
    BrowserWindow,
    session,
    screen,
    ipcMain,
    preload,
    rendererRpc,
  });
  surfaces.handle(protocol);

  const main = new BrowserWindow({
    width: 900,
    height: 700,
    show: true,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  windows.push(main);
  main.setBounds({ x: 100, y: 100, width: 900, height: 700 });
  await main.loadURL(APP_URL);
  surfaces.attachMain(main);

  const descriptors = [
    { id: "overlay", mode: "overlay", permissions: ["ui:style"], assetsDir: overlayDir, overlay: "theme.css" },
    { id: "normal", mode: "normal", permissions: ["window:overlay"], assetsDir: normalDir },
    { id: "nonet", mode: "normal", permissions: ["window:overlay"], assetsDir: normalDir },
    { id: "net", mode: "normal", permissions: ["window:overlay", "network"], assetsDir: normalDir, network: ["example.com"] },
    { id: "no-window", mode: "normal", permissions: ["session:read"], assetsDir: normalDir },
    { id: "net-mismatch", mode: "normal", permissions: ["window:overlay"], assetsDir: normalDir, network: ["example.com"] },
    { id: "bad-import", mode: "overlay", permissions: ["ui:style"], assetsDir: overlayDir, overlay: "import.css" },
    { id: "bad-external", mode: "overlay", permissions: ["ui:style"], assetsDir: overlayDir, overlay: "external.css" },
    { id: "bad-escaped", mode: "overlay", permissions: ["ui:style"], assetsDir: overlayDir, overlay: "escaped.css" },
    { id: "bad-js", mode: "overlay", permissions: ["ui:style"], assetsDir: overlayDir, overlay: "javascript.css" },
    { id: "bad-traversal", mode: "overlay", permissions: ["ui:style"], assetsDir: overlayDir, overlay: "../theme.css" },
    { id: "overlay-no-perm", mode: "overlay", permissions: [], assetsDir: overlayDir, overlay: "theme.css" },
    { id: "overlay-window", mode: "overlay", permissions: ["ui:style", "window:overlay"], assetsDir: overlayDir, overlay: "theme.css" },
  ];
  const summary = await surfaces.configure(descriptors);
  const errorIds = new Set(summary.errors.map(({ id }) => id));
  for (const id of ["net-mismatch", "bad-import", "bad-external", "bad-escaped", "bad-js", "bad-traversal", "overlay-no-perm", "overlay-window"]) {
    assert(errorIds.has(id), `expected a descriptor error for ${id}: ${JSON.stringify(summary.errors)}`);
  }
  assert(!summary.overlays.includes("bad-import") && summary.overlays.includes("overlay"));

  const overlayValue = () => evaluate(main, `getComputedStyle(document.documentElement).getPropertyValue("--cgs-overlay-test").trim()`);
  await until(async () => (await overlayValue()) === "1", "the literal CSS overlay is applied");

  // A main-page navigation drops inserted CSS; attachMain must put it back.
  const loaded = new Promise((resolve) => main.webContents.once("did-finish-load", resolve));
  main.reload();
  await loaded;
  await until(async () => (await overlayValue()) === "1", "the overlay survives a main-window reload");

  // --- normal plugin window: permissions, bridge, geometry and destruction -------------------------------------------
  const opened = await surfaces.call("normal", "open", { width: 100000, height: 100000, x: -50000, y: 50000 });
  assert.equal(typeof opened.windowId, "string");
  const plugin = findPluginWindow("normal", "index.html");
  assert(plugin, "a real BrowserWindow was created for the plugin");
  await until(() => evaluate(plugin, `document.documentElement.dataset.pluginReady === "1"`), "the plugin page loads its own assets");
  assert.equal(plugin.webContents.getURL(), `${PLUGIN_SCHEME}://normal/index.html`);

  const bounds = plugin.getBounds();
  const display = screen.getDisplayMatching(bounds);
  assert(bounds.width >= 64 && bounds.height >= 64, `minimum useful popup size: ${JSON.stringify(bounds)}`);
  assert(bounds.width <= display.workArea.width && bounds.height <= display.workArea.height, "popup size is bounded by the display");
  assert(
    bounds.x >= display.workArea.x && bounds.x + bounds.width <= display.workArea.x + display.workArea.width &&
    bounds.y >= display.workArea.y && bounds.y + bounds.height <= display.workArea.y + display.workArea.height,
    `popup position is bounded by the display: ${JSON.stringify(bounds)} vs ${JSON.stringify(display.workArea)}`,
  );

  const bridge = await evaluate(plugin, `({
    desktop: typeof window.cgsDesktop,
    require: typeof window.require,
    rpc: typeof window.cgsPlugin?.rpc,
    assets: window.cgsPlugin?.assetsUrl("app.css"),
  })`);
  assert.deepEqual(bridge, { desktop: "undefined", require: "undefined", rpc: "function", assets: `${PLUGIN_SCHEME}://normal/app.css` });

  const reply = await evaluate(plugin, `window.cgsPlugin.rpc("ping", { value: 1 })`);
  assert.deepEqual(reply, { ok: true, pluginId: "normal", windowId: opened.windowId, action: "ping", payload: { value: 1 } });
  assert.equal(rpcCalls.at(-1).pluginId, "normal");
  assert.match(await evaluate(plugin, `window.cgsPlugin.rpc("fail").then(() => "resolved", (error) => error.message)`), /host_rejected/);

  await evaluate(plugin, `void (window.unsubscribe = window.cgsPlugin.onMessage((...args) => { window.push = args; }))`);
  assert.deepEqual(await surfaces.call("normal", "send", { windowId: opened.windowId, name: "update", data: { text: "欢迎" } }), { sent: true });
  assert.deepEqual(await until(() => evaluate(plugin, "window.push"), "plugin push"),
    ["update", { text: "欢迎" }]);
  await evaluate(plugin, `window.unsubscribe()`);

  const resized = await evaluate(plugin, `window.cgsPlugin.setSize(123, 234)`);
  assert.equal(resized.width, 123);
  assert.equal(resized.height, 234);
  await evaluate(plugin, `window.cgsPlugin.setAlwaysOnTop(true)`);
  await evaluate(plugin, `window.cgsPlugin.setClickThrough(false)`);
  assert.deepEqual(await evaluate(plugin, `window.cgsPlugin.setInteractiveRegions([{ x: 5, y: 5, width: 20, height: 20 }])`), { count: 1 });
  assert.deepEqual(await evaluate(plugin, `window.cgsPlugin.setInteractiveRegions([])`), { count: 0 });
  assert.equal(typeof (await evaluate(plugin, `window.cgsPlugin.bounds()`)).x, "number");
  assert.equal(await evaluate(plugin, `(() => { const ok = window.cgsPlugin.startDrag(10, 10); window.dispatchEvent(new PointerEvent("pointerup")); return ok; })()`), true);

  const hostBounds = await surfaces.call("normal", "bounds", { windowId: opened.windowId });
  assert.deepEqual(hostBounds, plugin.getBounds());
  const huge = await surfaces.call("normal", "resize", { windowId: opened.windowId, width: 50000, height: 50000 });
  assert(huge.width <= display.workArea.width && huge.height <= display.workArea.height);
  const tiny = await surfaces.call("normal", "resize", { windowId: opened.windowId, width: 1, height: 1 });
  assert(tiny.width >= 64 && tiny.height >= 64, "resize keeps a usable minimum");
  await surfaces.call("normal", "setAlwaysOnTop", { windowId: opened.windowId, value: false });
  assert.deepEqual(await surfaces.call("normal", "setClickThrough", { windowId: opened.windowId, value: true }), { clickThrough: true });

  // Overlays belong to the main window only.
  assert.equal(await evaluate(plugin, `getComputedStyle(document.documentElement).getPropertyValue("--cgs-overlay-test").trim()`), "");

  // CSP: no network permission denies external connections; the page may still read its own assets.
  const csp = await evaluate(plugin, `fetch(location.href).then((response) => response.headers.get("content-security-policy"))`);
  assert(csp.includes("connect-src 'self'"), csp);
  assert(!csp.includes("example.com"), csp);
  assert.equal(await evaluate(plugin, `fetch("https://example.com/").then(() => false, () => true)`), true);
  assert.equal(await evaluate(plugin, `fetch("cgs-plugin://overlay/theme.css").then(() => false, () => true)`), true);

  // Same-plugin paths only: a symlink out of the plugin tree and encoded traversal are refused.
  assert.notEqual(await evaluate(plugin, `fetch("cgs-plugin://normal/leak.txt").then((response) => response.status, () => 0)`), 200);
  assert.notEqual(await evaluate(plugin, `fetch("cgs-plugin://normal/%2e%2e%2fsecret.txt").then((response) => response.status, () => 0)`), 200);
  assert.equal(await evaluate(plugin, `fetch("cgs-plugin://normal/app.css").then((response) => response.status, () => 0)`), 200);

  // The default-session handler serves only overlay styles and their static assets, not normal plugin pages.
  const mainFetch = (url) => evaluate(main, `fetch(${JSON.stringify(url)}).then((response) => response.status, () => 0)`);
  assert.equal(await mainFetch(`${PLUGIN_SCHEME}://overlay/theme.css`), 200);
  assert.notEqual(await mainFetch(`${PLUGIN_SCHEME}://normal/index.html`), 200);
  assert.notEqual(await mainFetch(`${PLUGIN_SCHEME}://missing/index.html`), 200);
  assert.notEqual(await mainFetch(`${PLUGIN_SCHEME}://no-window/index.html`), 200);

  // --- permission negatives ----------------------------------------------------------------------------------------
  await assert.rejects(surfaces.call("missing", "open", {}), /not enabled/i);
  await assert.rejects(surfaces.call("no-window", "open", {}), /window:overlay/);
  await assert.rejects(surfaces.call("overlay", "open", {}), /cannot open windows/i);

  // --- followMainWindow ----------------------------------------------------------------------------------------------
  const followed = await surfaces.call("normal", "open", {
    url: "follow.html",
    width: 200,
    height: 150,
    followMainWindow: { offset: { x: 10, y: 20 } },
  });
  const follower = findPluginWindow("normal", "follow.html");
  assert(follower, "the followed window is a separate real window");
  const followedId = followed.windowId;
  await assert.rejects(surfaces.call("net", "bounds", { windowId: followedId }), /window not found/i);
  assert.deepEqual(await surfaces.call("net", "close", { windowId: followedId }), { closed: 0 });
  assert.equal(follower.isDestroyed(), false, "cross-plugin close leaves the window alone");

  main.setBounds({ x: 120, y: 140, width: 900, height: 700 });
  main.focus();
  await until(() => {
    const boundsNow = follower.getBounds();
    return boundsNow.x === 130 && boundsNow.y === 160;
  }, "the plugin window follows the main window");

  // --- display removal / screen recovery -----------------------------------------------------------------------------
  await surfaces.call("normal", "open", { url: "second.html", width: 120, height: 90 });
  const detached = findPluginWindow("normal", "second.html");
  assert(detached, "the second window loaded its own asset");
  detached.setBounds({ x: 50000, y: 50000, width: 120, height: 90 });
  assert.equal(typeof screen.emit, "function");
  screen.emit("display-removed", {}, {});
  await until(() => insideAnyDisplay(detached.getBounds()), "a window on a removed display returns to a work area");

  // --- exact network permission CSP ------------------------------------------------------------------------------------
  const netWindow = await surfaces.call("net", "open", { url: "index.html", width: 300, height: 200 });
  const netPage = findPluginWindow("net", "index.html");
  assert(netPage, "the network plugin window loads");
  const netCsp = await evaluate(netPage, `fetch(location.href).then((response) => response.headers.get("content-security-policy"))`);
  assert(netCsp.includes("connect-src 'self' https://example.com wss://example.com"), netCsp);
  await surfaces.call("net", "close", { windowId: netWindow.windowId });
  await until(() => pluginWindows("net").length === 0, "the network window is destroyed on close");

  // --- real destruction and disable semantics ------------------------------------------------------------------------
  const closeAll = await surfaces.call("normal", "close", { windowId: opened.windowId });
  assert.deepEqual(closeAll, { closed: 1 });
  assert.equal(await surfaces.call("normal", "close", { windowId: opened.windowId }).then((r) => r.closed), 0);
  await until(() => plugin.isDestroyed(), "closing a plugin window destroys its renderer");
  await assert.rejects(surfaces.call("normal", "bounds", { windowId: opened.windowId }), /window not found/i);

  // Removing one descriptor destroys only that plugin's windows; its asset protocol closes with it.
  const keep = descriptors.filter(({ id }) => id !== "normal");
  await surfaces.configure(keep);
  await until(() => pluginWindows("normal").length === 0, "disabling a plugin destroys its windows");
  await assert.rejects(surfaces.call("normal", "open", {}), /not enabled/i);
  assert.notEqual(await mainFetch(`${PLUGIN_SCHEME}://normal/index.html`), 200);
  assert.equal(await overlayValue(), "1", "unrelated overlays stay applied");

  // Removing the overlay descriptor removes the inserted CSS again.
  await surfaces.configure([]);
  await until(async () => (await overlayValue()) === "", "the overlay CSS is removed when its descriptor disappears");
  assert.equal(pluginWindows("normal").length + pluginWindows("net").length + pluginWindows("nonet").length, 0);
  assert.notEqual(await mainFetch(`${PLUGIN_SCHEME}://overlay/theme.css`), 200);
  await assert.rejects(surfaces.call("overlay", "open", {}), /not enabled/i);

  await surfaces.dispose();
  assert.equal(surfaces.protocolHandled, false);
  console.log("PASS: plugin scheme, sandboxed popups, permissions/CSP, overlay validation and removal, follow and screen recovery");
}

void app.whenReady().then(async () => {
  try {
    await run();
    app.exit(0);
  } catch (error) {
    console.error(`SURFACES SMOKE FAILED: ${error instanceof Error ? error.stack : String(error)}`);
    app.exit(1);
  } finally {
    for (const win of windows) if (!win.isDestroyed()) win.destroy();
    await fs.rm(root, { force: true, recursive: true }).catch(() => {});
  }
});
