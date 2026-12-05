import fs from "node:fs";
import path from "node:path";
import { writeJson } from "./files.mjs";
import { redactContentSummary } from "./redact.mjs";

const text = (value, max = 128) => typeof value === "string" && value.length > 0 && value.length <= max;
const is = (value, ...options) => options.includes(value);
const outcome = (value) => is(value, "success", "failure", "cancelled");
const categories = new Set(["read", "edit", "search", "shell", "network", "agent", "plan", "ui", "other"]);
const SEEN_LIMIT = 4096;
const SEEN_FILE = "plugin-activity-seen.json";

function snapshot(value, windowId) {
  if (!value || !text(value.tabId) || typeof value.incognito !== "boolean" ||
      !is(value.connection, "connecting", "ready", "closed") ||
      !is(value.ring, "idle", "think", "work", "ok", "fail", "stop")) return null;
  const { tabId, incognito, connection, ring, model, fallback } = value;
  const result = {
    windowId, tabId, incognito, connection, ring,
    model: null,
    activeTools: [],
    runningCount: Number.isSafeInteger(value.runningCount) && value.runningCount >= 0 ? value.runningCount : 0,
    needsYou: value.needsYou === true,
    thinkingLevel: "off",
  };
  if (is(value.theme, "light", "dark")) result.theme = value.theme;
  if (incognito) {
    result.ring = is(ring, "think", "work") ? "work" : "idle";
    result.runningCount = 0;
    result.needsYou = false;
    return result;
  }
  if (text(value.childId)) result.childId = value.childId;
  if (text(value.sessionId, 256)) result.sessionId = value.sessionId;
  if (text(model?.id, 256) && text(model?.provider)) {
    result.model = { id: model.id, provider: model.provider, family: null };
    if (text(model.name, 256)) result.model.name = model.name;
  }
  if (is(value.thinkingLevel, "off", "minimal", "low", "medium", "high", "xhigh", "max")) result.thinkingLevel = value.thinkingLevel;
  if (is(value.compaction, "auto", "manual")) result.compaction = value.compaction;
  if (Number.isSafeInteger(value.retry) && value.retry > 0) result.retry = value.retry;
  if (Array.isArray(value.activeTools) && value.activeTools.length <= categories.size) {
    result.activeTools = [...new Set(value.activeTools.filter((kind) => categories.has(kind)))];
  }
  if (text(fallback?.from, 256) && text(fallback?.to, 256)) {
    result.fallback = { from: fallback.from, to: fallback.to };
    if (text(fallback.role)) result.fallback.role = fallback.role;
    if (typeof fallback.ok === "boolean") result.fallback.ok = fallback.ok;
  }
  return result;
}

function sessionSignal(value, current, contentAllowed) {
  if (!current || current.incognito || current.connection !== "ready" || value?.tabId !== current.tabId ||
      !text(value.childId) || value.childId !== current.childId ||
      !text(value.id, 384) || !is(value.kind, "turn", "tool", "message", "content")) return;
  const { kind, childId, id, role } = value;
  const event = {
    windowId: current.windowId,
    tabId: current.tabId,
    childId,
    ...(text(value.sessionId, 256) ? { sessionId: value.sessionId } : current.sessionId ? { sessionId: current.sessionId } : {}),
    id,
  };
  if (kind === "message") {
    if (!is(role, "user", "assistant")) return;
    event.role = role;
  } else if (kind === "content") {
    if (!contentAllowed || !is(role, "user", "assistant")) return;
    // Defense in depth: re-redact and bound the summary in the main process before any plugin sees it.
    const summary = redactContentSummary(value.summary);
    if (!summary) return;
    event.role = role;
    event.summary = summary;
  } else if (outcome(value.outcome)) {
    event.outcome = value.outcome;
  } else if (kind === "turn") return;
  return event;
}

function loadSeen(file) {
  if (!file) return new Set();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((item) => typeof item === "string" && item.length <= 512).slice(-SEEN_LIMIT));
    }
  } catch {
    /* missing or corrupt seen file starts fresh */
  }
  return new Set();
}

/** One effective snapshot from the most recently active main window. Counts never ride on that coalesced feed. */
export function createDesktopPluginActivity({
  surfaces,
  publish,
  resolveModelFamily,
  hasContentPermission = () => false,
  stateDir,
}) {
  const tabs = new Map();
  const seenFile = stateDir ? path.join(stateDir, SEEN_FILE) : undefined;
  const recentSignals = loadSeen(seenFile);
  const modelFamilies = new Map();
  const pendingLookups = new Map();
  let familyEpoch = 0;
  let windowsKey, activityKey;
  let saveTimer;
  let saveDirty = false;
  let saveTail = Promise.resolve();

  function persistSeenNow() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = undefined;
    }
    if (!seenFile || !saveDirty) return saveTail;
    saveDirty = false;
    const snapshotList = [...recentSignals];
    saveTail = saveTail.then(() => writeJson(seenFile, snapshotList)).catch(() => {});
    return saveTail;
  }

  function schedulePersist() {
    if (!seenFile) return;
    saveDirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      void persistSeenNow();
    }, 250);
    saveTimer.unref?.();
  }

  function modelKey(model) {
    return `${model.provider}\0${model.id}`;
  }

  function applyCachedFamily(value) {
    if (!value?.model) return value;
    const key = modelKey(value.model);
    if (modelFamilies.has(key)) {
      value.model = { ...value.model, family: modelFamilies.get(key) };
    }
    return value;
  }

  function ensureModelFamily(client, value) {
    if (!resolveModelFamily || !value?.model) return;
    const key = modelKey(value.model);
    if (modelFamilies.has(key)) {
      value.model = { ...value.model, family: modelFamilies.get(key) };
      return;
    }
    if (pendingLookups.has(key)) return;
    const epoch = familyEpoch;
    const { provider, id } = value.model;
    const lookup = Promise.resolve()
      .then(() => resolveModelFamily({ provider, id }))
      .then((family) => {
        if (epoch !== familyEpoch) return;
        const resolved = typeof family === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(family)
          ? family.toLowerCase()
          : null;
        if (resolved !== null) {
          if (modelFamilies.size >= 512) modelFamilies.delete(modelFamilies.keys().next().value);
          modelFamilies.set(key, resolved);
        }
        let changed = false;
        for (const tab of tabs.values()) {
          if (tab.model && modelKey(tab.model) === key && tab.model.family !== resolved) {
            tab.model = { ...tab.model, family: resolved };
            changed = true;
          }
        }
        const active = surfaces.activeMain();
        if (changed && active && (!client || tabs.get(active.webContents.id)?.model && modelKey(tabs.get(active.webContents.id).model) === key)) {
          publishActivity();
        }
      })
      .catch(() => {
        // Unknown or offline: keep `family: null`, never cache a transient failure as permanent.
      })
      .finally(() => {
        if (pendingLookups.get(key) === lookup) pendingLookups.delete(key);
      });
    pendingLookups.set(key, lookup);
  }

  function current() {
    const win = surfaces.activeMain();
    if (!win) return null;
    const tab = tabs.get(win.webContents.id);
    if (!tab) return { windowId: win.id, tabId: null, model: null };
    return applyCachedFamily(tab);
  }

  function publishActivity() {
    const value = current();
    const key = JSON.stringify(value);
    if (key === activityKey) return;
    activityKey = key;
    publish("session:activity", value);
  }

  return {
    report(client, payload) {
      const win = surfaces.mainForClient(client);
      if (!win) return;
      if (payload?.kind === "activity") {
        const value = snapshot(payload.value, win.id);
        if (value) {
          applyCachedFamily(value);
          tabs.set(client, value);
          ensureModelFamily(client, value);
        } else {
          tabs.delete(client);
        }
        if (win === surfaces.activeMain()) publishActivity();
      } else if (payload?.kind === "signal" && win === surfaces.activeMain()) {
        const value = sessionSignal(payload.value, tabs.get(client), hasContentPermission());
        if (!value) return;
        const { kind } = payload.value;
        // Stable cross-process key: event.id already scopes message/turn to childId and tool to sessionId/childId.
        const key = JSON.stringify([kind, value.id]);
        if (recentSignals.has(key)) return;
        if (recentSignals.size >= SEEN_LIMIT) recentSignals.delete(recentSignals.values().next().value);
        recentSignals.add(key);
        schedulePersist();
        publish(`session:${kind}`, value);
      }
    },
    forget(client) {
      if (tabs.delete(client)) publishActivity();
    },
    invalidateModelFamilies() {
      familyEpoch += 1;
      modelFamilies.clear();
      pendingLookups.clear();
      for (const [client, tab] of tabs) {
        if (tab.model) {
          tab.model = { ...tab.model, family: null };
          ensureModelFamily(client, tab);
        }
      }
      publishActivity();
    },
    mainChanged() {
      const value = surfaces.mainSnapshot();
      const key = JSON.stringify(value);
      if (key !== windowsKey) {
        windowsKey = key;
        publish("app:window", value);
      }
      const active = surfaces.activeMain();
      const activeTab = active ? tabs.get(active.webContents.id) : undefined;
      if (active && activeTab) ensureModelFamily(active.webContents.id, activeTab);
      publishActivity();
    },
    initialEvents: () => [["app:window", surfaces.mainSnapshot()], ["session:activity", current()]],
    flush: () => persistSeenNow(),
  };
}
