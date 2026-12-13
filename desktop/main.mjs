// The Electron shell: a window around the web client and nothing else. All UI is the Vite + React app in src/, so every change to the
// web client shows up here unchanged (architecture.md: the main process only supervises).
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ClipboardItem, clipboard, crashReporter, dialog, ipcMain, Menu, nativeImage, net, Notification, protocol, screen, session, shell, Tray } from "electron";
import packageMetadata from "../package.json" with { type: "json" };
import { APP_URL, handleAppRequests, registerAppScheme } from "./app-protocol.mjs";
import { registerArchiveIpc } from "./archive.mjs";
import { registerRemoteBroker } from "./remote-broker.mjs";
import { SHELL_SYNC, createCliSync, registerCliSyncIpc, restartConfirmer } from "./cli-sync.mjs";
import { CORE_CHANNELS, createCoreUpdate, registerCoreUpdateIpc } from "./core-update.mjs";
import { startDesktopCrashReporter } from "./crash-reporter.mjs";
import { prepareLocalHost, requestHost, shutdownLocalHost, startLocalHost } from "./host-ipc.mjs";
import { createImagePreview } from "./image-preview.mjs";
import { resolveBun, withAppendedPath } from "./platform.mjs";
import { bundledToolsDir } from "./toolchain/paths.mjs";
import { startDesktopPlugins } from "./plugins/desktop.mjs";
import { pluginScheme } from "./plugins/surfaces.mjs";
import { createTabWindows } from "./tab-windows.mjs";
import { registerReportIpc } from "./report-ipc.mjs";
import { startResident } from "./resident.mjs";
import { safeSend, trackWebContents } from "./safe-send.mjs";
import { createUpdater, registerUpdaterIpc } from "./updater.mjs";
import { registerWorkspaceIpc } from "./workspace.mjs";

const mac = process.platform === "darwin";
const admitted = !mac || !app.isPackaged || macAppIsInstalled();

/** Only a bundle directly inside one of the two Applications directories is installed (ADR 0094 §2). */
function macAppIsInstalled() {
  const { dirname, basename, extname, join } = path.posix;
  const bundleParent = (exe) => {
    const macOS = dirname(exe);
    const contents = dirname(macOS);
    const bundle = dirname(contents);
    if (basename(macOS) === "MacOS" && basename(contents) === "Contents" && extname(bundle) === ".app") return dirname(bundle);
  };
  try {
    const exe = app.getPath("exe");
    const parent = bundleParent(exe);
    const home = app.getPath("home");
    if (parent !== "/Applications" && parent !== join(home, "Applications")) return false;
    const realParent = bundleParent(fsSync.realpathSync(exe));
    return realParent === "/Applications" || realParent === join(fsSync.realpathSync(home), "Applications");
  } catch {
    return false;
  }
}

// A packaged app loads the built page from disk; the dev shell passes its Vite URL in CGS_DEV_URL.
const devUrl = process.env.CGS_DEV_URL;
if (!devUrl && !app.isPackaged) {
  console.error("CGS_DEV_URL is not set: start the shell with `bun run desktop`.");
  app.exit(1);
}
// A packaged app serves dist/ over `cgs://`; modules cannot load from file:// (see app-protocol.mjs).
const distRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const url = devUrl ?? APP_URL;
/** `?demo` is in-memory: no sidecar, so the demo dev shell never touches the real daemon. */
const demo = new URL(url).searchParams.has("demo");
const guardModule = app.isPackaged
  ? path.join(`${app.getAppPath()}.unpacked`, "desktop", "runtime", "guarded-worker.mjs")
  : fileURLToPath(new URL("./runtime/guarded-worker.mjs", import.meta.url));

if (app.isPackaged && packageMetadata.cgsBaseUrl && !process.env.CGS_BASE_URL?.trim()) {
  process.env.CGS_BASE_URL = packageMetadata.cgsBaseUrl;
}
if (process.platform === "win32" || (process.platform === "linux" && !process.env.APPIMAGE)) {
  const toolsDir = bundledToolsDir({ env: process.env, resourcesPath: process.resourcesPath });
  if (fsSync.existsSync(toolsDir)) {
    Object.assign(process.env, withAppendedPath(process.env, toolsDir, process.platform));
  }
}

const ownsInstance = admitted && app.requestSingleInstanceLock();
if (admitted) {
  if (!ownsInstance) app.exit(0);
  if (app.isPackaged) registerAppScheme(protocol, demo ? [] : [pluginScheme]);
  else if (!demo) protocol.registerSchemesAsPrivileged([pluginScheme]);
}

let plugins;
const crashReports = ownsInstance && !demo
  ? startDesktopCrashReporter({
      app, crashReporter,
      quit: () => { resident.allowQuit(); app.quit(); },
    })
  : undefined;
const mainWindows = new Set();
const unresponsiveWindows = new Set();
const rendererCrashes = new WeakMap();
app.on("will-quit", (event) => {
  if (!plugins) return;
  const stopping = plugins.shutdown();
  plugins = undefined;
  event.preventDefault();
  void stopping.catch(console.error).finally(() => app.quit());
});

const broadcast = (channel, ...args) => {
  for (const win of mainWindows) safeSend(win.webContents, channel, ...args);
};

// CLI sync runs first (ADR 0046 §3): the sidecar starts only with the CLI copy it validated. The page subscribes to the
// sync state through `window.cgsDesktop.shell`, so a failure has its own page instead of a dead link.
// `net.fetch` follows the system proxy, which the bun download needs where GitHub is only reachable through one. `resolveProxy` hands
// the same (WinINet) proxy to the child processes that cannot read it themselves: aria2c, bun, pip and rustup (ADR 0049 §2).
const confirmRestart = restartConfirmer({ app, dialog });
const BUN_PROMPT = {
  en: { message: "Bun was not found", detail: "Choose an existing bun executable, or allow CGS Desktop to download and install Bun.", buttons: ["Choose Bun…", "Download Bun", "Cancel"] },
  zh: { message: "找不到 Bun", detail: "请选择已有的 bun 可执行文件，或允许 CGS Desktop 下载并安装 Bun。", buttons: ["选择 Bun…", "下载 Bun", "取消"] },
};
const sync = demo || !admitted
  ? undefined
  : createCliSync({
      app,
      env: process.env,
      confirmRestart,
      chooseBun: async () => {
        const text = BUN_PROMPT[app.getLocale().startsWith("zh") ? "zh" : "en"];
        const { response } = await dialog.showMessageBox({ type: "question", ...text, defaultId: 0, cancelId: 2 });
        if (response === 1) return { download: true };
        if (response !== 0) return;
        const { filePaths } = await dialog.showOpenDialog({ title: text.buttons[0], properties: ["openFile", "showHiddenFiles"] });
        return { file: filePaths[0] };
      },
      guardModule,
      fetch: (...args) => net.fetch(...args),
      resolveProxy: (target) => session.defaultSession.resolveProxy(target),
    });
let hostStarted = false;
/** An upgrade of the core stops the sidecar, which cannot start again in this process: the app restarts once the CLI is usable (ADR 0058). */
let hostStoppedForUpgrade = false;
/** The sidecar starts exactly once, when the CLI sync reports a usable CLI (also after a retry from its error page). */
function startHostFromSync(state) {
  if (hostStoppedForUpgrade && state.phase === "ready") {
    resident.allowQuit();
    app.relaunch();
    app.quit();
    return;
  }
  if (hostStarted || state.phase !== "ready") return;
  hostStarted = true;
  startLocalHost({
    cgs: state.cgs,
    env: sync.sidecarEnvironment(),
    guardModule,
    confirmTakeover: (daemon, opts) => confirmRestart({ takeover: true, daemon, ...opts }),
    onStatus: (status) => plugins?.hostStatus(status),
    onEvent: (name, data) => plugins?.hostEvent(name, data),
    onCrash: (details) => void crashReports?.sidecar(details),
  });
  void plugins?.start().catch((error) => console.error("Desktop plugins:", error));
}
if (sync) {
  registerCliSyncIpc(ipcMain, sync);
  sync.subscribe((state) => {
    broadcast(SHELL_SYNC, state);
    startHostFromSync(state);
  });
}

// Tray, close-to-background, quit confirmation and background notifications (ADR 0046 §5, ADR 0084 §3).
const resident = startResident({
  app,
  Tray,
  Menu,
  Notification,
  dialog,
  ipcMain,
  nativeImage,
  requestHost,
  env: process.env,
  createWindow,
  getWindows: () => mainWindows,
  windowFromSender: (sender) => BrowserWindow.fromWebContents(sender),
  isWindowUnresponsive: (win) => unresponsiveWindows.has(win),
});
const updater = createUpdater({
  app, requestHost, dialog, shell,
  shutdownHost: async () => { await shutdownLocalHost(); resident.allowQuit(); },
  platform: process.platform,
  arch: process.arch,
  archiveBaseUrl: packageMetadata.archiveBaseUrl,
  fetch: net ? (...args) => net.fetch(...args) : undefined,
});
registerUpdaterIpc(ipcMain, updater);
updater.subscribe((status) => broadcast("cgs:updater:changed", status));

// The core (cgscli): checked at startup, upgraded only when the user presses the button (ADR 0058).
const coreUpdate = sync
  ? createCoreUpdate({
      sync,
      fetch: (...args) => net.fetch(...args),
      autoCheck: () => updater.getAutoCheck(),
      stopHost: shutdownLocalHost,
      onHostStopped: () => {
        hostStoppedForUpgrade = true;
      },
    })
  : undefined;
if (coreUpdate) {
  registerCoreUpdateIpc(ipcMain, coreUpdate);
  coreUpdate.subscribe((status) => broadcast(CORE_CHANNELS.changed, status));
}

// The standalone image preview window (ADR 0071): one child, reused for every image the page opens. It lives beside the main
// window, keeps its own minimal preload, and loads only the built preview page; the renderer never names a file path.
const imagePreview = createImagePreview({
  app,
  BrowserWindow,
  ClipboardItem,
  ipcMain,
  dialog,
  clipboard,
  screen,
  preload: path.join(path.dirname(fileURLToPath(import.meta.url)), "image-preview-preload.cjs"),
  pageUrl: new URL("preview.html", url).href,
});
app.on("will-quit", () => imagePreview.destroy());

// Multi-window tabs (ADR 0066 §5): the main process keeps the per-window tab registry, the payload a torn-off window
// starts from, and the drag/drop handoff. `createWindow` is declared below and creates the actual BrowserWindow.
const tabWindows = createTabWindows({ ipcMain, screen, createWindow });
tabWindows.registerIpc();

app.on("second-instance", () => {
  const [win] = mainWindows;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
});

/**
 * Frosted glass behind the sidebar comes from the OS: macOS vibrancy, Windows 11 acrylic. Linux has no window-level blur that Electron can
 * ask for (compositors differ and none exposes it), so there the sidebar stays a solid tint; the page tells the two apart by `glass`.
 */
function glassOptions() {
  if (mac) return { vibrancy: "sidebar", visualEffectState: "active", backgroundColor: "#00000000" };
  if (process.platform === "win32" && Number(os.release().split(".")[2]) >= 22621) return { backgroundMaterial: "acrylic", backgroundColor: "#00000000" };
  return undefined;
}

// The window buttons the page draws. Each acts on the window that asked.
const windowOf = (event) => BrowserWindow.fromWebContents(event.sender);
ipcMain.on("window:minimize", (event) => windowOf(event)?.minimize());
ipcMain.on("window:toggleMaximize", (event) => {
  const win = windowOf(event);
  if (win) win.isMaximized() ? win.unmaximize() : win.maximize();
});
ipcMain.on("window:close", (event) => windowOf(event)?.close());
// The window stays hidden while the app starts (CLI sync, sidecar, sign-in check): the page asks for it once it has something to show,
// so nobody watches "connecting" pages. There is no timer that shows it anyway: a normal start is silent however long it takes, and
// only an update or install (progress), a failure, or the login page asks for the window. Launching the app again, or the tray, shows it.
function reveal(win) {
  if (!win || win.isDestroyed() || win.isVisible() || win.isMinimized()) return;
  win.show();
  win.focus();
}
ipcMain.on("window:reveal", (event) => reveal(windowOf(event)));

// The desktop starts compact and only expands for the workspace. Returning from a gate restores the previous workspace size.
const COMPACT = { width: 460, height: 660, minWidth: 380, minHeight: 520 };
const FULL = { width: 1360, height: 880, minWidth: 420, minHeight: 520 };
const beforeCompact = new WeakMap();
function resizeCompact(win) {
  win.setMinimumSize(COMPACT.minWidth, COMPACT.minHeight);
  win.setSize(COMPACT.width, COMPACT.height);
  win.center();
}
ipcMain.on("window:compact", (event, compact) => {
  const win = windowOf(event);
  if (!win || win.isDestroyed() || (compact && tabWindows.isTabWindow(win))) return;
  if (compact === beforeCompact.has(win)) return;
  if (compact) {
    if (win.isMaximized()) win.unmaximize();
    const wasFullscreen = mac && win.isFullScreen();
    beforeCompact.set(win, wasFullscreen ? win.getNormalBounds() : win.getBounds());
    win.setMaximizable(false);
    if (wasFullscreen) {
      // macOS cannot resize a fullscreen window until the native transition has finished.
      win.once("leave-full-screen", () => {
        if (!win.isDestroyed() && beforeCompact.has(win)) resizeCompact(win);
      });
      win.setFullScreen(false);
    } else {
      resizeCompact(win);
    }
    if (mac) win.setFullScreenable(false);
  } else {
    const before = beforeCompact.get(win) ?? { width: FULL.width, height: FULL.height };
    beforeCompact.delete(win);
    win.setMaximizable(true);
    if (mac) win.setFullScreenable(true);
    win.setMinimumSize(FULL.minWidth, FULL.minHeight);
    win.setSize(before.width, before.height);
    win.center();
  }
});
ipcMain.handle("window:isMaximized", (event) => windowOf(event)?.isMaximized() ?? false);

// Which of the dropped paths are folders (the page only gets File objects, which cannot tell).
ipcMain.handle("fs:areDirectories", (_event, paths) =>
  Promise.all(paths.map((p) => fs.stat(p).then((st) => st.isDirectory(), () => false))),
);

// Files and Git for the right panel (`WorkspaceApi`): Node fs plus the git CLI, so the work stays in the main process.
registerWorkspaceIpc(ipcMain);
// Session archive/trash (ADR 0069): the host validates and main moves the file to the OS trash; the page never names a file.
registerArchiveIpc(ipcMain, { shell, requestHost });
if (!demo) {
  registerRemoteBroker({ ipcMain, BrowserWindow, mainWindows, url });
  registerReportIpc({
    ipcMain,
    BrowserWindow,
    app,
    pageUrl: url,
    getRuntime: () => ({ env: sync?.sidecarEnvironment() ?? process.env, cgs: sync?.state().cgs }),
  });
}

function createWindow({ full = false, tabWindow = false, initialPayload } = {}) {
  const glass = glassOptions();
  const expanded = tabWindow || full || demo;
  const win = new BrowserWindow({
    ...(expanded ? FULL : COMPACT),
    maximizable: expanded,
    title: "CGS Desktop",
    show: false,
    // Keep native traffic lights on macOS; the other platforms draw their own window controls.
    ...(mac ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 12, y: 19 }, fullscreenable: expanded } : { frame: false }),
    ...glass,
    webPreferences: {
      preload: path.join(path.dirname(fileURLToPath(import.meta.url)), "preload.cjs"),
      additionalArguments: [
        ...(glass ? ["--cgs-glass"] : []),
        ...(tabWindow ? ["--cgs-tab-window"] : []),
        ...(plugins ? ["--cgs-desktop-plugins"] : []),
        `--cgs-app-version=${app.getVersion()}`,
        `--cgs-system-locale=${app.getPreferredSystemLanguages()[0] ?? ""}`,
      ],
      contextIsolation: true,
      sandbox: true,
    },
  });
  mainWindows.add(win);
  trackWebContents(win.webContents);
  tabWindows.register(win, { tabWindow });
  plugins?.attach(win);
  if (initialPayload) tabWindows.setInitial(win, initialPayload);
  // A torn-off window starts at FULL size and never takes the compact first-run gate (ADR 0066 §5.1).
  if (!demo && !tabWindow) beforeCompact.set(win, FULL);
  for (const event of ["maximize", "unmaximize"]) win.on(event, () => safeSend(win.webContents, "window:maximized", win.isMaximized()));
  win.on("unresponsive", () => {
    console.warn("[desktop] window unresponsive");
    unresponsiveWindows.add(win);
  });
  win.on("responsive", () => {
    unresponsiveWindows.delete(win);
  });
  win.webContents.on("did-start-loading", () => {
    unresponsiveWindows.delete(win);
  });
  win.webContents.on("render-process-gone", async (_event, details) => {
    unresponsiveWindows.delete(win);
    if (details?.reason === "clean-exit" || win.isDestroyed()) return;
    console.error("[desktop] renderer gone:", details);
    if (await crashReports?.renderer(details) || win.isDestroyed()) return;
    const now = Date.now();
    const recent = (rendererCrashes.get(win) ?? []).filter((at) => now - at < 30_000);
    recent.push(now);
    rendererCrashes.set(win, recent);
    if (recent.length < 2) {
      setImmediate(() => {
        if (!win.isDestroyed()) void win.loadURL(url);
      });
      return;
    }
    const zh = /^zh(?:[-_]|$)/i.test(app.getPreferredSystemLanguages()[0] ?? app.getLocale());
    void dialog.showMessageBox(win, {
      type: "error",
      title: zh ? "窗口已停止运行" : "Window stopped unexpectedly",
      message: zh ? `渲染进程意外退出（${details?.reason ?? "unknown"}）。` : `The renderer process exited unexpectedly (${details?.reason ?? "unknown"}).`,
      buttons: zh ? ["重新加载", "关闭窗口"] : ["Reload", "Close window"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    }).then(({ response }) => {
      if (win.isDestroyed()) return;
      if (response === 0) {
        rendererCrashes.set(win, []);
        void win.loadURL(url);
      } else {
        win.destroy();
      }
    }).catch(() => {});
  });
  // Links leave the app: the window only ever shows the client. A `file:` link (the agent cites local paths) opens with
  // the system's default handler for that file.
  const openLink = (target) => {
    if (/^https?:/i.test(target)) void shell.openExternal(target);
    else if (/^file:/i.test(target)) {
      let file;
      try {
        file = fileURLToPath(target);
      } catch {
        return; // A malformed or non-local file URL has nothing to open.
      }
      void shell.openPath(file).then((error) => {
        if (error) console.warn(`[desktop] cannot open ${file}: ${error}`);
      });
    }
  };
  const origin = new URL(url).origin;
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    openLink(target);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, target) => {
    if (new URL(target).origin !== origin) {
      event.preventDefault();
      openLink(target);
    }
  });
  // The demo has no startup to wait for.
  if (demo) win.once("ready-to-show", () => reveal(win));
  // A real close takes the preview with it once no app window is left; another tab window closing leaves it alone.
  win.on("closed", () => {
    mainWindows.delete(win);
    unresponsiveWindows.delete(win);
    if (!mainWindows.size) imagePreview.destroy();
  });
  void win.loadURL(url);
  return win;
}

app.whenReady().then(async () => {
  if (!admitted) {
    const zh = /^zh(?:[-_]|$)/i.test(app.getPreferredSystemLanguages()[0] ?? app.getLocale());
    dialog.showErrorBox(
      zh ? "请先安装 CGS Desktop" : "Install CGS Desktop first",
      zh ? "请将 CGS Desktop 拖入「应用程序」或个人目录下的「应用程序」，然后重新打开。"
        : "Drag CGS Desktop into Applications or your home folder’s Applications folder, then open it again.",
    );
    resident.allowQuit();
    app.quit();
    return;
  }
  if (!ownsInstance) return;
  if (app.isPackaged) handleAppRequests({ protocol, root: distRoot });
  if (!demo) prepareLocalHost();
  if (crashReports) app.on("will-quit", crashReports.gracefulQuit);
  if (await crashReports?.ready()) return;
  if (crashReports) {
    app.on("render-process-gone", (_event, contents, details) => {
      if (![...mainWindows].some((win) => !win.isDestroyed() && win.webContents === contents)) {
        void crashReports.renderer(details);
      }
    });
  }
  if (!demo) {
    // The Bun broker reads real files, not Electron's virtual ASAR filesystem.
    plugins = startDesktopPlugins({
      app, BrowserWindow, dialog, ipcMain, session, screen, requestHost, pageUrl: url,
      runtimeDir: app.isPackaged
        ? path.join(`${app.getAppPath()}.unpacked`, "desktop", "plugins")
        : fileURLToPath(new URL("./plugins/", import.meta.url)),
      stateDir: path.join(os.homedir(), ".cgs", "desktop"),
      resolveBun: () => resolveBun({ env: sync ? sync.sidecarEnvironment() : process.env }),
      fetch: (...args) => net.fetch(...args),
    });
  }
  resident.attach(createWindow());
  void resident.start();
  updater.start();
  // The sidecar waits for the CLI sync; a failure shows its page and `shell.retry` runs the same start path again.
  if (sync) void sync.start();
  coreUpdate?.start();
});

app.on("window-all-closed", () => {
  // The Dock or tray can bring a closed window back; without either, closing the last window ends the app.
  if (!resident.stayResident()) app.quit();
});
