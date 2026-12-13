// Chrome-style tab windows (ADR 0066 §5): the main process owns the window registry, the initial payload a torn-off
// window starts from, and the drag/drop handoff between windows. The renderer owns everything a tab shows; this module
// only moves a serializable snapshot (session identity plus the unsent draft) and never sees an omp stream.
//
// A merge has two phases so the destination attaches only after the source let go: `drop` reserves a token, the source
// removes its tab (closing that stream), then `commit` delivers the payload to the destination. That keeps ADR 0047's
// single controller from showing a red ControlLock during normal window-to-window moves.
import { canSend, safeSend, trackWebContents } from "./safe-send.mjs";
export const TAB_CHANNELS = {
  initial: "cgs:tabs:initial",
  report: "cgs:tabs:report",
  findSession: "cgs:tabs:find-session",
  dragMove: "cgs:tabs:drag-move",
  drop: "cgs:tabs:drop",
  tearOff: "cgs:tabs:tear-off",
  commit: "cgs:tabs:commit",
  closeSelf: "cgs:tabs:close-self",
  activate: "cgs:tabs:activate",
  receive: "cgs:tabs:receive",
  preview: "cgs:tabs:preview",
};

/** The band at the top of a window that counts as its tab strip (DIP, content coordinates: windows are frameless). */
export const TAB_STRIP_HEIGHT = 46;
/** How long a merge reservation may wait for the source to close its tab. */
const MERGE_TTL_MS = 10_000;
const MAX_TABS = 64;
const MAX_TEXT = 200_000;
const MAX_IMAGES = 16;
const MAX_IMAGE_CHARS = 8 * 1024 * 1024;
const MAX_TOTAL_IMAGE_CHARS = 32 * 1024 * 1024;
const MAX_REFS = 500;
const MAX_PATH = 4096;
const MAX_TITLE = 300;
export const TEAR_OFF_SIZE = { width: 1360, height: 880 };

function cleanString(value, limit) {
  return typeof value === "string" ? value.slice(0, limit) : undefined;
}

function cleanImage(value) {
  if (!value || typeof value !== "object") return undefined;
  const mimeType = cleanString(value.mimeType, 100);
  const data = cleanString(value.data, MAX_IMAGE_CHARS);
  if (!mimeType || !data || !/^image\/[a-z0-9.+-]+$/i.test(mimeType)) return undefined;
  return { mimeType, data };
}

/** One tab's transferable state. Anything malformed is dropped rather than allowed to cross a window boundary. */
export function sanitizeTabPayload(value) {
  if (!value || typeof value !== "object") return undefined;
  const tabId = cleanString(value.tabId, 100);
  const cwd = cleanString(value.cwd, MAX_PATH);
  const sessionPath = cleanString(value.sessionPath, MAX_PATH);
  const incognito = value.incognito === true;
  if (value.deviceKey !== undefined && (typeof value.deviceKey !== "string" || !value.deviceKey || value.deviceKey.length > MAX_PATH || incognito)) return undefined;
  if (!tabId || sessionPath === "" || (cwd === undefined && !incognito)) return undefined;
  const draft = value.draft && typeof value.draft === "object" ? value.draft : undefined;
  const images = [];
  let imageChars = 0;
  if (Array.isArray(draft?.images)) {
    for (const raw of draft.images.slice(0, MAX_IMAGES)) {
      const image = cleanImage(raw);
      if (!image) continue;
      imageChars += image.data.length;
      if (imageChars > MAX_TOTAL_IMAGE_CHARS) break;
      images.push(image);
    }
  }
  const refs = Array.isArray(draft?.refs)
    ? draft.refs.slice(0, MAX_REFS).map((ref) => cleanString(ref, MAX_PATH)).filter((ref) => typeof ref === "string")
    : [];
  // Pasted blocks must cross unchanged, including whitespace and content longer than MAX_TEXT.
  const pastes = Array.isArray(draft?.pastes) ? draft.pastes.filter((paste) => typeof paste === "string" && paste.length > 0) : [];
  const scrollTop = Number.isFinite(value.scrollTop) && value.scrollTop >= 0 ? Math.min(Number(value.scrollTop), 50_000_000) : undefined;
  return {
    tabId,
    cwd: cwd ?? "",
    ...(value.deviceKey ? { deviceKey: value.deviceKey } : {}),
    ...(sessionPath ? { sessionPath } : {}),
    ...(incognito ? { incognito: true } : {}),
    ...(draft
      ? { draft: { text: cleanString(draft.text, MAX_TEXT) ?? "", images, refs, pastes } }
      : {}),
    ...(scrollTop !== undefined ? { scrollTop } : {}),
    ...(typeof value.right === "boolean" ? { right: value.right } : {}),
    ...(typeof value.autoFollow === "boolean" ? { autoFollow: value.autoFollow } : {}),
  };
}

/** The list a window reports for cross-window dedupe; only identity and title are kept. */
export function sanitizeTabReport(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.tabs)) return undefined;
  const tabs = [];
  for (const raw of value.tabs.slice(0, MAX_TABS)) {
    if (!raw || typeof raw !== "object") continue;
    const tabId = cleanString(raw.tabId, 100);
    if (!tabId) continue;
    const sessionPath = cleanString(raw.sessionPath, MAX_PATH);
    tabs.push({
      tabId,
      cwd: cleanString(raw.cwd, MAX_PATH) ?? "",
      ...(raw.deviceKey !== undefined ? { deviceKey: raw.deviceKey } : {}),
      ...(sessionPath ? { sessionPath } : {}),
      ...(raw.incognito === true ? { incognito: true } : {}),
      ...(cleanString(raw.title, MAX_TITLE) ? { title: cleanString(raw.title, MAX_TITLE) } : {}),
    });
  }
  return { tabs, activeId: cleanString(value.activeId, 100) ?? "" };
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * Wires the window registry and the tab IPC. Electron pieces are injected so the payload rules and the target
 * resolution stay unit-testable; `createWindow` comes from main.mjs and creates one app window.
 */
export function createTabWindows({ ipcMain, screen, createWindow }) {
  /** webContents id -> { win, tabWindow, tabs, activeId } */
  const windows = new Map();
  /** webContents id -> the payload a torn-off window starts from (consumed once). */
  const initial = new Map();
  /** token -> { targetId, payload, screenX, at } */
  const merges = new Map();
  /** source webContents id -> the window its drag is currently over. */
  const previewTarget = new Map();
  let seq = 0;

  const entryOf = (webContents) => (canSend(webContents) ? windows.get(webContents.id) : undefined);
  const isAlive = (entry) => Boolean(entry && entry.win && !entry.win.isDestroyed() && canSend(entry.win.webContents));

  function register(win, { tabWindow = false } = {}) {
    const id = win.webContents.id;
    const entry = { win, tabWindow, tabs: [], activeId: "" };
    trackWebContents(win.webContents);
    windows.set(id, entry);
    win.on("closed", () => {
      windows.delete(id);
      initial.delete(id);
      for (const [token, merge] of merges) {
        if (merge.targetId === id) {
          merges.delete(token);
          continue;
        }
        if (merge.sourceId !== id) continue;
        merges.delete(token);
        // A torn-off window closes itself as soon as its last tab leaves (`closeSelf`), long before the source
        // renderer's delayed `commit` could run: the drop already happened, so hand the tab over here instead.
        if (Date.now() - merge.at <= MERGE_TTL_MS) deliverMerge(merge);
        else sendPreviewOff(merge.targetId);
      }
      for (const [sourceId, targetId] of previewTarget) if (targetId === id || sourceId === id) previewTarget.delete(sourceId);
    });
    return entry;
  }

  /** The payload a window created for a torn-off tab starts from. */
  function setInitial(win, payload) {
    const clean = sanitizeTabPayload(payload);
    if (!clean) return false;
    initial.set(win.webContents.id, clean);
    return true;
  }

  function focusWindow(entry) {
    if (!isAlive(entry)) return false;
    const win = entry.win;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
    return true;
  }

  function findSession(sessionPath, deviceKey) {
    if (typeof sessionPath !== "string" || !sessionPath) return undefined;
    for (const entry of windows.values()) {
      if (!isAlive(entry)) continue;
      const tab = entry.tabs.find((row) => !row.incognito && row.deviceKey === deviceKey && row.sessionPath === sessionPath);
      if (tab) return { entry, tab };
    }
    return undefined;
  }

  function windowAt(point, sourceId) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return undefined;
    for (const entry of windows.values()) {
      if (!isAlive(entry) || entry.win.webContents.id === sourceId) continue;
      const bounds = entry.win.getBounds();
      // Only the tab strip is a merge target; a drop anywhere else in another window tears off.
      if (point.x < bounds.x || point.x >= bounds.x + bounds.width) continue;
      if (point.y < bounds.y || point.y >= bounds.y + TAB_STRIP_HEIGHT) continue;
      return entry;
    }
    return undefined;
  }

  function sendPreviewOff(targetId) {
    const entry = targetId === undefined ? undefined : windows.get(targetId);
    if (isAlive(entry)) safeSend(entry.win.webContents, TAB_CHANNELS.preview, null);
  }

  /** Delivers a reserved merge to its target window: the tab, then focus. */
  function deliverMerge(merge) {
    const target = windows.get(merge.targetId);
    if (!isAlive(target)) return false;
    sendPreviewOff(merge.targetId);
    if (!safeSend(target.win.webContents, TAB_CHANNELS.receive, { payload: merge.payload, ...(merge.screenX !== undefined ? { screenX: merge.screenX } : {}) })) return false;
    focusWindow(target);
    return true;
  }

  function preview(sourceId, point) {
    const target = windowAt(point, sourceId);
    const previous = previewTarget.get(sourceId);
    const nextId = target?.win.webContents.id;
    if (previous !== undefined && previous !== nextId) sendPreviewOff(previous);
    if (nextId === undefined) previewTarget.delete(sourceId);
    else {
      previewTarget.set(sourceId, nextId);
      safeSend(target.win.webContents, TAB_CHANNELS.preview, { screenX: point.x });
    }
  }

  function tearOff(payload, point) {
    const clean = sanitizeTabPayload(payload);
    if (!clean) return undefined;
    const display = point && Number.isFinite(point.x) && Number.isFinite(point.y) ? screen.getDisplayNearestPoint({ x: point.x, y: point.y }) : screen.getPrimaryDisplay();
    const work = display.workArea;
    const width = Math.min(TEAR_OFF_SIZE.width, Math.max(480, work.width - 24));
    const height = Math.min(TEAR_OFF_SIZE.height, Math.max(360, work.height - 24));
    const win = createWindow({ full: true, tabWindow: true, initialPayload: clean });
    if (!win) return undefined;
    const x = point && Number.isFinite(point.x) ? clamp(Math.round(point.x) - Math.round(width / 2), work.x, work.x + work.width - width) : work.x + Math.round((work.width - width) / 2);
    const y = point && Number.isFinite(point.y) ? clamp(Math.round(point.y) - 24, work.y, work.y + work.height - height) : work.y + Math.round((work.height - height) / 2);
    win.setBounds({ x, y, width, height });
    win.show();
    win.focus();
    return win;
  }

  function registerIpc() {
    // The payload stays for this window's lifetime so a reload (including Vite's HMR) restores the tab it was torn off with.
    ipcMain.handle(TAB_CHANNELS.initial, (event) => initial.get(event.sender.id));
    ipcMain.on(TAB_CHANNELS.report, (event, report) => {
      const entry = entryOf(event.sender);
      const clean = sanitizeTabReport(report);
      if (!entry || !clean) return;
      entry.tabs = clean.tabs;
      entry.activeId = clean.activeId;
    });
    ipcMain.handle(TAB_CHANNELS.findSession, (_event, sessionPath, deviceKey) => {
      const found = findSession(sessionPath, deviceKey);
      if (!found) return false;
      focusWindow(found.entry);
      safeSend(found.entry.win.webContents, TAB_CHANNELS.activate, found.tab.tabId);
      return true;
    });
    ipcMain.on(TAB_CHANNELS.dragMove, (event, point) => preview(event.sender.id, point));
    ipcMain.handle(TAB_CHANNELS.tearOff, (event, payload) => {
      const entry = entryOf(event.sender);
      const clean = sanitizeTabPayload(payload);
      if (!entry || !clean) return false;
      return Boolean(tearOff(clean, { x: entry.win.getBounds().x + 120, y: entry.win.getBounds().y + 60 }));
    });
    ipcMain.handle(TAB_CHANNELS.drop, (event, payload, point) => {
      const source = entryOf(event.sender);
      const clean = sanitizeTabPayload(payload);
      if (!source || !clean) return { tearOff: false };
      previewTarget.delete(event.sender.id);
      const target = windowAt(point, event.sender.id);
      if (target) {
        const token = `merge-${++seq}`;
        merges.set(token, {
          sourceId: event.sender.id,
          targetId: target.win.webContents.id,
          payload: clean,
          screenX: Number.isFinite(point?.x) ? point.x : undefined,
          at: Date.now(),
        });
        sendPreviewOff(target.win.webContents.id);
        return { token, tearOff: false };
      }
      const win = tearOff(clean, point);
      return { tearOff: Boolean(win) };
    });
    ipcMain.on(TAB_CHANNELS.commit, (_event, token) => {
      if (typeof token !== "string") return;
      const merge = merges.get(token);
      if (!merge) return;
      merges.delete(token);
      if (Date.now() - merge.at > MERGE_TTL_MS) return;
      deliverMerge(merge);
    });
    ipcMain.on(TAB_CHANNELS.closeSelf, (event) => {
      const entry = entryOf(event.sender);
      if (entry?.tabWindow && isAlive(entry)) entry.win.destroy();
    });
  }

  let wired = false;
  return {
    register,
    setInitial,
    findSession,
    tearOff,
    registerIpc: () => {
      if (wired) return;
      wired = true;
      registerIpc();
    },
    /** Whether this window was created for a torn-off tab (it never takes the first-run COMPACT gate). */
    isTabWindow: (win) => Boolean(win && !win.isDestroyed() && windows.get(win.webContents.id)?.tabWindow === true),
    /** The tab strip band in window bounds terms, for tests and for a future native drag. */
    tabStripHeight: TAB_STRIP_HEIGHT,
    windowsForTests: () => windows,
    /** Expired merge reservations are harmless, but dropping them keeps a long session from growing the map. */
    prune: (now = Date.now()) => {
      for (const [token, merge] of merges) if (now - merge.at > MERGE_TTL_MS) merges.delete(token);
    },
  };
}
