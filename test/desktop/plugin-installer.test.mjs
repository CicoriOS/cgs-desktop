// ADR 0074 §3–4 acceptance: a real isolated Git repository and a local npm registry (127.0.0.1) exercise staging,
// approval data, atomic install/upgrade, ignore-scripts, cancel/discard/tamper, data preservation and source validation.
// Nothing here touches an external network, the desktop catalog or the real plugin state.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { afterEach, test } from "vitest";
import { createPluginCapabilities } from "../../desktop/plugins/capabilities.mjs";
import { toPluginError } from "../../desktop/plugins/errors.mjs";
import { createPluginInstaller } from "../../desktop/plugins/installer.mjs";
import { readPluginCatalog, validatePlugin } from "../../desktop/plugins/files.mjs";
import { registerPluginIpc } from "../../desktop/plugins/ipc.mjs";
import { connectPluginChild } from "../../desktop/plugins/rpc-child.mjs";
import { createPluginRuntime } from "../../desktop/plugins/runtime.mjs";
import { createPluginSandbox } from "../../desktop/plugins/sandbox.mjs";
import { resolveBun } from "../../desktop/platform.mjs";

const dirs = [];
const servers = [];
const bun = resolveBun();

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  await Promise.all(dirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

function tempDir(prefix = "cgs-plugin-installer-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

async function writeJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function installer(root, { registry, env = {} } = {}) {
  assert.ok(bun, "Bun is required for the installer test");
  return createPluginInstaller({
    root,
    resolveBun: () => bun,
    validatePlugin,
    registry,
    sandboxRuntimeDir: path.resolve("desktop/plugins"),
    env: { ...process.env, ...env },
  });
}

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Installer Test",
  GIT_AUTHOR_EMAIL: "installer@example.invalid",
  GIT_COMMITTER_NAME: "Installer Test",
  GIT_COMMITTER_EMAIL: "installer@example.invalid",
};

function git(cwd, args) {
  return execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const postinstall = "node -e \"require('node:fs').writeFileSync(process.env.CGS_GIT_SCRIPT_MARKER,'ran')\"";

async function createGitPlugin(dir, { id = "git-fixture", version = "1.0.0", value = "git-v1", filter = false } = {}) {
  await fsp.mkdir(path.join(dir, "src"), { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Installer Test"]);
  git(dir, ["config", "user.email", "installer@example.invalid"]);
  await writeJson(path.join(dir, "cgs-plugin.json"), {
    apiVersion: 1,
    id,
    name: "Git Fixture",
    version,
    activation: "onStartup",
    mode: "normal",
    entry: "src/index.ts",
    permissions: ["fs:read", "network"],
    fsReadScopes: ["${HOME}/docs", "${CGS_HOME}/plugin-data"],
    network: ["api.example.com"],
  });
  await writeJson(path.join(dir, "package.json"), {
    name: id,
    version,
    private: true,
    scripts: { postinstall },
  });
  await fsp.writeFile(path.join(dir, "src", "value.ts"), `export const value = ${JSON.stringify(value)};\n`);
  await fsp.writeFile(path.join(dir, "src", "index.ts"), 'import { value } from "./value.ts";\nexport async function activate() { return value; }\n');
  if (filter) await fsp.writeFile(path.join(dir, ".gitattributes"), "*.txt filter=evil text\n");
  await fsp.mkdir(path.join(dir, ".git", "hooks"), { recursive: true });
  await fsp.writeFile(path.join(dir, ".git", "hooks", "post-checkout"), "#!/bin/sh\ntouch \"$CGS_GIT_HOOK_MARKER\"\n", { mode: 0o755 });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", `v${version}`]);
  return dir;
}

async function upgradeGitPlugin(dir, { version, value }) {
  const manifestFile = path.join(dir, "cgs-plugin.json");
  const manifest = JSON.parse(await fsp.readFile(manifestFile, "utf8"));
  manifest.version = version;
  await writeJson(manifestFile, manifest);
  await fsp.writeFile(path.join(dir, "src", "value.ts"), `export const value = ${JSON.stringify(value)};\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", `v${version}`]);
}

function tarOctal(header, value, offset, length) {
  header.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1, "ascii");
  header[offset + length - 1] = 0;
}

function tarHeader(name, size, mode = 0o644) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  tarOctal(header, mode, 100, 8);
  tarOctal(header, 0, 108, 8);
  tarOctal(header, 0, 116, 8);
  tarOctal(header, size, 124, 12);
  tarOctal(header, Math.floor(Date.now() / 1000), 136, 12);
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function npmTarball(files) {
  const parts = [];
  for (const [name, data] of Object.entries(files)) {
    const body = Buffer.from(data);
    parts.push(tarHeader(name, body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

async function startRegistry({ name, version, manifest, entry, packageJson }) {
  const tgz = npmTarball({
    "package/package.json": `${JSON.stringify(packageJson, null, 2)}\n`,
    "package/cgs-plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "package/entry.mjs": entry,
    "package/README.txt": "local registry fixture\n",
  });
  const tarballPath = `/${name}/-/${name}-${version}.tgz`;
  const shasum = createHash("sha1").update(tgz).digest("hex");
  const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
  const requests = [];
  let origin;
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, origin).pathname);
    requests.push(pathname);
    if (pathname === tarballPath) {
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": tgz.length });
      response.end(tgz);
      return;
    }
    const packument = {
      name,
      "dist-tags": { latest: version },
      versions: {
        [version]: {
          name,
          version,
          dist: { tarball: `${origin}${tarballPath}`, shasum, integrity },
        },
      },
    };
    if (pathname === `/${name}` || pathname === `/${name}/`) {
      const body = Buffer.from(JSON.stringify(packument));
      response.writeHead(200, { "content-type": "application/json", "content-length": body.length });
      response.end(body);
      return;
    }
    if (pathname === `/${name}/${version}`) {
      const body = Buffer.from(JSON.stringify(packument.versions[version]));
      response.writeHead(200, { "content-type": "application/json", "content-length": body.length });
      response.end(body);
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  servers.push(server);
  const { port } = server.address();
  origin = `http://127.0.0.1:${port}`;
  return { base: `${origin}/`, requests };
}

test("Git TS source: staged review, one built mjs, upgrade keeps data, uninstall preserves it", async () => {
  const dir = tempDir();
  const root = path.join(dir, "plugins");
  const repo = path.join(dir, "repo");
  await createGitPlugin(repo);
  const scriptMarker = path.join(dir, "git-script-ran");
  const hookMarker = path.join(dir, "git-hook-ran");
  const install = installer(root, { env: { CGS_GIT_SCRIPT_MARKER: scriptMarker, CGS_GIT_HOOK_MARKER: hookMarker } });
  const source = pathToFileURL(repo).href;

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(install.prepare({ kind: "git", source, signal: controller.signal }), /cancel/i);
  assert.equal(fs.existsSync(path.join(root, "git-fixture")), false);

  const prepared = await install.prepare({ kind: "git", source });
  assert.equal(prepared.review.kind, "git");
  assert.equal(prepared.review.action, "install");
  assert.equal(prepared.review.source, source);
  assert.equal(prepared.review.id, "git-fixture");
  assert.equal(prepared.review.version, "1.0.0");
  assert.match(prepared.review.commit, /^[0-9a-f]{40,64}$/);
  assert.deepEqual([...prepared.review.highlights].sort(), ["fs:read", "network"]);
  assert.ok(prepared.review.fsReadScopes.every((scope) => path.isAbsolute(scope)));
  assert.ok(prepared.review.sensitivePaths.some((item) => item.reason === "cgs-data"));
  assert.match(prepared.review.artifact.sha256, /^[0-9a-f]{64}$/);
  assert.ok(prepared.review.artifact.files >= 4);
  assert.equal(prepared.review.entry, `cgs-entry-${prepared.token}.mjs`);
  assert.equal(prepared.descriptor.root, path.join(root, "git-fixture"));
  assert.ok(prepared.descriptor.entry.endsWith(`cgs-entry-${prepared.token}.mjs`));
  assert.equal(fs.existsSync(scriptMarker), false, "postinstall must not run");
  assert.equal(fs.existsSync(hookMarker), false, "a source hook must not run");

  const installed = await install.commit(prepared.token);
  assert.deepEqual(await install.commit(prepared.token), installed, "commit is idempotent");
  assert.equal(installed.root, path.join(root, "git-fixture"));
  const manifest = JSON.parse(await fsp.readFile(path.join(root, "git-fixture", "cgs-plugin.json"), "utf8"));
  assert.match(manifest.entry, /^cgs-entry-.*\.mjs$/);
  assert.equal(fs.existsSync(path.join(root, "git-fixture", ".git")), false);
  assert.equal(fs.existsSync(scriptMarker), false);
  assert.equal(fs.existsSync(hookMarker), false);

  const module = await import(`${pathToFileURL(installed.entry).href}?v=1`);
  assert.equal(await module.activate(), "git-v1");
  const catalog = await readPluginCatalog(root, () => {}, "installed");
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].id, "git-fixture");
  assert.equal(catalog[0].version, "1.0.0");
  assert.equal(catalog[0].source, "installed");
  assert.deepEqual(await fsp.readdir(path.join(root, ".staging")), []);

  const dataDir = path.join(path.dirname(root), "plugin-data", "git-fixture");
  const dataFile = path.join(dataDir, "state.json");
  await writeJson(dataFile, { migrated: 7 });

  await upgradeGitPlugin(repo, { version: "1.1.0", value: "git-v2" });
  const upgraded = await install.prepare({ kind: "git", source });
  assert.equal(upgraded.review.action, "upgrade");
  assert.equal(upgraded.review.existing.version, "1.0.0");
  const upgradedDescriptor = await install.commit(upgraded.token);
  assert.equal(JSON.parse(await fsp.readFile(path.join(root, "git-fixture", "cgs-plugin.json"), "utf8")).version, "1.1.0");
  assert.deepEqual(JSON.parse(await fsp.readFile(dataFile, "utf8")), { migrated: 7 });
  const updated = await import(`${pathToFileURL(upgradedDescriptor.entry).href}?v=2`);
  assert.equal(await updated.activate(), "git-v2");
  assert.deepEqual(await fsp.readdir(path.join(root, ".staging")), []);

  assert.equal(await install.uninstall("git-fixture"), true);
  assert.equal(await install.uninstall("git-fixture"), false, "uninstall is idempotent");
  assert.equal(fs.existsSync(path.join(root, "git-fixture")), false);
  assert.deepEqual(JSON.parse(await fsp.readFile(dataFile, "utf8")), { migrated: 7 }, "uninstall leaves plugin-data");
  assert.deepEqual(await readPluginCatalog(root, () => {}, "installed"), []);
});

test("Git source is validated, discardable, tamper-proof and cannot clobber another id", async () => {
  const dir = tempDir();
  const root = path.join(dir, "plugins");
  const repo = path.join(dir, "repo");
  await createGitPlugin(repo);
  const source = pathToFileURL(repo).href;
  const install = installer(root);

  for (const bad of ["ext::sh -c echo", "http://example.com/repo.git", "git://example.com/repo.git", "-u origin", "https://user:secret@example.com/repo.git"]) {
    await assert.rejects(install.prepare({ kind: "git", source: bad }), { code: "invalid_source" });
  }
  assert.deepEqual(await fsp.readdir(path.join(root, ".staging")), []);

  const discarded = await install.prepare({ kind: "git", source });
  assert.equal(await install.discard(discarded.token), true);
  assert.equal(await install.discard(discarded.token), false);
  assert.deepEqual(await fsp.readdir(path.join(root, ".staging")), []);
  await assert.rejects(install.commit(discarded.token), /unknown|expired|pending/i);
  assert.equal(fs.existsSync(path.join(root, "git-fixture")), false);

  const tampered = await install.prepare({ kind: "git", source });
  const stagePlugin = path.join(root, ".staging", tampered.token, "plugin");
  const stageManifest = JSON.parse(await fsp.readFile(path.join(stagePlugin, "cgs-plugin.json"), "utf8"));
  await fsp.appendFile(path.join(stagePlugin, stageManifest.entry), "\n// changed after approval\n");
  await assert.rejects(install.commit(tampered.token), /changed after it was reviewed|reviewed/i);
  assert.equal(fs.existsSync(path.join(root, "git-fixture")), false);
  assert.deepEqual(await fsp.readdir(path.join(root, ".staging")), []);

  const filterRepo = path.join(dir, "filter-repo");
  await createGitPlugin(filterRepo, { id: "filter-fixture", filter: true });
  await assert.rejects(install.prepare({ kind: "git", source: pathToFileURL(filterRepo).href }), /filter|attributes|checkout/i);
  assert.deepEqual(await fsp.readdir(path.join(root, ".staging")), []);

  const foreign = path.join(root, "git-fixture");
  await writeJson(path.join(foreign, "cgs-plugin.json"), { apiVersion: 1, id: "someone-else" });
  await assert.rejects(install.prepare({ kind: "git", source }), /another plugin|refusing|conflict/i);
  assert.equal(JSON.parse(await fsp.readFile(path.join(foreign, "cgs-plugin.json"), "utf8")).id, "someone-else");
  assert.deepEqual(await fsp.readdir(path.join(root, ".staging")), []);
});

test("Bun package: stage, install, upgrade while disabled, re-enable and uninstall without losing data", async () => {
  const dir = tempDir();
  const root = path.join(dir, "plugins");
  const marker = path.join(dir, "bun-script-ran");
  const registryPackage = (version) => startRegistry({
    name: "registry-fixture",
    version,
    manifest: {
      apiVersion: 1,
      id: "registry-fixture",
      name: "Registry Fixture",
      version,
      activation: "onDemand",
      mode: "normal",
      entry: "entry.mjs",
      permissions: ["network"],
      network: ["api.example.com"],
    },
    entry: `export async function activate({ storage }) {
      await storage.set("activations", (storage.get("activations") ?? 0) + 1);
      await storage.set("version", ${JSON.stringify(version)});
    }\n`,
    packageJson: {
      name: "registry-fixture",
      version,
      main: "entry.mjs",
      scripts: {
        postinstall: "node -e \"require('node:fs').writeFileSync(process.env.CGS_SCRIPT_MARKER,'ran')\"",
      },
    },
  });
  const registry = await registryPackage("1.0.0");
  const install = installer(root, { registry: registry.base, env: { CGS_SCRIPT_MARKER: marker } });
  const progress = [];
  const prepared = await install.prepare({ kind: "bun", source: "registry-fixture@1.0.0", onProgress: (line) => progress.push(line) });
  assert.ok(progress.length > 0);
  assert.equal(prepared.review.kind, "bun");
  assert.equal(prepared.review.action, "install");
  assert.equal(prepared.review.package.requested, "registry-fixture@1.0.0");
  assert.equal(prepared.review.package.installed, "1.0.0");
  assert.equal(prepared.review.resolved.packageVersion, "1.0.0");
  assert.deepEqual(prepared.review.highlights, ["network"]);
  assert.match(prepared.review.artifact.sha256, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(marker), false, "postinstall must not run");
  assert.ok(registry.requests.some((request) => request === "/registry-fixture"), "the local registry was used");
  assert.ok(registry.requests.some((request) => request.endsWith(".tgz")), "the package tarball was fetched");

  for (const bad of ["../registry-fixture", "registry-fixture --ignore-scripts", "registry-fixture/sub", "https://example.com/p.tgz", "@scope/name/extra", "-x", "registry-fixture@1.0.0/extra"]) {
    await assert.rejects(install.prepare({ kind: "bun", source: bad }), /Bun sources|package name|version|invalid/i);
  }
  const runtime = createPluginRuntime({
    runtimeDir: path.resolve("desktop/plugins"), bundledDir: path.join(dir, "empty-bundled"), stateDir: dir, installedDir: root, resolveBun: () => bun,
  });
  const supported = await Promise.resolve().then(runtime.checkInstall).then(() => true, (error) => {
    if (process.env.CGS_TEST_REQUIRE_PLUGIN_SANDBOX === "1") throw error;
    return false;
  });
  const id = "registry-fixture";
  const kv = path.join(dir, "plugin-data", id, "kv.json");
  const data = async () => Object.fromEntries(JSON.parse(await fsp.readFile(kv, "utf8")));
  const packageRoot = path.join(root, id, "node_modules", id);
  try {
    if (supported) {
      const [status] = await runtime.replace(prepared.descriptor, () => install.commit(prepared.token));
      assert.equal(status.enabled, true);
      await runtime.open(id, 1);
      assert.deepEqual(await data(), { version: "1.0.0", activations: 1 });
      await runtime.setEnabled(id, false);
      await assert.rejects(runtime.open(id, 1), /host_not_running|plugin_disabled|not running|disabled/i);
    } else {
      await install.commit(prepared.token);
    }
    assert.equal(fs.existsSync(marker), false, "postinstall still must not run");
    assert.ok(fs.existsSync(path.join(packageRoot, "package.json")), "node_modules is physically inside the plugin root");
    assert.ok(["bun.lock", "bun.lockb"].some((name) => fs.existsSync(path.join(root, id, name))));
    const catalog = await readPluginCatalog(root, () => {}, "installed");
    assert.deepEqual(catalog.map(({ id, version, source }) => [id, version, source]), [[id, "1.0.0", "installed"]]);
    assert.deepEqual(await fsp.readdir(path.join(root, ".staging")), []);

    if (supported) {
      const registry = await registryPackage("1.1.0");
      const upgrade = installer(root, { registry: registry.base });
      const next = await upgrade.prepare({ kind: "bun", source: `${id}@1.1.0` });
      assert.equal(next.review.existing?.version, "1.0.0");
      const [status] = await runtime.replace(next.descriptor, () => upgrade.commit(next.token));
      assert.deepEqual([status.version, status.enabled], ["1.1.0", false]);
      assert.deepEqual(await data(), { version: "1.0.0", activations: 1 });
      await runtime.setEnabled(id, true);
      await runtime.open(id, 1);
      assert.deepEqual(await data(), { version: "1.1.0", activations: 2 });
      await runtime.uninstall(id, install.uninstall);
      assert.deepEqual(await runtime.list(), []);
      assert.deepEqual(await data(), { version: "1.1.0", activations: 2 });
    } else {
      assert.equal(await install.uninstall(id), true);
    }
    assert.equal(fs.existsSync(path.join(root, id)), false);
  } finally {
    await runtime.shutdown();
  }
});

test("a failed sandbox verification never returns a worker command", async () => {
  const stateDir = tempDir();
  const absentBun = path.join(stateDir, process.platform === "win32" ? "bun.exe" : "bun");
  const sandbox = createPluginSandbox(path.resolve("desktop/plugins"), () => absentBun, { stateDir });
  const unavailable = (error) => ["sandbox_unsupported_platform", "sandbox_probe_failed"].includes(error.code);
  await assert.rejects(sandbox.check(), unavailable);
  await assert.rejects(sandbox.command({ root: stateDir, entry: absentBun }, stateDir, 100), unavailable);
});

test("the broker refuses an installed descriptor without a sandbox but still activates built-ins", async () => {
  assert.ok(bun, "Bun is required for the broker test");
  const dataDir = tempDir();
  const entry = path.join(dataDir, "entry.mjs");
  const marker = path.join(dataDir, "started");
  await fsp.writeFile(entry, `
    import { writeFileSync } from "node:fs";
    export function activate() { writeFileSync(${JSON.stringify(marker)}, String(process.pid)); }
  `);
  const broker = connectPluginChild({
    command: bun, args: ["--no-env-file", path.resolve("desktop/plugins/host.mjs"), "100"], log: () => {},
  });
  const descriptor = { id: "fixture", entry, dataDir, permissions: [], activation: "onStartup", initialEvents: [] };
  try {
    const [[id, error]] = await broker.request("configure", { descriptors: [{ ...descriptor, source: "installed" }] });
    assert.equal(id, descriptor.id);
    assert.equal(toPluginError(error).code, "sandbox_probe_failed");
    assert.equal(fs.existsSync(marker), false);
    await broker.request("configure", { descriptors: [] });
    assert.deepEqual(await broker.request("configure", { descriptors: [{ ...descriptor, source: "builtin" }] }), []);
    assert.equal(fs.existsSync(marker), true);
  } finally {
    await broker.stop();
  }
});

test("the approved installer activates in an isolated worker or refuses without publishing", { timeout: 60_000 }, async () => {
  const stateDir = tempDir();
  const repo = await createGitPlugin(path.join(stateDir, "repo"));
  const outside = path.join(stateDir, "outside");
  await fsp.writeFile(outside, "synthetic private file");
  await fsp.writeFile(path.join(repo, "src", "index.ts"), `
    import { readFileSync } from "node:fs";
    import { value } from "./value.ts";
    export async function activate({ storage, fs }) {
      let outside = false;
      try { readFileSync(${JSON.stringify(outside)}); outside = true; } catch {}
      await storage.set("fixture", { value, outside, cwd: process.cwd(),
        scopes: fs.scopes, frozenScopes: Object.isFrozen(fs.scopes),
        hasCapabilities: process.platform === "linux" && !/^CapEff:\\s+0+$/m.test(readFileSync("/proc/self/status", "utf8")) });
    }
  `);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "worker fixture"]);
  const installedDir = path.join(stateDir, "plugins");
  const install = installer(installedDir);
  const runtime = createPluginRuntime({ runtimeDir: path.resolve("desktop/plugins"), bundledDir: path.join(stateDir, "empty-bundled"), stateDir, installedDir, resolveBun: () => bun });
  const prepared = await install.prepare({ kind: "git", source: pathToFileURL(repo).href });
  try {
    const isolationError = await Promise.resolve().then(runtime.checkInstall).then(() => null, (error) => {
      if (process.env.CGS_TEST_REQUIRE_PLUGIN_SANDBOX === "1") throw error;
      assert.ok(["sandbox_unsupported_platform", "sandbox_probe_failed"].includes(error.code), error.message);
      return error;
    });
    if (process.platform === "win32") {
      try {
        const command = "Get-CimInstance Win32_Process -Filter \"Name='bun.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | Format-List";
        console.log("bun processes:\n" + execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { encoding: "utf8" }));
      } catch (error) {
        console.log("bun process listing failed:", error.message);
      }
    }
    const commit = () => runtime.replace(prepared.descriptor, () => install.commit(prepared.token));
    if (isolationError) {
      await assert.rejects(commit(), { code: isolationError.code });
      assert.equal(fs.existsSync(path.join(installedDir, "git-fixture")), false);
      return;
    }
    const [status] = await commit();
    assert.equal(status?.error, undefined);
    assert.equal(status?.enabled, true);
    const kv = path.join(stateDir, "plugin-data", "git-fixture", "kv.json");
    const cwd = process.platform === "linux" ? "/bundle" : await fsp.realpath(path.join(installedDir, "git-fixture"));
    assert.deepEqual(JSON.parse(await fsp.readFile(kv, "utf8")), [["fixture", {
      value: "git-v1", outside: false, cwd, scopes: {
        "${HOME}/docs": path.join(os.homedir(), "docs"),
        "${CGS_HOME}/plugin-data": path.join(process.env.CGS_HOME || path.join(os.homedir(), process.env.PI_CONFIG_DIR?.trim() || ".cgs"), "plugin-data"),
      }, frozenScopes: true, hasCapabilities: false,
    }]]);
    assert.deepEqual(await runtime.uninstall("git-fixture", install.uninstall), []);
    assert.equal(fs.existsSync(kv), true, "uninstall retains plugin data");
  } finally {
    await runtime.shutdown();
    await install.discard(prepared.token);
  }
});

test("declining the main-process permission review publishes neither code nor grants", async () => {
  const stateDir = tempDir();
  const repo = await createGitPlugin(path.join(stateDir, "repo"));
  const installedDir = path.join(stateDir, "plugins");
  const install = installer(installedDir);
  const runtime = createPluginRuntime({
    runtimeDir: path.resolve("desktop/plugins"), bundledDir: path.join(stateDir, "empty-bundled"), stateDir, installedDir, resolveBun: () => bun,
  });
  const supported = await Promise.resolve().then(runtime.checkInstall).then(() => true, () => false);
  if (!supported) return; // the worker lifecycle test separately exercises the refusal path
  const handlers = new Map();
  const page = "cgs://app/index.html";
  const mainFrame = { url: page };
  const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame, isDestroyed: () => false });
  const attach = registerPluginIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, runtime, page, {
    installer: install,
    confirmInstall: (_sender, review) => {
      assert.deepEqual(review.permissions, ["fs:read", "network"]);
      assert(review.fsReadScopes.every((scope) => path.isAbsolute(scope)));
      return false;
    },
  });
  attach(sender);
  const invoke = (method, ...args) => handlers.get(`cgs:desktop-plugins:${method}`)({ sender, senderFrame: mainFrame }, ...args);
  try {
    await invoke("prepare", "git", pathToFileURL(repo).href);
    assert.equal(await invoke("commit"), null);
    assert.deepEqual(await fsp.readdir(path.join(installedDir, ".staging")), []);
    assert.deepEqual(await runtime.list(), []);
    assert.equal(fs.existsSync(path.join(stateDir, "plugin-grants.json")), false);
  } finally {
    await runtime.shutdown();
  }
});

test("capability broker rejects missing approval and symlink escapes and strips account identity", async () => {
  const dir = tempDir();
  const scope = path.join(dir, "approved");
  const outside = path.join(dir, "outside.txt");
  await fsp.mkdir(scope);
  await fsp.writeFile(outside, "outside");
  const file = path.join(scope, "note.txt");
  await fsp.writeFile(file, "allowed");
  const link = path.join(scope, "alias.txt");
  await fsp.symlink(outside, link);
  const cap = createPluginCapabilities({
    requestHost: async () => ({ status: 200, body: { balance: "¥1,250.00", displayName: "Private", email: "private@example.invalid" } }),
    fetch: async () => new Response("fixture", { status: 202, headers: { "content-type": "text/plain" } }),
  });
  const read = { permissions: ["fs:read"], fsReadScopes: [scope] };
  assert.deepEqual(await cap(read, "fs.readFile", [file]), { base64: Buffer.from("allowed").toString("base64"), size: 7, eof: true });
  for (const method of ["fs.readFile", "fs.stat"]) {
    await assert.rejects(cap(read, method, [link]), /scope exceeded/i);
    await assert.rejects(cap({ ...read, permissions: [] }, method, [file]), /permission required/i);
  }
  await assert.rejects(cap(read, "account.balance", []), /permission required/i);
  assert.deepEqual(await cap({ permissions: ["account:balance"] }, "account.balance", []),
    { balance: 1250, level: null, currency: "CNY" });
  const online = { permissions: ["network"], network: ["api.example.invalid"] };
  await assert.rejects(cap(online, "network.fetch", ["https://other.example.invalid/test"]), /not approved/i);
  assert.deepEqual(await cap(online, "network.fetch", ["https://api.example.invalid/test"]),
    { status: 202, contentType: "text/plain", base64: Buffer.from("fixture").toString("base64") });
});
