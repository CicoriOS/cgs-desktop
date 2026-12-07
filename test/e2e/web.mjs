// One real Chromium/Xvfb GUI scenario for the Phase 1 exit (ADR 0032/0035/0037/0042): the built web SPA served by the
// real development bridge, attached over its real WebSocket RPC to a scripted omp fixture (test/e2e/web-fixture.mjs).
// It covers, in a single browser session: new session, streamed first reply, a second round whose stream survives a page
// reload, Todo/Subagent dock frames, ADR 0042 history paging, `/compact` and the compacted history boundary, and session
// recovery from the persisted session file. Nothing writes frontend state: every step is a DOM click/input.
//
// Usage:
//   bun run build
//   xvfb-run -a electron test/e2e/web.mjs --no-sandbox
// Evidence: E2E_WEB_ARTIFACTS (default /tmp/cgs-web-phase1) gets web-accept-*.png, web-bridge.log, web-console.log,
// fixture-events.jsonl and summary.json. Runs isolated: fresh HOME/XDG dirs and a temporary workspace; the bridge only
// listens on loopback and the fixture is a local script, so no production service or account is touched.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const bun = process.env.E2E_BUN?.trim() || "bun";
const artifacts = process.env.E2E_WEB_ARTIFACTS?.trim() || "/tmp/cgs-web-phase1";
fs.mkdirSync(artifacts, { recursive: true });

const started = Date.now();
const log = (...args) => console.log(`[web-accept +${((Date.now() - started) / 1000).toFixed(1)}s]`, ...args);
const checks = [];
const screenshots = [];
const consoleLines = [];
let bridge;
let win;
let bridgeUrl;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    await sleep(120);
  }
  throw new Error(`timed out after ${timeout}ms: ${label}${last ? ` (${last instanceof Error ? last.message : last})` : ""}`);
}

async function check(name, fn) {
  await fn();
  checks.push({ name, ok: true });
  log(`PASS ${name}`);
}

async function shot(name) {
  const file = path.join(artifacts, `web-accept-${name}.png`);
  const image = await win.webContents.capturePage();
  fs.writeFileSync(file, image.toPNG());
  screenshots.push(file);
  log(`screenshot ${file}`);
  return file;
}

const page = (expression) => win.webContents.executeJavaScript(expression, true);
const bodyText = () => page("document.body.innerText");
const userTexts = () => page("[...document.querySelectorAll('.msg.user .bubble')].map((el) => el.innerText)");

async function waitBody(needle, timeout = 20_000) {
  return waitFor(async () => (await bodyText()).includes(needle), timeout, `body contains ${needle}`);
}

async function waitAllBody(needles, timeout = 20_000) {
  return waitFor(async () => {
    const text = await bodyText();
    return needles.every((needle) => text.includes(needle));
  }, timeout, `body contains ${needles.join(", ")}`);
}

async function setComposer(text) {
  const value = JSON.stringify(text);
  const ok = await page(`(() => {
    const el = document.querySelector('#composer textarea');
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(el, ${value});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.value === ${value};
  })()`);
  assert(ok, "the composer textarea did not take the text");
}

async function sendPrompt(text, expected) {
  const before = (await userTexts()).length;
  await waitFor(() => page("document.querySelector('#send')?.dataset.mode === 'send'"), 10_000, "composer idle before send");
  await setComposer(text);
  await waitFor(() => page("!document.querySelector('#send').disabled"), 5_000, "send enabled");
  await page("document.querySelector('#send').click()");
  await waitFor(async () => (await userTexts()).length > before, 10_000, `user turn ${text}`);
  await waitBody(expected, 25_000);
  await waitFor(() => page("document.querySelector('#send')?.dataset.mode === 'send'"), 15_000, `run settled after ${text}`);
}

function readEvents() {
  const file = path.join(tmp, "fixture-events.jsonl");
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-web-scenario-"));
const home = path.join(tmp, "home");
const agentDir = path.join(home, ".cgs", "agent");
const workspace = path.join(tmp, "workspace");
for (const dir of [home, agentDir, workspace]) fs.mkdirSync(dir, { recursive: true });
app.setPath("userData", path.join(home, "electron"));
app.commandLine.appendSwitch("disable-dev-shm-usage");
app.disableHardwareAcceleration();

function startBridge() {
  const bridgeLog = fs.createWriteStream(path.join(artifacts, "web-bridge.log"), { flags: "w" });
  const env = {
    ...process.env,
    HOME: home,
    PI_CONFIG_DIR: ".cgs",
    PI_CODING_AGENT_DIR: agentDir,
    AGENT_DIR: agentDir,
    XDG_DATA_HOME: path.join(home, "xdg-data"),
    XDG_CONFIG_HOME: path.join(home, "xdg-config"),
    XDG_CACHE_HOME: path.join(home, "xdg-cache"),
    WORKDIR: workspace,
    PORT: "0",
    HOST: "127.0.0.1",
    FIXTURE_EVENTS: path.join(tmp, "fixture-events.jsonl"),
    FIXTURE_PAGE_TURNS: "2",
  };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) delete env[key];
  const proc = spawn(bun, [path.join(root, "bridge", "server.ts"), "--", bun, path.join(root, "test", "e2e", "web-fixture.mjs")], {
    cwd: workspace,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the development bridge did not print its URL")), 20_000);
    const onLine = (line) => {
      bridgeLog.write(`${line}\n`);
      const match = /rpc-web: (http:\/\/\S+)/.exec(line);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    readline.createInterface({ input: proc.stdout }).on("line", onLine);
    readline.createInterface({ input: proc.stderr }).on("line", (line) => bridgeLog.write(`stderr: ${line}\n`));
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the development bridge exited early (${code})`));
    });
  });
  return { proc, ready };
}

async function run() {
  const started = startBridge();
  bridge = started.proc;
  bridgeUrl = await started.ready;
  log(`bridge ${bridgeUrl}`);

  win = new BrowserWindow({
    width: 1280,
    height: 900,
    show: true,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  win.webContents.on("console-message", (event, legacyLevel, legacyMessage) => {
    // Electron 45 passes a message event object; older signatures are still delivered with a deprecation notice.
    const level = typeof event?.level === "string" ? event.level : typeof event?.level === "number" ? event.level : legacyLevel;
    const message = typeof event?.message === "string" ? event.message : legacyMessage;
    consoleLines.push(`${level}: ${message}`);
    if (level === "error" || (typeof level === "number" && level >= 2)) log(`renderer console: ${message}`);
  });
  win.webContents.on("render-process-gone", (_event, details) => log(`renderer gone: ${JSON.stringify(details)}`));

  await win.loadURL(`${bridgeUrl}/`);
  await waitFor(() => page("!!document.querySelector('#app') && !!document.querySelector('#composer textarea')"), 25_000, "web SPA mounted");
  await waitFor(() => page("!!document.querySelector('#new-chat')"), 15_000, "workspace/sidebar ready");

  if (process.env.E2E_WEB_STEER === "1") {
    await check("Steer controls and three-arc ring render and respond in Chromium", async () => {
      await setComposer("STEER-CONTROLS hold the run");
      await page("document.querySelector('#send').click()");
      await waitFor(() => page("document.querySelector('#composer .ring')?.dataset.s === 'work'"), 8_000, "working state ring");
      const styles = await page(`(() => {
        const ring = document.querySelector('#composer .ring');
        return {width: getComputedStyle(ring).width, periods: [...ring.querySelectorAll('i')].map((arc) => getComputedStyle(arc).animationDuration)};
      })()`);
      assert(styles.width === "24px" && styles.periods.join() === "9.6s,3.2s,1.6s", `unexpected ring: ${JSON.stringify(styles)}`);
      const debug = win.webContents.debugger;
      debug.attach();
      try {
        await debug.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
        assert(await page("getComputedStyle(document.querySelector('#composer .ring-light')).display === 'none'"), "motion remains enabled");
      } finally {
        await debug.sendCommand("Emulation.setEmulatedMedia", { features: [] });
        debug.detach();
      }
      const pressEnter = (ctrlKey = false) =>
        page(`document.querySelector('#composer textarea').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, ctrlKey: ${ctrlKey}}))`);
      await setComposer("queued on Enter");
      await pressEnter();
      await waitFor(() => page("!!document.querySelector('.queue .inject-now')"), 8_000, "explicit queue action");
      await setComposer("unsent draft");
      await page("document.querySelector('.queue .inject-now').click()");
      await waitFor(() => readEvents().some((e) => e.kind === "deliver_queue" && e.steering[0] === "queued on Enter"), 8_000, "queued injection");
      assert(await page("document.querySelector('#composer textarea').value === 'unsent draft'"), "queue action discarded the unsent draft");
      await shot("steer-draft");
      await pressEnter(true);
      await waitFor(() => readEvents().some((e) => e.kind === "deliver_queue" && e.steering[0] === "unsent draft"), 8_000, "shortcut injection");
      assert(await page("document.querySelector('#composer .inject-now') === null"), "draft bar should not add a second Steer button");
      await setComposer("two Enter presses");
      await pressEnter();
      await waitFor(() => page("document.querySelector('#send').dataset.mode === 'deliver'"), 8_000, "empty draft with queue");
      await pressEnter();
      await waitFor(() => readEvents().some((e) => e.kind === "deliver_queue" && e.steering[0] === "two Enter presses"), 8_000, "existing Enter gesture");
    });
    return;
  }

  await check("new session is empty in the real web SPA", async () => {
    const turns = await userTexts();
    assert(turns.length === 0, `expected no user turns, saw ${JSON.stringify(turns)}`);
    assert(await page("!!document.querySelector('.empty-hello')"), "the new-session placeholder is missing");
    assert(await page("location.search === ''"), "the page was not the plain bridge URL");
    const info = readEvents().find((event) => event.kind === "started");
    assert(info, "the fixture child was not spawned by the bridge");
    assert(fs.existsSync(info.sessionFile) === false || fs.statSync(info.sessionFile).size === 0, "a new session already had a transcript");
    await shot("01-new-session");
  });

  await check("first prompt streams through the development bridge", async () => {
    await sendPrompt("ROUND-ONE write the fixture reply", "FIXTURE-REPLY-ONE");
    const turns = await userTexts();
    assert(turns.length === 1 && turns[0].includes("ROUND-ONE"), `unexpected turns ${JSON.stringify(turns)}`);
    const text = await bodyText();
    assert(text.includes("FIXTURE-REPLY-ONE The first round streamed through the real development bridge."), "the streamed reply is incomplete");
    await shot("02-round-one");
  });

  await check("second round survives a Chromium reload while streaming", async () => {
    await setComposer("ROUND-TWO continue after the first round");
    await waitFor(() => page("!document.querySelector('#send').disabled"), 5_000, "send enabled for round two");
    await page("document.querySelector('#send').click()");
    await waitFor(async () => (await userTexts()).length === 2, 10_000, "second user turn");
    // Reload as soon as the stream has painted a partial answer, not after it settled.
    await waitBody("FIXTURE-REPLY-TWO", 15_000);
    win.webContents.reload();
    await waitFor(() => page("!!document.querySelector('#app') && !!document.querySelector('#composer textarea')"), 25_000, "web SPA remounted after reload");
    await waitBody("FIXTURE-REPLY-TWO", 25_000);
    await shot("03a-reloaded-live");
    await waitBody("FIXTURE-REPLY-TWO The second round continued across a browser reload.", 25_000);
    await waitFor(() => page("document.querySelector('#send')?.dataset.mode === 'send'"), 15_000, "reattached run settled");
    const turns = await userTexts();
    assert(turns.length === 2, `reload recovered ${turns.length} turns instead of 2`);
    assert(turns[1].includes("ROUND-TWO"), "the second user message was not recovered");
    const fixtures = readEvents();
    assert(fixtures.filter((event) => event.kind === "prompt").length >= 2, "the fixture did not see both prompts");
    await shot("03-reloaded-second-round");
  });

  await check("Todo tool result and subagent progress reach the dock", async () => {
    await waitFor(() => page(`!!document.querySelector('[data-dock="todo"]') && !!document.querySelector('[data-dock="subagents"]')`), 10_000, "todo and subagent dock capsules");
    const positionBefore = await page(`({
      scrollHeight: document.querySelector(".scroller").scrollHeight,
      composerTop: document.querySelector("#composer").getBoundingClientRect().top,
    })`);
    const todoSummary = await page(`document.querySelector('[data-dock="todo"]').innerText`);
    assert(/1\/2/.test(todoSummary), `todo count is missing from ${JSON.stringify(todoSummary)}`);
    assert(await page("!document.querySelector('.dock-drawer')"), "dock drawer opened before an explicit click");
    await page(`document.querySelector('[data-dock="subagents"]').click()`);
    await waitFor(() => page("!!document.querySelector('.sub-row')"), 5_000, "subagent drawer row");
    const positionAfter = await page(`({
      scrollHeight: document.querySelector(".scroller").scrollHeight,
      composerTop: document.querySelector("#composer").getBoundingClientRect().top,
    })`);
    assert(positionAfter.scrollHeight === positionBefore.scrollHeight && positionAfter.composerTop === positionBefore.composerTop, "dock drawer moved the transcript or composer");
    const dock = await page("document.querySelector('#dock').innerText");
    assert(dock.includes("Doc sweep"), "the subagent description is missing from the dock");
    const running = await page("document.querySelector('.sub-row').dataset.status");
    assert(running === "running", `the subagent is not live: ${running}`);
    await shot("04-todo-subagent");
    await page("document.querySelector('.sub-row').click()");
    await waitFor(() => page("!!document.querySelector('#sub-tabs')"), 5_000, "subagent sub-tab bar");
    const subLayout = await page(`(() => {
      const bar = document.querySelector('#sub-tabs');
      const sub = bar.querySelector('.sub-tab-group .sub-tab');
      return {
        count: bar.querySelectorAll('[role="tab"]').length,
        hasPlus: !!bar.querySelector('.tab-new, .sub-tab-new'),
        height: sub.getBoundingClientRect().height,
      };
    })()`);
    assert(subLayout.count === 2 && !subLayout.hasPlus && subLayout.height <= 30, `unexpected sub-tab layout ${JSON.stringify(subLayout)}`);
    await shot("04a-subagent-subtab");
    await page("document.querySelector('.sub-tab-x').click()");
    await waitFor(() => page("!document.querySelector('#sub-tabs')"), 5_000, "sub-tab bar closed");
    await waitFor(() => page(`!document.querySelector('[data-dock="subagents"], [data-drawer="subagents"]')`), 8_000, "completed subagent capsule and drawer auto-close");
    await shot("04b-subagent-completed");
  });

  await check("more turns land for history paging", async () => {
    for (const n of [3, 4, 5, 6]) await sendPrompt(`TURN-${n} store a turn for paging`, `FIXTURE-REPLY-${n}`);
    const turns = await userTexts();
    assert(turns.length === 6, `expected 6 turns, saw ${turns.length}`);
    const sessionFile = readEvents().find((event) => event.kind === "started")?.sessionFile;
    const stored = fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    assert(stored.filter((entry) => entry.type === "message").length === 12, `the session file has ${stored.length} entries instead of 12 messages`);
    await shot("05-six-turns");
  });

  await check("reload recovers the persisted conversation and ADR 0042 pages", async () => {
    win.webContents.reload();
    await waitFor(() => page("!!document.querySelector('#app') && !!document.querySelector('#composer textarea')"), 25_000, "web SPA remounted for paging");
    await waitBody("FIXTURE-REPLY-6", 25_000);
    // The newest page is intentionally smaller than the conversation: older turns come from get_history_page.
    await page("(() => { const s = document.querySelector('.scroller'); if (s) { s.scrollTop = 0; s.dispatchEvent(new Event('scroll')); } })()");
    await waitAllBody(["ROUND-ONE", "ROUND-TWO", "TURN-3", "TURN-4", "TURN-5", "TURN-6"], 25_000);
    const pages = readEvents().filter((event) => event.kind === "page");
    assert(pages.length >= 2, `only ${pages.length} history pages were requested: ${JSON.stringify(pages)}`);
    assert(pages.some((event) => event.before), `no older-page cursor was requested: ${JSON.stringify(pages)}`);
    await shot("06-paged-history");
  });

  await check("compaction runs from the turn action and persists a boundary", async () => {
    const clicked = await page(`(() => {
      const button = [...document.querySelectorAll('.actions .act-btn')].find((el) => /ompact|压缩/i.test(el.getAttribute('aria-label') || ''));
      if (!button) return false;
      button.click();
      return true;
    })()`);
    assert(clicked, "the compact action button was not found on the last turn");
    await waitFor(async () => (await bodyText()).includes("Compaction complete. Tokens: 90000 -> 12000 (saved 78000)."), 15_000, "compaction report");
    await waitFor(() => readEvents().some((event) => event.kind === "compact"), 5_000, "fixture compaction event");
    await shot("07-compacted-live");
  });

  await check("reload shows the compacted boundary with earlier history folded", async () => {
    win.webContents.reload();
    await waitFor(() => page("!!document.querySelector('#app') && !!document.querySelector('#composer textarea')"), 25_000, "web SPA remounted after compaction");
    await waitFor(() => page("!!document.querySelector('.compaction')"), 15_000, "compaction note");
    const edge = await page("document.querySelector('.history-edge')?.innerText ?? ''");
    assert(/View before compaction|查看压缩前/.test(edge), `folded history edge is missing: ${JSON.stringify(edge)}`);
    await shot("08-compaction-folded");
    await page("document.querySelector('.history-edge button').click()");
    await waitBody("TURN-6", 20_000);
    const pages = readEvents().filter((event) => event.kind === "page");
    assert(pages.some((event) => event.before === "c1"), `no request behind the compaction cursor: ${JSON.stringify(pages)}`);
    await shot("09-before-compaction");
  });

  const rendererErrors = consoleLines.filter((line) => /^(error|2|3):/i.test(line) && /Uncaught|TypeError|ReferenceError|not a function/.test(line));
  assert(rendererErrors.length === 0, `renderer errors: ${rendererErrors.join(" | ")}`);
  log("PASS real Chromium/Xvfb: new session, streaming, second round after reload, history paging, compaction, Todo/Subagent, session recovery");
}

// No top-level await: Electron emits `ready` only after the entry module settles.
app.whenReady().then(async () => {
  let exitCode = 0;
  try {
    await run();
  } catch (error) {
    exitCode = 1;
    log(`FAIL ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  } finally {
    const events = readEvents();
    fs.writeFileSync(path.join(artifacts, "fixture-events.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
    const sessionPath = events.find((event) => event.kind === "started")?.sessionFile;
    if (sessionPath && fs.existsSync(sessionPath)) fs.copyFileSync(sessionPath, path.join(artifacts, "session-web-phase1.jsonl"));
    const eventStats = {
      prompts: events.filter((event) => event.kind === "prompt").length,
      pages: events.filter((event) => event.kind === "page"),
      compact: events.filter((event) => event.kind === "compact"),
      todo: events.filter((event) => event.kind === "todo").length,
      subagent: events.filter((event) => event.kind === "subagent"),
    };
    fs.writeFileSync(path.join(artifacts, "web-console.log"), `${consoleLines.join("\n")}\n`);
    fs.writeFileSync(path.join(artifacts, "summary.json"), `${JSON.stringify({ ok: exitCode === 0, checks, screenshots, eventStats, artifacts }, null, 2)}\n`);
    try {
      win?.destroy();
    } catch {}
    bridge?.kill("SIGTERM");
    await sleep(300);
    app.exit(exitCode);
  }
});
