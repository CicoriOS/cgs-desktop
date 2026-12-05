// The whole API of an independent plugin window (ADR 0074 §2): no `cgsDesktop`, no Node, only this bridge.
//
// `window.cgsPlugin.rpc(action, payload)` forwards a request to the plugin's own Bun host (the main process validates the
// sender window and calls `rendererRpc`). The remaining helpers are the small window controls ADR 0074 names: size,
// always-on-top, click-through, bounds and pointer-driven dragging. The main window's bridge is never loaded here.
const { contextBridge, ipcRenderer } = require("electron");

const CH = {
  rpc: "cgs:plugin:rpc",
  window: "cgs:plugin:window",
  drag: "cgs:plugin:drag",
  message: "cgs:plugin:message",
};

const SCHEME = "cgs-plugin";

function argument(prefix) {
  const value = process.argv.find((arg) => arg.startsWith(prefix));
  return value === undefined ? undefined : value.slice(prefix.length);
}

const pluginId = argument("--cgs-plugin-id=");
const windowId = argument("--cgs-plugin-window=");
if (!pluginId || !windowId) throw new Error("Plugin window preload is missing its identity");

/** Electron prefixes handler rejections with its own text; the page only wants the handler's message. */
function invoke(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args).catch((error) => {
    const text = String(error instanceof Error ? error.message : error);
    const marker = "Error: ";
    const at = text.lastIndexOf(marker);
    throw new Error(at < 0 ? text : text.slice(at + marker.length));
  });
}

/** Build a same-plugin asset URL; the protocol handler enforces the actual file boundary. */
function assetsUrl(relativePath = "") {
  const relative = String(relativePath).replace(/^\/+/, "");
  if (!relative) return `${SCHEME}://${pluginId}/`;
  return `${SCHEME}://${pluginId}/${relative.split("/").map(encodeURIComponent).join("/")}`;
}

let dragging = false;
let stopDragging = () => {};

/**
 * Drag a frameless plugin window while the pointer stays over its page. Call from `pointerdown` with the event's screen
 * coordinates: `cgsPlugin.startDrag(event.screenX, event.screenY)`. Pages that do not need pointer-driven placement can
 * use CSS `-webkit-app-region: drag` instead. Set click-through off while the pointer must reach the page.
 */
function startDrag(screenX, screenY) {
  if (dragging || !Number.isFinite(screenX) || !Number.isFinite(screenY)) return false;
  dragging = true;
  const move = (event) => {
    if (dragging) ipcRenderer.send(CH.drag, { phase: "move", screenX: event.screenX, screenY: event.screenY });
  };
  const end = () => {
    if (!dragging) return;
    dragging = false;
    stopDragging();
    ipcRenderer.send(CH.drag, { phase: "end" });
  };
  stopDragging = () => {
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", end, true);
    window.removeEventListener("pointercancel", end, true);
    window.removeEventListener("blur", end, true);
  };
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", end, true);
  window.addEventListener("pointercancel", end, true);
  window.addEventListener("blur", end, true);
  ipcRenderer.send(CH.drag, { phase: "start", screenX, screenY });
  return true;
}

contextBridge.exposeInMainWorld("cgsPlugin", {
  /** This plugin's manifest id and the opaque id of this window (both assigned by the main process). */
  id: pluginId,
  windowId,
  /** `cgs-plugin://<id>/<relativePath>`; every URL stays on this plugin's own asset root. */
  assetsUrl,
  /** Ask the plugin's Bun host. Resolves/rejects with the host's JSON reply. */
  rpc: (action, payload) => invoke(CH.rpc, action, payload),
  /** Listen for host messages addressed to this window without receiving the IPC event object. */
  onMessage(listener) {
    if (typeof listener !== "function") throw new TypeError("invalid_payload");
    const forward = (_event, name, data) => listener(name, data);
    ipcRenderer.on(CH.message, forward);
    return () => { ipcRenderer.removeListener(CH.message, forward); };
  },
  /** Resize this window (clamped to the current display's work area). Resolves to `{ x, y, width, height }`. */
  setSize: (width, height) => invoke(CH.window, { method: "resize", width, height }),
  /** Toggle always-on-top. Resolves to `{ alwaysOnTop }`. */
  setAlwaysOnTop: (value) => invoke(CH.window, { method: "setAlwaysOnTop", value }),
  /** Toggle mouse pass-through (default: on). Resolves to `{ clickThrough }`. */
  setClickThrough: (value) => invoke(CH.window, { method: "setClickThrough", value }),
  /** Linux-only click-through exceptions. Coordinates are in window-local device-independent pixels. */
  setInteractiveRegions: (regions) => invoke(CH.window, { method: "setInteractiveRegions", regions }),
  supportsClickThroughForward: process.platform === "darwin" || process.platform === "win32",
  /** Current screen bounds. Resolves to `{ x, y, width, height }`. */
  bounds: () => invoke(CH.window, { method: "bounds" }),
  /** Pointer-driven drag; see the function comment. Returns false when already dragging or given non-numbers. */
  startDrag,
});
