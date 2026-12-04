// Trash safety (ADR 0069 §3): the path is canonicalized inside <agentDir>/sessions, the Host prepares that exact file,
// and the renderer cannot hand main a "validated" marker. No Electron is involved.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { ARCHIVE_CHANNELS, agentSessionsRoot, canonicalSessionPath, registerArchiveIpc, trashSession } from "../../desktop/archive.mjs";

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(path.join(os.tmpdir(), "cgs-archive-"));
  dirs.push(root);
  const agent = path.join(root, "agent");
  const sessions = path.join(agent, "sessions", "project");
  mkdirSync(sessions, { recursive: true });
  const session = path.join(sessions, "chat.jsonl");
  writeFileSync(session, '{"type":"session"}\n');
  const outside = path.join(root, "outside.jsonl");
  writeFileSync(outside, "not a session\n");
  return { root, agent, sessions, session, outside, env: { PI_CODING_AGENT_DIR: agent }, home: root };
}

function fakeHost(answer) {
  const calls = [];
  return {
    calls,
    requestHost: async (route, body) => {
      calls.push({ route, body });
      return typeof answer === "function" ? answer(route, body) : answer;
    },
  };
}

function fakeShell() {
  const trashed = [];
  return { trashed, trashItem: async (file) => void trashed.push(file) };
}

test("the sessions root follows PI_CODING_AGENT_DIR, then PI_CONFIG_DIR/agent", () => {
  expect(agentSessionsRoot({ env: { PI_CODING_AGENT_DIR: "/srv/agent" }, home: "/home/me" })).toBe("/srv/agent/sessions");
  expect(agentSessionsRoot({ env: { PI_CONFIG_DIR: ".cfg" }, home: "/home/me" })).toBe(path.join("/home/me/.cfg/agent/sessions"));
  expect(agentSessionsRoot({ env: {}, home: "/home/me" })).toBe(path.join("/home/me/.cgs/agent/sessions"));
});

test("only a regular .jsonl inside the sessions root has a canonical path", async () => {
  const { session, outside, env, sessions } = workspace();
  await expect(canonicalSessionPath(session, { env, home: os.tmpdir() })).resolves.toBe(realpathSync(session));
  await expect(canonicalSessionPath(outside, { env, home: os.tmpdir() })).rejects.toThrow("invalid_session_path");
  await expect(canonicalSessionPath(path.join(sessions, "missing.jsonl"), { env, home: os.tmpdir() })).rejects.toThrow("session_not_found");
  await expect(canonicalSessionPath(sessions, { env, home: os.tmpdir() })).rejects.toThrow("invalid_session_path");
  writeFileSync(path.join(sessions, "notes.txt"), "x");
  await expect(canonicalSessionPath(path.join(sessions, "notes.txt"), { env, home: os.tmpdir() })).rejects.toThrow("invalid_session_path");
  await expect(canonicalSessionPath("relative.jsonl", { env, home: os.tmpdir() })).rejects.toThrow("invalid_session_path");
  await expect(canonicalSessionPath({ sessionPath: session, validated: true }, { env, home: os.tmpdir() })).rejects.toThrow("invalid_session_path");
  await expect(canonicalSessionPath(session, { env: { PI_CODING_AGENT_DIR: path.join(os.tmpdir(), "missing-agent") }, home: os.tmpdir() })).rejects.toThrow("sessions_root_missing");
});

test("a symlink that leaves the sessions root is refused; one that stays inside resolves to the real file", async () => {
  const { session, outside, env, sessions } = workspace();
  const escaping = path.join(sessions, "escape.jsonl");
  const internal = path.join(sessions, "alias.jsonl");
  try {
    symlinkSync(outside, escaping, "file");
    symlinkSync(session, internal, "file");
  } catch {
    return; // this platform/account cannot create symlinks
  }
  await expect(canonicalSessionPath(escaping, { env, home: os.tmpdir() })).rejects.toThrow("invalid_session_path");
  await expect(canonicalSessionPath(internal, { env, home: os.tmpdir() })).resolves.toBe(realpathSync(session));
});

test("trash calls the Host with the canonical path, then trashes exactly that path", async () => {
  const { session, env, root } = workspace();
  const host = fakeHost((_route, body) => ({ status: 200, body: { sessionPath: body.sessionPath } }));
  const shell = fakeShell();
  const result = await trashSession({ sessionPath: session, requestHost: host.requestHost, shell, env, home: root });
  expect(result).toEqual({ sessionPath: realpathSync(session) });
  expect(host.calls).toEqual([{ route: "/api/sessions/trash-prepare", body: { sessionPath: realpathSync(session) } }]);
  expect(shell.trashed).toEqual([realpathSync(session)]);
  expect(ARCHIVE_CHANNELS.trash).toBe("cgs:sessions:trash");
});

test("a Host refusal (session_busy) stops before shell.trashItem", async () => {
  const { session, env, root } = workspace();
  const host = fakeHost({ status: 409, body: { error: "session_busy" } });
  const shell = fakeShell();
  await expect(trashSession({ sessionPath: session, requestHost: host.requestHost, shell, env, home: root })).rejects.toThrow("session_busy");
  expect(shell.trashed).toEqual([]);
});

test("a Host answer that does not echo the prepared path is refused", async () => {
  const { session, env, root } = workspace();
  const other = path.join(root, "agent", "sessions", "project", "other.jsonl");
  writeFileSync(other, "x");
  const host = fakeHost({ status: 200, body: { sessionPath: other } });
  const shell = fakeShell();
  await expect(trashSession({ sessionPath: session, requestHost: host.requestHost, shell, env, home: root })).rejects.toThrow("session_path_mismatch");
  expect(shell.trashed).toEqual([]);
});

test("an outside path never reaches the Host or the trash", async () => {
  const { outside, env, root } = workspace();
  const host = fakeHost({ status: 200, body: { sessionPath: outside } });
  const shell = fakeShell();
  await expect(trashSession({ sessionPath: outside, requestHost: host.requestHost, shell, env, home: root })).rejects.toThrow("invalid_session_path");
  expect(host.calls).toEqual([]);
  expect(shell.trashed).toEqual([]);
});

test("the IPC handler takes only a path and repeats Host validation on every call", async () => {
  const { session, env, root } = workspace();
  const host = fakeHost((_route, body) => ({ status: 200, body: { sessionPath: body.sessionPath } }));
  const shell = fakeShell();
  const handlers = new Map();
  registerArchiveIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, { requestHost: host.requestHost, shell, env, home: root });
  const trash = handlers.get(ARCHIVE_CHANNELS.trash);
  expect(trash).toBeTypeOf("function");

  const ok = await trash({}, session);
  expect(ok).toEqual({ ok: true, value: { sessionPath: realpathSync(session) } });

  const marker = await trash({}, { sessionPath: session, validated: true, confirmed: true });
  expect(marker.ok).toBe(false);
  expect(marker.error).toBe("invalid_session_path");
  expect(host.calls).toHaveLength(1);
  expect(shell.trashed).toHaveLength(1);

  const again = await trash({}, session);
  expect(again.ok).toBe(true);
  expect(host.calls).toHaveLength(2);
  expect(shell.trashed).toHaveLength(2);
});

test("a missing Host/reply or trash bridge becomes a code the renderer can show", async () => {
  const { session, env, root } = workspace();
  const shell = fakeShell();
  await expect(trashSession({ sessionPath: session, requestHost: undefined, shell, env, home: root })).rejects.toThrow("trash_unavailable");
  await expect(trashSession({ sessionPath: session, requestHost: async () => ({ status: 200, body: {} }), shell, env, home: root })).rejects.toThrow("session_path_mismatch");
  await expect(trashSession({ sessionPath: session, requestHost: async () => undefined, shell, env, home: root })).rejects.toThrow("trash_prepare_failed");
  const handlers = new Map();
  registerArchiveIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, { requestHost: async () => { throw new Error("link_down"); }, shell, env, home: root });
  const result = await handlers.get(ARCHIVE_CHANNELS.trash)({}, session);
  expect(result).toEqual({ ok: false, error: "link_down" });
});
