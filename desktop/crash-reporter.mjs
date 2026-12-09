import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { daemonDir, desktopExecutable } from "./cli-sync.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const STATE_VERSION = 1;
const MAX_MAIN_LOG_BYTES = 256 * 1024;
const CRASH_REASONS = new Set(["abnormal-exit", "crashed", "oom", "integrity-failure", "memory-eviction"]);

/** Start local Crashpad before ready, and hand crashes off to a CPU-rendered process. */
export function startDesktopCrashReporter({ app, crashReporter, quit }) {
  const startedAt = Date.now();
  const home = app.getPath("home");
  const stateDir = path.join(home, ".cgs", "desktop");
  const marker = path.join(stateDir, "running.json");
  const checkpoint = path.join(stateDir, "crash-checkpoint.json");
  const sessionId = randomUUID();
  const configRoot = path.join(home, process.env.PI_CONFIG_DIR?.trim() || ".cgs");
  const executable = desktopExecutable({ app });
  let dumpsDir;
  let logDir;
  let mainLog;
  let seenDump;
  let checkedAt = startedAt;
  let inFlight;
  let quitting = false;
  let previousRun;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    previousRun = readState(marker);
    atomicJson(marker, { version: STATE_VERSION, sessionId, startedAt });
  } catch {
    console.warn("[desktop] could not record desktop startup");
  }
  try {
    crashReporter.start({ uploadToServer: false });
  } catch {
    // Crashpad is optional evidence; a failure must not disable the other diagnostics.
    console.warn("[desktop] could not start local Crashpad");
  }

  function gracefulQuit(event) {
    quitting = true;
    if (event.defaultPrevented || readState(marker)?.sessionId !== sessionId) return;
    record("quit");
    // A clean exit may still have produced a renderer or utility minidump.
    try { saveCheckpoint(checkpoint, checkedAt, seenDump); } catch { /* best effort */ }
    try { fs.rmSync(marker, { force: true }); } catch { /* best effort */ }
  }

  function record(event, fields = {}) {
    if (!mainLog) return;
    try {
      if (fs.existsSync(mainLog) && fs.statSync(mainLog).size >= MAX_MAIN_LOG_BYTES) {
        fs.renameSync(mainLog, `${mainLog}.1`);
      }
      fs.appendFileSync(mainLog, `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`, { mode: 0o600 });
    } catch {
      // Diagnostic logging can never change the application's lifecycle.
    }
  }

  async function launch(details, previousDump) {
    if (quitting) return false;
    try {
      // Crashpad can commit a pending dump a little after Chromium notified Electron.
      if (details.source !== "startup") await delay(450);
      if (quitting) return false;
      const dump = previousDump ?? latestDump(dumpsDir, startedAt, seenDump);
      const file = path.join(stateDir, `crash-${sessionId}.json`);
      const context = {
        ...details,
        observed_at_ms: Date.now(),
        desktop_version: app.getVersion(),
        desktop_executable: executable,
        desktop_args: app.isPackaged ? process.argv.slice(1) : [],
        development_root: app.isPackaged ? null : ROOT,
        parent_pid: process.pid,
        state_dir: stateDir,
        agent_dir: path.resolve(process.env.PI_CODING_AGENT_DIR?.trim() || path.join(configRoot, "agent")),
        daemon_dir: path.resolve(daemonDir({ home })),
        log_dir: logDir,
        omp_log_dir: path.join(configRoot, "logs"),
        dump: dump?.file ?? null,
      };
      atomicJson(file, context);
      try {
        await spawnReporter(app.isPackaged, file, home);
      } catch (error) {
        try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
        throw error;
      }
      seenDump = dump?.id ?? seenDump;
      checkedAt = Date.now();
      // Once the reporter has started, a failed checkpoint must not leave both
      // Desktop and the reporter running.
      try { saveCheckpoint(checkpoint, checkedAt, seenDump); } catch { /* best effort */ }
      // The reporter waits for this process to stop before relaunching, so the
      // app's normal shutdown hooks can release its single-instance lock.
      quitting = true;
      quit();
      return true;
    } catch {
      record("crash-reporter-launch-failed");
      console.error("[desktop] could not launch the crash reporter");
      return false;
    }
  }

  function report(source, reason, exitCode, signal, previousDump) {
    if (quitting) return Promise.resolve(false);
    const details = {
      source,
      reason,
      exit_code: Number.isSafeInteger(exitCode) ? exitCode : null,
      signal: typeof signal === "string" ? signal : null,
    };
    record("crash", details);
    inFlight ??= launch(details, previousDump).finally(() => { inFlight = undefined; });
    return inFlight;
  }

  function childGone(_event, details) {
    const source = details?.type === "GPU" ? "gpu" : details?.type === "Utility" ? "utility" : undefined;
    if (source && CRASH_REASONS.has(details.reason)) void report(source, details.reason, details.exitCode);
  }

  return {
    async ready() {
      try {
        dumpsDir = app.getPath("crashDumps");
        // The sidecar uses the very same Electron logs directory.
        logDir = app.getPath("logs");
        fs.mkdirSync(logDir, { recursive: true });
        mainLog = path.join(logDir, "electron-main.log");
        const previousCheck = readState(checkpoint);
        seenDump = previousCheck?.seenDump;
        const since = previousRun?.startedAt ?? previousCheck?.checkedAt ?? startedAt;
        const newDump = latestDump(dumpsDir, since, seenDump);
        record("ready", { version: app.getVersion() });
        if ((previousRun || newDump) && await report("startup", previousRun ? "unclean-exit" : "new-minidump", null, null, newDump)) {
          return true;
        }
        app.on("child-process-gone", childGone);
        void app.getGPUInfo("complete").then((gpu) => {
          if (!quitting) atomicJson(path.join(stateDir, "gpu-info.json"), gpu);
        }).catch(() => record("gpu-snapshot-unavailable"));
      } catch {
        console.warn("[desktop] could not initialize crash diagnostics");
      }
      return false;
    },
    gracefulQuit,
    renderer(details) {
      return CRASH_REASONS.has(details?.reason)
        ? report("renderer", details.reason, details.exitCode)
        : Promise.resolve(false);
    },
    sidecar({ code, signal }) {
      return report("sidecar", "unexpected-exit", code, signal);
    },
  };
}

function readState(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data?.version === STATE_VERSION) return data;
  } catch { /* no previous state */ }
}

function saveCheckpoint(file, checkedAt, seenDump) {
  atomicJson(file, { version: STATE_VERSION, checkedAt, seenDump });
}

function atomicJson(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(data)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function latestDump(root, since, seen) {
  if (!root) return;
  let latest;
  for (const dir of [root, ...["pending", "completed", "reports"].map((part) => path.join(root, part))]) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".dmp")) continue;
      const file = path.join(dir, entry.name);
      try {
        const meta = fs.lstatSync(file);
        const id = `${entry.name}:${meta.size}:${meta.mtimeMs}`;
        if (!meta.isFile() || meta.size < 32 || meta.mtimeMs < since || id === seen) continue;
        if (!latest || meta.mtimeMs > latest.modified || (meta.mtimeMs === latest.modified && file > latest.file)) {
          latest = { file, modified: meta.mtimeMs, id };
        }
      } catch { /* Crashpad can move a dump between these directories. */ }
    }
  }
  return latest;
}

function spawnReporter(packaged, context, home) {
  const exe = process.platform === "win32" ? "cgs-crash-reporter.exe" : "cgs-crash-reporter";
  const args = ["--context", context];
  const manifest = path.join(ROOT, "crash-reporter", "Cargo.toml");
  const command = packaged ? path.join(process.resourcesPath, exe) : "cargo";
  if (!packaged) args.unshift("run", "--manifest-path", manifest, "--");
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      windowsHide: true,
      cwd: home,
      stdio: "ignore",
    });
    // Resolve only after the reporter has consumed the context. In particular,
    // spawning cargo is not proof that its build or the new window succeeded.
    let settlement;
    function finish(error) {
      clearInterval(settlement);
      child.unref();
      if (error) reject(error);
      else resolve();
    }
    child.once("error", finish);
    child.once("exit", () => finish(new Error("crash reporter exited before initialization")));
    const deadline = Date.now() + (packaged ? 10_000 : 120_000);
    settlement = setInterval(() => {
      if (!fs.existsSync(context)) finish();
      else if (Date.now() >= deadline) {
        child.kill();
        finish(new Error("crash reporter did not initialize"));
      }
    }, 50);
  });
}
