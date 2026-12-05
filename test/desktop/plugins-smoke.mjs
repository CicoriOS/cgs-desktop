// ADR 0074: real Electron preload, Settings UI, Bun JSONL host and isolated disk state.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain, protocol, screen, session } from "electron";
import { APP_URL, handleAppRequests, registerAppScheme } from "../../desktop/app-protocol.mjs";
import { resolveBun } from "../../desktop/platform.mjs";
import { createDesktopPluginActivity } from "../../desktop/plugins/activity.mjs";
import { createPluginCapabilities } from "../../desktop/plugins/capabilities.mjs";
import { registerPluginIpc } from "../../desktop/plugins/ipc.mjs";
import { createPluginRuntime } from "../../desktop/plugins/runtime.mjs";
import { createPluginSurfaces, pluginScheme } from "../../desktop/plugins/surfaces.mjs";

const project = path.resolve(import.meta.dirname, "../..");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "cgs-plugin-smoke-"));
const stateDir = path.join(root, "state");
const bundledDir = path.join(root, "trusted");
const boot = "boot-fixture";
const demand = "demand-fixture";
const idleMs = 120;
const url = `${APP_URL}?demo`;
const windows = [];
let runtime;
let surfaces;
let activity;

app.disableHardwareAcceleration();
app.setPath("userData", path.join(root, "user-data"));
app.on("window-all-closed", () => {});
registerAppScheme(protocol, [pluginScheme]);

async function bundle(id, options = {}, dir = bundledDir) {
  const dest = path.join(dir, id);
  await fs.mkdir(dest, { recursive: true });
  await fs.copyFile(path.join(project, "test/fixtures/desktop-plugin.mjs"), path.join(dest, "entry.mjs"));
  await fs.writeFile(path.join(dest, "cgs-plugin.json"), JSON.stringify({
    apiVersion: 1, id, name: id, version: "1.0.0", entry: "entry.mjs",
    permissions: [], activation: "onStartup", ...options,
  }));
  return dest;
}

async function data(id) {
  const file = path.join(stateDir, "plugin-data", id, "kv.json");
  try {
    return Object.fromEntries(JSON.parse(await fs.readFile(file, "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

async function until(check, label) {
  const deadline = Date.now() + 5_000;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

async function openWindow(attach) {
  const win = new BrowserWindow({
    width: 1120, height: 800, show: true,
    webPreferences: {
      preload: path.join(project, "desktop/preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      additionalArguments: ["--cgs-system-locale=en-US", "--cgs-desktop-plugins"],
    },
  });
  windows.push(win);
  attach?.(win.webContents);
  await win.loadURL(url);
  return win.webContents;
}

async function click(web, selector) {
  await until(() => web.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.disabled) return false;
    el.click();
    return true;
  })()`), selector);
}

async function clickPluginNav(web) {
  return until(() => web.executeJavaScript(`(() => {
    const item = [...document.querySelectorAll("#settings-nav button")].find((el) => el.textContent.trim() === "Desktop experience plugins");
    if (!item) return false;
    item.click();
    return true;
  })()`), "desktop plugin settings navigation");
}

async function run() {
  const dist = process.env.CGS_PLUGIN_SMOKE_DIST ?? path.join(project, "dist");
  await fs.access(path.join(dist, "index.html"));
  const bun = resolveBun();
  assert(bun, "Bun required");
  const options = {
    runtimeDir: path.join(project, "desktop/plugins"), stateDir, bundledDir, idleMs,
    resolveBun: () => bun,
    log: (line) => console.log(`[plugins] ${line}`),
  };
  await bundle(boot);
  await bundle(demand, { activation: "onDemand" });
  await bundle("has-permission", { permissions: ["fs:read"] });
  await bundle("relative-escape", { entry: `../${boot}/entry.mjs` });
  const linked = await bundle("symlink-escape", { entry: "outside.mjs" });
  await fs.symlink(path.join(bundledDir, boot, "entry.mjs"), path.join(linked, "outside.mjs"));
  await bundle("user-plugin", {}, path.join(stateDir, "plugins"));

  await app.whenReady();
  handleAppRequests({ protocol, root: dist });
  runtime = createPluginRuntime(options);
  const attach = registerPluginIpc(ipcMain, runtime, url, { telemetry: (...args) => activity?.report(...args) });
  await runtime.start();
  assert.deepEqual((await runtime.list()).map(({ id, enabled, error }) => [id, enabled, error]), [
    [boot, true, undefined], [demand, true, undefined],
  ]);
  const startup = await data(boot);
  assert.equal(startup.starts, 1);
  assert.equal((await data(demand)).starts, undefined);
  await assert.rejects(runtime.action(demand, 0, { id: "remember", value: true }), /settings are not open/i);

  const outsider = await openWindow();
  await assert.rejects(outsider.executeJavaScript("window.cgsDesktop.plugins.list()"), /ipc_main_window_required/);
  windows.at(-1).destroy();

  const first = await openWindow(attach);
  const second = await openWindow(attach);
  await click(first, "#side-user .gear");
  await clickPluginNav(first);
  await click(first, `#settings-main .set-row:has([aria-label="${demand}"]) .set-btn`);
  const control = '[role="switch"][aria-label="Remember choice"]';
  await click(first, control);
  await until(() => first.executeJavaScript(`document.querySelector('${control}')?.getAttribute('aria-checked') === "true"`), "the saved switch is on");
  assert.equal((await data(demand)).pid, startup.pid, "both plugins share one Bun process");
  assert.equal((await data(demand)).remember, true);

  await second.executeJavaScript(`window.cgsDesktop.plugins.open(${JSON.stringify(demand)})`);
  await click(first, "#settings-main .set-back");
  await delay(idleMs * 2);
  assert.equal((await data(demand)).stops, undefined, "the second window still holds a settings view");
  await second.loadURL(url);
  await until(async () => (await data(demand)).stops === 1, "the final view reload releases the plugin");

  await click(first, `#settings-main .set-row:has([aria-label="${demand}"]) .set-btn`);
  await until(() => first.executeJavaScript(`document.querySelector('${control}')?.getAttribute('aria-checked') === "true"`), "reactivation restores the switch");
  assert.equal((await data(demand)).starts, 2);
  await assert.rejects(first.executeJavaScript(`window.cgsDesktop.plugins.action("${demand}", {id:"unknown"})`), /invalid_settings_action/);

  await second.executeJavaScript(`window.cgsDesktop.plugins.setEnabled("${demand}", false)`);
  await until(() => first.executeJavaScript(`document.querySelector('[aria-label="${demand}"]')?.getAttribute('aria-checked') === "false"`), "the other window leaves disabled plugin settings");
  await assert.rejects(first.executeJavaScript(`window.cgsDesktop.plugins.open("${demand}")`), /plugin_disabled/);
  assert.equal((await data(demand)).stops, 2);

  await click(first, `[role="switch"][aria-label="${boot}"]`);
  await until(() => first.executeJavaScript(`document.querySelector('[aria-label="${boot}"]:not(:disabled)')?.getAttribute('aria-checked') === "false"`), "all plugins disabled");
  assert.equal((await data(boot)).stops, 1);
  assert.throws(() => process.kill(startup.pid, 0), { code: "ESRCH" }, "Bun exits when all plugins are disabled");
  await runtime.shutdown();

  runtime = createPluginRuntime(options);
  await runtime.start();
  assert.deepEqual((await runtime.list()).map(({ enabled }) => enabled), [false, false], "disable state survives a restart");
  await runtime.setEnabled(demand, true);
  assert.equal((await data(demand)).starts, 2, "re-enabling an on-demand plugin doesn't activate it");
  const schema = await runtime.open(demand, 0);
  assert.equal(schema[0].controls[0].value, true, "settings survive a host restart");
  const cleared = await runtime.action(demand, 0, { id: "reset" });
  assert.equal(cleared[0].controls[0].value, false);
  assert.equal((await data(demand)).remember, undefined);
  await runtime.shutdown();
  assert.equal((await data(demand)).stops, 3, "active plugin deactivates on shutdown");
  console.log("PASS: packaged-only catalog, single Bun host, settings IPC, multi-window idle, disable and persistence");

  // An isolated, bundled fixture exercises the SDK -> Bun -> Electron path, not just the window server.
  const visual = "visual-fixture";
  const database = path.join(root, "approved.sqlite");
  const db = new DatabaseSync(database);
  db.exec("CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('persisted');");
  db.close();
  const visualDir = path.join(root, "visual");
  const provider = await bundle("service-fixture", {}, visualDir);
  await fs.writeFile(path.join(provider, "entry.mjs"), `
    export function activate(ctx) {
      ctx.services.provide("status", (_payload, caller) => ({ available: caller === "visual-fixture" }));
    }
  `);
  const dir = await bundle(visual, {
    assetsDir: "assets", permissions: ["window:overlay", "session:read", "agent:tools", "fs:read", "network"],
    fsReadScopes: [database], network: ["fixture.example.invalid"],
  }, visualDir);
  await fs.mkdir(path.join(dir, "assets"));
  await fs.writeFile(path.join(dir, "assets", "pet.html"), "<title>Visual fixture</title><p>Fixture</p>");
  await fs.writeFile(path.join(dir, "entry.mjs"), `
    export async function activate(ctx) {
      ctx.events.on("app:window", (value) => ctx.storage.set("windows", value));
      ctx.events.on("session:activity", (value) => ctx.storage.set("activity", value));
      let messages = 0;
      ctx.events.on("session:message", () => ctx.storage.set("messages", ++messages));
      const { windowId } = await ctx.windows.open({ page: "pet.html", width: 120, height: 140 });
      for (const name of ["fixture_state", "fixture_react", "fixture_wait"]) {
        ctx.tools.register({ name, description: name, parameters: { type: "object" }, risk: "safe" }, async (_args, signal) => {
          if (name === "fixture_state") {
            const rows = await ctx.fs.sqlite(${JSON.stringify(database)}, "SELECT value FROM fixture");
            const service = await ctx.services.call("service-fixture", "status", null);
            const response = await ctx.network.fetch("https://fixture.example.invalid/status");
            let refusedWrite = false;
            try { await ctx.fs.sqlite(${JSON.stringify(database)}, "DELETE FROM fixture"); }
            catch { refusedWrite = true; }
            return { value: rows[0].value, available: service.available, refusedWrite, response: response.status };
          }
          if (name === "fixture_wait") return new Promise(() => signal.addEventListener("abort", () => ctx.storage.set("aborted", true)));
          try { return await ctx.windows.bounds(windowId); }
          catch { return { status: "unavailable", message: "Window is closed" }; }
        });
      }
    }
  `);
  surfaces = createPluginSurfaces({
    BrowserWindow, session, ipcMain, screen, preload: path.join(options.runtimeDir, "window-preload.cjs"),
    rendererRpc: (...args) => runtime.windowRpc(...args), onMainChange: () => activity.mainChanged(),
  });
  surfaces.handle(session.defaultSession.protocol);
  activity = createDesktopPluginActivity({ surfaces, publish: (...args) => runtime.publish(...args) });
  const main = BrowserWindow.fromWebContents(first);
  // Use the attached real main window and real preload for telemetry. The smoke's first IPC registration shares this closure.
  surfaces.attachMain(main);
  const selected = { tabId: "selected", connection: "ready", ring: "idle", incognito: false, childId: "child",
    activeTools: [], model: { provider: "route", id: "chosen" } };
  activity.report(first.id, { kind: "activity", value: selected });
  runtime = createPluginRuntime({
    ...options, bundledDir: visualDir, onDescriptors: surfaces.configure, onDeactivated: surfaces.closePluginWindows,
    getInitialEvents: activity.initialEvents,
    capability: createPluginCapabilities({
      surfaces, recentWindow: surfaces.activeMain, runtimeDir: options.runtimeDir, resolveBun: options.resolveBun,
      fetch: async (_url, { method }) => new Response(null, { status: method === "GET" ? 204 : 405 }),
    }),
  });
  await runtime.start();
  const pet = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === "cgs-plugin://visual-fixture/pet.html");
  assert(pet, "the SDK page identifies the correct asset");
  const call = (name, id = name) => runtime.invokeTool(visual, name, id, {});
  assert.equal((await call("fixture_react")).value.width, 120);
  const initial = await until(async () => (await data(visual)).activity, "initial activity delivered to late subscriber");
  assert.deepEqual(initial.model, { provider: "route", id: "chosen", family: null });
  assert.equal(initial.windowId, main.id);
  await until(async () => (await data(visual)).windows?.activeWindowId === main.id, "window identity reaches the plugin");
  const signal = { kind: "message", tabId: "selected", childId: "child", id: "1", role: "user" };
  const otherMain = BrowserWindow.fromWebContents(second);
  const otherId = otherMain.id;
  const otherTab = { ...selected, tabId: "other", childId: "other-child", model: { provider: "route", id: "other-model" } };
  surfaces.attachMain(otherMain);
  activity.report(second.id, { kind: "activity", value: otherTab });
  otherMain.focus();
  const switched = await until(async () => {
    const state = await data(visual);
    return state.activity?.windowId === otherId && state.windows?.activeWindowId === otherId && state;
  }, "the focused second main window supplies the plugin snapshot");
  assert.deepEqual(switched.activity.model, { provider: "route", id: "other-model", family: null });
  assert.equal(switched.activity.tabId, "other");
  const newModel = { provider: "route", id: "updated-model" };
  activity.report(first.id, { kind: "activity", value: { ...selected, model: newModel } });
  activity.report(first.id, { kind: "signal", value: { ...signal, id: "background" } });
  otherMain.destroy();
  const restored = await until(async () => {
    const snapshot = (await data(visual)).activity;
    return snapshot?.windowId === main.id && snapshot.model?.id === newModel.id && snapshot;
  }, "closing the active window restores the other window's current selection");
  assert.equal(restored.tabId, selected.tabId);
  await first.executeJavaScript(`{
    const api = window.cgsDesktop.plugins;
    api.reportSessionEvent(${JSON.stringify(signal)});
    api.reportSessionEvent(${JSON.stringify(signal)});
    api.reportActivity(${JSON.stringify({ ...selected, childId: undefined })});
    api.reportSessionEvent(${JSON.stringify({ ...signal, id: "stale" })});
    api.reportActivity(${JSON.stringify({ ...selected, connection: "connecting" })});
    api.reportSessionEvent(${JSON.stringify({ ...signal, id: "loading" })});
    api.reportActivity(${JSON.stringify({ ...selected, incognito: true })});
    api.reportSessionEvent(${JSON.stringify({ ...signal, id: "private" })});
  }`);
  await until(async () => (await data(visual)).activity?.incognito, "incognito projection delivered");
  assert.equal((await data(visual)).messages, 1);
  assert.equal((await data(visual)).activity.model, null);

  pet.destroy();
  assert.deepEqual(await call("fixture_react"), { status: "unavailable", message: "Window is closed" });
  assert.deepEqual(await call("fixture_state"), {
    status: "ok", value: { value: "persisted", available: true, refusedWrite: true, response: 204 },
  });
  assert.equal(BrowserWindow.getAllWindows().some((win) => win.webContents.getURL().startsWith("cgs-plugin:")), false);
  const pending = call("fixture_wait");
  const cancelled = assert.rejects(pending, /abort/i);
  await runtime.cancelTool(visual, "fixture_wait");
  await cancelled;
  await until(async () => (await data(visual)).aborted, "worker receives abort signal");
  await runtime.setEnabled(visual, false);
  await assert.rejects(call("fixture_state"), /host_not_running|plugin_disabled|not running|disabled/i);
  console.log("PASS: SDK window lifecycle, initial activity, deduplicated counts, incognito, hidden tool, cancellation, scoped SQLite, network and plugin service");
}

// Electron emits `ready` after the entry module has finished evaluating.
void run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await runtime?.shutdown();
  await surfaces?.dispose();
  for (const win of windows) if (!win.isDestroyed()) win.destroy();
  await fs.rm(root, { force: true, recursive: true });
  app.exit(process.exitCode ?? 0);
});
