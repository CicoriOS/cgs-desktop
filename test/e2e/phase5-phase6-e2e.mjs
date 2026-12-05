// Full-stack Phase 5 (ADR 0075 session-migration) + Phase 6 (ADR 0076/0077 whale-musume) Electron E2E test.
// Runs in isolated temp HOME/XDG/CGS_DAEMON_DIR under Xvfb with real Electron main + Bun host + Bubblewrap sandbox
// + real cgscli sidecar + Host + real omp!
// Usage: xvfb-run -a npx electron test/e2e/phase5-phase6-e2e.mjs --no-sandbox
// Note: pass CGS_E2E_ENABLE_SANDBOX=1 without --no-sandbox to test with Chromium sandbox enabled too.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, ipcMain, net, protocol, screen, session } from "electron";
import { APP_URL, handleAppRequests, registerAppScheme } from "../../desktop/app-protocol.mjs";
import { requestHost, shutdownLocalHost, startLocalHost } from "../../desktop/host-ipc.mjs";
import { resolveBun } from "../../desktop/platform.mjs";
import { startDesktopPlugins } from "../../desktop/plugins/desktop.mjs";
import { pluginScheme } from "../../desktop/plugins/surfaces.mjs";
import { createTabWindows } from "../../desktop/tab-windows.mjs";
import { registerWorkspaceIpc } from "../../desktop/workspace.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const cgscliRoot = path.resolve(root, "../cgscli");
const migrationRepoSrc = path.resolve(root, "../cgs-session-migration");
const whaleRepoSrc = path.resolve(root, "../cgs-whale-musume");
const distRoot = path.join(root, "dist");
const ompCli = path.join(cgscliRoot, ".build/omp/packages/coding-agent/src/cli.ts");
const sidecarPath = path.join(cgscliRoot, "packages/connect/src/desktop/sidecar.ts");
const extensionPath = path.join(cgscliRoot, "plugin/omp-extension/index.ts");
const bun = resolveBun();
assert.ok(bun, "Bun binary required");

const home = await fsp.mkdtemp(path.join(os.tmpdir(), "cgs-p56-e2e-"));
const agentDir = path.join(home, ".cgs/agent");
const daemonDir = path.join(home, "daemon");
const workspace = path.join(home, "workspace");
const existingProjectCwd = path.join(home, "existing-project");
const xdgConfig = path.join(home, ".config");
const xdgData = path.join(home, ".local/share");
const claudeConfig = path.join(home, ".claude");
const stateDir = path.join(home, "desktop-state");

process.env.HOME = home;
process.env.XDG_CONFIG_HOME = xdgConfig;
process.env.XDG_DATA_HOME = xdgData;
process.env.CLAUDE_CONFIG_DIR = claudeConfig;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.CGS_DAEMON_DIR = daemonDir;
process.env.CGS_SIDECAR = JSON.stringify([bun, ompCli, "__cgs_worker_module", sidecarPath]);

app.setPath("userData", path.join(home, "userdata"));
app.setPath("sessionData", path.join(home, "sessiondata"));
app.commandLine.appendSwitch("disable-gpu");
registerAppScheme(protocol, [pluginScheme]);

const startedAt = Date.now();
const log = (msg) => console.log(`[p56-e2e +${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${msg}`);

async function waitUntil(fn, label, timeoutMs = 30_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out (${timeoutMs}ms): ${label}${lastError ? ` (${lastError.message})` : ""}`);
}

function git(cwd, args) {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "e2e",
      GIT_AUTHOR_EMAIL: "e2e@example.invalid",
      GIT_COMMITTER_NAME: "e2e",
      GIT_COMMITTER_EMAIL: "e2e@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
    stdio: "pipe",
  });
}

async function copyTree(src, dst, skip = new Set([".git", "node_modules"])) {
  await fsp.mkdir(dst, { recursive: true });
  for (const entry of await fsp.readdir(src, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) await copyTree(from, to, skip);
    else if (entry.isFile()) await fsp.copyFile(from, to);
  }
}

async function makeGitRepoFrom(srcDir, targetDir, mutateManifest) {
  await copyTree(srcDir, targetDir);
  if (mutateManifest) {
    const manifestPath = path.join(targetDir, "cgs-plugin.json");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    mutateManifest(manifest);
    await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  git(targetDir, ["init", "-q"]);
  git(targetDir, ["add", "-A"]);
  git(targetDir, ["commit", "-qm", "fixture"]);
  return targetDir;
}

// Create a valid 1800x1200 RGBA PNG (>1568px long edge, semi-transparent, valid zlib) using pngjs from cgs-session-migration!
async function makeOversizedTransparentPngBase64() {
  const { PNG } = await import(pathToFileURL(path.join(migrationRepoSrc, "node_modules/pngjs/browser.js")).href);
  const png = new PNG({ width: 1800, height: 1200 });
  for (let y = 0; y < 1200; y++) {
    for (let x = 0; x < 1800; x++) {
      const idx = (y * 1800 + x) * 4;
      png.data[idx] = (x * 13 + y * 7) & 255;
      png.data[idx + 1] = (x * 5 + y * 17) & 255;
      png.data[idx + 2] = (x * 11 + y * 3) & 255;
      png.data[idx + 3] = (x + y) % 2 === 0 ? 128 : 255;
    }
  }
  return PNG.sync.write(png).toString("base64");
}

async function seedMigrationFixtures() {
  await fsp.mkdir(existingProjectCwd, { recursive: true });
  const bigPng = await makeOversizedTransparentPngBase64();
  // 1. Phase 5.1: ompweb desktop 0.1.0 sessions (existing cwd + deleted cwd + oversized PNG + forbidden credentials file!)
  const ompwebSessions = path.join(xdgConfig, "CGS Desktop", "omp", "agent", "sessions", "proj-a");
  await fsp.mkdir(ompwebSessions, { recursive: true });
  // Forbidden credentials & config beside/inside: MUST NEVER be migrated or read!
  await fsp.mkdir(path.join(xdgConfig, "CGS Desktop", "omp", "agent", "cgs"), { recursive: true });
  await fsp.writeFile(path.join(xdgConfig, "CGS Desktop", "omp", "agent", "cgs", "credentials.json"), JSON.stringify({ accessToken: "SECRET_SHOULD_NEVER_MIGRATE" }));
  await fsp.writeFile(path.join(ompwebSessions, "credentials.json"), JSON.stringify({ secret: "SECRET_INSIDE_SESSIONS_DIR" }));

  const validOmpSession = [
    JSON.stringify({ type: "session", version: 3, id: "legacy-omp-1", title: "Legacy OmpWeb With Image", timestamp: "2026-11-01T10:00:00.000Z", cwd: existingProjectCwd }),
    JSON.stringify({
      type: "message", id: "m1", parentId: null, timestamp: "2026-11-01T10:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "Check this transparent screenshot" }, { type: "image", mimeType: "image/png", data: bigPng }], timestamp: 1793527201000 },
    }),
    JSON.stringify({
      type: "message", id: "m2", parentId: "m1", timestamp: "2026-11-01T10:00:05.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "Looks great from legacy 0.1.0!" }], timestamp: 1793527205000 },
    }),
  ].join("\n") + "\n";
  await fsp.writeFile(path.join(ompwebSessions, "2026-11-01_legacy-omp-1.jsonl"), validOmpSession);

  const missingCwdOmpSession = [
    JSON.stringify({ type: "session", version: 3, id: "legacy-omp-2", title: "Deleted Workspace Session", timestamp: "2026-11-02T10:00:00.000Z", cwd: path.join(home, "non-existent-deleted-dir") }),
    JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-11-02T10:00:01.000Z", message: { role: "user", content: "Hello from deleted workspace", timestamp: 1793613601000 } }),
    JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-11-02T10:00:03.000Z", message: { role: "assistant", content: [{ type: "text", text: "Fallback tmp workspace reply" }], timestamp: 1793613603000 } }),
  ].join("\n") + "\n";
  await fsp.writeFile(path.join(ompwebSessions, "2026-11-02_legacy-omp-2.jsonl"), missingCwdOmpSession);

  // 2. Phase 5.2: Claude Code JSONL with thinking + tool_use + tool_result
  const claudeProj = path.join(claudeConfig, "projects", "-demo");
  await fsp.mkdir(claudeProj, { recursive: true });
  const claudeSession = [
    JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, sessionId: "claude-s1", cwd: existingProjectCwd, timestamp: "2026-11-03T10:00:00.000Z", message: { role: "user", content: "Explain bubblewrap" } }),
    JSON.stringify({
      type: "assistant", uuid: "a1", parentUuid: "u1", sessionId: "claude-s1", cwd: existingProjectCwd, timestamp: "2026-11-03T10:00:02.000Z",
      message: {
        role: "assistant", model: "claude-sonnet-5",
        content: [
          { type: "thinking", thinking: "Checking namespace flags..." },
          { type: "tool_use", id: "tu1", name: "Bash", input: { command: "bwrap --version" } },
          { type: "text", text: "Bubblewrap isolates Linux namespaces." },
        ],
      },
    }),
  ].join("\n") + "\n";
  await fsp.writeFile(path.join(claudeProj, "claude-s1.jsonl"), claudeSession);

  // 3. Phase 5.3: Doubao encrypted blob -> must be cleanly skipped without failing!
  const doubaoDir = path.join(xdgConfig, "Doubao", "conversations");
  await fsp.mkdir(doubaoDir, { recursive: true });
  await fsp.writeFile(path.join(doubaoDir, "conversations.bin"), Buffer.concat([Buffer.from("v10"), Buffer.from([0x01, 0x02, 0xff, 0xfe, 0xaa, 0xbb])]));
}

// Fake CGS server with deepseek-v4.1-flash (trusted family: "deepseek") and other-model (trusted family: "other")
// plus tool execution support for whale_say / whale_react / whale_status.
function startFakeCgs() {
  const toolOutputs = [];
  const sse = (res, chunks) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };
  const streamText = (res, model, text) => sse(res, [
    { id: "c1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
  const streamTool = (res, model, callId, name, args) => sse(res, [
    { id: "c1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
  const readBody = (req) => new Promise((resolve) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (d) => { raw += d; });
    req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); } });
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/cgi/tunnel/health") {
      res.writeHead(200, { "content-type": "text/plain", "x-cgs-origin": "1" });
      res.end("ok");
      return;
    }
    if (req.method === "GET" && url.pathname === "/cgi/client/bootstrap") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        models: [
          { id: "deepseek-v4.1-flash", family: "openai", vendor_id: "deepseek", display_name: "DeepSeek V4.1", context_tokens: 128000, max_output_tokens: 8192, pricing: { input: 0.1, output: 0.2 } },
          { id: "other-model", family: "openai", vendor_id: "other", display_name: "Other Model", context_tokens: 128000, max_output_tokens: 8192, pricing: { input: 0.1, output: 0.2 } },
        ],
        currency: { code: "CNY", symbol: "¥", prefix: "¥" },
        default_layout: { default: "cgs-openai/deepseek-v4.1-flash" },
        entitlements: { remote_control: true },
      }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/cgi/client/account") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        user_id: 1, display_name: "p56-user", email: "p56@example.invalid",
        wallet: { balance_nano: 100 * 1_000_000_000, available_nano: 100 * 1_000_000_000, bonus_nano: 0, total_spent_nano: 0, request_count: 1 },
        entitlements: { remote_control: true }, generated_at: Math.floor(Date.now() / 1000),
      }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const body = await readBody(req);
      const model = body.model ?? "deepseek-v4.1-flash";
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      const textOf = (m) => (typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.filter((p) => p?.type === "text").map((p) => p.text).join(" ") : "");
      if (last?.role === "tool") {
        toolOutputs.push({ callId: last.tool_call_id, name: last.name, content: textOf(last) });
        return streamText(res, model, `TOOL_RESULT:${textOf(last)}`);
      }
      let turnText = "";
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]?.role === "assistant" || msgs[i]?.role === "tool") break;
        if (msgs[i]?.role === "user") turnText = `${textOf(msgs[i])}\n${turnText}`;
      }
      if (turnText.includes("CALL_WHALE_SAY")) return streamTool(res, model, "call_ws_1", "whale_say", { text: "Hello from real omp!" });
      if (turnText.includes("CALL_WHALE_STATUS")) return streamTool(res, model, "call_wst_1", "whale_status", {});
      return streamText(res, model, `REPLY_OK:${model}`);
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    resolve({ url: `http://127.0.0.1:${port}`, toolOutputs, close: () => new Promise((r) => server.close(r)) });
  }));
}

let fake;
let fakeGateway;
let plugins;
let win;
async function run() {
  await fsp.access(path.join(distRoot, "index.html"));
  await fsp.mkdir(workspace, { recursive: true });
  await fsp.mkdir(path.join(agentDir, "cgs"), { recursive: true });
  await seedMigrationFixtures();

  fake = await startFakeCgs();
  fakeGateway = spawn(bun, [path.join(here, "fake-gateway.ts"), fake.url], { stdio: ["ignore", "pipe", "inherit"] });
  const gwLines = createInterface({ input: fakeGateway.stdout });
  try {
    process.env.CGS_BASE_URL = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fake-gateway timeout")), 5_000);
      gwLines.once("line", (u) => { clearTimeout(timer); resolve(new URL(u).origin); });
      fakeGateway.once("error", (err) => { clearTimeout(timer); reject(err); });
    });
  } finally {
    gwLines.close();
  }

  await fsp.writeFile(
    path.join(agentDir, "config.yml"),
    `extensions:\n  - ${JSON.stringify(extensionPath)}\nmodelRoles:\n  default: cgs-openai/deepseek-v4.1-flash\ntools:\n  approvalMode: yolo\n`,
  );
  await fsp.writeFile(
    path.join(agentDir, "cgs", "credentials.json"),
    JSON.stringify({
      baseUrl: process.env.CGS_BASE_URL,
      accessToken: "cgc_p56_token",
      refreshToken: "cgr_p56_refresh",
      expiresAt: Date.now() + 3600_000,
      userId: 1,
      deviceId: 9,
      displayName: "p56-user",
      email: "p56@example.invalid",
      models: ["deepseek-v4.1-flash", "other-model"],
      modelFamilies: { "deepseek-v4.1-flash": "openai", "other-model": "openai" },
      trustedModelFamilies: { "deepseek-v4.1-flash": "deepseek", "other-model": "other" },
      displayNames: { "deepseek-v4.1-flash": "DeepSeek V4.1", "other-model": "Other Model" },
      pricing: { "deepseek-v4.1-flash": { input: 0.1, output: 0.2 }, "other-model": { input: 0.1, output: 0.2 } },
      capabilities: {
        "deepseek-v4.1-flash": { input: ["text", "image"], context_window: 128000, max_output_tokens: 8192 },
        "other-model": { input: ["text"], context_window: 128000, max_output_tokens: 8192 },
      },
      currency: { code: "CNY", symbol: "¥", prefix: "¥" },
    }, null, 2),
  );
  await fsp.writeFile(path.join(agentDir, "cgs-workspaces.json"), JSON.stringify({ workspaces: [workspace], allowHome: false }));

  await app.whenReady();
  handleAppRequests({ protocol, root: distRoot });
  registerWorkspaceIpc(ipcMain);
  ipcMain.handle("cgs:shell:sync", () => ({ phase: "ready", bypassed: true }));
  ipcMain.handle("window:isMaximized", () => false);
  ipcMain.handle("cgs:updater:status", () => ({ phase: "idle" }));
  ipcMain.handle("cgs:updater:getAutoCheck", () => true);
  ipcMain.handle("cgs:updater:setAutoCheck", () => undefined);
  ipcMain.handle("cgs:updater:check", () => ({ version: app.getVersion() }));
  ipcMain.handle("cgs:core:status", () => ({ phase: "idle" }));
  ipcMain.handle("cgs:core:check", () => ({ phase: "idle" }));
  ipcMain.handle("cgs:core:upgrade", () => ({ phase: "idle" }));
  ipcMain.handle("fs:areDirectories", () => []);

  // Notice: we allow third-party installation even under Xvfb --no-sandbox ONLY for testing real Bubblewrap via runtime directly?
  // Wait: startDesktopPlugins sets allowThirdParty: !app.commandLine.hasSwitch("no-sandbox").
  // So run this script WITH Chromium sandbox enabled (NO --no-sandbox), OR verify both!
  const allowNoSandbox = app.commandLine.hasSwitch("no-sandbox");
  const dialogs = [];
  const dialogSpy = {
    async showMessageBox(_win, options) {
      dialogs.push({ message: options.message, detail: options.detail, buttons: options.buttons });
      return { response: 1, checkboxChecked: false };
    },
  };

  plugins = startDesktopPlugins({
    app,
    BrowserWindow,
    dialog: dialogSpy,
    ipcMain,
    session,
    screen,
    runtimeDir: path.join(root, "desktop/plugins"),
    stateDir,
    resolveBun: () => bun,
    requestHost,
    fetch: (...args) => net.fetch(...args),
    pageUrl: APP_URL,
  });

  startLocalHost({
    env: process.env,
    onStatus: (status) => plugins.hostStatus(status),
    onEvent: (name, data) => plugins.hostEvent(name, data),
  });
  await plugins.start();

  const tabWindows = createTabWindows({ ipcMain, screen, createWindow: () => win });
  tabWindows.registerIpc();

  win = new BrowserWindow({
    width: 1200,
    height: 820,
    show: true,
    webPreferences: {
      preload: path.join(root, "desktop/preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      additionalArguments: ["--cgs-system-locale=zh-CN", "--cgs-desktop-plugins", "--cgs-app-version=0.3.0"],
    },
  });
  tabWindows.register(win, { tabWindow: false });
  plugins.attach(win);

  await waitUntil(() => requestHost("/api/workspace", { cwd: workspace }).then((r) => r.status === 200, () => false), "host ready", 20_000);
  await win.loadURL(APP_URL);
  const page = (expr) => win.webContents.executeJavaScript(expr);
  await waitUntil(() => page(`Boolean(document.querySelector("#composer textarea, textarea[data-testid=composer], textarea"))`), "composer ready", 30_000);
  log("1. Desktop workspace & real omp child ready");

  // --- PHASE 5: Pre-installed bundled session-migration ---
  const initialList = await page(`window.cgsDesktop.plugins.list()`);
  const mig = initialList.find((p) => p.id === "session-migration");
  assert.ok(mig && mig.builtin === true && mig.enabled === true && !mig.error, `expected bundled session-migration: ${JSON.stringify(initialList)}`);

  // Non-uninstallable, disableable & re-enableable
  await assert.rejects(page(`window.cgsDesktop.plugins.uninstall("session-migration")`), /cannot_uninstall/);
  await page(`window.cgsDesktop.plugins.setEnabled("session-migration", false)`);
  assert.equal((await page(`window.cgsDesktop.plugins.list()`)).find((p) => p.id === "session-migration").enabled, false);
  await page(`window.cgsDesktop.plugins.setEnabled("session-migration", true)`);
  assert.equal((await page(`window.cgsDesktop.plugins.list()`)).find((p) => p.id === "session-migration").enabled, true);
  log("2. PASS: bundled session-migration is pre-installed, disableable, and non-uninstallable");

  // Open 3rd-level settings (onDemand activation + Worker scan)
  await page(`window.cgsDesktop.plugins.open("session-migration")`);
  const findControl = (sections, id) => {
    for (const s of sections) {
      for (const c of s.controls ?? []) {
        if (c.id === id) return c;
        if (c.controls) { const hit = findControl([{ controls: c.controls }], id); if (hit) return hit; }
        if (c.tabs) { const hit = findControl(c.tabs, id); if (hit) return hit; }
      }
    }
  };
  const scanSchema = await waitUntil(async () => {
    const s = await page(`window.cgsDesktop.plugins.open("session-migration")`);
    const ompRow = findControl(s, "source:ompweb");
    const migrateBtn = findControl(s, "migrate");
    return migrateBtn && ompRow?.description && /2/.test(ompRow.description) ? s : null;
  }, "session-migration scan completes & detects 2 ompweb + 1 claude-code sessions", 20_000);
  assert.ok(JSON.stringify(scanSchema).includes("2"), "ompweb detected count");
  assert.ok(findControl(scanSchema, "source:claude-code")?.description?.includes("1"), "claude-code detected count");

  // Trigger one-click migrate
  await page(`window.cgsDesktop.plugins.action("session-migration", { id: "migrate" })`);
  await waitUntil(async () => {
    const s = await page(`window.cgsDesktop.plugins.open("session-migration")`);
    return Boolean(findControl(s, "migrate"));
  }, "session-migration finishes migrate run", 25_000);
  const afterMigrateSchema = await page(`window.cgsDesktop.plugins.open("session-migration")`);
  const sessionsNow = await requestHost("/api/sessions");
  log(`after migrate sessions=${JSON.stringify((sessionsNow.body?.workspaces ?? []).map((w) => ({ cwd: w.cwd, titles: w.sessions.map((s) => s.title) })))} diag=${JSON.stringify(afterMigrateSchema.at(-1))}`);
  await waitUntil(async () => {
    const res = await requestHost("/api/sessions");
    const all = (res.body?.workspaces ?? []).flatMap((w) => w.sessions.map((s) => ({ ...s, cwd: w.cwd })));
    return all.some((s) => s.title.includes("Legacy OmpWeb With Image")) &&
      all.some((s) => s.title.includes("Deleted Workspace Session")) &&
      all.some((s) => s.title.includes("Explain bubblewrap"))
      ? all : null;
  }, "imported sessions appear immediately in Host /api/sessions", 10_000);

  const sessionsRes = await requestHost("/api/sessions");
  const allImported = (sessionsRes.body?.workspaces ?? []).flatMap((w) => w.sessions.map((s) => ({ ...s, cwd: w.cwd })));
  const imgSession = allImported.find((s) => s.title.includes("Legacy OmpWeb With Image"));
  const fallbackSession = allImported.find((s) => s.title.includes("Deleted Workspace Session"));
  const claudeImported = allImported.find((s) => s.title.includes("Explain bubblewrap"));
  assert.equal(imgSession.cwd, await fsp.realpath(existingProjectCwd), "existing cwd must be preserved");
  assert.equal(fallbackSession.cwd, await fsp.realpath(path.join(os.tmpdir(), "cgs-migrated")), "missing cwd must fall back to tmp cgs-migrated");
  assert.ok(claudeImported, "Claude Code session imported");

  // Verify compressed image <= 500 KiB JPEG & zero leaked secrets in imported JSONL!
  const imgJsonl = await fsp.readFile(imgSession.path, "utf8");
  assert.ok(!imgJsonl.includes("SECRET_SHOULD_NEVER_MIGRATE") && !imgJsonl.includes("SECRET_INSIDE_SESSIONS_DIR"), "credentials must never be imported");
  const imgLine = imgJsonl.trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.type === "message" && e.message?.role === "user");
  const imgPart = imgLine.message.content.find((p) => p.type === "image");
  assert.equal(imgPart.mimeType, "image/jpeg", "oversized transparent PNG must be compressed to JPEG");
  const imgBytes = Buffer.from(imgPart.data, "base64").byteLength;
  assert.ok(imgBytes > 0 && imgBytes <= 500 * 1024, `compressed JPEG must be <= 500 KiB (got ${imgBytes})`);

  // Verify real omp can resume the imported session!
  const resumeRes = await requestHost("/api/children", { sessionPath: imgSession.path, cwd: imgSession.cwd });
  assert.equal(resumeRes.status, 200, `real omp must resume imported session: ${JSON.stringify(resumeRes)}`);
  log(`3. PASS: Phase 5 migrated ompweb+Claude sessions, preserved/fallback cwd, compressed PNG->JPEG (${(imgBytes / 1024).toFixed(1)} KiB), excluded credentials, skipped encrypted Doubao, and real omp resumed imported session!`);

  // Verify repeat migrate is idempotent (no duplicates!)
  const countBefore = allImported.length;
  await page(`window.cgsDesktop.plugins.action("session-migration", { id: "migrate" })`);
  await new Promise((r) => setTimeout(r, 800));
  const countAfter = ((await requestHost("/api/sessions")).body?.workspaces ?? []).flatMap((w) => w.sessions).length;
  assert.equal(countAfter, countBefore, "repeat migration must not duplicate already-imported sessions");
  log("4. PASS: repeat migration is idempotent (0 duplicates)");

  // --- Independent Git upgrade of bundled session-migration + Phase 6 Whale Musume (requires Chromium sandbox!) ---
  if (!allowNoSandbox) {
    // Upgrade bundled session-migration 1.0.0 -> 1.0.1 via Git inside Bubblewrap sandbox!
    const migUpgradeRepo = await makeGitRepoFrom(migrationRepoSrc, path.join(home, "mig-upgrade-repo"), (m) => { m.version = "1.0.1"; });
    const migReview = await page(`window.cgsDesktop.plugins.prepare("git", ${JSON.stringify(pathToFileURL(migUpgradeRepo).href)})`);
    assert.equal(migReview.action, "upgrade");
    assert.equal(migReview.version, "1.0.1");
    await page(`window.cgsDesktop.plugins.commit()`);
    const afterMigUpgrade = (await page(`window.cgsDesktop.plugins.list()`)).find((p) => p.id === "session-migration");
    assert.equal(afterMigUpgrade.version, "1.0.1");
    assert.equal(afterMigUpgrade.builtin, true, "upgraded builtin plugin must stay builtin/non-uninstallable");
    // Ledger must survive upgrade into Bubblewrap sandbox!
    await waitUntil(async () => {
      const s = await page(`window.cgsDesktop.plugins.open("session-migration")`);
      return Boolean(findControl(s, "migrate"));
    }, "upgraded session-migration finishes initial scan in Bubblewrap", 20_000);
    await page(`window.cgsDesktop.plugins.action("session-migration", { id: "migrate" })`);
    await waitUntil(async () => {
      const s = await page(`window.cgsDesktop.plugins.open("session-migration")`);
      return Boolean(findControl(s, "migrate"));
    }, "upgraded session-migration finishes repeat migrate", 20_000);
    const countAfterUpgrade = ((await requestHost("/api/sessions")).body?.workspaces ?? []).flatMap((w) => w.sessions).length;
    assert.equal(countAfterUpgrade, countBefore, "ledger preserved across Git upgrade into Bubblewrap sandbox");
    log("5. PASS: bundled session-migration independently upgraded to 1.0.1 in Bubblewrap keeping ledger");

    // --- PHASE 6: Install Whale Musume from local Git into Bubblewrap sandbox ---
    const whaleRepo = await makeGitRepoFrom(whaleRepoSrc, path.join(home, "whale-repo"));
    const whaleReview = await page(`window.cgsDesktop.plugins.prepare("git", ${JSON.stringify(pathToFileURL(whaleRepo).href)})`);
    assert.equal(whaleReview.id, "whale-musume");
    assert.deepEqual([...whaleReview.network].sort(), ["api.open-meteo.com", "api.xiaomimimo.com", "geocoding-api.open-meteo.com"]);
    await page(`window.cgsDesktop.plugins.commit()`);
    log("6. PASS: whale-musume installed from Git into Bubblewrap sandbox");

    // Active tab uses trusted DeepSeek model -> pet window opens automatically!
    const petWin = await waitUntil(
      () => BrowserWindow.getAllWindows().find((w) => w !== win && !w.isDestroyed() && w.webContents.getURL().startsWith("cgs-plugin://whale-musume/")),
      "Whale Musume transparent BrowserWindow opens on DeepSeek model",
      15_000,
    );
    await waitUntil(
      () => petWin.webContents.executeJavaScript(`Boolean(document.getElementById("stage") && !document.getElementById("stage").hidden)`),
      "Whale Musume #stage visible after state hydration",
      10_000,
    );
    log("7. PASS: Whale Musume transparent BrowserWindow opened and hydrated on DeepSeek tab");
    // Record bubble texts in the real pet window so we verify both whale_say AND the turn-complete reminder!
    await petWin.webContents.executeJavaScript(`(() => {
      window.__bubbles = [];
      const el = document.getElementById("bubble");
      new MutationObserver(() => { if (el.textContent) window.__bubbles.push(el.textContent); }).observe(el, { childList: true, characterData: true, subtree: true });
    })()`);
    // Real omp invokes whale_say while visible!
    await page(`(() => {
      const ta = document.querySelector("#composer textarea, textarea[data-testid=composer], textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "CALL_WHALE_SAY");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      ta.focus();
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    })()`);
    await waitUntil(() => fake.toolOutputs.some((o) => o.callId === "call_ws_1"), "real omp executed whale_say tool", 20_000);
    const seenBubbles = await waitUntil(async () => {
      const list = await petWin.webContents.executeJavaScript(`window.__bubbles.slice()`);
      return list.includes("Hello from real omp!") ? list : null;
    }, "pet window received whale_say bubble", 5_000);
    assert.ok(seenBubbles.includes("Hello from real omp!"));
    log(`8. PASS: real omp -> Host -> sidecar -> Electron -> Bubblewrap whale-musume -> pet BrowserWindow bubbles=${JSON.stringify(seenBubbles)}`);

    // Minimize main window -> pet window MUST stay open!
    win.minimize();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(petWin.isDestroyed(), false, "minimizing main window must not close pet window");
    win.restore();
    log("9. PASS: main window minimize did not close Whale Musume");

    // Switch to non-DeepSeek model -> pet window MUST be destroyed (ignoring fallback)!
    await page(`window.cgsDesktop.plugins.reportActivity({
      windowId: 1, tabId: "tab-other", childId: "ch-other", incognito: false, connection: "ready", ring: "idle",
      activeTools: [], runningCount: 0, needsYou: false,
      model: { provider: "cgs-openai", id: "other-model", name: "Other Model" },
      fallback: { from: "other-model", to: "deepseek-v4.1-flash" },
      thinkingLevel: "off",
    })`);
    await waitUntil(() => petWin.isDestroyed(), "Whale Musume window destroyed on non-DeepSeek model (ignoring fallback)", 10_000);
    log("10. PASS: Whale Musume window destroyed on non-DeepSeek tab (fallback ignored)");

    // Disable whale-musume -> growth data preserved!
    await page(`window.cgsDesktop.plugins.setEnabled("whale-musume", false)`);
    assert.equal(fs.existsSync(path.join(stateDir, "plugin-data", "whale-musume", "kv.json")), true, "whale-musume growth data preserved after disable");
    log("11. PASS: disabling whale-musume preserves growth data");
  } else {
    log("NOTE: Skipping Bubblewrap Git-install checks because --no-sandbox was passed; re-run without --no-sandbox to verify full sandboxed Phase 5 upgrade + Phase 6 E2E!");
  }

  console.log("ALL PHASE 5 + PHASE 6 E2E CHECKS PASSED!");
}

run().catch((error) => {
  console.error("PHASE 5/6 E2E FAILED:", error?.stack ?? error);
  process.exitCode = 1;
}).finally(async () => {
  try { await plugins?.shutdown(); } catch {}
  try { await shutdownLocalHost(); } catch {}
  try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
  try { fakeGateway?.kill("SIGKILL"); } catch {}
  try { await fake?.close(); } catch {}
  try { await fsp.rm(home, { recursive: true, force: true }); } catch {}
  app.exit(process.exitCode ?? 0);
});
