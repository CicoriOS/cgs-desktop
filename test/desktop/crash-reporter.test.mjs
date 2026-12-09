import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { APP_URL } from "../../desktop/app-protocol.mjs";
import { startDesktopCrashReporter } from "../../desktop/crash-reporter.mjs";
import { registerReportIpc } from "../../desktop/report-ipc.mjs";

const tempDirs = [];
const restores = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (restores.length > 0) restores.pop()();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

test("registerReportIpc validates sender origin, captures screenshots, and completes prepare -> submit via CLI worker", async () => {
  const root = makeTempDir("cgs-report-cli-");
  const binDir = path.join(root, "bin");
  const sidecarDir = path.join(root, "packages", "connect", "src", "desktop");
  const extDir = path.join(root, "plugin", "omp-extension");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(sidecarDir, { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });

  const cliPath = path.join(binDir, "cgs");
  fs.writeFileSync(cliPath, "#!/usr/bin/env sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(sidecarDir, "sidecar.ts"), "export {};\n");

  const capturedLog = path.join(root, "worker-calls.json");
  fs.writeFileSync(path.join(extDir, "index.ts"), `
import fs from "node:fs";
import { createInterface } from "node:readline";

export async function runReportWorker(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const it = rl[Symbol.asyncIterator]();
  const first = await it.next();
  if (first.done) return;
  const req = JSON.parse(first.value);
  process.stdout.write(JSON.stringify({
    ok: true,
    value: {
      items: [{ name: "session.jsonl", sizeBytes: 128 }, { name: "sidecar.log", sizeBytes: 64 }],
      sizeBytes: 192,
    },
  }) + "\\n");
  const second = await it.next();
  if (second.done) return;
  const sub = JSON.parse(second.value);
  fs.writeFileSync(${JSON.stringify(capturedLog)}, JSON.stringify({ req, sub }));
  process.stdout.write(JSON.stringify({ ok: true, value: { ticket_id: 88, ticket_no: "SUP-88" } }) + "\\n");
  rl.close();
}
`);
  const handlers = new Map();
  const senderListeners = new Map();
  const sender = {
    mainFrame: { url: APP_URL },
    once(name, fn) { senderListeners.set(name, fn); },
    removeListener(name) { senderListeners.delete(name); },
  };
  const win = {
    isDestroyed: () => false,
    async capturePage() {
      return { toPNG: () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2]) };
    },
  };
  const BrowserWindow = {
    fromWebContents(contents) { return contents === sender ? win : null; },
  };
  const ipcMain = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  const logsDir = path.join(root, "logs");
  const app = {
    getPath(name) { return name === "logs" ? logsDir : root; },
    getVersion() { return "0.4.0-test"; },
  };

  registerReportIpc({
    ipcMain,
    BrowserWindow,
    app,
    getRuntime: () => ({ cgs: cliPath, env: process.env }),
  });

  // Untrusted frame URL must fail closed.
  const badRes = await handlers.get("cgs:report:prepare")(
    { sender, senderFrame: { url: "https://evil.example/index.html" } },
    {},
  );
  expect(badRes).toEqual({ ok: false, error: "report_unavailable" });

  const event = { sender, senderFrame: sender.mainFrame };
  const shot = await handlers.get("cgs:report:capture-screenshot")(event, undefined);
  expect(shot.ok).toBe(true);
  expect(shot.value.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
  expect(shot.value.sizeBytes).toBe(10);

  const sessionPath = path.join(root, "session.jsonl");
  const prepared = await handlers.get("cgs:report:prepare")(event, {
    sessionId: "sess-1",
    sessionPath,
    context: { error_code: "gateway_closed", connection_id: "conn-1", generation: 2, request_id: "req-1" },
  });
  expect(prepared.ok).toBe(true);
  expect(prepared.value.sizeBytes).toBe(192);
  expect(prepared.value.items.map((item) => item.name)).toEqual(["session.jsonl", "sidecar.log"]);

  // Mismatched submission ID is rejected without touching worker.
  const wrongId = await handlers.get("cgs:report:submit")(event, {
    id: "wrong-id",
    title: "Broken",
    body: "Details",
    screenshots: [],
  });
  expect(wrongId).toEqual({ ok: false, error: "report_unavailable" });

  const submitted = await handlers.get("cgs:report:submit")(event, {
    id: prepared.value.id,
    title: "Stream broken",
    body: "Disconnected mid-turn",
    screenshots: [shot.value.dataUrl],
  });
  expect(submitted).toEqual({ ok: true, value: { ticket_id: 88, ticket_no: "SUP-88" } });

  const recorded = JSON.parse(fs.readFileSync(capturedLog, "utf8"));
  expect(recorded.req.sessionId).toBe("sess-1");
  expect(recorded.req.sessionPath).toBe(sessionPath);
  expect(recorded.req.desktopVersion).toBe("0.4.0-test");
  expect(recorded.req.sidecarLog).toBe(path.join(logsDir, "sidecar.log"));
  expect(recorded.req.context).toMatchObject({ error_code: "gateway_closed", connection_id: "conn-1", generation: 2 });
  expect(recorded.sub).toEqual({
    title: "Stream broken",
    body: "Disconnected mid-turn",
    screenshots: [shot.value.dataUrl],
  });
});

test("startDesktopCrashReporter cleans running.json on gracefulQuit and launches packaged reporter on prior crash", async () => {
  const home = makeTempDir("cgs-crash-home-");
  const resourcesDir = makeTempDir("cgs-crash-res-");
  const dumpsDir = path.join(home, "dumps");
  const logsDir = path.join(home, "logs");
  fs.mkdirSync(dumpsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const exeName = process.platform === "win32" ? "cgs-crash-reporter.exe" : "cgs-crash-reporter";
  const captureFile = path.join(resourcesDir, "captured-context.json");
  const fakeReporter = path.join(resourcesDir, exeName);
  fs.writeFileSync(
    fakeReporter,
    `#!/usr/bin/env sh\ncp "$2" "${captureFile}"\nrm -f "$2"\nsleep 0.3\n`,
    { mode: 0o755 },
  );

  const prevRes = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  Object.defineProperty(process, "resourcesPath", { value: resourcesDir, configurable: true });
  restores.push(() => {
    if (prevRes) Object.defineProperty(process, "resourcesPath", prevRes);
    else Reflect.deleteProperty(process, "resourcesPath");
  });

  const makeApp = () => Object.assign(new EventEmitter(), {
    isPackaged: true,
    getVersion: () => "0.4.0",
    getPath(name) {
      if (name === "home") return home;
      if (name === "crashDumps") return dumpsDir;
      if (name === "logs") return logsDir;
      if (name === "exe") return path.join(resourcesDir, "cgs-desktop");
      return home;
    },
    getGPUInfo: async () => ({ gpuDevice: [] }),
  });

  // First run: clean startup + gracefulQuit clears running.json.
  const quit1 = vi.fn();
  const crashReporter = { start: vi.fn() };
  const first = startDesktopCrashReporter({ app: makeApp(), crashReporter, quit: quit1 });
  expect(crashReporter.start).toHaveBeenCalledWith({ uploadToServer: false });
  const runningMarker = path.join(home, ".cgs", "desktop", "running.json");
  expect(fs.existsSync(runningMarker)).toBe(true);
  expect(await first.ready()).toBe(false);
  expect(quit1).not.toHaveBeenCalled();

  first.gracefulQuit({ defaultPrevented: false });
  expect(fs.existsSync(runningMarker)).toBe(false);

  // Second run: simulate prior unclean exit leaving running.json behind.
  fs.writeFileSync(runningMarker, JSON.stringify({ version: 1, sessionId: "prior-run", startedAt: Date.now() - 5000 }));
  const quit2 = vi.fn();
  const second = startDesktopCrashReporter({ app: makeApp(), crashReporter, quit: quit2 });
  expect(await second.ready()).toBe(true);
  expect(quit2).toHaveBeenCalledTimes(1);

  const captured = JSON.parse(fs.readFileSync(captureFile, "utf8"));
  expect(captured.source).toBe("startup");
  expect(captured.reason).toBe("unclean-exit");
  expect(captured.desktop_version).toBe("0.4.0");
  expect(fs.existsSync(path.join(home, ".cgs", "desktop", "crash-checkpoint.json"))).toBe(true);
});
