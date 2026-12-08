// CLI bootstrap (ADR 0052): shadow detection, the install plan, and the real install path against fake
// bun/cgs shell scripts in a temporary PATH. Nothing here touches the machine's real bun install or ~/.cgs.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { deflateRawSync } from "node:zlib";
import { afterEach, expect, test, vi } from "vitest";
import { bunAssetName, readZipEntry } from "../../desktop/bun-install.mjs";
import {
  classifyInstallFailure,
  createCliSync,
  detectDaemon,
  inspectInstall,
  markerPath,
  parseVersionOutput,
} from "../../desktop/cli-sync.mjs";
import { versionFromTag } from "../../desktop/cli-release.mjs";

const dirs = [];
function tempDir(prefix = "cgs-cli-sync-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("the version is read from cgs/<version> or a bare version", () => {
  expect(parseVersionOutput("cgs/19.2.1-cgs.5.3")).toBe("19.2.1-cgs.5.3");
  expect(parseVersionOutput("19.2.1-cgs.5.3\n")).toBe("19.2.1-cgs.5.3");
  expect(parseVersionOutput("something else")).toBeUndefined();
});

/** statSync/accessSync over a fixed set of files; realpathSync maps the paths a fixture wants. */
function fakeFs({ files = [], links = {} } = {}) {
  const set = new Set(files);
  return {
    statSync(candidate) {
      if (!set.has(candidate)) throw new Error("ENOENT");
      return { isFile: () => true };
    },
    accessSync(candidate) {
      if (!set.has(candidate)) throw new Error("EACCES");
    },
    realpathSync(candidate) {
      return links[candidate] ?? candidate;
    },
    existsSync(candidate) {
      return set.has(candidate);
    },
  };
}

test("every executable cgs is found; the primary bun-global copy wins", () => {
  const found = inspectInstall({
    env: { BUN_INSTALL: "/opt/bun", PATH: "/usr/local/bin:/opt/bun/bin" },
    home: "/home/u",
    fs: fakeFs({
      files: ["/opt/bun/bin/cgs", "/home/u/.bun/bin/cgs", "/usr/local/bin/cgs"],
      links: {
        "/opt/bun/bin/cgs": "/opt/bun/install/global/node_modules/@cicori/cgs/scripts/cgs.ts",
        "/home/u/.bun/bin/cgs": "/home/u/.bun/install/global/node_modules/@cicori/cgs/scripts/cgs.ts",
        "/usr/local/bin/cgs": "/usr/local/bin/cgs",
      },
    }),
  });
  expect(found.winner.path).toBe("/opt/bun/bin/cgs");
  expect(found.winner.bunGlobal).toBe(true);
  expect(found.shadowed).toEqual(["/home/u/.bun/bin/cgs", "/usr/local/bin/cgs"]);
  const second = found.entries.find((entry) => entry.path === "/home/u/.bun/bin/cgs");
  expect(second?.bunGlobal).toBe(false);
});

test("an unrelated CLI error does not trigger Bun installation", async () => {
  const fake = fakeInstall({ version: "19.2.1-cgs.5.4", bun: false });
  writeFileSync(fake.cgs, "#!/bin/sh\necho cgs/19.2.1-cgs.5.4\necho 'native module failed' >&2\nexit 1\n");
  const release = fakeRelease();
  const sync = createCliSync({ env: fake.env, home: fake.root, fetch: release.fetch, bunPin: release.pin });
  expect(await sync.start()).toMatchObject({ phase: "error", code: "version_unreadable", log: expect.stringContaining("native module failed") });
  expect(release.urls).toEqual([]);
});

test("offline installs are told apart from other failures", () => {
  expect(classifyInstallFailure("error: Failed to fetch @cicori/cgs: ENOTFOUND registry.npmjs.org")).toBe("offline");
  expect(classifyInstallFailure("error: EACCES: permission denied")).toBe("install_failed");
});

test("a daemon needs its lock and db, and then a listening socket", async () => {
  const root = tempDir();
  const daemonDir = path.join(root, ".cgs", "run", "daemon");
  mkdirSync(daemonDir, { recursive: true });
  const env = {};
  const home = root;
  expect((await detectDaemon({ home, env, fs: fakeFs(), probe: async () => true })).running).toBe(false);
  writeFileSync(path.join(daemonDir, "daemon.lock"), "");
  writeFileSync(path.join(daemonDir, "daemon.db"), "");
  expect((await detectDaemon({ home, env, fs: fakeFs({ files: [path.join(daemonDir, "daemon.lock"), path.join(daemonDir, "daemon.db")] }), probe: async () => true })).running).toBe(true);
  expect((await detectDaemon({ home, env, fs: fakeFs({ files: [path.join(daemonDir, "daemon.lock"), path.join(daemonDir, "daemon.db")] }), probe: async () => false })).running).toBe(false);
});

// --- fake executables ----------------------------------------------------------------------------------------------

/** A fake bun install: `<root>/bin/{bun,cgs}` shell scripts, plus whatever `cgs` prints for --version. */
function fakeInstall({ version, bun = true, bunShim = false } = {}) {
  const root = tempDir();
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const cgs = path.join(bin, "cgs");
  if (version) {
    if (bunShim) {
      const script = path.join(root, "cgs.ts");
      writeFileSync(script, `#!/usr/bin/env bun\necho cgs/${version}\n`, { mode: 0o755 });
      symlinkSync(script, cgs);
    } else {
      writeFileSync(cgs, `#!/bin/sh\necho cgs/${version}\n`, { mode: 0o755 });
    }
  }
  if (bun) {
    writeFileSync(
      path.join(bin, "bun"),
      `#!/bin/sh
log="$BUN_INSTALL/bun.log"
echo "$@" >> "$log"
if [ "$1" = "add" ] && [ "$2" = "-g" ]; then
  printf '#!/bin/sh\\necho cgs/19.2.1-cgs.5.4\\n' > "$BUN_INSTALL/bin/cgs"
  chmod +x "$BUN_INSTALL/bin/cgs"
  echo "installed $3"
  exit 0
fi
exit 1
`,
    );
    chmodSync(path.join(bin, "bun"), 0o755);
  }
  return { root, bin, cgs, env: { HOME: root, BUN_INSTALL: root, PATH: `${bin}:/usr/bin:/bin`, PI_CONFIG_DIR: ".cgs" } };
}

const app = { getVersion: () => "0.3.0", getPath: (key) => (key === "exe" ? "/opt/cgs-desktop" : tempDir()) };

test("AppImage reuses a CLI and Bun visible only through Bash initialization", async () => {
  const fake = fakeInstall({ version: "19.2.1-cgs.5.4" });
  const home = tempDir();
  writeFileSync(path.join(home, ".bashrc"), `export PATH=${JSON.stringify(fake.bin)}:$PATH\n`);
  const sync = createCliSync({
    app, home, platform: "linux", resourcesPath: home,
    env: { HOME: home, APPIMAGE: "/opt/CGS.AppImage", PATH: "/usr/bin:/bin" },
    chooseBun: () => { throw new Error("must not prompt when Bash finds Bun"); },
  });
  expect(await sync.start()).toMatchObject({ phase: "ready", cgs: fake.cgs });
});

test("AppImage does not download Bun when installation is declined", async () => {
  const home = tempDir();
  const sync = createCliSync({
    app, home, platform: "linux", resourcesPath: home,
    env: { HOME: home, APPIMAGE: "/opt/CGS.AppImage", PATH: home },
    chooseBun: async () => undefined,
    fetch: () => { throw new Error("must not download without consent"); },
  });
  expect(await sync.start()).toMatchObject({ phase: "error", code: "bun_missing" });
});

function spawnReply(code, stdout = "") {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  queueMicrotask(() => {
    child.stdout.end(stdout);
    child.emit("close", code);
  });
  return child;
}

test.each([undefined, "/opt/homebrew/bin/zsh"])("macOS reuses Bun and the CLI found via zsh (SHELL=%s)", async (SHELL) => {
  const home = "/Users/test";
  const bin = path.join(home, "shell bin");
  const bun = path.join(bin, "bun");
  const cgs = path.join(bin, "cgs");
  const spawn = vi.fn()
    .mockImplementationOnce(() => spawnReply(0, `Welcome!\n${bun}\n`))
    .mockImplementationOnce(() => spawnReply(0, "cgs/19.2.1-cgs.5.4\n"));
  const chooseBun = vi.fn();
  const sync = createCliSync({
    app, home, platform: "darwin", env: { PATH: "", SHELL }, spawn, chooseBun, fs: fakeFs({ files: [bun, cgs] }),
  });
  expect(await sync.start()).toMatchObject({ phase: "ready", cgs, managed: false });
  expect(spawn.mock.calls.map(([command, args]) => [command, args])).toEqual([
    ["/bin/zsh", ["-ilc", "command -v bun"]],
    [cgs, ["--version"]],
  ]);
  expect(spawn.mock.calls[0][2].env.HOME).toBe(home);
  expect(sync.sidecarEnvironment().PATH.split(":")[0]).toBe(bin);
  expect(chooseBun).not.toHaveBeenCalled();
});

test("macOS uses BUN_INSTALL before probing zsh", async () => {
  const home = "/Users/test";
  const bun = path.join(home, "bun install", "bin", "bun");
  const spawn = vi.fn(() => spawnReply(1));
  const chooseBun = vi.fn();
  const sync = createCliSync({
    app, home, platform: "darwin", env: { BUN_INSTALL: path.dirname(path.dirname(bun)), PATH: "" },
    spawn, chooseBun, fs: fakeFs({ files: [bun] }),
  });
  expect(await sync.start()).toMatchObject({ phase: "error", code: "install_failed" });
  expect(spawn).toHaveBeenCalledExactlyOnceWith(bun, ["add", "-g", "@cicori/cgs"], expect.anything());
  expect(chooseBun).not.toHaveBeenCalled();
});

test("macOS neither uses bundled Bun nor downloads it without consent", async () => {
  const home = "/Users/test";
  const resourcesPath = path.join(home, "Resources");
  const spawn = vi.fn(() => spawnReply(0, "bun is an alias\n"));
  const chooseBun = vi.fn();
  const fetch = vi.fn();
  const sync = createCliSync({
    app, home, platform: "darwin", resourcesPath, env: { PATH: "" }, spawn, chooseBun, fetch,
    fs: fakeFs({ files: [path.join(resourcesPath, "tools", "bun")] }),
  });
  expect(await sync.start()).toMatchObject({ phase: "error", code: "bun_missing" });
  expect(spawn).toHaveBeenCalledExactlyOnceWith("/bin/zsh", ["-ilc", "command -v bun"], expect.anything());
  expect(chooseBun).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

test("a missing CLI is installed with bun and the marker is written", async () => {
  const fake = fakeInstall({ version: undefined });
  const sync = createCliSync({ app, env: fake.env, home: fake.root });
  const state = await sync.start();
  expect(state.phase).toBe("ready");
  expect(state.version).toBe("19.2.1-cgs.5.4");
  expect(state.cgs).toBe(fake.cgs);
  expect(readFileSync(path.join(fake.root, "bun.log"), "utf8").trim()).toBe("add -g @cicori/cgs");
  const marker = JSON.parse(readFileSync(markerPath({ home: fake.root, env: fake.env }), "utf8"));
  expect(marker).toMatchObject({ desktop: "/opt/cgs-desktop", version: "0.3.0" });
});

test.each(["19.2.1-cgs.5.3", "20.0.0-cgs.6.1"])("working CLI %s is used even without Bun", async (version) => {
  const fake = fakeInstall({ version, bun: false });
  fake.env.PATH = fake.bin;
  const sync = createCliSync({ app, env: fake.env, home: fake.root });
  const state = await sync.start();
  expect(state).toMatchObject({ phase: "ready", version, cgs: fake.cgs });
  expect(existsSync(path.join(fake.root, "bun.log"))).toBe(false);
});

test("the AppImage Bun runs the CLI even after the mount is gone", async () => {
  const fake = fakeInstall({ version: "19.2.1-cgs.5.4", bun: false, bunShim: true });
  fake.env.APPIMAGE = path.join(fake.root, "desktop.AppImage");
  fake.env.APPDIR = path.join(realpathSync(fake.root), "mount");
  const resourcesPath = path.join(fake.env.APPDIR, "resources");
  const tools = path.join(resourcesPath, "tools");
  mkdirSync(tools, { recursive: true });
  writeFileSync(path.join(tools, "bun"), '#!/bin/sh\nexec /bin/sh "$@"\n', { mode: 0o755 });
  fake.env.PATH = tools;
  const sync = createCliSync({ app, env: fake.env, home: fake.root, platform: "linux", resourcesPath });
  expect(await sync.start()).toMatchObject({ phase: "ready", cgs: fake.cgs, version: "19.2.1-cgs.5.4" });
  rmSync(fake.env.APPDIR, { recursive: true });
  const restarted = createCliSync({ app, env: sync.sidecarEnvironment(), home: fake.root, platform: "linux", resourcesPath });
  expect(await restarted.start()).toMatchObject({ phase: "ready", cgs: fake.cgs });
});

test("where bun cannot be installed, no bun and no CLI is bun_missing with the instructions detail", async () => {
  const fake = fakeInstall({ version: undefined, bun: false });
  const sync = createCliSync({ app, env: fake.env, home: fake.root, platform: "win32" });
  const state = await sync.start();
  expect(state.phase).toBe("error");
  expect(state.code).toBe("bun_missing");
  expect(state.detail).toContain("Install bun");
});

// --- installing bun ------------------------------------------------------------------------------------------------

/** A zip with one entry; `deflate` picks method 8 over stored. The reader does not check CRCs (the pinned SHA-256 covers the bytes). */
function zipOf(name, data, deflate = false) {
  const packed = deflate ? deflateRawSync(data) : data;
  const method = deflate ? 8 : 0;
  const nameBytes = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE(0, 42);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBytes.length, 12);
  end.writeUInt32LE(local.length + nameBytes.length + packed.length, 16);
  return Buffer.concat([local, nameBytes, packed, central, nameBytes, end]);
}

const FAKE_BUN_SCRIPT = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.4.4; exit 0; fi
echo "$@" >> "$BUN_INSTALL/bun.log"
if [ "$1" = "add" ] && [ "$2" = "-g" ]; then
  printf '#!/bin/sh\\n[ "$(command -v bun)" = "$BUN_INSTALL/bin/bun" ] || exit 1\\necho cgs/19.2.1-cgs.5.4\\n' > "$BUN_INSTALL/bin/cgs"
  chmod +x "$BUN_INSTALL/bin/cgs"
  echo "installed $3"
  exit 0
fi
exit 1
`;

const ASSETS = ["bun-linux-x64", "bun-linux-x64-baseline", "bun-linux-aarch64", "bun-darwin-x64", "bun-darwin-x64-baseline", "bun-darwin-aarch64"];

/** A release host serving a zip for whichever asset the URL names, and the pin that matches those zips. */
function fakeRelease({ script = FAKE_BUN_SCRIPT, tamper = false } = {}) {
  const zips = new Map(ASSETS.map((asset) => [asset, zipOf(`${asset}/bun`, Buffer.from(script), true)]));
  const pin = { version: "1.4.4", sha256: Object.fromEntries(ASSETS.map((asset) => [asset, createHash("sha256").update(zips.get(asset)).digest("hex")])) };
  const urls = [];
  const fetch = async (url) => {
    urls.push(String(url));
    const asset = /\/(bun-[a-z0-9-]+)\.zip$/.exec(String(url))?.[1];
    const zip = zips.get(asset);
    if (!zip) return new Response("", { status: 404 });
    const body = tamper ? Buffer.concat([zip, Buffer.from("x")]) : zip;
    return new Response(body, { headers: { "content-length": String(body.length) } });
  };
  return { pin, fetch, urls };
}

test("the bun asset follows the platform, and x64 without AVX2 takes the baseline build", () => {
  expect(bunAssetName({ platform: "linux", arch: "x64", avx2: true })).toBe("bun-linux-x64");
  expect(bunAssetName({ platform: "linux", arch: "x64", avx2: false })).toBe("bun-linux-x64-baseline");
  expect(bunAssetName({ platform: "darwin", arch: "x64", avx2: false })).toBe("bun-darwin-x64-baseline");
  expect(bunAssetName({ platform: "darwin", arch: "arm64" })).toBe("bun-darwin-aarch64");
  expect(bunAssetName({ platform: "win32", arch: "x64", avx2: true })).toBeUndefined();
});

test("a zip entry is read stored or deflated, and a missing one is an error", () => {
  const data = Buffer.from("0123456789".repeat(50));
  expect(readZipEntry(zipOf("a/bun", data), "a/bun").equals(data)).toBe(true);
  expect(readZipEntry(zipOf("a/bun", data, true), "a/bun").equals(data)).toBe(true);
  expect(() => readZipEntry(zipOf("a/bun", data), "b/bun")).toThrow("not in the archive");
});

test("no bun on PATH: the pinned bun is downloaded and runs the installed CLI shim on first launch", async () => {
  const fake = fakeInstall({ version: undefined, bun: false });
  fake.env.PATH = "/usr/bin:/bin";
  const release = fakeRelease();
  const sync = createCliSync({ app, env: fake.env, home: fake.root, platform: "linux", bunPin: release.pin, fetch: release.fetch, arch: "arm64" });
  const state = await sync.start();
  expect(state.phase).toBe("ready");
  expect(release.urls).toHaveLength(1);
  expect(release.urls[0]).toContain("/bun-v1.4.4/");
  expect(existsSync(path.join(fake.root, "bin", "bun"))).toBe(true);
  expect(readFileSync(path.join(fake.root, "bun.log"), "utf8").trim()).toBe("add -g @cicori/cgs");
});

test("when no Bun is packaged, bootstrap repairs the missing runtime of an existing Bun CLI", async () => {
  const fake = fakeInstall({ version: "19.2.1-cgs.5.4", bun: false, bunShim: true });
  const release = fakeRelease({ script: '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.4.4; exit 0; fi\nexec /bin/sh "$@"\n' });
  const sync = createCliSync({ app, env: fake.env, home: fake.root, platform: "linux", bunPin: release.pin, fetch: release.fetch, arch: "arm64" });
  expect(await sync.start()).toMatchObject({ phase: "ready", cgs: fake.cgs, version: "19.2.1-cgs.5.4" });
  expect(release.urls).toHaveLength(1);
});

test("a bun the user already has is used as it is: nothing is downloaded", async () => {
  const fake = fakeInstall({ version: undefined });
  const sync = createCliSync({
    app,
    env: fake.env,
    home: fake.root,
    bunPin: fakeRelease().pin,
    fetch: async () => {
      throw new Error("must not download");
    },
  });
  expect((await sync.start()).phase).toBe("ready");
});

test("a download that does not match the pinned checksum installs nothing", async () => {
  const fake = fakeInstall({ version: undefined, bun: false });
  const release = fakeRelease({ tamper: true });
  const sync = createCliSync({ app, env: fake.env, home: fake.root, platform: "linux", bunPin: release.pin, fetch: release.fetch, arch: "arm64" });
  const state = await sync.start();
  expect(state.phase).toBe("error");
  expect(state.code).toBe("bun_install_failed");
  expect(state.log).toContain("pinned checksum");
  expect(existsSync(path.join(fake.root, "bin", "bun"))).toBe(false);
});

test("an unreachable host is reported as offline", async () => {
  const fake = fakeInstall({ version: undefined, bun: false });
  const sync = createCliSync({
    app,
    env: fake.env,
    home: fake.root,
    platform: "linux",
    bunPin: fakeRelease().pin,
    arch: "arm64",
    fetch: async () => {
      throw new TypeError("fetch failed");
    },
  });
  const state = await sync.start();
  expect(state.code).toBe("offline");
});

test("a downloaded bun that does not run is removed, so a retry downloads again", async () => {
  const fake = fakeInstall({ version: undefined, bun: false });
  const release = fakeRelease({ script: "#!/bin/sh\nexit 4\n" });
  const sync = createCliSync({ app, env: fake.env, home: fake.root, platform: "linux", bunPin: release.pin, fetch: release.fetch, arch: "arm64" });
  const state = await sync.start();
  expect(state.code).toBe("bun_install_failed");
  expect(existsSync(path.join(fake.root, "bin", "bun"))).toBe(false);
});

// --- restarting the daemon -----------------------------------------------------------------------------------------

test("installing a missing CLI never contacts or stops an orphaned daemon", async () => {
  const fake = fakeInstall();
  const daemon = path.join(fake.root, ".cgs", "run", "daemon");
  mkdirSync(daemon, { recursive: true });
  writeFileSync(path.join(daemon, "daemon.lock"), "");
  writeFileSync(path.join(daemon, "daemon.db"), "");
  const connection = vi.fn((socket) => socket.destroy());
  const server = net.createServer(connection);
  await new Promise((resolve) => server.listen(path.join(daemon, "daemon.sock"), resolve));
  try {
    let asked = 0;
    const sync = createCliSync({ app, env: fake.env, home: fake.root, confirmRestart: async () => (asked += 1, false) });
    const state = await sync.start();
    expect(asked).toBe(0);
    expect(connection).not.toHaveBeenCalled();
    expect(state.phase).toBe("ready");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// --- upgrading the managed core (ADR 0058) --------------------------------------------------------------------------

test("an upgrade stops the host first, installs the pinned version and reports the new one", async () => {
  const fake = fakeInstall({ version: "19.2.1-cgs.5.3" });
  const sync = createCliSync({ app, env: fake.env, home: fake.root, confirmRestart: async () => true });
  await sync.start();
  let installedBeforeStop;
  const state = await sync.upgrade({ version: "19.2.1-cgs.5.4", beforeInstall: async () => { installedBeforeStop = existsSync(path.join(fake.root, "bun.log")); } });
  expect(installedBeforeStop).toBe(false);
  expect(readFileSync(path.join(fake.root, "bun.log"), "utf8").trim()).toBe("add -g @cicori/cgs@19.2.1-cgs.5.4");
  expect(state).toMatchObject({ phase: "ready", version: "19.2.1-cgs.5.4", managed: true });
});

test("declining the restart leaves the core and the host alone", async () => {
  const fake = fakeInstall({ version: "19.2.1-cgs.5.3" });
  const sync = createCliSync({ app, env: fake.env, home: fake.root, confirmRestart: async () => false });
  await sync.start();
  const beforeInstall = vi.fn();
  const state = await sync.upgrade({ version: "19.2.1-cgs.5.4", beforeInstall });
  expect(beforeInstall).not.toHaveBeenCalled();
  expect(state).toMatchObject({ phase: "ready", version: "19.2.1-cgs.5.3" });
  expect(existsSync(path.join(fake.root, "bun.log"))).toBe(false);
});

test("a CLI the user chose with CGS_BIN is not upgradable", async () => {
  const fake = fakeInstall({ version: "19.2.1-cgs.5.3" });
  const sync = createCliSync({ app, env: { ...fake.env, CGS_BIN: fake.cgs }, home: fake.root });
  await sync.start();
  await expect(sync.upgrade({ version: "19.2.1-cgs.5.4" })).rejects.toThrow("not_upgradable");
});

// --- Windows first install: version from the newest GitHub Release, registries filtered by it (ADR 0053) ----------

const RELEASE_API = "https://api.github.com/repos/CicoriOS/cgscli/releases/latest";
const RELEASE_PAGE = "https://github.com/CicoriOS/cgscli/releases/latest";
const REGISTRIES = ["https://registry.npmmirror.com", "https://mirrors.cloud.tencent.com/npm", "https://registry.npmjs.org"];

/** A Response with the final URL a redirect would leave. */
function reply(status, body = "", url = "") {
  const response = new Response(body, { status });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

/** `bun` that logs its arguments and the registry it was told to use, then installs a `cgs` of the requested version. */
function installWinFake() {
  const fake = fakeInstall({ version: undefined });
  writeFileSync(
    path.join(fake.bin, "bun"),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.4.4; exit 0; fi
echo "$@ @ $BUN_CONFIG_REGISTRY" >> "$BUN_INSTALL/bun.log"
version="\${3##*@}"
printf '#!/bin/sh\\necho cgs/%s\\n' "$version" > "$BUN_INSTALL/bin/cgs"
chmod +x "$BUN_INSTALL/bin/cgs"
`,
  );
  chmodSync(path.join(fake.bin, "bun"), 0o755);
  return fake;
}

const stubToolchain = { ensure: async () => ({}), components: () => [], subscribe: () => {} };
const bunLog = (fake) => (existsSync(path.join(fake.root, "bun.log")) ? readFileSync(path.join(fake.root, "bun.log"), "utf8").trim() : undefined);

/** Release `tag` on GitHub; `has` lists the registries that carry its package. Every other URL answers 404. */
function world({ api = (tag) => reply(200, JSON.stringify({ tag_name: tag, draft: false, prerelease: false })), tag = "v19.2.1-cgs.5.5", has = REGISTRIES } = {}) {
  const urls = [];
  const version = tag.slice(1);
  const fetch = async (url) => {
    urls.push(url);
    if (url === RELEASE_API) return api(tag);
    if (url === RELEASE_PAGE) return reply(200, "", `https://github.com/CicoriOS/cgscli/releases/tag/${tag}`);
    const registry = REGISTRIES.find((candidate) => url === `${candidate}/@cicori%2Fcgs/${version}`);
    return registry && has.includes(registry) ? reply(200, "{}") : reply(404);
  };
  return { fetch, urls };
}

test.each([
  ["cgs.exe", "user"],
  ["cgs.cmd", "bundled"],
])("Windows: %s is bypassed by %s Bun for version reads and daemon handoff", async (shim, runtime) => {
  const home = realpathSync(tempDir());
  const bunRoot = path.join(home, ".bun");
  const bin = path.join(bunRoot, "bin");
  const resourcesPath = path.join(home, "app resources");
  const bun = path.join(runtime === "user" ? bin : path.join(resourcesPath, "tools"), "bun.exe");
  const cgs = path.join(bin, shim);
  const root = path.join(bunRoot, "install", "global", "node_modules", "@cicori", "cgs");
  const entry = path.join(root, "scripts", "cgs.ts");
  const desktop = path.join(root, "packages", "connect", "src", "desktop");
  const control = path.join(desktop, "daemon-control.ts");
  for (const file of [bun, cgs, entry, path.join(desktop, "sidecar.ts"), control]) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "");
  }
  const previous = "19.2.1-cgs.5.4";
  const version = "19.2.1-cgs.5.5";
  const daemon = { pid: 42, build: previous, startedAt: 1000 };
  const replies = [`cgs/${previous}`, JSON.stringify({ daemon }), "", "{}", "{}", "", `cgs/${version}`];
  const spawn = vi.fn(() => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      child.stdout.end(replies.shift());
      child.stderr.end();
      child.emit("close", 0);
    });
    return child;
  });
  const guardModule = path.join(home, "guarded-worker.mjs");
  const confirmRestart = vi.fn(async () => true);
  const sync = createCliSync({
    app, env: { PATH: "" }, platform: "win32", home, resourcesPath, guardModule, spawn, confirmRestart,
    toolchain: stubToolchain, fetch: world().fetch,
  });
  expect(await sync.start()).toMatchObject({ phase: "ready", cgs, version: previous, managed: true });
  expect(await sync.upgrade({ version })).toMatchObject({ phase: "ready", cgs, version, managed: true });
  expect(confirmRestart).toHaveBeenCalledWith({ daemon });
  const worker = [entry, "__cgs_worker_module", guardModule, "control", control];
  expect(spawn.mock.calls.map(([command, args]) => [command, args])).toEqual([
    [bun, [entry, "--version"]],
    [bun, [...worker, "status"]],
    [bun, [...worker, "shutdown", JSON.stringify(daemon)]],
    [bun, [...worker, "status"]],
    [bun, [...worker, "status"]],
    [bun, ["add", "-g", `@cicori/cgs@${version}`]],
    [bun, [entry, "--version"]],
  ]);
  for (const [, , options] of spawn.mock.calls) {
    expect(options.windowsHide).toBe(true);
    expect(options.shell).not.toBe(true);
  }
});

test("Windows: the newest release's version is installed, from a registry that has it even if its latest tag is stale", async () => {
  const fake = installWinFake();
  // npmmirror still has nothing newer than .5.3: it is not asked for `latest` and not allowed in the race.
  const net = world({ has: [REGISTRIES[1], REGISTRIES[2]] });
  // Both answer at once: with the clock fixed they tie, and the manifest's order decides, not the milliseconds between two fake answers.
  const sync = createCliSync({ app, env: fake.env, home: fake.root, toolchain: stubToolchain, fetch: net.fetch, now: () => 0 });
  const state = await sync.start();
  expect(state).toMatchObject({ phase: "ready", version: "19.2.1-cgs.5.5" });
  expect(bunLog(fake)).toBe(`add -g @cicori/cgs@19.2.1-cgs.5.5 @ ${REGISTRIES[1]}`);
  expect(net.urls.some((url) => url.endsWith("/latest") && url.startsWith("https://registry."))).toBe(false);
});

test("Windows: no registry has the newest release: an error, and no older version is installed", async () => {
  const fake = installWinFake();
  const net = world({ has: [] });
  const sync = createCliSync({ app, env: fake.env, home: fake.root, toolchain: stubToolchain, fetch: net.fetch });
  const state = await sync.start();
  expect(state).toMatchObject({ phase: "error", code: "cli_version_unavailable" });
  expect(bunLog(fake)).toBeUndefined();
});

test("Windows: when the GitHub API refuses, the release page gives the same answer; a prerelease is never taken", async () => {
  const limited = installWinFake();
  const viaPage = world({ api: () => reply(403, "rate limited") });
  const first = await createCliSync({ app, env: limited.env, home: limited.root, toolchain: stubToolchain, fetch: viaPage.fetch }).start();
  expect(first).toMatchObject({ phase: "ready", version: "19.2.1-cgs.5.5" });

  const pre = installWinFake();
  const prerelease = world({ api: (tag) => reply(200, JSON.stringify({ tag_name: "v19.2.1-cgs.9", draft: false, prerelease: true })), tag: "v19.2.1-cgs.5.5" });
  const second = await createCliSync({ app, env: pre.env, home: pre.root, toolchain: stubToolchain, fetch: prerelease.fetch }).start();
  expect(second).toMatchObject({ phase: "ready", version: "19.2.1-cgs.5.5" });
  expect(bunLog(pre)).toContain("@cicori/cgs@19.2.1-cgs.5.5");
});

test("Windows: the newest release cannot be determined: offline when GitHub is unreachable, otherwise cli_version_unknown; nothing is installed", async () => {
  const offline = installWinFake();
  const down = async () => {
    throw new TypeError("fetch failed");
  };
  expect(await createCliSync({ app, env: offline.env, home: offline.root, toolchain: stubToolchain, fetch: down }).start()).toMatchObject({ phase: "error", code: "offline" });
  expect(bunLog(offline)).toBeUndefined();

  const odd = installWinFake();
  const untagged = world({ api: () => reply(200, JSON.stringify({ tag_name: "nightly", draft: false, prerelease: false })), tag: "nightly" });
  expect(await createCliSync({ app, env: odd.env, home: odd.root, toolchain: stubToolchain, fetch: untagged.fetch }).start()).toMatchObject({ phase: "error", code: "cli_version_unknown" });
  expect(bunLog(odd)).toBeUndefined();
});

test("a release tag becomes an npm version only when it is a cgscli release number", () => {
  expect(versionFromTag("v19.2.1-cgs.5.5")).toBe("19.2.1-cgs.5.5");
  expect(versionFromTag("v19.2.1-cgs.6")).toBe("19.2.1-cgs.6");
  for (const tag of ["19.2.1-cgs.5.5", "v19.2.1", "v19.2.1-cgs.05", "v19.2.1-cgs.5.0", "v19.2.1-cgs.5.2.1", "nightly", undefined]) expect(versionFromTag(tag)).toBeUndefined();
});
