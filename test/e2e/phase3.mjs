// Phase 3 end-to-end verification in real Electron + Xvfb + real sidecar + daemon + patched omp (ADR 0065-0073):
// 1. ADR 0107: GET /api/capabilities returns the model's policy, and Settings toggles Smart Compact.
// 2. ADR 0065: Warm standby pool + onTiming push event (`warm: true`) claimed on the second tab in the same workspace.
// 3. ADR 0066: Multi-tab switching, incognito `--no-session` (zero session file, destroyed on close), and window tear-off.
// 4. ADR 0069: Session right-click ContextMenu -> Archive -> ArchivePanel restore.
// 5. ADR 0073: Third-party custom provider saved locally via Settings -> Models without exposing raw apiKey.
//
// Usage:
//   bun run build:desktop
//   E2E_OMP_CLI=/path/to/omp/cli.js xvfb-run -a electron test/e2e/phase3.mjs --no-sandbox
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, protocol, screen } from "electron";
import { APP_URL, handleAppRequests, registerAppScheme } from "../../desktop/app-protocol.mjs";
import { shutdownLocalHost, startLocalHost } from "../../desktop/host-ipc.mjs";
import { createTabWindows } from "../../desktop/tab-windows.mjs";
import { registerWorkspaceIpc } from "../../desktop/workspace.mjs";
import { startFakeCgs } from "./fake-cgs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const bun = process.env.E2E_BUN?.trim() || "/mnt/workspace/dev/bun/bin/bun";
const ompCli = process.env.E2E_OMP_CLI?.trim() || "/mnt/workspace/cgscli/.build/omp/packages/coding-agent/dist/cli.js";
const sidecarPath = process.env.E2E_SIDECAR?.trim() || "/mnt/workspace/cgscli/packages/connect/src/desktop/sidecar.ts";
const extensionPath = process.env.E2E_EXTENSION?.trim() || "/mnt/workspace/cgscli/plugin/omp-extension/index.ts";
const distRoot = path.join(root, "dist");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-phase3-home-"));
const agentDir = path.join(home, ".cgs", "agent");
const daemonDir = path.join(home, "daemon");
const repo = path.join(home, "repo");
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
registerAppScheme(protocol);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
const log = (...args) => console.log(`[phase3 +${((Date.now() - started) / 1000).toFixed(1)}s]`, ...args);
const results = [];
let fake;
let fakeGateway;
let win;
let tabWindows;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitFor(check, timeout, label) {
  const begin = Date.now();
  let last;
  while (Date.now() - begin < timeout) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out after ${timeout}ms: ${label}${last ? ` (${last instanceof Error ? last.message : last})` : ""}`);
}

async function runItem(number, title, fn) {
  try {
    await fn();
    results.push({ number, title, ok: true });
    log(`PASS ${number}. ${title}`);
  } catch (error) {
    results.push({ number, title, ok: false, error });
    log(`FAIL ${number}. ${title}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    if (number === 1) throw error;
  }
}

const sel = (selector) => JSON.stringify(selector);
const page = (expression, target = win) => target.webContents.executeJavaScript(expression, true);
const waitPage = (expression, timeout, label, target = win) => waitFor(() => page(expression, target), timeout, label);
const bodyText = (target = win) => page("document.body.innerText", target);

async function click(selector, target = win) {
  const ok = await page(`(() => { const el = document.querySelector(${sel(selector)}); if (!el) return false; el.click(); return true; })()`, target);
  if (!ok) throw new Error(`no element for ${selector}`);
}

async function clickByText(selector, source, target = win) {
  const ok = await page(`(() => { const re = new RegExp(${JSON.stringify(source)}); const el = [...document.querySelectorAll(${sel(selector)})].find((node) => re.test(node.textContent || "")); if (!el) return false; el.click(); return true; })()`, target);
  if (!ok) throw new Error(`no ${selector} matching ${source}`);
}

async function typeInto(selector, text, target = win) {
  const ok = await page(`(() => {
    const el = document.querySelector(${sel(selector)});
    if (!el) return false;
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(text)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.focus();
    return true;
  })()`, target);
  if (!ok) throw new Error(`no input for ${selector}`);
}

async function press(selector, key, target = win) {
  const ok = await page(`(() => {
    const el = document.querySelector(${sel(selector)});
    if (!el) return false;
    el.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
    return true;
  })()`, target);
  if (!ok) throw new Error(`no element for ${selector}`);
}
async function hostRequest(pathname, body) {
  return page(`new Promise((resolve, reject) => {
    const id = "p3-" + Math.random().toString(36).slice(2);
    const off = window.cgsDesktop.host.onMessage((m) => {
      if (m.type === "res" && m.id === id) { off(); clearTimeout(timer); resolve({ status: m.status, body: m.body }); }
    });
    const timer = setTimeout(() => { off(); reject(new Error("timeout")); }, 15000);
    const message = { type: "req", id, path: ${JSON.stringify(pathname)} };
    ${body === undefined ? "" : `message.body = ${JSON.stringify(body)};`}
    if (!window.cgsDesktop.host.send(message)) { off(); clearTimeout(timer); reject(new Error("link_not_ready")); }
  })`);
}

function createWindow() {
  const browser = new BrowserWindow({
    width: 1360,
    height: 880,
    show: true,
    frame: false,
    webPreferences: {
      preload: path.join(root, "desktop", "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      additionalArguments: ["--cgs-system-locale=en"],
    },
  });
  tabWindows.register(browser);
  browser.webContents.on("console-message", (_event, level, message) => {
    if (level >= 2) console.error(`renderer: ${message}`);
  });
  browser.webContents.setWindowOpenHandler(({ url }) => {
    void fetch(url).catch(() => {});
    return { action: "deny" };
  });
  void browser.loadURL(APP_URL);
  return browser;
}

function listSessionFiles() {
  const base = path.join(agentDir, "sessions");
  const found = [];
  const stack = [base];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith(".jsonl")) found.push(full);
    }
  }
  return found;
}

function findProcesses({ cmdNeedle, envNeedle, ppid }) {
  const found = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
      if (cmdNeedle && !cmd.includes(cmdNeedle)) continue;
      if (ppid !== undefined) {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        if (parent !== ppid) continue;
      }
      if (envNeedle) {
        const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
        if (!environ.includes(envNeedle)) continue;
      }
      found.push({ pid, cmd });
    } catch { /* gone */ }
  }
  return found;
}

let sessionPath;

app.whenReady().then(async () => {
  let code = 0;
  try {
    if (!fs.existsSync(path.join(distRoot, "index.html"))) throw new Error(`missing ${distRoot}/index.html: run \`bun run build:desktop\` first`);
    fake = await startFakeCgs();
    fakeGateway = spawn(bun, [path.join(here, "fake-gateway.ts"), fake.url], { stdio: ["ignore", "pipe", "inherit"] });
    const lines = createInterface({ input: fakeGateway.stdout });
    try {
      process.env.CGS_BASE_URL = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("test gateway did not start")), 5000);
        lines.once("line", (url) => { clearTimeout(timer); resolve(new URL(url).origin); });
        fakeGateway.once("error", (error) => { clearTimeout(timer); reject(error); });
        lines.once("close", () => { clearTimeout(timer); reject(new Error("test gateway exited")); });
      });
    } finally {
      lines.close();
    }

    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), "# phase3 repo\n");
    execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", "init", "-q"], { cwd: repo, env: process.env });
    execFileSync("git", ["add", "-A"], { cwd: repo, env: process.env });
    execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", "commit", "-q", "-m", "init"], { cwd: repo, env: process.env });

    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "config.yml"),
      `# seeded for phase3 e2e\nextensions:\n  - ${JSON.stringify(extensionPath)}\nmodelRoles:\n  default: ${JSON.stringify(fake.defaultSelector)}\n`,
    );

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
    registerWorkspaceIpc(ipcMain);

    handleAppRequests({ protocol, root: distRoot });
    startLocalHost({ env: process.env });
    tabWindows = createTabWindows({ ipcMain, screen, createWindow });
    tabWindows.registerIpc();
    win = createWindow();

    await runItem(1, "login, /api/capabilities cloud policy (ADR 0107), and Smart Compact setting", async () => {
      await waitPage(`document.querySelector('[data-host-state="signed-out"]') !== null`, 30000, "login gate");
      await click(".login-btn.primary");
      await waitPage(`document.querySelector('#sidebar') !== null`, 40000, "main UI after login");
      await page(`window.__e2eTimings = []; window.__e2eTimingOff = window.cgsDesktop.host.onEvent((name, data) => { if (name === "timing") window.__e2eTimings.push(data); }); true`);

      const cap = await hostRequest("/api/capabilities?model=qwen3-coder");
      assert(cap.status === 200 && cap.body?.capability?.auto_compact?.threshold_percent === 85, `unexpected capability: ${JSON.stringify(cap)}`);

      await waitPage(`document.querySelector('#side-user .gear') !== null`, 15000, "settings gear");
      await click("#side-user .gear");
      await waitPage(`document.querySelector('#settings') !== null`, 10000, "settings open");
      await clickByText("#settings-nav .set-nav-item", "Intelligence|智能");
      await waitPage(`document.querySelector('#settings-main .sw') !== null`, 10000, "intelligence switches");
      assert((await page(`document.querySelector('#settings-main .sw')?.getAttribute("aria-checked")`)) === "true", "Smart Compact did not default on");
      await click("#settings-main .sw");
      assert((await page(`localStorage.getItem("cgs.smartCompact")`)) === "false", "Smart Compact toggle did not persist");
      await click(".set-back");
      await waitPage(`document.querySelector('#settings') === null`, 10000, "settings closed");
    });

    // 2. Warm standby pool + onTiming push event + second tab claims standby (ADR 0065)
    await runItem(2, "warm standby pool, onTiming push event, and second tab claims standby (ADR 0065)", async () => {
      const firstRunPicker = await page(`document.querySelector('.ws-first input') !== null`);
      const wsInput = firstRunPicker ? ".ws-first input" : "#ws-dialog input";
      if (!firstRunPicker) {
        await click("#new-ws");
        await waitPage(`document.querySelector('#ws-dialog input') !== null`, 10000, "workspace dialog");
      }
      await typeInto(wsInput, repo);
      await waitFor(async () => (await page(`document.querySelector('#ws-list')?.innerText`))?.includes(path.basename(repo)), 10000, "workspace suggestion");
      await press(wsInput, "Enter");
      await waitPage(`document.querySelector('#ws-dialog') === null && document.querySelector('.ws-first') === null && document.querySelector('.main-pane textarea') !== null`, 15000, "composer ready");
      await waitFor(async () => (await hostRequest("/api/children")).body?.children?.some((c) => c.cwd === repo), 30000, "first child ready");

      await typeInto(".main-pane textarea", "Describe the workspace in one short line.");
      await waitPage(`document.querySelector('#send') && !document.querySelector('#send').disabled`, 10000, "send enabled");
      await click("#send");
      await waitFor(async () => (await bodyText()).includes("FAKE-REPLY-ONE"), 30000, "first reply");
      await waitPage(`document.querySelector('.tab-view[data-active] #composer .ring[data-s="done"]') && document.querySelector('.tab-view[data-active] #send[data-mode="send"]')`, 20000, "first turn settled");
      await waitFor(() => listSessionFiles().length === 1, 15000, "first session file written");
      sessionPath = listSessionFiles()[0];

      // Wait for the background warm standby child for `repo` to finish `stateReady` and emit `timing` via onTiming.
      const warmSample = await waitFor(
        async () => (await page("window.__e2eTimings")).filter((t) => t.warm === true && t.cwd === repo).at(-1),
        25000,
        "warm standby timing push",
      );
      log(`warm standby ready via onTiming: ${JSON.stringify(warmSample)} (all=${JSON.stringify(await page("window.__e2eTimings"))})`);

      // Click the `+` new tab button: claims the warm standby!
      const beforeChildren = new Set((await hostRequest("/api/children")).body.children.map((c) => c.id));
      await click(".tab-new");
      await waitPage(`document.querySelectorAll('[data-tab-id]').length === 2`, 10000, "two tabs open");
      const secondChild = await waitFor(
        async () => (await hostRequest("/api/children")).body.children.find((c) => !beforeChildren.has(c.id)),
        15000,
        "second tab child",
      );
      const claimedTiming = await hostRequest(`/api/children/${secondChild.id}/timing`);
      log(`claimed child timing: ${JSON.stringify(claimedTiming)}`);
      assert(secondChild.id === warmSample.id, `expected second tab to claim warm child ${warmSample.id}, got ${secondChild.id}`);
      assert(claimedTiming.status === 200 && claimedTiming.body?.warm === true, `expected warm timing on claimed child: ${JSON.stringify(claimedTiming)}`);
    });

    // 3. Incognito `--no-session` + multi-tab + Chrome tear-off window (ADR 0066)
    await runItem(3, "incognito (--no-session, zero file, destroyed on close) and tab tear-off (ADR 0066)", async () => {
      const filesBefore = listSessionFiles().length;
      await click("#new-incognito");
      await waitPage(`document.querySelectorAll('[data-tab-id]').length === 3`, 10000, "incognito tab created");
      const incogChild = await waitFor(
        async () => (await hostRequest("/api/children")).body.children.find((c) => c.incognito === true),
        25000,
        "incognito child running",
      );
      await typeInto(".tab-view[data-active='true'] .main-pane textarea", "Describe the workspace in one short line.");
      await waitPage(`document.querySelector('.tab-view[data-active="true"] #send:not(:disabled)') !== null`, 10000, "incognito send enabled");
      await click(`.tab-view[data-active="true"] #send`);
      await waitFor(async () => (await page(`document.querySelector('.tab-view[data-active="true"]')?.innerText ?? ''`)).includes("FAKE-REPLY-ONE"), 30000, "incognito reply");
      await waitPage(`document.querySelector('.tab-view[data-active] #composer .ring[data-s="done"]') && document.querySelector('.tab-view[data-active] #send[data-mode="send"]')`, 20000, "incognito turn settled");
      assert(listSessionFiles().length === filesBefore, "incognito wrote a session file");
      const chromeLayout = await page(`(() => {
        const topbars = document.querySelectorAll('#topbar');
        const tabs = [...document.querySelectorAll('#topbar .tab')];
        const lastTab = tabs.at(-1)?.getBoundingClientRect();
        const tabNew = document.querySelector('#topbar .tab-new')?.getBoundingClientRect();
        const winCtrls = document.querySelector('#topbar .win-controls')?.getBoundingClientRect();
        const newWs = document.querySelector('#new-ws')?.getBoundingClientRect();
        const archive = document.querySelector('#open-archive')?.getBoundingClientRect();
        const incog = document.querySelector('#new-incognito')?.getBoundingClientRect();
        return {
          topbars: topbars.length,
          unified: topbars[0]?.classList.contains('tab-bar'),
          tabHeight: lastTab?.height ?? 0,
          newRightOfLastTab: !!lastTab && !!tabNew && tabNew.left >= lastTab.right - 1,
          gapBeforeControls: !!tabNew && !!winCtrls && tabNew.right < winCtrls.left - 40,
          triadCompressed: !!newWs && !!archive && !!incog && newWs.width > archive.width * 2 && Math.round(archive.width) === 36 && Math.round(incog.width) === 36,
        };
      })()`);
      assert(
        chromeLayout.topbars === 1 && chromeLayout.unified && chromeLayout.newRightOfLastTab && chromeLayout.gapBeforeControls && chromeLayout.triadCompressed,
        `unexpected chrome tab layout: ${JSON.stringify(chromeLayout)}`,
      );
      const chromeShot = await win.webContents.capturePage();
      fs.writeFileSync("/tmp/phase3-chrome-tabs.png", chromeShot.toPNG());
      log(`chrome layout verified: ${JSON.stringify(chromeLayout)}`);
      // Close the incognito tab -> process is destroyed immediately without touching sessions/.
      await click(`[data-tab-id].tab[data-active="true"] .tab-x`);
      await waitPage(`document.querySelectorAll('[data-tab-id]').length === 2`, 10000, "incognito tab closed");
      await waitFor(
        async () => !(await hostRequest("/api/children")).body.children.some((c) => c.id === incogChild.id),
        10000,
        "incognito child destroyed on close",
      );
      assert(listSessionFiles().length === filesBefore, "closing incognito left unexpected files");

      // Tear off tab 1 (holding `sessionPath`) into its own BrowserWindow via TabContextMenu.
      await page(`document.querySelectorAll('[data-tab-id]')[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 20 }))`);
      await waitPage(`document.querySelector('[role="menu"]') !== null`, 5000, "tab context menu");
      await clickByText('[role="menu"] [role="menuitem"]', "separate window|独立窗口");
      await waitFor(() => BrowserWindow.getAllWindows().length === 2, 10000, "torn-off window created");
      await waitPage(`document.querySelectorAll('[data-tab-id]').length === 1`, 10000, "original window has 1 tab left");
      const secondWin = BrowserWindow.getAllWindows().find((w) => w.id !== win.id);
      await waitPage(`document.querySelectorAll('[data-tab-id]').length === 1`, 15000, "torn-off window mounted tab", secondWin);
      secondWin.close();
      await waitFor(() => BrowserWindow.getAllWindows().length === 1, 10000, "torn-off window closed");
      await waitFor(
        async () => !(await hostRequest("/api/children")).body.children.some((c) => c.sessionPath === sessionPath),
        15000,
        "closed session child released after desktopReleaseMs",
      );
    });

    // 4. Session ContextMenu -> Archive -> ArchivePanel restore (ADR 0069)
    await runItem(4, "sidebar session context menu -> archive -> ArchivePanel restore (ADR 0069)", async () => {
      await waitPage(`document.querySelector('#sidebar .sess') !== null`, 15000, "sidebar session row");
      await page(`document.querySelector('#sidebar .sess').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 160 }))`);
      await waitPage(`document.querySelector('[role="menu"]') !== null`, 5000, "session context menu");
      await clickByText('[role="menu"] [role="menuitem"]', "^(Archive|归档)$");
      await waitFor(
        async () => !(await hostRequest("/api/sessions")).body.workspaces.some((w) => w.sessions.some((s) => s.path === sessionPath)),
        15000,
        "session removed from /api/sessions",
      );
      await waitPage(`document.querySelectorAll('#sidebar .sess').length === 0`, 10000, "sidebar hid archived session");

      await click("#open-archive");
      await waitPage(`document.querySelector('.archive-panel') !== null`, 10000, "archive panel open");
      await waitPage(`document.querySelector('.archive-row') !== null`, 10000, "archived row visible");
      await click(".archive-restore");
      await waitFor(
        async () => (await hostRequest("/api/sessions")).body.workspaces.some((w) => w.sessions.some((s) => s.path === sessionPath)),
        15000,
        "session restored to /api/sessions",
      );
      await click(".archive-close");
      await waitPage(`document.querySelector('.archive-panel') === null`, 10000, "archive panel closed");
      await waitPage(`document.querySelectorAll('#sidebar .sess').length >= 1`, 10000, "restored session back in sidebar");
    });

    // 5. Third-party custom provider local save + zero credential leak (ADR 0073)
    await runItem(5, "third-party custom provider saved locally without exposing apiKey (ADR 0073)", async () => {
      const secret = "sk-e2e-third-party-99";
      await waitPage(`document.querySelector('#side-user .gear') !== null`, 15000, "settings gear");
      await click("#side-user .gear");
      await waitPage(`document.querySelector('#settings') !== null`, 10000, "settings open");
      await clickByText("#settings-nav .set-nav-item", "Models|模型");
      await waitPage(`document.querySelector('.providers-custom') !== null`, 15000, "providers panel loaded");
      const providerUi = await page(`(() => {
        const choices = document.querySelectorAll('.providers-choice');
        const pagination = document.querySelector('.providers-pagination')?.innerText ?? '';
        const search = document.querySelector('.providers-search input[type="search"]');
        const imgs = document.querySelectorAll('.providers-choice img').length;
        return { count: choices.length, pagination, hasSearch: !!search, imgs };
      })()`);
      assert(
        providerUi.hasSearch && providerUi.count > 0 && providerUi.count <= 5 && /1\s*\/\s*\d+/.test(providerUi.pagination) && providerUi.imgs >= 3,
        `unexpected providers UI: ${JSON.stringify(providerUi)}`,
      );
      const provShot = await win.webContents.capturePage();
      fs.writeFileSync("/tmp/phase3-providers.png", provShot.toPNG());
      log(`providers UI verified: ${JSON.stringify(providerUi)}`);
      await clickByText(".providers-custom button", "Add provider|添加供应商");
      await waitPage(`document.querySelector('#providers-add:not([hidden])') !== null`, 10000, "custom provider form");
      await typeInto('#providers-add input[aria-label="Provider ID"], #providers-add input[aria-label="供应商 ID"]', "e2e-custom");
      await typeInto('#providers-add input[type="url"]', "http://127.0.0.1:9/v1");
      await typeInto('#providers-add input[placeholder="model-id"]', "test-model");
      await typeInto('#providers-add input[type="password"]', secret);
      await click('#providers-add button[type="submit"]');
      await waitFor(
        async () => (await page(`document.querySelector('.providers-custom')?.innerText ?? ''`)).includes("e2e-custom"),
        15000,
        "custom provider rendered in list",
      );
      const customText = await page(`document.querySelector('.providers-custom')?.innerText ?? ''`);
      assert(!customText.includes(secret), "raw API key rendered in DOM");
      const modelsYml = fs.readFileSync(path.join(agentDir, "models.yml"), "utf8");
      assert(modelsYml.includes("e2e-custom") && modelsYml.includes(secret), "custom provider was not written to local models.yml");
      const acct = JSON.stringify(await hostRequest("/api/account"));
      assert(!acct.includes(secret), "third-party apiKey leaked into /api/account snapshot");
      await click(".set-back");
      await waitPage(`document.querySelector('#settings') === null`, 10000, "settings closed");
    });
  } catch (error) {
    code = 1;
    log(`FATAL ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  } finally {
    const failed = results.filter((r) => !r.ok);
    if (failed.length) code = 1;
    log("==== phase3 summary ====");
    for (const r of results) log(`${r.ok ? "PASS" : "FAIL"} ${r.number}. ${r.title}${r.ok ? "" : `: ${r.error}`}`);
    log(`${results.filter((r) => r.ok).length}/${results.length} items passed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    for (const proc of findProcesses({ cmdNeedle: "__cgs_worker_module", ppid: process.pid })) { try { process.kill(proc.pid, "SIGKILL"); } catch {} }
    for (const proc of findProcesses({ cmdNeedle: "--mode rpc-ui", envNeedle: `PI_CODING_AGENT_DIR=${agentDir}` })) { try { process.kill(proc.pid, "SIGKILL"); } catch {} }
    for (const proc of findProcesses({ envNeedle: `CGS_DAEMON_DIR=${daemonDir}` })) { try { process.kill(proc.pid, "SIGKILL"); } catch {} }
    await shutdownLocalHost().catch(() => {});
    fakeGateway?.kill();
    await fake?.close().catch(() => {});
    app.exit(code);
  }
});
