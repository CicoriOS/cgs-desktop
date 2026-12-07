import os from "node:os";
import { constants as FILE } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { runProcess } from "../run-process.mjs";
import { safeSend } from "../safe-send.mjs";
import { pluginError } from "./errors.mjs";
import { inside } from "./files.mjs";
import { importSession } from "./session-import.mjs";

const LIMIT = 4 * 1024 * 1024;

function permitted(plugin, permission) {
  if (!plugin.permissions.includes(permission)) throw new Error(`Plugin permission required: ${permission}`);
}

async function scopedPath(plugin, input) {
  permitted(plugin, "fs:read");
  if (typeof input !== "string" || input.length > 4096 || !path.isAbsolute(input)) throw new Error("Expected an absolute file path");
  const resolved = await fs.realpath(input);
  if (!plugin.fsReadScopes.some((scope) => scope === resolved || inside(scope, resolved))) throw new Error("Plugin read scope exceeded");
  return resolved;
}

async function readFile(plugin, input, options) {
  const target = await scopedPath(plugin, input);
  let offset = 0;
  let length = LIMIT;
  if (options !== undefined) {
    if (!options || typeof options !== "object" || Array.isArray(options) ||
        Object.keys(options).some((key) => key !== "offset" && key !== "length")) throw pluginError("invalid_payload");
    ({ offset = 0, length = LIMIT } = options);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > LIMIT) {
      throw pluginError("invalid_payload");
    }
  }
  const handle = await fs.open(target, FILE.O_RDONLY | (FILE.O_NOFOLLOW ?? 0) | (FILE.O_NONBLOCK ?? 0));
  try {
    if (process.platform === "linux") await scopedPath(plugin, `/proc/self/fd/${handle.fd}`);
    const stat = await handle.stat();
    if (!stat.isFile() || (options === undefined && stat.size > LIMIT)) throw new Error("Plugin file exceeds read limits");
    const size = stat.size;
    const bytes = options === undefined ? size + 1 : Math.min(length, Math.max(0, size - offset));
    if (!bytes) return { base64: "", size, eof: offset >= size };
    const buffer = Buffer.allocUnsafe(bytes);
    let read = 0;
    while (read < bytes) {
      const { bytesRead } = await handle.read(buffer, read, bytes - read, offset + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (options === undefined && read > size) throw new Error("Plugin file changed while reading");
    return { base64: buffer.toString("base64", 0, read), size, eof: read < bytes || offset + read >= size };
  } finally {
    await handle.close();
  }
}

async function fetchAllowed(plugin, fetch, value, options = {}) {
  permitted(plugin, "network");
  if (typeof value !== "string" || value.length > 4096) throw new Error("Invalid plugin URL");
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("Invalid plugin HTTP request");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || !plugin.network.includes(url.hostname)) {
    throw new Error("Plugin network domain was not approved");
  }
  const method = options.method ?? "GET";
  const body = options.body;
  if (!["GET", "POST", "HEAD"].includes(method) || (body !== undefined && (method !== "POST" || typeof body !== "string" || body.length > LIMIT))) {
    throw new Error("Invalid plugin HTTP request");
  }
  if (options.headers !== undefined && (!options.headers || typeof options.headers !== "object" || Array.isArray(options.headers))) {
    throw new Error("Invalid plugin HTTP headers");
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    if (!/^(accept|api-key|authorization|content-type)$/i.test(key) || typeof value !== "string" || value.length > 4096) {
      throw new Error("Plugin HTTP header is not allowed");
    }
    headers.set(key, value);
  }
  const response = await fetch(url.href, { method, headers, body, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(12_000) });
  const chunks = [];
  const reader = response.body?.getReader();
  let bytes = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > LIMIT) throw new Error("Plugin HTTP response too large");
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    }
  }
  return { status: response.status, contentType: response.headers.get("content-type"), base64: Buffer.concat(chunks, bytes).toString("base64") };
}

/** The only Electron capabilities the Bun broker can ask for. A plugin ID comes from the broker, never the capability payload. */
export function createPluginCapabilities({ surfaces, requestHost, resolveBun, runtimeDir, fetch, recentWindow, onSessionsImported }) {
  return async (plugin, method, args) => {
    if (typeof method !== "string" || !Array.isArray(args) || args.length > 4) throw new Error("Invalid plugin capability request");
    if (method.startsWith("windows.")) {
      permitted(plugin, "window:overlay");
      const name = method.slice(8);
      const [target, value] = args;
      if (name === "open") return surfaces.call(plugin.id, name, { ...target, url: target?.page });
      if (typeof target !== "string" || !target) throw new Error("Expected a plugin window ID");
      const payload = name === "resize" ? { width: value?.width, height: value?.height }
        : name === "followMainWindow" ? { enabled: value }
        : name === "send" ? { name: value, data: args[2] }
        : { value };
      return surfaces.call(plugin.id, name, { ...payload, windowId: target });
    }
    switch (method) {
      case "fs.readFile": return readFile(plugin, args[0], args[1]);
      case "fs.readdir": {
        const dir = await fs.opendir(await scopedPath(plugin, args[0]));
        const rows = [];
        for await (const entry of dir) {
          if (rows.length >= 4096) throw new Error("Plugin directory exceeds read limits");
          rows.push({ name: entry.name, kind: entry.isFile() ? "file" : entry.isDirectory() ? "directory" : "other" });
        }
        return rows;
      }
      case "fs.stat": {
        const stat = await fs.stat(await scopedPath(plugin, args[0]));
        return { kind: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other", size: stat.size, modifiedAt: stat.mtimeMs };
      }
      case "fs.sqlite": {
        const [input, sql, params = []] = args;
        const file = await scopedPath(plugin, input);
        if (!(await fs.stat(file)).isFile()) throw new Error("Expected a SQLite database file");
        if (typeof sql !== "string" || sql.length > 8192 || !/^\s*(?:select|with)\b/i.test(sql) || !Array.isArray(params) ||
            params.length > 64 || !params.every((p) => p === null || Number.isFinite(p) || typeof p === "string" && p.length <= 2048)) {
          throw new Error("Expected a bounded SQLite read query");
        }
        for (const suffix of ["-wal", "-shm"]) {
          await scopedPath(plugin, `${file}${suffix}`).catch((error) => {
            if (error.code !== "ENOENT") throw error;
          });
        }
        const bun = resolveBun();
        if (!bun) throw new Error("Bun was not found");
        const result = await runProcess({
          command: bun,
          args: ["--no-env-file", path.join(runtimeDir, "sqlite-query.mjs"), file, sql, JSON.stringify(params)],
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.tmpdir(), TMPDIR: os.tmpdir() },
          timeoutMs: 5_000,
        });
        if (result.code !== 0) throw new Error("Plugin SQLite query failed");
        return JSON.parse(result.stdout);
      }
      case "network.fetch": return fetchAllowed(plugin, fetch, args[0], args[1]);
      case "account.balance": {
        permitted(plugin, "account:balance");
        const { status, body } = await requestHost("/api/account");
        if (status !== 200 || !body || typeof body !== "object") return null;
        // The desktop Host exposes an already-formatted wallet amount, not account identity or raw credentials.
        const shown = typeof body.balance === "string" ? /^(-)?\s*([¥￥$€£])?\s*(-)?([\d,]+(?:\.\d+)?)$/.exec(body.balance.trim()) : null;
        const validSign = shown && !(shown[1] && shown[3]);
        const negative = Boolean(shown?.[1] || shown?.[3]);
        const rawNum = validSign ? Number(shown[4].replaceAll(",", "")) : NaN;
        const balance = Number.isFinite(rawNum) ? (negative ? -rawNum : rawNum) : null;
        return {
          balance,
          level: null,
          currency: validSign && shown[2] ? { "¥": "CNY", "￥": "CNY", "$": "USD", "€": "EUR", "£": "GBP" }[shown[2]] : null,
        };
      }
      case "session.import": {
        const result = await importSession(plugin, args[0]);
        // A slow/unavailable host must not turn a successful write into a timed-out import.
        void Promise.resolve().then(() => requestHost("/api/sessions")).catch(() => {});
        void Promise.resolve().then(onSessionsImported).catch(() => {});
        return result;
      }
      case "session.focus":
      case "session.select":
      case "session.fill": {
        permitted(plugin, "session:control");
        const win = recentWindow();
        if (!win || win.isDestroyed()) throw new Error("No desktop workspace window");
        if (method === "session.fill") {
          if (typeof args[0] !== "string" || args[0].length > 100_000) throw new Error("Invalid draft text");
          if (!safeSend(win.webContents, "cgs:desktop-plugins:session-command", { kind: "fill", text: args[0] })) {
            throw new Error("No desktop workspace window");
          }
        } else if (method === "session.select") {
          const target = args[0];
          if (!target || typeof target.childId !== "string" || !target.childId || target.childId.length > 128) throw new Error("Expected a local child ID");
          if (!safeSend(win.webContents, "cgs:desktop-plugins:session-command", { kind: "select", target: { childId: target.childId } })) {
            throw new Error("No desktop workspace window");
          }
        }
        if (method !== "session.fill") {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
        return null;
      }
      default: throw new Error("Unknown plugin capability");
    }
  };
}
