import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { APP_URL } from "./app-protocol.mjs";
import { resolveBun, resolveCgs, resolveCgsLauncher, sidecarLogFile, sidecarModuleFor } from "./platform.mjs";

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_AGE_MS = 15 * 60_000;
const WORKER_CODE = "const { runReportWorker } = await import(process.argv.at(-1)); await runReportWorker(); process.exit(0);";

function windowFor(event, BrowserWindow, expected) {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) throw new Error("report_unavailable");
  const actual = new URL(frame.url);
  if (actual.protocol !== expected.protocol || actual.host !== expected.host || actual.pathname !== expected.pathname) {
    throw new Error("report_unavailable");
  }
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) throw new Error("report_unavailable");
  return win;
}

async function startWorker({ cgs, env = process.env } = {}) {
  const bun = resolveBun({ env, exeOnly: process.platform === "win32" });
  const cli = cgs ?? resolveCgs({ env });
  if (!bun || !cli) throw new Error("report_unavailable");
  const launch = resolveCgsLauncher(cli, { env });
  const sidecar = launch.module ?? sidecarModuleFor(cli);
  const entry = path.resolve(path.dirname(sidecar), "../../../../plugin/omp-extension/index.ts");
  if (!(await fs.stat(entry).catch(() => null))?.isFile()) throw new Error("report_unavailable");
  const child = spawn(bun, ["-e", WORKER_CODE, "--", pathToFileURL(entry).href], {
    env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  let pending;
  let closed = false;
  function settle(value, error) {
    if (!pending) return;
    const { resolve, reject, timer } = pending;
    pending = undefined;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve(value);
  }
  function close() {
    if (closed) return;
    closed = true;
    settle(undefined, new Error("report_unavailable"));
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
  child.on("error", close);
  child.stdin.on("error", close);
  lines.on("close", close);
  lines.on("line", (line) => {
    try {
      const reply = JSON.parse(line);
      if (reply.ok === true) settle(reply.value);
      else settle(undefined, new Error(reply.error));
    } catch {
      close();
    }
  });
  return {
    close,
    call(value, timeout) {
      if (closed) throw new Error("report_unavailable");
      if (pending) throw new Error("report_busy");
      return new Promise((resolve, reject) => {
        const timer = setTimeout(close, timeout);
        pending = { resolve, reject, timer };
        child.stdin.write(`${JSON.stringify(value)}\n`);
      });
    },
  };
}

function preparePayload(payload, app) {
  const identifier = (value) => typeof value === "string" && /^[\w-]{1,128}$/.test(value) ? value : undefined;
  const sessionId = identifier(payload?.sessionId);
  const sessionPath = payload?.sessionPath;
  if ((payload?.sessionId !== undefined && !sessionId) ||
      (sessionPath !== undefined && (typeof sessionPath !== "string" || sessionPath.length > 4096 || !path.isAbsolute(sessionPath) || sessionPath.includes("\0")))) {
    throw new Error("report_invalid_session");
  }
  const context = payload?.context;
  const code = identifier(context?.error_code);
  return {
    sessionId, sessionPath,
    sidecarLog: app ? sidecarLogFile(app) : undefined,
    desktopVersion: app?.getVersion(),
    ...(code ? { context: {
      error_code: code,
      connection_id: identifier(context.connection_id),
      generation: Number.isSafeInteger(context.generation) ? context.generation : undefined,
      request_id: identifier(context.request_id),
      session_id: identifier(context.session_id),
    } } : {}),
  };
}

/** Report archives stay in the synchronized CLI worker; the renderer can only review a sender-bound manifest. */
export function registerReportIpc({ ipcMain, BrowserWindow, app, pageUrl = APP_URL, getRuntime = () => undefined }) {
  const expected = new URL(pageUrl);
  const prepared = new WeakMap();
  const handle = (action, handler) => ipcMain.handle(`cgs:report:${action}`, async (event, payload) => {
    try {
      const win = windowFor(event, BrowserWindow, expected);
      return { ok: true, value: await handler(event.sender, payload, win) };
    } catch (error) {
      const code = error instanceof Error && /^report_[a-z_]+$/.test(error.message) ? error.message : "report_unavailable";
      return { ok: false, error: code };
    }
  });

  handle("capture-screenshot", async (_sender, _payload, win) => {
    const bytes = (await win.capturePage()).toPNG();
    if (!bytes.length) throw new Error("report_invalid_screenshot");
    if (bytes.length > MAX_BYTES) throw new Error("report_too_large");
    return { dataUrl: `data:image/png;base64,${bytes.toString("base64")}`, sizeBytes: bytes.length };
  });
  handle("prepare", async (sender, payload) => {
    const request = preparePayload(payload, app);
    const current = prepared.get(sender);
    if (current?.submitting) throw new Error("report_busy");
    current?.close();
    const id = randomUUID();
    const record = {
      id,
      bytes: 0,
      submitting: false,
      worker: undefined,
      closed: false,
      close() {
        record.closed = true;
        clearTimeout(timer);
        record.worker?.close();
        sender.removeListener("destroyed", record.close);
        if (prepared.get(sender) === record) prepared.delete(sender);
      },
    };
    let timer = setTimeout(record.close, MAX_AGE_MS);
    record.beginSubmission = () => clearTimeout(timer);
    record.endSubmission = () => {
      if (!record.closed) timer = setTimeout(record.close, MAX_AGE_MS);
    };
    sender.once("destroyed", record.close);
    prepared.set(sender, record);
    try {
      const worker = await startWorker(getRuntime());
      if (record.closed) {
        worker.close();
        throw new Error("report_unavailable");
      }
      record.worker = worker;
      const manifest = await worker.call(request, 30_000);
      record.bytes = manifest.sizeBytes;
      return { id, ...manifest };
    } catch (error) {
      record.close();
      throw error;
    }
  });
  handle("submit", async (sender, payload) => {
    const record = prepared.get(sender);
    if (!record?.worker || record.id !== payload?.id) throw new Error("report_unavailable");
    if (record.submitting) throw new Error("report_busy");
    const { title, body, screenshots } = payload;
    if (typeof title !== "string" || typeof body !== "string" || title.length > 400 || body.length > 40_000) {
      throw new Error("report_invalid_text");
    }
    if (!Array.isArray(screenshots) || screenshots.length > 8) throw new Error("report_invalid_screenshot");
    let total = record.bytes;
    for (const dataUrl of screenshots) {
      if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) throw new Error("report_invalid_screenshot");
      const comma = dataUrl.indexOf(",");
      if (comma < 0 || comma > 31) throw new Error("report_invalid_screenshot");
      total += Math.floor((dataUrl.length - comma - 1) * 3 / 4) - (dataUrl.endsWith("==") ? 2 : dataUrl.endsWith("=") ? 1 : 0);
      if (total > MAX_BYTES) throw new Error("report_too_large");
    }
    record.submitting = true;
    // Don't let a report expire in the middle of a confirmed submission.
    record.beginSubmission();
    try {
      const receipt = await record.worker.call({ title, body, screenshots }, 5 * 60_000);
      record.close();
      return receipt;
    } finally {
      record.submitting = false;
      record.endSubmission();
    }
  });
  handle("discard", (sender, id) => {
    const record = prepared.get(sender);
    if (record?.id === id && !record.submitting) record.close();
  });
}
