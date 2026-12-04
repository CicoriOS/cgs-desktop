// Session files moved to the OS trash (ADR 0069 §3), Electron main half. The renderer only names a session path; this
// module canonicalizes it, asks the Host itself to prepare that exact canonical file, and only then calls
// `shell.trashItem`. A renderer-supplied "validated"/"confirmed" marker is never trusted or even read: the IPC handler's
// only input is the path string, and every call repeats both checks. No Electron import here, so the rules are
// unit-testable with fake `ipcMain`/`shell`/`requestHost` objects.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { configRoot } from "./toolchain/manifest.mjs";

/** Channel mirrored by desktop/preload.cjs (`cgsDesktop.archive.trash`). */
export const ARCHIVE_CHANNELS = { trash: "cgs:sessions:trash" };

const HOST_PREPARE = "/api/sessions/trash-prepare";
const SESSION_EXTENSION = ".jsonl";

/** `<agentDir>/sessions`, the only directory a session file may be trashed from. */
export function agentSessionsRoot({ env = process.env, home = os.homedir() } = {}) {
  const explicit = env.PI_CODING_AGENT_DIR?.trim() || env.AGENT_DIR?.trim();
  const agentDir = explicit ? path.resolve(explicit) : path.join(configRoot({ env, home }), "agent");
  return path.join(agentDir, "sessions");
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative.length > 0 && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function samePath(a, b) {
  return path.relative(a, b) === "";
}

function fileIdentity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

async function resolveFile(sessionPath, root) {
  if (typeof sessionPath !== "string" || !sessionPath || sessionPath.includes("\0") || !path.isAbsolute(sessionPath)) {
    throw new Error("invalid_session_path");
  }
  let canonical;
  try {
    canonical = await fs.realpath(sessionPath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw new Error("session_not_found");
    throw new Error("invalid_session_path");
  }
  if (!inside(root, canonical)) throw new Error("invalid_session_path");
  if (!canonical.toLowerCase().endsWith(SESSION_EXTENSION)) throw new Error("invalid_session_path");
  let stat;
  try {
    stat = await fs.stat(canonical);
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error("session_not_found");
    throw new Error("invalid_session_path");
  }
  if (!stat.isFile()) throw new Error("invalid_session_path");
  return { path: canonical, identity: fileIdentity(stat) };
}

/**
 * The canonical session file for a renderer path, after checking that it is a regular `.jsonl` reachable from
 * `<agentDir>/sessions` through no symlink that leaves it. Exported for the handler and the tests.
 */
export async function canonicalSessionPath(sessionPath, { env = process.env, home = os.homedir() } = {}) {
  let root;
  try {
    root = await fs.realpath(agentSessionsRoot({ env, home }));
  } catch {
    throw new Error("sessions_root_missing");
  }
  const { path: canonical } = await resolveFile(sessionPath, root);
  return canonical;
}

function hostError(reply) {
  if (!reply || typeof reply.status !== "number") return new Error("trash_prepare_failed");
  if (reply.status < 400) return undefined;
  const body = reply.body;
  const code = typeof body === "object" && body !== null && typeof body.error === "string" ? body.error : undefined;
  return new Error(code ?? `trash_prepare_failed`);
}

/**
 * Validates `sessionPath` locally, has the Host prepare that canonical file, verifies the Host echoed the same path,
 * checks the file did not change identity meanwhile, and moves it to the OS trash. Resolves `{ sessionPath }` with the
 * canonical path; every failure is an `Error(code)`.
 */
export async function trashSession({ sessionPath, requestHost, shell, env = process.env, home = os.homedir() } = {}) {
  if (typeof requestHost !== "function" || typeof shell?.trashItem !== "function") throw new Error("trash_unavailable");
  let root;
  try {
    root = await fs.realpath(agentSessionsRoot({ env, home }));
  } catch {
    throw new Error("sessions_root_missing");
  }
  const before = await resolveFile(sessionPath, root);
  let reply;
  try {
    reply = await requestHost(HOST_PREPARE, { sessionPath: before.path });
  } catch (error) {
    throw error instanceof Error ? error : new Error("trash_prepare_failed");
  }
  const refusal = hostError(reply);
  if (refusal) throw refusal;
  const prepared = reply?.body?.sessionPath;
  if (typeof prepared !== "string" || !path.isAbsolute(prepared) || !samePath(path.resolve(prepared), before.path)) {
    throw new Error("session_path_mismatch");
  }
  // Between the Host's answer and the trash call the name could be replaced; require the same file identity, then trash
  // the canonical path, never the renderer's string.
  const after = await resolveFile(before.path, root);
  if (after.path !== before.path || after.identity !== before.identity) throw new Error("session_path_mismatch");
  await shell.trashItem(after.path);
  return { sessionPath: after.path };
}

/**
 * `ipcMain.handle(cgs:sessions:trash, ...)` with the `{ ok, value } | { ok, error }` envelope the preload unwraps.
 * The handler takes only the session path; `shell`/`requestHost` come from main.mjs.
 */
export function registerArchiveIpc(ipcMain, options = {}) {
  ipcMain.handle(ARCHIVE_CHANNELS.trash, async (_event, sessionPath) => {
    try {
      return { ok: true, value: await trashSession({ ...options, sessionPath }) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
