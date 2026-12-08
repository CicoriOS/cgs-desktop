// Bootstrap the CLI before starting the sidecar (ADR 0052). Reuse existing copies; on first install let Bun resolve the
// registry's default release, except on Windows, where the newest formal GitHub Release picks the version and the registries
// that have it (ADR 0053). Compatibility is decided by the RPC handshake, not the package version.
import { spawn as defaultSpawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BunInstallError, installBun, installBundledBun, isAppImagePath } from "./bun-install.mjs";
import { bunCandidates, cgsCandidates, realpathOf, resolveCgsLauncher, sidecarModuleFor, withAppendedPath, withBunPath } from "./platform.mjs";
import { bundledToolsDir } from "./toolchain/paths.mjs";
import { runProcess } from "./run-process.mjs";
import { createToolchain, ToolchainError } from "./toolchain/install.mjs";
import { CliReleaseError, latestCliVersion, registriesWithCli } from "./cli-release.mjs";
import { loadManifest } from "./toolchain/manifest.mjs";
import { createRacer, proxyEnv, proxyUrlFromPac } from "./toolchain/network.mjs";

/** A full `cgs --version` answer, or a bare version: both are accepted. */
const VERSION_TEXT = /(?:^|\s|\/)cgs\/(\S+)|^(\d+\.\d+\.\d+-cgs\.[0-9]+(?:\.[0-9]+)?)$/m;
const CLI_PACKAGE = "@cicori/cgs";
const INSTALL_COMMAND = `bun add -g ${CLI_PACKAGE}`;
const VERSION_TIMEOUT_MS = 20_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const DAEMON_STOP_TIMEOUT_MS = 20_000;
const DAEMON_EXIT_WAIT_MS = 8_000;
const PROGRESS_LINES = 40;
const LINE_CHARS = 300;

const REAL_FS = {
  statSync: (...args) => fs.statSync(...args),
  accessSync: (...args) => fs.accessSync(...args),
  realpathSync: (...args) => fs.realpathSync(...args),
  existsSync: (...args) => fs.existsSync(...args),
  readFileSync: (...args) => fs.readFileSync(...args),
  mkdirSync: (...args) => fs.mkdirSync(...args),
  writeFileSync: (...args) => fs.writeFileSync(...args),
  renameSync: (...args) => fs.renameSync(...args),
};

/** `<config root>/desktop.json`: the marker `cgs update` reads (cgsconnect/local-channel.md §10). */
export function markerPath({ home = os.homedir(), env = process.env } = {}) {
  return path.join(home, env.PI_CONFIG_DIR?.trim() || ".cgs", "desktop.json");
}

/** The daemon's runtime directory: `CGS_DAEMON_DIR`, else `<config root>/run/daemon` (P18). */
export function daemonDir({ home = os.homedir(), env = process.env } = {}) {
  return env.CGS_DAEMON_DIR?.trim() || path.join(home, env.PI_CONFIG_DIR?.trim() || ".cgs", "run", "daemon");
}

/** The version in a `cgs --version` answer (`cgs/19.2.1-cgs.5.4`), or undefined. */
export function parseVersionOutput(output) {
  if (typeof output !== "string") return undefined;
  const match = VERSION_TEXT.exec(output);
  return match ? (match[1] ?? match[2]) : undefined;
}

function isFile(candidate, io, platform) {
  try {
    if (!io.statSync(candidate).isFile()) return false;
    if (platform !== "win32") io.accessSync(candidate, 1); // X_OK
    return true;
  } catch {
    return false;
  }
}

function isInside(real, root, platform) {
  const [a, b] = platform === "win32" ? [real.toLowerCase(), root.toLowerCase()] : [real, root];
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : `${b}${path.sep}`);
}

/**
 * Every executable `cgs` on this machine, deduplicated by real file, in `platform.mjs` resolution order: `CGS_BIN`,
 * `$BUN_INSTALL/bin`, `~/.bun/bin`, then PATH (first PATH match wins for the sidecar). `bunGlobal` is true only for a copy
 * whose real path is inside the bun install directory.
 */
export function inspectInstall({ env = process.env, platform = process.platform, home = os.homedir(), fs: fsOverride } = {}) {
  const io = { ...REAL_FS, ...fsOverride };
  const bunRoot = realpathOf(env.BUN_INSTALL?.trim() || path.join(home, ".bun"), io);
  const bunBin = path.join(env.BUN_INSTALL?.trim() || path.join(home, ".bun"), "bin");
  const explicit = env.CGS_BIN?.trim();
  const entries = [];
  const byReal = new Map();
  for (const candidate of cgsCandidates({ env, platform, home })) {
    if (!isFile(candidate, io, platform)) continue;
    const real = realpathOf(candidate, io);
    const known = byReal.get(real);
    if (known) {
      known.paths.push(candidate);
      continue;
    }
    const entry = {
      path: candidate,
      real,
      bunGlobal: isInside(real, bunRoot, platform),
      explicit: Boolean(explicit) && candidate === explicit,
      source: candidate === explicit ? "env" : path.dirname(candidate) === bunBin ? "bun" : "path",
      paths: [candidate],
    };
    byReal.set(real, entry);
    entries.push(entry);
  }
  const winner = entries[0];
  return {
    winner,
    entries,
    /** Copies the sidecar will not use; also the diagnosis shown when versions disagree. */
    shadowed: entries.slice(1).map((entry) => entry.path),
  };
}

/** Offline failures get their own page; everything else is an install failure with the log tail. */
export function classifyInstallFailure(text) {
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_SOCKET|fetch failed|failed to fetch|network|no such host|unable to connect/i.test(text)
    ? "offline"
    : "install_failed";
}

/** An executable CLI is authoritative. Only a launcher error explicitly naming Bun triggers runtime discovery. */
export async function readCgsVersion({
  cgs, spawn, env = process.env, platform = process.platform, home, resourcesPath, fs, timeoutMs = VERSION_TIMEOUT_MS,
}) {
  const probeEnv = platform === "win32" ? env : { ...env, LC_ALL: "C", LANG: "C", LANGUAGE: "C" };
  const { command, args } = resolveCgsLauncher(cgs, { env, platform, home, resourcesPath, fs });
  const result = await runProcess({ spawn, command, args: [...args, "--version"], env: probeEnv, platform, timeoutMs });
  const version = result.code === 0 ? parseVersionOutput(result.stdout) ?? parseVersionOutput(result.stderr) : undefined;
  const log = [result.stdout.trim(), result.stderr.trim(), result.error].filter(Boolean).join("\n");
  return { version, log, needsBun: !version && /(?:\benv:.*\bbun\b.*(?:no such file|not found)|['"]?bun(?:\.exe)?['"]? is not recognized)/i.test(log) };
}

/**
 * Whether a daemon is listening. A lock file on its own is stale after a crash, so the socket is probed; the files are
 * only a cheap pre-check. Nothing is spawned and no process is signalled.
 */
export async function detectDaemon({ home = os.homedir(), env = process.env, fs: fsOverride, platform = process.platform, probe } = {}) {
  const io = { ...REAL_FS, ...fsOverride };
  const dir = daemonDir({ home, env });
  const socket = path.join(dir, "daemon.sock");
  const lock = path.join(dir, "daemon.lock");
  const db = path.join(dir, "daemon.db");
  if (!io.existsSync(lock) || !io.existsSync(db)) return { running: false, dir };
  const connected = await (probe ?? probeSocket)(socket, platform);
  return { running: connected, dir, socket };
}

function probeSocket(socket, platform = process.platform, timeoutMs = 500) {
  if (platform === "win32") return Promise.resolve(false); // named pipes: not supported until Windows is wired (ADR 0046 §9)
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client.destroy();
      } catch {
        /* already gone */
      }
      resolve(value);
    };
    const client = net.connect(socket);
    const timer = setTimeout(() => done(false), timeoutMs);
    client.once("connect", () => done(true));
    client.once("error", () => done(false));
  });
}

async function probeDaemonViaControl(runControl) {
  const status = await runControl("status");
  if (status.code !== 0) return { ok: false, error: status.stderr || status.error || "daemon_status_failed" };
  try {
    const parsed = JSON.parse(status.stdout);
    const daemon = parsed?.daemon;
    return { ok: true, running: Boolean(daemon), daemon };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Probe without upgrading; shutdown targets only the daemon generation approved by the user. */
function controlDaemon({ launch, control, env, spawn, platform, guardModule, args }) {
  return runProcess({
    spawn,
    command: launch.command,
    args: [...launch.args, "__cgs_worker_module", guardModule, "control", control, ...args],
    env,
    platform,
    timeoutMs: DAEMON_STOP_TIMEOUT_MS,
  });
}

/** The desktop executable the marker points at. An AppImage's own path is `APPIMAGE`; `execPath` is its mount point,
 * which is gone once the app exits, and a marker pointing there would stop deferring to the desktop. */
export function desktopExecutable({ app, env = process.env } = {}) {
  const appImage = env.APPIMAGE?.trim();
  if (appImage) return appImage;
  return app?.getPath?.("exe") ?? process.execPath;
}

/** Writes the marker `cgs update` reads. Atomic: a half-written marker would hide the desktop from the CLI. */
export function writeMarker({ home, env, version, desktop, fs: fsOverride } = {}) {
  const io = { ...REAL_FS, ...fsOverride };
  const file = markerPath({ home, env });
  try {
    io.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    io.writeFileSync(tmp, `${JSON.stringify({ desktop, version })}\n`);
    io.renameSync(tmp, file);
    return file;
  } catch {
    return undefined; // the marker is a convenience for `cgs update`; the sidecar runs without it
  }
}

/** One top-level field of package.json, or undefined. */
function packageField(name) {
  try {
    const file = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed[name] : undefined;
  } catch {
    return undefined;
  }
}

const RESTART_TEXT = {
  zh: {
    title: "升级 CGS 需要重启本机服务",
    body: "正在运行的会话会被中断。",
    detail: "本机已有旧版本的 CGS 在后台运行。继续升级会停止它，之后由新版本重新启动。",
    ok: "升级并重启",
    cancel: "取消",
  },
  en: {
    title: "Upgrading CGS restarts the local service",
    body: "Running sessions will be interrupted.",
    detail: "An older CGS is running in the background. Continuing stops it; the new version starts it again.",
    ok: "Upgrade and restart",
    cancel: "Cancel",
  },
};

const TAKEOVER_TEXT = {
  zh: {
    title: "CGS Desktop 接管本机服务",
    body: "已有另一个 CGS CLI 后台在运行。是否由桌面端接管？",
    detail: (pid) => `接管会停止这个后台（PID ${pid}）并中断它正在运行的会话。取消不会改动当前后台。`,
    ok: "接管并重启",
    cancel: "取消",
  },
  en: {
    title: "CGS Desktop: take over the local service",
    body: "Another CGS CLI daemon is running. Let Desktop take over?",
    detail: (pid) => `Taking over stops this daemon (PID ${pid}) and interrupts its running sessions. Cancel leaves it alone.`,
    ok: "Take over and restart",
    cancel: "Cancel",
  },
};

/** Native confirmation works even before the renderer has a usable local service. */
export function restartConfirmer({ app, dialog }) {
  return async ({ takeover = false, daemon, signal } = {}) => {
    const lang = app?.getPreferredSystemLanguages?.()[0] ?? "";
    const locale = /^zh(?:[-_]|$)/i.test(lang) ? "zh" : "en";
    const texts = takeover ? TAKEOVER_TEXT[locale] : RESTART_TEXT[locale];
    const answer = await dialog.showMessageBox({
      type: "warning",
      buttons: [texts.ok, texts.cancel],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: texts.title,
      message: texts.body,
      detail: takeover ? texts.detail(daemon.pid) : texts.detail,
      ...(signal ? { signal } : {}),
    });
    return !signal?.aborted && answer.response === 0;
  };
}

const tail = (lines, count = PROGRESS_LINES) => lines.slice(-count);
const clip = (line) => (line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line);

/**
 * The startup synchronisation. `start()` resolves with the final state; only `phase: "ready"` means the sidecar may start,
 * and then with `state.cgs` as the CLI (undefined when `CGS_SIDECAR` or `?demo` bypasses the CLI).
 *
 * Everything it touches outside this module is injectable (`fs`, `spawn`, `spawn`, `confirmRestart`) so the tests cover the
 * plan and the install path with fake executables instead of a real bun.
 */
export function createCliSync({
  app,
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  spawn = defaultSpawn,
  fs: fsOverride,
  confirmRestart,
  chooseBun,
  bunPin,
  fetch: fetchImpl,
  /** The clock the registry race ranks answers with; a test fixes it so that equal answers keep the manifest's order. */
  now,
  arch = process.arch,
  resolveProxy,
  toolchain: toolchainOverride,
  resourcesPath = process.resourcesPath,
  guardModule = fileURLToPath(new URL("./runtime/guarded-worker.mjs", import.meta.url)),
} = {}) {
  const io = { ...REAL_FS, ...fsOverride };
  const launchOptions = { platform, home, resourcesPath, fs: io };
  const readVersion = (cgs, env) => readCgsVersion({ ...launchOptions, cgs, env, spawn });
  const pin = bunPin ?? packageField("bunInstall");
  let state = { phase: "checking", progress: [] };
  // Never broadcast a child environment to the renderer as part of the sync state.
  let sidecarEnvironment = env;
  let inflight;
  const listeners = new Set();
  // Windows (ADR 0049): the toolchain downloads next to the CLI install; its components ride along on every state.
  const proxyFor = resolveProxy ? async (url) => proxyUrlFromPac(await resolveProxy(url)) : undefined;
  const toolchain =
    toolchainOverride ??
    (platform === "win32" && !env.CGS_SIDECAR
      ? createToolchain({
          env,
          home,
          resourcesPath,
          fetch: fetchImpl,
          proxyFor,
          spawn,
          fs: fsOverride ? { ...fs, ...fsOverride } : fs,
        })
      : undefined);
  const fetchFn = fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const racer = createRacer({ fetch: fetchFn, ...(now ? { now } : {}) });

  // While the toolchain is still being prepared, `ready` is held back: the sidecar must not start before the tools it needs exist.
  let gate;
  let held;
  const set = (next) => {
    if (gate && next.phase === "ready") {
      held = next;
      return next;
    }
    state = toolchain && next.phase !== "ready" ? { ...next, components: toolchain.components() } : next;
    for (const listener of listeners) listener(state);
    return state;
  };
  toolchain?.subscribe(() => {
    if (!gate) return;
    set({ ...state, phase: "installing", progress: state.progress ?? [] });
  });
  const progress = (line) => {
    const lines = tail([...(state.progress ?? []), clip(line)]);
    set({ ...state, phase: "installing", progress: lines });
  };

  const fail = (code, detail, log) =>
    set({
      phase: "error",
      code,
      detail,
      progress: state.progress,
      log: log ? tail(String(log).split("\n").map(clip), 30).join("\n") : undefined,
      shadowed: state.shadowed,
    });

  async function run() {
    state = { phase: "checking", progress: [] };
    for (const listener of listeners) listener(state);
    if (!toolchain || env.CGS_SIDECAR) return runCli();
    held = undefined;
    let toolchainError;
    gate = toolchain.ensure().then(
      (result) => result,
      (error) => {
        toolchainError = error;
      },
    );
    const outcome = await runCli();
    const ready = held;
    held = undefined;
    const pending = gate;
    if (outcome.phase !== "ready" && !ready) {
      gate = undefined;
      return outcome;
    }
    const done = await pending;
    gate = undefined;
    if (toolchainError) {
      const error = toolchainError;
      return fail(error instanceof ToolchainError ? error.code : "toolchain_failed", `${error.message}`, error.log);
    }
    set(ready ?? outcome);
    done?.pip?.then((pip) => {
      if (!pip.ok) console.warn(`pip packages were not installed: ${pip.log ?? ""}`);
    });
    return state;
  }

  async function runCli() {
    state = { phase: "checking", progress: [] };
    for (const listener of listeners) listener(state);
    if (env.CGS_SIDECAR) return set({ phase: "ready", progress: [], bypassed: true });
    const inspection = inspectInstall({ env, platform, home, fs: io });
    let found = inspection.winner;
    const explicit = Boolean(env.CGS_BIN?.trim());
    if (explicit && !found) {
      return fail("cgs_not_found", `CGS_BIN=${env.CGS_BIN} is not an executable file.`);
    }
    const common = {
      progress: [],
      cgs: found?.path,
      shadowed: inspection.shadowed,
    };
    let childEnv = env;
    if (platform === "linux" && env.APPIMAGE) {
      const dirs = (env.PATH ?? "").split(":");
      const stable = dirs.filter((dir) => !isAppImagePath(realpathOf(path.join(dir, "bun"), io), env));
      if (stable.length !== dirs.length) childEnv = { ...env, PATH: stable.join(":") };
    }
    if ((resourcesPath || childEnv.CGS_TOOLS_DIR?.trim()) && (platform === "win32" || (platform === "linux" && !env.APPIMAGE))) {
      const toolsDir = bundledToolsDir({ env: childEnv, resourcesPath });
      if (io.existsSync(toolsDir)) childEnv = withAppendedPath(childEnv, toolsDir, platform);
    }
    let read = found && await readVersion(found.path, childEnv);
    let bun;
    if (!found || read.needsBun) {
      const prepared = await prepareBun(childEnv);
      if (prepared.failure) return fail(...prepared.failure);
      bun = prepared.bun;
      childEnv = withBunPath(childEnv, bun, platform);
      if (!found && (platform === "darwin" || (platform === "linux" && env.APPIMAGE))) {
        const recovered = inspectInstall({ env: childEnv, platform, home, fs: io });
        found = recovered.winner;
        common.cgs = found?.path;
        common.shadowed = recovered.shadowed;
      }
      if (found) read = await readVersion(found.path, childEnv);
    }
    if (found) {
      if (!read.version) return fail("version_unreadable", `Could not read the version of ${found.path}.`, read.log);
      const managed = found.bunGlobal && !explicit;
      if (managed) writeMarker({ home, env, version: app?.getVersion?.() ?? "0.0.0", desktop: desktopExecutable({ app, env }), fs: io });
      sidecarEnvironment = childEnv;
      return set({ ...common, phase: "ready", version: read.version, managed });
    }
    // Installing an absent CLI does not authorize stopping another daemon. The sidecar checks the actual peer.
    set({ ...common, phase: "installing", progress: [INSTALL_COMMAND] });
    // Windows: the npm registry is raced, and the system proxy is handed to bun (ADR 0049 §2, §4). A registry the user configured for
    // the @cicori scope in bunfig.toml still wins over this default.
    // ADR 0053: the version is the newest formal GitHub Release, and only registries that have it take part in the race.
    const result = await installPackage({ bun, childEnv });
    if (result.failure) return fail(...result.failure);
    return finishInstall({ childEnv, common });
  }

  async function prepareBun(childEnv) {
    try {
      let bundled;
      for (const candidate of bunCandidates({ env: childEnv, platform, home, resourcesPath })) {
        if (!isFile(candidate, io, platform)) continue;
        const real = realpathOf(candidate, io);
        if (platform !== "linux" || !isAppImagePath(real, env)) return { bun: candidate };
        bundled ??= real;
      }
      if (toolchain?.bun && io.existsSync(toolchain.bun)) return { bun: toolchain.bun };
      if (platform === "darwin" || (platform === "linux" && env.APPIMAGE)) {
        const usable = (file) => path.isAbsolute(file) && isFile(file, io, platform)
          && (platform === "darwin" || !isAppImagePath(realpathOf(file, io), env));
        const shell = platform === "darwin" ? path.basename(childEnv.SHELL?.trim() || "zsh") : "bash";
        if (shell === "zsh" || shell === "bash") {
          const result = await runProcess({
            spawn,
            command: shell === "zsh" ? "/bin/zsh" : "/bin/bash",
            args: shell === "zsh" ? ["-ilc", "command -v bun"] : ["--noprofile", "-ic", "type -P bun"],
            env: { ...childEnv, HOME: home }, platform, timeoutMs: 2000,
          });
          const candidate = result.stdout.trimEnd().split("\n").at(-1);
          if (result.code === 0 && usable(candidate)) return { bun: candidate };
        }
        if (!bundled) {
          const choice = await chooseBun?.();
          if (choice?.file && usable(choice.file) && path.basename(choice.file) === "bun") return { bun: choice.file };
          if (!choice?.download) {
            return { failure: ["bun_missing", "No executable Bun was selected."] };
          }
        }
      }
      if (bundled) return { bun: await installBundledBun(bundled, { env, home }) };
      progress("bun was not found; installing it");
      const bun = await installBun({ pin, env, platform, arch, home, fetch: fetchFn, onProgress: progress });
      const check = await runProcess({ spawn, command: bun, args: ["--version"], env: childEnv, platform, timeoutMs: VERSION_TIMEOUT_MS });
      if (check.code === 0) return { bun };
      try {
        fs.rmSync(bun, { force: true });
      } catch {
        /* Keep the error from testing the executable. */
      }
      throw new BunInstallError("bun_install_failed", [check.stdout, check.stderr, check.error].filter(Boolean).join("\n") || "The downloaded Bun does not run.");
    } catch (error) {
      if (!(error instanceof BunInstallError)) throw error;
      return { failure: [error.code === "bun_unsupported" ? "bun_missing" : error.code, "Install bun (https://bun.sh) and retry.", error.message] };
    }
  }

  /**
   * `bun add -g` of the CLI. `version` pins it; without one, Windows takes the newest formal release (ADR 0053) and the other
   * platforms let bun resolve the registry's default. Resolves with `{ failure: [code, detail, log] }` for `fail(...)`.
   */
  async function installPackage({ bun, childEnv, version }) {
    let installEnv = childEnv;
    let spec = version ? `${CLI_PACKAGE}@${version}` : CLI_PACKAGE;
    if (toolchain) {
      try {
        const wanted = version ?? (await latestCliVersion({ fetch: fetchFn }));
        const serving = await registriesWithCli({ racer, registries: loadManifest({ env }).cgs.registries, version: wanted });
        const proxy = await proxyFor?.(serving[0]);
        installEnv = { ...childEnv, BUN_CONFIG_REGISTRY: serving[0], ...proxyEnv(proxy) };
        spec = `${CLI_PACKAGE}@${wanted}`;
        progress(`release ${wanted}; installing from ${serving[0]}`);
      } catch (error) {
        if (error instanceof CliReleaseError) return { failure: [error.code, error.message, error.log] };
        throw error;
      }
    }
    const result = await runProcess({
      spawn,
      command: bun,
      args: ["add", "-g", spec],
      env: installEnv,
      platform,
      timeoutMs: INSTALL_TIMEOUT_MS,
      onLine: progress,
    });
    if (result.code === 0) return {};
    const log = [result.stdout, result.stderr, result.error].filter(Boolean).join("\n");
    return { failure: [result.timedOut ? "install_failed" : classifyInstallFailure(log), `bun add -g ${spec} failed${result.timedOut ? " (timeout)" : ""}.`, log] };
  }

  /** Reads the version of what was just installed and records the desktop marker; the state becomes `ready` with it. */
  async function finishInstall({ childEnv, common }) {
    const after = inspectInstall({ env, platform, home, fs: io });
    const read = after.winner ? await readVersion(after.winner.path, childEnv) : { version: undefined, log: "cgs not found after install" };
    if (!read.version) {
      return set({
        ...common,
        phase: "error",
        code: "install_unverified",
        cgs: after.winner?.path,
        version: read.version,
        progress: state.progress,
        detail: `Could not verify the CLI at ${after.winner?.path ?? "no path"}.`,
        log: read.log,
      });
    }
    writeMarker({ home, env, version: app?.getVersion?.() ?? "0.0.0", desktop: desktopExecutable({ app, env }), fs: io });
    sidecarEnvironment = childEnv;
    return set({
      phase: "ready",
      progress: state.progress,
      cgs: after.winner.path,
      version: read.version,
      managed: true,
      shadowed: after.shadowed,
    });
  }

  const start = async () => {
    inflight ??= run().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };

  /**
   * Installs `version` over the CLI this app manages (ADR 0058), after the user confirmed the restart of the local service.
   * `beforeInstall` stops what runs from the old copy (the sidecar). Resolves with the state: `ready` and the new version, an
   * `error` page state, or the unchanged `ready` state when the user declined.
   */
  async function upgrade({ version, beforeInstall }) {
    if (inflight || state.phase !== "ready" || !state.managed) throw new Error("not_upgradable");
    inflight = (async () => {
      const inspection = inspectInstall({ env, platform, home, fs: io });
      const cgs = inspection.winner?.path;
      if (!cgs || cgs !== state.cgs) return fail("daemon_handoff_failed", "The CLI changed before the upgrade.");
      const launch = resolveCgsLauncher(cgs, { ...launchOptions, env: sidecarEnvironment });
      const module = launch.module ?? sidecarModuleFor(cgs, { platform, exists: io.existsSync });
      const control = path.join(path.dirname(module), "daemon-control.ts");
      const runControl = (...args) => controlDaemon({ launch, control, env: sidecarEnvironment, spawn, platform, guardModule, args });
      const hasControl = io.existsSync(control);
      let daemon;
      let usedControlProbe = false;
      if (hasControl) {
        const status = await probeDaemonViaControl(runControl);
        if (status.ok) {
          usedControlProbe = true;
          daemon = status.daemon;
        } else if (!status.error.includes("daemon_guard_required")) {
          return fail("daemon_handoff_failed", "Could not verify the running CGS daemon.", status.error);
        } else {
          const lock = path.join(daemonDir({ home, env }), "daemon.lock");
          if (io.existsSync(lock)) {
            return fail("daemon_handoff_failed", "Could not verify the running CGS daemon.", status.error);
          }
        }
      } else {
        const listening = await detectDaemon({ home, env, fs: io, platform });
        if (listening.running || platform === "win32" || env.CGS_DAEMON_TCP) {
          const status = await probeDaemonViaControl(runControl);
          if (!status.ok || (listening.running && !status.daemon)) {
            return fail("daemon_handoff_failed", "Could not verify the running CGS daemon.", status.error);
          }
          daemon = status.daemon;
        }
      }
      if (!await confirmRestart?.({ daemon })) return state;
      const prepared = await prepareBun(sidecarEnvironment);
      if (prepared.failure) return fail(...prepared.failure);
      const { bun } = prepared;
      const childEnv = withBunPath(sidecarEnvironment, bun, platform);
      const common = { progress: [], cgs: inspection.winner?.path, version: state.version, shadowed: inspection.shadowed };
      set({ ...common, phase: "installing", progress: [`${INSTALL_COMMAND}@${version}`] });
      // Do not leave the old sidecar reconnecting while we stop its daemon.
      await beforeInstall?.();
      if (daemon) {
        progress("stopping the local service");
        const stop = await runControl("shutdown", JSON.stringify(daemon));
        if (stop.code !== 0 && !stop.stderr.includes("daemon_not_running")) {
          return fail("daemon_handoff_failed", "The approved CGS daemon could not be stopped.", stop.stderr || stop.error);
        }
        const started = Date.now();
        let exited = false;
        while (Date.now() - started < DAEMON_EXIT_WAIT_MS) {
          if (usedControlProbe) {
            const current = await probeDaemonViaControl(runControl);
            if (!current.ok) return fail("daemon_handoff_failed", "Could not verify the running CGS daemon.", current.error);
            if (!current.daemon) {
              exited = true;
              break;
            }
            if (current.daemon.pid !== daemon.pid || current.daemon.build !== daemon.build || current.daemon.startedAt !== daemon.startedAt) {
              return fail("daemon_handoff_failed", "A new CGS daemon started before installation.");
            }
          } else if (!(await probeSocket(path.join(daemonDir({ home, env }), "daemon.sock"), platform))) {
            exited = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (!exited) {
          return fail("daemon_handoff_failed", "The approved CGS daemon could not be stopped.");
        }
      }
      if (usedControlProbe) {
        const preInstall = await probeDaemonViaControl(runControl);
        if (!preInstall.ok) return fail("daemon_handoff_failed", "Could not verify the running CGS daemon.", preInstall.error);
        if (preInstall.daemon) return fail("daemon_handoff_failed", "A new CGS daemon started before installation.");
      } else if ((await detectDaemon({ home, env, fs: io, platform })).running) {
        return fail("daemon_handoff_failed", "A new CGS daemon started before installation.");
      }
      const result = await installPackage({ bun, childEnv, version });
      if (result.failure) return fail(...result.failure);
      return finishInstall({ childEnv, common });
    })().finally(() => {
      inflight = undefined;
    });
    return inflight;
  }

  return {
    /** Current state; the first call of `start()` runs the sync. */
    state: () => state,
    sidecarEnvironment: () => sidecarEnvironment,
    start,
    upgrade,
    retry() {
      if (!inflight) void start();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** `shell` IPC: mirrored in desktop/preload.cjs and cgsconnect/local-channel.md §8. */
export const SHELL_SYNC = "cgs:shell:sync";

export function registerCliSyncIpc(ipcMain, sync) {
  ipcMain.handle(SHELL_SYNC, () => sync.state());
  ipcMain.on("cgs:shell:retry", () => sync.retry());
}
