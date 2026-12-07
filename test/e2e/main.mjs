// End-to-end run of CGS Desktop as a real desktop agent (ADR 0046/0047, cgsconnect/local-channel.md): the Electron main
// process from desktop/, the real sidecar (`cgs __cgs_worker_module` from a patched omp source tree), the shared daemon
// unit, a real `omp --mode rpc-ui` child and a fake CGS server (test/e2e/fake-cgs.mjs). Every numbered check of the task
// is one `runItem`; screenshots go to /tmp/e2e-*.png and the summary is printed at the end.
//
// Usage:
//   bun run build:desktop
//   xvfb-run -a electron test/e2e/main.mjs --no-sandbox          (or: bun run e2e:desktop)
//
// Isolation: HOME, XDG_*, PI_* and CGS_DAEMON_DIR are fresh temp dirs; the real ~/.cgs is never touched. The sidecar is
// the CGS_SIDECAR override (patched omp + the cgscli sidecar). The omp children need the CGS extension, which the release
// launcher seeds into <agentDir>/config.yml; this driver writes the same two entries before the sidecar starts. Override
// the paths with E2E_BUN / E2E_OMP_CLI / E2E_SIDECAR / E2E_EXTENSION.
// E2E_STARTUP_ONLY=1 runs login, first prompt and the local-channel benchmark. On Windows, use this mode and provide
// absolute paths through the four overrides, with a patched omp bundle at E2E_OMP_CLI and Git on PATH.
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
const defaultOmpCli = fs.existsSync("/tmp/p19/packages/coding-agent/src/cli.ts")
  ? "/tmp/p19/packages/coding-agent/src/cli.ts"
  : path.resolve(root, "../cgscli/.build/omp/packages/coding-agent/src/cli.ts");
const ompCli = process.env.E2E_OMP_CLI?.trim() || defaultOmpCli;
const sidecarPath = process.env.E2E_SIDECAR?.trim() || "/mnt/workspace/cgscli/packages/connect/src/desktop/sidecar.ts";
const extensionPath = process.env.E2E_EXTENSION?.trim() || "/mnt/workspace/cgscli/plugin/omp-extension/index.ts";
const distRoot = path.join(root, "dist");
const liveBase = process.env.E2E_LIVE_BASE_URL?.trim();
const liveModel = process.env.E2E_LIVE_MODEL?.trim();
const startupOnly = process.env.E2E_STARTUP_ONLY === "1";
const windows = process.platform === "win32";

// ---- isolation (before Electron, the sidecar or the daemon look at any path) -----------------------------------------
const home = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-e2e-home-"));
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
if (windows) Object.assign(process.env, {
  USERPROFILE: home,
  APPDATA: path.join(home, "Roaming"),
  LOCALAPPDATA: path.join(home, "Local"),
});
app.disableHardwareAcceleration();
if (liveBase) app.commandLine.appendSwitch("unsafely-treat-insecure-origin-as-secure", new URL(liveBase).origin);
app.setPath("userData", path.join(home, "userdata"));
registerAppScheme(protocol);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
const log = (...args) => console.log(`[e2e +${((Date.now() - started) / 1000).toFixed(1)}s]`, ...args);
const results = [];
const screenshots = [];
let fake;
let fakeGateway;
let second;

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
    if (number === 1 || number === 2) throw error;
  }
}

// ---- the page --------------------------------------------------------------------------------------------------------
let win;
// The multi-window tab registry (ADR 0066 §5): the window shell asks `cgs:tabs:initial` before it renders anything.
let tabWindows;

const shotDir = process.env.E2E_SHOTS_DIR?.trim() || os.tmpdir();

async function shot(name) {
  fs.mkdirSync(shotDir, { recursive: true });
  const file = path.join(shotDir, `e2e-${name}.png`);
  const image = await win.webContents.capturePage();
  fs.writeFileSync(file, image.toPNG());
  screenshots.push(file);
  log(`screenshot ${file}`);
  return file;
}

const page = (expression) => win.webContents.executeJavaScript(expression);
const sel = (selector) => JSON.stringify(selector);
const waitPage = (expression, timeout, label) => waitFor(() => page(expression), timeout, label ?? expression);
const bodyText = () => page("document.body.innerText");

async function click(selector) {
  const clicked = await page(`(() => { const el = document.querySelector(${sel(selector)}); if (!el) return false; el.click(); return true; })()`);
  if (!clicked) throw new Error(`no element for ${selector}`);
}

/** Clicks the first element matching the selector whose text matches the regex (for i18n labels). */
async function clickByText(selector, source) {
  const clicked = await page(`(() => {
    const re = new RegExp(${JSON.stringify(source)});
    const el = [...document.querySelectorAll(${sel(selector)})].find((node) => re.test(node.textContent || ""));
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`no ${selector} matching ${source}`);
}

/** React's value tracker ignores a plain assignment; the native setter plus an input event is a real edit. */
async function typeInto(selector, text) {
  const planted = await page(`(() => {
    const el = document.querySelector(${sel(selector)});
    if (!el) return false;
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(text)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.focus();
    return true;
  })()`);
  if (!planted) throw new Error(`no input for ${selector}`);
}

async function press(selector, key) {
  const pressed = await page(`(() => {
    const el = document.querySelector(${sel(selector)});
    if (!el) return false;
    el.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
    return true;
  })()`);
  if (!pressed) throw new Error(`no element for ${selector}`);
}

const hostCall = (method, params) =>
  page(`window.cgsDesktop.host.call(${JSON.stringify(method)}${params === undefined ? "" : `, ${JSON.stringify(params)}`})`);

/** One raw mux host request from the window (GET, or POST when a body is given). */
async function hostRequest(pathname, body) {
  return page(`new Promise((resolve, reject) => {
    const id = "e2e-" + Math.random().toString(36).slice(2);
    const off = window.cgsDesktop.host.onMessage((m) => {
      if (m.type === "res" && m.id === id) { off(); clearTimeout(timer); resolve({ status: m.status, body: m.body }); }
    });
    const timer = setTimeout(() => { off(); reject(new Error("timeout")); }, 15000);
    const message = { type: "req", id, path: ${JSON.stringify(pathname)} };
    ${body === undefined ? "" : `message.body = ${JSON.stringify(body)};`}
    if (!window.cgsDesktop.host.send(message)) { off(); clearTimeout(timer); reject(new Error("link_not_ready")); }
  })`);
}

/** Sends one RPC frame on a child stream and resolves the response with the same id (null after the timeout). */
async function sendFrame(childId, frame, timeout = 8000) {
  return page(`new Promise((resolve) => {
    const cid = ${JSON.stringify(childId)};
    const wanted = ${JSON.stringify(frame.id)};
    const text = ${JSON.stringify(JSON.stringify(frame))};
    const off = window.cgsDesktop.host.onMessage((m) => {
      if (m.type !== "frame" || m.cid !== cid) return;
      let f; try { f = JSON.parse(m.text); } catch { return; }
      if (f.type === "response" && f.id === wanted) { off(); clearTimeout(timer); resolve(f); }
    });
    const timer = setTimeout(() => { off(); resolve(null); }, ${timeout});
    if (!window.cgsDesktop.host.send({ type: "frame", cid, text })) { off(); clearTimeout(timer); resolve(null); }
  })`);
}

/** Collects `cgs_control` frames the window receives, for the control item's evidence. */
async function watchControlFrames() {
  await page(`window.__e2eControls = []; window.__e2eControlsOff = window.cgsDesktop.host.onMessage((m) => {
    if (m.type !== "frame") return;
    try { const f = JSON.parse(m.text); if (f.type === "cgs_control") window.__e2eControls.push(f); } catch {}
  }); true`);
}
const controlFrames = () => page("window.__e2eControls ?? []");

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
  browser.webContents.on("did-fail-load", (_event, code, description) => console.error(`load failed: ${code} ${description}`));
  // The login gate calls window.open on the verification URL. A real browser would show the approval page; the fake
  // server approves on that GET, so fetching it here *is* the user's browser step.
  browser.webContents.setWindowOpenHandler(({ url }) => {
    if (liveBase) {
      if (new URL(url).origin !== new URL(liveBase).origin) return { action: "deny" };
      loginBrowser = new BrowserWindow({ width: 850, height: 760, webPreferences: { sandbox: true } });
      void loginBrowser.loadURL(url).catch((error) => log(`test login load: ${error.code}`));
      return { action: "deny" };
    }
    void (async () => {
      try {
        const response = await fetch(url);
        log(`login: opened ${new URL(url).pathname} -> HTTP ${response.status}`);
      } catch (error) {
        log(`login: opening the verification URL failed: ${error instanceof Error ? error.message : error}`);
      }
    })();
    return { action: "deny" };
  });
  browser.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== new URL(APP_URL).origin) event.preventDefault();
  });
  void browser.loadURL(APP_URL);
  return browser;
}

// ---- processes -------------------------------------------------------------------------------------------------------
/** Every live process whose command line and environment match. Bounded to /proc, and the needles are unique to this run. */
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
        let environ = "";
        try {
          environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
        } catch {
          continue;
        }
        if (!environ.includes(envNeedle)) continue;
      }
      found.push({ pid, cmd });
    } catch {
      /* gone between readdir and read */
    }
  }
  return found;
}

function killPid(pid, signal = "SIGKILL") {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** The omp children of our daemon unit: `--mode rpc-ui` with this run's agent dir in the environment. */
const rpcChildren = () => findProcesses({ cmdNeedle: "--mode rpc-ui", envNeedle: `PI_CODING_AGENT_DIR=${agentDir}` });

/**
 * A second local channel on the same unit (local-channel.md sections 3-4): another real sidecar process, spoken to over
 * the same JSONL stdio protocol the Electron main process uses. It opens the same child and takes control through the
 * Host route; this is the "tiny script speaking the local channel protocol" the control check needs, with the protocol's
 * real implementation on both sides.
 */
class SecondClient {
  constructor() {
    this.lines = [];
    this.waits = new Set();
    this.stderr = "";
    this.buffer = "";
    this.child = spawn(bun, [ompCli, "__cgs_worker_module", sidecarPath], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      for (let i = this.buffer.indexOf("\n"); i >= 0; i = this.buffer.indexOf("\n")) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        if (!line.trim()) continue;
        try {
          this.lines.push(JSON.parse(line));
        } catch {
          /* not a protocol line */
        }
        for (const waiter of [...this.waits]) waiter();
      }
    });
    this.child.stderr.on("data", (chunk) => (this.stderr += chunk));
    this.exited = new Promise((resolve) => this.child.once("close", resolve));
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async waitFor(predicate, timeout, label) {
    const begin = Date.now();
    while (Date.now() - begin < timeout) {
      const hit = this.lines.find(predicate);
      if (hit) return hit;
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waits.delete(done);
          resolve();
        };
        const timer = setTimeout(done, 50);
        this.waits.add(done);
      });
    }
    throw new Error(`second client: timed out waiting for ${label}; lines: ${this.lines.map((m) => m.type).join(",")}; stderr: ${this.stderr.slice(-400)}`);
  }

  async controlState(wanted, timeout, label) {
    return this.waitFor(
      (m) => {
        if (m.type !== "frame" || m.cid !== "second") return false;
        try {
          const f = JSON.parse(m.text);
          return f.type === "cgs_control" && f.you === wanted;
        } catch {
          return false;
        }
      },
      timeout,
      label,
    );
  }

  async shutdown() {
    try {
      this.send({ type: "shutdown" });
      this.child.stdin.end();
    } catch {
      /* already gone */
    }
    const gone = await Promise.race([this.exited, sleep(8000).then(() => "timeout")]);
    if (gone === "timeout") killPid(this.child.pid);
    await this.exited.catch(() => {});
  }
}

// ---- fixtures --------------------------------------------------------------------------------------------------------
function makeRepo() {
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# e2e workspace\n\nA temporary git repository.\n");
  fs.writeFileSync(path.join(repo, "src.txt"), "first line\n");
  const git = (...args) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", ...args], { cwd: repo, env: process.env });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
}

/** The first `.jsonl` under <agentDir>/sessions with `needle` in an assistant message. */
function findSession(prompt, needle) {
  const base = path.join(agentDir, "sessions");
  const stack = [base];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith(".jsonl")) {
        try {
          const contents = fs.readFileSync(full, "utf8");
          if (contents.includes(prompt) && contents.split("\n").some((line) => {
            if (!line || (needle && !line.includes(needle))) return false;
            const message = JSON.parse(line).message;
            const matches = (value) => value?.trim() && (!needle || value.includes(needle));
            return message?.role === "assistant" && (typeof message.content === "string"
              ? matches(message.content) : message.content?.some((part) => part.type === "text" && matches(part.text)));
          })) return full;
        } catch {
          /* ignore */
        }
      }
    }
  }
  return undefined;
}

function seedAgentDir() {
  fs.mkdirSync(agentDir, { recursive: true });
  // The omp children load the CGS extension and initial model from the agent dir's config.
  fs.writeFileSync(
    path.join(agentDir, "config.yml"),
    `# seeded for the e2e run\nextensions:\n  - ${JSON.stringify(extensionPath)}\nmodelRoles:\n  default: ${JSON.stringify(liveBase ? liveModel : fake.defaultSelector)}\n`,
  );
  if (liveBase) {
    const [provider, modelId] = liveModel.split("/");
    // Limit the reservation in this isolated profile. The deployed catalog and billing policy stay unchanged.
    fs.writeFileSync(path.join(agentDir, "models.yml"), JSON.stringify({
      providers: { [provider]: { modelOverrides: { [modelId]: { maxTokens: 2048 } } } },
    }));
  }
}

// ---- items -----------------------------------------------------------------------------------------------------------
let childId;
let sessionPath;
let loginBrowser;

async function liveLogin() {
  await runItem(1, "browser approval against the actual test server and desktop bootstrap", async () => {
    await waitPage(`document.querySelector('[data-host-state="signed-out"]') !== null`, 15000, "login gate");
    await click(".login-btn.primary");
    await waitFor(() => loginBrowser, 8000, "test authorization window");
    const web = loginBrowser.webContents;
    const run = (source) => web.executeJavaScript(source);
    const has = (selector, label) => waitFor(() => run(`!!document.querySelector(${sel(selector)})`), 12000, label);
    const enter = async (selector, text) => {
      await run(`document.querySelector(${sel(selector)}).focus()`);
      web.insertText(text);
    };
    await has("#login-email", "test account email field");
    await enter("#login-email", process.env.E2E_LIVE_EMAIL);
    await has("form:has(#login-email) button:enabled", "send code enabled");
    await run(`document.querySelector('form:has(#login-email) button').click()`);
    await has('input[autocomplete="one-time-code"]', "test account code field");
    await enter('input[autocomplete="one-time-code"]', process.env.E2E_LIVE_OTP);
    await waitFor(() => run(`(() => {
      const button = [...document.querySelectorAll("button:enabled")].find((el) =>
        /^(Authorize & Connect|授权并连接设备)$/i.test(el.innerText.trim()));
      if (!button) return false;
      button.click();
      return true;
    })()`), 12000, "test device authorization button");
    await waitPage(`document.querySelector('#sidebar') !== null`, 20000, "main UI after real OAuth");
    loginBrowser.close();
    assert((await hostCall("state")).phase === "ready", "sidecar is not ready");
    assert((await hostRequest("/api/children")).status === 200, "daemon host is not configured");
    await shot("live-account");
  });
}

async function item1() {
  await runItem(1, "signed-out start, browser login through the gate, account footer and configured unit", async () => {
    await waitPage(`document.querySelector('[data-host-state="signed-out"]') !== null`, 30000, "login gate");
    await shot("01-login-gate");
    const state = await hostCall("state");
    assert(state.phase === "signed-out", `sidecar state is ${state.phase}, expected signed-out`);
    assert((await bodyText()).includes("CGS Desktop"), "the gate does not show the shell brand");

    await click(".login-btn.primary");
    await waitFor(
      async () => (await page(`document.querySelector('.login-btn.primary.compact') !== null`)) || (await page(`document.querySelector('#sidebar') !== null`)),
      20000,
      "waiting screen or main UI",
    );
    if (await page(`document.querySelector('.login-btn.primary.compact') !== null`)) await shot("02-login-waiting");
    await waitFor(() => fake.state.device.opened, 20000, "the page opened the verification URL");
    await waitPage(`document.querySelector('#sidebar') !== null`, 40000, "main UI after login");
    assert(fake.state.device.approved, "the OAuth flow never reached approved");
    assert(fake.state.device.openedAt > 0 && fake.state.device.approvedAt >= fake.state.device.openedAt, "approval did not follow the opened URL");
    assert(fake.state.device.tokenExchanges >= 1, "the sidecar never exchanged the OAuth token");
    log(`login: approved, ${fake.state.device.tokenExchanges} token exchange(s)`);

    await waitPage(`document.querySelector('#usage .usage-badge')?.textContent === "CGS"`, 30000, "account badge CGS");
    const account = await page(`({
      badge: document.querySelector('#usage .usage-badge')?.textContent,
      balance: document.querySelector('#usage .usage-balance .usage-value')?.textContent,
      user: document.querySelector('#account .name, #account-name, .account-name')?.textContent ?? ""
    })`);
    log(`account footer: ${JSON.stringify(account)}`);
    assert(account.balance === "$199.99", `balance is ${account.balance}, expected $199.99 from /cgi/client/account`);
    const snapshot = await hostCall("account.snapshot");
    assert(snapshot?.displayName === "alice" && snapshot?.balance === "$199.99", "unexpected account snapshot");
    const hostAccount = await hostRequest("/api/account");
    assert(hostAccount.status === 200 && hostAccount.body?.displayName === "alice", "unexpected host account response");
    const accountPayload = JSON.stringify(hostAccount.body);
    const desktopPayload = JSON.stringify(snapshot);
    for (const token of [fake.account.accessToken, fake.account.refreshToken]) {
      assert(!desktopPayload.includes(token), "device credential leaked into the desktop worker snapshot");
      assert(!accountPayload.includes(token), "device credential leaked into the host account endpoint");
    }
    assert((await hostCall("state")).phase === "ready", "the sidecar is not ready after login");

    // The unit is configured: its host answers, and its account poller asked the fake server for bootstrap and account.
    const children = await hostRequest("/api/children");
    assert(children.status === 200, `/api/children answered ${children.status}`);
    await waitFor(() => fake.requests.includes("GET /cgi/client/bootstrap") && fake.requests.includes("GET /cgi/client/account"), 15000, "unit account polls");
    await shot("03-main-account");
  });
}

async function item2() {
  await runItem(2, "workspace via the UI, new conversation, streamed model reply, sidebar ring, session file", async () => {
    const firstRunPicker = await page(`document.querySelector('.ws-first input') !== null`);
    const wsInput = firstRunPicker ? ".ws-first input" : "#ws-dialog input";
    if (!firstRunPicker) {
      await click("#new-ws");
      await waitPage(`document.querySelector('#ws-dialog input') !== null`, 10000, "workspace dialog");
    }
    await typeInto(wsInput, repo);
    // The suggestion list is computed from the React state, so it is the proof the state (not just the DOM) moved before
    // Enter; it lists the directory itself once the typed path exists (`store.complete` only suggests directories).
    await waitFor(async () => ((await page(`document.querySelector(${JSON.stringify(wsInput)})?.value`)) === repo && (await page(`document.querySelector('#ws-list')?.innerText`))?.includes(path.basename(repo))), 10000, "dialog suggests the typed directory");
    await press(wsInput, "Enter");
    await waitPage(`document.querySelector('#ws-dialog') === null && document.querySelector('.ws-first') === null && document.querySelector('.main-pane textarea') !== null`, 15000, "workspace selected and composer ready");
    try {
      await waitFor(async () => {
        const response = await hostRequest("/api/children");
        return response.body?.children?.some((child) => child.cwd === repo);
      }, 30000, "child in the temporary workspace");
    } catch (error) {
      log(`no child yet; page text: ${JSON.stringify((await bodyText()).slice(-600))}`);
      const children = await hostRequest("/api/children").catch((failure) => ({ error: String(failure) }));
      log(`/api/children: ${JSON.stringify(children)}`);
      throw error;
    }
    if (fake) log(`workspace: request log now ${JSON.stringify(fake.requests.filter((r) => r.includes("/api/")))}`);

    const reply = liveBase ? undefined : "FAKE-REPLY-ONE The temporary workspace is ready.";
    const prompt = liveBase
      ? "Without using tools, start your answer with HARBOR-TABLE and write a numbered list of 30 fictional harbor names. Then end with the line HARBOR-TABLE end of report."
      : "Describe the workspace in one short line.";
    if (liveBase) {
      const response = await hostRequest("/api/children");
      const id = response.body.children.find((child) => child.cwd === repo).id;
      const [provider, modelId] = liveModel.split("/");
      const selected = await sendFrame(id, { type: "set_model", id: "e2e-model", provider, modelId });
      assert(selected?.success, `could not select live inference model: ${JSON.stringify(selected)}`);
    }
    await typeInto(".main-pane textarea", prompt);
    await waitPage(`document.querySelector('#send') && !document.querySelector('#send').disabled`, 10000, "send enabled");
    await click("#send");
    // The composer ring shows Aqua during text output and stays white after the run settles (ADR 0087).
    await waitPage(`document.querySelector('[data-s="work"]') !== null`, 15000, "work ring");
    // Streamed, not one blob: the reply text is visible while the run is still going.
    const assistantRendered = `[...document.querySelectorAll('.transcript .msg.asst .body > div > .md')].some(
      el => ${liveBase ? "el.innerText.trim().length > 0" : 'el.innerText.includes("FAKE-REPLY-ONE")'})`;
    try {
      const observed = await waitPage(`(() => {
        if ((${assistantRendered}) && document.querySelector('.main-pane [data-s="work"]')) return { streaming: true };
        const error = document.querySelector('.transcript .errline');
        return error?.innerText ? { error: error.innerText } : null;
      })()`, liveBase ? 35000 : 20000, "streamed assistant reply");
      assert(observed.streaming, `inference failed: ${observed.error}`);
    } catch (error) {
      if (liveBase) {
        log(`live transcript: ${(await page(`document.querySelector('.transcript')?.innerText ?? ""`)).slice(-500)}`);
        await shot("live-stream-failed");
      }
      throw error;
    }
    const ringWhere = await page(`({
      sidebar: !!document.querySelector('.sess.active [data-s="work"]'),
      composer: !!document.querySelector('.main-pane [data-s="work"]'),
    })`);
    log(`ring during stream: ${JSON.stringify(ringWhere)}`);
    assert(ringWhere.sidebar && ringWhere.composer, "the reply appeared without the work rings; it may not have streamed");
    await shot("04-prompt-work");
    await waitPage(`document.querySelector('.tab-view[data-active] #composer .ring[data-s="done"]') && document.querySelector('.tab-view[data-active] #send[data-mode="send"]')`, 60000, "session settled with a white ring");
    await shot("05-prompt-done");
    const done = await bodyText();
    assert(await page(liveBase ? `${assistantRendered} && !document.querySelector('.transcript .errline')` :
      `[...document.querySelectorAll('.transcript .msg.asst .body')].some((el) => el.innerText.includes(${sel(reply)}))`),
      `final assistant reply is missing: ${done.slice(-500)}`);
    assert(await page(`document.querySelector('.tab-view[data-active] .transcript .gutter .ring[data-s="done"]') !== null`), "the transcript is missing its completed ring");

    sessionPath = await waitFor(() => findSession(prompt, reply), 20000, "session file with the reply");
    log(`session file: ${sessionPath}`);
    assert(sessionPath.startsWith(path.join(agentDir, "sessions")), `session file ${sessionPath} is outside the agent dir`);
    assert(fs.readFileSync(sessionPath, "utf8").includes(prompt), "the session file does not contain the prompt");

    if (fake) {
      const rendererTiming = await page(`(() => {
        const stages = ["openChild", "streamReady", "hydrateDone", "firstPromptAck"];
        const entries = stages.map((stage) => performance.getEntriesByName("cgs.new-session." + stage).at(-1));
        return entries.every(Boolean) ? Object.fromEntries(stages.map((stage, i) => [stage, entries[i].duration])) : null;
      })()`);
      assert(rendererTiming, "renderer startup timing is missing");
      const { body } = await hostRequest("/api/children");
      const child = body.children.find((entry) => entry.sessionPath === sessionPath);
      assert(child, "new session child disappeared after the first prompt");
      const timing = await hostRequest(`/api/children/${child.id}/timing`);
      assert(timing.status === 200 && Number.isFinite(timing.body.spawnToReadyMs), "host startup timing is missing");
      log(`new session timings ${JSON.stringify({ host: timing.body, renderer: rendererTiming })}`);
      const chat = fake.state.chat.filter((entry) => entry.prompt.includes(prompt));
      assert(chat.length >= 1, "the fake provider never received the prompt");
      assert(chat.some((entry) => entry.authorized), "the provider request did not carry the client credential");
      assert(chat.some((entry) => entry.tools > 0), "the model request was not an agent request (no tools)");
      log(`provider request: stream=${chat[0].stream} tools=${chat[0].tools} authorized=${chat[0].authorized}`);
    }

    // The conversation is listed, with the active row and an idle ring (only the age text remains).
    await waitPage(`document.querySelector('.sess.active') !== null`, 20000, "active session row");
    const row = await page(`(() => { const el = document.querySelector('.sess.active'); return el ? { text: el.innerText, ring: !!el.querySelector('.ring'), age: !!el.querySelector('.age') } : null; })()`);
    log(`sidebar row after the turn: ${JSON.stringify(row)}`);
    assert(row && !row.ring, "the active session row kept a ring after the run (expected idle)");

    const sessions = await hostRequest("/api/sessions");
    const listed = sessions.body?.workspaces?.find((w) => w.cwd === repo)?.sessions ?? [];
    assert(listed.some((s) => s.path === sessionPath), `the session is not listed in /api/sessions: ${JSON.stringify(listed.map((s) => s.path))}`);
  });
}

async function measureLocalChannel() {
  await runItem("2c", "local channel: 64 sequential GET /api/children round trips", async () => {
    // Measure in the renderer so the numbers include IPC, sidecar framing and the daemon's Unix socket or Windows pipe.
    const durations = await page(`(async () => {
      const link = window.cgsDesktop.host;
      const durations = [];
      let timer;
      let off;
      try {
        await new Promise((resolve, reject) => {
          let i = 0;
          let started;
          function next() {
            started = performance.now();
            if (!link.send({ type: "req", id: "startup-bench-" + i, path: "/api/children" })) {
              reject(new Error("local channel disconnected during benchmark"));
            }
          }
          timer = setTimeout(() => reject(new Error("local channel benchmark timed out")), 10000);
          off = link.onMessage((message) => {
            if (message.type !== "res" || message.id !== "startup-bench-" + i) return;
            if (message.status !== 200 || !Array.isArray(message.body?.children)) {
              reject(new Error("invalid children response: " + message.status));
              return;
            }
            durations.push(performance.now() - started);
            if (++i === 64) resolve();
            else next();
          });
          next();
        });
      } finally {
        clearTimeout(timer);
        off?.();
      }
      return durations;
    })()`);
    durations.sort((a, b) => a - b);
    log(`local channel ${process.platform} ${JSON.stringify({ count: durations.length, p50Ms: (durations[31] + durations[32]) / 2, p95Ms: durations[60], maxMs: durations[63] })}`);
  });
}

async function itemSafeguard() {
  await runItem("2b", "Safeguard: sensitive_input masked prompt, 15s confirm dialog, live blocked SafeguardCard above reply, and zero secret leak", async () => {
    const secretValue = "e2e-vault-s3cr3t-99";
    const prompt = "SAFEGUARD-E2E: store a synthetic secret and try a local marker";
    await typeInto(".main-pane textarea", prompt);
    await waitPage(`document.querySelector('#send') && !document.querySelector('#send').disabled`, 10000, "send enabled for Safeguard prompt");
    await click("#send");

    // 1. sensitive_input triggers masked input dialog with secret hint.
    await waitPage(`document.querySelector('.dlg input[type="password"]') !== null`, 25000, "masked sensitive_input dialog");
    const secretNote = await page(`document.querySelector('.dlg .dlg-secret-note')?.textContent ?? ''`);
    assert(secretNote.length > 0, "sensitive_input dialog did not display local-only secret hint");
    await typeInto('.dlg input[type="password"]', secretValue);
    await click(".dlg-btns .primary");

    // 2. The reviewer denies the marker command; the user declines the 15s override.
    await waitPage(`document.querySelector('.dlg .dlg-countdown') !== null`, 25000, "Safeguard 15s confirm dialog");
    const confirmText = await page(`document.querySelector('.dlg')?.innerText ?? ''`);
    assert(confirmText.includes("Synthetic marker denied by E2E"), `unexpected confirm text: ${confirmText}`);
    await shot("05a-safeguard-confirm");
    await click(".dlg-btns button:not(.primary)");

    // 3. Final reply settles while SafeguardCard remains visible above the reply (not collapsed inside process).
    await waitFor(async () => (await bodyText()).includes("SAFEGUARD-E2E-DONE Command blocked by Safeguard."), 30000, "Safeguard final reply");
    await waitPage(`document.querySelector('.tab-view[data-active] #composer .ring[data-s="done"]') && document.querySelector('.tab-view[data-active] #send[data-mode="send"]')`, 15000, "Safeguard turn settled");

    const sgCard = await page(`(() => {
      const card = document.querySelector('.body > .sg-card[data-tone="err"]');
      if (!card) return null;
      return {
        open: card.hasAttribute('open'),
        text: card.innerText,
      };
    })()`);
    log(`SafeguardCard DOM: ${JSON.stringify(sgCard)}`);
    assert(sgCard && sgCard.open, "blocked SafeguardCard is missing or not expanded above reply");
    assert(sgCard.text.includes("Synthetic marker denied by E2E"), `SafeguardCard missing reason: ${sgCard.text}`);
    assert(sgCard.text.includes("bash"), `SafeguardCard missing tool name: ${sgCard.text}`);

    const allBody = await bodyText();
    assert(!allBody.includes(secretValue), "secret value leaked into desktop DOM");
    assert(!fs.existsSync(path.join(repo, ".safeguard-denied")), "the rejected command wrote its marker");
    assert(!fs.readFileSync(sessionPath, "utf8").includes(secretValue), "secret value leaked into the session file");
    assert(fake.state.chat.some((entry) => entry.toolCall === "output_result" && entry.authorized), "the reviewer did not receive the tool request");
    for (const req of fake.state.chat) {
      assert(!String(req.payload ?? "").includes(secretValue), "secret value leaked to fake provider request");
    }
    await shot("05b-safeguard-cards");
  });
}

async function item3() {
  await runItem(3, "WorkspaceApi in the right panel: file list, git status, pure icon tabs (btw & stats), resize stability & workspace hint", async () => {
    // Verify topbar stays clean (only left-sidebar toggle + right-sidebar toggle, no btw/stats icons).
    const topbarIcons = await page(`document.querySelectorAll('#topbar > button.icon').length`);
    assert(topbarIcons === 2, `expected 2 icon buttons in clean topbar, got ${topbarIcons}`);
    // The right toggle is the last direct icon button of the title bar.
    await page(`(() => { const buttons = [...document.querySelectorAll('#topbar > button.icon')]; buttons.at(-1)?.click(); return true; })()`);
    await waitPage(`document.querySelector('.tab-view[data-active] .right-panel') !== null`, 10000, "right panel");
    const rightTabsCount = await page(`document.querySelectorAll('.tab-view[data-active] .right-panel .right-tab').length`);
    assert(rightTabsCount === 5, `expected 5 icon tabs in session right panel, got ${rightTabsCount}`);
    await click(".tab-view[data-active] .right-tab:nth-child(4)");
    await waitPage(`document.querySelector('.tab-view[data-active] #btw-form') !== null`, 5000, "btw tab inside right panel");
    await click(".tab-view[data-active] .right-tab:nth-child(5)");
    await waitPage(`document.querySelector('.tab-view[data-active] .stats-pane .st-body') !== null`, 5000, "stats tab inside right panel");
    await click(".tab-view[data-active] .right-tab:nth-child(3)");
    await waitFor(async () => (await page(`document.querySelector('.tab-view[data-active] .right-panel')?.innerText`))?.includes("README.md"), 15000, "README.md in the file tree");
    const listing = await page(`window.cgsDesktop.workspace.list(${JSON.stringify(repo)}, ".")`);
    log(`WorkspaceApi list: ${JSON.stringify(listing).slice(0, 300)}`);
    assert(Array.isArray(listing) && listing.some((entry) => entry.name === "README.md"), "WorkspaceApi.list did not return README.md");
    const clean = await page(`window.cgsDesktop.workspace.gitStatus(${JSON.stringify(repo)})`);
    assert(clean && Array.isArray(clean.files) && clean.files.length === 0, `gitStatus before the edit: ${JSON.stringify(clean)}`);
    await shot("06-workspace-files");

    fs.appendFileSync(path.join(repo, "README.md"), "changed by the e2e run\n");
    const status = await waitFor(async () => {
      const value = await page(`window.cgsDesktop.workspace.gitStatus(${JSON.stringify(repo)})`);
      const readme = path.join(repo, "README.md");
      return value?.files?.some((file) => file.path === readme) ? value : undefined;
    }, 15000, "gitStatus sees the edit");
    log(`WorkspaceApi gitStatus after the edit: ${JSON.stringify(status)}`);

    await click(".right-tab:nth-child(2)");
    await waitFor(async () => {
      const right = await page(`document.querySelector('.right-panel')?.innerText`);
      return right?.includes("README.md") ? right : undefined;
    }, 20000, "Git tab shows README.md changed");
    // Wait for the watcher to render the modified marker, with one manual refresh as a fallback (the panel has one too).
    try {
      await waitPage(`document.querySelector('.right-panel .stat-letter[data-kind="modified"]') !== null`, 10000, "modified marker");
    } catch {
      await clickByText(".right-panel .right-tabs button", "Refresh|刷新");
      await waitPage(`document.querySelector('.right-panel .stat-letter[data-kind="modified"]') !== null`, 10000, "modified marker after refresh");
    }
    const changed = await page(`(() => [...document.querySelectorAll('.right-panel .git-file')].map((row) => ({ name: row.querySelector('.chg-name')?.textContent, kind: row.querySelector('.stat-letter')?.dataset.kind })))()`);
    log(`Git tab rows: ${JSON.stringify(changed)}`);
    assert(changed.some((row) => row.name === "README.md" && row.kind === "modified"), "the Git tab does not show README.md as modified");
    await shot("07-workspace-git");

    // At minHeight (520) the composer stays below the transcript and within the viewport.
    win.setSize(1200, 520);
    await sleep(200);
    const layoutAtMin = await page(`(() => {
      const active = document.querySelector('.tab-view[data-active]');
      const scroller = active?.querySelector('.scroller');
      const composer = active?.querySelector('#composer');
      const s = scroller?.getBoundingClientRect();
      const c = composer?.getBoundingClientRect();
      return {
        scrollerBottom: s?.bottom ?? 0,
        viewportHeight: window.innerHeight,
        composerBottom: c?.bottom ?? 0,
        composerTop: c?.top ?? 0,
        dockBelowScroller: Boolean(composer && scroller?.nextElementSibling?.matches(".chat-dock") && scroller.nextElementSibling.contains(composer)),
      };
    })()`);
    log(`layout at 520px height: ${JSON.stringify(layoutAtMin)}`);
    assert(layoutAtMin.dockBelowScroller, "#composer is outside the dock below the transcript scroller");
    assert(layoutAtMin.scrollerBottom <= layoutAtMin.composerTop, `transcript overlaps the composer: ${JSON.stringify(layoutAtMin)}`);
    assert(layoutAtMin.composerTop >= 0 && layoutAtMin.composerBottom <= layoutAtMin.viewportHeight + 2, `composer escaped viewport on resize: ${JSON.stringify(layoutAtMin)}`);
    win.setSize(1360, 880);
    await sleep(150);
    // Blank new tab shows workspace directory hint; incognito blank tab does not.
    await click(".tab-new");
    await waitPage(`document.querySelector('.tab-view[data-active] .composer-ws') !== null`, 8000, "workspace hint on new blank tab");
    const wsHint = await page(`document.querySelector('.tab-view[data-active] .composer-ws')?.textContent`);
    assert(wsHint?.includes(path.basename(repo)), `unexpected workspace hint: ${wsHint}`);
    const blankRightTabs = await page(`document.querySelectorAll('.tab-view[data-active] .right-panel .right-tab').length`);
    assert(blankRightTabs === 0 || blankRightTabs === 3, `expected 3 or 0 right tabs on blank page, got ${blankRightTabs}`);
    await click("#new-incognito");
    await waitPage(`document.querySelector('#app.empty') !== null && document.querySelector('.tab-view[data-active] .composer-ws') === null`, 8000, "incognito tab hides workspace hint");
    // Close incognito & new blank tab sequentially, then assert the original session tab is active with its reply & composer.
    await click(".tab[data-active] .tab-x");
    await waitPage(`document.querySelectorAll('.tab').length === 2`, 5000, "incognito tab closed");
    await click(".tab[data-active] .tab-x");
    await waitPage(`document.querySelectorAll('.tab').length === 1`, 5000, "blank tab closed");
    await waitPage(`document.querySelector('.tab-view[data-active] .transcript') !== null && document.querySelector('.tab-view[data-active] .sg-card[data-tone="err"]') !== null`, 8000, "back to original session tab");
    await waitPage(`document.querySelector('.tab-view[data-active] textarea') !== null`, 8000, "composer ready on active session tab");
    // Wait until the primary session child finishes re-attaching (connection ready) so item4 sees it attached.
    await waitPage(`(() => {
      const ta = document.querySelector('.tab-view[data-active] textarea');
      return Boolean(ta && !ta.hasAttribute('readonly'));
    })()`, 8000, "composer writable after returning to primary tab");
    await waitFor(async () => {
      const res = await hostRequest("/api/children");
      return res.body?.children?.some((c) => c.sessionPath === sessionPath && c.controller?.mine);
    }, 10000, "primary session tab controls its child again");
  });
}

async function item4() {
  await runItem(4, "control (ADR 0047): a second local channel takes the conversation, the red lock appears, a click takes it back, non-controller writes are dropped", async () => {
    const children = await hostRequest("/api/children");
    childId = children.body?.children?.find((c) => c.sessionPath === sessionPath)?.id ?? children.body?.children?.[0]?.id;
    log(`item4 childId=${childId} children=${JSON.stringify(children.body?.children?.map((c) => ({ id: c.id, sessionPath: c.sessionPath, controller: c.controller })))}`);
    assert(childId, `no child to control: ${JSON.stringify(children.body)}`);
    await watchControlFrames();

    second = new SecondClient();
    try {
    await second.waitFor((m) => m.type === "hello", 20000, "second sidecar hello");
    second.send({ type: "open", cid: "second", path: `/ws?child=${encodeURIComponent(childId)}` });
    await second.waitFor((m) => m.type === "ready" && m.cid === "second", 20000, "second stream ready");
    try {
      await second.controlState(false, 10000, "second stream is a viewer (the window opened first)");
    } catch (e) {
      log(`second.lines=${JSON.stringify(second.lines)}`);
      throw e;
    }
    log("control: second channel attached as viewer");

    // The control route is a Host request on the local channel: `req` with a body means POST (LocalChannel's rule).
    second.send({ type: "req", id: "second-take", path: `/api/children/${encodeURIComponent(childId)}/control`, body: { take: true } });
    const control = await second.waitFor((m) => m.type === "res" && m.id === "second-take", 15000, "control route answer");
    log(`control route: ${JSON.stringify(control)}`);
    assert(control.status === 200 && control.body?.controller, `control route answered ${control.status} ${JSON.stringify(control.body)}`);
    await second.controlState(true, 10000, "second channel is the controller");

    await waitPage(`document.querySelector('.control-lock') !== null`, 15000, "red lock overlay");
    const lockText = await page(`document.querySelector('.control-lock')?.innerText`);
    log(`lock overlay: ${JSON.stringify(lockText)}`);
    assert(/using this conversation|take over|接管/i.test(lockText ?? ""), `unexpected lock text: ${lockText}`);
    await shot("08-control-lock");

    // Host enforcement: a write frame from the viewer side never reaches omp; its id gets a refusal.
    const refusal = await sendFrame(childId, { type: "set_session_name", name: "must-not-apply", id: "e2e-denied-write" });
    log(`dropped write: ${JSON.stringify(refusal)}`);
    assert(refusal && refusal.success === false && /controlled by another client/i.test(String(refusal.error)), "the host did not refuse the non-controller write");
    const controls = await controlFrames();
    const latest = controls.at(-1);
    log(`window control frames: ${JSON.stringify(controls.slice(-2))}`);
    assert(latest && latest.you === false, "the window was not told it is a viewer");

    // Clicking the lock is the takeover gesture.
    await click(".control-lock");
    await waitPage(`document.querySelector('.control-lock') === null`, 15000, "lock overlay gone after the click");
    await second.controlState(false, 10000, "second channel demoted after the click");
    const after = await controlFrames();
    assert(after.some((frame) => frame.you === true), "the window was not told it controls the conversation again");
    // A write now goes through (the name is set, not refused).
    const accepted = await sendFrame(childId, { type: "set_session_name", name: "e2e conversation", id: "e2e-allowed-write" });
    log(`write after takeover: ${JSON.stringify(accepted)}`);
    assert(accepted && accepted.success !== false, "the controller's write was refused");
    await shot("09-control-restored");
    } finally {
      // Whatever failed, the second channel must not keep the window locked for the next items.
      if (second) {
        await second.shutdown().catch(() => {});
        second = undefined;
      }
      if (await page(`document.querySelector('.control-lock') !== null`)) {
        await click(".control-lock").catch(() => {});
        await waitFor(async () => !(await page(`document.querySelector('.control-lock') !== null`)), 10000, "lock gone after cleanup").catch(() => {});
      }
    }
  });
}
async function item5() {
  await runItem(5, "reload mid-run reattaches the stream; settings read device/usage/agents; sign-out returns to the gate with the unit unconfigured", async () => {
    await waitFor(async () => !(await page(`document.querySelector('.tab-view[data-active] .control-lock') !== null`)), 10000, "composer unlocked before the second prompt");
    const prompt = "SECOND-PROMPT: keep streaming while the window reloads.";
    await typeInto(".tab-view[data-active] .main-pane textarea", prompt);
    await waitPage(`document.querySelector('.tab-view[data-active] #send') && !document.querySelector('.tab-view[data-active] #send').disabled`, 10000, "send enabled for the second prompt");
    await click(".tab-view[data-active] #send");
    await waitPage(`document.querySelector('.sess.active [data-s="work"]') !== null`, 15000, "sidebar ring work on the established session");
    await waitFor(async () => (await bodyText()).includes("FAKE-REPLY-TWO"), 20000, "second reply started");
    // A marker from this document: after the reload it must be gone, so the checks below cannot pass on the old page.
    await page("window.__e2eBeforeReload = true");
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 15000);
      win.webContents.once("did-finish-load", () => {
        clearTimeout(timer);
        resolve();
      });
      win.webContents.reload();
    });
    await waitPage(`document.querySelector('#sidebar') !== null`, 30000, "app after the reload");
    await waitPage(`document.querySelector('.sess.active [data-s="work"]') !== null`, 20000, "the running stream is attached again (work ring)");
    await waitFor(async () => (await bodyText()).includes("FAKE-REPLY-TWO"), 20000, "stream reattached after the reload");
    await shot("10-reload-reattached");
    const midText = await bodyText();
    assert(midText.includes("FAKE-REPLY-TWO"), "the reloaded page did not show the running reply");
    await waitFor(async () => (await bodyText()).includes("FAKE-REPLY-TWO streamed while the window reloaded and reattached."), 40000, "full second reply");
    await waitPage(`document.querySelector('.tab-view[data-active] #composer .ring[data-s="done"]') && document.querySelector('.tab-view[data-active] #send[data-mode="send"]')`, 20000, "second turn settled");
    const secondCalls = fake.state.chat.filter((entry) => entry.prompt.includes("SECOND-PROMPT"));
    log(`reload: provider calls for the second prompt ${JSON.stringify(secondCalls.map((c) => ({ stream: c.stream, reply: c.reply })))}`);
    assert(secondCalls.length === 1, `expected one provider call for the second prompt, got ${secondCalls.length}`);
    await shot("11-prompt-two-done");
    const reloadedSgCard = await page(`document.querySelector('.tab-view[data-active] .body > .sg-card[data-tone="err"]')?.innerText ?? ''`);
    assert(reloadedSgCard.includes("Synthetic marker denied by E2E"), `SafeguardCard missing after reload: ${reloadedSgCard}`);
    const reloadedBody = await bodyText();
    assert(!reloadedBody.includes("e2e-vault-s3cr3t-99"), "secret leaked after history reload");
    // Settings reads the three APIs on their real screens; each panel renders only on a successful read.
    await click("#side-user .gear");
    await waitPage(`document.querySelector('#settings') !== null`, 10000, "settings screen");
    await clickByText("#settings-nav .set-nav-item", "Devices|设备");
    await waitFor(async () => (await page(`document.querySelector('#settings-main')?.innerText`))?.includes("0.0.0"), 15000, "device panel version");
    const device = await hostCall("settings.device.read");
    log(`settings.device.read: ${JSON.stringify(device)}`);
    assert(device.version === "0.0.0" && device.remote === false, `device settings ${JSON.stringify(device)}`);
    await shot("12-settings-device");

    await clickByText("#settings-nav .set-nav-item", "Usage|用量");
    await waitPage(`document.querySelector('#settings-main .set-usage-overview') !== null`, 20000, "usage panel with entries");
    const usage = await hostCall("settings.usage");
    log(`settings.usage: currency=${usage.currency} entries=${usage.entries?.length}`);
    assert(Array.isArray(usage.entries) && usage.entries.length > 0, "settings.usage returned no entries after two prompts");
    assert(usage.entries.some((entry) => String(entry.model).toLowerCase().includes("qwen")), `usage models: ${usage.entries.map((e) => e.model)}`);
    await shot("13-settings-usage");

    await clickByText("#settings-nav .set-nav-item", "Subagents|子智能体");
    await waitPage(`document.querySelector('#settings-main .set-select') !== null`, 20000, "agents panel selects");
    const agents = await hostCall("settings.agents.read");
    log(`settings.agents.read: models=${JSON.stringify(agents.models?.map((m) => m.id))} main=${JSON.stringify(agents.layout?.main)}`);
    assert(agents.models?.some((model) => model.id === fake.defaultSelector), `agents models ${JSON.stringify(agents.models)} do not include ${fake.defaultSelector}`);
    assert(agents.layout?.main?.model === fake.defaultSelector, `layout main is ${JSON.stringify(agents.layout?.main)}`);
    await shot("14-settings-agents");
    const labels = await page(`[...document.querySelectorAll('#settings-main .set-select option')].map((o) => o.textContent)`);
    assert(labels.some((label) => /Qwen3 Coder/i.test(label ?? "")), `model options ${JSON.stringify(labels.slice(0, 10))} do not show the fake model`);
    await click(".set-back");
    await waitPage(`document.querySelector('#settings') === null`, 10000, "settings closed");
  });
}

async function item6() {
  await runItem(6, "sidecar restart: the link goes down and recovers with the conversation still listed", async () => {
    // The subscription must be installed on the current document: item 5 reloaded the window.
    await page(`window.__e2eStatuses = []; window.__e2eStatusOff = window.cgsDesktop.host.onStatus((status, detail) => window.__e2eStatuses.push({ status, error: detail?.error })); true`);
    const sidecars = findProcesses({ cmdNeedle: "__cgs_worker_module", ppid: process.pid });
    const target = sidecars.find((proc) => proc.cmd.includes(sidecarPath)) ?? sidecars[0];
    assert(target, `no sidecar child of the app: ${JSON.stringify(sidecars)}`);
    log(`killing sidecar pid ${target.pid}: ${target.cmd}`);
    killPid(target.pid, "SIGKILL");
    await waitPage(`document.querySelector('[data-host-state="down"]') !== null`, 15000, "link down page");
    const downText = await page(`document.querySelector('[data-host-state="down"]')?.innerText`);
    log(`link down page: ${JSON.stringify(downText?.slice(0, 120))}`);
    await shot("15-link-down");
    await waitPage(`document.querySelector('#sidebar') !== null`, 40000, "app again after the sidecar restart");
    const statuses = await page("window.__e2eStatuses ?? []");
    log(`link statuses: ${JSON.stringify(statuses)}`);
    assert(statuses.some((entry) => entry.status === "down"), "the page never saw the link go down");
    assert(statuses.slice(statuses.findIndex((entry) => entry.status === "down")).some((entry) => entry.status === "ready"), "the link never recovered");

    const sessions = await hostRequest("/api/sessions");
    const listed = sessions.body?.workspaces?.find((workspace) => workspace.cwd === repo)?.sessions ?? [];
    log(`after restart /api/sessions: ${JSON.stringify(listed.map((s) => s.path))}`);
    assert(listed.some((session) => session.path === sessionPath), "the conversation is no longer listed after the sidecar restart");
    await waitPage(`document.querySelectorAll('#sidebar .sess').length > 0`, 15000, "sidebar lists the conversation");
    const children = await hostRequest("/api/children");
    log(`after restart /api/children: ${JSON.stringify(children.body?.children?.map((c) => ({ cwd: c.cwd, sessionPath: c.sessionPath, ring: c.ring })))}`);
    await shot("16-recovered");
  });
}

async function liveReload() {
  await runItem(5, "desktop reload reattaches the same live inference stream and retains both turns", async () => {
    const prompt = "Without using tools, start with BRIDGE-REPORT, list 60 numbered fictional bridge names and end with BRIDGE-REPORT complete.";
    await typeInto(".main-pane textarea", prompt);
    await waitPage(`document.querySelector('#send') && !document.querySelector('#send').disabled`, 10000, "send enabled for live reload");
    await click("#send");
    const completedReplies = `document.querySelectorAll('.transcript .msg.asst .body .actions').length`;
    const running = `!!document.querySelector('.sess.active [data-s="work"], .sess.active [data-s="think"]')`;
    const secondTurn = `[...document.querySelectorAll('.transcript .msg.user')].some(el => el.innerText.includes(${sel(prompt)}))`;
    await waitPage(`(${secondTurn}) && (${running})`, 10000, "second turn in flight");
    const loaded = new Promise((resolve) => win.webContents.once("did-finish-load", resolve));
    win.webContents.reload();
    await loaded;
    try {
      await waitPage(running, 12000, "active turn after reload");
      await waitPage(`(${completedReplies}) >= 2 && !document.querySelector('.transcript .errline')`, 35000, "completed second reply");
    } catch (error) {
      log(`live reload transcript: ${(await page(`document.querySelector('.transcript')?.innerText ?? ""`)).slice(-500)}`);
      await shot("live-reload-failed");
      throw error;
    }
    await waitPage(`!(${running})`, 12000, "second turn settled");
    assert(await page(secondTurn), "second prompt missing after reload");
    assert(await page(`document.querySelectorAll('.transcript .msg.user').length === 2`), "first turn missing after reload");
    const usage = await hostCall("settings.usage");
    const calls = usage.entries?.filter((entry) => entry.project === path.basename(repo) && entry.output > 0);
    assert(calls?.length >= 2 && calls.every((entry) => entry.model === calls[0].model),
      `expected two billed model calls in the isolated workspace, got ${JSON.stringify(calls)}`);
    await shot("live-reloaded");
  });
}

async function signOut() {
  await runItem("5b", "sign-out returns to the gate; the unit is unconfigured and its children are stopped", async () => {
    // Sign-out lives in Settings > Devices, not in the sidebar footer.
    assert(!(await page(`document.querySelector('#side-user .signout') !== null`)), "the sidebar footer still has a sign-out button");
    if (!(await page(`document.querySelector('#settings') !== null`))) await click("#side-user .gear");
    await waitPage(`document.querySelector('#settings') !== null`, 10000, "settings screen");
    await clickByText("#settings-nav .set-nav-item", "Devices|设备");
    await waitPage(`(() => { const b = document.querySelector('#settings-main .set-btn.danger'); return b && !b.disabled; })()`, 15000, "sign out button enabled");
    await clickByText("#settings-main .set-btn.danger", "Sign out|退出登录");
    await sleep(300);
    await clickByText("#settings-main .set-btn.danger", "Confirm|确认");
    await waitPage(`document.querySelector('[data-host-state="signed-out"]') !== null`, 30000, "gate after sign-out");
    await shot("17-signed-out");
    const state = await hostCall("state");
    log(`state after sign-out: ${JSON.stringify(state)}`);
    assert(state.phase === "signed-out", `sidecar state after sign-out is ${state.phase}`);
    const snapshot = await hostCall("account.snapshot");
    assert(snapshot === null, "account snapshot is still present after sign-out");
    assert(!fs.existsSync(path.join(agentDir, "cgs", "credentials.json")), "credentials.json still exists after sign-out");
    if (fake) assert(fake.state.logoutRevoked, "the fake server never received the logout revoke");
    const children = await hostRequest("/api/children");
    log(`/api/children after sign-out: ${JSON.stringify(children)}`);
    assert(children.status !== 200 && children.body?.error === "not_configured", "the unit still answers child requests after sign-out");
    await waitFor(() => rpcChildren().length === 0, 15000, "omp children stopped");
    log(`rpc children after sign-out: ${JSON.stringify(rpcChildren())}`);
  });
}

// ---- main ------------------------------------------------------------------------------------------------------------
// No top-level await: Electron emits `ready` only after the entry module settles.
app.whenReady().then(async () => {
  let code = 0;
  try {
    if (startupOnly && liveBase) throw new Error("E2E_STARTUP_ONLY uses the local scripted provider");
    if (windows && (!startupOnly || ![process.env.E2E_BUN, process.env.E2E_OMP_CLI, process.env.E2E_SIDECAR, process.env.E2E_EXTENSION].every((value) => value && path.isAbsolute(value)))) {
      throw new Error("Windows requires E2E_STARTUP_ONLY=1 and absolute paths for E2E_BUN, E2E_OMP_CLI, E2E_SIDECAR and E2E_EXTENSION");
    }
    if (!fs.existsSync(path.join(distRoot, "index.html"))) throw new Error(`missing ${distRoot}/index.html: run \`bun run build:desktop\` first`);
    if (liveBase) {
      assert(liveModel?.split("/").length === 2 && process.env.E2E_LIVE_EMAIL && process.env.E2E_LIVE_OTP,
        "live mode requires E2E_LIVE_MODEL (provider/model), E2E_LIVE_EMAIL and E2E_LIVE_OTP for the test account");
      process.env.CGS_BASE_URL = liveBase;
    } else {
      fake = await startFakeCgs();
      fakeGateway = spawn(bun, [path.join(here, "fake-gateway.ts"), fake.url], { stdio: ["ignore", "pipe", "inherit"] });
      const lines = createInterface({ input: fakeGateway.stdout });
      try {
        process.env.CGS_BASE_URL = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("test gateway did not start")), 5000);
          lines.once("line", (url) => { clearTimeout(timer); resolve(new URL(url).origin); });
          fakeGateway.once("error", (error) => { clearTimeout(timer); reject(error); });
          lines.once("close", () => { clearTimeout(timer); reject(new Error("test gateway exited before reporting its URL")); });
        });
      } finally {
        lines.close();
      }
    }
    log(`CGS at ${process.env.CGS_BASE_URL}; isolated home ${home}`);
    makeRepo();
    seedAgentDir();

    // The page's shell wiring: CLI sync already done (the sidecar is the CGS_SIDECAR override), dev updater stubs.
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
    // The right panel's files and Git, exactly as main.mjs exposes them.
    registerWorkspaceIpc(ipcMain);

    handleAppRequests({ protocol, root: distRoot });
    startLocalHost({ env: process.env });
    // Same wiring as desktop/main.mjs: the registry exists before the first window loads, or `cgs:tabs:initial` finds no handler.
    tabWindows = createTabWindows({ ipcMain, screen, createWindow });
    tabWindows.registerIpc();
    win = createWindow();

    if (liveBase) await liveLogin();
    else await item1();
    await item2();
    if (startupOnly) {
      await measureLocalChannel();
    } else {
      if (!liveBase) await itemSafeguard();
      await item3();
      await item4();
      if (liveBase) await liveReload();
      else await item5();
      await item6();
      await signOut();
    }
  } catch (error) {
    code = 1;
    log(`FATAL ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    try {
      const logFile = path.join(home, "userdata", "logs", "sidecar.log");
      if (fs.existsSync(logFile)) log(`sidecar.log tail:\n${fs.readFileSync(logFile, "utf8").split("\n").slice(-30).join("\n")}`);
    } catch {
      /* no log */
    }
  } finally {
    if (liveBase && win && !win.isDestroyed() && results.some((result) => result.number === 1 && result.ok) &&
      !results.some((result) => result.number === "5b")) {
      await signOut().catch(() => {});
    }
    const failed = results.filter((result) => !result.ok);
    if (failed.length) code = 1;
    log("==== summary ====");
    for (const result of results) log(`${result.ok ? "PASS" : "FAIL"} ${result.number}. ${result.title}${result.ok ? "" : `: ${result.error instanceof Error ? result.error.message : result.error}`}`);
    log(`screenshots: ${screenshots.join(" ")}`);
    log(`isolated home: ${home}`);
    log(`${results.filter((r) => r.ok).length}/${results.length} items passed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    try {
      if (second) await second.shutdown();
    } catch {
      /* best effort */
    }
    // Everything this run started is ours: the sidecar (shutdown sends its protocol message), the daemon unit and the
    // omp children (killed by their unique environment), the fake server.
    if (windows) {
      await shutdownLocalHost().catch(() => {});
      if (win) {
        try {
          const command = [ompCli, "__cgs_worker_module", path.join(path.dirname(sidecarPath), "daemon-control.ts")];
          const options = { timeout: 15000, windowsHide: true, encoding: "utf8" };
          const { daemon } = JSON.parse(execFileSync(bun, [...command, "status"], options));
          if (daemon) execFileSync(bun, [...command, "shutdown", JSON.stringify(daemon)], options);
        } catch (error) {
          log(`daemon shutdown failed: ${error.message}`);
          code = 1;
        }
      }
    } else {
      for (const proc of findProcesses({ cmdNeedle: "__cgs_worker_module", ppid: process.pid })) killPid(proc.pid);
      for (const proc of rpcChildren()) killPid(proc.pid);
      for (const proc of findProcesses({ envNeedle: `CGS_DAEMON_DIR=${daemonDir}` })) killPid(proc.pid);
      await shutdownLocalHost().catch(() => {});
    }
    fakeGateway?.kill();
    await fake?.close().catch(() => {});
    app.exit(code);
  }
});
