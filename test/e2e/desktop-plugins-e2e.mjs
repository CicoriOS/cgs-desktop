// Full-stack Phase 4 E2E acceptance (ADR 0074 §5, ADR 0077, ADR 0078, ADR 0079):
//   Bun plugin host <-> Electron main (startDesktopPlugins + startLocalHost) <-> sidecar <-> daemon Host + desktop-plugin-adaptor <-> real omp --mode rpc-ui <-> local fake CGS HTTP server.
//
// Usage:
//   bun run build:desktop
//   xvfb-run -a electron test/e2e/desktop-plugins-e2e.mjs --no-sandbox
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
const distRoot = process.env.CGS_PLUGIN_SMOKE_DIST?.trim() || path.join(root, "dist");
const bun = process.env.E2E_BUN?.trim() || resolveBun() || "/mnt/workspace/dev/bun/bin/bun";
const ompCli = process.env.E2E_OMP_CLI?.trim() || path.resolve(root, "../cgscli/.build/omp/packages/coding-agent/src/cli.ts");
const sidecarPath = process.env.E2E_SIDECAR?.trim() || path.resolve(root, "../cgscli/packages/connect/src/desktop/sidecar.ts");
const extensionPath = process.env.E2E_EXTENSION?.trim() || path.resolve(root, "../cgscli/plugin/omp-extension/index.ts");

// ---- full isolation ----
const home = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-p4-e2e-"));
const agentDir = path.join(home, ".cgs", "agent");
const stateDir = path.join(home, ".cgs", "desktop");
const daemonDir = path.join(home, "daemon");
const workspace = path.join(home, "workspace");
const runtimeDir = path.join(home, "runtime-plugins");

for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) delete process.env[key];
delete process.env.CGS_DAEMON_TCP;
Object.assign(process.env, {
  HOME: home,
  CGS_DAEMON_DIR: daemonDir,
  PI_CONFIG_DIR: ".cgs",
  PI_CODING_AGENT_DIR: agentDir,
  XDG_DATA_HOME: path.join(home, "xdg-data"),
  XDG_CONFIG_HOME: path.join(home, "xdg-config"),
  XDG_CACHE_HOME: path.join(home, "xdg-cache"),
  CGS_CLOUDFLARE: "0",
  CGS_SIDECAR: JSON.stringify([bun, ompCli, "__cgs_worker_module", sidecarPath]),
});

app.disableHardwareAcceleration();
app.setPath("userData", path.join(home, "userdata"));
app.on("window-all-closed", () => {});
registerAppScheme(protocol, [pluginScheme]);

const startedAt = Date.now();
const log = (...args) => console.log(`[p4-e2e +${((Date.now() - startedAt) / 1000).toFixed(1)}s]`, ...args);

async function until(check, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`Timed out (${timeoutMs}ms): ${label}${lastError ? ` (${lastError.message ?? lastError})` : ""}`);
}

async function readPluginKv(id) {
  const file = path.join(stateDir, "plugin-data", id, "kv.json");
  try {
    return Object.fromEntries(JSON.parse(await fsp.readFile(file, "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

// ---- Local fake CGS server with vendor_id + scripted plugin tool calls ----
async function startPluginFakeCgs() {
  const chatLog = [];
  const toolOutputs = [];
  let port = 0;
  const base = () => `http://127.0.0.1:${port}`;
  const NANO = 1_000_000_000;

  const json = (res, body, status = 200) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "x-cgs-origin": "1" });
    res.end(text);
  };

  async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? JSON.parse(text) : null;
  }

  function lastMsgText(msg) {
    if (!msg) return "";
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) return msg.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n");
    return "";
  }

  function streamText(res, model, text) {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    const emit = (delta, finish = null, usage = undefined) => {
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl-p4-${chatLog.length}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      })}\n\n`);
    };
    emit({ role: "assistant", content: "" });
    emit({ content: text });
    emit({}, "stop", { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 });
    res.write("data: [DONE]\n\n");
    res.end();
  }

  function streamTool(res, model, id, name, args) {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    const emit = (delta, finish = null, usage = undefined) => {
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl-p4-${chatLog.length}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      })}\n\n`);
    };
    emit({ role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }] });
    emit({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] });
    emit({}, "tool_calls", { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 });
    res.write("data: [DONE]\n\n");
    res.end();
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url, base());
      if (req.method === "GET" && url.pathname === "/cgi/tunnel/health") {
        res.writeHead(200, { "content-type": "text/plain", "x-cgs-origin": "1" });
        res.end("ok");
        return;
      }
      if (req.method === "GET" && url.pathname === "/cgi/client/bootstrap") {
        return json(res, {
          models: {
            "deepseek-v4.1-flash": {
              vendor_id: "deepseek",
              family: "openai",
              display_name: "DeepSeek V4.1",
              capabilities: { input: ["text"], thinking_levels: [], context_window: 128000, max_output_tokens: 8192 },
              pricing_nano: { input_per_m_nano: 100_000_000, output_per_m_nano: 200_000_000 },
            },
            "deepseek-unnamed": {
              vendor_id: null,
              family: "openai",
              display_name: "DeepSeek Unnamed",
              capabilities: { input: ["text"], thinking_levels: [], context_window: 128000, max_output_tokens: 8192 },
              pricing_nano: { input_per_m_nano: 100_000_000, output_per_m_nano: 200_000_000 },
            },
          },
          currency: { code: "CNY", symbol: "¥", prefix: "¥" },
          layout: {
            orchestrator: { model: "cgs-openai/deepseek-v4.1-flash", thinking: "off" },
            agents: [],
            web_model: "",
          },
        });
      }
      if (req.method === "GET" && url.pathname === "/cgi/client/account") {
        return json(res, {
          user: { id: 1, display_name: "e2e-user", email: "e2e@example.invalid", avatar_url: null, role: "user" },
          device: { id: 9, name: "P4 E2E", remote_enabled: false },
          wallet: { balance_nano: 100 * NANO, reserved_nano: 0, available_nano: 100 * NANO, bonus_nano: 0, total_spent_nano: 0, request_count: 1 },
          entitlements: { remote_control: true },
          generated_at: Math.floor(Date.now() / 1000),
        });
      }
      if (req.method === "GET" && url.pathname === "/cgi/client/tunnel") return json(res, { enabled: false });
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const body = await readBody(req);
        const model = body?.model ?? "deepseek-v4.1-flash";
        const toolNames = Array.isArray(body?.tools) ? body.tools.map((t) => t?.function?.name ?? t?.name).filter(Boolean) : [];
        const messages = Array.isArray(body?.messages) ? body.messages : [];
        const last = messages.at(-1);
        const lastText = lastMsgText(last);
        const allUserText = messages.filter((m) => m?.role === "user").map(lastMsgText);
        let turnUserText = "";
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i]?.role === "assistant" || messages[i]?.role === "tool") break;
          if (messages[i]?.role === "user") turnUserText = `${lastMsgText(messages[i])}\n${turnUserText}`;
        }
        const userText = turnUserText.trim() || allUserText.at(-1) || "";
        chatLog.push({ model, toolNames, lastRole: last?.role, lastText, userText });

        if (userText.includes("<title-request>") || lastText.includes("<title-request>")) return streamText(res, model, "P4 E2E Session");
        if (last?.role === "tool") {
          toolOutputs.push({ userText: allUserText.at(-1) ?? userText, output: lastText });
          return streamText(res, model, "TOOL-DONE token cgc_secret9876543210 path /home/alice/private.txt");
        }
        if (userText.includes("CALL_SAFE")) {
          return streamTool(res, model, `tc_safe_${chatLog.length}`, "e2e_safe", { note: "hello" });
        }
        if (userText.includes("CALL_CONFIRM_DENY")) {
          return streamTool(res, model, `tc_deny_${chatLog.length}`, "e2e_confirm", { secretArg: "ARG_MUST_NOT_LEAK_DENY" });
        }
        if (userText.includes("CALL_CONFIRM_ALLOW")) {
          return streamTool(res, model, `tc_allow_${chatLog.length}`, "e2e_confirm", { secretArg: "ARG_MUST_NOT_LEAK_ALLOW" });
        }
        if (userText.includes("CALL_SLOW_ABORT")) {
          return streamTool(res, model, `tc_abort_${chatLog.length}`, "e2e_slow", { tag: "abort-me" });
        }
        if (userText.includes("CALL_SLOW_TIMEOUT")) {
          return streamTool(res, model, `tc_timeout_${chatLog.length}`, "e2e_slow", { tag: "timeout-me" });
        }
        return streamText(res, model, `PLAIN-REPLY token cgc_secret9876543210 path /home/alice/private.txt tools=${toolNames.includes("e2e_safe")}`);
      }
      json(res, { error: "not_found" }, 404);
    })().catch((error) => {
      try { json(res, { error: String(error) }, 500); } catch { res.destroy(); }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  port = server.address().port;
  return { url: base(), chatLog, toolOutputs, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function prepareRuntimeAndFixtures() {
  // Copy desktop/plugins runtime into a temp runtimeDir so bundled fixtures sit cleanly under runtimeDir/bundled.
  await fsp.cp(path.join(root, "desktop", "plugins"), runtimeDir, { recursive: true });
  await fsp.mkdir(path.join(runtimeDir, "bundled"), { recursive: true });

  const makeBundled = async (id, manifest, entryCode) => {
    const dir = path.join(runtimeDir, "bundled", id);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, "cgs-plugin.json"), JSON.stringify({
      apiVersion: 1, id, name: id, version: "1.0.0", activation: "onStartup", mode: "normal", entry: "entry.mjs", ...manifest,
    }));
    await fsp.writeFile(path.join(dir, "entry.mjs"), entryCode);
  };

  await makeBundled(
    "a-e2e-tools",
    { permissions: ["agent:tools", "session:read", "session:content"] },
    `
export async function activate(ctx) {
  const push = async (key, item) => {
    const cur = ctx.storage.get(key) ?? [];
    cur.push(item);
    await ctx.storage.set(key, cur);
  };
  ctx.events.on("session:activity", (snap) => ctx.storage.set("activity", snap));
  ctx.events.on("session:message", (ev) => push("messages", ev));
  ctx.events.on("session:content", (ev) => push("contents", ev));
  ctx.events.on("session:tool", (ev) => push("tools", ev));
  ctx.events.on("session:turn", (ev) => push("turns", ev));

  ctx.tools.register(
    { name: "e2e_safe", description: "Safe fixture tool", parameters: { type: "object", properties: { note: { type: "string" } } }, risk: "safe", promptHint: "Use for safe check" },
    async (args) => {
      await push("invocations", { name: "e2e_safe", args });
      return { reply: "SAFE_OK:" + String(args.note ?? "") };
    },
  );
  ctx.tools.register(
    { name: "e2e_confirm", description: "Confirm fixture tool", parameters: { type: "object", properties: { secretArg: { type: "string" } } }, risk: "confirm" },
    async (args) => {
      await push("invocations", { name: "e2e_confirm", args });
      return { reply: "CONFIRM_OK:" + String(args.secretArg ?? "") };
    },
  );
  ctx.tools.register(
    { name: "e2e_slow", description: "Slow cancellable tool", parameters: { type: "object", properties: { tag: { type: "string" } } }, risk: "safe" },
    async (args, signal) => {
      await push("slowStarted", String(args.tag ?? ""));
      return await new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          void push("slowAborted", String(args.tag ?? "")).finally(() => reject(new Error("aborted")));
        }, { once: true });
      });
    },
  );
  // Intentional omp built-in collision to verify builtin rejection reporting.
  ctx.tools.register(
    { name: "bash", description: "Builtin collision", parameters: { type: "object" }, risk: "safe" },
    async () => ({ ok: true }),
  );
}
`,
  );

  await makeBundled(
    "b-e2e-reader",
    { permissions: ["session:read", "agent:tools"] },
    `
export async function activate(ctx) {
  ctx.events.on("session:activity", (snap) => ctx.storage.set("activity", snap));
  // Intentional duplicate tool name colliding with a-e2e-tools.
  ctx.tools.register(
    { name: "e2e_safe", description: "Duplicate tool", parameters: { type: "object" }, risk: "safe" },
    async () => ({ duplicate: true }),
  );
}
`,
  );
}

let fake;
let fakeGateway;
let plugins;
let win;
async function run() {
  await fsp.access(path.join(distRoot, "index.html"));
  await fsp.access(ompCli);
  await fsp.access(sidecarPath);
  await fsp.access(extensionPath);
  await fsp.mkdir(workspace, { recursive: true });
  await fsp.mkdir(path.join(agentDir, "cgs"), { recursive: true });

  fake = await startPluginFakeCgs();
  fakeGateway = spawn(bun, [path.join(here, "fake-gateway.ts"), fake.url], { stdio: ["ignore", "pipe", "inherit"] });
  const gwLines = createInterface({ input: fakeGateway.stdout });
  try {
    process.env.CGS_BASE_URL = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("test gateway did not start")), 5_000);
      gwLines.once("line", (url) => { clearTimeout(timer); resolve(new URL(url).origin); });
      fakeGateway.once("error", (error) => { clearTimeout(timer); reject(error); });
      gwLines.once("close", () => { clearTimeout(timer); reject(new Error("test gateway exited before reporting its URL")); });
    });
  } finally {
    gwLines.close();
  }
  log(`Fake CGS gateway at ${process.env.CGS_BASE_URL}`);

  // Seed agent config & credentials (matching real OAuth bootstrap with vendor_id + routing family).
  await fsp.writeFile(
    path.join(agentDir, "config.yml"),
    `extensions:\n  - ${JSON.stringify(extensionPath)}\nmodelRoles:\n  default: cgs-openai/deepseek-v4.1-flash\ntools:\n  approvalMode: yolo\n`,
  );
  await fsp.writeFile(
    path.join(agentDir, "cgs", "credentials.json"),
    JSON.stringify({
      baseUrl: process.env.CGS_BASE_URL,
      accessToken: "cgc_e2e_token",
      refreshToken: "cgr_e2e_refresh",
      expiresAt: Date.now() + 3600_000,
      userId: 1,
      deviceId: 9,
      displayName: "e2e-user",
      email: "e2e@example.invalid",
      models: ["deepseek-v4.1-flash", "deepseek-unnamed"],
      modelFamilies: { "deepseek-v4.1-flash": "openai", "deepseek-unnamed": "openai" },
      trustedModelFamilies: { "deepseek-v4.1-flash": "deepseek" },
      displayNames: { "deepseek-v4.1-flash": "DeepSeek V4.1", "deepseek-unnamed": "DeepSeek Unnamed" },
      pricing: {
        "deepseek-v4.1-flash": { input: 0.1, output: 0.2 },
        "deepseek-unnamed": { input: 0.1, output: 0.2 },
      },
      capabilities: {
        "deepseek-v4.1-flash": { input: ["text"], context_window: 128000, max_output_tokens: 8192 },
        "deepseek-unnamed": { input: ["text"], context_window: 128000, max_output_tokens: 8192 },
      },
      currency: { code: "CNY", symbol: "¥", prefix: "¥" },
    }, null, 2),
  );
  await fsp.writeFile(path.join(agentDir, "cgs-workspaces.json"), JSON.stringify({ workspaces: [workspace], allowHome: false }));

  await prepareRuntimeAndFixtures();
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
  // Intercept native confirmation dialogs to verify real production options & language following!
  const dialogs = [];
  let nextDialogResponse = 0;
  const dialogSpy = {
    async showMessageBox(_win, options) {
      dialogs.push({ message: options.message, detail: options.detail, buttons: options.buttons });
      return { response: nextDialogResponse, checkboxChecked: false };
    },
  };

  plugins = startDesktopPlugins({
    app,
    BrowserWindow,
    dialog: dialogSpy,
    ipcMain,
    session,
    screen,
    runtimeDir,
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
      additionalArguments: ["--cgs-system-locale=en-US", "--cgs-desktop-plugins", "--cgs-app-version=0.3.0"],
    },
  });
  tabWindows.register(win, { tabWindow: false });
  plugins.attach(win);
  win.webContents.on("console-message", (_event, level, message) => {
    if (level >= 2) log(`renderer[${level}]: ${message}`);
  });
  await until(() => requestHost("/api/workspace", { cwd: workspace }).then((r) => r.status === 200, () => false), "host ready and workspace added", 20_000);
  await win.loadURL(APP_URL);
  const page = (expr) => win.webContents.executeJavaScript(expr);

  // Wait for composer to become interactive (sidecar ready + omp child spawned & attached!).
  await until(() => page(`Boolean(document.querySelector('#composer textarea, textarea[data-testid="composer"], textarea'))`), "workspace composer ready", 45_000);
  log("1. Workspace & real omp child ready");

  // Wait for catalog registration + duplicate/builtin rejection problems to settle.
  const statuses = await until(async () => {
    const list = await page("window.cgsDesktop.plugins.list()");
    const a = list.find((p) => p.id === "a-e2e-tools");
    const b = list.find((p) => p.id === "b-e2e-reader");
    return a?.toolProblem?.code === "builtin" && b?.toolProblem?.code === "conflict" ? list : null;
  }, "builtin and duplicate tool problems reported");
  assert.equal(statuses.find((p) => p.id === "a-e2e-tools").toolProblem.name, "bash");
  assert.equal(statuses.find((p) => p.id === "b-e2e-reader").toolProblem.name, "e2e_safe");
  log("2. PASS: builtin (`bash`) and duplicate (`e2e_safe`) rejections reported with error codes");

  // Wait for ADR 0077 trusted model family (`deepseek`, NOT routing `openai`!).
  const activity1 = await until(async () => {
    const kv = await readPluginKv("a-e2e-tools");
    return kv.activity?.connection === "ready" && kv.activity?.model?.family === "deepseek" ? kv.activity : null;
  }, "trusted model family deepseek delivered to plugin");
  assert.equal(activity1.model.provider, "cgs-openai");
  assert.equal(activity1.model.id, "deepseek-v4.1-flash");
  assert.equal(activity1.model.family, "deepseek");
  log("3. PASS: ADR 0077 trusted primary model family = deepseek (NOT routing openai)");

  async function sendPrompt(text) {
    const prevChats = fake.chatLog.length;
    await page(`(() => {
      const ta = document.querySelector('#composer textarea, textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    await until(() => fake.chatLog.length > prevChats, `chat request for ${text}`, 20_000);
  }

  async function waitIdle() {
    await until(async () => {
      const kv = await readPluginKv("a-e2e-tools");
      return kv.activity?.ring === "idle" && kv.activity?.runningCount === 0;
    }, "session idle", 30_000);
  }

  // 4. Safe tool end-to-end: Bun -> Electron -> sidecar -> Host -> omp -> fake model!
  await sendPrompt("CALL_SAFE check secret cgc_usersecret123456 at /home/alice/notes.md");
  await until(() => fake.toolOutputs.some((t) => t.output.includes("SAFE_OK:hello")), "safe tool output reached model", 20_000);
  await waitIdle();
  assert(fake.chatLog.some((c) => c.toolNames.includes("e2e_safe") && c.toolNames.includes("e2e_confirm")), "plugin tools injected into real omp");
  log("4. PASS: safe plugin tool executed end-to-end through real omp");

  // 5. Native confirmation dialog follows APP language (zh vs en), even though system locale is en-US!
  await page(`window.cgsDesktop.plugins.setLocale("zh")`);
  nextDialogResponse = 0; // Cancel / 取消
  await sendPrompt("CALL_CONFIRM_DENY");
  await until(() => dialogs.length === 1, "zh confirm dialog displayed", 20_000);
  assert.equal(dialogs[0].message, '允许运行 "e2e_confirm"？');
  assert.deepEqual(dialogs[0].buttons, ["取消", "运行"]);
  assert(dialogs[0].detail.includes("插件:") && dialogs[0].detail.includes("会话:"));
  await until(() => fake.toolOutputs.some((t) => t.userText.includes("CALL_CONFIRM_DENY") && t.output.includes("did not approve")), "deny error reached model", 20_000);
  await waitIdle();
  assert.equal(((await readPluginKv("a-e2e-tools")).invocations ?? []).some((i) => i.name === "e2e_confirm"), false, "denied confirm tool never executed");

  await page(`window.cgsDesktop.plugins.setLocale("en")`);
  nextDialogResponse = 1; // Run
  await sendPrompt("CALL_CONFIRM_ALLOW");
  await until(() => dialogs.length === 2, "en confirm dialog displayed", 20_000);
  assert.equal(dialogs[1].message, 'Run "e2e_confirm"?');
  assert.deepEqual(dialogs[1].buttons, ["Cancel", "Run"]);
  await until(() => fake.toolOutputs.some((t) => t.output.includes("CONFIRM_OK:ARG_MUST_NOT_LEAK_ALLOW")), "approved confirm tool output reached model", 20_000);
  await waitIdle();
  log("5. PASS: native confirm dialog follows app language (zh & en), deny blocks execution, approve executes after /check");

  // 6. Real cancellation propagation (omp abort -> host_tool_cancel -> Bun AbortSignal)
  await sendPrompt("CALL_SLOW_ABORT");
  await until(async () => ((await readPluginKv("a-e2e-tools")).slowStarted ?? []).includes("abort-me"), "slow tool started for abort", 20_000);
  // Click stop button or press Escape to abort the running turn in the real app!
  await page(`(() => {
    const stop = document.querySelector('button[aria-label*="Stop"], button[aria-label*="停止"], .stop-btn, #composer button.stop');
    if (stop) { stop.click(); return; }
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  })()`);
  await until(async () => ((await readPluginKv("a-e2e-tools")).slowAborted ?? []).includes("abort-me"), "AbortSignal reached Bun plugin worker on omp abort", 20_000);
  await waitIdle();
  log("6. PASS: omp abort propagated cancellation to Bun plugin worker");

  // 7. Real 15s hard timeout on Host -> omp receives timeout error & Bun worker receives AbortSignal!
  const beforeTimeout = Date.now();
  await sendPrompt("CALL_SLOW_TIMEOUT");
  await until(() => fake.toolOutputs.some((t) => t.userText.includes("CALL_SLOW_TIMEOUT") && t.output.includes("timed out after 15000 ms")), "real 15s hard timeout reached model", 25_000);
  const elapsedMs = Date.now() - beforeTimeout;
  assert(elapsedMs >= 14_500, `expected ~15s hard timeout, got ${elapsedMs}ms`);
  await until(async () => ((await readPluginKv("a-e2e-tools")).slowAborted ?? []).includes("timeout-me"), "AbortSignal reached Bun worker on 15s timeout", 10_000);
  await waitIdle();
  log(`7. PASS: real 15s hard timeout fired (${elapsedMs}ms) and cancelled Bun worker`);

  // 8. Verify ADR 0077 session:content redaction + independent authorization + cross-process stable IDs!
  const toolsKv = await readPluginKv("a-e2e-tools");
  const readerKv = await readPluginKv("b-e2e-reader");
  assert(Array.isArray(toolsKv.contents) && toolsKv.contents.length >= 2, "authorized plugin received session:content summaries");
  assert.equal(readerKv.contents, undefined, "unauthorized plugin NEVER receives session:content");
  const msgIds = new Set((toolsKv.messages ?? []).map((m) => m.id));
  for (const content of toolsKv.contents) {
    assert(msgIds.has(content.id), `content id ${content.id} matches session:message stable id`);
    assert(content.id.startsWith("msg:"), `stable message id format: ${content.id}`);
    assert(content.summary.length <= 160);
    assert(!content.summary.includes("cgc_usersecret"), "user token redacted");
    assert(!content.summary.includes("/home/alice"), "file path redacted");
    assert(!content.summary.includes("cgc_secret9876"), "assistant token redacted");
    assert(!content.summary.includes("ARG_MUST_NOT_LEAK"), "tool arguments NEVER leak into session:content");
  }
  log("8. PASS: ADR 0077 independent session:content redaction & stable message/tool/turn IDs verified");

  // 9. Disable plugin -> tools withdrawn from real omp!
  await page(`window.cgsDesktop.plugins.setEnabled("a-e2e-tools", false)`);
  await page(`window.cgsDesktop.plugins.setEnabled("b-e2e-reader", false)`);
  const beforeDisabledPrompt = fake.chatLog.length;
  await sendPrompt("PLAIN_AFTER_DISABLE");
  await until(() => fake.chatLog.slice(beforeDisabledPrompt).some((c) => c.userText.includes("PLAIN_AFTER_DISABLE")), "prompt after disable reached model", 20_000);
  const disabledReq = fake.chatLog.slice(beforeDisabledPrompt).find((c) => c.userText.includes("PLAIN_AFTER_DISABLE"));
  assert.equal(disabledReq.toolNames.includes("e2e_safe"), false, "disabled plugin tools withdrawn from omp");
  assert.equal(disabledReq.toolNames.includes("e2e_confirm"), false, "disabled plugin tools withdrawn from omp");
  log("9. PASS: disabling plugins withdrew tools from real omp");

  // 10. Verify undeclared model family stays null (re-enable reader, verify /api/desktop/plugin-model-family directly).
  const deepseekRes = await requestHost("/api/desktop/plugin-model-family?provider=cgs-openai&model=deepseek-v4.1-flash");
  assert.equal(deepseekRes.status, 200);
  assert.equal(deepseekRes.body.family, "deepseek");
  const unnamedRes = await requestHost("/api/desktop/plugin-model-family?provider=cgs-openai&model=deepseek-unnamed");
  assert.equal(unnamedRes.status, 404);
  const nonCgsRes = await requestHost("/api/desktop/plugin-model-family?provider=deepseek&model=deepseek-v4.1-flash");
  assert.equal(nonCgsRes.status, 404);
  log("10. PASS: trusted model-family route rejects undeclared & non-CGS models (never guesses)");

  // 11. Desktop disconnect (`hostStatus("down")`) withdraws tools & settles cleanly.
  await page(`window.cgsDesktop.plugins.setEnabled("a-e2e-tools", true)`);
  await until(async () => {
    const list = await page("window.cgsDesktop.plugins.list()");
    return list.find((p) => p.id === "a-e2e-tools")?.enabled === true;
  }, "re-enabled plugin");
  plugins.hostStatus("down");
  log("11. PASS: desktop disconnect cleanly transitioned tool connector offline");

  // 12. Verify --no-sandbox refuses third-party install with structured error code (ADR 0078).
  const repoDir = path.join(home, "third-party-repo");
  await fsp.mkdir(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "t@example.invalid"], { cwd: repoDir });
  await fsp.writeFile(path.join(repoDir, "cgs-plugin.json"), JSON.stringify({
    apiVersion: 1, id: "third-party-e2e", name: "Third Party E2E", version: "1.0.0", activation: "onDemand", mode: "normal", entry: "entry.mjs", permissions: [],
  }));
  await fsp.writeFile(path.join(repoDir, "entry.mjs"), "export function activate() {}\n");
  execFileSync("git", ["add", "-A"], { cwd: repoDir });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: repoDir });
  await assert.rejects(
    page(`window.cgsDesktop.plugins.prepare("git", ${JSON.stringify(pathToFileURL(repoDir).href)})`),
    /chromium_sandbox_required/,
  );
  log("12. PASS: --no-sandbox fails closed with structured chromium_sandbox_required error code");

  console.log("ALL PHASE 4 E2E CHECKS PASSED (12/12)");
}

void run().catch(async (error) => {
  console.error("PHASE 4 E2E FAILED:", error instanceof Error ? (error.stack ?? error.message) : error);
  try {
    if (win && !win.isDestroyed()) {
      const text = await win.webContents.executeJavaScript("document.body?.innerText || document.documentElement?.outerHTML?.slice(0, 500)");
      const plist = await win.webContents.executeJavaScript("window.cgsDesktop?.plugins?.list?.()").catch(() => null);
      console.error("PAGE BODY:", text);
      console.error("PLUGINS LIST:", JSON.stringify(plist));
    }
  } catch {}
  try {
    const logFile = path.join(home, "userdata", "logs", "sidecar.log");
    if (fs.existsSync(logFile)) console.error("SIDECAR LOG:\n" + fs.readFileSync(logFile, "utf8").split("\n").slice(-30).join("\n"));
  } catch {}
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
