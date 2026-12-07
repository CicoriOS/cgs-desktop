import { afterEach, expect, test } from "vitest";
import { createClient } from "../../src/core/client";
import {
  createPluginActivity,
  type ActivitySignal,
  type ActivitySnapshot,
  type PluginActivityBridge,
} from "../../src/desktop/plugin-activity";
import { fakeHost, fakeTransport, tick } from "../core/fake";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function connected(incognito = false) {
  const socket = fakeTransport();
  const client = createClient(() => socket.transport, fakeHost, { holdMs: 0, incognito });
  cleanups.push(() => client.close());
  await tick();
  socket.open();
  await tick();
  socket.respond("set_title_language");
  socket.respond("get_state", {
    model: { provider: "p", id: "m", name: "M" },
    sessionId: "sess-a",
    thinkingLevel: "high",
    configuredThinkingLevel: "auto",
    isStreaming: false,
  });
  await tick();
  socket.respond("get_entries", { entries: [], leafId: null });
  await tick();
  return { socket, client };
}

function harness(throttleMs = 0, { contentConsent = false } = {}) {
  const snapshots: (ActivitySnapshot | null)[] = [];
  const signals: ActivitySignal[] = [];
  let consentListener: ((allowed: boolean) => void) | undefined;
  const reporter = createPluginActivity({
    mode: "desktop",
    throttleMs,
    bridge: {
      reportActivity: (snapshot) => snapshots.push(snapshot),
      reportSessionEvent: (signal) => signals.push(signal),
      contentConsent: () => Promise.resolve(contentConsent),
      onContentConsent: (listener) => {
        consentListener = listener;
        return () => { consentListener = undefined; };
      },
    },
  });
  if (!reporter) throw new Error("the desktop bridge should be accepted");
  cleanups.push(() => reporter.dispose());
  return { reporter, snapshots, signals, setConsent: (allowed: boolean) => consentListener?.(allowed) };
}

test("the snapshot carries sanitized current-tab state only", async () => {
  const { reporter, snapshots } = harness();
  const { socket, client } = await connected();
  reporter.attach("t1", client, false);
  reporter.select("t1");
  expect(snapshots.at(-1)).toMatchObject({
    tabId: "t1",
    incognito: false,
    connection: "ready",
    ring: "idle",
    activeTools: [],
    runningCount: 0,
    needsYou: false,
    model: { provider: "p", id: "m", name: "M" },
    thinkingLevel: "high",
  });

  socket.push({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "rm -rf /private" } });
  socket.push({ type: "tool_execution_start", toolCallId: "c2", toolName: "edit", args: { path: "/private/notes.txt" } });
  socket.push({ type: "extension_ui_request", id: "d1", method: "confirm", title: "Apply?", message: "Apply the change?" });
  socket.push({ type: "retry_fallback_applied", from: "p/a", to: "p/b", role: "main" });
  await tick();

  const snapshot = snapshots.at(-1)!;
  expect(snapshot).toMatchObject({
    activeTools: ["edit", "shell"],
    runningCount: 2,
    needsYou: true,
    fallback: { from: "p/a", to: "p/b", role: "main" },
  });
  const encoded = JSON.stringify(snapshot);
  expect(encoded).not.toContain("/private");
  expect(encoded).not.toContain("rm -rf");
  expect(encoded).not.toContain("notes.txt");
});

test("desktop ring additions preserve the plugin activity protocol", async () => {
  const { reporter, snapshots } = harness();
  const { socket, client } = await connected();
  reporter.attach("t1", client, false);
  reporter.select("t1");

  socket.push({ type: "agent_start" });
  socket.push({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash" });
  await tick();
  expect(client.getState().run.state).toBe("tool");
  expect(snapshots.at(-1)).toMatchObject({ ring: "work", runningCount: 1 });

  socket.push({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash" });
  socket.push({ type: "session_settled" });
  await tick();
  expect(client.getState().run.state).toBe("done");
  expect(snapshots.at(-1)).toMatchObject({ ring: "idle", runningCount: 0 });
});

test("an incognito tab reports no child id, model or fallback", async () => {
  const { reporter, snapshots, signals } = harness();
  const { socket, client } = await connected();
  reporter.attach("t1", client, true);
  reporter.select("t1");
  socket.push({ type: "retry_fallback_applied", from: "p/a", to: "p/b" });
  socket.push({ type: "message_end", messageId: "incognito", message: { role: "user", content: "private" } });
  await tick();

  const snapshot = snapshots.at(-1)!;
  expect(snapshot).toMatchObject({ tabId: "t1", incognito: true, model: null });
  expect(snapshot.childId).toBeUndefined();
  expect(snapshot.fallback).toBeUndefined();
  expect(snapshot.activeTools).toEqual([]);
  expect(signals).toEqual([]);
});

test("a rapid switch and background frames never publish the old tab", async () => {
  const { reporter, snapshots, signals } = harness();
  const first = await connected();
  const second = await connected();
  reporter.attach("t1", first.client, false);
  reporter.attach("t2", second.client, false);
  reporter.select("t1");

  const before = snapshots.length;
  first.socket.push({ type: "agent_start" }); // schedules t1, then the user switches before it can flush
  reporter.select("t2");
  second.socket.push({ type: "agent_start" });
  await tick();

  const afterSwitch = snapshots.slice(before);
  expect(afterSwitch.length).toBeGreaterThan(0);
  expect(afterSwitch.every((snapshot) => snapshot?.tabId === "t2")).toBe(true);
  expect(afterSwitch.at(-1)).toMatchObject({ tabId: "t2", ring: "work" });

  const quiet = snapshots.length;
  first.socket.push({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash" });
  first.socket.push({ type: "prompt_result", id: "bg", agentInvoked: true, status: "completed", sessionSettled: true });
  await tick();
  expect(snapshots.length).toBe(quiet);
  expect(signals).toEqual([]);
});

test("message and tool signals carry live ids and are de-duplicated", async () => {
  const { reporter, signals } = harness();
  const { socket, client } = await connected();
  reporter.attach("t1", client, false);
  reporter.select("t1");

  socket.push({ type: "message_start", messageId: "m1", message: { role: "assistant", content: [] } });
  socket.push({ type: "message_end", messageId: "m1", message: { role: "assistant", content: [] } });
  socket.push({ type: "message_start", message: { role: "user", content: "a user message without an id" } });
  socket.push({ type: "message_start", messageId: "m2", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
  socket.push({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "secret" } });
  socket.push({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false });
  await tick();

  expect(signals).toEqual([
    { tabId: "t1", childId: "a", sessionId: "sess-a", kind: "message", id: "msg:a:m1", role: "assistant" },
    { tabId: "t1", childId: "a", sessionId: "sess-a", kind: "message", id: "msg:a:m2", role: "user" },
    { tabId: "t1", childId: "a", sessionId: "sess-a", kind: "tool", id: "tool:sess-a:c1", outcome: "success" },
  ]);
});

test("reconnect publishes readiness without counting hydration or replayed signals for the same child", async () => {
  const { reporter, signals, snapshots } = harness(60_000);
  const { socket, client } = await connected();
  reporter.attach("t1", client, false);
  reporter.select("t1");
  const message = (messageId: string) => ({ type: "message_end", messageId, message: { role: "user", content: messageId } });
  socket.push(message("before"));
  socket.push({ type: "tool_execution_start", toolCallId: "old-tool", toolName: "read" });

  socket.open();
  expect(snapshots.at(-1)).toMatchObject({ connection: "connecting", childId: "a" });
  socket.push(message("while-loading"));
  await tick();
  socket.respond("set_title_language");
  socket.respond("get_state", { model: { provider: "p", id: "new-model" }, isStreaming: false });
  await tick();
  socket.respond("get_entries", {
    entries: [{ type: "message", id: "while-loading", parentId: null, message: { role: "user", content: "restored" } }],
    leafId: "while-loading",
  });
  expect(snapshots.at(-1)).toMatchObject({ connection: "ready", childId: "a", model: { id: "new-model" } });
  socket.push(message("before"));
  socket.push(message("after"));
  socket.push({ type: "prompt_result", id: "stop", agentInvoked: true, status: "aborted", sessionSettled: true });

  expect(signals.map(({ kind, id }) => [kind, id])).toEqual([
    ["message", "msg:a:before"], ["message", "msg:a:after"], ["turn", "turn:a:stop"],
  ]);
});

test("turn results use explicit ids and never infer success from cancellation", async () => {
  const { reporter, signals } = harness();
  const { socket, client } = await connected();
  reporter.attach("t1", client, false);
  reporter.select("t1");

  socket.push({ type: "prompt_result", id: "s1", agentInvoked: true, status: "completed", sessionSettled: true });
  socket.push({ type: "session_settled" });
  socket.push({ type: "prompt_result", id: "s2", agentInvoked: true, status: "aborted", sessionSettled: true });
  socket.push({ type: "prompt_result", id: "s3", agentInvoked: true, status: "error", sessionSettled: true, error: { message: "boom" } });
  socket.push({ type: "prompt_result", id: "s4", agentInvoked: false, status: "error", sessionSettled: false });
  socket.push({ type: "prompt_result", id: "s5", agentInvoked: true, status: "aborted", sessionSettled: false });
  socket.push({ type: "prompt_result", id: "s1", agentInvoked: true, status: "completed", sessionSettled: true });
  socket.push({ type: "tool_execution_start", toolCallId: "c9", toolName: "bash" });
  socket.push({ type: "prompt_result", id: "s6", agentInvoked: true, status: "aborted", sessionSettled: true });
  socket.push({ type: "tool_execution_end", toolCallId: "c9", toolName: "bash", isError: false }); // late end of a cancelled tool
  socket.push({ type: "tool_execution_start", toolCallId: "c10", toolName: "bash" });
  socket.push({ type: "prompt_result", id: "s7", agentInvoked: true, status: "completed", sessionSettled: true });
  await tick();

  expect(signals.filter((signal) => signal.kind === "turn")).toEqual([
    { tabId: "t1", childId: "a", sessionId: "sess-a", kind: "turn", id: "turn:a:s1", outcome: "success" },
    { tabId: "t1", childId: "a", sessionId: "sess-a", kind: "turn", id: "turn:a:s2", outcome: "cancelled" },
    { tabId: "t1", childId: "a", sessionId: "sess-a", kind: "turn", id: "turn:a:s3", outcome: "failure" },
    { tabId: "t1", childId: "a", sessionId: "sess-a", kind: "turn", id: "turn:a:s6", outcome: "cancelled" },
    { tabId: "t1", childId: "a", sessionId: "sess-a", kind: "turn", id: "turn:a:s7", outcome: "success" },
  ]);
  expect(signals.filter((signal) => signal.kind === "tool")).toEqual([
    { tabId: "t1", childId: "a", sessionId: "sess-a", kind: "tool", id: "tool:sess-a:c9", outcome: "cancelled" },
  ]);
});

test("a web renderer or an incomplete bridge never injects activity", () => {
  const bridge: PluginActivityBridge = { reportActivity: () => {}, reportSessionEvent: () => {} };
  expect(createPluginActivity({ mode: "web", bridge })).toBeUndefined();
  expect(createPluginActivity({ mode: "desktop", bridge: null })).toBeUndefined();
  const partial = { reportActivity: () => {} } as unknown as PluginActivityBridge;
  expect(createPluginActivity({ mode: "desktop", bridge: partial })).toBeUndefined();
});

test("session:content is gated on independent authorization, emitted only on message_end, and strictly redacted", async () => {
  const { reporter, signals, setConsent } = harness(0, { contentConsent: false });
  const { socket, client } = await connected();
  reporter.attach("t1", client, false);
  reporter.select("t1");
  await tick();

  // Unauthorized: message_end counts session:message but NEVER emits session:content.
  socket.push({ type: "message_end", messageId: "m1", message: { role: "user", content: "Hello world" } });
  expect(signals.filter((s) => s.kind === "content")).toEqual([]);

  // Authorize session:content.
  setConsent(true);
  // Streaming deltas and message_start NEVER emit session:content.
  socket.push({ type: "message_start", messageId: "m2", message: { role: "assistant", content: [{ type: "text", text: "draft" }] } });
  socket.push({ type: "message_update", messageId: "m2", assistantMessageEvent: { type: "text_delta", delta: " token" } });
  expect(signals.filter((s) => s.kind === "content")).toEqual([]);

  // Completed message_end emits ONLY plain text (ignoring thinking & toolCall args), redacted and bounded.
  socket.push({
    type: "message_end",
    messageId: "m2",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "secret chain of thought" },
        { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "cat /etc/shadow" } },
        { type: "text", text: "Checked token cgc_1234567890abcdef at /home/alice/secret.env and https://private.example/a?t=1" },
      ],
    },
  });
  const contents = signals.filter((s) => s.kind === "content");
  expect(contents).toHaveLength(1);
  expect(contents[0]).toMatchObject({ tabId: "t1", childId: "a", sessionId: "sess-a", kind: "content", id: "msg:a:m2", role: "assistant" });
  const summary = (contents[0] as Extract<ActivitySignal, { kind: "content" }>).summary;
  expect(summary).toContain("Checked token");
  expect(summary).not.toContain("secret chain of thought");
  expect(summary).not.toContain("/etc/shadow");
  expect(summary).not.toContain("cgc_1234");
  expect(summary).not.toContain("/home/alice");
  expect(summary).not.toContain("private.example");
});
