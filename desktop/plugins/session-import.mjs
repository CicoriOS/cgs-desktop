import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pluginError } from "./errors.mjs";
import { SESSION_IMPORT_BYTES } from "./protocol.mjs";

const IMAGE_LIMIT = 512 * 1024;
const MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const EMPTY_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const TITLE_SLOT_BYTES = 256;

const record = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key));
const optionalText = (value) => value === undefined || typeof value === "string";
const optionalDate = (value) => optionalText(value) || Number.isFinite(value);

function imageData(data) {
  if (typeof data !== "string" || !data || data.length > Math.ceil(IMAGE_LIMIT / 3) * 4 || /[^A-Za-z0-9+/=]/.test(data)) return false;
  const padAt = data.indexOf("=");
  const digits = padAt < 0 ? data.length : padAt;
  const tail = digits % 4;
  if (tail === 1 || Math.floor(digits * 3 / 4) > IMAGE_LIMIT ||
      (padAt >= 0 && (tail === 0 || data.slice(padAt) !== "=".repeat(4 - tail)))) return false;
  const last = BASE64.indexOf(data[digits - 1]);
  return tail === 0 || (last & (tail === 2 ? 15 : 3)) === 0;
}

function validPart(part) {
  switch (part?.type) {
    case "text": return record(part, ["type", "text"]) && typeof part.text === "string";
    case "thinking": return record(part, ["type", "thinking"]) && typeof part.thinking === "string";
    case "image": return record(part, ["type", "mimeType", "data"]) && MIMES.has(part.mimeType) && imageData(part.data);
    default: return false;
  }
}

function validate(payload) {
  if (!record(payload, ["cwd", "title", "createdAt", "updatedAt", "source", "messages"]) ||
      !(payload.cwd === null || optionalText(payload.cwd)) ||
      !optionalText(payload.title) || !optionalText(payload.source) ||
      !optionalDate(payload.createdAt) || !optionalDate(payload.updatedAt) ||
      !Array.isArray(payload.messages) || !payload.messages.length || payload.messages.length > 4000) {
    throw pluginError("session_import_invalid");
  }
  for (const message of payload.messages) {
    if (!record(message, ["role", "content", "timestamp", "model", "provider"]) ||
        (message.role !== "user" && message.role !== "assistant") ||
        !optionalText(message.model) || !optionalText(message.provider) || !optionalDate(message.timestamp)) {
      throw pluginError("session_import_invalid");
    }
    if (typeof message.content === "string") continue;
    if (!Array.isArray(message.content)) throw pluginError("session_import_invalid");
    for (const part of message.content) if (!validPart(part)) throw pluginError("session_import_invalid");
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > SESSION_IMPORT_BYTES) throw pluginError("session_import_invalid");
}

function dateOf(value) {
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date : undefined;
}

async function existingDirectory(cwd) {
  if (!cwd || !path.isAbsolute(cwd) || cwd.includes("\0")) return undefined;
  try {
    if ((await fs.stat(cwd)).isDirectory()) return await fs.realpath(cwd);
  } catch {
    // A missing or inaccessible source workspace is assigned to the migration directory.
  }
}

// Match omp's session-paths.ts: canonical paths, temp first, then home, then the legacy absolute encoding.
async function sessionBucket(cwd, temp, home) {
  const canonical = (root) => fs.realpath(root).catch(() => path.resolve(root));
  const [tempRoot, homeRoot] = await Promise.all([canonical(temp), canonical(home)]);
  const encode = (value) => value.replace(/[/\\:]/g, "-");
  const inRoot = (rel) => !rel.startsWith("..") && !path.isAbsolute(rel);
  const tempRel = path.relative(tempRoot, cwd);
  if (inRoot(tempRel)) return tempRel ? `-tmp-${encode(tempRel)}` : "-tmp";
  const homeRel = path.relative(homeRoot, cwd);
  if (inRoot(homeRel)) return `-${encode(homeRel)}`;
  return `--${encode(cwd.replace(/^[/\\]/, ""))}--`;
}

function firstUserText(messages) {
  for (const { role, content } of messages) {
    if (role !== "user") continue;
    const parts = typeof content === "string" ? [content] : content;
    for (const part of parts) {
      const text = typeof part === "string" ? part : part.type === "text" ? part.text : "";
      if (text.trim()) return text.trim();
    }
  }
  return "";
}

// omp rewrites its first line in place: the slot must include its newline and occupy exactly 256 UTF-8 bytes.
function titleSlot(displayTitle, source, updatedAt) {
  const slot = { type: "title", v: 1, title: "", source, updatedAt, pad: "" };
  const space = TITLE_SLOT_BYTES - Buffer.byteLength(JSON.stringify(slot)) - 1;
  let remaining = space;
  for (const char of displayTitle) {
    remaining -= Buffer.byteLength(JSON.stringify(char)) - 2;
    if (remaining < 0) break;
    slot.title += char;
  }
  slot.title = slot.title.trimEnd();
  slot.pad = " ".repeat(Math.max(0, TITLE_SLOT_BYTES - Buffer.byteLength(JSON.stringify(slot)) - 1));
  return { title: slot.title, line: `${JSON.stringify(slot)}\n` };
}

/** Save an append-only omp v3 session. The renderer never supplies the output path. */
export async function importSession(plugin, payload) {
  if (!plugin.permissions.includes("sessions:import")) throw pluginError("permission_required", { permission: "sessions:import" });
  validate(payload);

  const { messages, source } = payload;
  const created = dateOf(payload.createdAt) ?? dateOf(messages[0].timestamp) ?? new Date();
  const updated = dateOf(payload.updatedAt);
  const timestamp = created.toISOString();
  const sessionId = randomUUID();
  const explicitTitle = payload.title?.trim();
  const titleSource = explicitTitle ? "user" : "auto";
  const title = titleSlot(explicitTitle || firstUserText(messages) || source?.trim() || timestamp, titleSource, (updated ?? created).toISOString());
  try {
    const temp = os.tmpdir();
    const home = os.homedir();
    const originalCwd = await existingDirectory(payload.cwd);
    const rawCwd = originalCwd ?? path.join(temp, "cgs-migrated");
    if (!originalCwd) {
      await fs.mkdir(rawCwd, { recursive: true, mode: 0o700 });
      if (!(await fs.lstat(rawCwd)).isDirectory()) throw pluginError("session_import_failed");
    }
    const cwd = originalCwd ?? await fs.realpath(rawCwd);
    const bucket = await sessionBucket(cwd, temp, home);
    const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(home, process.env.PI_CONFIG_DIR?.trim() || ".cgs", "agent");
    const dir = path.join(agentDir, "sessions", bucket);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(dir)).isDirectory()) throw pluginError("session_import_failed");
    const target = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
    const temporary = path.join(dir, `.import-${sessionId}`);
    const file = await fs.open(temporary, "wx", 0o600);
    try {
      try {
        const header = { type: "session", version: 3, id: sessionId, timestamp, cwd, ...(source && { source }) };
        const lines = [title.line, `${JSON.stringify(header)}\n`];
        let parentId = null;
        for (let i = 0; i < messages.length; i++) {
          const input = messages[i];
          const date = dateOf(input.timestamp) ?? created;
          const id = (i + 1).toString(16).padStart(8, "0");
          const { role } = input;
          const message = { role, content: input.content, timestamp: date.valueOf() };
          if (role === "assistant") {
            if (typeof message.content === "string") message.content = [{ type: "text", text: message.content }];
            // Use omp's `<synthetic>` sentinel so resuming an imported session uses the user's active model instead of failing
            // to restore an unknown or unconfigured external provider/model id; preserve the source model in `importedModel`.
            Object.assign(message, {
              api: "openai-completions", provider: input.provider || "imported", model: "<synthetic>",
              ...(input.model && { importedModel: input.model }),
              usage: EMPTY_USAGE, stopReason: "stop",
            });
          } else if (Array.isArray(message.content) && message.content.some((part) => part.type === "thinking")) {
            // Omp user messages support text and images only; leaving thinking here can be interpreted as an image.
            message.content = message.content.map((part) => part.type === "thinking" ? { type: "text", text: part.thinking } : part);
          }
          lines.push(`${JSON.stringify({ type: "message", id, parentId, timestamp: date.toISOString(), message })}\n`);
          parentId = id;
        }
        await file.writeFile(lines.join(""));
        if (updated) await file.utimes(updated, updated);
      } finally {
        await file.close();
      }
      // Unlike rename, link publishes the complete file without ever replacing another session.
      await fs.link(temporary, target);
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
    return { sessionId, cwd, usedFallbackCwd: !originalCwd, title: title.title, entryCount: messages.length };
  } catch (cause) {
    throw pluginError("session_import_failed", {}, { cause });
  }
}
