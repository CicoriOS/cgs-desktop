import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeLocale } from "./locale.mjs";
export async function readJson(file, missing) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return missing;
    throw error;
  }
}

export async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export function inside(root, file) {
  const relative = path.relative(root, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const ID = /^(?!(?:aux|con|nul|prn|com[1-9]|lpt[1-9])$)[a-z][a-z0-9-]{0,63}$/;
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/;
const ENTRY_PART = /^(?!\.{1,2}$)[a-zA-Z0-9_.-]+$/;
const PERMISSIONS = new Set(["window:overlay", "ui:style", "session:read", "session:content", "session:control",
  "sessions:import", "fs:read", "account:balance", "network", "agent:tools"]);
const PATH_VARIABLES = new Set(["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "TEMP", "TMP", "TMPDIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "SYSTEMROOT", "WINDIR", "PROGRAMFILES",
  "CGS_HOME", "AGENT_DIR", "CLAUDE_CONFIG_DIR"]);
const WINDOWS_VARIABLES = new Set(["APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "USERPROFILE", "SYSTEMROOT", "WINDIR", "PROGRAMFILES"]);

function checkedList(value, convert) {
  if (!Array.isArray(value) || value.length > 64) throw new Error("Invalid plugin manifest list");
  return [...new Set(value.map(convert))];
}

function expandScope(input) {
  if (typeof input !== "string" || input.length > 2048 || input.includes("\0")) throw new Error("Invalid fsReadScopes entry");
  const home = os.homedir();
  const cgs = path.join(home, process.env.PI_CONFIG_DIR?.trim() || ".cgs");
  const defaults = {
    HOME: home, USERPROFILE: home, CGS_HOME: cgs,
    AGENT_DIR: process.env.PI_CODING_AGENT_DIR || path.join(cgs, "agent"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    TEMP: os.tmpdir(), TMP: os.tmpdir(), TMPDIR: os.tmpdir(),
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"), XDG_CACHE_HOME: path.join(home, ".cache"),
  };
  let skip = false;
  const expanded = input.replace(/\$\{([^{}]*)\}/g, (_, key) => {
    if (process.platform !== "win32" && WINDOWS_VARIABLES.has(key) && !process.env[key]) {
      skip = true;
      return "";
    }
    const value = PATH_VARIABLES.has(key) && (process.env[key] || defaults[key]);
    if (!value || !path.isAbsolute(value)) throw new Error(`Unsupported path variable \${${key}}`);
    return value;
  });
  if (expanded.includes("${") || (!skip && !path.isAbsolute(expanded))) throw new Error("Plugin read scope must expand to an absolute path");
  return skip ? undefined : path.resolve(expanded);
}

function domain(input) {
  if (typeof input !== "string" || input.length > 253 || !/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(input) ||
      input.split(".").some((label) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) {
    throw new Error("Plugin network entries must be exact domain names");
  }
  return input.toLowerCase();
}

async function localEntry(root, relative, kind) {
  if (typeof relative !== "string" || relative.length > 1024 || !relative.split("/").every((part) => ENTRY_PART.test(part))) {
    throw new Error("Invalid plugin asset or entry path");
  }
  const file = await fs.realpath(path.join(root, relative));
  const stats = await fs.stat(file);
  if (!inside(root, file) || !(kind === "directory" ? stats.isDirectory() : stats.isFile())) throw new Error("Plugin path escapes package or has wrong kind");
  return file;
}

/** Parse a packaged manifest before loading code. `allowSource` is used only for staging Git builds. */
function parseManifestI18n(raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Unsupported plugin manifest");
  const entries = Object.entries(raw);
  if (entries.length > 64) throw new Error("Unsupported plugin manifest");
  const out = {};
  for (const [rawLocale, meta] of entries) {
    const locale = normalizeLocale(rawLocale, "");
    if (!locale || !meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("Unsupported plugin manifest");
    const item = {};
    if (meta.name !== undefined) {
      if (typeof meta.name !== "string" || !meta.name.trim() || meta.name.length > 128 || /[\u0000-\u001f\u007f]/.test(meta.name)) {
        throw new Error("Unsupported plugin manifest");
      }
      item.name = meta.name.trim();
    }
    if (meta.description !== undefined) {
      if (typeof meta.description !== "string" || meta.description.length > 512 || /[\u0000-\u001f\u007f]/.test(meta.description)) {
        throw new Error("Unsupported plugin manifest");
      }
      item.description = meta.description.trim();
    }
    if (item.name || item.description) out[locale] = item;
  }
  return Object.keys(out).length ? out : undefined;
}

export async function validatePlugin(dir, expectedId, { allowSource = false } = {}) {
  const root = await fs.realpath(dir);
  const manifest = await readJson(await localEntry(root, "cgs-plugin.json", "file"));
  const { apiVersion, id, name, description, version, activation, mode = "normal" } = manifest ?? {};
  if (apiVersion !== 1 || typeof id !== "string" || !ID.test(id) || (expectedId !== undefined && id !== expectedId) ||
      typeof name !== "string" || !name.trim() || name.length > 128 || /[\u0000-\u001f\u007f]/.test(name) ||
      (description !== undefined && (typeof description !== "string" || description.length > 512 || /[\u0000-\u001f\u007f]/.test(description))) ||
      typeof version !== "string" || version.length > 128 || !VERSION.test(version) ||
      !["onStartup", "onDemand"].includes(activation) || !["normal", "overlay"].includes(mode)) {
    throw new Error("Unsupported plugin manifest");
  }
  const i18n = parseManifestI18n(manifest.i18n);
  const permissions = checkedList(manifest.permissions, (permission) => {
    if (!PERMISSIONS.has(permission)) throw new Error("Unknown plugin permission");
    return permission;
  });
  const scopeEntries = [];
  for (const template of checkedList(manifest.fsReadScopes ?? [], (value) => value)) {
    const expanded = expandScope(template);
    if (expanded !== undefined) scopeEntries.push([template, expanded]);
  }
  const fsReadScopeMap = Object.fromEntries(scopeEntries);
  const fsReadScopes = [...new Set(Object.values(fsReadScopeMap))];
  const network = checkedList(manifest.network ?? [], domain);
  if (permissions.includes("fs:read") !== !!fsReadScopes.length || permissions.includes("network") !== !!network.length ||
      permissions.includes("ui:style") !== (mode === "overlay") || (mode === "overlay" && permissions.includes("window:overlay"))) {
    throw new Error("Plugin permissions do not match the manifest's mode or scopes");
  }
  const entry = await localEntry(root, manifest.entry, "file");
  if (!entry.endsWith(".mjs") && !(allowSource && /\.(?:ts|mts)$/.test(entry))) throw new Error("Plugin requires a built .mjs entry");
  const assetsDir = manifest.assetsDir === undefined ? undefined : await localEntry(root, manifest.assetsDir, "directory");
  let overlay;
  if (mode === "overlay") {
    if (!assetsDir) throw new Error("Overlay plugins require assetsDir");
    const stylesheet = await localEntry(assetsDir, manifest.overlay, "file");
    if (!stylesheet.endsWith(".css")) throw new Error("Plugin overlay must be a CSS asset");
    overlay = path.relative(assetsDir, stylesheet).split(path.sep).join("/");
  }
  if (permissions.includes("window:overlay") && !assetsDir) throw new Error("Plugin windows require assetsDir");
  return {
    root, id, name, ...(description !== undefined ? { description: description.trim() } : {}), ...(i18n ? { i18n } : {}),
    version, activation, mode, entry, permissions, fsReadScopes, fsReadScopeMap, network, assetsDir, overlay,
  };
}
/** Scan only a known app-managed catalog; entries and package roots never follow symlinks. */
export async function readPluginCatalog(dir, log, source) {
  let entries;
  let root;
  try {
    root = await fs.realpath(dir);
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const plugins = [];
  for (const item of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!item.isDirectory() || !ID.test(item.name)) continue;
    try {
      plugins.push({ ...await validatePlugin(path.join(root, item.name), item.name), source });
    } catch (error) {
      log(`Skipping ${source} plugin ${item.name}: ${error.message}`);
    }
  }
  return plugins;
}
