// Xvfb smoke for the standalone image preview (ADR 0071): the real child window, preload and built preview page, driven from
// a demo main window. Runs with no sidecar: `xvfb-run -a electron test/desktop/image-preview-smoke.mjs --no-sandbox`.
// Requires `bun run build:desktop` first. Screenshot goes to /tmp/cgs-image-preview.png.
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ClipboardItem, clipboard, ipcMain, protocol, screen } from "electron";
import { APP_URL, handleAppRequests, registerAppScheme } from "../../desktop/app-protocol.mjs";
import { createImagePreview } from "../../desktop/image-preview.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const page = path.join(root, "dist", "index.html");
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z0ioAAAAASUVORK5CYII=";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitFor(check, label, timeout = 20_000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}${last ? ` (${last instanceof Error ? last.message : last})` : ""}`);
}

app.disableHardwareAcceleration();
app.setPath("userData", mkdtempSync(path.join(os.tmpdir(), "cgs-preview-userdata-")));
registerAppScheme(protocol);

app.whenReady().then(async () => {
  if (!await import("node:fs/promises").then((fs) => fs.stat(page).then(() => true, () => false))) {
    throw new Error(`${page} is missing: run \`bun run build:desktop\` first`);
  }
  handleAppRequests({ protocol, root: path.join(root, "dist") });
  ipcMain.handle("window:isMaximized", () => false);
  ipcMain.handle("fs:areDirectories", (_event, paths) => paths.map(() => false));
  ipcMain.handle("cgs:updater:status", () => ({ phase: "idle" }));
  ipcMain.handle("cgs:updater:getAutoCheck", () => true);
  ipcMain.handle("cgs:core:status", () => ({ phase: "idle" }));

  const savePath = path.join(mkdtempSync(path.join(os.tmpdir(), "cgs-preview-save-")), "saved.png");
  const preview = createImagePreview({
    app,
    BrowserWindow,
    ClipboardItem,
    ipcMain,
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: savePath }) },
    clipboard,
    screen,
    preload: path.join(root, "desktop", "image-preview-preload.cjs"),
    pageUrl: new URL("preview.html", APP_URL).href,
  });

  const main = new BrowserWindow({
    width: 1100,
    height: 760,
    show: true,
    webPreferences: {
      preload: path.join(root, "desktop", "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  await main.loadURL(`${APP_URL}?demo`);
  await waitFor(() => main.webContents.executeJavaScript("document.querySelector('#app') !== null"), "the demo app");

  // The composer is the one surface owned by the integrated ADR 0068 work; drop a real 200×200 picture and click its thumb.
  await main.webContents.executeJavaScript(`(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 200;
    canvas.height = 200;
    const context = canvas.getContext("2d");
    context.fillStyle = "#7c5cf0";
    context.fillRect(0, 0, 200, 200);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], "composer.png", { type: "image/png" }));
    document.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
  })()`);
  await waitFor(() => main.webContents.executeJavaScript("document.querySelector('.att-thumb .img-zoom') !== null"), "the composer thumbnail trigger");
  await main.webContents.executeJavaScript("document.querySelector('.att-thumb .img-zoom').click()");
  const composerChild = await waitFor(() => BrowserWindow.getAllWindows().find((window) => preview.isWindow(window)), "the composer's preview window");
  await waitFor(() => composerChild.webContents.executeJavaScript("document.querySelector('[data-preview-dimensions]')?.textContent === '200 × 200'"), "the composer picture");
  await composerChild.webContents.executeJavaScript("window.cgsPreview.close()");
  await waitFor(() => composerChild.isDestroyed(), "the composer preview to close");

  const call = (script) => main.webContents.executeJavaScript(script);
  const open = (payload) => call(`window.cgsDesktop.imagePreview.open(${JSON.stringify(payload)})`);
  const items = [
    { src: PNG, title: "First", mimeType: "image/png" },
    { src: PNG, title: "Second", mimeType: "image/png" },
  ];

  assert(await open({ items, index: 0 }) === true, "the first open request failed");
  const child = await waitFor(() => BrowserWindow.getAllWindows().find((window) => preview.isWindow(window)), "the preview window");
  await waitFor(() => child.webContents.executeJavaScript("document.querySelector('[data-preview-root]') !== null"), "the preview UI");
  const inspect = (script) => child.webContents.executeJavaScript(script);

  assert(await inspect("document.querySelector('.pv-title')?.textContent") === "First", "the first title is wrong");
  assert(await inspect("document.querySelector('[data-preview-position]')?.textContent") === "1 / 2", "the gallery position is wrong");
  await waitFor(() => inspect("document.querySelector('[data-preview-dimensions]')?.textContent === '1 × 1'"), "the image dimensions");
  assert(await inspect("document.querySelector('[data-preview-dimensions]')?.textContent") === "1 × 1", "the dimensions are wrong");

  await inspect("document.querySelector('[data-preview-action=next]').click()");
  await waitFor(() => inspect("document.querySelector('.pv-title')?.textContent === 'Second'"), "the second image");
  assert(await inspect("document.querySelector('[data-preview-position]')?.textContent") === "2 / 2", "next did not move the gallery");

  await inspect("document.querySelector('[data-preview-action=rotate]').click()");
  assert(await inspect("document.querySelector('[data-preview-view] img').style.transform.includes('rotate(90deg)')"), "rotate did not apply");

  await inspect("document.querySelector('[data-preview-action=background]').click()");
  await inspect("document.querySelector('[data-preview-action=background]').click()");
  assert(await inspect("document.querySelector('[data-preview-view]').classList.contains('pv-bg-dark')"), "the background did not cycle");

  await inspect("document.querySelector('[data-preview-action=fit]').click()");
  assert(await inspect("document.querySelector('[data-preview-fit]')?.dataset.previewFit") === "false", "fit did not switch to 1:1");
  assert(await inspect("document.querySelector('[data-preview-zoom]')?.textContent") === "100%", "1:1 is not 100%");
  await inspect("document.querySelector('[data-preview-view]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))");
  await waitFor(() => inspect("document.querySelector('[data-preview-fit]')?.dataset.previewFit === 'true'"), "double-click fit");
  const beforeWheel = await inspect("document.querySelector('[data-preview-zoom]')?.textContent");
  await inspect("(() => { const view = document.querySelector('[data-preview-view]'); const rect = view.getBoundingClientRect(); view.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, bubbles: true, cancelable: true })); })()");
  await waitFor(() => inspect(`document.querySelector('[data-preview-zoom]')?.textContent !== ${JSON.stringify(beforeWheel)}`), "wheel zoom");

  child.focus();
  child.webContents.focus();
  await clipboard.writeText("clip-test");
  child.webContents.sendInputEvent({ type: "keyDown", keyCode: "c", modifiers: ["control"] });
  child.webContents.sendInputEvent({ type: "keyUp", keyCode: "c", modifiers: ["control"] });
  await waitFor(() => clipboard.has("image/png"), "the copied image on the clipboard from Ctrl+C");
  clipboard.clear();
  await inspect("document.querySelector('[data-preview-action=copy]').click()");
  await waitFor(() => clipboard.has("image/png"), "the copied image on the clipboard from the toolbar");
  const saved = await inspect(`window.cgsPreview.save({ dataUrl: ${JSON.stringify(PNG)}, title: "Smoke", mimeType: "image/png" })`);
  const originalBytes = Buffer.from(PNG.split(",")[1], "base64");
  assert(saved?.ok === true && saved.path === savePath, `save failed: ${JSON.stringify(saved)}`);
  assert(readFileSync(savePath).equals(originalBytes), "the saved image is not the original bytes");
  unlinkSync(savePath);
  assert((await inspect('window.cgsPreview.save({ dataUrl: "https://example.com/a.png", title: "x" })'))?.ok === false, "save accepted a remote URL");
  child.webContents.sendInputEvent({ type: "keyDown", keyCode: "s", modifiers: ["control"] });
  child.webContents.sendInputEvent({ type: "keyUp", keyCode: "s", modifiers: ["control"] });
  await waitFor(() => existsSync(savePath), "the Ctrl+S save");
  assert(readFileSync(savePath).equals(originalBytes), "the Ctrl+S saved image is not the original bytes");
  unlinkSync(savePath);

  const shot = await child.webContents.capturePage();
  writeFileSync("/tmp/cgs-image-preview.png", shot.toPNG());
  console.log("screenshot: /tmp/cgs-image-preview.png");

  const id = child.id;
  // Opening again while the window exists swaps the payload instead of creating a second window.
  assert(await open({ items, index: 1 }) === true, "swapping the open preview failed");
  assert(child.id === id, "the open preview was replaced");
  await waitFor(() => inspect("document.querySelector('.pv-title')?.textContent === 'Second'"), "the swapped payload");

  child.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  await waitFor(() => child.isDestroyed(), "the preview window to close on Escape");
  assert(await open({ items, index: 1 }) === true, "reopening the preview failed");
  const again = await waitFor(() => BrowserWindow.getAllWindows().find((window) => preview.isWindow(window)), "the new preview window");
  assert(again.id !== id, "a closed preview window was somehow reused");
  await waitFor(() => again.webContents.executeJavaScript("document.querySelector('.pv-title')?.textContent === 'Second'"), "the reopened payload");

  assert(await open({ items: [{ src: "https://example.com/a.png" }], index: 0 }) === false, "an unsafe source was accepted");
  assert(await open({ items: [{ src: "file:///etc/passwd" }], index: 0 }) === false, "a file URL was accepted");
  await again.webContents.executeJavaScript("window.cgsPreview.close()");
  await waitFor(() => again.isDestroyed(), "the preview window to close from its own page");

  console.log("PREVIEW SMOKE OK");
  main.destroy();
  app.quit();
}).catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  app.exit(1);
});
