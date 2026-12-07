// Independent native plugin surfaces (ADR 0074 §2, ADR 0077 §3):
//
//   * `cgs-plugin://<plugin-id>/<asset>` — a read-only asset protocol that only serves the configured plugin's own tree.
//   * mode `normal` — one transparent, frameless, sandboxed BrowserWindow per request, in its own in-memory session, with a
//     minimal `window-preload.cjs` bridge (`window.cgsPlugin`). The main window's `window.cgsDesktop` is never exposed there.
//   * mode `overlay` — literal CSS only; the file is validated and inserted into the main window as removable user CSS.
//
// The module imports no Electron API: `main.mjs` injects BrowserWindow/session/screen/ipcMain, so the rules stay testable.
//
// Host-facing window broker (`call`, invoked by the Bun host through the Electron bridge):
//   open             { url?, width?, height?, x?, y?, transparent?, alwaysOnTop?, clickThrough?,
//                      followMainWindow?: true | { offset?: { x?, y? } } }
//                    -> { windowId, bounds: { x, y, width, height } }
//   close            { windowId? } -> { closed: <number> }      // no windowId closes every window of that plugin
//   resize           { windowId, width, height } -> { x, y, width, height }   // clamped to the window's display
//   setAlwaysOnTop   { windowId, value: boolean } -> { alwaysOnTop: boolean }
//   setClickThrough  { windowId, value: boolean } -> { clickThrough: boolean }
//   send             { windowId, name, data? } -> { sent: boolean }
//   bounds           { windowId } -> { x, y, width, height }
//   followMainWindow { windowId, enabled: boolean, offset?: { x?, y? } }
//                    -> { followMainWindow: { enabled, offset } }
//   capabilities     {} -> {
//                        mode,
//                        permissions: string[],
//                        assets: boolean,                 // its asset protocol is authorized for this mode
//                        overlay: boolean,                // literal CSS is currently inserted
//                        network: string[],               // authorized exact domains (empty when not granted)
//                        windows: {
//                          canOpen: boolean,
//                          methods: ["close","resize","setAlwaysOnTop","setClickThrough","bounds","followMainWindow"],
//                          open: [{ windowId, bounds, alwaysOnTop, clickThrough,
//                                   followMainWindow: { enabled: boolean, offset?: { x, y } } }],
//                        },
//                        main: MainSnapshot | null,        // most recently focused attached main window
//                      }
//
// Main window subscription:
//   attachMain(win, onSnapshot?) -> detach
//     Registers a main CGS window for overlays, follow positioning and focus tracking. `onSnapshot` (optional) is called
//     immediately and on focus, blur, show, hide, minimize, restore, move, resize, close and display changes with:
//       { windowId, focused, visible, minimized, bounds, workArea, displayId, active }
//     `bounds` and `workArea` are { x, y, width, height }; `windowId` is the native BrowserWindow id as a string; `active`
//     marks the most recently focused attached main window. Plugin windows can be excluded from main lifecycle handling with
//     `isPluginWindow(win)`.
//
// Renderer-facing bridge (`window-preload.cjs`, only in plugin windows):
//   window.cgsPlugin.rpc(action, payload) -> rendererRpc(pluginId, windowId, action, payload)
//   window.cgsPlugin.assetsUrl(relativePath) -> cgs-plugin://<plugin-id>/<relativePath>
//   window.cgsPlugin.setSize(width, height), setAlwaysOnTop(value), setClickThrough(value), bounds(), startDrag(screenX, screenY)
//
// Asset scoping: a plugin partition's protocol handler only serves that plugin id and only for a window-enabled normal
// plugin. The default-session handler (used by the app page for overlays) only serves `mode: "overlay"` plugins and only
// non-executable static types (CSS, images, fonts); HTML, JS/MJS, JSON, manifests and wasm stay unavailable to the main
// session. Plugin partitions deny external requests unless the descriptor's exact `network` domains are authorized.
//
// `attachMain(win)` may be called for every main CGS window. Focus decides which window `followMainWindow` tracks; overlays are
// inserted into every attached main window and removed again when the descriptor disappears. Screen removal and work-area
// changes move plugin windows that ended up outside every display back into the nearest work area.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pluginError } from "./errors.mjs";
import { canSend, safeSend, trackWebContents } from "../safe-send.mjs";

export const PLUGIN_SCHEME = "cgs-plugin";

export const PLUGIN_CHANNELS = {
  rpc: "cgs:plugin:rpc",
  window: "cgs:plugin:window",
  drag: "cgs:plugin:drag",
  message: "cgs:plugin:message",
};

const ID = /^(?!(?:aux|con|nul|prn|com[1-9]|lpt[1-9])$)[a-z][a-z0-9-]{0,63}$/;
const PERMISSIONS = new Set([
  "window:overlay",
  "ui:style",
  "session:read",
  "session:content",
  "session:control",
  "sessions:import",
  "fs:read",
  "account:balance",
  "network",
  "agent:tools",
]);

const MIN_WINDOW = 64;
const DEFAULT_WINDOW = 320;
const MAX_OVERLAY_BYTES = 2 * 1024 * 1024;
const MAX_RPC_BYTES = 4 * 1024 * 1024;
const MAX_ACTION = 128;
const MAX_ASSET_PATH = 1024;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
};

/** What the default session (the app page) may load for an overlay: no executable document or script types. */
const OVERLAY_STATIC = new Set([
  ".css",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".ico",
  ".svg",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
]);

function fail(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Register in the same pre-ready call as the app scheme when both are needed. */
export const pluginScheme = {
  scheme: PLUGIN_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
};

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** A descriptor path is a raw, relative, slash-separated file name: no traversal, URL syntax or Windows oddities. */
function parseRelativeAssetPath(value, code = "invalid_asset_path") {
  if (typeof value !== "string" || !value || value.length > MAX_ASSET_PATH) throw fail(code);
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) throw fail(code);
  if (/[\u0000-\u001f\u007f\\?#]/.test(value)) throw fail(code);
  const segments = value.split("/");
  if (segments.some((part) => !part || part === "." || part === ".." || part.length > 255 || /[<>:"|*\\]/.test(part) || /[. ]$/.test(part))) {
    throw fail(code);
  }
  return { segments, relative: segments.join("/") };
}

function assetUrl(pluginId, relative) {
  return `${PLUGIN_SCHEME}://${pluginId}/${relative.split("/").map(encodeURIComponent).join("/")}`;
}

async function statAsset(root, relative) {
  const base = path.resolve(root);
  const target = path.resolve(base, relative);
  if (!inside(base, target)) throw fail("invalid_asset_path");
  let real;
  try {
    real = await fs.realpath(target);
  } catch {
    throw fail("asset_not_found");
  }
  if (!inside(base, real)) throw fail("invalid_asset_path");
  const stat = await fs.stat(real);
  if (!stat.isFile()) throw fail("asset_not_found");
  return { real, stat };
}

function normalizeDomain(value) {
  if (typeof value !== "string") throw fail("invalid_network_domain");
  let host = value.trim().toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host || host.length > 253 || host.includes("*") || /[\s/:@]/.test(host)) throw fail("invalid_network_domain");
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!host.split(".").every((part) => label.test(part))) throw fail("invalid_network_domain");
  return host;
}

function permissionsOf(descriptor) {
  return new Set(descriptor.permissions);
}

function assetAllowed(descriptor, scope) {
  const permissions = permissionsOf(descriptor);
  if (scope === "main") return descriptor.mode === "overlay" && permissions.has("ui:style");
  return descriptor.mode === "normal" && permissions.has("window:overlay");
}

function validateDescriptor(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("invalid_descriptor");
  if (typeof raw.id !== "string" || !ID.test(raw.id)) throw fail("invalid_descriptor", "Invalid plugin id");
  const mode = raw.mode ?? "normal";
  if (mode !== "normal" && mode !== "overlay") throw fail("invalid_descriptor", "Unsupported plugin mode");

  if (!Array.isArray(raw.permissions)) throw fail("invalid_descriptor", "Expected a permission list");
  const permissions = [];
  for (const permission of raw.permissions) {
    if (typeof permission !== "string" || !PERMISSIONS.has(permission)) throw fail("invalid_descriptor", `Unknown permission: ${permission}`);
    if (!permissions.includes(permission)) permissions.push(permission);
  }
  if (mode === "overlay" && !permissions.includes("ui:style")) throw fail("permission_required", "Overlay mode requires ui:style");
  if (mode === "overlay" && permissions.includes("window:overlay")) throw fail("invalid_descriptor", "Overlay mode cannot create windows");
  if (mode === "normal" && permissions.includes("ui:style")) throw fail("invalid_descriptor", "ui:style is only valid in overlay mode");

  if (raw.assetsDir !== undefined && (typeof raw.assetsDir !== "string" || !path.isAbsolute(raw.assetsDir) || raw.assetsDir.includes("\0"))) {
    throw fail("invalid_descriptor", "assetsDir must be an absolute path");
  }
  const assetsDir = raw.assetsDir === undefined ? undefined : path.resolve(raw.assetsDir);

  if (raw.network !== undefined && !Array.isArray(raw.network)) throw fail("invalid_descriptor", "Expected a network list");
  const network = [...new Set((raw.network ?? []).map(normalizeDomain))];
  if (network.length && !permissions.includes("network")) throw fail("permission_required", "Network domains require the network permission");

  let overlay;
  if (raw.overlay !== undefined) {
    if (mode !== "overlay") throw fail("invalid_descriptor", "Only overlay plugins may declare overlay CSS");
    if (!permissions.includes("ui:style")) throw fail("permission_required", "Overlay CSS requires ui:style");
    if (!assetsDir) throw fail("invalid_descriptor", "Overlay CSS requires assetsDir");
    const parsed = parseRelativeAssetPath(raw.overlay, "invalid_overlay");
    if (!parsed.relative.toLowerCase().endsWith(".css")) throw fail("invalid_overlay", "Overlay must be a .css file");
    overlay = parsed.relative;
  }

  return { id: raw.id, mode, permissions, assetsDir, overlay, network };
}

function descriptorKey(descriptor) {
  return JSON.stringify([
    descriptor.mode,
    [...descriptor.permissions].sort(),
    descriptor.assetsDir ?? null,
    descriptor.overlay ?? null,
    [...descriptor.network].sort(),
  ]);
}

function stripCssComments(css) {
  let out = "";
  let index = 0;
  while (index < css.length) {
    const char = css[index];
    if (char === '"' || char === "'") {
      const quote = char;
      out += char;
      index += 1;
      while (index < css.length) {
        const next = css[index];
        out += next;
        index += 1;
        if (next === quote) break;
        if (next === "\n" || next === "\r") throw fail("overlay_css_rejected", "Unterminated CSS string");
      }
      if (css[index - 1] !== quote) throw fail("overlay_css_rejected", "Unterminated CSS string");
      continue;
    }
    if (char === "/" && css[index + 1] === "*") {
      index += 2;
      while (index < css.length && !(css[index] === "*" && css[index + 1] === "/")) index += 1;
      if (index >= css.length) throw fail("overlay_css_rejected", "Unterminated CSS comment");
      index += 2;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function maskCssStrings(css) {
  let out = "";
  let index = 0;
  while (index < css.length) {
    const char = css[index];
    if (char !== '"' && char !== "'") {
      out += char;
      index += 1;
      continue;
    }
    const quote = char;
    out += quote;
    index += 1;
    while (index < css.length && css[index] !== quote) index += 1;
    if (index >= css.length) throw fail("overlay_css_rejected", "Unterminated CSS string");
    index += 1;
    out += quote;
  }
  return out;
}

function validateCssUrl(value, pluginId) {
  if (!value) throw fail("overlay_css_rejected", "Empty CSS url()");
  if (value.startsWith("#")) return;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw fail("overlay_css_rejected", "CSS url() must be an absolute cgs-plugin URL");
  }
  if (url.protocol !== `${PLUGIN_SCHEME}:`) throw fail("overlay_css_rejected", "CSS may only reference cgs-plugin assets");
  if (url.username || url.password || url.port) throw fail("overlay_css_rejected", "CSS asset URL cannot carry credentials or a port");
  if (url.hostname.toLowerCase() !== pluginId) throw fail("overlay_css_rejected", "CSS may only reference its own plugin assets");
  if (url.search || url.hash) throw fail("overlay_css_rejected", "CSS asset URL cannot carry a query or fragment");
  let decoded;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    throw fail("overlay_css_rejected", "Malformed CSS asset path");
  }
  if (!decoded.startsWith("/")) throw fail("overlay_css_rejected", "Malformed CSS asset path");
  const segments = decoded.slice(1).split("/");
  if (!segments.length || segments.some((part) => !part || part === "." || part === ".." || /[\u0000-\u001f\\<>:"|?*]/.test(part))) {
    throw fail("overlay_css_rejected", "CSS asset path escapes the plugin");
  }
}

function readUrlArgument(css, index) {
  let cursor = index;
  while (cursor < css.length && /\s/.test(css[cursor])) cursor += 1;
  let value;
  if (css[cursor] === '"' || css[cursor] === "'") {
    const quote = css[cursor];
    const close = css.indexOf(quote, cursor + 1);
    if (close < 0) throw fail("overlay_css_rejected", "Unterminated CSS url()");
    value = css.slice(cursor + 1, close);
    cursor = close + 1;
    while (cursor < css.length && /\s/.test(css[cursor])) cursor += 1;
  } else {
    const close = css.indexOf(")", cursor);
    if (close < 0) throw fail("overlay_css_rejected", "Unterminated CSS url()");
    value = css.slice(cursor, close).trim();
    if (!value || /[\s"'()]/.test(value)) throw fail("overlay_css_rejected", "Malformed CSS url()");
    cursor = close;
  }
  if (css[cursor] !== ")") throw fail("overlay_css_rejected", "Malformed CSS url()");
  return { value, end: cursor + 1 };
}

/**
 * Overlay CSS is the only code-like input a plugin may hand to the main window, so the accepted language is deliberately
 * strict: literal CSS only, no backslash escapes (they can spell `url`/`@import` in ways a simple scanner misses), no
 * `@import`/`@document` chains, and every `url()` must be an absolute `cgs-plugin://<same-id>/...` asset or a local
 * `#fragment`. Anything outside that set is rejected instead of being half-enforced.
 */
export function validateOverlayCss(css, pluginId) {
  if (typeof css !== "string" || !css.trim()) throw fail("overlay_css_rejected", "Empty overlay CSS");
  if (Buffer.byteLength(css, "utf8") > MAX_OVERLAY_BYTES) throw fail("overlay_css_rejected", "Overlay CSS is too large");
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(css)) throw fail("overlay_css_rejected", "Overlay CSS contains control characters");
  if (css.includes("\\")) throw fail("overlay_css_rejected", "CSS escapes are not supported in overlays");

  const cleaned = stripCssComments(css);
  const atRule = /^@([a-zA-Z-]+)/;
  const urlFunction = /^url\s*\(/i;
  const identChar = (char) => char !== undefined && /[A-Za-z0-9_\-\u0080-\uffff]/.test(char);
  let index = 0;
  while (index < cleaned.length) {
    const char = cleaned[index];
    if (char === '"' || char === "'") {
      const quote = char;
      index += 1;
      while (index < cleaned.length && cleaned[index] !== quote) index += 1;
      if (index >= cleaned.length) throw fail("overlay_css_rejected", "Unterminated CSS string");
      index += 1;
      continue;
    }
    if (char === "@") {
      const match = atRule.exec(cleaned.slice(index));
      if (match) {
        const name = match[1].toLowerCase();
        if (name === "import" || name === "document" || name === "-moz-document") {
          throw fail("overlay_css_rejected", `CSS at-rule @${name} is not supported in overlays`);
        }
        index += match[0].length;
        continue;
      }
    }
    if ((char === "u" || char === "U") && !identChar(cleaned[index - 1]) && urlFunction.test(cleaned.slice(index))) {
      const match = urlFunction.exec(cleaned.slice(index));
      const argument = readUrlArgument(cleaned, index + match[0].length);
      validateCssUrl(argument.value, pluginId);
      index = argument.end;
      continue;
    }
    if (!identChar(cleaned[index - 1]) && /^(?:expression|image-set|-webkit-image-set|cross-fade|element|src)\s*\(/i.test(cleaned.slice(index))) {
      throw fail("overlay_css_rejected", "Disallowed CSS function in overlays");
    }
    index += 1;
  }

  const masked = maskCssStrings(cleaned);
  if (/(?:^|[;{])\s*behavior\s*:/i.test(masked) || /-moz-binding\s*:/i.test(masked)) {
    throw fail("overlay_css_rejected", "Legacy binding CSS is not supported in overlays");
  }
  if (/javascript\s*:/i.test(masked)) throw fail("overlay_css_rejected", "javascript: is not supported in overlays");
  return css;
}

function cspFor(descriptor) {
  const network = descriptor.permissions.includes("network") && descriptor.network.length
    ? ["'self'", ...descriptor.network.flatMap((domain) => [`https://${domain}`, `wss://${domain}`])]
    : ["'self'"];
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    `connect-src ${network.join(" ")}`,
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
  ].join("; ");
}

function clampNumber(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function fitSize(width, height, workArea) {
  const maxWidth = Math.max(1, Math.floor(workArea.width));
  const maxHeight = Math.max(1, Math.floor(workArea.height));
  const minWidth = Math.min(MIN_WINDOW, maxWidth);
  const minHeight = Math.min(MIN_WINDOW, maxHeight);
  return {
    width: clampNumber(Math.round(width), minWidth, maxWidth),
    height: clampNumber(Math.round(height), minHeight, maxHeight),
  };
}

function clampPosition(rect, workArea) {
  const width = Math.min(rect.width, Math.max(1, workArea.width));
  const height = Math.min(rect.height, Math.max(1, workArea.height));
  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  return {
    x: clampNumber(rect.x, workArea.x, maxX),
    y: clampNumber(rect.y, workArea.y, maxY),
    width,
    height,
  };
}

function intersects(a, b) {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)) > 0;
}

function centerOf(rect) {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function boolean(value, code = "invalid_payload") {
  if (typeof value !== "boolean") throw fail(code, "Expected a boolean");
  return value;
}

function dimension(value) {
  if (!finite(value) || value <= 0) throw fail("invalid_payload", "Expected a positive window dimension");
  return value;
}

function parseFollow(value) {
  if (value === undefined || value === null || value === false) return undefined;
  if (value === true) return { anchor: "bottom-right", x: 0, y: 0 };
  if (typeof value !== "object" || Array.isArray(value)) throw fail("invalid_payload", "Expected a followMainWindow object");
  const offset = value.offset ?? {};
  if (!offset || typeof offset !== "object" || Array.isArray(offset)) throw fail("invalid_payload", "Expected a follow offset");
  const x = offset.x ?? 0;
  const y = offset.y ?? 0;
  if (!finite(x) || !finite(y)) throw fail("invalid_payload", "Expected numeric follow offsets");
  return { x, y };
}

function checkWindowId(value) {
  if (typeof value !== "string" || !value || value.length > 128) throw fail("invalid_payload", "Expected a windowId");
  return value;
}

function checkRpc(action, payload) {
  if (typeof action !== "string" || !action || action.length > MAX_ACTION || /[\u0000-\u001f\u007f]/.test(action)) {
    throw fail("invalid_payload", "Invalid plugin RPC action");
  }
  let encoded;
  try {
    encoded = JSON.stringify(payload ?? null);
  } catch {
    throw fail("invalid_payload", "Plugin RPC payload is not JSON serializable");
  }
  if (encoded.length > MAX_RPC_BYTES) throw fail("invalid_payload", "Plugin RPC payload is too large");
  return payload;
}

function cleanMessage(name, data) {
  if (typeof name !== "string" || !name.trim() || name.length > MAX_ACTION || /\p{Cc}/u.test(name)) {
    throw pluginError("invalid_payload");
  }
  try {
    const json = JSON.stringify(data ?? null, (_key, value) => {
      if (typeof value === "undefined" || typeof value === "symbol" || typeof value === "function" ||
          (typeof value === "number" && !Number.isFinite(value))) throw pluginError("invalid_payload");
      return value;
    });
    if (Buffer.byteLength(json) <= MAX_RPC_BYTES) return JSON.parse(json);
  } catch {
    // Serialization failed (for example, cyclic data).
  }
  throw pluginError("invalid_payload");
}

function interactiveRegions(value) {
  if (!Array.isArray(value) || value.length > 32) throw pluginError("invalid_payload");
  return Array.from(value, (rect) => {
    const { x, y, width, height } = rect ?? {};
    if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || width <= 0 || height <= 0) {
      throw pluginError("invalid_payload");
    }
    return { x, y, width, height };
  });
}

/**
 * `deps`: { BrowserWindow, session, screen, ipcMain, preload, rendererRpc }. Nothing Electron-specific is imported here.
 * `rendererRpc(pluginId, windowId, action, payload)` forwards a plugin page's request to its Bun host and returns a promise.
 */
export function createPluginSurfaces({ BrowserWindow, session, screen, ipcMain, preload, rendererRpc, onMainChange }) {
  if (!BrowserWindow || !session?.fromPartition || !ipcMain || typeof preload !== "string" || typeof rendererRpc !== "function") {
    throw new TypeError("createPluginSurfaces requires BrowserWindow, session, ipcMain, preload and rendererRpc");
  }

  let disposed = false;
  const descriptors = new Map();
  const windows = new Map();
  const byWebContents = new Map();
  const mains = new Map();
  const handledProtocols = new Set();
  const overlayEntries = new Map();
  const focusedMains = new Set();
  let overlayQueue = Promise.resolve();
  let protocolHandled = false;

  function scheduleOverlay(work) {
    const result = overlayQueue.then(work);
    overlayQueue = result.catch(() => {});
    return result;
  }

  function displays() {
    try {
      const list = screen?.getAllDisplays?.() ?? [];
      if (list.length) return list;
    } catch {
      /* headless display server without RandR */
    }
    try {
      return [screen.getPrimaryDisplay()];
    } catch {
      return [];
    }
  }

  function displayFor(rect) {
    try {
      const display = screen.getDisplayMatching(rect);
      if (display?.workArea) return display;
    } catch {
      /* fall through */
    }
    return displays()[0];
  }

  function nearestDisplay(rect) {
    try {
      const display = screen.getDisplayNearestPoint({ x: Math.round(rect.x), y: Math.round(rect.y) });
      if (display?.workArea) return display;
    } catch {
      /* fall through */
    }
    const list = displays();
    const point = centerOf(rect);
    let best;
    let bestDistance = Infinity;
    for (const display of list) {
      const area = display.workArea;
      const dx = point.x - (area.x + area.width / 2);
      const dy = point.y - (area.y + area.height / 2);
      const distance = dx * dx + dy * dy;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = display;
      }
    }
    return best ?? list[0];
  }

  function activeMain() {
    let recent;
    for (const win of focusedMains) if (!win.isDestroyed()) recent = win;
    if (recent) return recent;
    for (const win of mains.keys()) if (!win.isDestroyed()) return win;
    return undefined;
  }

  function positionFollowing(record, requested, { raise = false } = {}) {
    if (!record.follow || record.finalized) return;
    const main = activeMain();
    if (!main || main.isDestroyed() || record.win.isDestroyed()) return;
    const mainBounds = main.getBounds();
    const display = displayFor(mainBounds);
    if (!display?.workArea) return;
    const { width, height } = requested ?? record.win.getBounds();
    const size = fitSize(width, height, display.workArea);
    const x = record.follow.anchor === "bottom-right"
      ? Math.round(mainBounds.x + mainBounds.width - size.width - 24)
      : Math.round(mainBounds.x + record.follow.x);
    const y = record.follow.anchor === "bottom-right"
      ? Math.round(mainBounds.y + mainBounds.height - size.height - 24)
      : Math.round(mainBounds.y + record.follow.y);
    const bounds = clampPosition({ x, y, ...size }, display.workArea);
    record.win.setBounds(bounds);
    if (raise && record.win.isVisible() && !record.alwaysOnTop) {
      try { record.win.moveTop?.(); } catch { /* headless/WM may not support moveTop */ }
    }
  }

  function updateFollowing(options) {
    for (const record of windows.values()) positionFollowing(record, undefined, options);
  }
  function recoverOffscreen() {
    const list = displays();
    if (!list.length) return;
    for (const record of windows.values()) {
      if (record.finalized || record.win.isDestroyed()) continue;
      const bounds = record.win.getBounds();
      if (list.some((display) => intersects(display.workArea, bounds))) continue;
      const display = nearestDisplay(bounds);
      if (!display?.workArea) continue;
      const point = centerOf(bounds);
      const size = fitSize(bounds.width, bounds.height, display.workArea);
      record.win.setBounds(clampPosition({
        x: Math.round(point.x - size.width / 2),
        y: Math.round(point.y - size.height / 2),
        ...size,
      }, display.workArea));
    }
  }

  function overlayReady(state) {
    const win = state.win;
    if (win.isDestroyed() || !canSend(win.webContents)) return false;
    try {
      if (!win.webContents.getURL()) return false;
      if (win.webContents.isLoadingMainFrame()) return false;
    } catch {
      return false;
    }
    return true;
  }

  async function applyOverlays(state, removeExisting) {
    if (disposed || !overlayReady(state)) return;
    const contents = state.win.webContents;
    if (removeExisting) {
      for (const key of state.overlayKeys.values()) {
        try {
          await contents.removeInsertedCSS(key);
        } catch {
          /* the document navigated away and dropped the stylesheet */
        }
      }
      state.overlayKeys.clear();
    }
    for (const [pluginId, entry] of overlayEntries) {
      if (disposed) return;
      if (state.overlayKeys.has(pluginId) || contents.isDestroyed()) continue;
      try {
        const key = await contents.insertCSS(entry.css, { cssOrigin: "user" });
        state.overlayKeys.set(pluginId, key);
      } catch {
        /* the window may have navigated or closed while the CSS was being inserted */
      }
    }
  }

  async function reapplyOverlays() {
    for (const state of mains.values()) await applyOverlays(state, true);
  }

  function detachMain(win, removeStyles = true) {
    const state = mains.get(win);
    if (!state) return;
    mains.delete(win);
    for (const { target, event, handler } of state.listeners) {
      try {
        target.removeListener(event, handler);
      } catch {
        /* target already destroyed */
      }
    }
    state.listeners = [];
    focusedMains.delete(win);
    if (removeStyles && !win.isDestroyed() && !win.webContents.isDestroyed() && state.overlayKeys.size) {
      const keys = [...state.overlayKeys.values()];
      state.overlayKeys.clear();
      void scheduleOverlay(async () => {
        for (const key of keys) {
          try {
            await win.webContents.removeInsertedCSS(key);
          } catch {
            /* window closed */
          }
        }
      });
    }
    updateFollowing();
    onMainChange?.();
  }

  function listen(state, target, event, handler) {
    target.on(event, handler);
    state.listeners.push({ target, event, handler });
  }

  function attachMain(win) {
    if (disposed) throw fail("disposed", "Plugin surfaces are disposed");
    if (!win || win.isDestroyed()) throw fail("invalid_window", "Expected a live main window");
    for (const record of windows.values()) if (record.win === win) throw fail("invalid_window", "A plugin window cannot be attached as main");
    if (mains.has(win)) {
      if (win.isFocused()) {
        focusedMains.delete(win);
        focusedMains.add(win);
        updateFollowing();
        onMainChange?.();
      }
      return () => detachMain(win);
    }

    const state = { win, overlayKeys: new Map(), listeners: [] };
    trackWebContents(win.webContents);
    mains.set(win, state);
    if (win.isFocused()) focusedMains.add(win);
    listen(state, win, "focus", () => {
      focusedMains.delete(win);
      focusedMains.add(win);
      updateFollowing({ raise: true });
      onMainChange?.();
    });
    for (const event of ["move", "resize", "restore", "blur", "show", "hide", "minimize"]) {
      listen(state, win, event, () => {
        if (activeMain() === win && (event === "move" || event === "resize" || event === "restore" || event === "show")) {
          updateFollowing({ raise: event === "restore" || event === "show" });
        }
        onMainChange?.();
      });
    }
    listen(state, win.webContents, "did-stop-loading", () => {
      void scheduleOverlay(() => applyOverlays(state, true));
    });
    listen(state, win.webContents, "render-process-gone", () => {
      state.overlayKeys.clear();
    });
    if (overlayReady(state)) void scheduleOverlay(() => applyOverlays(state, false));
    updateFollowing();
    onMainChange?.();
    return () => detachMain(win);
  }

  async function loadOverlay(descriptor) {
    const parsed = parseRelativeAssetPath(descriptor.overlay, "invalid_overlay");
    const { real, stat } = await statAsset(descriptor.assetsDir, parsed.relative);
    if (stat.size > MAX_OVERLAY_BYTES) throw fail("overlay_css_rejected", "Overlay CSS is too large");
    let css;
    try {
      css = await fs.readFile(real, "utf8");
    } catch {
      throw fail("overlay_css_read_failed", "Overlay CSS could not be read");
    }
    validateOverlayCss(css, descriptor.id);
    return { css, sourceKey: `${descriptor.assetsDir}\0${parsed.relative}` };
  }

  async function reconcileOverlays(next, result) {
    let changed = false;
    for (const [pluginId, descriptor] of next) {
      if (descriptor.mode !== "overlay" || !descriptor.overlay) {
        if (overlayEntries.delete(pluginId)) changed = true;
        continue;
      }
      const sourceKey = `${descriptor.assetsDir}\0${descriptor.overlay}`;
      if (overlayEntries.get(pluginId)?.sourceKey === sourceKey) continue;
      try {
        overlayEntries.set(pluginId, await loadOverlay(descriptor));
        changed = true;
      } catch (error) {
        if (overlayEntries.delete(pluginId)) changed = true;
        result.errors.push({ id: pluginId, code: error.code ?? "overlay_invalid", message: error.message });
      }
    }
    for (const pluginId of [...overlayEntries.keys()]) {
      if (next.has(pluginId)) continue;
      overlayEntries.delete(pluginId);
      changed = true;
    }
    return changed;
  }

  function configure(input) {
    if (disposed) throw fail("disposed", "Plugin surfaces are disposed");
    if (!Array.isArray(input)) throw new TypeError("configure expects an array of plugin descriptors");
    const result = { configured: [], overlays: [], errors: [] };
    const next = new Map();
    for (const raw of input) {
      try {
        const descriptor = validateDescriptor(raw);
        if (next.has(descriptor.id)) throw fail("invalid_descriptor", "Duplicate plugin id");
        next.set(descriptor.id, descriptor);
        result.configured.push(descriptor.id);
      } catch (error) {
        const id = typeof raw?.id === "string" ? raw.id : "<invalid>";
        result.errors.push({ id, code: error.code ?? "invalid_descriptor", message: error.message });
      }
    }

    for (const [pluginId, previous] of descriptors) {
      const descriptor = next.get(pluginId);
      if (!descriptor || descriptorKey(previous) !== descriptorKey(descriptor)) destroyWindowsForPlugin(pluginId);
    }
    descriptors.clear();
    for (const [pluginId, descriptor] of next) descriptors.set(pluginId, descriptor);

    return scheduleOverlay(async () => {
      if (disposed) return result;
      if (await reconcileOverlays(next, result)) await reapplyOverlays();
      result.overlays = [...overlayEntries.keys()];
      return result;
    });
  }

  async function serveAsset(request, scope) {
    const method = request?.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") return new Response("method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("bad request", { status: 400 });
    }
    if (url.protocol !== `${PLUGIN_SCHEME}:` || url.username || url.password || url.port) return new Response("not found", { status: 404 });
    const pluginId = url.hostname;
    if (scope.kind === "plugin" && pluginId !== scope.pluginId) return new Response("not found", { status: 404 });
    const descriptor = ID.test(pluginId) ? descriptors.get(pluginId) : undefined;
    if (!descriptor || !descriptor.assetsDir || !assetAllowed(descriptor, scope.kind)) return new Response("not found", { status: 404 });
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return new Response("bad request", { status: 400 });
    }
    if (!pathname.startsWith("/") || pathname.includes("\0")) return new Response("not found", { status: 404 });
    const relative = pathname.slice(1);
    let file;
    try {
      file = await statAsset(descriptor.assetsDir, relative);
    } catch (error) {
      return new Response("not found", { status: error?.code === "invalid_asset_path" ? 403 : 404 });
    }
    const extension = path.extname(file.real).toLowerCase();
    if (scope.kind === "main" && !OVERLAY_STATIC.has(extension)) return new Response("not found", { status: 404 });
    const headers = {
      "content-type": TYPES[extension] ?? "application/octet-stream",
      "content-length": String(file.stat.size),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": scope.kind === "main" ? "cross-origin" : "same-origin",
      "content-security-policy": cspFor(descriptor),
    };
    if (scope.kind === "main") headers["access-control-allow-origin"] = "*";
    if (method === "HEAD") return new Response(null, { status: 200, headers });
    try {
      return new Response(await fs.readFile(file.real), { status: 200, headers });
    } catch {
      return new Response("not found", { status: 404 });
    }
  }

  function handle(protocol) {
    if (disposed) throw fail("disposed", "Plugin surfaces are disposed");
    if (!protocol?.handle) throw new TypeError("handle expects an Electron protocol implementation");
    if (handledProtocols.has(protocol)) return;
    protocol.handle(PLUGIN_SCHEME, (request) => serveAsset(request, { kind: "main" }));
    handledProtocols.add(protocol);
    protocolHandled = true;
  }

  function installSession(pluginId, windowId) {
    const pluginSession = session.fromPartition(`cgs-plugin-${pluginId}-${windowId}`, { cache: false });
    pluginSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    pluginSession.setPermissionCheckHandler(() => false);
    if (typeof pluginSession.setDevicePermissionHandler === "function") pluginSession.setDevicePermissionHandler(() => false);
    if (typeof pluginSession.setSpellCheckerEnabled === "function") pluginSession.setSpellCheckerEnabled(false);

    pluginSession.protocol.handle(PLUGIN_SCHEME, (request) => serveAsset(request, { kind: "plugin", pluginId }));
    handledProtocols.add(pluginSession.protocol);

    pluginSession.webRequest.onBeforeRequest({ urls: ["<all_urls>"] }, (details, callback) => {
      if (disposed) return callback({ cancel: true });
      const current = descriptors.get(pluginId);
      if (!current) return callback({ cancel: true });
      let url;
      try {
        url = new URL(details.url);
      } catch {
        return callback({ cancel: true });
      }
      if (url.protocol === `${PLUGIN_SCHEME}:`) {
        return callback({ cancel: url.hostname !== pluginId || Boolean(url.port) });
      }
      if (url.protocol === "devtools:" || url.protocol === "chrome:" || url.protocol === "chrome-devtools:") return callback({});
      if (url.protocol === "data:" || url.protocol === "blob:") return callback({});
      if ((url.protocol === "https:" || url.protocol === "wss:") && !url.port && !url.username && !url.password) {
        const allowed = current.permissions.includes("network") && current.network.includes(url.hostname.toLowerCase());
        if (allowed) return callback({});
      }
      return callback({ cancel: true });
    });
    return pluginSession;
  }

  function cleanupRecord(record) {
    if (record.finalized) return;
    record.finalized = true;
    clearInterval(record.regionTimer);
    record.regionTimer = undefined;
    record.drag = undefined;
    if (windows.get(record.windowId) === record) windows.delete(record.windowId);
    if (record.webContentsId !== undefined) byWebContents.delete(record.webContentsId);
    const pluginSession = record.pluginSession;
    if (!pluginSession) return;
    try {
      pluginSession.webRequest.onBeforeRequest(null);
    } catch {
      /* already closed */
    }
    try {
      pluginSession.setPermissionRequestHandler(null);
      pluginSession.setPermissionCheckHandler(null);
      if (typeof pluginSession.setDevicePermissionHandler === "function") pluginSession.setDevicePermissionHandler(null);
    } catch {
      /* already closed */
    }
    try {
      pluginSession.protocol.unhandle(PLUGIN_SCHEME);
      handledProtocols.delete(pluginSession.protocol);
    } catch {
      /* not handled on this session */
    }
    void Promise.resolve()
      .then(() => pluginSession.clearStorageData())
      .catch(() => {});
    void Promise.resolve()
      .then(() => pluginSession.clearCache())
      .catch(() => {});
  }

  function destroyRecord(record) {
    if (!record.finalized && !record.win.isDestroyed()) record.win.destroy();
    cleanupRecord(record);
  }

  function destroyWindowsForPlugin(pluginId) {
    for (const record of [...windows.values()]) if (record.pluginId === pluginId) destroyRecord(record);
  }

  function recordOf(event) {
    const record = byWebContents.get(event.sender.id);
    if (!record || record.finalized) return undefined;
    if (event.senderFrame && event.senderFrame !== event.sender.mainFrame) return undefined;
    return record;
  }

  function windowOf(pluginId, windowId) {
    const record = windows.get(windowId);
    if (!record || record.finalized || record.pluginId !== pluginId) throw fail("window_not_found", "Plugin window not found");
    return record;
  }

  function chooseDisplay(x, y) {
    try {
      if (finite(x) && finite(y)) return screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) });
    } catch {
      /* fall through */
    }
    return displayFor({ x: x ?? 0, y: y ?? 0, width: 1, height: 1 });
  }

  async function openWindow(descriptor, payload) {
    if (descriptor.mode !== "normal") throw fail("mode_does_not_allow_windows", "Overlay plugins cannot open windows");
    if (!descriptor.permissions.includes("window:overlay")) throw fail("permission_required", "window:overlay is required");
    if (!descriptor.assetsDir) throw fail("assets_unavailable", "Plugin assets are not available");
    const request = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    const parsedPath = parseRelativeAssetPath(request.url ?? "index.html");
    await statAsset(descriptor.assetsDir, parsedPath.relative);
    if (descriptors.get(descriptor.id) !== descriptor || disposed) throw fail("plugin_not_enabled", "Plugin is not enabled");
    const follow = parseFollow(request.followMainWindow);
    const transparent = request.transparent === undefined ? true : boolean(request.transparent);
    const alwaysOnTop = request.alwaysOnTop === undefined ? false : boolean(request.alwaysOnTop);
    const clickThrough = request.clickThrough === undefined ? true : boolean(request.clickThrough);
    const width = request.width === undefined ? DEFAULT_WINDOW : dimension(request.width);
    const height = request.height === undefined ? DEFAULT_WINDOW : dimension(request.height);
    const hasX = request.x !== undefined;
    const hasY = request.y !== undefined;
    if (hasX !== hasY) throw fail("invalid_payload", "Window position needs both x and y");
    if (hasX && (!finite(request.x) || !finite(request.y))) throw fail("invalid_payload", "Expected numeric window coordinates");

    const display = chooseDisplay(request.x, request.y);
    const workArea = display?.workArea ?? { x: 0, y: 0, width: 1280, height: 1024 };
    const size = fitSize(width, height, workArea);
    const bounds = hasX
      ? clampPosition({ x: Math.round(request.x), y: Math.round(request.y), ...size }, workArea)
      : clampPosition({
          x: Math.round(workArea.x + workArea.width - size.width - 28),
          y: Math.round(workArea.y + workArea.height - size.height - 28),
          ...size,
        }, workArea);

    const windowId = randomUUID();
    let pluginSession;
    let pluginWindow;
    try {
      pluginSession = installSession(descriptor.id, windowId);
      pluginWindow = new BrowserWindow({
        ...bounds,
        show: false,
        title: "CGS Plugin",
        frame: false,
        transparent,
        backgroundColor: transparent ? "#00000000" : "#141416",
        ...(process.platform === "linux" ? { type: "utility" } : {}),
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        hasShadow: false,
        autoHideMenuBar: true,
        webPreferences: {
          preload,
          session: pluginSession,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          nodeIntegrationInWorker: false,
          nodeIntegrationInSubFrames: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          webviewTag: false,
          spellcheck: false,
          additionalArguments: [`--cgs-plugin-id=${descriptor.id}`, `--cgs-plugin-window=${windowId}`],
        },
      });
    } catch (error) {
      if (pluginWindow && !pluginWindow.isDestroyed()) pluginWindow.destroy();
      if (pluginSession) {
        try {
          pluginSession.protocol.unhandle(PLUGIN_SCHEME);
          handledProtocols.delete(pluginSession.protocol);
        } catch {
          /* no handler */
        }
      }
      throw error;
    }

    const record = {
      windowId,
      pluginId: descriptor.id,
      win: pluginWindow,
      pluginSession,
      webContentsId: pluginWindow.webContents.id,
      alwaysOnTop,
      clickThrough,
      follow: follow ? { ...follow } : undefined,
      drag: undefined,
      finalized: false,
    };
    trackWebContents(pluginWindow.webContents);
    windows.set(windowId, record);
    byWebContents.set(record.webContentsId, record);

    try {
      pluginWindow.removeMenu();
      pluginWindow.setMenuBarVisibility(false);
    } catch {
      /* not every platform exposes a menu */
    }
    pluginWindow.setAlwaysOnTop(alwaysOnTop, "floating");
    syncClickThrough(record);
    pluginWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    const stay = (event, target) => {
      let url;
      try {
        url = new URL(target);
      } catch {
        event.preventDefault();
        return;
      }
      if (url.protocol !== `${PLUGIN_SCHEME}:` || url.hostname !== descriptor.id) event.preventDefault();
    };
    pluginWindow.webContents.on("will-navigate", stay);
    pluginWindow.webContents.on("will-redirect", stay);
    pluginWindow.webContents.on("will-attach-webview", (event) => event.preventDefault());
    pluginWindow.on("closed", () => cleanupRecord(record));
    if (process.platform === "linux") {
      for (const event of ["show", "hide", "minimize", "restore"]) pluginWindow.on(event, () => syncClickThrough(record));
    }
    pluginWindow.webContents.on("render-process-gone", () => {
      if (!record.finalized) {
        if (!pluginWindow.isDestroyed()) pluginWindow.destroy();
        cleanupRecord(record);
      }
    });
    const show = () => {
      if (pluginWindow.isDestroyed() || record.finalized) return;
      if (!pluginWindow.isVisible()) pluginWindow.showInactive();
      try { pluginWindow.moveTop?.(); } catch { /* headless/WM may not support moveTop */ }
    };
    pluginWindow.once("ready-to-show", show);
    pluginWindow.webContents.once("did-finish-load", show);
    const url = assetUrl(descriptor.id, parsedPath.relative);
    try {
      await pluginWindow.loadURL(url);
    } catch (error) {
      destroyRecord(record);
      throw fail("asset_load_failed", `Plugin window could not load its asset: ${error.message}`);
    }
    if (record.finalized || pluginWindow.isDestroyed()) throw fail("window_not_found", "Plugin window closed while loading");
    if (record.follow) positionFollowing(record, undefined, { raise: true });
    return { windowId, bounds: pluginWindow.getBounds() };
  }
  function pointerInInteractiveRegion(record) {
    try {
      const point = screen.getCursorScreenPoint();
      const bounds = record.win.getBounds();
      const x = point.x - bounds.x;
      const y = point.y - bounds.y;
      return x >= 0 && x < bounds.width && y >= 0 && y < bounds.height &&
        record.regions.some((region) => x >= region.x && x - region.x < region.width &&
          y >= region.y && y - region.y < region.height);
    } catch {
      return false;
    }
  }

  function syncClickThrough(record) {
    const { win } = record;
    const alive = !disposed && !record.finalized && !win.isDestroyed();
    const poll = alive && process.platform === "linux" && record.clickThrough && record.regions?.length &&
      win.isVisible() && !win.isMinimized();
    if (poll && !record.regionTimer) {
      record.regionTimer = setInterval(() => syncClickThrough(record), 80);
      record.regionTimer.unref();
    } else if (!poll && record.regionTimer) {
      clearInterval(record.regionTimer);
      record.regionTimer = undefined;
    }
    if (!alive) return;
    const ignore = record.clickThrough && !(poll && (record.drag || pointerInInteractiveRegion(record)));
    if (record.ignoreMouse === ignore) return;
    record.ignoreMouse = ignore;
    if (ignore && (process.platform === "darwin" || process.platform === "win32")) {
      win.setIgnoreMouseEvents(true, { forward: true });
    } else {
      win.setIgnoreMouseEvents(ignore);
    }
  }

  function setClickThrough(record, value) {
    record.clickThrough = boolean(value);
    syncClickThrough(record);
    return { clickThrough: record.clickThrough };
  }

  function resizeWindow(record, width, height) {
    if (record.finalized || record.win.isDestroyed()) throw fail("window_not_found", "Plugin window not found");
    const { win } = record;
    const before = win.getBounds();
    const main = record.follow && activeMain();
    const display = displayFor(main ? main.getBounds() : before);
    const workArea = display?.workArea ?? { x: 0, y: 0, width: 1280, height: 1024 };
    const size = fitSize(dimension(width), dimension(height), workArea);
    if (before.width === size.width && before.height === size.height) return before;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        win.removeListener("resize", resized);
        win.removeListener("closed", closed);
      };
      const resized = () => {
        const bounds = win.getBounds();
        if (bounds.width !== size.width || bounds.height !== size.height) return;
        cleanup();
        resolve(bounds);
      };
      const closed = () => {
        cleanup();
        reject(fail("window_not_found", "Plugin window closed while resizing"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(fail("resize_failed", "The window manager did not apply the requested size"));
      }, 1_000);
      win.on("resize", resized);
      win.on("closed", closed);
      try {
        if (main) positionFollowing(record, size);
        else win.setBounds(clampPosition({ ...before, ...size }, workArea));
        resized();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  async function call(pluginId, method, payload) {
    if (disposed) throw fail("disposed", "Plugin surfaces are disposed");
    if (typeof pluginId !== "string") throw fail("invalid_payload", "Expected a plugin id");
    const descriptor = descriptors.get(pluginId);
    if (!descriptor) throw fail("plugin_not_enabled", "Plugin is not enabled");
    const request = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};

    switch (method) {
      case "open":
        return openWindow(descriptor, request);
      case "close": {
        if (request.windowId === undefined) {
          const before = windows.size;
          destroyWindowsForPlugin(pluginId);
          return { closed: before - windows.size };
        }
        const record = windows.get(checkWindowId(request.windowId));
        if (!record || record.pluginId !== pluginId) return { closed: 0 };
        destroyRecord(record);
        return { closed: 1 };
      }
      case "resize": {
        const record = windowOf(pluginId, checkWindowId(request.windowId));
        return resizeWindow(record, request.width, request.height);
      }
      case "setAlwaysOnTop": {
        const record = windowOf(pluginId, checkWindowId(request.windowId));
        const value = boolean(request.value);
        record.win.setAlwaysOnTop(value, "floating");
        record.alwaysOnTop = value;
        return { alwaysOnTop: value };
      }
      case "setClickThrough": {
        const record = windowOf(pluginId, checkWindowId(request.windowId));
        return setClickThrough(record, request.value);
      }
      case "send": {
        const record = windows.get(checkWindowId(request.windowId));
        const clean = cleanMessage(request.name, request.data);
        if (!record || record.pluginId !== pluginId || record.finalized || record.win.isDestroyed()) return { sent: false };
        return { sent: safeSend(record.win.webContents, PLUGIN_CHANNELS.message, request.name, clean) };
      }
      case "bounds": {
        const record = windowOf(pluginId, checkWindowId(request.windowId));
        return record.win.getBounds();
      }
      case "followMainWindow": {
        const record = windowOf(pluginId, checkWindowId(request.windowId));
        const enabled = boolean(request.enabled);
        if (enabled) {
          const offset = parseFollow(request.offset === undefined ? true : { offset: request.offset }) ?? { anchor: "bottom-right", x: 0, y: 0 };
          record.follow = offset;
          positionFollowing(record, undefined, { raise: true });
          return { followMainWindow: { enabled: true, offset: { x: offset.x, y: offset.y } } };
        }
        record.follow = undefined;
        return { followMainWindow: { enabled: false, offset: undefined } };
      }
      default:
        throw fail("unsupported_method", `Unsupported window method: ${String(method)}`);
    }
  }

  function windowRequest(record, request) {
    if (!request || typeof request !== "object" || Array.isArray(request)) throw fail("invalid_payload", "Expected a window request");
    switch (request.method) {
      case "resize":
        return resizeWindow(record, request.width, request.height);
      case "setAlwaysOnTop": {
        const value = boolean(request.value);
        record.win.setAlwaysOnTop(value, "floating");
        record.alwaysOnTop = value;
        return { alwaysOnTop: value };
      }
      case "setClickThrough":
        return setClickThrough(record, request.value);
      case "setInteractiveRegions": {
        record.regions = interactiveRegions(request.regions);
        syncClickThrough(record);
        return { count: record.regions.length };
      }
      case "bounds":
        return record.win.getBounds();
      default:
        throw fail("unsupported_method", `Unsupported window request: ${String(request.method)}`);
    }
  }

  const rpcHandler = async (event, action, payload) => {
    const record = recordOf(event);
    if (!record) throw fail("plugin_window_required", "Plugin RPC requires a plugin window");
    const clean = checkRpc(action, payload);
    return rendererRpc(record.pluginId, record.windowId, action, clean);
  };

  const windowHandler = async (event, request) => {
    const record = recordOf(event);
    if (!record) throw fail("plugin_window_required", "Plugin window control requires a plugin window");
    return windowRequest(record, request);
  };

  const dragHandler = (event, message) => {
    const record = recordOf(event);
    if (!record || disposed || record.win.isDestroyed()) return;
    const phase = message?.phase;
    if (phase === "start") {
      if (!finite(message.screenX) || !finite(message.screenY)) return;
      const [x, y] = record.win.getPosition();
      record.drag = { offsetX: message.screenX - x, offsetY: message.screenY - y };
      syncClickThrough(record);
      return;
    }
    if (phase === "move" && record.drag) {
      if (!finite(message.screenX) || !finite(message.screenY)) return;
      record.win.setPosition(
        Math.round(message.screenX - record.drag.offsetX),
        Math.round(message.screenY - record.drag.offsetY),
      );
      return;
    }
    if (phase === "end") {
      record.drag = undefined;
      syncClickThrough(record);
    }
  };

  ipcMain.handle(PLUGIN_CHANNELS.rpc, rpcHandler);
  ipcMain.handle(PLUGIN_CHANNELS.window, windowHandler);
  ipcMain.on(PLUGIN_CHANNELS.drag, dragHandler);

  const onDisplayChange = () => {
    if (disposed) return;
    recoverOffscreen();
    updateFollowing();
    onMainChange?.();
  };
  screen?.on?.("display-removed", onDisplayChange);
  screen?.on?.("display-metrics-changed", onDisplayChange);
  screen?.on?.("display-added", onDisplayChange);

  async function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      ipcMain.removeHandler(PLUGIN_CHANNELS.rpc);
      ipcMain.removeHandler(PLUGIN_CHANNELS.window);
      ipcMain.removeListener(PLUGIN_CHANNELS.drag, dragHandler);
    } catch {
      /* already removed */
    }
    screen?.removeListener?.("display-removed", onDisplayChange);
    screen?.removeListener?.("display-metrics-changed", onDisplayChange);
    screen?.removeListener?.("display-added", onDisplayChange);
    for (const record of [...windows.values()]) destroyRecord(record);
    await overlayQueue.catch(() => {});
    const removals = [];
    for (const state of mains.values()) {
      for (const { target, event, handler } of state.listeners) {
        try {
          target.removeListener(event, handler);
        } catch {
          /* target destroyed */
        }
      }
      state.listeners = [];
      if (!state.win.isDestroyed() && !state.win.webContents.isDestroyed()) {
        for (const key of state.overlayKeys.values()) {
          removals.push(state.win.webContents.removeInsertedCSS(key).catch(() => {}));
        }
      }
      state.overlayKeys.clear();
    }
    mains.clear();
    focusedMains.clear();
    await Promise.all(removals);
    for (const protocol of handledProtocols) {
      try {
        protocol.unhandle(PLUGIN_SCHEME);
      } catch {
        /* no handler */
      }
    }
    handledProtocols.clear();
    overlayEntries.clear();
    descriptors.clear();
    protocolHandled = false;
  }

  return {
    handle,
    configure,
    attachMain,
    activeMain,
    mainForClient: (id) => {
      for (const win of mains.keys()) if (!win.isDestroyed() && win.webContents.id === id) return win;
    },
    mainSnapshot: () => ({
      activeWindowId: activeMain()?.id ?? null,
      windows: [...mains.keys()].filter((win) => !win.isDestroyed()).map((win) => ({
        ...win.getBounds(), windowId: win.id, focused: win.isFocused(), visible: win.isVisible(), minimized: win.isMinimized(),
      })),
    }),
    closePluginWindows: destroyWindowsForPlugin,
    call,
    dispose,
    /** Diagnostics for the host/acceptance script; never used for authorization. */
    get disposed() { return disposed; },
    get protocolHandled() { return protocolHandled; },
  };
}
