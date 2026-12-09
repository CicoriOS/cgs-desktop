import { EventEmitter } from "node:events";
import { afterEach, expect, test, vi } from "vitest";

const realPlatform = process.platform;
const home = "/Users/test";
const exeIn = (bundle) => `${bundle}/Contents/MacOS/cgs-desktop`;

afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
  vi.unstubAllEnvs();
});

async function launchMac(bundle, { packaged = true, resolved = bundle } = {}) {
  vi.resetModules();
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.stubEnv("CGS_DEV_URL", packaged ? undefined : "http://127.0.0.1/?demo");
  vi.stubEnv("CGS_TRAY", "0");
  vi.stubEnv("CGS_UPDATER", undefined);
  vi.stubEnv("CGS_ARCHIVE_URL", "https://archive.test");
  const startSync = vi.fn();
  const createCliSync = vi.fn(() => ({ start: startSync, subscribe() {}, state: () => ({ phase: "checking" }) }));
  vi.doMock("../../desktop/cli-sync.mjs", async (original) => ({ ...(await original()), createCliSync }));
  vi.doMock("../../desktop/plugins/desktop.mjs", () => ({ startDesktopPlugins: () => ({ attach() {} }) }));
  vi.doMock("node:fs", async (original) => {
    const fs = await original();
    return { ...fs, default: { ...fs.default, realpathSync: (p) => (p === exeIn(bundle) ? exeIn(resolved) : p) } };
  });

  const windows = [];
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), { id: windows.length, window: this, setWindowOpenHandler() {} });
      windows.push(this);
    }
    static fromWebContents(sender) { return sender.window; }
    isDestroyed() { return false; }
    isVisible() { return true; }
    isFocused() { return true; }
    isMaximized() { return false; }
    isFullScreen() { return this.fullscreen ?? false; }
    getNormalBounds() { return { width: 1000, height: 700 }; }
    setMaximizable = vi.fn();
    setFullScreenable = vi.fn();
    setFullScreen = vi.fn();
    setMinimumSize() {}
    setSize = vi.fn();
    center() {}
    loadURL() {}
  }
  const app = Object.assign(new EventEmitter(), {
    isPackaged: packaged,
    getPath: (name) => ({ exe: exeIn(bundle), home, userData: `${home}/CGS fixture` })[name],
    getAppPath: () => `${bundle}/Contents/Resources/app.asar`,
    getVersion: () => "1.0.0",
    getPreferredSystemLanguages: () => ["en"],
    getGPUInfo: async () => ({}),
    requestSingleInstanceLock: vi.fn(() => true),
    whenReady: async () => {},
    quit: vi.fn(),
  });
  const ipcMain = Object.assign(new EventEmitter(), { handle: vi.fn() });
  const showErrorBox = vi.fn();
  const fetch = vi.fn(async () => Response.json({ tag_name: "v1.0.0", assets: [] }));
  vi.doMock("electron", () => ({
    app, BrowserWindow, ipcMain, dialog: { showErrorBox },
    crashReporter: { start() {} },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    Menu: { buildFromTemplate() {}, setApplicationMenu() {} },
    ClipboardItem: undefined, clipboard: undefined, nativeImage: undefined, net: { fetch },
    Notification: undefined, screen: undefined, session: undefined, shell: undefined, Tray: undefined, webContents: undefined,
  }));
  await import("../../desktop/main.mjs");
  return { app, windows, showErrorBox, createCliSync, startSync, ipcMain, fetch };
}

test.each(["/Applications", `${home}/Applications`])("packaged macOS app in %s starts natively and stays in the Dock", async (parent) => {
  const { app, windows, startSync, showErrorBox, ipcMain, fetch } = await launchMac(`${parent}/CGS Desktop.app`);
  expect(showErrorBox).not.toHaveBeenCalled();
  expect(startSync).toHaveBeenCalledOnce();
  expect(windows).toHaveLength(1);
  expect(windows[0].options).toMatchObject({
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 12, y: 19 },
    maximizable: false,
    fullscreenable: false,
  });
  expect(windows[0].options).not.toHaveProperty("frame");
  const [, check] = ipcMain.handle.mock.calls.find(([channel]) => channel === "cgs:updater:check");
  await expect(check()).resolves.toMatchObject({ version: "1.0.0" });
  expect(fetch).toHaveBeenCalledWith("https://archive.test/repos/CicoriOS/cgs-desktop/releases/latest");
  app.emit("window-all-closed");
  expect(app.quit).not.toHaveBeenCalled();
});

test.each([
  ["/Volumes/CGS/CGS Desktop.app"],
  [`${home}/Downloads/CGS Desktop.app`],
  [`${home}/Desktop/CGS Desktop.app`],
  ["/private/var/folders/aaa/AppTranslocation/bbb/d/CGS Desktop.app"],
  ["/Applications/Other/CGS Desktop.app"],
  ["/Applications Backup/CGS Desktop.app"],
  ["/Applications/CGS Desktop"],
  ["/Applications/CGS Desktop.app", "/Volumes/CGS/CGS Desktop.app"],
  ["/Volumes/CGS/CGS Desktop.app", "/Applications/CGS Desktop.app"],
])("rejects packaged launch from %s (resolved: %s) before startup", async (bundle, resolved) => {
  const { app, windows, createCliSync, showErrorBox, ipcMain } = await launchMac(bundle, { resolved });
  expect(showErrorBox).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.stringContaining("Applications"));
  expect(app.quit).toHaveBeenCalledOnce();
  expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
  expect(createCliSync).not.toHaveBeenCalled();
  expect(ipcMain.handle).not.toHaveBeenCalledWith("cgs:host:status", expect.any(Function));
  expect(windows).toHaveLength(0);
});

test("unpackaged macOS app is exempt from the Applications check", async () => {
  const { windows, showErrorBox, fetch } = await launchMac("/Volumes/dev/Electron.app", { packaged: false });
  expect(showErrorBox).not.toHaveBeenCalled();
  expect(windows[0].options).toMatchObject({ titleBarStyle: "hiddenInset", maximizable: true, fullscreenable: true });
  expect(fetch).not.toHaveBeenCalled();
});

test("macOS switches green traffic-light actions with the gate, exiting fullscreen before resizing", async () => {
  const { windows: [win], ipcMain } = await launchMac("/Applications/CGS Desktop.app");
  const layout = (compact) => ipcMain.emit("window:compact", { sender: win.webContents }, compact);
  layout(false);
  expect(win.setMaximizable).toHaveBeenLastCalledWith(true);
  expect(win.setFullScreenable).toHaveBeenLastCalledWith(true);

  win.fullscreen = true;
  win.setSize.mockClear();
  layout(true);
  expect(win.setMaximizable).toHaveBeenLastCalledWith(false);
  expect(win.setFullScreenable).toHaveBeenLastCalledWith(false);
  expect(win.setFullScreen).toHaveBeenCalledExactlyOnceWith(false);
  expect(win.setSize).not.toHaveBeenCalled();
  win.fullscreen = false;
  win.emit("leave-full-screen");
  expect(win.setSize).toHaveBeenLastCalledWith(460, 660);

  layout(false);
  expect(win.setSize).toHaveBeenLastCalledWith(1000, 700);
});
