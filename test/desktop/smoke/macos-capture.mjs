// ADR 0094 §6: real preload and built SPA over cgs://, with a fake sidecar instead of a CLI or account.
// After `bun run build:desktop`: node node_modules/electron/cli.js test/desktop/smoke/macos-capture.mjs
// capturePage only captures web content; native traffic lights and Finder still need hands-on verification.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, protocol } from "electron";
import { APP_URL, handleAppRequests, registerAppScheme } from "../../../desktop/app-protocol.mjs";
import { requestHost, shutdownLocalHost, startLocalHost } from "../../../desktop/host-ipc.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const sidecar = fileURLToPath(new URL("./macos-sidecar.mjs", import.meta.url));
const output = path.join(root, "dist-desktop", "macos-smoke");
const leftToggle = "#topbar > button:first-child";

if (process.platform !== "darwin") throw new Error("The macOS layout smoke requires macOS");

const profile = mkdtempSync(path.join(os.tmpdir(), "cgs-macos-smoke-"));
app.setPath("userData", profile);
app.setAppLogsPath(path.join(profile, "logs"));
app.disableHardwareAcceleration();
registerAppScheme(protocol);

async function waitFor(win, description, condition) {
  const expression = `(() => {
    const query = (selector) => document.querySelector(selector);
    const rect = (selector) => query(selector)?.getBoundingClientRect();
    return Boolean(${condition});
  })()`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await win.webContents.executeJavaScript(expression)) return;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${description}: ${condition}`);
}

async function capture(win, name, condition) {
  await waitFor(win, name, `document.documentElement.dataset.platform === "darwin" &&
    !query(".win-controls") && (${condition})`);
  await win.webContents.executeJavaScript(`document.fonts.ready.then(() =>
    new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))`);
  const image = await win.webContents.capturePage();
  if (image.isEmpty()) throw new Error(`capturePage returned an empty image for ${name}`);
  const file = path.join(output, `${name}.png`);
  writeFileSync(file, image.toPNG());
  console.log(`screenshot: ${file}`);
}

async function run() {
  handleAppRequests({ protocol, root: path.join(root, "dist") });
  ipcMain.handle("cgs:shell:sync", () => ({ phase: "ready" }));
  ipcMain.handle("cgs:tabs:initial", () => undefined);
  ipcMain.handle("cgs:updater:status", () => ({ phase: "idle" }));
  ipcMain.handle("cgs:core:status", () => ({ phase: "idle" }));

  mkdirSync(output, { recursive: true });
  const workspace = path.join(profile, "Sample Workspace");
  mkdirSync(workspace);
  startLocalHost({ env: { ...process.env, CGS_SIDECAR: JSON.stringify(["node", sidecar, workspace]) } });
  const win = new BrowserWindow({
    width: 460,
    height: 660,
    title: "CGS Desktop",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 12, y: 19 },
    maximizable: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(root, "desktop", "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") console.error(`renderer: ${message}`);
  });
  await win.loadURL(APP_URL);
  await capture(win, "01-login", `query('[data-host-state="signed-out"] .login-actions button') &&
    Math.abs(rect(".host-titlebar .host-brand").left + rect(".host-titlebar .host-brand").width / 2 - innerWidth / 2) < 2`);

  win.setSize(1100, 760);
  win.center();
  const response = await requestHost("/fixture/enter-workspace");
  if (response.status !== 200) throw new Error(`Fake sidecar could not enter the workspace: ${response.status}`);
  // At least 80 CSS px clear on the left, even though the native buttons won't appear in capturePage.
  await capture(win, "02-sidebar-expanded", `query("#app:not(.side-hidden) .composer-ws") &&
    query("#sidebar .brand img")?.naturalWidth && rect("#sidebar .brand img").left >= 80 &&
    rect("#topbar").left >= 260 && query("${leftToggle}")`);

  await win.webContents.executeJavaScript(`document.querySelector("${leftToggle}").click()`);
  await capture(win, "03-sidebar-collapsed", `query("#app.side-hidden") && rect("#sidebar").right <= 1 &&
    rect("${leftToggle}")?.left >= 80 && document.querySelectorAll("#topbar > button").length === 2 &&
    innerWidth - rect("#topbar > button:last-child").right <= 24`);

  await win.webContents.executeJavaScript(`window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true }))`);
  await waitFor(win, "settings page", 'query("#settings-main .set-title")');
  // Narrow after mounting Settings so the back-to-navigation button is visible in the capture.
  win.setSize(740, 760);
  win.center();
  await capture(win, "04-settings", `rect("#settings .set-menu")?.width > 0 &&
    rect("#settings .set-menu").left >= 80 && query("#settings-main .set-title")`);
}

// Wait for ready without top-level await; Electron emits it after the entry module settles.
app.whenReady().then(async () => {
  let code = 0;
  try {
    await run();
  } catch (error) {
    console.error(error);
    code = 1;
  }
  try {
    await shutdownLocalHost();
  } catch (error) {
    console.error(error);
    code = 1;
  }
  app.exit(code);
});
