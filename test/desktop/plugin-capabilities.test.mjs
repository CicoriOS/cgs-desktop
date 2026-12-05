import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import vm from "node:vm";
import { afterEach, test, vi } from "vitest";
import { createPluginCapabilities } from "../../desktop/plugins/capabilities.mjs";
import { toPluginError } from "../../desktop/plugins/errors.mjs";
import { validatePlugin } from "../../desktop/plugins/files.mjs";
import { registerPluginIpc } from "../../desktop/plugins/ipc.mjs";
import { createPluginContext } from "../../desktop/plugins/plugin-context.mjs";
import { readMessages, SESSION_IMPORT_BYTES, writeMessage } from "../../desktop/plugins/protocol.mjs";
import { parseSettings, settingsAction } from "../../desktop/plugins/settings-schema.mjs";
import { createPluginSurfaces, PLUGIN_CHANNELS } from "../../desktop/plugins/surfaces.mjs";

const dirs = [];
const processPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const MiB = 1024 * 1024;
const importPlugin = { id: "migration", permissions: ["sessions:import"] };
const user = { role: "user", content: "hello" };

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", processPlatform);
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cgs-plugin-cap-")));
  dirs.push(dir);
  return dir;
}

async function importFixture() {
  const dir = await fixture();
  const home = path.join(dir, "home");
  const temp = path.join(home, "tmp");
  await fs.mkdir(temp, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("TMPDIR", temp);
  vi.stubEnv("TMP", temp);
  vi.stubEnv("TEMP", temp);
  vi.stubEnv("PI_CONFIG_DIR", " custom-config ");
  vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
  // Bun can cache the home directory before this test changes the process environment.
  vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.spyOn(os, "tmpdir").mockReturnValue(temp);
  return { dir, home, temp, agent: path.join(home, "custom-config", "agent") };
}

test("import uses canonical cwd, publishes omp-v3 records and refreshes even if the host is offline", async () => {
  const { dir, agent, temp } = await importFixture();
  const workspace = path.join(temp, "work", "repo");
  const alias = path.join(dir, "alias");
  await fs.mkdir(workspace, { recursive: true });
  await fs.symlink(workspace, alias, "junction");
  const created = "2025-01-02T03:04:05.000Z";
  const updated = "2025-02-03T04:05:06.000Z";
  const api = new EventEmitter();
  const requestHost = vi.fn(async () => { throw new Error("host offline"); });
  const cap = createPluginCapabilities({ requestHost, onSessionsImported: () => api.emit("changed") });
  const changed = once(api, "changed");
  const image = { type: "image", mimeType: "image/png", data: "aGk=" };
  const result = await cap(importPlugin, "session.import", [{
    cwd: alias, title: '初稿 "🚀" '.repeat(100), source: "fixture", createdAt: created, updatedAt: updated,
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }, image, { type: "thinking", thinking: "aside" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "plan" }, { type: "text", text: "done" }], model: "legacy", provider: "fixture" },
      { role: "assistant", content: "goodbye", timestamp: updated },
    ],
  }]);
  await changed;
  assert.deepEqual(requestHost.mock.calls, [["/api/sessions"]]);
  assert.equal(result.cwd, workspace);
  assert.equal(result.usedFallbackCwd, false);
  assert.equal(result.entryCount, 3);
  const dirPath = path.join(agent, "sessions", "-tmp-work-repo");
  const name = `2025-01-02T03-04-05-000Z_${result.sessionId}.jsonl`;
  assert.deepEqual(await fs.readdir(dirPath), [name]);
  const file = path.join(dirPath, name);
  const bytes = await fs.readFile(file, "utf8");
  assert.equal(Buffer.byteLength(bytes.slice(0, bytes.indexOf("\n") + 1)), 256);
  const [slot, header, first, second, third] = bytes.trimEnd().split("\n").map(JSON.parse);
  assert.deepEqual(slot, { type: "title", v: 1, title: result.title, source: "user", updatedAt: updated, pad: slot.pad });
  assert.ok(result.title.startsWith('初稿 "🚀"'));
  assert.deepEqual(header, { type: "session", version: 3, id: result.sessionId, timestamp: created, cwd: workspace, source: "fixture" });
  assert.deepEqual(first.message.content, [{ type: "text", text: "hello" }, image, { type: "text", text: "aside" }]);
  assert.deepEqual([first.parentId, second.parentId, third.parentId], [null, first.id, second.id]);
  assert.equal(second.message.api, "openai-completions");
  assert.equal(second.message.model, "<synthetic>");
  assert.equal(second.message.importedModel, "legacy");
  assert.equal(second.message.provider, "fixture");
  assert.equal(second.message.usage.totalTokens, 0);
  assert.equal(second.message.stopReason, "stop");
  assert.deepEqual(third.message.content, [{ type: "text", text: "goodbye" }]);
  assert.equal(third.message.timestamp, Date.parse(updated));
  assert.equal(third.timestamp, updated);
  assert.equal((await fs.stat(file)).mtimeMs, Date.parse(updated));
});

test("imports use omp home/absolute buckets and put absent or unusable cwd in the migration directory", async () => {
  const { dir, home, temp } = await importFixture();
  const agent = path.join(dir, "override");
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  const homeRepo = path.join(home, "outer", "project");
  const absoluteRepo = path.join(dir, "outside", "project");
  await fs.mkdir(homeRepo, { recursive: true });
  await fs.mkdir(absoluteRepo, { recursive: true });
  const realFile = path.join(dir, "file");
  await fs.writeFile(realFile, "not a directory");
  const cap = createPluginCapabilities({ requestHost: async () => ({ status: 200 }) });
  const actual = [];
  for (const cwd of [undefined, null, ".", realFile, path.join(dir, "missing"), homeRepo, absoluteRepo]) {
    actual.push(await cap(importPlugin, "session.import", [{ cwd, updatedAt: "bad date", messages: [user] }]));
  }
  const fallback = path.join(temp, "cgs-migrated");
  assert.deepEqual(actual.map(({ cwd, usedFallbackCwd }) => [cwd, usedFallbackCwd]),
    [...Array.from({ length: 5 }, () => [fallback, true]), [homeRepo, false], [absoluteRepo, false]]);
  assert.ok(actual.every(({ title }) => title === user.content));
  const outsideBucket = `--${absoluteRepo.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessions = path.join(agent, "sessions");
  assert.deepEqual((await fs.readdir(sessions)).sort(), [outsideBucket, "-outer-project", "-tmp-cgs-migrated"].sort());
  assert.equal((await fs.readdir(path.join(sessions, "-tmp-cgs-migrated"))).length, 5);
  assert.equal(new Set(actual.map(({ sessionId }) => sessionId)).size, actual.length);
});

test("invalid, oversized and unpermitted sessions create no files or refreshes", async () => {
  const { agent, temp } = await importFixture();
  const requestHost = vi.fn();
  const notify = vi.fn();
  const cap = createPluginCapabilities({ requestHost, onSessionsImported: notify });
  await assert.rejects(cap({ permissions: ["session:control"] }, "session.import", [{ messages: [user] }]),
    { code: "permission_required", params: { permission: "sessions:import" } });
  const image = (mimeType, data) => ({ ...user, content: [{ type: "image", mimeType, data }] });
  for (const payload of [
    null, [], { messages: [] }, { messages: Array(4001).fill(user) }, { messages: [null] },
    { messages: [{ ...user, role: "tool" }] }, { messages: [{ ...user, timestamp: false }] },
    { messages: [{ ...user, content: 42 }] }, { messages: [{ ...user, content: [{ type: "toolCall" }] }] },
    { messages: [image("image/svg+xml", "aGk=")] }, { messages: [image("image/png", "aGk=foo")] },
    { messages: [image("image/jpeg", "aGl=")] }, { messages: [image("image/webp", Buffer.alloc(512 * 1024 + 1).toString("base64"))] },
    { messages: [{ ...user, content: "好".repeat(Math.ceil(SESSION_IMPORT_BYTES / 3)) }] },
    { messages: [user], cwd: 42 }, { messages: [user], extra: true },
  ]) await assert.rejects(cap(importPlugin, "session.import", [payload]), { code: "session_import_invalid" });
  await assert.rejects(fs.stat(agent), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(temp), []);
  assert.equal(requestHost.mock.calls.length, 0);
  assert.equal(notify.mock.calls.length, 0);
});

test("a hard-link collision never replaces the target or leaves the staging file", async () => {
  await importFixture();
  const realLink = fs.link;
  let target;
  vi.spyOn(fs, "link").mockImplementation(async (temp, destination) => {
    target = destination;
    await fs.writeFile(destination, "existing", { flag: "wx" });
    return realLink(temp, destination);
  });
  const notify = vi.fn();
  const cap = createPluginCapabilities({ onSessionsImported: notify });
  await assert.rejects(cap(importPlugin, "session.import", [{ messages: [user] }]), { code: "session_import_failed" });
  assert.equal(await fs.readFile(target, "utf8"), "existing");
  assert.deepEqual(await fs.readdir(path.dirname(target)), [path.basename(target)]);
  assert.equal(notify.mock.calls.length, 0);
});

test("the broker accepts a large import frame without increasing the limit for other methods", async () => {
  const wire = new PassThrough();
  const fail = vi.fn();
  const frame = { type: "call", method: "session.import", args: [{ messages: [{ ...user, content: "x".repeat(21 * MiB) }] }] };
  const receive = vi.fn();
  readMessages(wire, receive, fail);
  writeMessage(wire, frame);
  assert.equal(receive.mock.calls[0][0].args[0].messages[0].content.length, 21 * MiB);
  assert.equal(fail.mock.calls.length, 0);
  assert.throws(() => writeMessage(wire, { ...frame, method: "network.fetch" }), /frame too large/);
  wire.end();
});

test("readFile returns bounded positional slices and an EOF/total-size pair", async () => {
  const dir = await fixture();
  const file = path.join(dir, "data");
  const plugin = { permissions: ["fs:read"], fsReadScopes: [dir] };
  const cap = createPluginCapabilities({});
  const read = (options) => cap(plugin, "fs.readFile", options === undefined ? [file] : [file, options]);
  const fromBase64 = ({ base64, ...rest }) => ({ text: Buffer.from(base64, "base64").toString(), ...rest });
  await fs.writeFile(file, "hello");
  assert.deepEqual(fromBase64(await read()), { text: "hello", size: 5, eof: true });
  assert.deepEqual(fromBase64(await read({ offset: 1, length: 2 })), { text: "el", size: 5, eof: false });
  assert.deepEqual(fromBase64(await read({ length: 0 })), { text: "", size: 5, eof: false });
  assert.deepEqual(fromBase64(await read({ offset: 4 })), { text: "o", size: 5, eof: true });
  assert.deepEqual(fromBase64(await read({ offset: Number.MAX_SAFE_INTEGER })), { text: "", size: 5, eof: true });
  const size = 4 * MiB + 1;
  await fs.truncate(file, size);
  await assert.rejects(read(), /read limits/);
  assert.deepEqual(await read({ offset: size - 1, length: 4 }), { base64: "AA==", size, eof: true });
  for (const invalid of [null, [], { offset: -1 }, { offset: 1.5 }, { length: 4 * MiB + 1 }, { length: null }, { file: "data" }]) {
    await assert.rejects(read(invalid), { code: "invalid_payload" });
  }
});

test("network allows the case-insensitive api-key header and still denies unapproved headers", async () => {
  const plugin = { permissions: ["network"], network: ["api.example.invalid"] };
  const fetch = vi.fn(async () => new Response("ok"));
  const cap = createPluginCapabilities({ fetch });
  const request = (headers) => cap(plugin, "network.fetch", ["https://api.example.invalid/", { headers }]);
  assert.equal((await request({ "Api-Key": "sample" })).status, 200);
  assert.equal(fetch.mock.calls[0][1].headers.get("api-key"), "sample");
  assert.equal(fetch.mock.calls[0][1].redirect, "error");
  await assert.rejects(request({ Cookie: "not permitted" }), /header is not allowed/);
  assert.equal(fetch.mock.calls.length, 1);
});

test("approved scopes retain the raw templates and omit only known unset Windows variables", async () => {
  const { home } = await importFixture();
  const dir = await fixture();
  const manifestPath = path.join(dir, "cgs-plugin.json");
  const manifest = { apiVersion: 1, id: "fixture", name: "Fixture", version: "1.0.0",
    activation: "onDemand", entry: "index.mjs", permissions: ["fs:read", "sessions:import"] };
  const save = (fsReadScopes, overrides = {}) => fs.writeFile(manifestPath, JSON.stringify({ ...manifest, fsReadScopes, ...overrides }));
  await fs.writeFile(path.join(dir, "index.mjs"), "export function activate() {}");
  const variables = ["APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "USERPROFILE", "SYSTEMROOT", "WINDIR", "PROGRAMFILES"];
  const templates = variables.map((key) => `\${${key}}/source`);
  if (process.platform !== "win32") {
    for (const key of variables) vi.stubEnv(key, undefined);
    await save(templates);
    await assert.rejects(validatePlugin(dir), /permissions do not match/);
    await save([...templates, "${APPDATA}/${FOO}"]);
    await assert.rejects(validatePlugin(dir), /Unsupported path variable \$\{FOO\}/);
  }
  vi.stubEnv("APPDATA", home);
  const approved = { "${APPDATA}/source": path.join(home, "source"), "${HOME}/source": path.join(home, "source") };
  await save(process.platform === "win32" ? Object.keys(approved) : [...templates, "${HOME}/source"]);
  const plugin = await validatePlugin(dir);
  assert.deepEqual(plugin.fsReadScopes, [path.join(home, "source")]);
  assert.deepEqual(plugin.fsReadScopeMap, approved);
  const broker = vi.fn();
  const ctx = createPluginContext(plugin, {}, { broker });
  assert.deepEqual(ctx.fs.scopes, approved);
  assert.ok(Object.isFrozen(ctx.fs.scopes));
  const ungranted = createPluginContext({ ...plugin, permissions: [] }, {}, { broker });
  assert.deepEqual(ungranted.fs.scopes, {});
  assert.ok(Object.isFrozen(ungranted.fs.scopes));
  assert.throws(() => ungranted.sessions.importSession({ messages: [user] }),
    (error) => toPluginError(error).code === "permission_required");
  ctx.fs.readFile(path.join(home, "source", "note"), { offset: 2, length: 1 });
  ctx.sessions.importSession({ messages: [user] });
  assert.deepEqual(broker.mock.calls, [
    ["fs.readFile", [path.join(home, "source", "note"), { offset: 2, length: 1 }]],
    ["session.import", [{ messages: [user] }]],
  ]);
});

test("settings schema preserves and validates the secret flag without changing the input value contract", () => {
  const input = { kind: "input", id: "token", label: "Token", value: "", placeholder: "Enter token" };
  const parse = (control) => parseSettings([{ title: "Settings", controls: [control] }]);
  for (const secret of [true, false]) {
    const { schema, controls } = parse({ ...input, secret });
    assert.equal(schema[0].controls[0].secret, secret);
    assert.deepEqual(settingsAction(controls, { id: "token", value: "fixture" }), { id: "token", value: "fixture" });
  }
  assert.equal(Object.hasOwn(parse(input).schema[0].controls[0], "secret"), false);
  assert.throws(() => parse({ ...input, secret: "true" }), /Invalid plugin settings control/);
});

class Window extends EventEmitter {
  visible = false;
  dead = false;
  ignored = vi.fn();
  constructor({ x, y, width, height }) {
    super();
    this.bounds = { x, y, width, height };
    this.webContents = Object.assign(new EventEmitter(), {
      id: Window.sequence++, mainFrame: {}, isDestroyed: () => this.dead, send: vi.fn(), setWindowOpenHandler() {},
    });
    Window.latest = this;
  }
  static sequence = 1;
  getBounds() { return this.bounds; }
  getPosition() { return [this.bounds.x, this.bounds.y]; }
  isVisible() { return this.visible; }
  isMinimized() { return false; }
  isDestroyed() { return this.dead; }
  setAlwaysOnTop() {}
  setIgnoreMouseEvents(...args) { this.ignored(...args); }
  showInactive() { this.visible = true; this.emit("show"); }
  hide() { this.visible = false; this.emit("hide"); }
  async loadURL() { this.webContents.emit("did-finish-load"); }
  destroy() { this.dead = true; this.emit("closed"); }
}

async function surfaceFixture() {
  const assetsDir = await fixture();
  await fs.writeFile(path.join(assetsDir, "index.html"), "<!doctype html>");
  const ipcMain = new EventEmitter();
  const handlers = new Map();
  ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  ipcMain.removeHandler = (channel) => handlers.delete(channel);
  const area = { workArea: { x: 0, y: 0, width: 1280, height: 720 } };
  const cursor = vi.fn(() => ({ x: 0, y: 0 }));
  let serve;
  const session = { fromPartition: () => ({
    protocol: { handle: (_scheme, handler) => { serve = handler; }, unhandle() {} },
    webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
    clearStorageData() {}, clearCache() {},
  }) };
  const surfaces = createPluginSurfaces({ BrowserWindow: Window, session, ipcMain, preload: "fixture", rendererRpc: vi.fn(),
    screen: { getPrimaryDisplay: () => area, getDisplayNearestPoint: () => area, getCursorScreenPoint: cursor } });
  const plugin = { id: "pet", permissions: ["window:overlay", "sessions:import"], assetsDir };
  assert.deepEqual((await surfaces.configure([plugin, { ...plugin, id: "other" }])).errors, []);
  const { windowId } = await surfaces.call(plugin.id, "open", { x: 100, y: 150 });
  const win = Window.latest;
  const sender = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  return { surfaces, plugin, windowId, win, cursor, sender, ipcMain, serve,
    control: (method, args) => handlers.get(PLUGIN_CHANNELS.window)(sender, { method, ...args }) };
}

test("window messaging reaches only its own live plugin window with a valid JSON payload", async () => {
  const { surfaces, plugin, windowId, win, serve } = await surfaceFixture();
  try {
    const cap = createPluginCapabilities({ surfaces });
    const ctx = createPluginContext(plugin, {}, { broker: (method, args) => cap(plugin, method, args) });
    const data = { values: [1, "测试", null] };
    assert.deepEqual(await ctx.windows.send(windowId, "update", data), { sent: true });
    assert.deepEqual(await ctx.windows.send(windowId, "clear"), { sent: true });
    assert.deepEqual(win.webContents.send.mock.calls, [[PLUGIN_CHANNELS.message, "update", data], [PLUGIN_CHANNELS.message, "clear", null]]);
    assert.deepEqual(await cap({ ...plugin, id: "other" }, "windows.send", [windowId, "update", data]), { sent: false });
    const cycle = {};
    cycle.self = cycle;
    for (const [name, data] of [["", null], ["\x85", null], ["a".repeat(129), null], ["ok", cycle], ["ok", 4n],
      ["ok", "好".repeat(Math.ceil(4 * MiB / 3))]]) {
      await assert.rejects(ctx.windows.send(windowId, name, data), { code: "invalid_payload" });
    }
    await assert.rejects(ctx.windows.send("x".repeat(129), "update"), { code: "invalid_payload" });
    assert.equal(win.webContents.send.mock.calls.length, 2);
    const response = await serve(new Request("cgs-plugin://pet/index.html"));
    assert.match(response.headers.get("content-security-policy"), /media-src 'self' data: blob:/);
    await response.text();
    await surfaces.call(plugin.id, "close", { windowId });
    assert.deepEqual(await ctx.windows.send(windowId, "update"), { sent: false });
  } finally {
    await surfaces.dispose();
  }
});

test("Linux interactive regions poll only visible click-through windows and keep an active drag interactive", async () => {
  Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
  vi.useFakeTimers();
  const { control, cursor, surfaces, win, sender, ipcMain } = await surfaceFixture();
  try {
    assert.deepEqual(win.ignored.mock.calls, [[true]]);
    assert.equal(vi.getTimerCount(), 0);
    const region = { x: 10, y: 10, width: 60, height: 50 };
    for (const regions of [[{ ...region, width: 0 }], [{ ...region, y: Infinity }], Array(33).fill(region), null]) {
      await assert.rejects(control("setInteractiveRegions", { regions }), { code: "invalid_payload" });
    }
    assert.deepEqual(await control("setInteractiveRegions", { regions: [region] }), { count: 1 });
    assert.equal(vi.getTimerCount(), 1);
    cursor.mockReturnValue({ x: 110, y: 160 });
    vi.advanceTimersByTime(80);
    assert.deepEqual(win.ignored.mock.lastCall, [false]);
    ipcMain.emit(PLUGIN_CHANNELS.drag, sender, { phase: "start", screenX: 110, screenY: 160 });
    cursor.mockReturnValue({ x: 170, y: 160 });
    vi.advanceTimersByTime(80);
    assert.deepEqual(win.ignored.mock.lastCall, [false]);
    ipcMain.emit(PLUGIN_CHANNELS.drag, sender, { phase: "end" });
    assert.deepEqual(win.ignored.mock.lastCall, [true]);
    win.hide();
    const calls = cursor.mock.calls.length;
    vi.advanceTimersByTime(200);
    assert.equal(cursor.mock.calls.length, calls);
    assert.equal(vi.getTimerCount(), 0);
    win.showInactive();
    assert.equal(vi.getTimerCount(), 1);
    await control("setClickThrough", { value: false });
    assert.deepEqual(win.ignored.mock.lastCall, [false]);
    assert.equal(vi.getTimerCount(), 0);
    await control("setClickThrough", { value: true });
    assert.deepEqual(await control("setInteractiveRegions", { regions: [] }), { count: 0 });
    assert.equal(vi.getTimerCount(), 0);
    await control("setInteractiveRegions", { regions: [region] });
    win.destroy();
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(win.webContents.send.mock.calls.length, 0);
  } finally {
    await surfaces.dispose();
  }
});

test("Mac and Windows record regions without polling or replacing native mouse forwarding", async () => {
  vi.useFakeTimers();
  for (const platform of ["darwin", "win32"]) {
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
    const { control, cursor, surfaces, win } = await surfaceFixture();
    try {
      assert.deepEqual(await control("setInteractiveRegions", { regions: [{ x: 0, y: 0, width: 10, height: 10 }] }), { count: 1 });
      assert.deepEqual(win.ignored.mock.calls, [[true, { forward: true }]]);
      assert.equal(vi.getTimerCount(), 0);
      assert.equal(cursor.mock.calls.length, 0);
    } finally {
      await surfaces.dispose();
    }
  }
});

test("preloads expose unsubscribe-only notifications without leaking IPC event objects", async () => {
  const ipcRenderer = Object.assign(new EventEmitter(), { invoke: vi.fn(async () => ({ count: 1 })) });
  const globals = {};
  const require = () => ({ ipcRenderer, contextBridge: { exposeInMainWorld: (key, api) => { globals[key] = api; } } });
  for (const file of ["window-preload.cjs", "../preload.cjs"]) {
    const url = new URL(`../../desktop/plugins/${file}`, import.meta.url);
    vm.runInNewContext(await fs.readFile(url, "utf8"), { require, process: {
      ...process, argv: ["--cgs-plugin-id=pet", "--cgs-plugin-window=window", "--cgs-desktop-plugins"],
    } });
  }
  const received = vi.fn();
  const off = globals.cgsPlugin.onMessage(received);
  ipcRenderer.emit(PLUGIN_CHANNELS.message, { private: true }, "name", { value: 2 });
  off();
  ipcRenderer.emit(PLUGIN_CHANNELS.message, {}, "ignored", null);
  assert.deepEqual(received.mock.calls, [["name", { value: 2 }]]);
  const regions = [{ x: 0, y: 0, width: 1, height: 1 }];
  await globals.cgsPlugin.setInteractiveRegions(regions);
  assert.equal(ipcRenderer.invoke.mock.calls[0][0], PLUGIN_CHANNELS.window);
  assert.equal(ipcRenderer.invoke.mock.calls[0][1].method, "setInteractiveRegions");
  assert.equal(ipcRenderer.invoke.mock.calls[0][1].regions, regions);

  const channel = "cgs:desktop-plugins:sessions-changed";
  const changed = vi.fn();
  const unsubscribe = globals.cgsDesktop.plugins.onSessionsChanged(changed);
  const attach = registerPluginIpc({ handle() {} }, { subscribe() {}, subscribeSettings() {}, release: async () => {} }, "cgs://app/");
  const client = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, send: (...args) => ipcRenderer.emit(args[0], { private: true }) });
  attach(client);
  attach.broadcastSessionsChanged();
  client.emit("destroyed");
  attach.broadcastSessionsChanged();
  unsubscribe();
  ipcRenderer.emit(channel, {});
  assert.deepEqual(changed.mock.calls, [[]]);
});
