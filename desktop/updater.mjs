// Desktop updates use the archive's generic feed on Windows/Linux and its Release API for manual DMG installs on macOS.
// Checks can run automatically; downloads and installs only happen on request. Development runs never check the network.
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { desktopSettingsFile, normalizeArchiveBaseUrl, readSettings, writeSettings } from "./resident.mjs";

export const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** `UpdaterStatus.phase`; the renderer type in src/desktop/protocol.ts mirrors this. */
const EMPTY_STATUS = { phase: "idle" };
const DEFAULT_ARCHIVE_URL = "https://dl.cnklp.cn";
const RELEASE_API = "/repos/CicoriOS/cgs-desktop/releases/latest";
const SESSION_HEADER = "X-Archive-Download-Session";
const FP_HASH = "cgs-desktop";

const require = createRequire(import.meta.url);

/** electron-updater is a production dependency; a missing module disables updates instead of breaking startup. */
export function loadAutoUpdater() {
  try {
    const module = require("electron-updater");
    return module?.autoUpdater;
  } catch {
    return undefined;
  }
}

const TEXT = {
  zh: {
    title: "重启并安装更新？",
    body: "有运行的会话会被中断。",
    detail: "安装会退出 CGS Desktop，重新打开后使用新版本。",
    install: "重启并安装",
    cancel: "取消",
  },
  en: {
    title: "Restart and install the update?",
    body: "Running sessions will be interrupted.",
    detail: "Installing quits CGS Desktop; it reopens on the new version.",
    install: "Restart and install",
    cancel: "Cancel",
  },
};

function textsFor(app) {
  const lang = app?.getPreferredSystemLanguages?.()[0] ?? "";
  return /^zh(?:[-_]|$)/i.test(lang) ? TEXT.zh : TEXT.en;
}

/**
 * What the update row shows: the network error code when there is one (electron-updater wraps it in the whole releases feed),
 * otherwise the first line of the message, cut short. The full text stays in the main process log.
 */
export function briefError(payload) {
  const text = payload instanceof Error ? payload.message : String(payload);
  const net = /net::ERR_[A-Z_]+/.exec(text);
  if (net) return net[0];
  const first = text.split(/\r?\n/)[0].trim();
  return first.length > 120 ? `${first.slice(0, 117)}...` : first;
}

export function reduceStatus(state, event, payload) {
  switch (event) {
    case "checking-for-update":
      return { phase: "idle" };
    case "update-available":
      return { phase: "available", version: payload?.version, percent: 0 };
    case "update-not-available":
      return { phase: "idle" };
    case "download-progress":
      return { phase: "downloading", version: state.version, percent: Math.round(Number(payload?.percent) || 0) };
    case "update-downloaded":
      return { phase: "downloaded", version: payload?.version ?? state.version, percent: 100 };
    case "error":
      // A failed check after a finished download keeps the downloaded state: the install is still valid.
      if (state.phase === "downloaded") return state;
      return { phase: "error", version: state.version, error: briefError(payload) };
    default:
      return state;
  }
}

function leadingZeroBits(bytes) {
  let bits = 0;
  for (const byte of bytes) {
    if (byte !== 0) return bits + Math.clz32(byte) - 24;
    bits += 8;
  }
  return bits;
}

async function solvePowChallenge(challenge, fpHash, difficulty, expiresAt) {
  if (typeof challenge !== "string" || !Number.isInteger(difficulty) || difficulty < 0 || difficulty > 255 || !Number.isFinite(expiresAt)) {
    throw new Error("Invalid download PoW challenge");
  }
  const prefix = createHash("sha256").update(`${challenge}:${fpHash}:`);
  for (let candidate = 0; ; candidate += 1) {
    if (candidate % 4096 === 0) {
      if (candidate !== 0) await setImmediate();
      if (Date.now() >= expiresAt) throw new Error("Download PoW challenge expired");
    }
    const nonce = String(candidate);
    if (leadingZeroBits(prefix.copy().update(nonce).digest()) >= difficulty) return nonce;
  }
}

const authRejected = (status) => status === 401 || status === 403;
const isRedirect = (status) => status === 301 || status === 302 || status === 307 || status === 308;
const sessionHeaders = (token) => token ? { [SESSION_HEADER]: token } : {};

function updaterAuthRejected(error) {
  // builder-util-runtime's full download reports HTTP status in a plain Error, unlike its metadata requests.
  return authRejected(error?.statusCode ?? error?.status) || /^Cannot download ".+", status (?:401|403):/.test(error?.message);
}

async function resolveDownloadSession({ assetUrl, archiveBaseUrl, fetchImpl, cachedSession }) {
  const { origin, pathname: desktopPath } = new URL(`${archiveBaseUrl}/desktop/`);
  let target = new URL(assetUrl);
  for (let redirects = 0; redirects < 5; redirects += 1) {
    const onArchive = target.origin === origin;
    const session = onArchive && cachedSession?.expiresAt > Date.now() && target.pathname.startsWith(desktopPath)
      && decodeURIComponent(target.pathname.slice(desktopPath.length)) === `${cachedSession.tag}/${cachedSession.file}`
      ? cachedSession
      : undefined;
    const response = await fetchImpl(target.href, { method: "HEAD", redirect: "manual", headers: sessionHeaders(session?.token) });
    if (!onArchive || response.type === "opaqueredirect") return { mode: "github" };
    if (isRedirect(response.status)) {
      const location = response.headers.get("location");
      if (location) {
        const next = new URL(location, target);
        if (next.origin !== origin) return { mode: "github" };
        target = next;
        continue;
      }
    }
    if (response.status === 200 || response.status === 206) {
      return { mode: "mirror", url: target.href, token: session?.token, session };
    }
    if (!authRejected(response.status)) throw new Error(`Download probe failed (HTTP ${response.status})`);

    // Real HEAD responses never carry the JSON error body. Fetch it without a session or following redirects.
    const details = response.body ? response : await fetchImpl(target.href, {
      redirect: "manual", headers: { Accept: "application/json" },
    });
    if (isRedirect(details.status) || details.type === "opaqueredirect") return { mode: "github" };
    if (!authRejected(details.status)) {
      await details.body?.cancel();
      throw new Error(`Download probe failed (HTTP ${response.status})`);
    }
    const { error } = await details.json();
    const { code, tag, file, challenge_url: challengeUrl } = error ?? {};
    if (code !== "download_pow_required" || typeof tag !== "string" || typeof file !== "string"
      || challengeUrl !== "/desktop/pow/challenge") throw new Error(`Download probe failed (HTTP ${details.status})`);

    const post = (endpoint, payload) => fetchImpl(`${archiveBaseUrl}/desktop/pow/${endpoint}`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const issued = await post("challenge", { tag, file });
    if (issued.status === 403 && (await issued.json()).error?.code === "pow_not_required_overseas") return { mode: "github" };
    if (!issued.ok) throw new Error(`Download PoW challenge failed (HTTP ${issued.status})`);
    const { challenge, difficulty, expires_at: expiresAt } = await issued.json();
    const nonce = await solvePowChallenge(challenge, FP_HASH, difficulty, Date.parse(expiresAt));
    const verified = await post("verify", { tag, file, challenge, fp_hash: FP_HASH, nonce });
    if (!verified.ok) throw new Error(`Download PoW verification failed (HTTP ${verified.status})`);
    const { token, expires_at: sessionExpiry } = await verified.json();
    const expires = Date.parse(sessionExpiry);
    if (typeof token !== "string" || !token || !(expires > Date.now())) throw new Error("Invalid archive download session");
    return { mode: "mirror", url: target.href, token, session: { token, tag, file, expiresAt: expires } };
  }
  throw new Error("Too many archive download redirects");
}

// Only stable releases are offered. At equal core versions a stable release supersedes a prerelease build.
const VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function newerRelease(tag, current) {
  const release = typeof tag === "string" ? VERSION.exec(tag) : null;
  const installed = VERSION.exec(current);
  if (!release || release[4] || !installed) return undefined;
  for (let i = 1; i <= 3; i += 1) {
    const a = BigInt(release[i]);
    const b = BigInt(installed[i]);
    if (a !== b) return a > b ? release.slice(1, 4).join(".") : undefined;
  }
  return installed[4] ? release.slice(1, 4).join(".") : undefined;
}

function releaseDmg(assets) {
  if (!Array.isArray(assets)) return undefined;
  const dmgs = assets.filter((asset) => typeof asset?.name === "string" && /^[^/\\\0]+\.dmg$/i.test(asset.name));
  const arm64 = dmgs.filter((asset) => /arm64/i.test(asset.name));
  const asset = arm64.length === 1 ? arm64[0] : dmgs.length === 1 ? dmgs[0] : undefined;
  const url = typeof asset?.browser_download_url === "string" ? URL.parse(asset.browser_download_url) : null;
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) return undefined;
  return { url: url.href, name: asset.name, size: Number.isSafeInteger(asset.size) && asset.size > 0 ? asset.size : 0 };
}

/**
 * `updater` preload API implementation (cgsconnect/local-channel.md §8). `shutdownHost` stops the sidecar before
 * `quitAndInstall` so the daemon lease is released rather than dropped when the process disappears.
 */
export function createUpdater({
  app,
  autoUpdater,
  requestHost,
  dialog,
  shell,
  shutdownHost,
  platform = process.platform,
  archiveBaseUrl: configuredArchiveUrl,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  settingsFile,
  intervalMs = CHECK_INTERVAL_MS,
} = {}) {
  const file = settingsFile ?? desktopSettingsFile(app);
  let settings = readSettings(file);
  const archiveBaseUrl = normalizeArchiveBaseUrl(env.CGS_ARCHIVE_URL) ?? settings.archiveBaseUrl
    ?? normalizeArchiveBaseUrl(configuredArchiveUrl) ?? DEFAULT_ARCHIVE_URL;
  const feed = `${archiveBaseUrl}/desktop`;
  const enabled = Boolean(app?.isPackaged) && env.CGS_UPDATER !== "0";
  const manualInstall = platform === "darwin";
  const updater = enabled && !manualInstall ? (autoUpdater ?? loadAutoUpdater()) : undefined;
  const active = enabled && (manualInstall || Boolean(updater));
  const texts = textsFor(app);
  const listeners = new Set();
  let state = { ...EMPTY_STATUS };
  let assetUrl;
  let dmg;
  let cachedSession;
  let headerGuardInstalled = false;
  let macCheck;
  let timer;

  const publish = (next) => {
    state = next;
    for (const listener of listeners) listener({ ...state });
    return state;
  };
  const emit = (event, payload) => publish(reduceStatus(state, event, payload));

  if (updater) {
    for (const event of ["checking-for-update", "update-available", "update-not-available", "download-progress", "update-downloaded", "error"]) {
      updater.on(event, (payload) => {
        if (event === "update-available") {
          const installer = payload?.files?.[0]?.url ?? payload?.path;
          assetUrl = installer ? new URL(installer, `${feed}/`).href : undefined;
        }
        // downloadUpdate also rejects; report only the final failure after any auth retry.
        if (event !== "error" || state.phase !== "downloading") emit(event, payload);
      });
    }
    updater.setFeedURL?.({ provider: "generic", url: feed });
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowPrerelease = false;
  }

  async function checkMac(current) {
    publish(EMPTY_STATUS);
    const response = await fetchImpl(`${archiveBaseUrl}${RELEASE_API}`);
    if (!response.ok) throw new Error(`Release check failed (HTTP ${response.status})`);
    const release = await response.json();
    const version = !release.draft && !release.prerelease ? newerRelease(release.tag_name, current) : undefined;
    dmg = version ? releaseDmg(release.assets) : undefined;
    if (dmg) publish({ phase: "available", version, percent: 0, manualInstall: true });
  }

  async function check() {
    const current = app?.getVersion?.() ?? "0.0.0";
    if (!active) return { version: current };
    if (state.phase === "downloading" || state.phase === "downloaded") {
      return { version: current, available: state.version };
    }
    try {
      if (manualInstall) {
        macCheck ??= checkMac(current).finally(() => { macCheck = undefined; });
        await macCheck;
      } else {
        await updater.checkForUpdates();
      }
    } catch (error) {
      console.error(`[updater] check failed: ${error instanceof Error ? error.stack : error}`);
      emit("error", error);
      throw error;
    }
    return {
      version: current,
      available: state.phase === "available" || state.phase === "downloading" || state.phase === "downloaded" ? state.version : undefined,
    };
  }

  async function sessionFor(url) {
    const result = await resolveDownloadSession({ assetUrl: url, archiveBaseUrl, fetchImpl, cachedSession });
    cachedSession = result.session;
    return result;
  }

  async function downloadWithUpdater() {
    if (!assetUrl) return updater.downloadUpdate();

    for (let attempt = 0; ; attempt += 1) {
      const { token } = await sessionFor(assetUrl);
      if (token && !headerGuardInstalled) {
        // electron-updater follows redirects during differential downloads. Its own network session keeps this
        // guard separate from application traffic even if routing changes after the HEAD probe.
        const origin = new URL(archiveBaseUrl).origin;
        updater.netSession?.webRequest.onBeforeSendHeaders(({ url, requestHeaders }, callback) => {
          if (new URL(url).origin !== origin) {
            for (const name of Object.keys(requestHeaders)) {
              if (name.toLowerCase() === SESSION_HEADER.toLowerCase()) delete requestHeaders[name];
            }
          }
          callback({ requestHeaders });
        });
        headerGuardInstalled = true;
      }
      updater.requestHeaders = sessionHeaders(token);
      try {
        await updater.downloadUpdate();
        return;
      } catch (error) {
        if (attempt !== 0 || !updaterAuthRejected(error)) throw error;
        cachedSession = undefined;
      } finally {
        updater.requestHeaders = {};
      }
    }
  }

  async function fetchDmg(url) {
    for (let attempt = 0; ; attempt += 1) {
      const { mode, url: target = url, token } = await sessionFor(url);
      let response = await fetchImpl(target, { headers: sessionHeaders(token), redirect: token ? "manual" : "follow" });
      if (token && (isRedirect(response.status) || response.type === "opaqueredirect")) {
        await response.body?.cancel();
        response = await fetchImpl(target, { redirect: "follow" });
      }
      if (attempt !== 0 || mode !== "mirror" || !authRejected(response.status)) return response;
      await response.body?.cancel();
      cachedSession = undefined;
    }
  }

  async function downloadDmg(version) {
    const { url, name, size } = dmg;
    const dir = app.getPath("downloads");
    await mkdir(dir, { recursive: true });
    const downloadedPath = path.join(dir, name);
    const partPath = path.join(dir, `.${randomUUID()}.part`);
    const response = await fetchDmg(url);
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error(`DMG download failed (HTTP ${response.status})`);
    }
    const total = size || Number(response.headers.get("content-length"));
    let bytes = 0;
    const downloadedBytes = async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.byteLength;
        if (total > 0) {
          const percent = Math.min(99, Math.floor(bytes * 100 / total));
          if (percent !== state.percent) publish({ phase: "downloading", version, percent, manualInstall: true });
        }
        yield chunk;
      }
    };
    try {
      await pipeline(response.body, downloadedBytes, createWriteStream(partPath, { flags: "wx" }));
      if (size && bytes !== size) throw new Error(`DMG download size mismatch (expected ${size}, received ${bytes})`);
      await rename(partPath, downloadedPath);
    } catch (error) {
      await rm(partPath, { force: true });
      throw error;
    }
    publish({ phase: "downloaded", version, percent: 100, manualInstall: true, downloadedPath });
  }

  async function download() {
    if (!active || state.phase !== "available") return;
    const { version } = state;
    publish({ ...state, phase: "downloading" });
    try {
      if (manualInstall) await downloadDmg(version);
      else await downloadWithUpdater();
    } catch (error) {
      emit("error", error);
      throw error;
    }
  }

  async function runningCount() {
    try {
      const answer = await requestHost("/api/children");
      const body = answer?.body;
      const children = body && typeof body === "object" && "children" in body ? body.children : undefined;
      if (!Array.isArray(children)) return 0;
      return children.filter((child) => child && typeof child === "object" && "ring" in child && child.ring !== "idle").length;
    } catch {
      return 0;
    }
  }

  async function install() {
    if (!active || state.phase !== "downloaded") return;
    if (manualInstall) {
      const { downloadedPath } = state;
      if (await shell.openPath(downloadedPath)) shell.showItemInFolder(downloadedPath);
      return;
    }
    const count = await runningCount();
    if (count > 0) {
      const options = {
        type: "warning",
        buttons: [texts.install, texts.cancel],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: texts.title,
        message: texts.body,
        detail: texts.detail,
      };
      const answer = await dialog.showMessageBox(options);
      if (answer.response !== 0) return;
    }
    // Release the sidecar and its daemon lease first; quitAndInstall then replaces the app while nothing is writing.
    await shutdownHost?.();
    updater.quitAndInstall(false, true);
  }

  function startTimer() {
    clearInterval(timer);
    timer = undefined;
    if (!active || settings.autoCheck !== true) return;
    timer = setInterval(() => void check().catch(() => {}), intervalMs);
    timer.unref?.();
  }

  return {
    start() {
      // Only the startup check is gated by the setting; the settings screen can always ask explicitly.
      if (!active || settings.autoCheck !== true) return;
      void check().catch(() => {});
      startTimer();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
    check,
    download,
    install,
    status: () => ({ ...state }),
    getAutoCheck: async () => settings.autoCheck === true,
    setAutoCheck: async (next) => {
      settings = writeSettings(file, { autoCheck: next === true });
      startTimer();
      if (settings.autoCheck === true) void check().catch(() => {});
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** When a development build is running, updates are deliberately off. */
    enabled: () => active,
  };
}

/** `updater` IPC, mirrored in desktop/preload.cjs. */
export const UPDATER_CHANNELS = {
  check: "cgs:updater:check",
  getAutoCheck: "cgs:updater:getAutoCheck",
  setAutoCheck: "cgs:updater:setAutoCheck",
  status: "cgs:updater:status",
  download: "cgs:updater:download",
  install: "cgs:updater:install",
  changed: "cgs:updater:changed",
};

export function registerUpdaterIpc(ipcMain, updater) {
  ipcMain.handle(UPDATER_CHANNELS.check, () => updater.check());
  ipcMain.handle(UPDATER_CHANNELS.getAutoCheck, () => updater.getAutoCheck());
  ipcMain.handle(UPDATER_CHANNELS.setAutoCheck, (_event, enabled) => updater.setAutoCheck(enabled === true));
  ipcMain.handle(UPDATER_CHANNELS.status, () => updater.status());
  ipcMain.handle(UPDATER_CHANNELS.download, () => updater.download());
  ipcMain.handle(UPDATER_CHANNELS.install, () => updater.install());
}
