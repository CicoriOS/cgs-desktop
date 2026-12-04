// Phase 2 joint control acceptance: one conversation file, three real clients on one isolated device.
//
//   1. a real TUI (patched omp source, PTY via `script`) opens the conversation and registers as a live terminal;
//   2. the desktop's local channel (a real sidecar process speaking the same JSONL protocol as `desktop/host-ipc.mjs`)
//      opens the same file by path, so the TUI yields and exits, then takes control;
//   3. the PWA (/connect/{user}/{device}, real built bundle in Chromium) pairs through a real `cgsapi` relay + PostgreSQL
//      fixture, sees the conversation as a viewer, takes control, and writes a prompt that reaches the same file;
//   4. the desktop, now the non-controlling end, has a write refused by the host.
//
// Everything is isolated: a temporary HOME/agent dir, a private Docker network with throwaway postgres and cgsapi
// containers, synthetic cgc_/cgr_/session tokens, and a scripted local OpenAI-compatible model. No deployment account,
// entitlement or deployment is touched. Run under a virtual display:
//
//   xvfb-run -a node_modules/electron/dist/electron test/e2e/control-joint.mjs --no-sandbox
//
// Overridable: E2E_BUN, E2E_OMP_CLI, E2E_SIDECAR, E2E_EXTENSION, E2E_CONNECT_DIST, E2E_CGSAPI_IMAGE, E2E_SHOTS_DIR.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, session } from "electron";
import { startFakeCgs } from "./fake-cgs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const bun = process.env.E2E_BUN?.trim() || "/mnt/workspace/dev/bun/bin/bun";
const ompCli = process.env.E2E_OMP_CLI?.trim() || "/mnt/workspace/cgscli/.build/omp/packages/coding-agent/src/cli.ts";
const sidecarPath = process.env.E2E_SIDECAR?.trim() || "/mnt/workspace/cgscli/packages/connect/src/desktop/sidecar.ts";
const extensionPath = process.env.E2E_EXTENSION?.trim() || "/mnt/workspace/cgscli/plugin/omp-extension/index.ts";
const connectDist = process.env.E2E_CONNECT_DIST?.trim() || path.join(root, "dist-connect");
const cgsapiImage = process.env.E2E_CGSAPI_IMAGE?.trim() || "cgsapi:adr19-21-bench";
const shotsDir = process.env.E2E_SHOTS_DIR?.trim() || "/tmp";
const password = "e2e-joint-password";

app.on("window-all-closed", () => {});
app.disableHardwareAcceleration();
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "cgs-joint-userdata-")));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
const log = (...args) => console.log(`[joint +${((Date.now() - started) / 1000).toFixed(1)}s]`, ...args);
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function waitFor(check, timeout, label) {
  const begin = Date.now();
  let last;
  while (Date.now() - begin < timeout) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out after ${timeout}ms: ${label}${last ? ` (${last instanceof Error ? last.message : last})` : ""}`);
}
const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", ...options });

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startFixture(work) {
  const suffix = crypto.randomBytes(4).toString("hex");
  const network = `cgs-joint-${suffix}`;
  const pgName = `cgs-joint-pg-${suffix}`;
  const apiName = `cgs-joint-api-${suffix}`;
  const port = await freePort();
  const web = path.join(work, "web");
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, "session.key"), crypto.randomBytes(32).toString("base64"));
  fs.writeFileSync(
    path.join(web, "config.yaml"),
    `server:
  listen_addr: "0.0.0.0:8080"
  worker_threads: 1
admin:
  listen_addr: "0.0.0.0:8081"
  allow_wildcard_bind: true
database:
  dsn: "postgres://cgsapi:testpass@${pgName}:5432/cgsapi"
  hot_pool:
    max_connections: 8
    min_connections: 1
    acquire_timeout_secs: 5
    idle_timeout_secs: 60
    statement_timeout_ms: 3000
    idle_in_transaction_timeout_ms: 5000
    statement_cache_capacity: 64
  bg_pool:
    max_connections: 2
    min_connections: 0
    acquire_timeout_secs: 10
    idle_timeout_secs: 30
    statement_timeout_ms: 15000
    idle_in_transaction_timeout_ms: 5000
    statement_cache_capacity: 32
assets:
  user_web_dist_dir: "/var/lib/cgsapi/web/dist-user"
  admin_web_dist_dir: "/var/lib/cgsapi/web/dist-admin"
  connect_pwa_dir: "/var/lib/cgsapi/web/dist-connect"
  export_dir: "/var/lib/cgsapi/data/exports"
security:
  session_signing_key_file: "/var/lib/cgsapi/secrets/session.key"
logging:
  level: "info"
`,
  );
  const cleanup = () => {
    for (const name of [apiName, pgName]) {
      try {
        execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
      } catch {
        /* already gone */
      }
    }
    try {
      execFileSync("docker", ["network", "rm", network], { stdio: "ignore" });
    } catch {
      /* already gone */
    }
  };
  try {
    run("docker", ["network", "create", network]);
    run("docker", [
      "run", "-d", "--name", pgName, "--network", network,
      "-e", "POSTGRES_USER=cgsapi", "-e", "POSTGRES_PASSWORD=testpass", "-e", "POSTGRES_DB=cgsapi",
      "public.ecr.aws/docker/library/postgres:16-alpine",
    ]);
    await waitFor(
      () => {
        try {
          execFileSync("docker", ["exec", pgName, "pg_isready", "-U", "cgsapi", "-d", "cgsapi"], { stdio: "ignore" });
          return true;
        } catch {
          return false;
        }
      },
      30000,
      "fixture postgres ready",
    );
    run("docker", [
      "run", "-d", "--name", apiName, "--network", network,
      "-p", `127.0.0.1:${port}:8080`, "-p", `127.0.0.1:${port + 1}:8081`,
      "-v", `${path.join(web, "config.yaml")}:/etc/cgsapi/config.yaml:ro`,
      "-v", `${path.join(web, "session.key")}:/var/lib/cgsapi/secrets/session.key:ro`,
      "-v", `${connectDist}:/var/lib/cgsapi/web/dist-connect:ro`,
      cgsapiImage,
    ]);
    const base = `http://127.0.0.1:${port}`;
    try {
      await waitFor(async () => (await fetch(`${base}/healthz`)).ok, 45000, "fixture cgsapi healthy");
    } catch (error) {
      const logs = spawnSync("docker", ["logs", apiName], { encoding: "utf8" });
      throw new Error(`${error.message}; cgsapi logs: ${(logs.stdout ?? "") + (logs.stderr ?? "")}`);
    }
    const access = `cgc_${crypto.randomBytes(32).toString("base64url")}`;
    const refresh = `cgr_${crypto.randomBytes(32).toString("base64url")}`;
    const sessionToken = crypto.randomBytes(32).toString("base64url");
    const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
    const sql = `
INSERT INTO users (username, display_name, email, email_verified_at, role, status, invite_code)
VALUES (NULL, 'E2E Joint', 'e2e_joint@example.test', now(), 'user', 'active', 'inv_e2e_joint');
INSERT INTO user_wallets (user_id, wallet_balance_nano) SELECT id, 100000000000 FROM users WHERE email='e2e_joint@example.test';
INSERT INTO user_sessions (user_id, token_hash, expires_at) SELECT id, decode('${sha(sessionToken)}','hex'), now() + interval '1 day' FROM users WHERE email='e2e_joint@example.test';
INSERT INTO devices (user_id, name, platform, app_version, credential_prefix, credential_hash, status, remote_enabled, scope)
SELECT id, 'E2E Joint Box', 'linux', '0.3.0', '${access.slice(0, 12)}', decode('${sha(access)}','hex'), 'active', true, 'inference console' FROM users WHERE email='e2e_joint@example.test';
INSERT INTO user_entitlements (user_id, flag_name, period_start, expires_at)
SELECT id, 'remote_control', now()-interval '1 hour', now()+interval '1 day' FROM users WHERE email='e2e_joint@example.test';
`;
    run("docker", ["exec", "-i", pgName, "psql", "-U", "cgsapi", "-d", "cgsapi", "-v", "ON_ERROR_STOP=1"], { input: sql });
    const userId = Number(run("docker", ["exec", pgName, "psql", "-U", "cgsapi", "-d", "cgsapi", "-Atc", "SELECT id FROM users WHERE email='e2e_joint@example.test'"]).trim());
    const deviceId = Number(run("docker", ["exec", pgName, "psql", "-U", "cgsapi", "-d", "cgsapi", "-Atc", "SELECT id FROM devices WHERE user_id=" + userId]).trim());
    assert(userId > 0 && deviceId > 0, "fixture rows were not created");
    return { base, port, userId, deviceId, access, refresh, sessionToken, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// ---- real sidecar (the desktop's local channel) ------------------------------------------------------
class LocalChannel {
  constructor(env) {
    this.lines = [];
    this.waiters = new Set();
    this.buffer = "";
    this.stderr = "";
    this.closed = false;
    this.child = spawn(bun, [ompCli, "__cgs_worker_module", sidecarPath], { env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      for (let i = this.buffer.indexOf("\n"); i >= 0; i = this.buffer.indexOf("\n")) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        this.lines.push(message);
        for (const waiter of [...this.waiters]) waiter();
      }
    });
    this.child.stderr.on("data", (chunk) => (this.stderr += chunk));
    this.exited = new Promise((resolve) =>
      this.child.once("close", (code) => {
        this.closed = true;
        resolve(code);
      }),
    );
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async waitFor(predicate, timeout, label) {
    const begin = Date.now();
    while (Date.now() - begin < timeout) {
      const hit = this.lines.find(predicate);
      if (hit) return hit;
      await Promise.race([
        new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this.waiters.delete(done);
            resolve();
          };
          const timer = setTimeout(done, 100);
          this.waiters.add(done);
        }),
        sleep(120),
      ]);
    }
    throw new Error(`local channel: timed out waiting for ${label}; lines: ${this.lines.map((m) => m.type).join(",")}; stderr: ${this.stderr.slice(-500)}`);
  }

  async call(id, method, params) {
    this.send({ type: "call", id, method, params });
    return this.waitFor((m) => m.type === "callres" && m.id === id, 30000, `call ${method}`);
  }

  async request(id, pathname, body) {
    this.send(body === undefined ? { type: "req", id, path: pathname } : { type: "req", id, path: pathname, body });
    const answer = await this.waitFor((m) => m.type === "res" && m.id === id, 30000, `request ${pathname}`);
    return { status: answer.status, body: answer.body };
  }

  controlFrames(cid) {
    const frames = [];
    for (const message of this.lines) {
      if (message.type !== "frame" || message.cid !== cid) continue;
      try {
        const frame = JSON.parse(message.text);
        if (frame.type === "cgs_control") frames.push(frame);
      } catch {
        /* not a control frame */
      }
    }
    return frames;
  }

  async waitControl(cid, wanted, timeout, label) {
    const begin = Date.now();
    while (Date.now() - begin < timeout) {
      const hit = this.controlFrames(cid).find((frame) => frame.you === wanted);
      if (hit) return hit;
      await sleep(100);
    }
    throw new Error(`local channel: ${label} (control frames: ${JSON.stringify(this.controlFrames(cid).slice(-3))})`);
  }

  /** Sends one RPC frame on a stream and resolves its response by id (null on timeout). */
  async frame(cid, frame, timeout = 15000) {
    const wanted = frame.id;
    this.send({ type: "frame", cid, text: JSON.stringify(frame) });
    try {
      const answer = await this.waitFor(
        (m) => {
          if (m.type !== "frame" || m.cid !== cid) return false;
          try {
            const parsed = JSON.parse(m.text);
            return parsed.type === "response" && parsed.id === wanted;
          } catch {
            return false;
          }
        },
        timeout,
        `response ${wanted}`,
      );
      return JSON.parse(answer.text);
    } catch {
      return null;
    }
  }

  async shutdown() {
    try {
      this.send({ type: "shutdown" });
      this.child.stdin.end();
    } catch {
      /* already gone */
    }
    const result = await Promise.race([this.exited, sleep(8000).then(() => "timeout")]);
    if (result === "timeout") this.child.kill("SIGKILL");
    await this.exited.catch(() => {});
  }
}

// ---- TUI in a real PTY -------------------------------------------------------------------------------
function startTui(env, cwd) {
  const command = `${bun} ${JSON.stringify(ompCli)} "TUI-JOINT-PROMPT keep this conversation" --approval-mode yolo`;
  const child = spawn("script", ["-qfec", command, "/dev/null"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const state = { output: "", code: undefined };
  const collect = (chunk) => (state.output += chunk);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  state.exited = new Promise((resolve) =>
    child.once("close", (code) => {
      state.code = code;
      resolve(code);
    }),
  );
  state.child = child;
  // Skip the startup splash; the setup wizard is already marked complete in config.yml.
  const enter = setInterval(() => {
    try {
      child.stdin.write("\n");
    } catch {
      clearInterval(enter);
    }
  }, 1000);
  state.exited.finally(() => clearInterval(enter));
  state.stop = () => {
    try {
      child.kill("SIGTERM");
    } catch {
      /* already gone */
    }
  };
  return state;
}

/** The first session file under <agentDir>/sessions holding both needles. */
function findSession(agentDir, prompt, reply) {
  const base = path.join(agentDir, "sessions");
  const stack = [base];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith(".jsonl")) {
        try {
          const text = fs.readFileSync(full, "utf8");
          if (text.includes(prompt) && text.includes(reply)) return fs.realpathSync(full);
        } catch {
          /* raced a write */
        }
      }
    }
  }
  return undefined;
}

function writeAccountTokenProbe(work, tokens) {
  const file = path.join(work, "account-token-probe.ts");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
import { BrowserSession, type WireMessage } from "/mnt/workspace/cgscli/packages/connect/src/remote/wire/index.ts";
const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const ticketRes = await fetch(input.base + "/cgi/remote/tickets", {
  method: "POST",
  headers: { Origin: input.base, Host: new URL(input.base).host, "Content-Type": "application/json", Cookie: "cgs_access=" + input.sessionToken },
  body: JSON.stringify({ user_id: input.userId, device_id: input.deviceId }),
});
if (ticketRes.status !== 200) { console.log("PROBE_FAIL ticket " + ticketRes.status); process.exit(1); }
const { ticket } = await ticketRes.json();
const ws = new WebSocket(input.base.replace("http", "ws") + "/cgi/relay?ticket=" + ticket, { headers: { Origin: input.base } });
let sid = "", seq = 0, authed = false;
let open: () => void; const opened = new Promise<void>((resolve) => (open = resolve));
const queue: WireMessage[] = []; const waiters: ((m: WireMessage | null) => void)[] = [];
const deliver = (m: WireMessage | null) => { const w = waiters.shift(); if (w) w(m); else if (m) queue.push(m); };
const next = (ms = 15000) => new Promise<WireMessage | null>((resolve) => {
  if (queue.length) return resolve(queue.shift()!);
  const timer = setTimeout(() => { const i = waiters.indexOf(cb); if (i >= 0) waiters.splice(i, 1); resolve(null); }, ms);
  const cb = (m: WireMessage | null) => { clearTimeout(timer); resolve(m); };
  waiters.push(cb);
});
const session = new BrowserSession({ store: { load: async () => null, save: async () => {} }, name: "Token probe", password: input.password });
const sendOut = async (out: Uint8Array) => ws.send(JSON.stringify({ v: 1, type: "data", sid, seq: seq++, payload: Buffer.from(out).toString("base64") }));
ws.onmessage = async (event) => {
  const envelope = JSON.parse(String(event.data));
  if (envelope.type === "ctl") { if (envelope.payload?.op === "open" && !sid) { sid = envelope.sid; open(); } return; }
  if (envelope.type !== "data") return;
  const step = await session.receive(new Uint8Array(Buffer.from(envelope.payload, "base64")));
  for (const out of step.outgoing) await sendOut(out);
  for (const e of step.events) {
    if (e.type === "authenticated") authed = true;
    if (e.type === "message") deliver(e.message);
  }
};
await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("socket")); });
await Promise.race([opened, new Promise((r) => setTimeout(r, 5000))]);
const first = await session.start();
for (const out of first.outgoing) await sendOut(out);
for (const e of first.events) if (e.type === "authenticated") authed = true;
for (let i = 0; i < 150 && !authed; i++) await new Promise((r) => setTimeout(r, 100));
if (!authed) { console.log("PROBE_FAIL not authenticated"); process.exit(1); }
const takeover = await session.send({ k: "takeover" });
for (const out of takeover) await sendOut(out);
let helloReply = await next(8000);
for (let i = 0; i < 5 && !(helloReply && helloReply.k === "hello"); i++) helloReply = await next(8000);
if (!helloReply || helloReply.k !== "hello") { console.log("PROBE_FAIL no hello after takeover: " + JSON.stringify(helloReply)); process.exit(1); }
const response = await session.send({ k: "req", id: "acct", method: "GET", path: "/api/account" });
for (const out of response) await sendOut(out);
let message = await next(8000);
for (let i = 0; i < 6 && !(message && message.k === "res" && message.id === "acct"); i++) message = await next(8000);
const text = JSON.stringify(message);
const leaks = [input.access, input.refresh].filter((secret) => text.includes(secret));
if (leaks.length) { console.log("PROBE_FAIL token leaked"); process.exit(1); }
if (!/"displayName"/.test(text)) { console.log("PROBE_FAIL no account body: " + text.slice(0, 200)); process.exit(1); }
console.log("ACCOUNT_NO_DEVICE_TOKENS=true");
ws.close();
process.exit(0);
`,
  );
  const input = path.join(work, "account-token-input.json");
  fs.writeFileSync(input, JSON.stringify({ ...tokens, password }));
  return { file, input };
}

let fixture;
let sidecar;
let tui;
let pwa;
let inference;

async function shot(win, name) {
  fs.mkdirSync(shotsDir, { recursive: true });
  const file = path.join(shotsDir, `joint-${name}.png`);
  const image = await win.webContents.capturePage();
  fs.writeFileSync(file, image.toPNG());
  log(`screenshot ${file}`);
  return file;
}

async function main() {
  assert(fs.existsSync(path.join(connectDist, "index-connect.html")), `built PWA is missing: ${connectDist}/index-connect.html`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-control-joint-"));
  const home = path.join(work, "home");
  const agentDir = path.join(home, ".cgs", "agent");
  const daemonDir = path.join(home, "daemon");
  const repo = path.join(work, "repo");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  log(`work ${work}`);
  inference = await startFakeCgs({
    replies: [
      { match: "PWA-JOINT-PROMPT", text: "PWA-JOINT-REPLY accepted on the same conversation", chunkDelayMs: 80, chunks: 10 },
      { match: "", text: "TUI-JOINT-REPLY from the terminal", chunkDelayMs: 40, chunks: 6 },
    ],
  });
  fixture = await startFixture(work);
  log(`fixture cgsapi ${fixture.base} user=${fixture.userId} device=${fixture.deviceId}`);

  const childEnv = {
    ...process.env,
    HOME: home,
    PI_CONFIG_DIR: ".cgs",
    PI_CODING_AGENT_DIR: agentDir,
    CGS_DAEMON_DIR: daemonDir,
    XDG_DATA_HOME: path.join(home, "xdg-data"),
    XDG_CONFIG_HOME: path.join(home, "xdg-config"),
    XDG_CACHE_HOME: path.join(home, "xdg-cache"),
    CGS_BASE_URL: fixture.base,
    CGS_CLOUDFLARE: "0",
    PATH: `${path.dirname(bun)}:${process.env.PATH ?? ""}`,
  };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) delete childEnv[key];

  fs.writeFileSync(
    path.join(agentDir, "config.yml"),
    `setupVersion: 3
extensions:
  - ${JSON.stringify(extensionPath)}
modelRoles:
  default: "e2e/fake"
providers:
  webKeyless: false
disabledProviders:
  - ollama
  - llama.cpp
  - lm-studio
  - apple
  - local
  - web
`,
  );
  fs.writeFileSync(
    path.join(agentDir, "models.yml"),
    `providers:
  e2e:
    baseUrl: "${inference.url}/v1"
    apiKey: "e2e-local"
    api: openai-completions
    models:
      - id: fake
        name: Fake
        api: openai-completions
        reasoning: false
        input: [text]
        cost:
          input: 0
          output: 0
          cacheRead: 0
          cacheWrite: 0
        contextWindow: 128000
        maxTokens: 2048
`,
  );
  fs.mkdirSync(path.join(agentDir, "cgs"), { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "cgs", "credentials.json"),
    JSON.stringify({
      baseUrl: fixture.base,
      accessToken: fixture.access,
      refreshToken: fixture.refresh,
      expiresAt: Date.now() + 86400_000,
      deviceId: fixture.deviceId,
      deviceName: "E2E Joint Box",
      displayName: "E2E Joint",
      email: "e2e_joint@example.test",
      models: ["fake"],
      pricing: {},
      capabilities: {},
    }),
  );
  fs.writeFileSync(path.join(agentDir, "cgs", "state.json"), JSON.stringify({ layoutTakeover: { at: new Date().toISOString(), reason: "isolated joint acceptance" } }));

  sidecar = new LocalChannel(childEnv);
  try {
    await sidecar.waitFor((m) => m.type === "hello", 30000, "sidecar hello");
    const enable = await sidecar.call("enable", "settings.device.setRemote", { enabled: true, password });
    assert(enable.ok === true && enable.result?.remote === true, `remote enable failed: ${JSON.stringify(enable)}`);
    log(`sidecar ready; device fingerprint ${enable.result.fingerprint.emoji.join("")}`);

    // The relay is online once it will issue a browser ticket.
    await waitFor(async () => {
      const response = await fetch(`${fixture.base}/cgi/remote/tickets`, {
        method: "POST",
        headers: { Origin: fixture.base, Host: new URL(fixture.base).host, "Content-Type": "application/json", Cookie: `cgs_access=${fixture.sessionToken}` },
        body: JSON.stringify({ user_id: fixture.userId, device_id: fixture.deviceId }),
      });
      return response.ok;
    }, 30000, "device online at the relay");
    log("real cgsapi relay: device online and issuing tickets");

    tui = startTui(childEnv, repo);
    const sessionFile = await waitFor(() => findSession(agentDir, "TUI-JOINT-PROMPT", "TUI-JOINT-REPLY"), 60000, "TUI session file with its reply");
    log(`TUI session ${sessionFile}`);

    // The live terminal is registered and listed by the device, with the same file the TUI runs.
    const live = await waitFor(async () => {
      const response = await sidecar.request(`children-live-${Date.now()}`, "/api/children");
      if (response.status !== 200) return undefined;
      return response.body?.children?.find((child) => String(child.id).startsWith("live:") && child.sessionPath === sessionFile);
    }, 30000, "TUI registered as a live child");
    log(`TUI live registration ${live.id}`);

    // A desktop opens the session by its file: the terminal yields and exits before the child spawns.
    const opened = await sidecar.request("desktop-open", "/api/children", { cwd: repo, sessionPath: sessionFile });
    assert(opened.status === 200 && opened.body?.id, `desktop could not open the session: ${JSON.stringify(opened)}`);
    const childId = opened.body.id;
    const tuiExit = await Promise.race([tui.exited, sleep(12000).then(() => "timeout")]);
    assert(tuiExit !== "timeout", "the TUI did not exit after the desktop opened its session");
    const plainTui = tui.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
    assert(/Taken over by CGS Desktop/.test(plainTui), `the TUI did not announce the takeover: ${plainTui.slice(-800)}`);
    log(`TUI yielded and exited (code ${tui.code}): Taken over by CGS Desktop`);

    sidecar.send({ type: "open", cid: "desktop", path: `/ws?child=${encodeURIComponent(childId)}` });
    await sidecar.waitFor((m) => m.type === "ready" && m.cid === "desktop", 30000, "desktop stream ready");
    await sidecar.waitControl("desktop", true, 15000, "desktop holds control after opening");
    log(`desktop local IPC holds control of ${childId}`);

    // ---- the PWA in real Chromium through the real relay ------------------------------------------
    const base = fixture.base;
    await session.defaultSession.cookies.set({ url: base, name: "cgs_access", value: fixture.sessionToken, httpOnly: true, sameSite: "lax" });
    pwa = new BrowserWindow({
      width: 1280,
      height: 860,
      show: true,
      webPreferences: { sandbox: true, contextIsolation: true },
    });
    pwa.webContents.on("console-message", (_event, level, message) => {
      if (level >= 2 && !/Content Security Policy|font/.test(message)) console.error(`pwa: ${message}`);
    });
    await pwa.loadURL(`${base}/connect/${fixture.userId}/${fixture.deviceId}`);
    const page = (source) => pwa.webContents.executeJavaScript(source);
    const waitPage = (source, timeout, label) => waitFor(() => page(source), timeout, label);
    const clickText = (source) =>
      page(`(() => { const button = [...document.querySelectorAll("button")].find((el) => ${source}.test(el.innerText)); if (!button) return false; button.click(); return true; })()`);
    const text = () => page("document.body.innerText");

    // First connection: the page shows the device fingerprint before it asks for the password.
    await waitPage(`document.querySelector(".fp-grid") !== null`, 30000, "PWA fingerprint screen");
    const marks = await page(`document.querySelectorAll(".fp-grid li").length`);
    assert(marks === 12, `PWA fingerprint has ${marks} symbols, expected 12`);
    await shot(pwa, "01-fingerprint");
    assert(await clickText(`/They match, continue|一致,继续/`), "PWA fingerprint confirm button is missing");
    await waitPage(`document.querySelector('input[type="password"]') !== null`, 20000, "PWA password screen");
    await page(`(() => {
      const el = document.querySelector('input[type="password"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(password)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.focus();
      return true;
    })()`);
    await clickText(`/^Connect$|^连接$/`);
    await waitPage(`document.querySelector("#sidebar") !== null`, 40000, "PWA main UI after pairing");
    log("PWA paired through the real relay and rendered the app");

    // The desktop opened this conversation: the PWA is a viewer and the app says so on the conversation itself.
    await waitFor(async () => (await page(`document.querySelector(".control-lock") !== null`)) || (await page(`document.querySelectorAll(".sess").length > 0`)), 30000, "PWA conversation list");
    if (!(await page(`document.querySelector(".control-lock") !== null`))) {
      await page(`(() => { const row = document.querySelector(".sess"); if (!row) return false; row.click(); return true; })()`);
    }
    await waitPage(`document.querySelector(".control-lock") !== null`, 30000, "PWA control lock");
    const lock = await page(`document.querySelector(".control-lock")?.innerText ?? ""`);
    assert(/using this conversation|take over|使用|接管/i.test(lock), `unexpected PWA lock: ${lock}`);
    assert(await page(`document.querySelector(".sess") !== null`), "PWA did not list the conversation");
    await shot(pwa, "02-viewer");
    log(`PWA viewer before takeover: ${JSON.stringify(lock.split("\n")[0])}`);

    // Take over: the remote stream becomes the controller, and the desktop is the non-controlling end.
    await page(`document.querySelector(".control-lock").click()`);
    await waitPage(`document.querySelector(".control-lock") === null`, 30000, "PWA lock gone after takeover");
    await sidecar.waitControl("desktop", false, 20000, "desktop demoted to viewer");
    const denied = await sidecar.frame("desktop", { type: "set_session_name", name: "must-not-apply", id: "joint-denied-write" });
    assert(denied?.success === false && /controlled by another client/i.test(String(denied.error)), `desktop write was not refused: ${JSON.stringify(denied)}`);
    log(`non-controller desktop write refused: ${denied.error}`);
    await shot(pwa, "03-controller");

    // The controller's write reaches omp and the same session file.
    await page(`(() => {
      const el = document.querySelector(".main-pane textarea");
      if (!el) return false;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, "PWA-JOINT-PROMPT write from the paired browser");
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.focus();
      return true;
    })()`);
    await waitPage(`document.querySelector("#send") && !document.querySelector("#send").disabled`, 15000, "PWA send enabled");
    await page(`document.querySelector("#send").click()`);
    await waitFor(async () => (await text()).includes("PWA-JOINT-REPLY"), 60000, "PWA prompt streamed a reply");
    const finalFile = await waitFor(() => {
      const text = fs.readFileSync(sessionFile, "utf8");
      return text.includes("PWA-JOINT-PROMPT") && text.includes("PWA-JOINT-REPLY") ? text : undefined;
    }, 20000, "PWA turn persisted to the session file");
    assert(finalFile.includes("PWA-JOINT-PROMPT") && finalFile.includes("PWA-JOINT-REPLY"), "the PWA turn did not reach the same session file");
    log("PWA controller write accepted on the same conversation file");
    await shot(pwa, "04-pwa-turn");

    // Credential boundary: /api/account from a PWA-protocol browser must not carry the device tokens.
    const probe = writeAccountTokenProbe(work, {
      base: fixture.base,
      userId: fixture.userId,
      deviceId: fixture.deviceId,
      sessionToken: fixture.sessionToken,
      access: fixture.access,
      refresh: fixture.refresh,
    });
    const tokenProbe = spawnSync(bun, [probe.file, probe.input], { encoding: "utf8", timeout: 40000 });
    assert(tokenProbe.status === 0 && tokenProbe.stdout.includes("ACCOUNT_NO_DEVICE_TOKENS=true"), `account token probe failed: ${(tokenProbe.stdout ?? "") + (tokenProbe.stderr ?? "")}`);
    log("PWA /api/account response carries no device access/refresh token");

    console.log("PASS joint acceptance: real TUI -> desktop local IPC -> PWA via real cgsapi relay; non-controller write refused; PWA write on the same session file");
  } finally {
    if (tui) tui.stop();
    if (pwa && !pwa.isDestroyed()) pwa.destroy();
    if (sidecar) await sidecar.shutdown().catch(() => {});
    if (fixture) fixture.cleanup();
    if (inference) await inference.close().catch(() => {});
  }
}

app.whenReady().then(async () => {
  let failed;
  try {
    await main();
  } catch (error) {
    failed = error;
    console.error("FAIL joint acceptance:", error instanceof Error ? (error.stack ?? error.message) : String(error));
  } finally {
    app.exit(failed ? 1 : 0);
  }
});
