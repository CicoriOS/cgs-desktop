// ADR 0077 §4.4: the renderer half of the plugin activity contract. The main process owns the window id, the trusted
// model family and the plugin boundary; this module turns the *current* desktop tab's live client into one small
// snapshot plus append-only session signals with cross-process stable IDs.
// Redacted `session:content` summaries are emitted only on completed messages (`message_end`) when independently
// authorized by an enabled plugin holding `session:content`, never for incognito tabs, token streams, or tool arguments.
import type { PluginEvents } from "../../packages/desktop-plugin-sdk";
import type { EventFrame } from "../core/reducer";
import type { ClientState, SessionClient, ThinkingLevel } from "../core/types";

/** A coarse tool category: the plugin may draw "it is editing" but never learns the tool name or its arguments. */
export type ActivityToolCategory = "read" | "edit" | "search" | "shell" | "network" | "agent" | "plan" | "ui" | "other";

export interface ActivityModel {
  provider: string;
  id: string;
  name?: string;
}

/** The current turn's temporary fallback, separate from the tab's selected model. Never reported for an incognito tab. */
export interface ActivityFallback {
  from: string;
  to: string;
  role?: string;
  ok?: boolean;
}

/**
 * `session:activity`. `tabId` is the active tab only; the parent appends the window id and the trusted model family.
 * `theme` and `view` are optional because the renderer has no trustworthy value for every host (theme is the resolved
 * `data-theme`, view is omitted rather than guessed).
 */
export interface ActivitySnapshot {
  tabId: string;
  childId?: string;
  sessionId?: string;
  incognito: boolean;
  connection: ClientState["connection"];
  ring: Extract<PluginEvents["session:activity"], { tabId: string }>["ring"];
  /** Sorted, de-duplicated coarse categories of the tools running right now. */
  activeTools: ActivityToolCategory[];
  /** How many tools are running right now (`activeTools` is the set, this is the count). */
  runningCount: number;
  /** A question from the agent is waiting for the user. */
  needsYou: boolean;
  /** The selected model, or null when the tab has none (unknown); incognito always reports null. */
  model: ActivityModel | null;
  thinkingLevel: ThinkingLevel;
  compaction?: "auto" | "manual";
  retry?: number;
  fallback?: ActivityFallback;
  theme?: "light" | "dark";
}

type ActivitySignalBase = {
  tabId: string;
  /** Omitted for an incognito tab and before the child answers. */
  childId?: string;
  /** Persistent omp session identifier when known from `get_state`; never set for incognito. */
  sessionId?: string;
};

export type ActivitySignal =
  | (ActivitySignalBase & { kind: "turn"; id: string; outcome?: "success" | "failure" | "cancelled" })
  | (ActivitySignalBase & { kind: "message"; id: string; role: "user" | "assistant" })
  | (ActivitySignalBase & { kind: "content"; id: string; role: "user" | "assistant"; summary: string })
  | (ActivitySignalBase & { kind: "tool"; id: string; outcome?: "success" | "failure" | "cancelled" });

/** The preload slice ADR 0077 §4.4 needs; the parent supplies it behind `cgsDesktop.plugins`. */
export interface PluginActivityBridge {
  reportActivity(snapshot: ActivitySnapshot | null): unknown;
  reportSessionEvent(signal: ActivitySignal): unknown;
  /** Independent `session:content` consent gate managed by the main process. */
  contentConsent?(): Promise<boolean>;
  onContentConsent?(listener: (allowed: boolean) => void): () => void;
  /** ADR 0074 `session:control`, desktop only: delivered to the focused main window. */
  onSessionCommand?(listener: (command: SessionControlCommand) => void): () => void;
}

/** `session:control` commands: select an existing conversation, or put text in the selected tab's editor. Never sends. */
export type SessionControlCommand =
  | { kind: "select"; target: { childId?: string; sessionPath?: string; cwd?: string } }
  | { kind: "fill"; text: string };

export interface PluginActivityReporter {
  attach(tabId: string, client: SessionClient, incognito: boolean): void;
  /** The active tab changed (or became empty). Publishes the new tab's snapshot at once. */
  select(tabId: string): void;
  detach(tabId: string): void;
  /** Something other than client state changed (theme); coalesced like every other snapshot. */
  notify(): void;
  dispose(): void;
}

export interface PluginActivityOptions {
  /** Desktop only: a web/PWA renderer must never inject plugin events even if a bridge object exists. */
  mode: "desktop" | "web";
  bridge?: PluginActivityBridge | null;
  /** ADR 0074 §4B: state transitions merge within 200ms; a tab switch publishes immediately. */
  throttleMs?: number;
}

const DEFAULT_THROTTLE_MS = 200;
const ID_MEMORY = 512;
const TURN_MEMORY = 128;
const MAX_SUMMARY_CHARS = 160;
const CATEGORY_ORDER: readonly ActivityToolCategory[] = ["read", "edit", "search", "shell", "network", "agent", "plan", "ui", "other"];

/** Wire/built-in tool names to the categories the plugin contract calls "规整工具分类". Unknown tools stay "other". */
const TOOL_CATEGORY: Readonly<Record<string, ActivityToolCategory>> = {
  read: "read", notebook_read: "read",
  write: "edit", edit: "edit", apply_patch: "edit", ast_edit: "edit", notebook_edit: "edit",
  grep: "search", search: "search", glob: "search", find: "search", ast_grep: "search",
  bash: "shell", eval: "shell",
  web_search: "network", fetch: "network", browser: "network",
  task: "agent", subagent: "agent", wait: "agent", cancel: "agent", cancel_subagent: "agent", send: "agent",
  todo: "plan", plan: "plan",
  ask: "ui", sensitive_input: "ui",
};

const FENCED_CODE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;
const INLINE_CODE = /`[^`\n]+`/g;
const AUTH_SCHEME = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const KNOWN_TOKEN = /\b(?:cgc_|cgr_|sk-|pk_|rk_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})[A-Za-z0-9._~+/=-]*/g;
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?\b/g;
const SECRET_ASSIGNMENT = /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret(?:[_-]?key)?|password|passwd|pwd|cookie|session[_-]?id|private[_-]?key)\b\s*[:=]\s*[^\s,;]+/gi;
const OPAQUE_TOKEN = /\b(?=[A-Za-z0-9_/+=-]{24,}\b)(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_/+=-]{24,}\b|\b[0-9a-fA-F]{32,}\b/g;
const URL_PATTERN = /\b(?:https?|wss?|ftp|file|ssh):\/\/[^\s<>()"']+/gi;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const WINDOWS_PATH = /\b[A-Za-z]:\\[^\s"'`<>|]+/g;
const TILDE_PATH = /~\/[^\s"'`<>|]+/g;
const UNIX_PATH = /(?:^|(?<=[\s(\[{"',:]))\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*/g;
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const LONG_DIGITS = /\b\d[\d-]{7,}\d\b/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** Redacts secrets, code blocks, URLs, emails, paths and long numbers, then truncates to a bounded summary. */
export function redactContentSummary(raw: string, maxChars = MAX_SUMMARY_CHARS): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let text = raw
    .replace(PEM_BLOCK, " [redacted] ")
    .replace(FENCED_CODE, " [code] ")
    .replace(INLINE_CODE, " [code] ")
    .replace(AUTH_SCHEME, " [redacted] ")
    .replace(KNOWN_TOKEN, " [redacted] ")
    .replace(JWT_TOKEN, " [redacted] ")
    .replace(SECRET_ASSIGNMENT, " [redacted] ")
    .replace(URL_PATTERN, " [url] ")
    .replace(EMAIL_PATTERN, " [email] ")
    .replace(WINDOWS_PATH, " [path] ")
    .replace(TILDE_PATH, " [path] ")
    .replace(UNIX_PATH, " [path] ")
    .replace(OPAQUE_TOKEN, " [redacted] ")
    .replace(IPV4_PATTERN, " [redacted] ")
    .replace(LONG_DIGITS, " [redacted] ")
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();

  text = text
    .replace(/(?:\[redacted\]\s*){2,}/g, "[redacted] ")
    .replace(/(?:\[code\]\s*){2,}/g, "[code] ")
    .trim();

  if (!text) return "";
  const chars = Array.from(text);
  const limit = Math.max(1, Math.min(maxChars, MAX_SUMMARY_CHARS));
  if (chars.length <= limit) return text;
  return `${chars.slice(0, limit - 1).join("").trimEnd()}…`;
}

/** Extracts only visible plain-text blocks; thinking, tool calls, tool results, and images are strictly excluded. */
function extractPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function toolCategory(name: string): ActivityToolCategory {
  return TOOL_CATEGORY[name] ?? "other";
}

function currentTheme(): "light" | "dark" | undefined {
  if (typeof document === "undefined") return undefined;
  const theme = document.documentElement.dataset.theme;
  return theme === "light" || theme === "dark" ? theme : undefined;
}

function activityConnection(state: ClientState): ClientState["connection"] {
  return state.connection === "ready" && state.loading ? "connecting" : state.connection;
}

function remember(set: Set<string>, id: string, limit = ID_MEMORY): boolean {
  if (set.has(id)) return false;
  set.add(id);
  if (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  return true;
}

interface TabActivity {
  client: SessionClient;
  incognito: boolean;
  /** Message ids already counted (a start and its end carry the same id). */
  messages: Set<string>;
  /** Message ids whose redacted summary was already emitted. */
  contents: Set<string>;
  /** Prompt ids already reported. */
  turns: Set<string>;
  /** Tools whose result/cancellation was already reported. */
  tools: Set<string>;
  /** Tools that started and have no end yet (stored as raw toolCallId). */
  started: Set<string>;
  childId?: string;
  sessionId?: string;
  model?: ClientState["model"];
  connection: ClientState["connection"];
  offState: () => void;
  offRaw: () => void;
}

type SignalFrame = EventFrame & {
  status?: unknown;
  agentInvoked?: unknown;
  sessionSettled?: unknown;
};

/** No bridge call may throw into the renderer's frame path; a rejected Promise is equally invisible. */
function callBridge(fn: () => unknown): void {
  try {
    const result = fn();
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(result).then(undefined, () => {});
    }
  } catch {
    /* the plugin host is not reachable; activity is best effort */
  }
}

export function createPluginActivity(options: PluginActivityOptions): PluginActivityReporter | undefined {
  if (options.mode !== "desktop") return undefined;
  const candidate = options.bridge;
  if (!candidate || typeof candidate.reportActivity !== "function" || typeof candidate.reportSessionEvent !== "function") return undefined;
  const bridge = candidate;

  const throttleMs = typeof options.throttleMs === "number" && Number.isFinite(options.throttleMs)
    ? Math.max(0, options.throttleMs)
    : DEFAULT_THROTTLE_MS;
  const tabs = new Map<string, TabActivity>();
  let activeId = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastSnapshot = "";
  let disposed = false;
  let contentAllowed = false;
  let observer: MutationObserver | undefined;
  let offConsent: (() => void) | undefined;

  if (typeof bridge.onContentConsent === "function") {
    offConsent = bridge.onContentConsent((allowed) => {
      contentAllowed = allowed === true;
    });
  }
  if (typeof bridge.contentConsent === "function") {
    void Promise.resolve(bridge.contentConsent()).then(
      (allowed) => { if (!disposed) contentAllowed = allowed === true; },
      () => {},
    );
  }

  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
    observer = new MutationObserver(() => notify());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }

  function publish(snapshot: ActivitySnapshot | null): void {
    const encoded = JSON.stringify(snapshot);
    if (encoded === lastSnapshot) return;
    lastSnapshot = encoded;
    callBridge(() => bridge.reportActivity(snapshot));
  }

  function snapshotOf(tabId: string, tab: TabActivity): ActivitySnapshot {
    const state = tab.client.getState();
    const theme = currentTheme();
    const connection = activityConnection(state);
    if (tab.incognito) {
      return {
        tabId, incognito: true, connection,
        ring: state.run.streaming ? "work" : "idle",
        activeTools: [], runningCount: 0, needsYou: false, model: null, thinkingLevel: "off", theme,
      };
    }
    const running = Object.values(state.tools).filter((call) => call.status === "running");
    const categories = new Set<ActivityToolCategory>();
    for (const call of running) categories.add(toolCategory(call.name));
    const { progress } = state;
    const fallback = progress.fallback;
    const { state: ring } = state.run;
    const snapshot: ActivitySnapshot = {
      tabId,
      ...(state.childId ? { childId: state.childId } : {}),
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      incognito: false,
      connection,
      ring: ring === "tool" ? "work" : ring === "done" ? "idle" : ring,
      activeTools: CATEGORY_ORDER.filter((category) => categories.has(category)),
      runningCount: running.length,
      needsYou: state.dialogs.length > 0,
      model: !state.model
        ? null
        : { provider: state.model.provider, id: state.model.id, name: state.model.name },
      thinkingLevel: state.thinking.resolved,
      ...(progress?.compaction ? { compaction: progress.compaction.kind } : {}),
      ...(progress?.retry ? { retry: progress.retry.attempt } : {}),
      ...(fallback && (!fallback.role || fallback.role === "main") ? {
        fallback: {
          from: fallback.from,
          to: fallback.to,
          ...(typeof fallback.role === "string" ? { role: fallback.role } : {}),
          ...(typeof fallback.ok === "boolean" ? { ok: fallback.ok } : {}),
        },
      } : {}),
      ...(theme ? { theme } : {}),
    };
    return snapshot;
  }

  function publishActive(): void {
    clearTimeout(timer);
    timer = undefined;
    if (disposed) return;
    const tab = tabs.get(activeId);
    if (!tab) {
      publish(null);
      return;
    }
    publish(snapshotOf(activeId, tab));
  }

  function schedule(): void {
    if (disposed || timer !== undefined || !activeId) return;
    timer = setTimeout(publishActive, throttleMs);
  }

  function notify(): void {
    if (!disposed) schedule();
  }

  function signalBase(tabId: string, tab: TabActivity): ActivitySignalBase {
    const state = tab.client.getState();
    const childId = tab.incognito ? undefined : state.childId;
    const sessionId = tab.incognito ? undefined : state.sessionId;
    return {
      tabId,
      ...(childId ? { childId } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  }

  function emit(signal: ActivitySignal): void {
    callBridge(() => bridge.reportSessionEvent(signal));
  }

  function stableMessageId(base: ActivitySignalBase, rawId: string): string {
    return base.childId ? `msg:${base.childId}:${rawId}` : "";
  }

  function stableToolId(base: ActivitySignalBase, rawId: string): string {
    const scope = base.sessionId ?? base.childId;
    return scope ? `tool:${scope}:${rawId}` : "";
  }

  function stableTurnId(base: ActivitySignalBase, rawId: string): string {
    return base.childId ? `turn:${base.childId}:${rawId}` : "";
  }

  function cancelStarted(tabId: string, tab: TabActivity): void {
    const base = signalBase(tabId, tab);
    for (const rawId of tab.started) {
      const id = stableToolId(base, rawId);
      if (!id || !remember(tab.tools, id)) continue;
      emit({ ...base, kind: "tool", id, outcome: "cancelled" });
    }
    tab.started.clear();
  }

  function onLiveFrame(tabId: string, tab: TabActivity, frame: SignalFrame): void {
    // Hydration may begin on a transport that's already ready. Count only after its history is on screen.
    if (tab.incognito || tab.connection !== "ready") return;
    const base = signalBase(tabId, tab);
    if (!base.childId) return;
    switch (frame.type) {
      case "message_start":
      case "message_end": {
        const rawId = typeof frame.messageId === "string" ? frame.messageId : "";
        const message = typeof frame.message === "object" && frame.message ? frame.message : undefined;
        const role = message?.role;
        if (!rawId || (role !== "user" && role !== "assistant")) return;
        const id = stableMessageId(base, rawId);
        if (!id) return;
        if (remember(tab.messages, id)) {
          emit({ ...base, kind: "message", id, role });
        }
        // ADR 0077 §2: emit redacted summary only on finalized message_end and only when session:content is authorized.
        if (frame.type === "message_end" && contentAllowed && remember(tab.contents, id)) {
          const summary = redactContentSummary(extractPlainText(message?.content));
          if (summary) emit({ ...base, kind: "content", id, role, summary });
        }
        return;
      }
      case "tool_execution_start": {
        if (typeof frame.toolCallId === "string" && frame.toolCallId) tab.started.add(frame.toolCallId);
        return;
      }
      case "tool_execution_end": {
        const rawId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
        if (!rawId) return;
        tab.started.delete(rawId);
        const id = stableToolId(base, rawId);
        if (!id || !remember(tab.tools, id)) return;
        emit({
          ...base,
          kind: "tool",
          id,
          ...(typeof frame.isError === "boolean" ? { outcome: frame.isError ? "failure" as const : "success" as const } : {}),
        });
        return;
      }
      case "prompt_result": {
        const rawId = typeof frame.id === "string" ? frame.id : "";
        if (!rawId) return; // no trustworthy turn identity: report nothing rather than invent a count
        if (frame.agentInvoked === false) return; // a refused/steered prompt is not a model turn
        const status = frame.status;
        if (status !== "completed" && status !== "error" && status !== "aborted") return;
        // Deliver-now cuts the running prompt short and continues in the same run. This `aborted` result is not the
        // turn's end; the continuation's own result settles it.
        if (status === "aborted" && frame.sessionSettled === false) return;
        const id = stableTurnId(base, rawId);
        if (!id || !remember(tab.turns, id, TURN_MEMORY)) return;
        if (status === "aborted") cancelStarted(tabId, tab);
        else tab.started.clear(); // completed/error: a tool without its own end is not inferred as a success
        emit({ ...base, kind: "turn", id, outcome: status === "completed" ? "success" : status === "error" ? "failure" : "cancelled" });
        return;
      }
      case "session_settled": {
        // A settlement without a prompt_result (a reconnect, or the final continuation): no turn identity is available,
        // so no turn signal, but started tools must not leak into the next run.
        tab.started.clear();
        return;
      }
      default:
        return;
    }
  }

  function readLastFrame(tabId: string, tab: TabActivity): void {
    const last = tab.client.raw.frames().at(-1);
    if (!last || last.dir !== "in") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(last.text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || !("type" in parsed) || typeof parsed.type !== "string") return;
    onLiveFrame(tabId, tab, parsed as SignalFrame);
  }

  function attach(tabId: string, client: SessionClient, incognito: boolean): void {
    if (disposed || !tabId) return;
    detach(tabId);
    const state = client.getState();
    const tab: TabActivity = {
      client,
      incognito,
      messages: new Set(),
      contents: new Set(),
      turns: new Set(),
      tools: new Set(),
      started: new Set(),
      childId: state.childId,
      sessionId: state.sessionId,
      model: state.model,
      connection: activityConnection(state),
      offState: () => {},
      offRaw: () => {},
    };
    tab.offState = client.subscribe(() => {
      if (disposed) return;
      const state = client.getState();
      const { childId, sessionId, model } = state;
      const connection = activityConnection(state);
      const childChanged = childId !== tab.childId;
      const sessionChanged = sessionId !== tab.sessionId;
      const modelChanged = model?.id !== tab.model?.id || model?.provider !== tab.model?.provider;
      const connectionChanged = connection !== tab.connection;
      if (connectionChanged && connection !== "ready") tab.started.clear();
      if (childChanged) {
        tab.childId = childId;
        tab.started.clear();
        tab.messages.clear();
        tab.contents.clear();
        tab.tools.clear();
        tab.turns.clear();
      }
      tab.sessionId = sessionId;
      tab.model = model;
      tab.connection = connection;
      if (tabId !== activeId) return;
      if (connectionChanged || (!incognito && (childChanged || sessionChanged || modelChanged))) publishActive();
      else schedule();
    });
    tab.offRaw = typeof client.subscribeFrames === "function"
      ? client.subscribeFrames((frame) => {
          if (!disposed && tabId === activeId) onLiveFrame(tabId, tab, frame as SignalFrame);
        })
      : client.raw.subscribe(() => {
          if (!disposed && tabId === activeId) readLastFrame(tabId, tab);
        });
    tabs.set(tabId, tab);
  }

  function detach(tabId: string): void {
    const tab = tabs.get(tabId);
    if (!tab) return;
    tab.offState();
    tab.offRaw();
    tabs.delete(tabId);
    if (activeId === tabId) {
      activeId = "";
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function select(tabId: string): void {
    if (disposed) return;
    activeId = tabId;
    publishActive();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    offConsent?.();
    offConsent = undefined;
    observer?.disconnect();
    observer = undefined;
    for (const tabId of [...tabs.keys()]) detach(tabId);
    activeId = "";
    clearTimeout(timer);
    timer = undefined;
    publish(null);
  }

  return { attach, select, detach, notify, dispose };
}
