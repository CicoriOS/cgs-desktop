import { type AutoCompactDecision, type CompactMode, compactCommand, compactFailed, compactFallback } from "./compact";
import { isReadOnlyFrame } from "./frames";
import { type EventFrame, applyFrame, initialState, newTurnId, ringFor, subagentsFromTools } from "./reducer";
import { type HistoryCache, type SessionEntry, activeBranch, resumePoint, turnsFromEntries, turnsFromMessages, turnTailIds } from "./history";
import type { RawMessage } from "./messages";
import { buildStats, isInstantUsageModel, type SessionTotals, type StatsView, type SubagentSnapshot, type UsageMessage } from "./stats";
import { mergeSubagents, reconcileRoster, subagentsFromSnapshot } from "./subagents";
import { parsePhases } from "./todos";
import type { Actions, BtwRecord, ChildStatus, ClientState, DesktopAutoMode, DeviceAccountSnapshot, DialogAnswer, HistoryWindow, HomeChoice, HostApi, ImageRef, InstantMainAgent, InstantSessionState, ModelPicker, ModelRef, RawLog, RingState, RpcTransport, SessionClient, SubagentTranscript, ThinkingLevel, ToolCall, Turn } from "./types";
import { streamReportContext } from "../desktop/report";
import { getLocale, subscribeLocale, t } from "../i18n";

const RAW_CAP = 500;
const RAW_MAX_CHARS = 2 * 1024 * 1024;
const RAW_ENTRY_MAX_CHARS = 16 * 1024;
const RPC_TIMEOUT_MS = 60_000;
const TOAST_MS = 4500;
/** Hold short thinking bursts on return to work only; tools and final outcomes take effect immediately. */
const THINK_HOLD_MS = 1500;
const TOOL_PULSE_MS = { ok: 1000, fail: 1400 };
const CHILD_POLL_MS = 2000;
/** How often coalesced tool previews reach the state; 10 fps is smooth for a tail and cheap to render. */
const TOOL_UPDATE_FLUSH_MS = 100;
/** The server refreshes usage figures on this order (account-billing.md: every 5 minutes). */
const ACCOUNT_POLL_MS = 5 * 60_000;
/** The host's answer when a terminal runs the session a desktop wants to open (ADR 0047); `yield` takes it over. */
const TERMINAL_BUSY = "terminal_busy";
const TERMINAL_DID_NOT_EXIT = "terminal_did_not_exit";
/** A question this browser asks itself: ids stay out of omp's namespace and are answered locally. */
const LOCAL_DIALOG_PREFIX = "local:";

export interface ClientOptions {
  now?: () => number;
  holdMs?: number;
  rpcTimeoutMs?: number;
  /** Where this browser keeps finished conversations: opening one shows its copy at once while the device sends the current history. */
  cache?: HistoryCache;
  draftFirst?: boolean;
  incognito?: boolean;
  /** Keep an error card for a Desktop-reportable transport failure even when no model output arrived. */
  reportStreamErrors?: boolean;
  /** Desktop-only Safeguard prompt language channel (ADR 0084); web/PWA omits this. */
  safeguardLanguage?: {
    get(): string | null;
    subscribe(cb: () => void): () => void;
  };
  /** Optional host policy; browser clients do not evaluate automatic compaction. */
  autoCompact?: {
    enabled(): boolean;
    decide(model: ModelRef, used: number, window: number): Promise<AutoCompactDecision | undefined>;
  };
  /** Whether to retain raw RPC JSON strings in memory for RpcDrawer debugging (desktop disables this). */
  rawLog?: boolean;
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
}

interface Response {
  type: "response";
  id: string;
  success: boolean;
  data?: unknown;
  error?: string;
  /** Machine-readable reason of a failure (`stale_cursor`, `unknown_since`). */
  code?: string;
}

/** What `get_entries` and `get_history_page` answer: entries of the session file, and for a page where it ends (ADR 0042). */
interface EntriesData {
  entries: SessionEntry[];
  leafId?: string | null;
  before?: string;
  boundary?: "compaction";
}

/** How a history reached the screen: the whole conversation, one page of its newest turns, or the tail that replaces the last turns after a reconnect. */
type HistoryLoad = { kind: "whole" } | { kind: "page"; before?: string; boundary?: "compaction" } | { kind: "tail"; anchor: string };

const NEWEST_WINDOW: HistoryWindow = { folded: false, status: "idle" };
const hasUserMessage = (turn: Turn): boolean => turn.user.text !== "" || !!turn.user.images?.length;
const settledRing = (turn: Turn | undefined): RingState =>
  turn?.state === "done" ? "done" : turn?.state === "failed" ? "fail" : turn?.state === "interrupted" ? "stop" : "idle";

/** The tool calls the given turns refer to. */
function toolsOf(turns: Turn[], tools: Record<string, ToolCall>): Record<string, ToolCall> {
  const out: Record<string, ToolCall> = {};
  for (const turn of turns) for (const message of turn.assistant) for (const item of message.items) if (item.kind === "tool" && tools[item.callId]) out[item.callId] = tools[item.callId]!;
  return out;
}

interface PromptResult {
  status?: string;
  sessionSettled?: boolean;
  error?: { message?: string; code?: string };
}

interface StateData {
  model?: Omit<ModelRef, "name"> & { name?: string };
  thinkingLevel?: ThinkingLevel;
  configuredThinkingLevel?: ThinkingLevel | "auto";
  sessionFile?: string;
  sessionId?: string;
  isStreaming?: boolean;
  isSettled?: boolean;
  queuedMessages?: { steering?: string[]; followUp?: string[] };
  todoPhases?: unknown;
}

const toImageContent = (images: ImageRef[] | undefined) => (images?.length ? { images: images.map((i) => ({ type: "image", mimeType: i.mimeType, data: i.data })) } : {});
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
const errorCode = (e: unknown) => e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined;

function instantErrorMessage(codeOrMessage: string | undefined): string | undefined {
  switch (codeOrMessage) {
    case "instant_quota_exhausted": return t("instant.exhausted");
    case "instant_request_in_progress": return t("instant.busy");
    case "instant_recharge_required": return t("instant.rechargeRequired");
    case "instant_suspended": return t("instant.suspended");
    case "instant_budget_paused": return t("instant.budgetPaused");
    case "instant_unavailable": return t("instant.unavailable");
  }
}

const DESKTOP_AUTO_MODES: Record<DesktopAutoMode, true> = {
  manual: true,
  instant: true,
  auto: true,
  eco: true,
  daily: true,
  pro: true,
  mad_dog: true,
};

function parseDesktopAuto(data: unknown): { available: boolean; mode: DesktopAutoMode } | undefined {
  if (!data || typeof data !== "object") return undefined;
  const rec = data as { available?: unknown; mode?: unknown };
  if (typeof rec.available !== "boolean") return undefined;
  if (typeof rec.mode !== "string" || !Object.hasOwn(DESKTOP_AUTO_MODES, rec.mode)) return undefined;
  return { available: rec.available, mode: rec.mode as DesktopAutoMode };
}

function desktopAutoErrorMessage(error: unknown): string {
  const code = errorCode(error);
  const msg = errorMessage(error);
  if (code === "desktop_auto_failed" || msg === "desktop_auto_failed") return t("auto.failed");
  return instantErrorMessage(code) ?? instantErrorMessage(msg) ?? msg;
}

export function createClient(connect: (childId: string) => RpcTransport, host: HostApi, opts: ClientOptions = {}): SessionClient {
  const now = opts.now ?? Date.now;
  const holdMs = opts.holdMs ?? THINK_HOLD_MS;
  const rpcTimeout = opts.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  const cache = opts.cache;

  let state = initialState();
  const listeners = new Set<() => void>();
  const set = (next: (s: ClientState) => ClientState) => {
    state = next(state);
    for (const cb of listeners) cb();
  };

  const keepRaw = opts.rawLog !== false;
  const rawFrames: { dir: "in" | "out"; text: string }[] = [];
  let rawChars = 0;
  const rawListeners = new Set<() => void>();
  const frameListeners = new Set<(frame: EventFrame) => void>();
  const raw: RawLog = {
    frames: () => rawFrames,
    subscribe: (cb) => {
      rawListeners.add(cb);
      return () => rawListeners.delete(cb);
    },
  };
  /** Questions this browser asks itself (a terminal holds the conversation): id -> how the user answered. */
  const localAnswers = new Map<string, (confirmed: boolean) => void>();
  let localSeq = 0;

  /** Asks in the app's own dialog area; false when cancelled or superseded by a newer navigation. */
  function askConfirm(title: string, message: string): Promise<boolean> {
    const id = `${LOCAL_DIALOG_PREFIX}${++localSeq}`;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    localAnswers.set(id, resolve);
    set((s) => ({ ...s, dialogs: [...s.dialogs, { id, method: "confirm", title, message }] }));
    return promise;
  }

  /** Drops questions nobody can answer anymore: the asker sees "no" and navigation does not hang. */
  function cancelLocalDialogs(): void {
    if (localAnswers.size === 0) return;
    const pending = [...localAnswers.values()];
    localAnswers.clear();
    set((s) => ({ ...s, dialogs: s.dialogs.filter((d) => !d.id.startsWith(LOCAL_DIALOG_PREFIX)) }));
    for (const resolve of pending) resolve(false);
  }
  const detachSlice = (text: string, limit: number): string => {
    const slice = text.slice(0, limit);
    if (typeof TextEncoder === "function" && typeof TextDecoder === "function") {
      return new TextDecoder().decode(new TextEncoder().encode(slice));
    }
    return slice.split("").join("");
  };
  const compactRawText = (text: string, parsed?: unknown): string => {
    if (text.length <= RAW_ENTRY_MAX_CHARS) return text;
    if (parsed && typeof parsed === "object") {
      const rec = parsed as { type?: unknown; command?: unknown; success?: unknown };
      return JSON.stringify({
        ...(typeof rec.type === "string" ? { type: rec.type } : {}),
        ...(typeof rec.command === "string" ? { command: rec.command } : {}),
        ...(typeof rec.success === "boolean" ? { success: rec.success } : {}),
        truncatedChars: text.length,
      });
    }
    return `${detachSlice(text, 512)}… [truncated ${text.length} chars]`;
  };
  const clearRawStorage = () => {
    if (!rawFrames.length) return;
    rawFrames.length = 0;
    rawChars = 0;
    for (const cb of [...rawListeners]) cb();
  };
  const rawPush = (dir: "in" | "out", text: string, parsed?: unknown) => {
    if (!keepRaw) return;
    const stored = compactRawText(text, parsed);
    rawFrames.push({ dir, text: stored });
    rawChars += stored.length;
    let removed = 0;
    while (rawFrames.length - removed > RAW_CAP || (rawFrames.length - removed > 1 && rawChars > RAW_MAX_CHARS)) {
      rawChars -= rawFrames[removed]!.text.length;
      removed += 1;
    }
    if (removed > 0) rawFrames.splice(0, removed);
    for (const cb of [...rawListeners]) cb();
  };

  // ------------------------------------------------------------------ rpc
  const page = Math.random().toString(36).slice(2, 8); // ids distinguish responses across tabs sharing a child
  let seq = 0;
  const pending = new Map<string, Pending>();
  let transport: RpcTransport | undefined;
  let unsubscribeTransport: (() => void) | undefined;
  let epoch = 0;
  let navigation = 0;
  let opening: Promise<boolean> | undefined;
  let attached: PromiseWithResolvers<boolean> | undefined;
  let closed = false;
  let hydrating = false;
  let transportReady = false;
  /** Whether the device answers `get_history_page` (ADR 0042); unknown until the first load, and per attached child. */
  let paging: boolean | undefined;
  /** Where a reconnect picks the conversation up (see `resumePoint`); set by every load that reached the screen. */
  let resume: { turnId: string; since: string } | undefined;
  let snapshot: (EventFrame & { fresh?: true; state?: StateData; ring?: ChildStatus["ring"]; level?: ThinkingLevel; partial?: EventFrame; toolUpdates?: EventFrame[]; dialogs?: EventFrame[]; queue?: EventFrame }) | undefined;
  let awaitingInitialSnapshot = false;
  let newSessionStartedAt: number | undefined;

  /** True while this page may change the conversation: it holds control, or nobody does (ADR 0047). */
  const canWrite = (): boolean => !state.control || state.control.you;
  /** The error a refused mutation shows: controlled elsewhere, or the link is gone. */
  const notWritable = (): Error => new Error(t(canWrite() ? "err.notConnected" : "control.blocked"));

  function sendFrame(text: string): boolean {
    // A conversation controlled elsewhere is read-only here (the host would drop the frame anyway, ADR 0047).
    if (!canWrite() && !isReadOnlyFrame(text)) return false;
    if (!transport?.send(text)) return false;
    rawPush("out", text);
    return true;
  }

  function rpc<T = unknown>(cmd: { type: string; [k: string]: unknown }, apply?: (data: T) => void): Promise<T> {
    const id = `${page}-${++seq}`;
    const p = Promise.withResolvers<T>();
    const timer = setTimeout(() => {
      pending.delete(id);
      p.reject(new Error(t("err.timeout", { cmd: cmd.type, n: Math.round(rpcTimeout / 1000) })));
    }, rpcTimeout);
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        try { apply?.(v as T); p.resolve(v as T); } catch (e) { p.reject(e); }
      },
      reject: (e) => (clearTimeout(timer), p.reject(e)),
    });
    if (!sendFrame(JSON.stringify({ ...cmd, id }))) {
      pending.delete(id);
      clearTimeout(timer);
      p.reject(notWritable());
    }
    return p.promise;
  }

  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const dismissToast = (seq?: number) => {
    if (seq !== undefined && state.toast?.seq !== seq) return;
    clearTimeout(toastTimer);
    toastTimer = undefined;
    set((s) => (s.toast ? { ...s, toast: undefined } : s));
  };
  const toast = (text: string) => {
    if (!text) return;
    const nextSeq = (state.toast?.seq ?? 0) + 1;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => dismissToast(nextSeq), TOAST_MS);
    set((s) => ({ ...s, toast: { text, seq: nextSeq } }));
  };
  const restoreDraft = (text: string, images?: ImageRef[], refs?: string[]) => set((s) => ({ ...s, draftRestore: { text, ...(images?.length ? { images } : {}), ...(refs?.length ? { refs } : {}), seq: (s.draftRestore?.seq ?? 0) + 1 } }));

  /** Runs a mutating action: failures become a toast instead of a rejection. */
  async function guard(fn: () => Promise<void>): Promise<void> {
    const current = epoch;
    try {
      await fn();
    } catch (e) {
      if (current === epoch && !closed) toast(errorMessage(e));
    }
  }

  /** Adds the directory and opens a new session in it; the home directory is held back until the user has chosen what to do with it. */
  async function addWorkspaceAs(cwd: string, home?: HomeChoice): Promise<void> {
    let added: { cwd: string };
    try {
      added = await host.addWorkspace(cwd, home);
    } catch (e) {
      if (e instanceof Error && e.message === "home_choice_required") {
        set((s) => ({ ...s, homeChoice: cwd }));
        return;
      }
      throw e;
    }
    void refreshSessions();
    await actions.newSession(added.cwd);
  }

  // ------------------------------------------------------------------ ring (ADR 0087)
  let phase: NonNullable<ReturnType<typeof ringFor>> = "work";
  const runningTools = new Set<string>();
  let thinkUntil = 0;
  let pulse: { state: "ok" | "fail"; until: number } | undefined;
  let ringTimer: ReturnType<typeof setTimeout> | undefined;
  let ringWakeAt = 0;

  function resetRing(): void {
    clearTimeout(ringTimer);
    ringTimer = undefined;
    ringWakeAt = 0;
    thinkUntil = 0;
    pulse = undefined;
    phase = "work";
    runningTools.clear();
  }

  function updateRing(s: ClientState, at: number): ClientState {
    if (!s.run.streaming || runEnded) return s;
    if (pulse && at >= pulse.until) pulse = undefined;
    const base = phase === "think" ? "think" : phase === "tool" || runningTools.size > 0 ? "tool" : "work";
    const held = base === "work" && at < thinkUntil;
    const ring = pulse?.state ?? (held ? "think" : base);
    const wakeAt = pulse?.until ?? (held ? thinkUntil : 0);
    if (wakeAt !== ringWakeAt) {
      clearTimeout(ringTimer);
      ringWakeAt = wakeAt;
      ringTimer = wakeAt ? setTimeout(() => {
        ringTimer = undefined;
        ringWakeAt = 0;
        set((current) => updateRing(current, Math.max(now(), wakeAt)));
      }, wakeAt - at) : undefined;
    }
    const pulsing = pulse ? true : undefined;
    return s.run.state === ring && s.run.pulse === pulsing
      ? s
      : { ...s, run: { state: ring, streaming: true, pulse: pulsing } };
  }

  function trackAssistantTools(s: ClientState, assistant: Turn["assistant"][number] | undefined): void {
    for (const item of assistant?.items ?? []) {
      if (item.kind === "tool" && s.tools[item.callId]?.status === "running") runningTools.add(item.callId);
    }
  }

  function applyRunFrame(s: ClientState, f: EventFrame, at: number): ClientState {
    const next = applyFrame(s, f, at);
    if (!s.run.streaming || runEnded) return next;
    if (f.type === "tool_execution_end") {
      if (!f.toolCallId) return next;
      runningTools.delete(f.toolCallId);
      if (phase === "tool") phase = "work";
      thinkUntil = 0;
      const result = f.isError ? "fail" : "ok";
      if (result === "fail" || pulse?.state !== "fail" || pulse.until <= at) {
        pulse = { state: result, until: at + TOOL_PULSE_MS[result] };
      }
    } else if (f.type === "tool_execution_start" || f.type === "tool_execution_update" || f.type === "tool_stream_update") {
      if (f.toolCallId && next.tools[f.toolCallId]?.status === "running") runningTools.add(f.toolCallId);
      if (f.type === "tool_execution_start") thinkUntil = 0;
    } else if (f.type === "message_start" || f.type === "message_update" || f.type === "message_end") {
      const hint = ringFor(f);
      const message = typeof f.message === "object" ? f.message : f.assistantMessageEvent?.partial;
      if (message?.role === "toolResult" && message.toolCallId) {
        runningTools.delete(message.toolCallId);
        if (phase === "tool" && !runningTools.size) phase = "work";
      } else if (message?.role === "assistant" && f.messageId && (hint === "tool" || f.type !== "message_update")) {
        const messages = next.turns.at(-1)?.assistant;
        const last = messages?.at(-1);
        trackAssistantTools(next, last?.id === f.messageId ? last : messages?.find((m) => m.id === f.messageId));
      }
      if (hint) {
        if (hint === "think" && phase !== "think") thinkUntil = at + holdMs;
        if (hint === "tool") thinkUntil = 0;
        phase = hint;
      }
    }
    return updateRing(next, at);
  }

  // ------------------------------------------------------------------ run lifecycle
  let runEnded = false;
  let endInfo: { status?: string; message?: string; code?: string } | undefined;
  let deliveringQueue = false;

  function resetRun(): void {
    runEnded = false;
    endInfo = undefined;
    resetRing();
  }

  /**
   * A turn that ended in an error or a stop. Nothing of the model's work yet: the message leaves the transcript and returns to the
   * editor. Otherwise the work stays and the turn is marked, so the user message can offer "edit".
   */
  function finishTurns(turns: Turn[], status: string | undefined, message: string | undefined): { turns: Turn[]; restore?: { text: string; images?: ImageRef[] } } {
    let restore: { text: string; images?: ImageRef[] } | undefined;
    const out: Turn[] = [];
    for (const [i, t] of turns.entries()) {
      if (t.state !== "running" && !t.pending) {
        out.push(t);
        continue;
      }
      const isLast = i === turns.length - 1;
      if (!isLast || !status || status === "completed") {
        out.push({ ...t, state: "done", pending: false });
        continue;
      }
      const started = t.assistant.some((a) => a.items.some((i) => i.kind !== "notice"));
      if (!started) {
        restore = { text: t.user.text, images: t.user.images };
        const terminal = t.assistant.at(-1)?.errorMessage ?? message;
        if (opts.reportStreamErrors && status === "error" && streamReportContext(terminal)) {
          out.push({ ...t, user: { text: "" }, pending: false, state: "failed", errorText: terminal });
        }
        continue;
      }
      out.push({ ...t, pending: false, state: status === "error" ? "failed" : "interrupted", errorText: message });
    }
    return { turns: out, restore };
  }

  function settle(): void {
    if (!state.run.streaming && !state.turns.some((t) => t.pending || t.state === "running")) return;
    const info = endInfo;
    const last = state.turns.at(-1);
    const completed = info?.status === "completed" && last?.state === "running" && hasUserMessage(last)
      && !last.user.text.trimStart().startsWith("/") ? last.id : undefined;
    const outcome = info?.status === "error" ? "fail" : info?.status && info.status !== "completed" ? "stop" : "done";
    resetRing();
    let restore: { text: string; images?: ImageRef[] } | undefined;
    set((s) => {
      const r = finishTurns(s.turns, info?.status, info?.message);
      restore = r.restore;
      return { ...s, turns: r.turns, run: { state: restore ? settledRing(r.turns.at(-1)) : outcome, streaming: false } };
    });
    if (restore) restoreDraft(restore.text, restore.images);
    if (info?.message && info.status !== "completed" && (info.code !== "instant_quota_exhausted" || !state.instantQuotaChoice)) toast(info.message);
    runEnded = true;
    endInfo = undefined;
    remember();
    void refreshState();
    void refreshSessions();
    if (completed && opts.autoCompact?.enabled()) void maybeAutoCompact(completed, opts.autoCompact);
  }

  function onPromptResult(f: PromptResult): void {
    // Deliver-now cuts the running prompt short and continues with the queue in the same run (agent_end, agent_start, then this
    // `aborted` result): the run is not over, the session_settled that ends the continuation settles it.
    if (deliveringQueue && f.status === "aborted") {
      deliveringQueue = false;
      return;
    }
    runEnded = true;
    endInfo = { status: f.status, message: instantErrorMessage(f.error?.code) ?? f.error?.message, code: f.error?.code };
    if (f.error?.code === "instant_quota_exhausted") handleInstantExhaustion();
    else if (instantErrorMessage(f.error?.code)) void refreshAccount(true);
    if (f.sessionSettled) settle(); // an aborted prompt reports its settling here and sends no session_settled frame
    else if (state.run.streaming) {
      resetRing();
      set((s) => ({ ...s, run: { streaming: true, state: f.status === "error" ? "fail" : f.status === "aborted" ? "stop" : "done" } }));
    }
  }

  // ------------------------------------------------------------------ state from omp
  function applyState(st: StateData): void {
    const streaming = !(st.isSettled ?? !st.isStreaming);
    set((s) => ({
      ...s,
      model: st.model ? { provider: st.model.provider, id: st.model.id, name: st.model.name ?? st.model.id, input: st.model.input, contextWindow: st.model.contextWindow, maxTokens: st.model.maxTokens, capabilities: st.model.capabilities } : s.model,
      instantQuotaChoice: st.model && !st.model.capabilities?.instant ? undefined : s.instantQuotaChoice,
      thinking: { resolved: st.thinkingLevel ?? s.thinking.resolved, configured: st.configuredThinkingLevel ?? s.thinking.configured },
      sessionFile: st.sessionFile ?? s.sessionFile,
      sessionId: typeof st.sessionId === "string" && st.sessionId ? st.sessionId : s.sessionId,
      todos: st.todoPhases === undefined ? s.todos : parsePhases(st.todoPhases),
      run: streaming === s.run.streaming ? s.run : { streaming, state: streaming ? "work" : settledRing(s.turns.at(-1)) },
    }));
  }

  async function refreshState(): Promise<void> {
    const current = epoch;
    try {
      const st = await rpc<StateData>({ type: "get_state" });
      if (current === epoch) applyState(st);
    } catch {
      /* a later frame or action reports a real outage */
    }
  }

  function syncTitleLanguage(): void {
    if (!transportReady) return;
    const language = getLocale() === "zh" ? "Chinese (Simplified)" : "English";
    // Older omp versions don't recognize this optional command.
    void rpc({ type: "set_title_language", language }).catch(() => {});
  }

  function syncSafeguardLanguage(): void {
    if (!transportReady || !opts.safeguardLanguage) return;
    void rpc({ type: "set_safeguard_language", language: opts.safeguardLanguage.get() }).catch(() => {});
  }

  let desktopAutoEnabled = false;
  let desktopAutoVersion = 0;
  let resolveSeq = 0;
  let pendingResolve: { id: number; restore: () => void } | undefined;
  let modeSwitchSeq = 0;
  let pendingModeSwitch: { seq: number; mode?: DesktopAutoMode; promise: Promise<boolean>; settle: (ok: boolean) => void } | undefined;

  function beginModeSwitch(mode?: DesktopAutoMode): { seq: number; finish: (ok: boolean) => void } {
    const seq = ++modeSwitchSeq;
    const prev = pendingModeSwitch;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    let settled = false;
    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (pendingModeSwitch?.seq === seq) pendingModeSwitch = undefined;
      resolve(ok);
    };
    pendingModeSwitch = { seq, mode, promise, settle };
    prev?.settle(true);
    return { seq, finish: settle };
  }

  function cancelPendingResolve(restoreDraftOnCancel: boolean): void {
    ++resolveSeq;
    const current = pendingResolve;
    pendingResolve = undefined;
    if (state.autoPreview) set((s) => ({ ...s, autoPreview: undefined }));
    if (current && restoreDraftOnCancel) current.restore();
  }

  async function refreshDesktopAuto(): Promise<void> {
    if (!desktopAutoEnabled || !transportReady || !canWrite()) return;
    const current = epoch;
    const version = ++desktopAutoVersion;
    try {
      const raw = await rpc({ type: "get_desktop_auto" });
      if (closed || current !== epoch || version !== desktopAutoVersion || !desktopAutoEnabled || !canWrite()) return;
      const parsed = parseDesktopAuto(raw);
      if (!parsed) return;
      set((s) => ({
        ...s,
        desktopAuto: {
          available: parsed.available,
          mode: parsed.available ? parsed.mode : "manual",
        },
      }));
    } catch {
      /* older omp or disabled desktop_auto: keep manual/unavailable quietly */
    }
  }
  let listRequest = 0;
  async function refreshSessions(): Promise<void> {
    const request = ++listRequest;
    try {
      const workspaces = await host.sessions();
      if (closed || request !== listRequest) return;
      set((s) => {
        const cur = workspaces.flatMap((w) => w.sessions).find((x) => x.path === s.sessionFile);
        return { ...s, workspaces, workspacesLoaded: true, title: cur?.title ?? s.title };
      });
    } catch (e) {
      if (!closed && request === listRequest) toast(errorMessage(e));
    }
  }

  let accountRequest = 0;
  let accountInFlight: Promise<void> | undefined;
  function applyAccount(snapshot: DeviceAccountSnapshot | null | undefined): void {
    const account = snapshot && "balance" in snapshot ? snapshot : undefined;
    set((s) => {
      const choice = s.instantQuotaChoice;
      const recovered = choice && account && !account.stale && account.fetchedAt > choice.observedAt
        && account.instant !== undefined && account.instant?.status !== "exhausted";
      return { ...s, account, providerQuotas: snapshot?.providerQuotas, instantQuotaChoice: recovered ? undefined : choice };
    });
  }

  /** Quiet on failure: a host without an account, or one that is briefly unreachable, keeps the last snapshot (marked stale) or none. */
  function refreshAccount(force = false): Promise<void> {
    if (!host.account) return Promise.resolve();
    if (accountInFlight) return accountInFlight;
    const request = ++accountRequest;
    accountInFlight = host.account(force).then((account) => {
      if (!closed && request === accountRequest) applyAccount(account);
    }, () => {
      if (!closed && request === accountRequest) set((s) => (s.account && !s.account.stale ? { ...s, account: { ...s.account, stale: true } } : s));
    }).finally(() => { accountInFlight = undefined; });
    return accountInFlight;
  }

  function showInstantQuota(stateForInstant: InstantSessionState): void {
    if (stateForInstant.status !== "exhausted") return;
    set((s) => ({ ...s, instantQuotaChoice: { state: stateForInstant, observedAt: s.account?.fetchedAt ?? 0 } }));
  }

  async function readInstantState(refresh: boolean): Promise<InstantSessionState | null | undefined> {
    const current = epoch;
    const child = state.childId;
    const snapshot = await rpc<InstantSessionState | null>({ type: "get_instant_state", ...(refresh ? { refresh: true } : {}) });
    if (closed || epoch !== current || state.childId !== child || !state.model?.capabilities?.instant) return;
    return snapshot;
  }

  function reportPromptError(error: unknown): void {
    const code = errorCode(error);
    const msg = errorMessage(error);
    if ((code === "instant_quota_exhausted" || msg === "instant_quota_exhausted") && handleInstantExhaustion()) return;
    const message = instantErrorMessage(code) ?? instantErrorMessage(msg);
    if (message) void refreshAccount(true);
    toast(message ?? (code === "desktop_auto_failed" || msg === "desktop_auto_failed" ? t("auto.failed") : msg));
  }

  function handleInstantExhaustion(): boolean {
    if (!state.model?.capabilities?.instant) return false;
    if (!state.instantQuotaChoice) {
      const shown = { status: "exhausted", nextRefreshAt: state.account?.instant?.nextRefreshAt };
      showInstantQuota(shown);
      void readInstantState(true).then((snapshot) => {
        const choice = state.instantQuotaChoice;
        if (snapshot?.status === "exhausted" && choice?.state === shown) {
          set((s) => ({ ...s, instantQuotaChoice: { ...choice, state: snapshot } }));
        }
      }, () => {});
      void refreshAccount(true);
    }
    return true;
  }

  let statusRequest = 0;
  async function refreshChildren(): Promise<void> {
    const request = ++statusRequest;
    try {
      const children = await host.children();
      if (closed || request !== statusRequest) return;
      const previous = state.children;
      set((s) => ({ ...s, children }));
      if (children.length !== previous.length || children.some((c, i) => c.updatedAt !== previous[i]?.updatedAt || c.id !== previous[i]?.id)) {
        void refreshSessions();
      }
    } catch {
      // Polling may fail while the bridge is offline; the active socket reports its own status.
    }
  }

  /** Asks omp for subagent progress frames (ADR 0037) and reads the roster: frames sent before this point are not replayed. */
  async function syncSubagents(): Promise<void> {
    const current = epoch;
    try {
      const [, result] = await Promise.all([
        rpc({ type: "set_subagent_subscription", level: "progress" }),
        rpc({ type: "get_subagents" }),
      ]);
      const roster = subagentsFromSnapshot(result);
      // What history lists as running but omp does not know is over; what omp lists is merged in.
      if (current === epoch) set((s) => ({ ...s, subagents: mergeSubagents(reconcileRoster(s.subagents, roster), roster) }));
    } catch {
      /* an omp without subagent frames: the task results still list them */
    }
  }

  /** Starts a history load. `keepView` leaves the conversation on screen (a cached copy, or the last one before a reconnect) until the load replaces it. */
  function resetSession(keepView = false): void {
    cancelLocalDialogs();
    cancelPendingResolve(false);
    pendingModeSwitch?.settle(false);
    ++desktopAutoVersion;
    resetRun();
    deliveringQueue = false;
    compactFallbackMode = undefined;
    autoCompaction = undefined;
    dropToolUpdates();
    if (!keepView) resume = undefined;
    if (!keepView) clearRawStorage();
    set((s) => ({
      ...s,
      ...(!keepView && { turns: [], tools: {}, subagents: [], title: "", instantQuotaChoice: undefined, desktopAuto: { available: false, mode: "manual" } }),
      // An older page on its way when the link dropped will not arrive.
      history: keepView ? { ...s.history, status: "idle" } : NEWEST_WINDOW,
      queue: [], todos: [], dialogs: [], btw: [], loading: true, compacting: false, autoCompactReason: undefined,
      run: { state: keepView ? settledRing(s.turns.at(-1)) : "idle", streaming: false },
      progress: { warnings: 0, statuses: {}, widgets: [] },
    }));
  }

  // ------------------------------------------------------------------ browser copy of conversations
  /**
   * Keeps the finished conversation as it is on screen: the newest turns, and the older pages the user has loaded since (ADR 0042).
   * The copy is a preview only: when the device answers, its newest page replaces it, and older pages load again on demand.
   * A running turn is not kept: the settle that ends it saves the whole.
   */
  function remember(): void {
    const path = state.sessionFile;
    if (opts.incognito || !cache || !path || state.connection !== "ready" || !state.turns.length) return;
    if (state.turns.some((t) => t.pending || t.state === "running")) return;
    void cache.save(path, { turns: state.turns, tools: state.tools, title: state.title }).catch(() => {});
  }

  /** Shows the browser's copy of `path` while the device is still being reached; the history that arrives replaces it. */
  async function preview(path: string): Promise<void> {
    if (!cache) return;
    let copy;
    try {
      copy = await cache.load(path);
    } catch {
      return;
    }
    if (!copy || closed || state.sessionFile !== path || !state.loading || state.turns.length) return;
    // Turn ids are per page load: a saved one could collide with a new one and remount (or merge) rows.
    const turns = copy.turns.map((t) => ({ ...t, id: newTurnId() }));
    set((s) => ({
      ...s, turns, tools: copy.tools, subagents: subagentsFromTools(copy.tools), title: copy.title || s.title,
      run: s.run.streaming ? s.run : { state: settledRing(turns.at(-1)), streaming: false },
    }));
  }

  /** Opening a saved session: the previous one is let go at once (its frames must not paint over the next), and its copy shows while the child starts. */
  function beginOpening(cwd: string, path?: string): void {
    paging = undefined;
    detach();
    resetSession();
    set((s) => ({ ...s, childId: undefined, sessionId: undefined, activeCwd: cwd, sessionFile: path, connection: "connecting", model: undefined, draftRestore: undefined, control: undefined }));
    if (path) void preview(path);
    else set((s) => ({ ...s, loading: false }));
  }

  async function hydrate(initial?: StateData): Promise<void> {
    const current = epoch;
    hydrating = true;
    if (!initial) snapshot = undefined;
    try {
      const st = initial ?? await rpc<StateData>({ type: "get_state" });
      if (current !== epoch) return;
      applyState(st);
      const applyHistory = (built: { turns: Turn[]; tools: Record<string, ToolCall> }, load: HistoryLoad, resumeAt: typeof resume) => {
        const nowMs = now();
        const { ring, level, partial, toolUpdates, dialogs, queue } = snapshot ?? {};
        const streaming = ring ? ring !== "idle" : state.run.streaming;
        // A tail replaces the turns from the anchor on and keeps the older ones the user already scrolled through.
        const anchorAt = load.kind === "tail" ? state.turns.findIndex((t) => t.id === load.anchor) : -1;
        const head = anchorAt < 0 ? [] : state.turns.slice(0, anchorAt);
        const turns = [...head, ...built.turns];
        const tools = load.kind === "tail" ? { ...toolsOf(head, state.tools), ...built.tools } : built.tools;
        const last = turns.at(-1);
        if (last && streaming) {
          last.state = "running";
          for (const a of last.assistant) for (const item of a.items) {
            const tool = item.kind === "tool" ? tools[item.callId] : undefined;
            if (tool && !tool.result) tool.status = "running";
          }
        }
        set((s) => {
          const window: HistoryWindow = load.kind === "tail" ? { ...s.history, status: "idle" } : load.kind === "page" ? { ...(load.before ? { before: load.before } : {}), folded: load.boundary === "compaction", status: "idle" } : NEWEST_WINDOW;
          // The first message names a conversation only when the first turn is on screen.
          const title = load.kind !== "tail" && !window.before ? turns[0]?.user.text.slice(0, 60) || s.title : s.title;
          let next: ClientState = {
            ...s, turns, tools, history: window, subagents: subagentsFromTools(tools), title,
            run: { streaming, state: streaming ? "work" : settledRing(last) },
            thinking: { ...s.thinking, resolved: level ?? s.thinking.resolved },
            dialogs: [],
          };
          if (queue || st.queuedMessages) next = applyFrame(next, queue ?? { type: "queue_update", ...st.queuedMessages }, nowMs);
          if (partial) next = applyFrame(next, partial, nowMs);
          // What running tools streamed before this page attached: without it a reload shows an empty card.
          for (const update of toolUpdates ?? []) next = applyFrame(next, update, nowMs);
          for (const dialog of dialogs ?? []) next = applyFrame(next, dialog, nowMs);
          if (streaming) {
            phase = (partial && ringFor(partial)) ?? (ring === "think" || ring === "tool" ? ring : "work");
            if (phase === "think") thinkUntil = nowMs + holdMs;
            for (const assistant of next.turns.at(-1)?.assistant ?? []) trackAssistantTools(next, assistant);
            for (const update of toolUpdates ?? []) {
              if (update.toolCallId && next.tools[update.toolCallId]?.status === "running") runningTools.add(update.toolCallId);
            }
            next = updateRing(next, nowMs);
          }
          return { ...next, connection: "ready", loading: false };
        });
        resume = resumeAt;
        if (newSessionStartedAt !== undefined) performance.measure("cgs.new-session.hydrateDone", { start: newSessionStartedAt });
        remember();
        hydrating = false;
        snapshot = undefined;
        attached?.resolve(true);
      };
      // Apply on the response frame itself, before any subsequent live event. Earlier persisted events are in the entries.
      const applyEntries = (d: EntriesData, load: HistoryLoad) => applyHistory(turnsFromEntries(d.entries, d.leafId, st.model?.capabilities?.instant), load, resumePoint(d.entries, d.leafId));
      let loaded = !!initial;
      if (initial) applyHistory({ turns: [], tools: {} }, { kind: "whole" }, undefined);
      // A reconnect asks only for the entries after the turn it can pick up at (ADR 0042); anything unexpected loads the conversation afresh.
      const point = resume;
      if (!loaded && point && state.turns.some((t) => t.id === point.turnId)) {
        try {
          await rpc<EntriesData>({ type: "get_entries", since: point.since, bridgeSnapshot: true }, (d) => {
            if (activeBranch(d.entries, d.leafId)[0]?.id !== point.turnId) throw new Error("the conversation moved on");
            applyEntries(d, { kind: "tail", anchor: point.turnId });
          });
          loaded = true;
        } catch {
          if (current !== epoch) return;
        }
      }
      if (!loaded && paging !== false) {
        try {
          await rpc<EntriesData>({ type: "get_history_page", bridgeSnapshot: true }, (d) => applyEntries(d, { kind: "page", before: d.before, boundary: d.boundary }));
          paging = true;
          loaded = true;
        } catch {
          if (current !== epoch) return;
          // A device that does not know the command (an older cgscli, the development bridge, the desktop's omp) sends the whole conversation, as before.
          paging = false;
        }
      }
      if (!loaded) {
        try {
          await rpc<EntriesData>({ type: "get_entries", bridgeSnapshot: true }, (d) => applyEntries(d, { kind: "whole" }));
        } catch (e) {
          if (current !== epoch) return;
          await rpc<{ messages?: RawMessage[] } | RawMessage[]>({ type: "get_messages", bridgeSnapshot: true },
            (d) => applyHistory(turnsFromMessages((Array.isArray(d) ? d : (d.messages ?? [])).map((message) => ({ message }))), { kind: "whole" }, undefined));
        }
      }
    } catch (e) {
      if (current !== epoch) return;
      hydrating = false;
      set((s) => ({ ...s, connection: "closed", loading: false }));
      attached?.resolve(false);
      toast(errorMessage(e));
    }
    if (current === epoch && state.connection === "ready") {
      void syncSubagents();
      if (desktopAutoEnabled && canWrite()) void refreshDesktopAuto();
    }
    if (current === epoch) void refreshSessions();
  }

  /** ADR 0042: the page before the first turn on screen, put in front of it. */
  async function loadOlderPage(): Promise<void> {
    const { before, status } = state.history;
    if (!before || status === "loading" || state.connection !== "ready") return;
    const current = epoch;
    set((s) => ({ ...s, history: { ...s.history, status: "loading" } }));
    try {
      await rpc<EntriesData>({ type: "get_history_page", before }, (d) => {
        if (current !== epoch || state.history.before !== before) return;
        const built = turnsFromEntries(d.entries, d.leafId, state.model?.capabilities?.instant);
        set((s) => {
          const tools = { ...built.tools, ...s.tools };
          const turns = [...built.turns, ...s.turns];
          // Older task results can add historical rows, but the current roster wins for reused ids.
          const subagents = mergeSubagents(subagentsFromTools(built.tools), s.subagents, true);
          return {
            ...s, turns, tools, subagents,
            title: d.before ? s.title : turns[0]?.user.text.slice(0, 60) || s.title,
            history: { ...(d.before ? { before: d.before } : {}), folded: d.boundary === "compaction", status: "idle" },
          };
        });
      });
    } catch (e) {
      if (current !== epoch) return;
      if ((e as { code?: string }).code === "stale_cursor") {
        // The conversation moved under the cursor (a rewind, a fork elsewhere): start again from its newest page.
        resume = undefined;
        resetSession(true);
        await hydrate();
        return;
      }
      set((s) => ({ ...s, history: { ...s.history, status: "failed" } }));
    }
  }

  function rejectPending(): void {
    for (const p of pending.values()) p.reject(new Error(t("err.notConnected")));
    pending.clear();
  }

  function detach(): void {
    ++epoch;
    pendingModeSwitch?.settle(false);
    ++desktopAutoVersion;
    cancelPendingResolve(false);
    transportReady = false;
    awaitingInitialSnapshot = false;
    attached?.resolve(false);
    attached = undefined;
    rejectPending();
    unsubscribeTransport?.();
    unsubscribeTransport = undefined;
    transport?.close();
    transport = undefined;
  }

  function attach(child: ChildStatus): void {
    if (state.childId === child.id && state.connection !== "closed") return;
    const keepView = !!child.sessionPath && child.sessionPath === state.sessionFile;
    paging = undefined;
    detach();
    resetSession(keepView);
    hydrating = true;
    attached = Promise.withResolvers<boolean>();
    const ready = attached;
    const timer = setTimeout(() => {
      if (attached === ready && awaitingInitialSnapshot) {
        awaitingInitialSnapshot = false;
        hydrating = false;
        set((s) => ({ ...s, connection: "closed", loading: false }));
        toast(t("err.notConnected"));
      }
      ready.resolve(false);
    }, rpcTimeout);
    void ready.promise.then(() => clearTimeout(timer));
    set((s) => ({
      ...s, childId: child.id, activeCwd: child.cwd, sessionFile: child.sessionPath, connection: "connecting",
      model: undefined, draftRestore: undefined, control: undefined, title: child.title ?? (keepView ? s.title : ""), thinking: { resolved: child.level, configured: "auto" },
      children: [...s.children.filter((c) => c.id !== child.id), { ...child, unseen: false }],
    }));
    if (child.sessionPath) void preview(child.sessionPath);
    let firstAttachment = child.fresh === true;
    transport = connect(child.id);
    const offFrame = transport.onFrame(onFrame);
    const offStatus = transport.onStatus((status) => {
      transportReady = status === "ready";
      if (status !== "ready") {
        awaitingInitialSnapshot = false;
        ++epoch;
        rejectPending();
        if (status === "closed") attached?.resolve(false);
        else attached = Promise.withResolvers<boolean>();
        set((s) => ({ ...s, connection: status, loading: status === "closed" ? false : s.loading }));
        return;
      }
      resetSession(true);
      hydrating = true;
      if (newSessionStartedAt !== undefined) performance.measure("cgs.new-session.streamReady", { start: newSessionStartedAt });
      awaitingInitialSnapshot = firstAttachment;
      firstAttachment = false;
      syncTitleLanguage();
      syncSafeguardLanguage();
      if (!awaitingInitialSnapshot) void hydrate();
    });
    unsubscribeTransport = () => { offFrame(); offStatus(); };
  }

  function navigate(cwd: string, path?: string, keepView = false): Promise<boolean> {
    const request = ++navigation;
    cancelLocalDialogs();
    const optimistic = opts.draftFirst && !path;
    if (!keepView && (path || optimistic)) beginOpening(cwd, path);
    newSessionStartedAt = optimistic && !keepView ? performance.now() : undefined;
    const pending = (async (): Promise<boolean> => {
      /** Whether the user allowed taking the conversation from a terminal (ADR 0047). */
      let taking = false;
      for (;;) {
        try {
          const child = await host.openChild(cwd, path, opts.incognito ? { incognito: true } : taking ? { yield: true } : undefined);
          if (request !== navigation || closed) return false;
          if (newSessionStartedAt !== undefined) performance.measure("cgs.new-session.openChild", { start: newSessionStartedAt });
          attach(child);
          return true;
        } catch (e) {
          if (request !== navigation || closed) return false;
          const code = errorMessage(e);
          if (path && !taking && code === TERMINAL_BUSY) {
            if (!await askConfirm(t("session.busy.title"), t("session.busy.message"))) {
              if (request !== navigation || closed) return false;
              set((s) => ({ ...s, connection: "closed", loading: false }));
              return false;
            }
            if (request !== navigation || closed) return false;
            taking = true;
            continue;
          }
          if (path || optimistic || opts.incognito) set((s) => ({ ...s, connection: "closed", loading: false }));
          if (code === TERMINAL_DID_NOT_EXIT) toast(t("err.terminalDidNotExit"));
          else if (code === TERMINAL_BUSY) toast(t("session.busy.title"));
          else toast(code);
          return false;
        }
      }
    })();
    opening = pending;
    void pending.then(() => { if (opening === pending) opening = undefined; });
    return pending;
  }

  // A quick send must wait for the requested child, not land in the previous attachment.
  async function prepareSend(): Promise<boolean> {
    if (!navigation && !state.childId) await bootstrap;
    if (closed) return false;
    if (!opening && !state.childId) {
      const cwd = state.activeCwd || state.workspaces[0]?.cwd;
      if (opts.incognito) void navigate("");
      else if (cwd) void navigate(cwd);
      else {
        toast(t("err.addWorkspace"));
        return false;
      }
    }
    const request = navigation;
    if (opening && !await opening) return false;
    if (request !== navigation || closed) return false;
    if (state.connection === "ready") return true;
    const ready = await attached?.promise;
    if (request !== navigation || closed) return false;
    if (!ready) toast(t("err.notConnected"));
    return !!ready;
  }

  // ------------------------------------------------------------------ frames
  /**
   * A streaming tool can send hundreds of previews per second. Only the newest one per call is worth drawing, so they
   * are coalesced here and the state is updated at most every TOOL_UPDATE_FLUSH_MS; the reducer keeps the order of one
   * call's previews by replacing its tail.
   */
  let toolUpdates = new Map<string, EventFrame>();
  let toolUpdateTimer: ReturnType<typeof setTimeout> | undefined;

  function flushToolUpdates(): void {
    if (toolUpdateTimer) {
      clearTimeout(toolUpdateTimer);
      toolUpdateTimer = undefined;
    }
    if (!toolUpdates.size) return;
    const frames = [...toolUpdates.values()];
    toolUpdates = new Map();
    const at = now();
    set((s) => frames.reduce((acc, f) => applyRunFrame(acc, f, at), s));
  }

  function dropToolUpdates(): void {
    clearTimeout(toolUpdateTimer);
    toolUpdateTimer = undefined;
    toolUpdates = new Map();
  }

  function onFrame(text: string): void {
    let f: EventFrame | Response;
    try {
      f = JSON.parse(text);
    } catch {
      rawPush("in", text);
      return;
    }
    rawPush("in", text, f);
    if (f.type === "response") {
      const r = f as Response;
      const p = pending.get(r.id);
      if (!p) return;
      pending.delete(r.id);
      if (r.success) p.resolve(r.data);
      else p.reject(Object.assign(new Error(r.error ?? "failed"), r.code ? { code: r.code } : {}));
      return;
    }
    const ev = f as EventFrame & Record<string, unknown>;
    for (const cb of [...frameListeners]) {
      try {
        cb(ev);
      } catch {
        /* frame observers must not disrupt client state updates */
      }
    }
    if (ev.type === "cgs_control") {
      const wasWritable = canWrite();
      // Control is independent of the history load: the host sends it right after the stream opens, and a page that
      // dropped it while hydrating would keep writing into a conversation it no longer controls (ADR 0047).
      set((s) => applyFrame(s, ev, now()));
      if (wasWritable && !canWrite()) {
        ++desktopAutoVersion;
        cancelPendingResolve(true);
        set((s) => (s.desktopAuto.mode === "auto"
          ? { ...s, desktopAuto: { ...s.desktopAuto, mode: "manual" } }
          : s));
      } else if (!wasWritable && canWrite() && desktopAutoEnabled && transportReady && !hydrating) {
        void refreshDesktopAuto();
      }
      return;
    }
    if (ev.type === "instant_quota_exhausted") {
      if (state.model && !state.model.capabilities?.instant) return;
      showInstantQuota(ev as unknown as InstantSessionState);
      void refreshAccount(true);
      return;
    }
    if (ev.type === "bridge_snapshot") {
      if (hydrating) {
        snapshot = ev;
        if (awaitingInitialSnapshot) {
          awaitingInitialSnapshot = false;
          void hydrate(snapshot.fresh ? snapshot.state : undefined);
        }
      }
      return;
    }
    if (hydrating && ev.type !== "bridge_exit") return;
    if (ev.type === "tool_execution_update" || ev.type === "tool_stream_update") {
      if (!ev.toolCallId) return;
      toolUpdates.set(ev.toolCallId, ev);
      toolUpdateTimer ??= setTimeout(flushToolUpdates, TOOL_UPDATE_FLUSH_MS);
      return;
    }
    // Whatever ends or replaces the run must not be drawn before the previews that led to it.
    if (ev.type === "tool_execution_end" || ev.type === "agent_end" || ev.type === "prompt_result" || ev.type === "session_settled" || ev.type === "bridge_exit") flushToolUpdates();
    switch (ev.type) {
      case "bridge_exit":
        resetRing();
        set((s) => ({ ...s, run: { state: settledRing(s.turns.at(-1)), streaming: false } }));
        toast(t("toast.exited", { code: String(ev.exitCode) }));
        return;
      case "agent_start":
        resetRun();
        set((s) => ({ ...applyFrame(s, ev, now()), run: { state: "work", streaming: true } }));
        return;
      case "thinking_level_changed":
        set((s) => ({ ...s, thinking: { resolved: (ev.resolved as ThinkingLevel) ?? s.thinking.resolved, configured: (ev.configured as ThinkingLevel | "auto") ?? s.thinking.configured } }));
        return;
      case "todo_auto_clear":
        void refreshState();
        return;
      case "model_changed":
        void refreshState();
        if (desktopAutoEnabled && canWrite() && !pendingResolve) void refreshDesktopAuto();
        return;
      case "command_output":
        // What a slash command printed; the compaction in flight is the one this client asked for.
        if (state.compacting) {
          const text = String(ev.text ?? "");
          if (state.model?.capabilities?.instant) {
            const failed = compactFailed(text);
            endCompaction();
            if (failed) void refreshAccount(true);
            toast(t(failed ? "instant.compactFailed" : "instant.compactComplete"));
            void refreshState();
            return;
          }
          const next = compactFailed(text) ? compactFallbackMode : undefined;
          compactFallbackMode = undefined;
          if (next) {
            toast(t("compact.fallback", { mode: t(`compact.mode.${next}`) }));
            void startCompaction(next);
            return;
          }
          if (autoCompaction && !compactFailed(text)) {
            const after = /^Compaction complete\. Tokens: \d+ -> (\d+) /.exec(text)?.[1];
            if (after !== undefined) autoCompaction.anchor.tokens = Number(after);
          }
          const finalReason = autoCompaction?.reason;
          endCompaction();
          toast(finalReason ? `${finalReason} · ${text}` : text);
          void refreshState();
        }
        return;
      case "prompt_result":
        onPromptResult(ev as unknown as PromptResult);
        return;
      case "session_settled":
        settle();
        return;
      case "extension_ui_request":
        if (ev.method === "setTitle") void refreshSessions(); // omp named the session; the title itself is read from the session file
        else if (ev.method === "notify") toast(String(ev.message ?? ""));
        else if (ev.method === "set_editor_text") restoreDraft(String(ev.text ?? ""));
        else set((s) => applyFrame(s, ev, now())); // dialogs and cancel; other presentation requests are not drawn
        return;
    }
    set((s) => applyRunFrame(s, ev, now()));
  }

  const unsubscribeLocale = subscribeLocale(syncTitleLanguage);
  const unsubscribeSafeguardLanguage = opts.safeguardLanguage?.subscribe(syncSafeguardLanguage);
  // ------------------------------------------------------------------ compaction
  /** The mode to run when the one in flight fails (quick compaction falls back to a local summary); cleared once it is used or the run ends. */
  let compactFallbackMode: CompactMode | undefined;
  const autoAnchors = opts.autoCompact && new Map<string, { turn: string; tokens: number }>();
  let autoCompaction: { reason: string; anchor: { turn: string; tokens: number } } | undefined;

  function endCompaction(): void {
    autoCompaction = undefined;
    set((s) => ({ ...s, compacting: false, autoCompactReason: undefined }));
  }

  async function maybeAutoCompact(turn: string, policy: NonNullable<ClientOptions["autoCompact"]>): Promise<void> {
    const current = epoch;
    const model = state.model;
    const key = state.sessionFile ?? state.childId;
    if (!key || !model || model.capabilities?.instant) return;
    const idle = () => epoch === current && !closed && policy.enabled() && canWrite() && state.connection === "ready"
      && !state.run.streaming && !state.compacting && !state.progress.compaction && state.queue.length === 0
      && state.turns.at(-1)?.id === turn && state.model?.id === model.id && state.model.provider === model.provider && !state.model.capabilities?.instant;
    const previous = autoAnchors?.get(key);
    if (!idle() || previous?.turn === turn) return;
    try {
      const stats = await rpc<SessionTotals>({ type: "get_session_stats" });
      const { tokens, contextWindow } = stats.contextUsage ?? {};
      if (!idle() || typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= (previous?.tokens ?? 0)
        || typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return;
      const decision = await policy.decide(model, tokens, contextWindow);
      if (!decision || !idle()) return;
      const anchor = { turn, tokens };
      autoAnchors?.set(key, anchor);
      const reason = decision.threshold === undefined
        ? t("compact.auto.fallback", { percent: decision.percent })
        : t("compact.auto.cloud", { percent: decision.percent, threshold: decision.threshold });
      autoCompaction = { reason, anchor };
      compactFallbackMode = compactFallback(decision.mode);
      set((s) => ({ ...s, autoCompactReason: reason }));
      toast(`${reason} · ${t(`compact.mode.${decision.mode}`)}`);
      await startCompaction(decision.mode);
    } catch {
      // Missing stats or an unavailable policy cannot be treated as a successful appraisal.
    }
  }

  /** The result arrives as command_output. An omitted mode leaves Instant routing to the session host. */
  async function startCompaction(mode?: CompactMode): Promise<void> {
    const current = epoch;
    set((s) => ({ ...s, compacting: true }));
    try {
      await rpc({ type: "prompt", message: mode ? compactCommand(mode) : "/compact" });
    } catch (e) {
      if (epoch === current) {
        compactFallbackMode = undefined;
        endCompaction();
        reportPromptError(e);
      }
    }
  }

  function workspace() {
    if (!host.workspace) throw new Error(t("err.noWorkspace"));
    return host.workspace;
  }

  async function steer(text: string, images?: ImageRef[]): Promise<boolean> {
    const current = epoch;
    try {
      await rpc({ type: "steer", message: text, ...toImageContent(images) });
      return epoch === current && !closed;
    } catch (e) {
      if (epoch === current && !closed) {
        restoreDraft(text, images);
        reportPromptError(e);
      }
      return false;
    }
  }

  // ------------------------------------------------------------------ actions
  let statsInFlight: Promise<StatsView> | undefined;
  const actions: Actions = {
    async send(text, images) {
      const textTrimmed = text.trim();
      if (!textTrimmed && !images?.length) return;
      if (opening || state.connection !== "ready") {
        if (!await prepareSend()) {
          if (!closed) restoreDraft(textTrimmed, images);
          return;
        }
      }
      const current = epoch;
      const sendNav = navigation;
      const makeTurn = (): Turn => ({
        id: newTurnId(), user: { text: textTrimmed, ...(images?.length ? { images } : {}) },
        assistant: [], state: "running", startedAt: now(), pending: true,
      });
      let preview: Turn | undefined;
      let activeResolveId: number | undefined;
      let restored = false;
      const restoreOnce = () => {
        if (restored) return;
        restored = true;
        if (preview && state.autoPreview === preview) set((s) => ({ ...s, autoPreview: undefined }));
        restoreDraft(textTrimmed, images);
      };
      const entryResolveSeq = resolveSeq;
      if (state.autoPreview || pendingResolve) {
        restoreOnce();
        return;
      }
      // Also cover Enter before the acknowledgement of the user's Auto selection.
      if (pendingModeSwitch?.mode === "auto" && !state.run.streaming && canWrite() && !textTrimmed.startsWith("/")) {
        preview = makeTurn();
        set((s) => ({ ...s, autoPreview: preview }));
      }
      while (pendingModeSwitch) {
        const ok = await pendingModeSwitch.promise;
        if (closed || epoch !== current || navigation !== sendNav || entryResolveSeq !== resolveSeq || !ok) {
          if (epoch === current && !closed) restoreOnce();
          return;
        }
      }
      if (!canWrite()) {
        // Another client controls the conversation (ADR 0047): the text goes back to the editor, nothing is sent.
        restoreOnce();
        toast(t("control.blocked"));
        return;
      }
      if (!state.run.streaming && desktopAutoEnabled && state.desktopAuto.available && state.desktopAuto.mode === "auto" && !textTrimmed.startsWith("/")) {
        const myResolveId = ++resolveSeq;
        activeResolveId = myResolveId;
        ++desktopAutoVersion;
        pendingResolve = { id: myResolveId, restore: restoreOnce };
        if (!preview) {
          preview = makeTurn();
          set((s) => ({ ...s, autoPreview: preview }));
        }
        let resolvedRaw: unknown;
        try {
          resolvedRaw = await rpc({ type: "resolve_desktop_auto", text: textTrimmed });
        } catch (error) {
          const stillCurrent = !closed && epoch === current && navigation === sendNav && myResolveId === resolveSeq;
          if (pendingResolve?.id === myResolveId) pendingResolve = undefined;
          if (stillCurrent) {
            restoreOnce();
            if (desktopAutoEnabled && canWrite()) {
              void refreshDesktopAuto();
              void refreshState();
            }
            reportPromptError(error);
          } else if (epoch === current && !closed) {
            restoreOnce();
          }
          return;
        }
        const stillValid = !closed && epoch === current && navigation === sendNav && myResolveId === resolveSeq && desktopAutoEnabled && canWrite() && !state.run.streaming;
        if (!stillValid) {
          if (pendingResolve?.id === myResolveId) pendingResolve = undefined;
          if (epoch === current && !closed) restoreOnce();
          return;
        }
        const parsed = parseDesktopAuto(resolvedRaw);
        if (!parsed || !parsed.available || parsed.mode === "auto" || parsed.mode === "manual") {
          if (pendingResolve?.id === myResolveId) pendingResolve = undefined;
          ++desktopAutoVersion;
          set((s) => ({
            ...s,
            desktopAuto: {
              available: parsed?.available ?? s.desktopAuto.available,
              mode: parsed?.available ? parsed.mode : "manual",
            },
          }));
          restoreOnce();
          toast(t("auto.failed"));
          return;
        }
        ++desktopAutoVersion;
        set((s) => ({
          ...s,
          desktopAuto: parsed,
        }));
        await refreshState();
        if (closed || epoch !== current || navigation !== sendNav || myResolveId !== resolveSeq || !desktopAutoEnabled || !canWrite() || state.run.streaming) {
          if (pendingResolve?.id === myResolveId) pendingResolve = undefined;
          if (epoch === current && !closed) restoreOnce();
          return;
        }
        if (parsed.mode === "instant" && images?.length && state.model?.capabilities?.instant && state.model.input?.includes("image") !== true) {
          if (pendingResolve?.id === myResolveId) pendingResolve = undefined;
          restoreOnce();
          toast(t("instant.textOnly"));
          return;
        }
      }
      if (!state.run.streaming && state.model?.capabilities?.instant && (state.instantQuotaChoice || state.account?.instant?.status === "exhausted")) {
        await refreshAccount(true);
        if (closed || epoch !== current || (activeResolveId !== undefined && (navigation !== sendNav || activeResolveId !== resolveSeq))) {
          if (activeResolveId !== undefined && pendingResolve?.id === activeResolveId) pendingResolve = undefined;
          if (activeResolveId !== undefined && epoch === current && !closed) restoreOnce();
          return;
        }
        if (!state.model?.capabilities?.instant || !canWrite()) {
          if (activeResolveId !== undefined && pendingResolve?.id === activeResolveId) pendingResolve = undefined;
          restoreOnce();
          if (!canWrite()) toast(t("control.blocked"));
          return;
        }
        if (!state.account?.stale && state.account?.instant?.status === "exhausted") {
          if (activeResolveId !== undefined && pendingResolve?.id === activeResolveId) pendingResolve = undefined;
          restoreOnce();
          const snapshot = await readInstantState(true).catch(() => undefined);
          if (closed || epoch !== current || !state.model?.capabilities?.instant) return;
          if (snapshot?.status === "exhausted") showInstantQuota(snapshot);
          else if (snapshot == null || snapshot.status === "unknown") {
            showInstantQuota({ status: "exhausted", nextRefreshAt: state.account?.instant?.nextRefreshAt });
          } else void refreshAccount(true);
          return;
        }
      }
      if (activeResolveId !== undefined) {
        if (pendingResolve?.id === activeResolveId) pendingResolve = undefined;
        if (closed || epoch !== current || navigation !== sendNav || activeResolveId !== resolveSeq || !canWrite()) {
          if (epoch === current && !closed) restoreOnce();
          return;
        }
      }
      if (state.run.streaming) {
        if (preview) set((s) => ({ ...s, autoPreview: undefined }));
        await steer(textTrimmed, images);
        return;
      }
      const turn = preview ?? makeTurn();
      resetRun();
      set((s) => ({ ...s, autoPreview: undefined, turns: [...s.turns, turn], title: s.title || textTrimmed.slice(0, 60) || "…", run: { state: "work", streaming: true } }));
      try {
        const r = await rpc<{ agentInvoked?: boolean }>({ type: "prompt", message: textTrimmed, ...toImageContent(images) });
        if (epoch !== current) return;
        if (newSessionStartedAt !== undefined) {
          performance.measure("cgs.new-session.firstPromptAck", { start: newSessionStartedAt });
          newSessionStartedAt = undefined;
        }
        if (r?.agentInvoked === false) {
          // handled locally (a slash command): no model turn follows, the message stays
          resetRing();
          set((s) => ({ ...s, turns: s.turns.map((x) => (x.id === turn.id ? { ...x, pending: false, state: "done" } : x)), run: { state: "done", streaming: false } }));
        }
      } catch (e) {
        if (epoch !== current) return;
        resetRing();
        set((s) => {
          const turns = s.turns.filter((x) => x.id !== turn.id);
          return { ...s, turns, run: { state: settledRing(turns.at(-1)), streaming: false } };
        });
        restoreDraft(textTrimmed, images);
        reportPromptError(e);
      }
    },
    async injectNow(text, images) {
      const draft = text.trim();
      if (!draft && !images?.length) return;
      // The old turn may already have settled between rendering and clicking.
      if (!state.run.streaming) return actions.send(draft, images);
      const current = epoch;
      const turn = state.turns.at(-1)?.id;
      if (await steer(draft, images) && epoch === current && state.run.streaming && state.turns.at(-1)?.id === turn) {
        await actions.deliverQueueNow();
      }
    },
    stop: () =>
      guard(async () => {
        if (pendingResolve || state.autoPreview) {
          cancelPendingResolve(true);
          if (desktopAutoEnabled && canWrite() && transportReady) {
            const current = epoch;
            const version = ++desktopAutoVersion;
            const sw = beginModeSwitch();
            try {
              const data = await rpc({ type: "set_desktop_auto", mode: "manual" }).catch(() => undefined);
              if (!closed && current === epoch && version === desktopAutoVersion && desktopAutoEnabled && canWrite()) {
                const parsed = parseDesktopAuto(data);
                if (parsed) {
                  set((s) => ({
                    ...s,
                    desktopAuto: { available: parsed.available, mode: parsed.available ? parsed.mode : "manual" },
                  }));
                }
              }
            } finally {
              sw.finish(true);
            }
          }
          if (!state.run.streaming) return;
        }
        await rpc({ type: "abort" });
      }),
    deliverQueueNow: () =>
      guard(async () => {
        deliveringQueue = true;
        const current = epoch;
        try {
          const r = await rpc<{ aborted?: boolean }>({ type: "abort_and_deliver_queue" });
          if (epoch !== current) return;
          if (!r?.aborted) deliveringQueue = false; // nothing was queued or running: no aborted result will follow
        } catch (e) {
          if (epoch === current) deliveringQueue = false;
          throw e;
        }
      }),
    removeQueued: (index, restore = true) =>
      guard(async () => {
        const item = state.queue[index];
        if (!item) return;
        const r = await rpc<{ removed?: boolean }>({ type: "remove_queued_message", message: item.text, queue: item.mode === "steer" ? "steering" : "followUp" });
        if (r?.removed && restore) restoreDraft(item.text);
      }),
    restoreDraft,
    notify: toast,
    dismissToast,
    answerDialog: (id: string, answer: DialogAnswer) => {
      const settle = localAnswers.get(id);
      if (settle) {
        localAnswers.delete(id);
        set((s) => ({ ...s, dialogs: s.dialogs.filter((d) => d.id !== id) }));
        settle("confirmed" in answer && answer.confirmed);
        return;
      }
      if (!canWrite()) {
        toast(t("control.blocked"));
        return;
      }
      sendFrame(JSON.stringify({ type: "extension_ui_response", id, ...answer }));
      set((s) => ({ ...s, dialogs: s.dialogs.filter((d) => d.id !== id) }));
    },
    reportDialogActivity: (id: string, active: boolean, timeoutMs = 15_000) => {
      if (!transportReady || !canWrite()) return;
      if (!state.dialogs.some((d) => d.id === id)) return;
      sendFrame(JSON.stringify({
        type: "extension_ui_activity",
        id,
        active,
        ...(active ? {} : { timeoutMs }),
      }));
    },
    compact: (mode) =>
      guard(async () => {
        if (state.compacting || state.run.streaming || state.connection !== "ready") return;
        if (state.model?.capabilities?.instant) {
          await startCompaction();
          return;
        }
        compactFallbackMode = compactFallback(mode);
        await startCompaction(mode);
      }),
    newSession: async (cwd) => {
      const target = cwd || state.activeCwd || state.workspaces[0]?.cwd;
      if (target) await navigate(target);
    },
    openSession: async (path, cwd) => {
      if (path !== state.sessionFile || state.connection === "closed") await navigate(cwd, path);
    },
    addWorkspace: (cwd) => guard(() => addWorkspaceAs(cwd)),
    chooseHome: (choice) =>
      guard(async () => {
        const cwd = state.homeChoice;
        if (!cwd) return;
        set((s) => ({ ...s, homeChoice: undefined }));
        if (choice !== "cancel") await addWorkspaceAs(cwd, choice);
      }),
    pinWorkspace: (cwd, pinned) =>
      guard(async () => {
        if (!host.pinWorkspace) return;
        await host.pinWorkspace(cwd, pinned);
        await refreshSessions();
      }),
    removeWorkspace: (cwd) =>
      guard(async () => {
        if (!host.removeWorkspace) return;
        await host.removeWorkspace(cwd);
        await refreshSessions();
        if (state.activeCwd !== cwd) return;
        // The conversation on screen belonged to it: move on to another workspace, or back to the first-run page.
        const next = state.workspaces.find((w) => w.cwd !== cwd)?.cwd;
        if (next) await actions.newSession(next);
        else {
          ++navigation;
          detach();
          resetSession();
          set((s) => ({ ...s, childId: undefined, activeCwd: "", sessionFile: undefined, connection: "closed", loading: false }));
        }
      }),
    renameSession: (name) =>
      guard(async () => {
        await rpc({ type: "set_session_name", name });
        set((s) => ({ ...s, title: name }));
        await refreshSessions();
      }),
    loadOlder: loadOlderPage,
    fork: (turnIndex) =>
      guard(async () => {
        const d = await rpc<{ entries: SessionEntry[]; leafId?: string | null }>({ type: "get_entries" });
        // The page holds the newest turns only, so the turn is found from the end of the conversation.
        const fromEnd = state.turns.slice(turnIndex + 1).filter(hasUserMessage).length;
        const entryId = turnTailIds(d.entries, d.leafId).at(-1 - fromEnd);
        if (!entryId) throw new Error(t("err.forkTarget"));
        const r = await rpc<{ cancelled?: boolean }>({ type: "fork", entryId });
        if (r?.cancelled) {
          toast(t("toast.forkCancelled"));
          return;
        }
        resetSession();
        await hydrate();
      }),
    setModel: (provider, modelId, role) =>
      guard(async () => {
        cancelPendingResolve(true);
        const current = epoch;
        const version = ++desktopAutoVersion;
        const sw = beginModeSwitch();
        let succeeded = false;
        try {
          await rpc({ type: "set_model", provider, modelId, ...(role ? { role } : {}) });
          if (closed || current !== epoch) return;
          await refreshState();
          if (closed || current !== epoch || version !== desktopAutoVersion) return;
          if (desktopAutoEnabled && canWrite()) await refreshDesktopAuto();
          succeeded = true;
        } finally {
          sw.finish(succeeded);
        }
      }),
    setDesktopAuto: (mode) =>
      guard(async () => {
        if (!desktopAutoEnabled) return;
        if (!canWrite()) {
          toast(t("control.blocked"));
          return;
        }
        cancelPendingResolve(true);
        const current = epoch;
        const version = ++desktopAutoVersion;
        const sw = beginModeSwitch(mode);
        let succeeded = false;
        try {
          let data: unknown;
          try {
            data = await rpc({ type: "set_desktop_auto", mode });
          } catch (error) {
            if (closed || current !== epoch) return;
            if (version === desktopAutoVersion && desktopAutoEnabled && canWrite()) {
              void refreshDesktopAuto();
              void refreshState();
            }
            throw new Error(desktopAutoErrorMessage(error));
          }
          if (closed || current !== epoch || version !== desktopAutoVersion || !desktopAutoEnabled || !canWrite()) return;
          const parsed = parseDesktopAuto(data);
          if (parsed) {
            set((s) => ({
              ...s,
              desktopAuto: {
                available: parsed.available,
                mode: parsed.available ? parsed.mode : "manual",
              },
            }));
          }
          await refreshState();
          succeeded = !closed && current === epoch && version === desktopAutoVersion;
        } finally {
          sw.finish(succeeded);
        }
      }),
    reviewInstantQuota: () => guard(async () => {
      const snapshot = await readInstantState(true);
      if (closed || snapshot === undefined) return;
      if (snapshot?.status === "exhausted") showInstantQuota(snapshot);
      else if (snapshot?.status !== "unknown") set((s) => ({ ...s, instantQuotaChoice: undefined }));
      await refreshAccount(true);
    }),
    waitForInstantRefresh: () => set((s) => s.instantQuotaChoice ? { ...s, instantQuotaChoice: { ...s.instantQuotaChoice, dismissed: true } } : s),
    switchInstantToMain: (target: InstantMainAgent) =>
      guard(async () => {
        const shown = state.instantQuotaChoice;
        if (!shown || shown.dismissed || !state.control?.you || state.run.streaming || state.compacting || state.connection !== "ready"
          || !state.model?.capabilities?.instant || shown.state.mainAgent?.provider !== target.provider || shown.state.mainAgent?.modelId !== target.modelId) return;
        cancelPendingResolve(true);
        const current = epoch;
        const version = ++desktopAutoVersion;
        const sw = beginModeSwitch();
        let succeeded = false;
        try {
          try {
            await rpc({ type: "switch_instant_to_main", ...target });
          } catch (error) {
            if (epoch === current && state.instantQuotaChoice === shown) {
              const latest = await readInstantState(true).catch(() => undefined);
              if (epoch === current && state.instantQuotaChoice === shown) {
                if (latest?.status === "exhausted") showInstantQuota(latest);
                else if (latest !== undefined && latest?.status !== "unknown") set((s) => ({ ...s, instantQuotaChoice: undefined }));
                else actions.waitForInstantRefresh();
              }
            }
            throw error;
          }
          if (epoch !== current) return;
          set((s) => ({ ...s, instantQuotaChoice: undefined }));
          await refreshState();
          if (!closed && epoch === current && version === desktopAutoVersion && desktopAutoEnabled && canWrite()) {
            await refreshDesktopAuto();
          }
          succeeded = !closed && epoch === current && version === desktopAutoVersion;
        } finally {
          sw.finish(succeeded);
        }
      }),
    setThinking: (level) =>
      guard(async () => {
        if (state.model?.capabilities?.instant) return;
        await rpc({ type: "set_thinking_level", level });
        await refreshState();
      }),
    pickerRows: (query) => {
      // Hydration can precede the background bootstrap. Recheck the local core on open, not on each keystroke.
      if (!query && !state.desktopAuto.available && !pendingModeSwitch && !pendingResolve) void refreshDesktopAuto();
      return rpc<ModelPicker>({ type: "get_model_picker", ...(query ? { query } : {}), limit: 60 });
    },
    thinkingLevels: async () => (await rpc<{ levels?: ThinkingLevel[] }>({ type: "get_available_thinking_levels" })).levels ?? [],
    btw: (question) =>
      guard(async () => {
        try {
          const r = await rpc<{ record?: BtwRecord }>({ type: "btw", question });
          if (r?.record) set((s) => applyFrame(s, { type: "btw_record", record: r.record }, now()));
        } catch (error) {
          reportPromptError(error);
        }
      }),
    btwCancel: () => guard(async () => void (await rpc({ type: "btw_cancel" }))),
    loadBtw: () =>
      guard(async () => {
        const r = await rpc<{ records?: BtwRecord[] }>({ type: "get_btw_history" });
        set((s) => ({ ...s, btw: (r.records ?? []).map((x) => ({ id: x.id, question: x.question, answer: x.answer ?? "", status: x.status })) }));
      }),
    subagentTranscript: async (id, fromByte): Promise<SubagentTranscript> => {
      const r = await rpc<{ messages?: RawMessage[]; nextByte?: number; reset?: boolean }>({ type: "get_subagent_messages", subagentId: id, ...(fromByte ? { fromByte } : {}) });
      return { messages: r.messages ?? [], nextByte: r.nextByte ?? fromByte ?? 0, reset: r.reset === true };
    },
    loadStats: () => {
      if (statsInFlight) return statsInFlight;
      statsInFlight = (async () => {
        const [totals, entries, subs] = await Promise.all([
          rpc<SessionTotals>({ type: "get_session_stats" }),
          rpc<{ entries: SessionEntry[]; leafId?: string | null }>({ type: "get_entries" }),
          rpc<{ subagents?: SubagentSnapshot[] }>({ type: "get_subagents" }).catch(() => ({ subagents: [] as SubagentSnapshot[] })),
        ]);
        const subagents = subs.subagents ?? [];
        const main = activeBranch(entries.entries, entries.leafId).flatMap((e) => (e.message ? [e.message as UsageMessage] : []));
        // Only live ones are read from their transcripts: finished runs are already in the task tool result above.
        const theirs = await Promise.all(
          subagents.filter((s) => s.status === "running" || s.status === "pending").map((s) =>
            rpc<{ messages?: UsageMessage[] }>({ type: "get_subagent_messages", subagentId: s.id }).then(
              (r) => r.messages ?? [],
              () => [] as UsageMessage[],
            ),
          ),
        );
        const includesInstant = state.model?.capabilities?.instant === true || entries.entries.some((e) =>
          (e.type === "model_usage" || e.type === "model_change") && isInstantUsageModel(e.model, e.provider));
        return buildStats(totals, [main, ...theirs], subagents, includesInstant);
      })().finally(() => {
        statsInFlight = undefined;
      });
      return statsInFlight;
    },
    refreshSessions,
    refreshAccount,
    takeControl: () =>
      guard(async () => {
        const child = state.childId;
        if (!child) throw new Error(t("control.unavailable"));
        if (!host.takeControl) throw new Error(t("control.unavailable"));
        await host.takeControl(child);
      }),
    completePath: (typed) => host.complete(typed),
    listDir: async (dir) => workspace().list(state.activeCwd, dir),
    readFile: async (path) => workspace().read(state.activeCwd, path),
    gitStatus: async () => workspace().gitStatus(state.activeCwd),
    gitDiff: async (path, target) => workspace().gitDiff(state.activeCwd, path, target),
    gitStage: async (paths) => workspace().gitStage(state.activeCwd, paths),
    gitUnstage: async (paths) => workspace().gitUnstage(state.activeCwd, paths),
    gitDiscard: async (paths) => workspace().gitDiscard(state.activeCwd, paths),
    gitCommit: async (message) => workspace().gitCommit(state.activeCwd, message),
    gitFetch: async () => workspace().gitFetch(state.activeCwd),
    gitPull: async () => workspace().gitPull(state.activeCwd),
    gitPush: async () => workspace().gitPush(state.activeCwd),
    gitBranches: async () => workspace().gitBranches(state.activeCwd),
    gitCheckout: async (branch, create) => workspace().gitCheckout(state.activeCwd, branch, create),
    gitLog: async (limit) => workspace().gitLog(state.activeCwd, limit),
    gitCommitFiles: async (hash) => workspace().gitCommitFiles(state.activeCwd, hash),
    watchWorkspace: (listener) => host.workspace?.watch(state.activeCwd, listener) ?? (() => {}),
  };

  const poll = setInterval(() => void refreshChildren(), CHILD_POLL_MS);
  const accountPoll = setInterval(() => void refreshAccount(), ACCOUNT_POLL_MS);
  void refreshAccount();
  const stopAccountWatch = host.watchAccount?.((account) => {
    // Pushed by the host the moment its poll answers; a request still in flight must not overwrite it with an older answer.
    accountRequest++;
    if (closed) return;
    const previous = state.account?.fetchedAt;
    applyAccount(account);
    // The daemon's account poll follows its bootstrap sync, even if the picker is already open.
    if (state.account && !state.account.stale && state.account.fetchedAt !== previous && !hydrating
        && !state.desktopAuto.available && !pendingModeSwitch && !pendingResolve) void refreshDesktopAuto();
  });
  const stopDesktopAutoWatch = host.watchDesktopAuto?.((enabled) => {
    if (closed) return;
    if (!enabled) {
      desktopAutoEnabled = false;
      ++desktopAutoVersion;
      cancelPendingResolve(true);
      set((s) => (
        s.desktopAuto.available || s.desktopAuto.mode !== "manual"
          ? { ...s, desktopAuto: { available: false, mode: "manual" } }
          : s
      ));
      return;
    }
    const becameEnabled = !desktopAutoEnabled;
    desktopAutoEnabled = true;
    if (becameEnabled && transportReady && !hydrating && canWrite()) {
      void refreshDesktopAuto();
    }
  });
  const bootstrap = Promise.all([host.info(), host.children(), host.sessions()]).then(
    ([info, children, workspaces]) => {
      if (closed || navigation) return;
      set((s) => ({ ...s, children, workspaces, workspacesLoaded: true, device: info.device ?? "" }));
      if (opts.incognito) {
        void navigate("");
        return;
      }
      const existing = children.reduce<ChildStatus | undefined>((recent, c) => !c.incognito && (!recent || c.updatedAt >= recent.updatedAt) ? c : recent, undefined);
      const cwd = info.cwd || workspaces[0]?.cwd;
      if (existing) attach(existing);
      else if (cwd) {
        set((s) => ({ ...s, activeCwd: cwd }));
        void navigate(cwd);
      } else set((s) => ({ ...s, connection: "closed" }));
    },
    (e) => {
      if (!closed && !navigation) {
        set((s) => ({ ...s, connection: "closed" }));
        toast(errorMessage(e));
      }
    },
  );

  return {
    getState: () => state,
    subscribe: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    actions,
    raw,
    subscribeFrames: (cb) => {
      frameListeners.add(cb);
      return () => frameListeners.delete(cb);
    },
    suspend: () => {
      if (closed || opts.incognito) return;
      ++navigation;
      cancelPendingResolve(true);
      detach();
      clearRawStorage();
      newSessionStartedAt = undefined;
      set((s) => ({ ...s, connection: "closed", loading: false }));
    },
    resume: async () => {
      if (closed || opts.incognito || opening || state.connection !== "closed" || !state.activeCwd) return;
      if (await navigate(state.activeCwd, state.sessionFile, true)) await attached?.promise;
    },
    close: () => {
      closed = true;
      cancelLocalDialogs();
      clearInterval(poll);
      clearInterval(accountPoll);
      stopAccountWatch?.();
      stopDesktopAutoWatch?.();
      pendingModeSwitch?.settle(false);
      resetRing();
      clearTimeout(toastTimer);
      toastTimer = undefined;
      dropToolUpdates();
      unsubscribeLocale();
      unsubscribeSafeguardLanguage?.();
      detach();
      clearRawStorage();
      frameListeners.clear();
    },
  };
}
