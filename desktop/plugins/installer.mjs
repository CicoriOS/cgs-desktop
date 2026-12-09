// ADR 0074 §3–4: staged Git/Bun plugin installer. Nothing here activates a plugin, runs a lifecycle script, loads a
// downloaded config or resolves a dependency through the desktop app. The parent owns approval UI, the installed catalog
// and the Bun sandbox; this module only stages reviewed bits and swaps them atomically.
//
// Layout (root is the installed-plugin catalog, e.g. ~/.cgs/desktop/plugins):
//   <root>/<id>/                 installed plugin, node_modules physically inside (the sandbox binds this directory)
//   <root>/.staging/<token>/     prepared bits, never scanned as a plugin
//   <parent>/plugin-data/<id>/   plugin data, never touched here (upgrade/uninstall preserve it)
//
// prepare() clones/installs with --ignore-scripts into .staging, validates the manifest through the supplied validator,
// builds a Git TypeScript entry once into one .mjs, and returns the exact descriptor, approval review and opaque token.
// commit(token) verifies the staged tree and real paths again, then swaps the installed directory with two renames.
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killChild, spawnOptions } from "../platform.mjs";
import { inside } from "./files.mjs";
import { prepareSandboxAcls, resolvePluginBun } from "./sandbox.mjs";

const MANIFEST = "cgs-plugin.json";
const INSTALL_META = ".cgs-install.json";
const STAGING = ".staging";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const MAX_COMMAND_OUTPUT = 256 * 1024;
const GIT_TIMEOUT_MS = 5 * 60_000;
const BUN_TIMEOUT_MS = 5 * 60_000;
const BUILD_TIMEOUT_MS = 2 * 60_000;
// The Windows AppContainer launcher rejects reparse points and hard links in its ACL scopes.
const BUN_INSTALL_LAYOUT = process.platform === "win32" ? ["--backend=copyfile", "--linker=hoisted"] : [];
const DEFAULT_STAGING_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^(?!(?:aux|con|nul|prn|com[1-9]|lpt[1-9])$)[a-z][a-z0-9-]{0,63}$/;
const HIGHLIGHT = new Set(["session:content", "sessions:import", "account:balance", "fs:read", "ui:style", "network", "agent:tools"]);
const PACKAGE_NAME = "(?:@[a-z0-9][a-z0-9._~-]*\\/[a-z0-9][a-z0-9._~-]*|[a-z0-9][a-z0-9._~-]*)";
const PACKAGE_VERSION = "^(?:[0-9A-Za-z.*^~<>=+|\\-]{1,128})$";
const BUN_SOURCE = new RegExp(`^(${PACKAGE_NAME})(?:@(${PACKAGE_VERSION.slice(1, -1)}))?$`);
const SCP_GIT = /^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9.-]*:(?!-)(?!.*(?:^|\/)\.\.(?:\/|$))[^\s\\?#]+$/;

export class PluginInstallError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "PluginInstallError";
    this.code = code;
  }
}

const fail = (code, message) => new PluginInstallError(code, message);
const cancelled = () => {
  const error = new PluginInstallError("cancelled", "Plugin installation was cancelled");
  error.name = "AbortError";
  return error;
};
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const clone = (value) => (typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value)));

const within = (root, file) => path.resolve(root) === path.resolve(file) || inside(path.resolve(root), path.resolve(file));

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function readBounded(file, limit) {
  const stats = await fs.stat(file);
  if (!stats.isFile() || stats.size > limit) throw new Error(`Unsafe or oversized file ${file}`);
  return fs.readFile(file, "utf8");
}

async function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function readJsonOptional(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw cancelled();
}

/**
 * Git HTTPS, SSH and file sources only. `ext::`, `git://`, `http://`, option-like strings and credentials in URLs are
 * refused; file is accepted for an isolated local fixture/as a deliberate local source, not silently fetched.
 */
export function parseGitSource(source) {
  if (typeof source !== "string" || !source.trim() || source.length > 2048 || source.startsWith("-") ||
      /[\0\r\n]/.test(source)) throw fail("invalid_source", "Enter an https://, ssh:// or file:// Git repository");
  const value = source.trim();
  let parsed;
  if (value.includes("://")) {
    try {
      parsed = new URL(value);
    } catch {
      throw fail("invalid_source", "Enter a valid Git repository URL");
    }
  }
  if (parsed) {
    if ((parsed.username && (parsed.protocol !== "ssh:" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(parsed.username))) ||
        parsed.password || parsed.search || parsed.hash) {
      throw fail("invalid_source", "Git sources cannot contain credentials, a query or a fragment");
    }
    if (parsed.protocol === "https:" || parsed.protocol === "ssh:") {
      if (!parsed.hostname || parsed.hostname.startsWith("-") || parsed.hostname === "." || parsed.hostname.includes("..")) throw fail("invalid_source", "Git source has no valid host");
      if (!parsed.pathname || parsed.pathname === "/") throw fail("invalid_source", "Git source has no repository path");
      return { url: value, display: value, kind: parsed.protocol.slice(0, -1) };
    }
    if (parsed.protocol === "file:") {
      if (parsed.host && parsed.host !== "localhost") throw fail("invalid_source", "A file Git source must be local");
      const file = fileURLToPath(parsed);
      if (!path.isAbsolute(file)) throw fail("invalid_source", "A file Git source must be an absolute path");
      return { url: value, display: value, kind: "file", file };
    }
    throw fail("invalid_source", "Git source must use https://, ssh:// or file://");
  }
  if (SCP_GIT.test(value)) return { url: value, display: value, kind: "ssh" };
  if (value.startsWith("ext:")) throw fail("invalid_source", "The ext Git transport is not allowed");
  throw fail("invalid_source", "Git source must be an https://, ssh:// or file:// URL");
}

/** Only bare or scoped npm names with an optional version/range/tag, never package paths, tarballs, URLs or flags. */
export function parseBunSource(source) {
  if (typeof source !== "string" || !source.trim() || source.length > 256) throw fail("invalid_source", "Enter a Bun or npm package name");
  const value = source.trim();
  const match = BUN_SOURCE.exec(value);
  if (!match) throw fail("invalid_source", "Bun sources must be a bare or scoped package name with an optional version");
  const name = match[1];
  const version = match[2];
  if (name.length > 214 || name.includes("..") || name.includes("%") || name.includes("\\")) throw fail("invalid_source", "Invalid package name");
  if (version !== undefined && (!version || version.startsWith("-") || !/^(?:[0-9A-Za-z.*^~<>=+|\-])+$/.test(version))) throw fail("invalid_source", "Invalid package version");
  return { name, version, request: version === undefined ? name : `${name}@${version}` };
}

function normalizeRegistry(registry) {
  const value = registry ?? "https://registry.npmjs.org/";
  let url;
  try {
    url = new URL(value);
  } catch {
    throw fail("invalid_source", "The package registry must be an http(s) URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw fail("invalid_source", "The package registry must be a plain http(s) URL");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.toString();
}

function commandTail(text) {
  return text.trim().split(/\r?\n/).filter(Boolean).slice(-6).join(" ").slice(0, 800);
}

function runCommand({ command, args, cwd, env, timeoutMs, signal, label, platform = process.platform }) {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    let child;
    let timer;
    let settled = false;
    let stdout = "";
    let stderr = "";
    const append = (current, chunk) => (current + chunk).slice(-MAX_COMMAND_OUTPUT);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => {
      if (child) killChild(child, "SIGKILL", platform);
      finish(cancelled());
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      child = spawn(command, args, {
        cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...spawnOptions(command, platform),
      });
    } catch (error) {
      finish(fail("install_failed", `${label} could not start: ${error.message}`));
      return;
    }
    timer = setTimeout(() => {
      killChild(child, "SIGKILL", platform);
      finish(fail("install_failed", `${label} timed out`));
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => { stdout = append(stdout, chunk); });
    child.stderr?.on("data", (chunk) => { stderr = append(stderr, chunk); });
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.once("error", (error) => finish(fail("install_failed", `${label} could not start: ${error.message}`)));
    child.once("close", (code, exitSignal) => {
      if (code === 0) return finish(undefined, { stdout, stderr });
      const detail = commandTail(stderr) || commandTail(stdout) || "no output";
      finish(fail("install_failed", `${label} failed (${exitSignal ?? code}): ${detail}`));
    });
  });
}

function gitConfigArgs(config) {
  return [
    "-c", "protocol.ext.allow=never",
    "-c", "core.hooksPath=" + config.hooks,
    "-c", "core.fsmonitor=false",
    "-c", "submodule.recurse=false",
    "-c", "init.templateDir=" + config.template,
  ];
}

function gitEnvironment(base, config) {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    if (/^(?:GIT_CONFIG_(?:GLOBAL|SYSTEM|COUNT|PARAMETERS)|GIT_CONFIG_KEY_|GIT_CONFIG_VALUE_)/i.test(key)) delete env[key];
  }
  env.GIT_CONFIG_GLOBAL = config.gitconfig;
  env.GIT_CONFIG_SYSTEM = os.devNull;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_ALLOW_PROTOCOL = "https:ssh:file";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_LFS_SKIP_SMUDGE = "1";
  env.GIT_ATTR_NOSYSTEM = "1";
  return env;
}

function bunEnvironment(base, config) {
  const env = { ...base };
  for (const key of Object.keys(env)) if (/^(?:npm_config_|NPM_CONFIG_)/i.test(key)) delete env[key];
  for (const key of ["NODE_OPTIONS", "NODE_PATH", "BUN_CONFIG", "BUNFIG", "BUN_INSTALL_CACHE_DIR"]) delete env[key];
  env.HOME = config.home;
  env.USERPROFILE = config.home;
  env.XDG_CONFIG_HOME = path.join(config.home, ".config");
  env.BUN_INSTALL_CACHE_DIR = config.cache;
  env.NPM_CONFIG_USERCONFIG = os.devNull;
  env.NPM_CONFIG_GLOBALCONFIG = os.devNull;
  env.CI = "1";
  env.NO_COLOR = "1";
  return env;
}

async function prepareConfig(stageDir) {
  const configDir = path.join(stageDir, "config");
  const home = path.join(configDir, "home");
  const hooks = path.join(configDir, "hooks");
  const template = path.join(configDir, "template");
  const cache = path.join(stageDir, "cache");
  const bunfig = path.join(configDir, "bunfig.toml");
  const gitconfig = path.join(configDir, "gitconfig");
  await Promise.all([
    fs.mkdir(home, { recursive: true, mode: 0o700 }),
    fs.mkdir(path.join(home, ".config"), { recursive: true, mode: 0o700 }),
    fs.mkdir(hooks, { recursive: true, mode: 0o700 }),
    fs.mkdir(template, { recursive: true, mode: 0o700 }),
    fs.mkdir(cache, { recursive: true, mode: 0o700 }),
  ]);
  await fs.writeFile(bunfig, "[install]\nexact = true\n", { mode: 0o600 });
  await fs.writeFile(gitconfig, "", { mode: 0o600 });
  return { bunfig, gitconfig, home, hooks, template, cache };
}

/** Downloaded config is never used: no .npmrc, bunfig.toml or .env from the source participates in install or runtime. */
async function sanitizeDownloadedConfig(dir) {
  await Promise.all(["bunfig.toml", ".bunfig.toml", ".npmrc"].map((name) => fs.rm(path.join(dir, name), { force: true })));
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === ".env" || entry.name.startsWith(".env.")) await fs.rm(path.join(dir, entry.name), { force: true, recursive: true });
  }
}

async function assertNoGitFilters(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const link = await fs.readlink(file);
        const target = path.resolve(path.dirname(file), link);
        if (!within(root, target)) throw fail("unsafe_source", "The Git plugin contains a symlink outside the repository");
        if (entry.name === ".gitattributes") throw fail("unsafe_source", "The Git plugin uses a linked attributes file");
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name !== ".git") stack.push(file);
        continue;
      }
      if (entry.name !== ".gitattributes") continue;
      let text;
      try {
        text = await readBounded(file, 256 * 1024);
      } catch {
        throw fail("unsafe_source", "The Git plugin has an unreadable attributes file");
      }
      if (/(?:^|\s)(?:filter|working-tree-encoding)\s*=/im.test(text)) {
        throw fail("unsafe_source", "Git checkout filters and working-tree-encoding are not allowed");
      }
    }
  }
}

async function assertNoEscapingSymlinks(root) {
  const realRoot = await fs.realpath(root);
  const stack = [realRoot];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const link = await fs.readlink(file);
        const target = path.resolve(path.dirname(file), link);
        if (!within(realRoot, target)) throw fail("invalid_manifest", "A plugin symlink points outside the plugin directory");
        try {
          if (!within(realRoot, await fs.realpath(file))) throw fail("invalid_manifest", "A plugin symlink resolves outside the plugin directory");
        } catch (error) {
          if (error.code !== "ENOENT" && !(error instanceof PluginInstallError)) throw error;
        }
        continue;
      }
      if (entry.isDirectory()) stack.push(file);
    }
  }
}

/** Hash every reviewed staged entry (mode, path, bytes, link target) so commit cannot accept changed bits. */
async function snapshotTree(root) {
  const realRoot = await fs.realpath(root);
  const digest = createHash("sha256");
  let files = 0;
  let bytes = 0;
  async function walk(dir, prefix) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const file = path.join(dir, entry.name);
      const stats = await fs.lstat(file);
      if (process.platform === "win32" && (stats.isSymbolicLink() || (stats.isFile() && stats.nlink !== 1))) {
        throw fail("invalid_manifest", `Windows plugin isolation does not allow linked entries: ${relative}`);
      }
      if (stats.isSymbolicLink()) {
        digest.update(`L\0${relative}\0${await fs.readlink(file)}\0`);
        files += 1;
      } else if (stats.isDirectory()) {
        digest.update(`D\0${relative}\0`);
        await walk(file, relative);
      } else if (stats.isFile()) {
        digest.update(`F\0${relative}\0${stats.mode & 0o111 ? "x" : "d"}\0`);
        digest.update(`${await hashFile(file)}\0`);
        files += 1;
        bytes += stats.size;
      } else {
        throw fail("invalid_manifest", `The plugin contains an unsupported file type: ${relative}`);
      }
    }
  }
  await walk(realRoot, "");
  return { sha256: digest.digest("hex"), files, bytes };
}

async function readManifestFrom(dir) {
  const root = await fs.realpath(dir);
  const candidate = path.join(root, MANIFEST);
  const link = await fs.lstat(candidate);
  if (!link.isFile() && !link.isSymbolicLink()) throw new Error("The plugin manifest is not a file");
  const file = await fs.realpath(candidate);
  if (!inside(root, file)) throw new Error("The plugin manifest escapes the package");
  const text = await readBounded(file, MAX_MANIFEST_BYTES);
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error("The plugin manifest is not valid JSON");
  }
  return { manifest, file, sha256: sha256(text) };
}

async function updateManifestEntry(dir, entry) {
  const current = await readManifestFrom(dir);
  const next = { ...current.manifest, entry };
  await fs.writeFile(current.file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o644 });
  return readManifestFrom(dir);
}

function normalizeValidation(error) {
  if (error instanceof PluginInstallError || error?.name === "AbortError") return error;
  return new PluginInstallError("invalid_manifest", `Plugin manifest is not valid: ${error?.message ?? String(error)}`, { cause: error });
}

function descriptorData(descriptor) {
  if (descriptor && typeof descriptor === "object" && descriptor.data && typeof descriptor.data === "object") return descriptor.data;
  return descriptor;
}

function rebasePaths(value, from, to) {
  if (typeof value === "string") {
    if (path.isAbsolute(value) && within(from, value)) return path.join(to, path.relative(from, value));
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => rebasePaths(item, from, to));
  if (value && typeof value === "object") {
    const next = {};
    for (const [key, item] of Object.entries(value)) next[key] = rebasePaths(item, from, to);
    return next;
  }
  return value;
}

function relativeTo(root, file) {
  if (typeof file !== "string" || !path.isAbsolute(file)) return file;
  return path.relative(root, file).split(path.sep).join("/");
}

function sensitiveReason(scope, { home, cgs, dataRoot, installedRoot, platform = process.platform }) {
  const check = (base, reason) => {
    if (!base) return undefined;
    const resolved = path.resolve(base);
    return within(resolved, scope) ? reason : undefined;
  };
  const credentials = [
    [path.join(home, ".ssh"), "ssh-keys"],
    [path.join(home, ".gnupg"), "gpg-keys"],
    [path.join(home, ".aws"), "cloud-credentials"],
    [path.join(home, ".kube"), "cluster-credentials"],
    [path.join(home, ".password-store"), "password-store"],
    [path.join(home, ".local", "share", "keyrings"), "keyrings"],
  ];
  for (const [base, reason] of credentials) {
    const found = check(base, reason);
    if (found) return found;
  }
  const cgsMatch = check(cgs, "cgs-data");
  if (cgsMatch) return cgsMatch;
  const dataMatch = check(dataRoot, "plugin-data");
  if (dataMatch) return dataMatch;
  const codeMatch = check(installedRoot, "plugin-code");
  if (codeMatch) return codeMatch;
  if (platform === "win32") {
    for (const key of ["SYSTEMROOT", "WINDIR", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA"]) {
      const found = check(process.env[key], "system");
      if (found) return found;
    }
  } else {
    for (const base of ["/etc", "/usr", "/bin", "/sbin", "/boot", "/lib", "/lib64", "/opt", "/var", "/proc", "/sys", "/dev"]) {
      const found = check(base, "system");
      if (found) return found;
    }
  }
  const root = path.parse(scope).root;
  if (scope === root) return "system";
  const homeMatch = check(home, "home");
  if (homeMatch) return homeMatch;
  return undefined;
}

function buildReview({ kind, source, requested, resolved, descriptor, existing, artifact, installedRoot, home, cgs, dataRoot }) {
  const data = descriptorData(descriptor);
  const permissions = Array.isArray(data?.permissions) ? [...data.permissions] : [];
  const fsReadScopes = Array.isArray(data?.fsReadScopes) ? [...data.fsReadScopes] : [];
  const network = Array.isArray(data?.network) ? [...data.network] : [];
  const sensitivePaths = [];
  for (const scope of fsReadScopes) {
    const reason = sensitiveReason(path.resolve(scope), { home, cgs, dataRoot, installedRoot });
    if (reason) sensitivePaths.push({ path: scope, reason });
  }
  const review = {
    kind, source,
    action: existing ? "upgrade" : "install",
    existing: existing ? { version: existing.version } : null,
    id: data?.id,
    name: data?.name,
    ...(data?.description !== undefined ? { description: data.description } : {}),
    ...(data?.i18n ? { i18n: data.i18n } : {}),
    version: data?.version,
    activation: data?.activation,
    mode: data?.mode,
    permissions,
    fsReadScopes,
    network,
    entry: relativeTo(path.join(installedRoot, String(data?.id ?? "")), data?.entry),
    highlights: permissions.filter((permission) => HIGHLIGHT.has(permission)),
    sensitivePaths,
    artifact,
    resolved,
  };
  if (data?.assetsDir) review.assetsDir = relativeTo(path.join(installedRoot, String(data?.id ?? "")), data.assetsDir);
  if (data?.overlay !== undefined) review.overlay = data.overlay;
  if (kind === "bun") review.package = { requested, installed: resolved?.packageVersion };
  if (kind === "git") review.commit = resolved?.commit;
  return review;
}

/**
 * @param {object} options
 * @param {string} options.root installed-plugin catalog (`<root>/<id>` is one plugin, `.staging` is hidden state)
 * @param {() => string|undefined} options.resolveBun
 * @param {(dir: string, expectedId?: string, opts?: {allowSource?: boolean}) => object|Promise<object>} options.validatePlugin
 * @param {string} [options.registry] npm-compatible registry, http(s) only
 * @param {Record<string,string>} [options.env] system environment (proxy variables pass through)
 * @param {number} [options.stagingMaxAgeMs] abandoned staging age before create() sweeps it
 */
export function createPluginInstaller({
  root, bundledRoot, resolveBun, validatePlugin, registry, env = process.env, stagingMaxAgeMs = DEFAULT_STAGING_MAX_AGE_MS, sandboxRuntimeDir,
} = {}) {
  if (typeof root !== "string" || !root.trim()) throw new TypeError("createPluginInstaller requires a root directory");
  if (typeof resolveBun !== "function") throw new TypeError("createPluginInstaller requires resolveBun()");
  if (typeof validatePlugin !== "function") throw new TypeError("createPluginInstaller requires validatePlugin()");
  const registryUrl = normalizeRegistry(registry);
  const sandboxRuntime = typeof sandboxRuntimeDir === "string" && sandboxRuntimeDir.trim() ? sandboxRuntimeDir : undefined;

  let rootReal = path.resolve(root);
  let stagingRoot = path.join(rootReal, STAGING);
  let readyError;
  const tokens = new Map();
  const locks = new Map();
  const envBase = { ...env };

  const dataRoot = path.join(path.dirname(rootReal), "plugin-data");
  const home = envBase.HOME?.trim() || envBase.USERPROFILE?.trim() || os.homedir();
  const cgs = envBase.CGS_HOME?.trim() || path.join(home, envBase.PI_CONFIG_DIR?.trim() || ".cgs");

  function bunBinary() {
    const bun = resolvePluginBun(resolveBun);
    if (typeof bun !== "string" || !bun.trim()) throw fail("install_failed", "Bun was not found; install it first");
    return bun;
  }

  /**
   * Grant the plugin's AppContainer SID its scopes before Bun runs. Bun and the runtime files are shared, and their
   * DACLs cannot be rewritten once the image is in use; the activation then finds the ACEs and skips them.
   */
  async function prepareSandbox(id, signal) {
    if (!sandboxRuntime) return;
    throwIfAborted(signal);
    try {
      await prepareSandboxAcls({
        runtimeDir: sandboxRuntime,
        bun: bunBinary(),
        pluginRoot: sandboxRuntime,
        dataDir: path.join(dataRoot, id),
      });
    } catch (error) {
      throw fail("install_failed", `The plugin sandbox could not be prepared: ${error.message}`, { cause: error });
    }
  }

  function withLock(key, work) {
    const previous = locks.get(key) ?? Promise.resolve();
    const result = previous.then(work);
    const tail = result.catch(() => {});
    locks.set(key, tail);
    return result.finally(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
  }

  async function ensureDirs() {
    await fs.mkdir(rootReal, { recursive: true, mode: 0o700 });
    rootReal = await fs.realpath(rootReal);
    stagingRoot = path.join(rootReal, STAGING);
    await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    const stats = await fs.lstat(stagingRoot);
    if (!stats.isDirectory()) throw new Error("Plugin staging path is not a real directory");
  }

  async function recoverJournal(stageDir, journal) {
    if (typeof journal.id !== "string" || !ID.test(journal.id)) return;
    const target = path.join(rootReal, journal.id);
    const previous = path.join(stageDir, "previous");
    const targetInfo = await readManifestFrom(target).catch(() => undefined);
    if (targetInfo?.manifest?.id === journal.id) {
      await fs.rm(stageDir, { recursive: true, force: true });
      return;
    }
    if (!(await exists(target)) && (await exists(previous))) {
      const old = await readManifestFrom(previous).catch(() => undefined);
      if (old?.manifest?.id === journal.id) {
        await fs.rename(previous, target);
        await fs.rm(stageDir, { recursive: true, force: true });
        return;
      }
    }
    if (!(await exists(target)) && !(await exists(previous))) {
      // A fresh install that never swapped in has nothing to restore; drop the staged copy.
      await fs.rm(stageDir, { recursive: true, force: true });
    }
  }

  async function recover() {
    let entries;
    try {
      entries = await fs.readdir(stagingRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const stageDir = path.join(stagingRoot, entry.name);
      try {
        if (entry.name.startsWith("remove-")) {
          await fs.rm(stageDir, { recursive: true, force: true });
          continue;
        }
        const journal = await readJsonOptional(path.join(stageDir, "journal.json"));
        if (journal?.apiVersion === 1) {
          await recoverJournal(stageDir, journal);
          continue;
        }
        const stats = await fs.stat(stageDir);
        if (Date.now() - stats.mtimeMs > stagingMaxAgeMs) await fs.rm(stageDir, { recursive: true, force: true });
      } catch {
        /* one damaged staging entry must not make every install fail; it is retried on the next start */
      }
    }
  }

  const ready = (async () => {
    try {
      await ensureDirs();
      await recover();
    } catch (error) {
      readyError = error;
    }
  })();

  async function runBun(args, { cwd, config, signal, timeoutMs, label }) {
    return runCommand({
      command: bunBinary(), args, cwd,
      env: bunEnvironment(envBase, config), timeoutMs, signal, label,
    });
  }

  async function installDependencies({ dir, config, signal, progress }) {
    if (!(await exists(path.join(dir, "package.json")))) return false;
    progress("Installing plugin dependencies");
    await runBun([
      "install", "--ignore-scripts", "--no-env-file", "--no-progress",
      ...BUN_INSTALL_LAYOUT,
      `--config=${config.bunfig}`, `--registry=${registryUrl}`, `--cache-dir=${config.cache}`,
    ], { cwd: dir, config, signal, timeoutMs: BUN_TIMEOUT_MS, label: "bun install" });
    return true;
  }

  async function stageGit({ token, stageDir, source, signal, progress }) {
    const parsed = parseGitSource(source);
    const sourceDir = path.join(stageDir, "source");
    const pluginDir = path.join(stageDir, "plugin");
    const config = await prepareConfig(stageDir);
    progress("Cloning the Git plugin");
    await runCommand({
      command: "git",
      args: [...gitConfigArgs(config), "clone", "--depth", "1", "--single-branch", "--no-tags", "--quiet", "--", parsed.url, sourceDir],
      cwd: stageDir, env: gitEnvironment(envBase, config), timeoutMs: GIT_TIMEOUT_MS, signal, label: "git clone",
    });
    throwIfAborted(signal);
    const revision = await runCommand({
      command: "git",
      args: [...gitConfigArgs(config), "-C", sourceDir, "rev-parse", "HEAD"],
      cwd: stageDir, env: gitEnvironment(envBase, config), timeoutMs: 30_000, signal, label: "git rev-parse",
    });
    const commit = revision.stdout.trim().split(/\r?\n/).pop();
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) throw fail("install_failed", "Git did not resolve a commit for this source");
    // The checked-out files are the plugin; .git carries downloadable local config/hook templates and is never shipped.
    await fs.rm(path.join(sourceDir, ".git"), { recursive: true, force: true });
    if (await exists(path.join(sourceDir, ".git"))) throw fail("unsafe_source", "The Git checkout still contains a .git directory");
    await assertNoGitFilters(sourceDir);
    await sanitizeDownloadedConfig(sourceDir);
    throwIfAborted(signal);

    let preliminary;
    try {
      preliminary = await validatePlugin(sourceDir, undefined, { allowSource: true });
    } catch (error) {
      throw normalizeValidation(error);
    }
    throwIfAborted(signal);

    await prepareSandbox(preliminary.id, signal);
    throwIfAborted(signal);

    await installDependencies({ dir: sourceDir, config, signal, progress });
    throwIfAborted(signal);

    let entryFile = preliminary.entry;
    let built = false;
    if (!entryFile.endsWith(".mjs")) {
      progress("Building the plugin entry with Bun");
      const outfile = path.join(sourceDir, `cgs-entry-${token}.mjs`);
      await runBun([
        "build", entryFile, "--target=bun", "--format=esm", "--sourcemap=none", "--packages=bundle",
        "--outfile", outfile,
      ], { cwd: sourceDir, config, signal, timeoutMs: BUILD_TIMEOUT_MS, label: "bun build" });
      const stats = await fs.stat(outfile);
      if (!stats.isFile() || stats.size === 0) throw fail("install_failed", "Bun did not produce a plugin entry");
      entryFile = outfile;
      built = true;
      await updateManifestEntry(sourceDir, path.basename(outfile));
    }
    await sanitizeDownloadedConfig(sourceDir);
    await assertNoEscapingSymlinks(sourceDir);
    if (pluginDir !== sourceDir) await fs.rename(sourceDir, pluginDir);

    let descriptor;
    try {
      descriptor = await validatePlugin(pluginDir, preliminary.id);
    } catch (error) {
      throw normalizeValidation(error);
    }
    const pluginReal = await fs.realpath(pluginDir);
    const entryReal = await fs.realpath(descriptorData(descriptor).entry);
    if (!inside(pluginReal, entryReal)) throw fail("invalid_manifest", "The plugin entry escapes the installed directory");
    return {
      descriptor, pluginDir, pluginReal, entryReal,
      manifest: await readManifestFrom(pluginReal),
      source: parsed.display,
      requested: undefined,
      resolved: { commit },
      packageVersion: undefined,
      built,
    };
  }

  async function stageBun({ stageDir, source, signal, progress }) {
    const parsed = parseBunSource(source);
    const sourceDir = path.join(stageDir, "source");
    const pluginDir = path.join(stageDir, "plugin");
    const config = await prepareConfig(stageDir);
    await fs.mkdir(sourceDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(sourceDir, "package.json"), `${JSON.stringify({
      name: "cgs-plugin-install", version: "0.0.0", private: true,
    }, null, 2)}\n`, { mode: 0o600 });
    await sanitizeDownloadedConfig(sourceDir);
    progress("Installing the Bun package");
    await runBun([
      "add", parsed.request, "--exact", "--ignore-scripts", "--no-env-file", "--no-progress",
      ...BUN_INSTALL_LAYOUT,
      `--config=${config.bunfig}`, `--registry=${registryUrl}`, `--cache-dir=${config.cache}`,
    ], { cwd: sourceDir, config, signal, timeoutMs: BUN_TIMEOUT_MS, label: "bun add" });
    throwIfAborted(signal);

    const packageRoot = path.join(sourceDir, "node_modules", ...parsed.name.split("/"));
    const packageReal = await fs.realpath(packageRoot);
    if (!inside(await fs.realpath(sourceDir), packageReal)) throw fail("install_failed", "The installed package escapes the staging directory");
    if (!(await fs.stat(packageReal)).isDirectory()) throw fail("install_failed", "The installed package is not a directory");
    let packageJson;
    try {
      packageJson = JSON.parse(await readBounded(path.join(packageReal, "package.json"), MAX_PACKAGE_JSON_BYTES));
    } catch (error) {
      throw fail("install_failed", `The installed package has no readable package.json: ${error.message}`);
    }
    const packageVersion = typeof packageJson?.version === "string" ? packageJson.version : undefined;

    await fs.cp(packageReal, pluginDir, { recursive: true, dereference: false, verbatimSymlinks: true });
    const modules = path.join(sourceDir, "node_modules");
    if (await exists(modules)) {
      const target = path.join(pluginDir, "node_modules");
      if (await exists(target)) {
        await fs.cp(modules, target, { recursive: true, force: true, dereference: false, verbatimSymlinks: true });
        await fs.rm(modules, { recursive: true, force: true });
      } else {
        await fs.rename(modules, target);
      }
    }
    for (const lock of ["bun.lock", "bun.lockb"]) {
      const from = path.join(sourceDir, lock);
      const to = path.join(pluginDir, lock);
      if ((await exists(from)) && !(await exists(to))) await fs.copyFile(from, to);
    }
    await fs.rm(sourceDir, { recursive: true, force: true });
    await sanitizeDownloadedConfig(pluginDir);
    await assertNoEscapingSymlinks(pluginDir);

    let descriptor;
    try {
      descriptor = await validatePlugin(pluginDir);
    } catch (error) {
      throw normalizeValidation(error);
    }
    const pluginReal = await fs.realpath(pluginDir);
    const entryReal = await fs.realpath(descriptorData(descriptor).entry);
    if (!inside(pluginReal, entryReal)) throw fail("invalid_manifest", "The plugin entry escapes the installed directory");
    await prepareSandbox(descriptorData(descriptor).id, signal);
    return {
      descriptor, pluginDir, pluginReal, entryReal,
      manifest: await readManifestFrom(pluginReal),
      source: parsed.request,
      requested: parsed.request,
      resolved: { packageVersion },
      packageVersion,
      built: false,
    };
  }

  async function inspectBundled(id) {
    if (typeof bundledRoot !== "string" || !bundledRoot.trim()) return null;
    const target = path.join(bundledRoot, id);
    try {
      const manifest = JSON.parse(await readBounded(path.join(target, MANIFEST), MAX_MANIFEST_BYTES));
      if (manifest?.id === id) return { id, version: typeof manifest.version === "string" ? manifest.version : undefined, target };
    } catch { /* no bundled plugin with this id */ }
    return null;
  }

  async function inspectTarget(id) {
    const target = path.join(rootReal, id);
    let stats;
    try {
      stats = await fs.lstat(target);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (!stats.isDirectory()) throw fail("conflict", `An unrelated file or symlink already uses the plugin id ${id}`);
    let manifest;
    try {
      const file = path.join(target, MANIFEST);
      const manifestStats = await fs.lstat(file);
      if (!manifestStats.isFile()) throw new Error("not a regular file");
      manifest = JSON.parse(await readBounded(file, MAX_MANIFEST_BYTES));
    } catch {
      throw fail("conflict", `The existing ${id} directory is not an installed plugin; remove it before installing`);
    }
    if (manifest?.id !== id) throw fail("conflict", `The existing ${id} directory belongs to another plugin; refusing to replace it`);
    return { id, version: typeof manifest.version === "string" ? manifest.version : undefined, target };
  }
  async function verifyStaged(state) {
    const stageReal = await fs.realpath(state.stageDir);
    if (stageReal !== state.stageReal || !within(rootReal, stageReal)) throw fail("commit_failed", "The staged plugin moved outside the staging area");
    const pluginReal = await fs.realpath(state.pluginDir);
    if (pluginReal !== state.pluginReal || !within(stageReal, pluginReal)) throw fail("commit_failed", "The staged plugin directory changed");
    const manifest = await readManifestFrom(pluginReal);
    if (manifest.sha256 !== state.manifestSha256 ||
        manifest.manifest?.id !== descriptorData(state.descriptor)?.id ||
        manifest.manifest?.version !== descriptorData(state.descriptor)?.version ||
        manifest.manifest?.entry !== state.entryRel) {
      throw fail("commit_failed", "The plugin manifest changed after it was reviewed");
    }
    const entryReal = await fs.realpath(path.join(pluginReal, state.entryRel));
    if (entryReal !== state.entryReal || !inside(pluginReal, entryReal)) throw fail("commit_failed", "The plugin entry changed after it was reviewed");
    if (await hashFile(entryReal) !== state.entrySha256) throw fail("commit_failed", "The plugin entry changed after it was reviewed");
    const snapshot = await snapshotTree(pluginReal);
    if (snapshot.sha256 !== state.treeSha256) throw fail("commit_failed", "The staged plugin changed after it was reviewed");
  }

  async function prepare({ kind, source, signal, onProgress } = {}) {
    throwIfAborted(signal);
    await ready;
    if (readyError) throw new PluginInstallError("install_failed", `Cannot prepare plugin storage: ${readyError.message}`, { cause: readyError });
    if (kind !== "git" && kind !== "bun") throw fail("invalid_source", "Plugin kind must be git or bun");
    const progress = (message) => {
      try {
        onProgress?.(message);
      } catch {
        /* a progress listener cannot fail an install */
      }
    };
    const token = randomUUID();
    const stageDir = path.join(stagingRoot, token);
    tokens.set(token, { token, stageDir, status: "preparing" });
    try {
      await fs.mkdir(stageDir, { recursive: false, mode: 0o700 });
      const stageReal = await fs.realpath(stageDir);
      if (!within(rootReal, stageReal)) throw fail("install_failed", "The staging directory escapes plugin storage");
      const staged = kind === "git"
        ? await stageGit({ token, stageDir, source, signal, progress })
        : await stageBun({ stageDir, source, signal, progress });
      throwIfAborted(signal);

      const data = descriptorData(staged.descriptor);
      if (!data || typeof data.id !== "string" || !ID.test(data.id)) throw fail("invalid_manifest", "Plugin validator returned no usable id");
      const existing = (await inspectTarget(data.id)) ?? (await inspectBundled(data.id));
      const target = path.join(rootReal, data.id);
      const descriptor = rebasePaths(staged.descriptor, staged.pluginReal, target);
      const entryRel = relativeTo(staged.pluginReal, staged.entryReal);
      if (typeof entryRel !== "string" || entryRel.split("/").some((part) => !part || part === "." || part === "..")) {
        throw fail("invalid_manifest", "Plugin validator returned an unsafe entry path");
      }
      const manifestSha256 = staged.manifest.sha256;
      const entrySha256 = await hashFile(staged.entryReal);
      const artifact = await snapshotTree(staged.pluginReal);
      const state = {
        token, stageDir, stageReal, pluginDir: staged.pluginDir, pluginReal: staged.pluginReal,
        entryReal: staged.entryReal, entryRel, manifestSha256, entrySha256, treeSha256: artifact.sha256,
        descriptor, kind, source: staged.source, requested: staged.requested, resolved: staged.resolved,
        review: undefined, status: "prepared",
      };
      state.review = buildReview({
        kind, source: staged.source, requested: staged.requested, resolved: staged.resolved,
        descriptor, existing, artifact, installedRoot: rootReal, home, cgs, dataRoot,
      });
      state.descriptor = descriptor;
      tokens.set(token, state);
      return { token, descriptor: clone(descriptor), review: clone(state.review) };
    } catch (error) {
      tokens.delete(token);
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      if (error instanceof PluginInstallError || error?.name === "AbortError") throw error;
      throw new PluginInstallError("install_failed", error?.message ?? String(error), { cause: error });
    }
  }

  async function commit(token) {
    if (typeof token !== "string" || !TOKEN.test(token)) throw fail("unknown_token", "Unknown plugin install token");
    const state = tokens.get(token);
    if (!state) throw fail("unknown_token", "Unknown or expired plugin install token");
    if (state.status === "committed") return clone(state.descriptor);
    if (state.status !== "prepared") throw fail("unknown_token", "This plugin install token is no longer pending");
    const id = descriptorData(state.descriptor)?.id;
    if (typeof id !== "string" || !ID.test(id)) throw fail("unknown_token", "The staged plugin has no id");
    return withLock(`plugin:${id}`, async () => {
      if (state.status === "committed") return clone(state.descriptor);
      if (state.status !== "prepared") throw fail("unknown_token", "This plugin install token is no longer pending");
      const target = path.join(rootReal, id);
      try {
        await verifyStaged(state);
        const existing = await inspectTarget(id);
        await writeJsonAtomic(path.join(state.pluginReal, INSTALL_META), {
          apiVersion: 1,
          id,
          name: descriptorData(state.descriptor)?.name,
          version: descriptorData(state.descriptor)?.version,
          kind: state.kind,
          source: state.source,
          requested: state.requested,
          resolved: state.resolved,
          manifest: { entry: state.entryRel, sha256: state.manifestSha256 },
          entry: { sha256: state.entrySha256 },
          tree: { sha256: state.treeSha256 },
          installedAt: new Date().toISOString(),
        });
        await writeJsonAtomic(path.join(state.stageDir, "journal.json"), {
          apiVersion: 1, token, id, createdAt: new Date().toISOString(),
        });
        const previous = path.join(state.stageDir, "previous");
        if (await exists(previous)) throw fail("commit_failed", "The staging backup directory is already present");
        let movedOld = false;
        try {
          if (existing) {
            await fs.rename(target, previous);
            movedOld = true;
            const moved = await readManifestFrom(previous);
            if (moved.manifest?.id !== id) throw fail("conflict", "The existing plugin changed while it was being replaced");
          }
          await fs.rename(state.pluginDir, target);
        } catch (error) {
          if (movedOld) {
            try {
              await fs.rename(previous, target);
            } catch (restoreError) {
              throw new PluginInstallError(
                "commit_failed",
                `The plugin swap failed and the previous version could not be restored: ${restoreError.message}`,
                { cause: error },
              );
            }
          }
          throw error;
        }
        state.status = "committed";
        await fs.rm(state.stageDir, { recursive: true, force: true }).catch(() => {});
        return clone(state.descriptor);
      } catch (error) {
        if (state.status !== "committed") {
          state.status = "failed";
          const previous = path.join(state.stageDir, "previous");
          if (!(await exists(previous).catch(() => false))) {
            tokens.delete(token);
            await fs.rm(state.stageDir, { recursive: true, force: true }).catch(() => {});
          }
        }
        if (error instanceof PluginInstallError) throw error;
        throw new PluginInstallError("commit_failed", error?.message ?? String(error), { cause: error });
      }
    });
  }

  async function discard(token) {
    if (typeof token !== "string" || !TOKEN.test(token)) return false;
    const state = tokens.get(token);
    if (!state || state.status === "committed") return false;
    const id = descriptorData(state.descriptor)?.id;
    const remove = async () => {
      const current = tokens.get(token);
      if (!current || current.status === "committed") return false;
      tokens.delete(token);
      await fs.rm(current.stageDir, { recursive: true, force: true }).catch(() => {});
      return true;
    };
    // A concurrent commit holds the plugin lock; once it returns, the token is committed and must not be deleted.
    return typeof id === "string" ? withLock(`plugin:${id}`, remove) : remove();
  }

  async function uninstall(id) {
    if (typeof id !== "string" || !ID.test(id)) throw fail("invalid_source", "Invalid plugin id");
    await ready;
    if (readyError) throw new PluginInstallError("install_failed", `Cannot uninstall plugin: ${readyError.message}`, { cause: readyError });
    return withLock(`plugin:${id}`, async () => {
      const existing = await inspectTarget(id);
      if (!existing) return false;
      const tombstone = path.join(stagingRoot, `remove-${randomUUID()}`);
      await fs.rename(existing.target, tombstone);
      await fs.rm(tombstone, { recursive: true, force: true }).catch(() => {});
      return true;
    });
  }

  return { prepare, commit, discard, uninstall };
}
