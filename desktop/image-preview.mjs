// The desktop's standalone image preview (ADR 0071): one child BrowserWindow, reused for every request. The page never sees a
// path or a URL beyond safe image bytes; the renderer passes an already-inline image (or blob) and this process decides what
// may be shown, copied or written. No Electron import here: main.mjs injects the window/dialog/clipboard pieces, so the payload
// rules stay unit-testable.
import fs from "node:fs/promises";
import path from "node:path";
import { safeSend, trackWebContents } from "./safe-send.mjs";

/** IPC channels mirrored by preload.cjs (main window) and image-preview-preload.cjs (the preview window). */
export const IMAGE_PREVIEW_CHANNELS = {
  open: "cgs:image-preview:open",
  payload: "cgs:image-preview:payload",
  get: "cgs:image-preview:get",
  close: "cgs:image-preview:close",
  copy: "cgs:image-preview:copy",
  save: "cgs:image-preview:save",
  copyRequest: "cgs:image-preview:copy-request",
  saveRequest: "cgs:image-preview:save-request",
};

/** ADR 0071 §2: inline raster/SVG data URLs and blobs only. Remote and file URLs never enter the preview window. */
const SAFE_IMAGE_SRC = /^data:image\/(png|jpe?g|gif|webp|svg\+xml)(?:;[^,]*)?,/i;
const SAFE_BLOB_SRC = /^blob:.+/i;
const SAFE_MIME = /^image\/(png|jpeg|gif|webp|svg\+xml)$/i;
const MAX_ITEMS = 50;
/** A data URL is already base64-inflated; this allows a full-resolution PNG made for the clipboard while matching the workspace cap. */
const MAX_SRC_CHARS = 32 * 1024 * 1024;
const MAX_TOTAL_SRC_CHARS = 64 * 1024 * 1024;
const MAX_TITLE = 200;
const MAX_SAVE_BYTES = 32 * 1024 * 1024;
const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg" };
const IMAGE_FILTER = [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg"] }];

/** Whether a source is one the preview window may load at all. */
export function isSafeImageSrc(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SRC_CHARS && (SAFE_IMAGE_SRC.test(value) || SAFE_BLOB_SRC.test(value));
}

/** The media type a data URL announces, normalized (`image/jpg` never appears but is treated as JPEG). */
export function mimeOfDataUrl(src) {
  const match = /^data:(image\/[a-z0-9.+-]+)(?:;[^,]*)?,/i.exec(src);
  if (!match) return undefined;
  const mime = String(match[1]).toLowerCase();
  return mime === "image/jpg" ? "image/jpeg" : mime;
}

function cleanTitle(value) {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
  return text || undefined;
}

/** One payload item, with all of its strings checked. Undefined when the source is not safe. */
export function sanitizePreviewItem(value) {
  if (!value || typeof value !== "object") return undefined;
  const { src, title, mimeType } = value;
  if (!isSafeImageSrc(src)) return undefined;
  const mime = typeof mimeType === "string" && SAFE_MIME.test(mimeType) ? mimeType.toLowerCase() : mimeOfDataUrl(src) ?? undefined;
  const cleaned = cleanTitle(title);
  return { src, ...(cleaned ? { title: cleaned } : {}), ...(mime ? { mimeType: mime } : {}) };
}

/**
 * The whole open request: one or more safe items and the index to show. Any unsafe item rejects the payload (rather than
 * silently renumbering the gallery), and a hostile payload cannot grow past the caps.
 */
export function sanitizePreviewPayload(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.items)) return undefined;
  if (value.items.length === 0 || value.items.length > MAX_ITEMS) return undefined;
  const items = [];
  let chars = 0;
  for (const raw of value.items) {
    const item = sanitizePreviewItem(raw);
    if (!item) return undefined;
    chars += item.src.length;
    if (chars > MAX_TOTAL_SRC_CHARS) return undefined;
    items.push(item);
  }
  const index = Number.isInteger(value.index) ? Math.min(Math.max(value.index, 0), items.length - 1) : 0;
  return { items, index };
}

/** Decodes a data URL the main process itself will write or copy; refuses anything that is not a safe image. */
export function decodeImageDataUrl(src) {
  if (typeof src !== "string" || src.length > MAX_SRC_CHARS || !SAFE_IMAGE_SRC.test(src)) throw new Error("unsafe_image_source");
  const comma = src.indexOf(",");
  if (comma < 0) throw new Error("malformed_image_source");
  const header = src.slice("data:".length, comma);
  const [rawMime, ...params] = header.split(";");
  const mime = rawMime?.toLowerCase() === "image/jpg" ? "image/jpeg" : rawMime?.toLowerCase();
  if (!mime || !SAFE_MIME.test(mime)) throw new Error("unsafe_image_type");
  const payload = src.slice(comma + 1);
  const base64 = params.some((param) => param.toLowerCase() === "base64");
  let bytes;
  if (base64) {
    if (!/^[A-Za-z0-9+/=\s]*$/.test(payload)) throw new Error("malformed_image_source");
    bytes = Buffer.from(payload, "base64");
  } else {
    try {
      bytes = Buffer.from(decodeURIComponent(payload), "utf8");
    } catch {
      throw new Error("malformed_image_source");
    }
  }
  if (bytes.length === 0 || bytes.length > MAX_SAVE_BYTES) throw new Error("image_too_large");
  return { mime, bytes };
}

/** A safe, extension-correct name for the save dialog; the title never becomes a directory. */
export function suggestedFileName(item) {
  const mime = (item?.mimeType && SAFE_MIME.test(item.mimeType) ? item.mimeType.toLowerCase() : mimeOfDataUrl(item?.src ?? "") ?? "image/png");
  const ext = EXTENSIONS[mime] ?? "png";
  let name = (typeof item?.title === "string" ? path.basename(item.title.replaceAll("\\", "/")) : "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  if (!name) name = "image";
  const known = /\.(png|jpe?g|gif|webp|svg)$/i;
  name = known.test(name) ? name.replace(known, `.${ext}`) : `${name}.${ext}`;
  return name;
}

/**
 * The child-window lifecycle. `deps` is everything Electron-specific (injected by main.mjs); the return value lets the shell
 * ask whether a window is the preview and close it on quit.
 */
export function createImagePreview({ app, BrowserWindow, ClipboardItem, ipcMain, dialog, clipboard, screen, preload, pageUrl }) {
  let win;
  let payload;
  /** The page's origin: the only HTTP origin the preview window may talk to (Vite in development). */
  const pageOrigin = new URL(pageUrl).origin;
  let guardInstalled = false;

  const isWindow = (candidate) => Boolean(candidate && win && !win.isDestroyed() && candidate === win && candidate.webContents === win.webContents);
  const isPreviewSender = (sender) => Boolean(win && !win.isDestroyed() && win.webContents === sender);
  const isAlive = () => Boolean(win && !win.isDestroyed());

  function sendPayload() {
    if (!isAlive() || win.webContents.isLoadingMainFrame()) return;
    safeSend(win.webContents, IMAGE_PREVIEW_CHANNELS.payload, payload);
  }

  /**
   * The preview page may load its own assets from the app origin; anything else (a tracking pixel inside an SVG, a remote
   * script in a tampered payload) is cancelled. The guard is session-wide, so it only acts for this window.
   */
  function installRequestGuard(webContents) {
    if (guardInstalled) return;
    guardInstalled = true;
    webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (details, callback) => {
      if (!isAlive() || details.webContentsId !== win.webContents.id) return callback({});
      try {
        if (new URL(details.url).origin === pageOrigin) return callback({});
      } catch {
        /* malformed URL: cancel */
      }
      callback({ cancel: true });
    });
  }

  function boundsFor(caller) {
    const work = screen.getDisplayMatching(caller?.getBounds?.() ?? { x: 0, y: 0, width: 0, height: 0 }).workArea;
    const width = Math.min(Math.max(760, Math.round(work.width * 0.64)), Math.max(420, work.width - 40));
    const height = Math.min(Math.max(520, Math.round(work.height * 0.74)), Math.max(320, work.height - 40));
    if (!caller) return { x: work.x + Math.round((work.width - width) / 2), y: work.y + Math.round((work.height - height) / 2), width, height };
    const origin = caller.getBounds();
    return {
      x: Math.min(Math.max(origin.x + 56, work.x + 12), work.x + work.width - width - 12),
      y: Math.min(Math.max(origin.y + 48, work.y + 12), work.y + work.height - height - 12),
      width,
      height,
    };
  }

  function createWindow(caller) {
    const window = new BrowserWindow({
      ...boundsFor(caller),
      minWidth: 420,
      minHeight: 320,
      show: false,
      title: "Image Preview",
      backgroundColor: "#141416",
      autoHideMenuBar: true,
      webPreferences: {
        preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: false,
      },
    });
    win = window;
    trackWebContents(window.webContents);
    window.setMenuBarVisibility(false);
    installRequestGuard(window.webContents);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const stay = (event, target) => {
      try {
        if (new URL(target).origin !== pageOrigin) event.preventDefault();
      } catch {
        event.preventDefault();
      }
    };
    window.webContents.on("will-navigate", stay);
    window.webContents.on("will-redirect", stay);
    // The window's own menu would otherwise consume Ctrl/Cmd+C and Ctrl/Cmd+S before the page sees them. Escape closes even if
    // its renderer is wedged; the other two ask the page to copy/save what is currently on screen.
    window.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      if (input.key === "Escape") {
        event.preventDefault();
        window.close();
        return;
      }
      if (!(input.control || input.meta) || input.alt || input.shift) return;
      const key = input.key.toLowerCase();
      if (key === "c") {
        event.preventDefault();
        safeSend(window.webContents, IMAGE_PREVIEW_CHANNELS.copyRequest);
      } else if (key === "s") {
        event.preventDefault();
        safeSend(window.webContents, IMAGE_PREVIEW_CHANNELS.saveRequest);
      }
    });
    window.on("closed", () => {
      if (win !== window) return;
      win = undefined;
      payload = undefined;
    });
    window.webContents.on("render-process-gone", () => {
      if (win !== window) return;
      if (!window.isDestroyed()) window.destroy();
      win = undefined;
      payload = undefined;
    });
    window.once("ready-to-show", () => {
      if (window.isDestroyed()) return;
      window.show();
      window.focus();
    });
    window.webContents.on("did-finish-load", () => {
      if (win === window) sendPayload();
    });
    void window.loadURL(pageUrl);
    return window;
  }

  function dispose() {
    if (isAlive()) win.destroy();
    win = undefined;
    payload = undefined;
  }

  ipcMain.handle(IMAGE_PREVIEW_CHANNELS.open, (event, incoming) => {
    const caller = BrowserWindow.fromWebContents(event.sender);
    if (!caller || isWindow(caller)) return false;
    const clean = sanitizePreviewPayload(incoming);
    if (!clean) return false;
    payload = clean;
    if (isAlive()) {
      sendPayload();
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return true;
    }
    createWindow(caller);
    return true;
  });

  ipcMain.handle(IMAGE_PREVIEW_CHANNELS.get, (event) => (isPreviewSender(event.sender) ? payload : undefined));

  ipcMain.on(IMAGE_PREVIEW_CHANNELS.close, (event) => {
    if (isPreviewSender(event.sender)) win.close();
  });

  ipcMain.handle(IMAGE_PREVIEW_CHANNELS.copy, async (event, dataUrl) => {
    if (!isPreviewSender(event.sender)) return false;
    try {
      const { mime, bytes } = decodeImageDataUrl(dataUrl);
      if (mime !== "image/png") return false;
      // Electron 45's clipboard is the W3C-shaped API: no writeImage, a ClipboardItem with a Blob per type. Some Linux
      // setups accept the write without publishing an image, so the fallback only reports success after `has` sees it.
      await clipboard.write([new ClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) })]);
      return await clipboard.has("image/png");
    } catch {
      return false;
    }
  });

  ipcMain.handle(IMAGE_PREVIEW_CHANNELS.save, async (event, incoming) => {
    if (!isPreviewSender(event.sender)) return { ok: false, error: "not_preview" };
    const item = sanitizePreviewItem({ src: incoming?.dataUrl, title: incoming?.title, mimeType: incoming?.mimeType });
    if (!item) return { ok: false, error: "unsafe_image" };
    let decoded;
    try {
      decoded = decodeImageDataUrl(item.src);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const ext = EXTENSIONS[decoded.mime] ?? "png";
    const result = await dialog.showSaveDialog(win, {
      title: "Save image",
      defaultPath: path.join(app.getPath("downloads"), suggestedFileName({ ...item, mimeType: decoded.mime })),
      filters: IMAGE_FILTER,
    });
    if (result.canceled || !result.filePath) return { ok: true, canceled: true };
    const filePath = path.extname(result.filePath) ? result.filePath : `${result.filePath}.${ext}`;
    try {
      await fs.writeFile(filePath, decoded.bytes);
      return { ok: true, path: filePath };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  return {
    isWindow,
    destroy: dispose,
    hasWindow: isAlive,
  };
}
