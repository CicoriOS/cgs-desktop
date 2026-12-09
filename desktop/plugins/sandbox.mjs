import { createHash } from "node:crypto";
import fs from "node:fs";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { runProcess } from "../run-process.mjs";
import { pluginError } from "./errors.mjs";

const BWRAP = "/usr/bin/bwrap";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const WIN_LAUNCHER = "cgs-plugin-sandbox.exe";
const LINUX_BUN = "/cgs/bun";
const FILES = ["host.mjs", "errors.mjs", "files.mjs", "locale.mjs", "protocol.mjs", "rpc-child.mjs", "plugin-context.mjs", "settings-schema.mjs"];
const PROBE_OK = "cgs-plugin-isolated";

const linuxProbe = `
import { readlinkSync } from "node:fs";
for (const [kind, ns] of Object.entries(probe.namespaces)) {
  if (readlinkSync("/proc/self/ns/" + kind) === ns) throw new Error("Shared namespace: " + kind);
}
const status = readFileSync("/proc/self/status", "utf8");
if (!/^CapEff:\\s+0+$/m.test(status)) throw new Error("Sandbox retained capabilities");
blockedFile(() => readFileSync("/etc/passwd"));
`;
const macProbe = `blockedFile(() => readFileSync("/etc/passwd"));`;
const windowsProbe = String.raw`
// Windows may redirect local app data and temp paths into this profile's AC directory.
const acRoot = probe.appContainerRoot.toLowerCase();
const acPrefix = acRoot + path.win32.sep;
const required = new Set(["USERPROFILE", "TEMP", "TMP"]);
for (const [name, value] of Object.entries(process.env)) {
  const key = name.toUpperCase();
  if (key === "USERPROFILE" || key === "TEMP" || key === "TMP") {
    required.delete(key);
    if (value === probe.dataDir) continue;
  } else if (key !== "LOCALAPPDATA") {
    continue;
  }
  // Reject dot/space suffixes that Win32 may interpret differently from path.normalize.
  if (key !== "USERPROFILE" && path.win32.isAbsolute(value) && !/[ .](?:[\\/]|$)/.test(value)) {
    const redirected = path.win32.normalize(value).toLowerCase();
    if (redirected === acRoot || redirected.startsWith(acPrefix)) continue;
  }
  throw new Error("Host environment exposed: " + key);
}
if (required.size) throw new Error("Missing sandbox environment: " + [...required].join(", "));
`;

function probeSource(platformChecks, windows) {
  const tcpDeniedErrors = ["EACCES", "EPERM", "ECONNREFUSED"];
  if (!windows) tcpDeniedErrors.push("EADDRNOTAVAIL", "ENETUNREACH", "EHOSTUNREACH");

  // Winsock can report a successful UDP send even when AppContainer drops the packet.
  return `
import { spawn } from "node:child_process";
${windows ? "" : 'import { createSocket } from "node:dgram";\n'}import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
const probe = JSON.parse(process.argv.at(-1));
function blockedFile(action) {
  try { action(); } catch (error) {
    if (["EACCES", "EPERM", "ENOENT", "EROFS", "ENOTDIR"].includes(error.code)) return;
    throw error;
  }
  throw new Error("Sandbox exposed a file outside the permitted access");
}
if (process.env.HOME !== probe.dataDir || Object.keys(process.env).some((key) => !probe.env.includes(key.toUpperCase()))) {
  throw new Error("Sandbox exposed host environment");
}
${platformChecks}
blockedFile(() => readFileSync(probe.hostFile));
blockedFile(() => writeFileSync(probe.hostFile, "outside write", { flag: "a" }));
blockedFile(() => writeFileSync(path.join(process.cwd(), "not-writable"), "outside write", { flag: "wx" }));
writeFileSync(path.join(probe.dataDir, probe.marker), "ok", { flag: "wx" });
for (const host of probe.addresses) {
  await new Promise((resolve, reject) => {
    const socket = connect({ host, port: probe.port });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error); else resolve();
    };
    socket.once("error", (error) => finish(${JSON.stringify(tcpDeniedErrors)}.includes(error.code) ? null : error));
    socket.once("connect", () => finish(new Error("Sandbox established a direct TCP connection")));
    // AppContainer traffic can be dropped without a Winsock error; a connect that cannot complete is isolation.
    socket.setTimeout(3_000, () => finish(null));
  });${windows ? "" : `
  await new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    const finish = (error) => {
      if (socket.listenerCount("error")) {
        socket.removeListener("error", finish);
        try { socket.close(); } catch { /* never opened */ }
        if (error && ["EACCES", "EPERM", "EADDRNOTAVAIL", "ENETUNREACH", "EHOSTUNREACH"].includes(error.code)) resolve();
        else reject(error ?? new Error("Sandbox sent a direct UDP packet"));
      }
    };
    socket.on("error", finish);
    socket.send("probe", probe.port, host, finish);
  });`}
}
await new Promise((resolve, reject) => {
  // The executable is the running Bun, not a binary that might simply be absent from the sandbox.
  const denied = (error) => {
    // Bun on Windows reports a blocked AppContainer spawn as EUNKNOWN (uv errno -4094), not EACCES.
    if (!["EACCES", "EPERM", "ENOTSUP", "UNKNOWN", "EUNKNOWN"].includes(error.code)) reject(error);
    else resolve();
  };
  try {
    const child = spawn(probe.bun, ["--no-env-file", "-e", "0"], { stdio: "inherit", windowsHide: true });
    child.once("error", denied);
    child.once("spawn", () => reject(new Error("Sandbox started another process")));
  } catch (error) {
    denied(error);
  }
});
console.log(${JSON.stringify(PROBE_OK)});
`;
}

function isFile(file) {
  try {
    return file && fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  } catch {
    return false;
  }
}

export function resolvePluginBun(resolveBun) {
  if (process.platform !== "win32") return resolveBun();
  const bundled = process.resourcesPath && path.join(process.resourcesPath, "tools", "bun.exe");
  if (isFile(bundled)) return bundled;
  const bun = resolveBun();
  if (bun && path.basename(bun).toLowerCase() === "bun.exe") return bun;
}

// Bubblewrap still creates the namespaces; this filter allows Bun threads but not independent
// processes. glibc must receive ENOSYS for clone3 so its thread creation retries with clone.
function linuxSeccomp() {
  const spec = {
    x64: { arch: 0xc000003e, clone: 56, fork: [57, 58], socket: 41 },
    arm64: { arch: 0xc00000b7, clone: 220, fork: [], socket: 198 },
  }[process.arch];
  if (!spec) throw pluginError("sandbox_unsupported_platform");
  const load = (offset) => [0x20, 0, 0, offset];
  const eq = (value, yes, no) => [0x15, yes, no, value];
  const bits = (value, yes, no) => [0x45, yes, no, value];
  const ret = (value) => [0x06, 0, 0, value];
  const deny = ret(0x50001); // EPERM
  const allow = ret(0x7fff0000);
  const program = [
    load(4), eq(spec.arch, 1, 0), ret(0x80000000),
    load(0), bits(0x40000000, 0, 1), deny, // x32 syscalls must not bypass native x64 checks.
    eq(435, 0, 1), ret(0x50026), // clone3 -> ENOSYS
    ...spec.fork.flatMap((nr) => [eq(nr, 0, 1), deny]),
    eq(spec.clone, 0, 4), load(16), bits(0x00010000, 1, 0), deny, allow, // CLONE_THREAD
    eq(spec.socket, 0, 4), load(16), eq(2, 1, 0), eq(10, 0, 1), deny, allow, // AF_INET/AF_INET6
  ];
  const buf = Buffer.alloc(program.length * 8);
  for (const [i, [op, jt, jf, value]] of program.entries()) {
    const offset = i * 8;
    buf.writeUInt16LE(op, offset);
    buf[offset + 2] = jt;
    buf[offset + 3] = jf;
    buf.writeUInt32LE(value, offset + 4);
  }
  // Bash printf emits the binary policy into a private FD, leaving the broker's stdin untouched.
  return Array.from(buf, (byte) => `\\0${byte.toString(8).padStart(3, "0")}`).join("");
}

async function linuxBackend(bun, runtimeDir) {
  const filter = linuxSeccomp();
  const result = await runProcess({ command: "/usr/bin/ldd", args: [bun], timeoutMs: 2_000, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
  if (result.code !== 0 || result.stdout.includes("not found")) throw new Error("Bun library discovery failed");
  const libraries = result.stdout.split("\n").map((line) => /^\s*(?:\S+\s+=>\s+)?(\/\S+)\s+\(0x[0-9a-f]+\)/.exec(line)?.[1]).filter(Boolean);
  if (!libraries.some((file) => /\/ld[^/]*\.so/.test(file))) throw new Error("Bun dynamic loader not found");
  const baseArgs = [
    "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--seccomp", "3",
    "--cap-drop", "ALL", "--clearenv", "--setenv", "PATH", "", "--setenv", "HOME", "/data",
    "--setenv", "TMPDIR", "/tmp", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--ro-bind", bun, LINUX_BUN,
  ];
  for (const file of libraries) baseArgs.push("--ro-bind", file, file);
  for (const name of FILES) baseArgs.push("--ro-bind", path.join(runtimeDir, name), `/cgs/${name}`);
  return {
    checks: linuxProbe, bun: LINUX_BUN, runtime: "/cgs", bundle: "/bundle", data: "/data",
    envKeys: ["HOME", "PATH", "TMPDIR", "PWD"],
    namespaces: Object.fromEntries(["mnt", "net", "pid", "user"].map((kind) => [kind, fs.readlinkSync(`/proc/self/ns/${kind}`)])),
    launch(root, dataDir, args) {
      return {
        command: "/bin/bash", env: {},
        args: ["-c", `exec ${BWRAP} "$@" 3< <(printf '%b' "$0")`, filter, ...baseArgs,
          "--ro-bind", root, "/bundle", "--bind", dataDir, "/data", "--chdir", "/bundle", "--", LINUX_BUN, "--no-env-file", ...args],
      };
    },
  };
}

// The broker normally closes stdin on shutdown. A trusted external watcher also kills a worker
// that does not cooperate when its broker goes away. sandbox-exec execs Bun in the watched PID.
const MAC_WATCH = `
worker=$$
broker=$PPID
[ "$broker" -gt 1 ] || exit 125
started=$(/bin/ps -p "$worker" -o lstart=) || exit 125
(
  while kill -0 "$worker" 2>/dev/null; do
    if ! kill -0 "$broker" 2>/dev/null; then
      if [ "$(/bin/ps -p "$worker" -o lstart=)" = "$started" ]; then
        kill -KILL "$worker" 2>/dev/null
      fi
      exit
    fi
    /bin/sleep 1
  done
) </dev/null >/dev/null 2>&1 &
exec /usr/bin/env -i HOME="$HOME" TMPDIR="$TMPDIR" ${SANDBOX_EXEC} "$@"
`;

function macBackend(bun, runtimeDir) {
  return {
    checks: macProbe, bun, runtime: runtimeDir, envKeys: ["HOME", "TMPDIR", "PWD"],
    launch(root, dataDir, args) {
      // Use Seatbelt parameters so actual paths cannot be interpreted as SBPL source.
      const params = { BUN: bun, RUNTIME: runtimeDir, BUNDLE: root, DATA: dataDir, HOST_HOME: fs.realpathSync.native(os.homedir()) };
      const metadata = new Set();
      for (const file of [bun, runtimeDir, root, dataDir]) {
        for (let dir = path.dirname(file); !metadata.has(dir); dir = path.dirname(dir)) metadata.add(dir);
      }
      const parents = [...metadata].map((dir, i) => {
        params[`P${i}`] = dir;
        return `(literal (param "P${i}"))`;
      });
      const files = FILES.map((name, i) => {
        params[`F${i}`] = path.join(runtimeDir, name);
        return `(literal (param "F${i}"))`;
      });
      const profile = `
        (version 1)
        (deny default)
        (deny file-read* file-write* (subpath "/Users") (subpath (param "HOST_HOME")))
        (allow file-read-metadata file-test-existence
          (literal "/etc") (literal "/tmp") (literal "/var")
          (literal "/System/Volumes") (literal "/System/Volumes/Data")
          ${parents.join(" ")})
        ; dyld opens the root directory as an openat anchor, not just for metadata.
        (allow file-read-data (literal "/"))
        (allow file-read* file-test-existence file-map-executable
          (subpath "/System/Library") (subpath "/usr/lib") (subpath "/Library/Apple/System/Library")
          (subpath "/System/Cryptexes/OS/usr/lib")
          (subpath "/System/Cryptexes/OS/System/Library")
          (subpath "/System/Volumes/Preboot/Cryptexes/OS/usr/lib")
          (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library")
          (literal (param "BUN")))
        ; Read only the system locale and timezone data, not their parent trees.
        (allow file-read* file-test-existence
          (literal "/private/etc/localtime") (subpath "/private/var/db/timezone")
          (subpath "/usr/share/icu") (subpath "/usr/share/locale") (subpath "/usr/share/zoneinfo.default"))
        (allow file-read* file-test-existence
          (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom")
          (literal (param "RUNTIME")) ${files.join(" ")}
          (subpath (param "BUNDLE")) (subpath (param "DATA")))
        ; Bun may open /dev/null read-write to initialize stdio.
        (allow file-write-data (require-all (literal "/dev/null") (vnode-type CHARACTER-DEVICE)))
        (allow file-write* (subpath (param "DATA")))
        ; JavaScriptCore's JIT maps anonymous memory, not additional executable files.
        (allow dynamic-code-generation)
        (allow process-info-pidinfo (target self))
        (allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))
        (allow sysctl-read
          (sysctl-name "kern.osrelease") (sysctl-name "kern.osversion") (sysctl-name "kern.ostype")
          (sysctl-name "kern.osproductversion") (sysctl-name "kern.version") (sysctl-name "kern.boottime")
          (sysctl-name "kern.osvariant_status") (sysctl-name "kern.maxfilesperproc")
          (sysctl-name "sysctl.proc_cputype") (sysctl-name-prefix "hw."))
        (deny network*)
        (deny process-fork)
        (allow process-exec (literal (param "BUN")))
      `;
      return {
        command: "/bin/sh", cwd: root, env: { HOME: dataDir, TMPDIR: dataDir },
        args: ["-c", MAC_WATCH, "cgs-plugin-sandbox", ...Object.entries(params).flatMap(([key, value]) => ["-D", `${key}=${value}`]),
          "-p", profile, bun, "--no-env-file", ...args],
      };
    },
  };
}

export function windowsContainerName(dataDir) {
  return `cgs.plugin.${createHash("sha256").update(dataDir).digest("hex").slice(0, 48)}`;
}

function winLauncher(runtimeDir, resourcesPath) {
  return [
    resourcesPath && path.join(resourcesPath, "tools", WIN_LAUNCHER),
    path.resolve(runtimeDir, "..", "..", "build", "win-sandbox", WIN_LAUNCHER),
  ].find(isFile);
}

function windowsBackend(command, bun, runtimeDir) {
  return {
    checks: windowsProbe, bun, runtime: runtimeDir,
    envKeys: ["HOME", "LOCALAPPDATA", "PWD", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "WINDIR"],
    launch(root, dataDir, args) {
      const name = windowsContainerName(dataDir);
      return { command, env: {}, args: [name, bun, runtimeDir, root, dataDir, "--", "--no-env-file", ...args] };
    },
  };
}

async function probeBackend(backend, stateDir) {
  // Test against real host resources, but never read or modify any actual user data.
  const windows = process.platform === "win32";
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-plugin-probe-"));
  let acceptedTcp = false;
  const server = createServer((socket) => {
    if (windows) {
      acceptedTcp = true;
      socket.on("error", () => socket.destroy());
      socket.destroySoon();
    } else {
      socket.destroy();
    }
  });
  let host;
  let output;
  try {
    host = fs.mkdtempSync(path.join(os.homedir(), ".cgs-plugin-probe-"));
    const hostFile = path.join(fs.realpathSync.native(host), "host-only");
    fs.writeFileSync(hostFile, "host-only", { mode: 0o600 });
    const root = path.join(scratch, "bundle");
    // Reuse one distinct Windows probe SID. A new SID on every boot would grow the Bun/runtime ACLs.
    const data = windows ? path.join(stateDir, ".sandbox-probe-data") : path.join(scratch, "data");
    fs.mkdirSync(root);
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(data).isDirectory()) throw new Error("Probe data directory is not a regular directory");
    const dataDir = fs.realpathSync.native(data);
    const bundle = fs.realpathSync.native(root);
    const marker = path.basename(scratch);
    output = path.join(dataDir, marker);
    fs.writeFileSync(path.join(bundle, "probe.mjs"), probeSource(backend.checks, windows));
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "0.0.0.0", resolve);
    });
    const { port } = server.address();
    const nonLoopback = Object.values(os.networkInterfaces()).flat().find((address) => address.family === "IPv4" && !address.internal);
    const addresses = nonLoopback ? ["127.0.0.1", nonLoopback.address] : ["127.0.0.1"];
    if (windows) {
      // Winsock can report ECONNREFUSED for AppContainer isolation. Confirm the listener accepts both host routes.
      for (const address of addresses) {
        await new Promise((resolve, reject) => {
          const socket = connect({ host: address, port });
          socket.once("error", reject);
          // The listener's FIN confirms it accepted the connection.
          socket.once("end", resolve);
          socket.setTimeout(2_000, () => socket.destroy(new Error(`Host TCP probe timed out for ${address}:${port}`)));
          socket.resume();
        });
      }
      acceptedTcp = false;
    }
    const probe = {
      hostFile, port, marker, bun: backend.bun, dataDir: backend.data ?? dataDir, env: backend.envKeys,
      addresses,
      namespaces: backend.namespaces,
      appContainerRoot: windows ? path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Packages", windowsContainerName(dataDir), "AC",
      ) : undefined,
    };
    const spec = backend.launch(bundle, dataDir, [path.join(backend.bundle ?? bundle, "probe.mjs"), JSON.stringify(probe)]);
    // An AppContainer cold start on a loaded CI runner has measured over 8 s; Windows gets a wider budget.
    const result = await runProcess({ ...spec, timeoutMs: windows ? 20_000 : 8_000 });
    if (windows && acceptedTcp) throw new Error("Sandbox reached the host TCP listener");
    if (result.code !== 0 || result.stdout.trim() !== PROBE_OK) {
      const status = result.timedOut ? "timed out" : result.error ? `could not start: ${result.error}`
        : result.signal ? `terminated by ${result.signal}` : `exited with status ${result.code} without confirming isolation`;
      const stderr = result.stderr.trim();
      throw new Error(`Isolation probe ${status}${stderr ? `\n${stderr}` : ""}`);
    }
    if (fs.readFileSync(output, "utf8") !== "ok") throw new Error("Probe data directory was not writable");
  } finally {
    server.close();
    if (output) fs.rmSync(output, { force: true });
    if (host) fs.rmSync(host, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Grant the plugin's Windows scopes before Bun runs; grant-only invocation with no Bun arguments. */
export async function prepareSandboxAcls({ runtimeDir, bun, pluginRoot, dataDir, resourcesPath = process.resourcesPath }) {
  if (process.platform !== "win32") return;
  const launcher = winLauncher(runtimeDir, resourcesPath);
  if (!isFile(launcher)) throw new Error("The Windows sandbox launcher is missing");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const result = await runProcess({
    command: fs.realpathSync.native(launcher),
    env: {},
    args: [
      windowsContainerName(fs.realpathSync.native(dataDir)),
      fs.realpathSync.native(bun),
      fs.realpathSync.native(runtimeDir),
      fs.realpathSync.native(pluginRoot),
      fs.realpathSync.native(dataDir),
      "--",
    ],
    timeoutMs: 20_000,
  });
  if (result.code !== 0) {
    const detail = result.timedOut ? "timed out" : result.stderr.trim() || `exit ${result.code}`;
    throw new Error(`The Windows plugin sandbox ACL pass failed: ${detail}`);
  }
}

/** Verify the platform boundary independently of plugin code. Never fall back to direct loading. */
export function createPluginSandbox(runtimeDir, resolveBun, { stateDir = os.tmpdir(), resourcesPath = process.resourcesPath } = {}) {
  const platform = process.platform;
  let cached;
  async function verifiedBackend() {
    const launcher = platform === "linux" ? BWRAP : platform === "darwin" ? SANDBOX_EXEC : platform === "win32" && winLauncher(runtimeDir, resourcesPath);
    if (!isFile(launcher) || (platform === "linux" && !isFile("/bin/bash"))) throw pluginError("sandbox_unsupported_platform");
    const resolvedBun = resolveBun();
    if (!resolvedBun) throw pluginError("bun_not_found");
    try {
      const bun = fs.realpathSync.native(resolvedBun);
      const identity = [bun, launcher].map((file) => {
        const { dev, ino, size, mtimeMs, ctimeMs } = fs.statSync(file);
        return [file, dev, ino, size, mtimeMs, ctimeMs];
      });
      // ACL grants can change creation/status time on Windows, so do not invalidate a successful probe for that.
      if (platform === "win32") for (const entry of identity) entry.pop();
      const key = JSON.stringify(identity);
      if (cached?.key === key) return await cached.pending;
      const runtime = fs.realpathSync.native(runtimeDir);
      const pending = (async () => {
        const backend = platform === "linux" ? await linuxBackend(bun, runtime)
          : platform === "darwin" ? macBackend(bun, runtime)
          : windowsBackend(fs.realpathSync.native(launcher), bun, runtime);
        await probeBackend(backend, stateDir);
        return backend;
      })();
      cached = { key, pending };
      try {
        return await pending;
      } catch (error) {
        if (cached?.pending === pending) cached = undefined;
        // Renderer IPC retains the error code, not its diagnostic cause.
        if (platform === "darwin") console.error("macOS plugin sandbox probe failed:", error);
        throw error;
      }
    } catch (error) {
      if (error.code === "sandbox_unsupported_platform") throw error;
      throw pluginError("sandbox_probe_failed", {}, { cause: error });
    }
  }

  return {
    async check() { await verifiedBackend(); },
    async command(plugin, dataDir, idleMs) {
      const backend = await verifiedBackend();
      const root = fs.realpathSync.native(plugin.root);
      const data = fs.realpathSync.native(dataDir);
      const entry = path.relative(root, fs.realpathSync.native(plugin.entry));
      if (!entry || entry === ".." || entry.startsWith(`..${path.sep}`) || path.isAbsolute(entry)) {
        throw pluginError("invalid_manifest");
      }
      return {
        ...backend.launch(root, data, [path.join(backend.runtime, "host.mjs"), String(idleMs), "--sandboxed"]),
        entry: path.join(backend.bundle ?? root, entry),
        dataDir: backend.data ?? data,
      };
    },
  };
}
