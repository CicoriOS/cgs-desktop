import { assistantFrom, imagesOf, isReply, noticeFrom, type RawMessage, resultFrom, safeguardFrom, textOf } from "./messages";
import { newTurnId } from "./reducer";
import { isInstantUsageModel } from "./stats";
import type { CompactionMark, ToolCall, Turn } from "./types";

export interface SessionEntry {
  id: string;
  parentId: string | null;
  type: string;
  timestamp?: string;
  message?: RawMessage;
  role?: string;
  model?: string;
  provider?: string;
  /** `custom_message` entries carry their message fields at the top level. */
  customType?: string;
  content?: unknown;
  details?: unknown;
  /** `compaction` entries: what stands for the conversation before them. */
  summary?: string;
  shortSummary?: string;
  tokensBefore?: number;
}

/** A finished conversation as this browser keeps it (the rebuilt view, not the wire entries). */
export interface CachedSession {
  turns: Turn[];
  tools: Record<string, ToolCall>;
  title: string;
}

/** Storage for `CachedSession`s, keyed by the session file's path. Errors are the client's to ignore: a cache never blocks a load. */
export interface HistoryCache {
  load(sessionPath: string): Promise<CachedSession | undefined>;
  save(sessionPath: string, session: CachedSession): Promise<void>;
}

/** The entries on the path from the root to `leafId` (default: the last entry), oldest first. */
export function activeBranch(entries: SessionEntry[], leafId?: string | null): SessionEntry[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const path: SessionEntry[] = [];
  for (let e = byId.get(leafId ?? entries.at(-1)?.id ?? ""); e; e = e.parentId ? byId.get(e.parentId) : undefined) path.push(e);
  return path.reverse();
}

type Item = { id?: string; message: RawMessage } | { id: string; compaction: CompactionMark };

/**
 * Rebuilds turns from a saved transcript: a user message starts a turn, assistant messages and tool results attach to it.
 * `id` is the session entry id when known; it becomes the assistant message id, and a turn takes the id of the entry that
 * started it, so the same turn has the same id however the history was cut into pages. A compaction rides on the turn that
 * follows it (an empty turn of its own when nothing follows).
 */
export function turnsFromMessages(items: Item[]): { turns: Turn[]; tools: Record<string, ToolCall> } {
  const turns: Turn[] = [];
  const tools: Record<string, ToolCall> = {};
  const results: Record<string, RawMessage> = {};
  for (const item of items) if ("message" in item && item.message.role === "toolResult" && item.message.toolCallId) results[item.message.toolCallId] = item.message;

  let n = 0;
  let mark: CompactionMark | undefined;
  const begin = (turn: Turn): Turn => {
    if (mark) turn.compaction = mark;
    mark = undefined;
    turns.push(turn);
    return turn;
  };
  for (const item of items) {
    if ("compaction" in item) {
      mark = item.compaction;
      continue;
    }
    const { id, message: m } = item;
    if (m.role === "user") {
      const images = imagesOf(m.content);
      begin({
        id: id ?? newTurnId(),
        user: { text: textOf(m.content), ...(images.length ? { images } : {}) },
        assistant: [],
        state: "done",
        startedAt: m.timestamp ?? 0,
      });
    } else if (m.role === "assistant") {
      let turn = mark ? undefined : turns.at(-1);
      if (!turn) turn = begin({ id: id ?? newTurnId(), user: { text: "" }, assistant: [], state: "done", startedAt: m.timestamp ?? 0 });
      const { message, calls } = assistantFrom(id ?? `h${n}`, m);
      n++;
      for (const c of calls) {
        const r = results[c.id];
        tools[c.id] = r ? { ...c, result: resultFrom(r), status: r.isError ? "fail" : "ok" } : { ...c, status: "ok" };
      }
      turn.assistant.push(message);
      if (isReply(message)) turn.replyAt ??= m.timestamp ?? turn.startedAt;
      if (m.stopReason === "error") {
        turn.state = "failed";
        turn.errorText = m.errorMessage;
      }
    } else if (m.role === "developer" || m.role === "custom") {
      const entryId = id ?? `h${n}`;
      const sg = safeguardFrom(entryId, m);
      if (sg) {
        let turn = mark ? undefined : turns.at(-1);
        if (!turn) turn = begin({ id: id ?? newTurnId(), user: { text: "" }, assistant: [], state: "done", startedAt: m.timestamp ?? 0 });
        turn.assistant.push({ id: `sg-${sg.id}`, items: [sg] });
        continue;
      }
      const notice = noticeFrom(entryId, m);
      if (!notice) continue;
      let turn = mark ? undefined : turns.at(-1);
      if (!turn) turn = begin({ id: id ?? newTurnId(), user: { text: "" }, assistant: [], state: "done", startedAt: m.timestamp ?? 0 });
      turn.assistant.push({ id: `notice-${notice.id}`, items: [notice] });
    }
  }
  if (mark) begin({ id: mark.id, user: { text: "" }, assistant: [], state: "done", startedAt: 0 });
  return { turns, tools };
}

/** From `get_tree`-style entries: only the active branch, only message entries, with entry ids. */
export function turnsFromEntries(entries: SessionEntry[], leafId?: string | null, instant = false) {
  const items = activeBranch(entries, leafId).flatMap((e): Item[] => {
    if (e.type === "model_change" && (!e.role || e.role === "default")) instant = isInstantUsageModel(e.model, e.provider);
    if (e.type === "message" && e.message?.role === "assistant" && isInstantUsageModel(e.message.model, e.message.provider)) instant = true;
    if (e.type === "compaction") return [{ id: e.id, compaction: { id: e.id, summary: e.summary ?? "", ...(e.shortSummary ? { shortSummary: e.shortSummary } : {}), ...(instant || e.tokensBefore === undefined ? {} : { tokensBefore: e.tokensBefore }) } }];
    if (e.type === "message" && e.message) return [{ id: e.id, message: e.message }];
    // A custom message (a rule injected after a rewind) is stored beside the entry's own fields, not under `message`.
    if (e.type === "custom_message") return [{ id: e.id, message: { role: "custom", customType: e.customType, content: e.content, details: e.details } }];
    return [];
  });
  return turnsFromMessages(items);
}

/** For each turn of the active branch, the entry a fork should end at: its last assistant message, else the user message. */
export function turnTailIds(entries: SessionEntry[], leafId?: string | null): string[] {
  const tails: string[] = [];
  for (const e of activeBranch(entries, leafId)) {
    const role = e.type === "message" ? e.message?.role : undefined;
    if (role === "user") tails.push(e.id);
    else if (role === "assistant" && tails.length) tails[tails.length - 1] = e.id;
  }
  return tails;
}

/**
 * Where a reconnect can pick the conversation up again: the turn the history ended in, and the entry just before it. Asking
 * for the entries after that one returns the last turn whole plus whatever came later, so what live frames drew since the
 * history loaded is replaced by what the session file says. Absent when there is no turn, or the last turn is the first.
 */
export function resumePoint(entries: SessionEntry[], leafId?: string | null): { turnId: string; since: string } | undefined {
  const last = activeBranch(entries, leafId).findLast((e) => e.type === "message" && e.message?.role === "user");
  return last?.parentId ? { turnId: last.id, since: last.parentId } : undefined;
}
