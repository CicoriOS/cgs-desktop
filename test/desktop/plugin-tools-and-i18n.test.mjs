// Unit tests for desktop plugin tool connector, structured error codes, redaction, and zh/en i18n.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { resolveBun } from "../../desktop/platform.mjs";
import { createDesktopPluginActivity } from "../../desktop/plugins/activity.mjs";
import { createPluginCapabilities } from "../../desktop/plugins/capabilities.mjs";
import { startDesktopPlugins } from "../../desktop/plugins/desktop.mjs";
import { encodePluginError, pluginError, toPluginError } from "../../desktop/plugins/errors.mjs";
import { formatPluginMessage, pluginMessages } from "../../desktop/plugins/i18n.mjs";
import { parseGitSource } from "../../desktop/plugins/installer.mjs";
import { redactContentSummary } from "../../desktop/plugins/redact.mjs";
import { validateOverlayCss } from "../../desktop/plugins/surfaces.mjs";
import { createPluginToolConnector } from "../../desktop/plugins/tool-connector.mjs";
import { formatPluginError, pluginText } from "../../src/desktop/plugins-i18n";

const tempDirs = [];
function tempDir(prefix) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function until(check, label, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("plugin i18n and structured error codes", () => {
  test("every error code translates into distinct zh and en strings with parameters", () => {
    const zhCodes = Object.keys(pluginText.zh.errors).sort();
    const enCodes = Object.keys(pluginText.en.errors).sort();
    expect(zhCodes).toEqual(enCodes);
    for (const code of enCodes) {
      expect(pluginText.zh.errors[code].length).toBeGreaterThan(0);
      expect(pluginText.en.errors[code].length).toBeGreaterThan(0);
      expect(pluginText.zh.errors[code]).not.toEqual(pluginText.en.errors[code]);
    }
    const encoded = encodePluginError(pluginError("permission_required", { permission: "session:content" }));
    expect(formatPluginError("zh", new Error(`Error invoking remote method: Error: ${encoded}`))).toContain("session:content");
    expect(formatPluginError("zh", new Error(encoded))).toContain("缺少必需权限");
    expect(formatPluginError("en", new Error(encoded))).toContain("Missing required permission: session:content");
    expect(formatPluginError("zh", toPluginError(pluginError("bubblewrap_required")))).toContain("Bubblewrap");
    expect(formatPluginError("en", toPluginError(pluginError("sandbox_unsupported_platform")))).toContain("platform");
    expect(formatPluginError("en", toPluginError(pluginError("sandbox_probe_failed")))).toContain("Installation and execution are blocked");
    expect(pluginText.zh.sandboxReview).toContain("sandbox-exec");
    expect(pluginText.en.sandboxReview).toContain("AppContainer on Windows");
  });

  test("native dialog messages cover zh and en including sensitive path reasons and permissions", () => {
    const zh = pluginMessages("zh-CN");
    const en = pluginMessages("en-US");
    expect(formatPluginMessage(zh.runTool, { name: '"pet_say"' })).toBe('允许运行 "pet_say"？');
    expect(formatPluginMessage(en.runTool, { name: '"pet_say"' })).toBe('Run "pet_say"?');
    expect(Object.keys(zh.permissions).sort()).toEqual(Object.keys(en.permissions).sort());
    expect(Object.keys(zh.sensitivePathReasons).sort()).toEqual(Object.keys(en.sensitivePathReasons).sort());
    expect(zh.requestedPermissions).toContain("经验证的系统沙箱");
    expect(en.requestedPermissions).toContain("verified system sandbox");
  });
});

describe("session:content redaction and main activity controller", () => {
  test("redactContentSummary strips code, tokens, secrets, URLs, emails, paths, and truncates to 160 chars", () => {
    const raw = [
      "Please check my token cgc_secret1234567890 and Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
      "password=supersecret email user@example.com url https://secret.example.com/a?k=1",
      "file /home/alice/.ssh/id_ed25519 and C:\\Users\\alice\\key.pem",
      "```js\nconst apiKey = 'sk-1234567890abcdef';\n```",
      "inline `rm -rf /tmp/x` and 192.168.1.8 phone 13800138000",
    ].join(" ");
    const redacted = redactContentSummary(raw);
    expect(redacted.length).toBeLessThanOrEqual(160);
    for (const leaked of ["cgc_secret", "eyJhbGci", "supersecret", "user@example.com", "secret.example.com", "/home/alice", "C:\\Users", "sk-12345", "rm -rf", "192.168.1.8", "13800138000"]) {
      expect(redacted).not.toContain(leaked);
    }
    expect(redactContentSummary("你好世界 ".repeat(80)).length).toBeLessThanOrEqual(160);
    expect(redactContentSummary("你好世界 ".repeat(80)).endsWith("…")).toBe(true);
  });

  test("main activity resolves trusted model family, enforces content consent, and persists cross-process dedup", async () => {
    const stateDir = tempDir("cgs-act-test-");
    const published = [];
    const mainWin = { id: 10, webContents: { id: 101 } };
    const surfaces = {
      activeMain: () => mainWin,
      mainForClient: (id) => (id === 101 ? mainWin : undefined),
      mainSnapshot: () => ({ activeWindowId: 10, windows: [] }),
    };
    let allowContent = false;
    const families = new Map([["cgs-openai\0deepseek-v4.1-flash", "deepseek"]]);
    const act1 = createDesktopPluginActivity({
      surfaces,
      stateDir,
      publish: (event, data) => published.push({ event, data }),
      hasContentPermission: () => allowContent,
      resolveModelFamily: async ({ provider, id }) => families.get(`${provider}\0${id}`) ?? null,
    });

    const baseSnap = {
      tabId: "t1", childId: "child-1", sessionId: "sess-1", incognito: false, connection: "ready", ring: "idle",
      activeTools: [], model: { provider: "cgs-openai", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1" },
    };
    act1.report(101, { kind: "activity", value: baseSnap });
    await until(() => published.filter((p) => p.event === "session:activity").at(-1)?.data?.model?.family === "deepseek", "model family resolution");
    expect(published.filter((p) => p.event === "session:activity").at(-1)?.data.model).toEqual({
      provider: "cgs-openai", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1", family: "deepseek",
    });

    // Unauthorized session:content is dropped by main process.
    act1.report(101, { kind: "signal", value: { kind: "content", tabId: "t1", childId: "child-1", id: "msg:child-1:msg-1", role: "user", summary: "hello world" } });
    expect(published.some((p) => p.event === "session:content")).toBe(false);

    // Authorized session:content is re-redacted and emitted once.
    allowContent = true;
    act1.report(101, { kind: "signal", value: { kind: "content", tabId: "t1", childId: "child-1", id: "msg:child-1:msg-1", role: "user", summary: "hello sk-secret1234567890 world" } });
    act1.report(101, { kind: "signal", value: { kind: "message", tabId: "t1", childId: "child-1", id: "msg:child-1:msg-1", role: "user" } });
    const contentEvent = published.find((p) => p.event === "session:content");
    expect(contentEvent?.data).toMatchObject({ id: "msg:child-1:msg-1", role: "user", sessionId: "sess-1" });
    expect(contentEvent?.data.summary).not.toContain("sk-secret");
    await act1.flush();

    // Simulated Electron restart (new activity instance reading the same stateDir): same stable ID is NOT double-emitted!
    const published2 = [];
    const act2 = createDesktopPluginActivity({
      surfaces,
      stateDir,
      publish: (event, data) => published2.push({ event, data }),
      hasContentPermission: () => true,
      resolveModelFamily: async () => null,
    });
    act2.report(101, { kind: "activity", value: baseSnap });
    act2.report(101, { kind: "signal", value: { kind: "message", tabId: "t1", childId: "child-1", id: "msg:child-1:msg-1", role: "user" } });
    act2.report(101, { kind: "signal", value: { kind: "content", tabId: "t1", childId: "child-1", id: "msg:child-1:msg-1", role: "user", summary: "hello world" } });
    expect(published2.filter((p) => p.event === "session:message")).toHaveLength(0);
    expect(published2.filter((p) => p.event === "session:content")).toHaveLength(0);

    // New omp child resuming the same session gets a fresh stable ID -> counted once!
    act2.report(101, { kind: "activity", value: { ...baseSnap, childId: "child-2" } });
    act2.report(101, { kind: "signal", value: { kind: "message", tabId: "t1", childId: "child-2", id: "msg:child-2:msg-1", role: "user" } });
    expect(published2.filter((p) => p.event === "session:message")).toHaveLength(1);
    await act2.flush();
  });
});

describe("plugin tool connector", () => {
  test("the built-in picker can register and revoke its capability without exposing a model tool", async () => {
    const registrations = [];
    const connector = createPluginToolConnector({
      async request(route, body) {
        registrations.push([route, body]);
        return { status: 200, body: { accepted: [] } };
      },
      onProblems() {},
    });
    connector.setOnline(true);
    await connector.setDesktopAuto(true);
    await connector.setDesktopAuto(false);
    expect(registrations).toEqual([
      ["/api/desktop/plugin-tools/catalog", { desktopAuto: true, tools: [] }],
      ["/api/desktop/plugin-tools/catalog", { desktopAuto: false, tools: [] }],
    ]);
  });

  test("handles 503 retry, /check authorization, confirm deny/approve, 413 fallback, cancel, and offline abort", async () => {
    const requests = [];
    const problemsLog = [];
    const invoked = [];
    const cancelled = [];
    let catalogStatus = 503;
    let checkStatus = 200;
    const nextQueue = [];
    let confirmAnswer = true;
    let invokeFn = async (_pluginId, name, _callId, args) => ({ status: "ok", value: { name, args } });

    const connector = createPluginToolConnector({
      async request(routePath, body) {
        requests.push({ routePath, body });
        if (routePath.endsWith("/catalog")) {
          if (catalogStatus !== 200) return { status: catalogStatus, body: { error: "not_configured" } };
          return {
            status: 200,
            body: {
              accepted: body.tools.map((t) => t.name).filter((n) => n !== "bash"),
              rejected: body.tools.filter((t) => t.name === "bash").map((t) => ({ name: t.name, reason: "builtin" })),
              injected: [],
            },
          };
        }
        if (routePath.endsWith("/next")) {
          const events = nextQueue.splice(0);
          return { status: 200, body: { events } };
        }
        if (routePath.endsWith("/check")) {
          return { status: checkStatus, body: checkStatus === 200 ? { valid: true } : { error: "stale_call" } };
        }
        if (routePath.endsWith("/result")) {
          if (body.result?.value === "TOO_BIG") return { status: 413, body: { error: "result_too_large" } };
          return { status: 200, body: { status: "completed" } };
        }
        return { status: 404 };
      },
      async invoke(pluginId, name, callId, args) {
        invoked.push({ pluginId, name, callId, args });
        return invokeFn(pluginId, name, callId, args);
      },
      async cancel(pluginId, callId) {
        cancelled.push({ pluginId, callId });
      },
      async confirm() {
        return confirmAnswer;
      },
      onProblems(map) {
        problemsLog.push(new Map(map));
      },
    });

    connector.setTools("p1", [
      { name: "tool_safe", description: "safe", parameters: { type: "object" }, risk: "safe" },
      { name: "tool_confirm", description: "confirm", parameters: { type: "object" }, risk: "confirm" },
      { name: "bash", description: "conflict", parameters: { type: "object" }, risk: "safe" },
    ]);
    connector.setOnline(true);
    await until(() => requests.some((r) => r.routePath.endsWith("/catalog")), "initial 503 catalog attempt");
    // 503 must NOT falsely mark tools as unsupported!
    expect(problemsLog).toHaveLength(0);

    // Once configured (200), resync registers accepted tools and reports builtin rejection.
    catalogStatus = 200;
    connector.resync();
    await until(() => problemsLog.length > 0, "catalog 200 problem report");
    expect(problemsLog.at(-1)?.get("p1")).toEqual({ name: "bash", code: "builtin" });

    // /check returns 409 -> handler MUST NOT execute!
    checkStatus = 409;
    nextQueue.push({ kind: "call", callId: "c-stale", childId: "ch1", name: "tool_safe", args: {} });
    await until(() => requests.some((r) => r.routePath.endsWith("/check") && r.body.callId === "c-stale"), "stale check");
    expect(invoked).toHaveLength(0);

    // Confirm denied -> handler MUST NOT execute, error result sent.
    checkStatus = 200;
    confirmAnswer = false;
    nextQueue.push({ kind: "call", callId: "c-deny", childId: "ch1", name: "tool_confirm", args: {} });
    await until(() => requests.some((r) => r.routePath.endsWith("/result") && r.body.callId === "c-deny"), "confirm deny result");
    expect(invoked).toHaveLength(0);
    expect(requests.find((r) => r.routePath.endsWith("/result") && r.body.callId === "c-deny")?.body.result.status).toBe("error");

    // 413 oversized fallback -> submits bounded error result.

    confirmAnswer = true;
    invokeFn = async () => ({ status: "ok", value: "TOO_BIG" });
    nextQueue.push({ kind: "call", callId: "c-big", childId: "ch1", name: "tool_confirm", args: { a: 1 } });
    await until(() => requests.filter((r) => r.routePath.endsWith("/result") && r.body.callId === "c-big").length === 2, "413 fallback result");
    assert.equal(invoked.length, 1);
    const bigResults = requests.filter((r) => r.routePath.endsWith("/result") && r.body.callId === "c-big");
    expect(bigResults[1].body.result.status).toBe("error");

    // Offline aborts running call and invokes cancel().
    invokeFn = () => new Promise(() => {});
    nextQueue.push({ kind: "call", callId: "c-hang", childId: "ch1", name: "tool_safe", args: {} });
    await until(() => invoked.some((entry) => entry.callId === "c-hang"), "hanging call started");
    connector.setOnline(false);
    await until(() => cancelled.some((entry) => entry.callId === "c-hang"), "offline cancel");
    expect(cancelled).toContainEqual({ pluginId: "p1", callId: "c-hang" });
  });
});
describe("startDesktopPlugins native confirmation dialogs follow app locale", () => {
  test("confirmInstall and confirmUninstall follow switched app locale (zh/en), not system locale", async () => {
    const bun = resolveBun();
    assert.ok(bun, "Bun is required");
    const root = tempDir("cgs-native-dlg-");
    const stateDir = path.join(root, "state");
    const repo = path.join(root, "repo");
    await fs.mkdir(repo, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: gitEnv });
    await fs.writeFile(path.join(repo, "cgs-plugin.json"), JSON.stringify({
      apiVersion: 1, id: "dlg-fixture", name: "Dialog Fixture", version: "1.0.0",
      activation: "onDemand", mode: "normal", entry: "entry.mjs",
      permissions: ["fs:read", "network"],
      fsReadScopes: ["${CGS_HOME}/plugin-data"],
      network: ["api.example.invalid"],
    }));
    await fs.writeFile(path.join(repo, "entry.mjs"), "export function activate() {}\n");
    execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv });
    execFileSync("git", ["commit", "-qm", "v1"], { cwd: repo, env: gitEnv });

    const handlers = new Map();
    const listeners = new Map();
    const ipcMain = {
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
      on: (ch, fn) => listeners.set(ch, fn),
      removeListener: (ch) => listeners.delete(ch),
    };
    const dialogs = [];
    let nextResponse = 0;
    const pageUrl = "cgs://app/index.html";
    const mainFrame = { url: pageUrl };
    const contents = Object.assign(new EventEmitter(), {
      id: 42,
      mainFrame,
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      getURL: () => pageUrl,
      send: () => {},
    });
    const win = Object.assign(new EventEmitter(), {
      id: 7,
      webContents: contents,
      isDestroyed: () => false,
      isFocused: () => true,
      isVisible: () => true,
      isMinimized: () => false,
      getBounds: () => ({ x: 0, y: 0, width: 1000, height: 700 }),
    });
    const fakeApp = {
      getPreferredSystemLanguages: () => ["en-US"],
      getLocale: () => "en-US",
      commandLine: { hasSwitch: () => false },
    };
    const fakeSession = {
      defaultSession: { protocol: { handle: () => {}, unhandle: () => {} } },
      fromPartition: () => ({ protocol: { handle: () => {}, unhandle: () => {} } }),
    };
    const plugins = startDesktopPlugins({
      app: fakeApp,
      BrowserWindow: { fromWebContents: (sender) => (sender === contents ? win : null) },
      dialog: {
        async showMessageBox(_w, opts) {
          dialogs.push(opts);
          return { response: nextResponse, checkboxChecked: false };
        },
      },
      ipcMain,
      session: fakeSession,
      screen: { on: () => {}, removeListener: () => {}, getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) },
      runtimeDir: path.resolve("desktop/plugins"),
      bundledDir: path.join(stateDir, "empty-bundled"),
      stateDir,
      resolveBun: () => bun,
      fetch: async () => new Response(null, { status: 404 }),
      pageUrl,
    });
    plugins.attach(win);
    const invoke = (m, ...args) => handlers.get(`cgs:desktop-plugins:${m}`)({ sender: contents, senderFrame: mainFrame }, ...args);
    const telemetry = (payload) => listeners.get("cgs:desktop-plugins:telemetry")({ sender: contents, senderFrame: mainFrame }, payload);
    try {
      // Switch app language to Simplified Chinese while OS locale is en-US!
      telemetry({ kind: "locale", value: "zh" });
      const review = await invoke("prepare", "git", pathToFileURL(repo).href);
      expect(review.id).toBe("dlg-fixture");
      // Cancel install in Chinese -> nothing installed.
      nextResponse = 0;
      expect(await invoke("commit")).toBeNull();
      expect(dialogs[0].message).toContain("安装");
      expect(dialogs[0].buttons).toEqual(["取消", "安装"]);
      expect(dialogs[0].detail).toContain("经验证的系统沙箱");
      expect(dialogs[0].detail).toContain("请求的宿主代理权限：");
      expect(dialogs[0].detail).toContain("只读目录白名单：");
      expect(dialogs[0].detail).toContain("CGS 数据目录");
      expect(await invoke("list")).toEqual([]);

      // Switch app language to English -> approve install!
      telemetry({ kind: "locale", value: "en" });
      await invoke("prepare", "git", pathToFileURL(repo).href);
      nextResponse = 1;
      const installed = await invoke("commit");
      expect(installed).toHaveLength(1);
      expect(dialogs[1].message).toContain("Install");
      expect(dialogs[1].buttons).toEqual(["Cancel", "Install"]);
      expect(dialogs[1].detail).toContain("verified system sandbox");
      expect(dialogs[1].detail).toContain("Requested broker permissions:");
      expect(dialogs[1].detail).toContain("CGS data directory");

      // Switch back to Chinese -> uninstall confirm dialog is in Chinese!
      telemetry({ kind: "locale", value: "zh" });
      nextResponse = 1;
      const afterUninstall = await invoke("uninstall", "dlg-fixture");
      expect(afterUninstall).toEqual([]);
      expect(dialogs[2].message).toContain("卸载");
      expect(dialogs[2].buttons).toEqual(["取消", "卸载"]);
      expect(dialogs[2].detail).toContain("插件数据会保留。");
    } finally {
      await plugins.shutdown();
    }
  });
});

describe("security and robustness audit regressions", () => {
  test("parseGitSource rejects SSH option injection and SCP path traversal", () => {
    for (const bad of [
      "git@-oProxyCommand=id:org/repo.git",
      "git@github.com:-oProxyCommand=id",
      "git@github.com:org/../escape.git",
      "ssh://-oProxyCommand=id@github.com/org/repo.git",
      "ssh://-evilhost/org/repo.git",
    ]) {
      expect(() => parseGitSource(bad)).toThrow();
    }
    expect(parseGitSource("git@github.com:CicoriOS/plugin.git").kind).toBe("ssh");
  });

  test("validateOverlayCss rejects CSS image-set/src/cross-fade/element bypasses", () => {
    for (const css of [
      'body { background-image: image-set("https://evil.example/a.png" 1x); }',
      'body { background-image: -webkit-image-set("https://evil.example/a.png" 1x); }',
      'body { background-image: src("https://evil.example/a.png"); }',
      'body { background-image: cross-fade(50% red, blue); }',
      'body { background: element(#secret); }',
    ]) {
      expect(() => validateOverlayCss(css, "overlay-a")).toThrow(/overlay_css_rejected|Disallowed CSS/);
    }
    expect(validateOverlayCss(':root { --a: 1; } body { background: url("cgs-plugin://overlay-a/bg.png"); }', "overlay-a")).toContain("--a: 1");
  });

  test("capabilities parse negative wallet balance (-¥12.50), reject null fetch options and non-file SQLite targets", async () => {
    const dir = tempDir("cgs-cap-audit-");
    const cap = createPluginCapabilities({
      requestHost: async () => ({ status: 200, body: { balance: "-¥12.50" } }),
      fetch: async () => new Response("ok", { status: 200 }),
      resolveBun: () => resolveBun(),
      runtimeDir: path.resolve("desktop/plugins"),
    });
    expect(await cap({ permissions: ["account:balance"] }, "account.balance", [])).toEqual({
      balance: -12.5, level: null, currency: "CNY",
    });
    await expect(cap({ permissions: ["network"], network: ["api.example.com"] }, "network.fetch", ["https://api.example.com/x", null])).rejects.toThrow(/Invalid plugin HTTP/);
    await expect(cap({ permissions: ["network"], network: ["api.example.com"] }, "network.fetch", ["https://api.example.com/x", { headers: { cookie: "a=b" } }])).rejects.toThrow(/header is not allowed/);
    await expect(cap({ permissions: ["fs:read"], fsReadScopes: [dir] }, "fs.sqlite", [dir, "SELECT 1"])).rejects.toThrow(/SQLite database file/);
  });

  test("tool-connector tolerates malformed worker tool declarations and malformed tool replies without crashing", async () => {
    const results = [];
    const nextQueue = [{ kind: "call", callId: "c-bad-reply", childId: "ch1", name: "ok_tool", args: {} }];
    const connector = createPluginToolConnector({
      async request(routePath, body) {
        if (routePath.endsWith("/catalog")) return { status: 200, body: { accepted: body.tools.map((t) => t.name), rejected: [], injected: [] } };
        if (routePath.endsWith("/next")) return { status: 200, body: { events: nextQueue.splice(0) } };
        if (routePath.endsWith("/check")) return { status: 200, body: { valid: true } };
        if (routePath.endsWith("/result")) {
          results.push(body);
          return { status: 200, body: { status: "completed" } };
        }
        return { status: 404 };
      },
      invoke: async () => ({ status: "bogus_status" }),
      cancel: async () => {},
      confirm: async () => true,
      onProblems: () => {},
    });
    connector.setTools("malicious", [null, 42, { name: "", risk: "safe" }, { name: "ok_tool", description: "ok", parameters: { type: "object" }, risk: "safe" }]);
    connector.setOnline(true);
    await until(() => results.some((r) => r.callId === "c-bad-reply"), "normalized invalid tool response");
    expect(results[0].result).toEqual({ status: "error", message: "Invalid plugin tool response" });
    connector.setOnline(false);
  });
});

describe("Plugin SDK multi-locale i18n (BCP-47 matching + English fallback)", () => {
  test("the packaged Auto plugin follows locale, revokes selection and stays disabled after restart", async () => {
    const { createPluginRuntime } = await import("../../desktop/plugins/runtime.mjs");
    const options = {
      runtimeDir: path.resolve("desktop/plugins"),
      stateDir: tempDir("cgs-auto-plugin-"),
      resolveBun,
      initialLocale: "zh-CN",
    };
    const runtime = createPluginRuntime(options);
    const enabled = (list) => list.some((p) => p.desktopAuto && p.enabled && !p.error);
    try {
      await runtime.start();
      expect(enabled(await runtime.list())).toBe(true);
      const [zh] = await runtime.open("desktop-auto", 1);
      const translated = Promise.withResolvers();
      const off = runtime.subscribeSettings((id, schema) => {
        if (id === "desktop-auto" && schema[0].title !== zh.title) translated.resolve(schema[0]);
      });
      runtime.setLocale("en-US");
      const en = await translated.promise;
      off();
      expect(en.controls[0].items[0].description).not.toBe(zh.controls[0].items[0].description);
      await runtime.close("desktop-auto", 1);
      expect(enabled(await runtime.setEnabled("desktop-auto", false))).toBe(false);
    } finally {
      await runtime.shutdown();
    }
    const restarted = createPluginRuntime(options);
    try {
      await restarted.start();
      expect(enabled(await restarted.list())).toBe(false);
      expect(enabled(await restarted.setEnabled("desktop-auto", true))).toBe(true);
    } finally {
      await restarted.shutdown();
    }
  });

  test("supports plugin-adapted locales beyond client languages (e.g. ja-JP -> ja) and falls back to English", async () => {
    const { normalizeLocale, pickLocalized, translateMessages, localizeManifestMeta } = await import("../../desktop/plugins/locale.mjs");
    const { localizePluginMeta } = await import("../../src/desktop/plugins-i18n.ts");
    expect(normalizeLocale("ja_JP")).toBe("ja-JP");
    expect(normalizeLocale("zh_hant_tw")).toBe("zh-Hant-TW");
    expect(normalizeLocale("bad locale!")).toBe("en");

    const messages = {
      en: { greet: "Hello, {name}!", onlyEn: "English fallback" },
      ja: { greet: "こんにちは、{name}さん！" },
      "zh-CN": { greet: "你好，{name}！" },
    };
    // Japanese hits `ja` via `ja-JP` prefix even though CGS Desktop itself has no Japanese UI!
    expect(translateMessages(messages, "greet", { name: "KLP" }, "ja-JP")).toBe("こんにちは、KLPさん！");
    // Missing key in `ja` falls back per-key to English!
    expect(translateMessages(messages, "onlyEn", {}, "ja-JP")).toBe("English fallback");
    // Unadapted language `fr-FR` falls back cleanly to English!
    expect(translateMessages(messages, "greet", { name: "KLP" }, "fr-FR")).toBe("Hello, KLP!");
    // Regional zh-CN hits exact `zh-CN`!
    expect(translateMessages(messages, "greet", { name: "KLP" }, "zh-CN")).toBe("你好，KLP！");
    // `pickLocalized` matches ja-JP -> ja and fr-FR -> en!
    expect(pickLocalized({ en: "EN", ja: "JA" }, "ja-JP")).toBe("JA");
    expect(pickLocalized({ en: "EN", ja: "JA" }, "fr-FR")).toBe("EN");

    const manifestMeta = {
      name: "Whale Musume",
      description: "English default",
      i18n: {
        en: { name: "Whale Musume", description: "Desktop pet" },
        zh: { name: "鲸鱼娘桌宠", description: "桌面宠物" },
        ja: { name: "クジラ娘", description: "デスクトップマスコット" },
      },
    };
    expect(localizeManifestMeta(manifestMeta, "ja-JP")).toEqual({ name: "クジラ娘", description: "デスクトップマスコット" });
    expect(localizeManifestMeta(manifestMeta, "zh-CN")).toEqual({ name: "鲸鱼娘桌宠", description: "桌面宠物" });
    expect(localizeManifestMeta(manifestMeta, "de-DE")).toEqual({ name: "Whale Musume", description: "Desktop pet" });
    expect(localizePluginMeta(manifestMeta, "ja-JP")).toEqual({ name: "クジラ娘", description: "デスクトップマスコット" });
    expect(localizePluginMeta(manifestMeta, "ko-KR")).toEqual({ name: "Whale Musume", description: "Desktop pet" });
  });

  test("runtime delivers initial BCP-47 locale and live ctx.i18n.onChange updates to active plugins", async () => {
    const { createPluginRuntime } = await import("../../desktop/plugins/runtime.mjs");
    const bun = resolveBun();
    const dir = tempDir("cgs-i18n-rt-");
    const bundledDir = path.join(dir, "bundled");
    const pluginDir = path.join(bundledDir, "i18n-fixture");
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, "cgs-plugin.json"), JSON.stringify({
      apiVersion: 1, id: "i18n-fixture", name: "I18n Fixture", version: "1.0.0",
      description: "Default description",
      i18n: {
        en: { name: "I18n Fixture", description: "English desc" },
        ja: { name: "多言語テスト", description: "日本語の説明" },
      },
      entry: "index.mjs", activation: "onStartup", permissions: [],
    }));
    await fs.writeFile(path.join(pluginDir, "index.mjs"), `
      const dict = {
        en: { title: "Hello {who}", fallbackOnly: "EN-ONLY" },
        ja: { title: "こんにちは {who}" },
        zh: { title: "你好 {who}" },
      };
      export async function activate(ctx) {
        const t = ctx.i18n.createTranslator(dict);
        const record = () => ctx.storage.set("seen", [
          ...(ctx.storage.get("seen") ?? []),
          { locale: ctx.i18n.locale, title: t("title", { who: "World" }), fb: t("fallbackOnly") },
        ]);
        await record();
        ctx.i18n.onChange(async () => { await record(); });
      }
    `);
    const runtime = createPluginRuntime({
      runtimeDir: path.resolve("desktop/plugins"),
      bundledDir,
      stateDir: path.join(dir, "state"),
      resolveBun: () => bun,
      initialLocale: "ja-JP",
    });
    try {
      await runtime.start();
      const list = await runtime.list();
      expect(list[0].i18n?.ja?.name).toBe("多言語テスト");
      runtime.setLocale("fr-FR");
      runtime.setLocale("zh-CN");
      const kvFile = path.join(dir, "state", "plugin-data", "i18n-fixture", "kv.json");
      let seen;
      await until(async () => {
        try {
          const entries = Object.fromEntries(JSON.parse(await fs.readFile(kvFile, "utf8")));
          if (entries.seen?.length >= 3) { seen = entries.seen; return true; }
        } catch { /* waiting */ }
        return false;
      }, "all 3 locale transitions recorded");
      expect(seen).toEqual([
        { locale: "ja-JP", title: "こんにちは World", fb: "EN-ONLY" },
        { locale: "fr-FR", title: "Hello World", fb: "EN-ONLY" },
        { locale: "zh-CN", title: "你好 World", fb: "EN-ONLY" },
      ]);
    } finally {
      await runtime.shutdown();
    }
  });
});
