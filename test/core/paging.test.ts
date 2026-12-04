// ADR 0042 in the client: the newest page first, older pages on request, the compaction boundary, and a reconnect that asks
// only for what came after the turn it can resume at. The peer here knows `get_history_page` (fakeTransport({ pages: true })).
import { afterEach, expect, test } from "vitest";
import { createClient } from "../../src/core/client";
import { fakeHost, type FakeTransport, fakeTransport, tick } from "./fake";

const clients = new Set<{ close(): void }>();
afterEach(() => { for (const c of clients) c.close(); clients.clear(); });

const user = (id: string, parentId: string | null, text: string) => ({ id, parentId, type: "message", message: { role: "user", content: text } });
const reply = (id: string, parentId: string, text: string) => ({ id, parentId, type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
const compaction = (id: string, parentId: string) => ({ id, parentId, type: "compaction", summary: "everything so far", shortSummary: "so far", tokensBefore: 90_000, firstKeptEntryId: parentId });

/** Turns `u1 a1 u2 a2 ...` chained, numbered from `from`; `parent` is the entry the first user message hangs on. */
function turns(from: number, to: number, parent: string | null = null) {
  const out = [];
  let last = parent;
  for (let n = from; n <= to; n++) {
    out.push(user(`u${n}`, last, `question ${n}`), reply(`a${n}`, `u${n}`, `answer ${n}`));
    last = `a${n}`;
  }
  return out;
}

async function opened(pages = true) {
  const t = fakeTransport({ pages });
  const c = createClient(() => t.transport, fakeHost, { holdMs: 0 });
  clients.add(c);
  await tick();
  t.open();
  await tick();
  t.respond("set_title_language");
  t.respond("get_state", { sessionFile: "/s.jsonl", isStreaming: false });
  await tick();
  return { t, c };
}
const sentOf = (t: FakeTransport, type: string) => t.sent.filter((f) => f.type === type);

test("opening a conversation asks for its newest page, not the whole of it", async () => {
  const { t, c } = await opened();
  expect(sentOf(t, "get_entries")).toHaveLength(0);
  expect(sentOf(t, "get_history_page")).toMatchObject([{ bridgeSnapshot: true }]);
  expect(sentOf(t, "get_history_page")[0]).not.toHaveProperty("before");
  t.respond("get_history_page", { entries: turns(4, 5, "a3"), leafId: "a5", before: "u4" });
  await tick();
  expect(c.getState().turns.map((x) => [x.id, x.user.text])).toEqual([["u4", "question 4"], ["u5", "question 5"]]);
  expect(c.getState()).toMatchObject({ loading: false, connection: "ready", history: { before: "u4", folded: false, status: "idle" } });
});

test("a device that does not know the command sends the whole conversation, with no older pages to ask for", async () => {
  const { t, c } = await opened(false);
  await tick();
  expect(sentOf(t, "get_history_page")).toHaveLength(1);
  t.respond("get_entries", { entries: turns(1, 3), leafId: "a3" });
  await tick();
  expect(c.getState().turns).toHaveLength(3);
  expect(c.getState().history).toEqual({ folded: false, status: "idle" });
  await c.actions.loadOlder();
  expect(sentOf(t, "get_history_page")).toHaveLength(1); // nothing to load: no further request
});

test("older turns arrive in front of the loaded ones, which keep their ids, and the last page ends the paging", async () => {
  const { t, c } = await opened();
  t.respond("get_history_page", { entries: turns(4, 5, "a3"), leafId: "a5", before: "u4" });
  await tick();
  const newest = c.getState().turns;
  const loading = c.actions.loadOlder();
  await tick();
  expect(c.getState().history.status).toBe("loading");
  expect(sentOf(t, "get_history_page").at(-1)).toMatchObject({ before: "u4" });
  t.respond("get_history_page", { entries: turns(2, 3, "a1"), leafId: "a3", before: "u2" });
  await loading;
  expect(c.getState().turns.map((x) => x.id)).toEqual(["u2", "u3", "u4", "u5"]);
  expect(c.getState().turns.slice(2)).toEqual(newest);
  expect(c.getState().history).toEqual({ before: "u2", folded: false, status: "idle" });

  const last = c.actions.loadOlder();
  await tick();
  t.respond("get_history_page", { entries: turns(1, 1), leafId: "a1" });
  await last;
  expect(c.getState().turns.map((x) => x.id)).toEqual(["u1", "u2", "u3", "u4", "u5"]);
  expect(c.getState().history).toEqual({ folded: false, status: "idle" });
  expect(c.getState().title).toBe("question 1"); // the first turn is on screen now
});

test("loading older task results keeps the dock's live and restarted subagents", async () => {
  const { t, c } = await opened();
  t.respond("get_history_page", { entries: turns(2, 2, "r1"), leafId: "a2", before: "u2" });
  await tick();
  const loading = c.actions.loadOlder();
  for (const id of ["Reused", "Active"]) {
    t.push({ type: "subagent_lifecycle", payload: { id, agent: "scout", status: "started", description: `Now: ${id}` } });
  }
  t.respond("get_history_page", {
    entries: [
      user("u1", null, "previous task"),
      { id: "a1", parentId: "u1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "task1", name: "task", arguments: {} }] } },
      {
        id: "r1", parentId: "a1", type: "message",
        message: {
          role: "toolResult", toolCallId: "task1", content: [], isError: false,
          details: { results: ["Historic", "Reused"].map((id) => ({ id, agent: "scout", exitCode: 0, description: `Old: ${id}` })) },
        },
      },
    ], leafId: "r1",
  });
  await loading;
  expect(c.getState().subagents.map(({ id, status, description }) => [id, status, description])).toEqual([
    ["Historic", "completed", "Old: Historic"],
    ["Reused", "running", "Now: Reused"],
    ["Active", "running", "Now: Active"],
  ]);
});

test("a failed older page can be retried and does not touch the turns on screen", async () => {
  const { t, c } = await opened();
  t.respond("get_history_page", { entries: turns(4, 5, "a3"), leafId: "a5", before: "u4" });
  await tick();
  const first = c.actions.loadOlder();
  await tick();
  t.fail("get_history_page", "timed out");
  await first;
  expect(c.getState().history).toEqual({ before: "u4", folded: false, status: "failed" });
  expect(c.getState().turns).toHaveLength(2);
  expect(c.getState().toast).toBeUndefined();
  const retry = c.actions.loadOlder();
  await tick();
  t.respond("get_history_page", { entries: turns(3, 3, "a2"), leafId: "a3" });
  await retry;
  expect(c.getState().turns.map((x) => x.id)).toEqual(["u3", "u4", "u5"]);
});

test("a cursor the device no longer knows starts again from the newest page", async () => {
  const { t, c } = await opened();
  t.respond("get_history_page", { entries: turns(4, 5, "a3"), leafId: "a5", before: "u4" });
  await tick();
  const loading = c.actions.loadOlder();
  await tick();
  t.fail("get_history_page", "stale_cursor", "stale_cursor");
  await tick();
  t.respond("get_state", { sessionFile: "/s.jsonl", isStreaming: false });
  await tick();
  expect(sentOf(t, "get_history_page").at(-1)).not.toHaveProperty("before");
  t.respond("get_history_page", { entries: turns(6, 6, "a5"), leafId: "a6" });
  await loading;
  await tick();
  expect(c.getState().turns.map((x) => x.id)).toEqual(["u6"]);
  expect(c.getState().history).toEqual({ folded: false, status: "idle" });
});

test("a page that starts at a compaction shows its summary and keeps what is behind it closed until asked", async () => {
  const { t, c } = await opened();
  t.respond("get_history_page", { entries: [compaction("c1", "a2"), ...turns(3, 3, "c1")], leafId: "a3", before: "c1", boundary: "compaction" });
  await tick();
  const turnsNow = c.getState().turns;
  expect(turnsNow.map((x) => x.id)).toEqual(["u3"]);
  expect(turnsNow[0]!.compaction).toEqual({ id: "c1", summary: "everything so far", shortSummary: "so far", tokensBefore: 90_000 });
  expect(c.getState().history).toEqual({ before: "c1", folded: true, status: "idle" });

  const opening = c.actions.loadOlder();
  await tick();
  expect(sentOf(t, "get_history_page").at(-1)).toMatchObject({ before: "c1" });
  t.respond("get_history_page", { entries: turns(1, 2), leafId: "a2" });
  await opening;
  expect(c.getState().turns.map((x) => x.id)).toEqual(["u1", "u2", "u3"]);
  expect(c.getState().turns[2]!.compaction?.id).toBe("c1");
  expect(c.getState().history).toEqual({ folded: false, status: "idle" });
});

test("a compaction with nothing after it is a turn of its own, and a whole history shows it where it happened", async () => {
  const { t, c } = await opened(false);
  await tick();
  t.respond("get_entries", { entries: [...turns(1, 2), compaction("c1", "a2"), ...turns(3, 3, "c1"), compaction("c2", "a3")], leafId: "c2" });
  await tick();
  const shown = c.getState().turns;
  expect(shown.map((x) => [x.id, x.user.text, x.compaction?.id])).toEqual([
    ["u1", "question 1", undefined],
    ["u2", "question 2", undefined],
    ["u3", "question 3", "c1"],
    ["c2", "", "c2"],
  ]);
});

test("a reconnect asks for the entries after the last turn's parent and puts them in place of that turn", async () => {
  const { t, c } = await opened();
  const call = { type: "toolCall", id: "call", name: "bash", arguments: { command: "ls" } };
  const firstRead = [...turns(4, 4, "a3"), user("u5", "a4", "question 5"), { id: "a5", parentId: "u5", type: "message", message: { role: "assistant", content: [call] } }];
  t.respond("get_history_page", { entries: firstRead, leafId: "a5", before: "u4" });
  await tick();
  const before = c.getState();
  expect(before.tools.call?.result).toBeUndefined();

  t.open(); // the link came back
  await tick();
  t.respond("get_state", { sessionFile: "/s.jsonl", isStreaming: false });
  await tick();
  expect(sentOf(t, "get_history_page")).toHaveLength(1); // not asked again
  expect(sentOf(t, "get_entries")).toMatchObject([{ since: "a4", bridgeSnapshot: true }]);
  const missed = [
    user("u5", "a4", "question 5"),
    { id: "a5", parentId: "u5", type: "message", message: { role: "assistant", content: [call] } },
    { id: "r5", parentId: "a5", type: "message", message: { role: "toolResult", toolCallId: "call", content: [{ type: "text", text: "files" }] } },
    reply("a5b", "r5", "done"),
    user("u6", "a5b", "question 6"),
    reply("a6", "u6", "answer 6"),
  ];
  t.respond("get_entries", { entries: missed, leafId: "a6" });
  await tick();
  const after = c.getState();
  expect(after.turns.map((x) => x.id)).toEqual(["u4", "u5", "u6"]);
  expect(after.turns[0]).toBe(before.turns[0]); // the older turn is untouched
  expect(after.tools.call?.result).toBeDefined();
  expect(after.history).toEqual({ before: "u4", folded: false, status: "idle" });
  expect(after.loading).toBe(false);
});

test("when the conversation moved on while the link was down the newest page replaces the turns on screen", async () => {
  const { t, c } = await opened();
  t.respond("get_history_page", { entries: turns(4, 5, "a3"), leafId: "a5", before: "u4" });
  await tick();
  for (const rejected of ["unknown_since", "branch"]) {
    t.open();
    await tick();
    t.respond("get_state", { sessionFile: "/s.jsonl", isStreaming: false });
    await tick();
    if (rejected === "unknown_since") t.fail("get_entries", "Unknown entries cursor: a4", "unknown_since");
    // A different branch: the entries after the cursor do not start at the turn the page ended in.
    else t.respond("get_entries", { entries: [user("x9", "a4", "another question"), reply("y9", "x9", "another answer")], leafId: "y9" });
    await tick();
    expect(sentOf(t, "get_history_page").length).toBeGreaterThan(rejected === "unknown_since" ? 1 : 2);
    t.respond("get_history_page", { entries: turns(4, 5, "a3"), leafId: "a5", before: "u4" });
    await tick();
    expect(c.getState().turns.map((x) => x.id)).toEqual(["u4", "u5"]);
  }
});

test("forking a turn finds it from the end of the conversation, whatever part of it is on screen", async () => {
  const { t, c } = await opened();
  t.respond("get_history_page", { entries: turns(4, 5, "a3"), leafId: "a5", before: "u4" });
  await tick();
  const forking = c.actions.fork(0); // the oldest turn on screen is the fourth of five
  await tick();
  expect(sentOf(t, "get_entries")).toHaveLength(1);
  t.respond("get_entries", { entries: turns(1, 5), leafId: "a5" });
  await tick();
  expect(sentOf(t, "fork")).toMatchObject([{ entryId: "a4" }]);
  t.respond("fork", { cancelled: true });
  await forking;
});
