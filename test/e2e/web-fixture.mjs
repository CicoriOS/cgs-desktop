// Scripted omp RPC peer for test/e2e/web.mjs. The real development bridge (bridge/server.ts) spawns this as its child
// (`cgs --mode rpc-ui` stand-in) and relays its JSONL frames to the built web SPA over the real WebSocket bridge.
//
// It speaks the subset of the rpc-ui protocol the web client uses in the Phase 1 GUI scenario: negotiate_protocol,
// get_state, get_history_page (ADR 0042 pages), get_entries, prompts with streamed assistant messages, a todo tool
// result, subagent lifecycle/progress frames, and `/compact <mode>` with a persisted compaction entry. Sessions are
// written as omp session JSONL under PI_CODING_AGENT_DIR so the bridge's /api/sessions and reload recovery read real files.
//
// Environment (set by the bridge): PI_CODING_AGENT_DIR. Optional: FIXTURE_EVENTS (event log path), FIXTURE_PAGE_TURNS.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const agentDir = process.env.PI_CODING_AGENT_DIR ?? process.env.AGENT_DIR ?? path.join(process.env.HOME ?? "/tmp", ".cgs", "agent");
const cwd = process.cwd();
const eventsFile = process.env.FIXTURE_EVENTS ?? path.join(agentDir, "fixture-events.jsonl");
const PAGE_TURNS = Math.max(1, Number(process.env.FIXTURE_PAGE_TURNS ?? 2));
const sessionFile = path.join(agentDir, "sessions", `-${cwd.replace(/[^\w.-]+/g, "-")}`, "web-phase1.jsonl");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const respond = (id, command, data = {}) => write({ type: "response", id, command, success: true, data });
const respondError = (id, command, error) => write({ type: "response", id, command, success: false, error });
const emit = (frame) => write(frame);
const logEvent = (kind, extra = {}) => {
  try {
    fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
    fs.appendFileSync(eventsFile, `${JSON.stringify({ at: Date.now(), kind, ...extra })}\n`);
  } catch {
    /* the scenario reads this only as evidence */
  }
};
/** Session entries on the current branch, oldest first. */
let entries = [];
let turnCount = 0;
let lastParent = null;
let compaction = null;
let compactionAt = null;
let streaming = false;
let todoPhases = [];
let roster = [];
let subagentStatus = "pending";
let assistantSeq = 0;
let steering = [];

function sessionHeader() {
  return { type: "session", id: "web-phase1-fixture", cwd, version: 3 };
}

function persist() {
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  const lines = [JSON.stringify(sessionHeader()), ...entries.map((entry) => JSON.stringify(entry))];
  fs.writeFileSync(sessionFile, `${lines.join("\n")}\n`);
}

function append(entry) {
  entries.push(entry);
  lastParent = entry.id;
  persist();
  return entry;
}

function pageFor(before) {
  const total = turnCount;
  if (!total) return { entries: [], leafId: null };
  // A compaction with nothing after it is its own newest page; what precedes it is behind the cursor.
  if (!before && compaction && compactionAt === total) {
    return { entries: [compaction], leafId: compaction.id, before: compaction.id, boundary: "compaction" };
  }
  let end = total;
  if (before) {
    if (before === compaction?.id) end = compactionAt;
    else {
      const n = Number(/^u(\d+)$/.exec(before)?.[1]);
      if (!Number.isFinite(n) || n < 1 || n > total) return { entries: [], leafId: null };
      end = n - 1;
    }
  }
  const start = Math.max(0, end - PAGE_TURNS);
  const out = [];
  for (let i = start + 1; i <= end; i++) {
    const user = entries.find((e) => e.id === `u${i}`);
    const assistant = entries.find((e) => e.id === `a${i}`);
    if (user) out.push(user);
    if (assistant) out.push(assistant);
  }
  const beforeCursor = start > 0 ? `u${start + 1}` : undefined;
  return {
    entries: out,
    leafId: out.at(-1)?.id ?? null,
    ...(beforeCursor ? { before: beforeCursor } : {}),
  };
}

function replyFor(prompt) {
  if (prompt.includes("ROUND-TWO")) return "FIXTURE-REPLY-TWO The second round continued across a browser reload.";
  if (prompt.includes("ROUND-ONE")) return "FIXTURE-REPLY-ONE The first round streamed through the real development bridge.";
  const n = Number(/TURN-(\d+)/.exec(prompt)?.[1] ?? turnCount);
  return `FIXTURE-REPLY-${n} Turn ${n} was stored in the session file.`;
}

function emitTodo() {
  todoPhases = [{
    name: "Acceptance",
    tasks: [
      { content: "Launch the fixture", status: "completed" },
      { content: "Stream reply", status: "in_progress" },
    ],
  }];
  emit({ type: "tool_execution_start", toolCallId: "todo-1", toolName: "todo", args: {} });
  emit({
    type: "tool_execution_end",
    toolCallId: "todo-1",
    toolName: "todo",
    isError: false,
    result: { content: [{ type: "text", text: "todo updated" }], details: { phases: todoPhases } },
  });
}

function emitSubagent(status) {
  subagentStatus = status;
  const payload = { id: "sa-1", agent: "scout", description: "Doc sweep", index: 0 };
  if (status === "running") {
    emit({ type: "subagent_lifecycle", payload: { ...payload, status: "started" } });
    emit({
      type: "subagent_progress",
      payload: { ...payload, status, progress: { ...payload, status } },
    });
  } else {
    emit({ type: "subagent_lifecycle", payload: { ...payload, status } });
  }
  roster = [{ ...payload, status }];
}

async function streamAssistant({ messageId, text, chunks, delay, midpoint }) {
  const words = text.split(" ");
  const count = Math.max(1, Math.min(chunks, words.length));
  const startedAt = Date.now();
  emit({ type: "agent_start" });
  emit({
    type: "message_start",
    messageId,
    message: { role: "assistant", content: [], timestamp: startedAt },
  });
  let midpointSent = false;
  for (let i = 1; i <= count; i++) {
    await sleep(delay);
    const partial = words.slice(0, Math.ceil((words.length * i) / count)).join(" ");
    emit({
      type: "message_update",
      messageId,
      assistantMessageEvent: { type: i === count ? "text_end" : "text_delta", partial: { role: "assistant", content: [{ type: "text", text: partial }], timestamp: startedAt } },
      message: { role: "assistant", content: [{ type: "text", text: partial }], timestamp: startedAt },
    });
    if (midpoint && !midpointSent && i >= Math.ceil(count * 0.55)) {
      midpointSent = true;
      await midpoint();
    }
  }
  return text;
}

async function runPrompt(prompt) {
  turnCount++;
  const user = append({
    id: `u${turnCount}`,
    parentId: lastParent,
    type: "message",
    timestamp: new Date().toISOString(),
    message: { role: "user", content: prompt },
  });
  logEvent("prompt", { n: turnCount, prompt });
  return user;
}

async function finishTurn(prompt) {
  const text = replyFor(prompt);
  const userId = `u${turnCount}`;
  const assistantId = `a${turnCount}`;
  const assistantMessageId = `m${++assistantSeq}`;
  streaming = true;
  const midpoint = prompt.includes("ROUND-TWO")
    ? async () => {
        emit({
          type: "message_start",
          messageId: `m${++assistantSeq}-tools`,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Updating the task list." }, { type: "toolCall", id: "todo-1", name: "todo", arguments: {} }],
            timestamp: Date.now(),
          },
        });
        emit({
          type: "message_end",
          messageId: `m${assistantSeq}-tools`,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Updating the task list." }, { type: "toolCall", id: "todo-1", name: "todo", arguments: {} }],
            timestamp: Date.now(),
          },
        });
        emitTodo();
        emitSubagent("running");
        logEvent("todo", { phases: todoPhases });
        logEvent("subagent", { status: "running" });
      }
    : undefined;
  await streamAssistant({
    messageId: assistantMessageId,
    text,
    chunks: prompt.includes("ROUND-TWO") ? 16 : prompt.includes("ROUND-ONE") ? 8 : 4,
    delay: prompt.includes("ROUND-TWO") ? 160 : prompt.includes("ROUND-ONE") ? 120 : 60,
    midpoint,
  });
  append({
    id: assistantId,
    parentId: userId,
    type: "message",
    timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "text", text }], stopReason: "endTurn", timestamp: Date.now() },
  });
  emit({
    type: "message_end",
    messageId: assistantMessageId,
    message: { role: "assistant", content: [{ type: "text", text }], stopReason: "endTurn", timestamp: Date.now() },
  });
  streaming = false;
  emit({ type: "agent_end" });
  emit({ type: "prompt_result", status: "completed" });
  emit({ type: "session_settled" });
  logEvent("turn_done", { n: turnCount, text });
  // Late safety: if the browser reloaded while the streamed frames were dropped as hydration noise, these frames still
  // reach the reattached page before it settles.
  if (prompt.includes("ROUND-TWO")) {
    emitTodo();
    emitSubagent("running");
    setTimeout(() => {
      if (subagentStatus === "running") {
        emitSubagent("completed");
        logEvent("subagent", { status: "completed" });
      }
    }, 3000).unref?.();
  }
}

function compact(mode) {
  const summary = "Fixture summary: the first round, the reloaded second round and the stored turns were compacted.";
  compaction = {
    id: `c${(Number(compaction?.id.slice(1)) || 0) + 1}`,
    parentId: lastParent,
    type: "compaction",
    summary,
    shortSummary: "Fixture summary",
    tokensBefore: 90000,
    timestamp: new Date().toISOString(),
  };
  entries.push(compaction);
  lastParent = compaction.id;
  compactionAt = turnCount;
  persist();
  emit({ type: "manual_compaction_start", mode });
  emit({ type: "command_output", text: "Compaction complete. Tokens: 90000 -> 12000 (saved 78000)." });
  emit({ type: "manual_compaction_end", aborted: false });
  logEvent("compact", { mode, entries: entries.length });
}

function onCommand(frame) {
  const { id, type } = frame;
  switch (type) {
    case "negotiate_protocol":
      respond(id, type, { protocolVersion: 2 });
      return;
    case "get_state":
      respond(id, type, {
        model: { provider: "fixture", id: "fixture-model", name: "Fixture Model" },
        thinkingLevel: "high",
        configuredThinkingLevel: "auto",
        sessionFile,
        isStreaming: streaming,
        isSettled: !streaming,
        todoPhases,
      });
      return;
    case "get_history_page": {
      const page = pageFor(typeof frame.before === "string" ? frame.before : undefined);
      logEvent("page", { before: frame.before ?? null, count: page.entries.length, cursor: page.before ?? null, boundary: page.boundary ?? null });
      respond(id, type, page);
      return;
    }
    case "get_entries":
      respond(id, type, { entries, leafId: entries.at(-1)?.id ?? null });
      return;
    case "get_messages":
      respond(id, type, { messages: entries.flatMap((entry) => (entry.message ? [entry.message] : [])) });
      return;
    case "get_subagents":
      respond(id, type, { subagents: roster });
      return;
    case "get_subagent_messages":
      respond(id, type, { messages: [] });
      return;
    case "get_session_stats":
      respond(id, type, {
        totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        requests: 0,
        models: [],
      });
      return;
    case "prompt": {
      const message = typeof frame.message === "string" ? frame.message : "";
      const compactMatch = /^\/compact\s+(\S+)/.exec(message.trim());
      respond(id, type, { agentInvoked: true });
      if (message === "STEER-CONTROLS hold the run") {
        void runPrompt(message);
        streaming = true;
        emit({ type: "agent_start" });
        return;
      }
      if (compactMatch) {
        compact(compactMatch[1]);
        return;
      }
      void (async () => {
        await runPrompt(message);
        await finishTurn(message);
      })();
      return;
    }
    case "steer":
      steering.push(frame.message);
      logEvent("steer", { message: frame.message });
      respond(id, type, {});
      emit({ type: "queue_update", steering, followUp: [] });
      return;
    case "abort_and_deliver_queue":
      logEvent("deliver_queue", { steering });
      respond(id, type, { aborted: steering.length > 0 });
      steering = [];
      emit({ type: "queue_update", steering, followUp: [] });
      return;
    case "follow_up":
      respond(id, type, {});
      return;
    case "set_subagent_subscription":
    case "set_title_language":
    case "set_model":
    case "set_thinking_level":
    case "set_session_name":
    case "remove_queued_message":
    case "abort":
    case "btw_cancel":
      respond(id, type, {});
      return;
    default:
      respondError(id, type, `fixture does not implement ${type}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof frame?.type !== "string") return;
  try {
    onCommand(frame);
  } catch (error) {
    if (frame.id) respondError(frame.id, frame.type, error instanceof Error ? error.message : String(error));
  }
});

logEvent("started", { cwd, sessionFile, pageTurns: PAGE_TURNS });
