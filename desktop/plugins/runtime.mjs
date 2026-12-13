import fs from "node:fs/promises";
import path from "node:path";
import { readPluginCatalog, readJson, writeJson } from "./files.mjs";
import { pluginError, toPluginError } from "./errors.mjs";
import { normalizeLocale } from "./locale.mjs";
import { EVENT_PERMISSION } from "./plugin-context.mjs";
import { connectPluginChild } from "./rpc-child.mjs";
import { createPluginSandbox, resolvePluginBun } from "./sandbox.mjs";

const grant = (plugin) => JSON.stringify([plugin.version, plugin.mode, plugin.permissions, plugin.fsReadScopes, plugin.network]);

const BROKER_ENV_KEYS = [
  "PATH", "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
  "SYSTEMROOT", "WINDIR", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES",
  "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", "CGS_HOME", "CLAUDE_CONFIG_DIR",
];

function brokerEnv() {
  const env = {};
  for (const key of BROKER_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/** Electron owns the approved catalog; its one Bun broker selects isolated workers for installed plugins. */
export function createPluginRuntime({
  runtimeDir, bundledDir = path.join(runtimeDir, "bundled"), installedDir, stateDir, resolveBun, idleMs = 60_000, log = console.error,
  capability, onDescriptors, onDeactivated, onTools, onPermissionsChanged, getInitialEvents, allowThirdParty = true, initialLocale = "en",
}) {
  const configFile = path.join(stateDir, "plugin-state.json");
  const grantsFile = path.join(stateDir, "plugin-grants.json");
  const bunForPlugins = () => resolvePluginBun(resolveBun);
  const sandbox = createPluginSandbox(runtimeDir, bunForPlugins, { stateDir });
  const listeners = new Set();
  const settingsListeners = new Set();
  const enabled = new Map();
  let loaded;
  let queue = Promise.resolve();
  let host;
  let closing = false;
  let hostError;
  let failures = new Map();
  let toolProblems = new Map();
  let currentLocale = normalizeLocale(initialLocale, "en");
  function checkInstall() {
    if (!allowThirdParty) throw pluginError("chromium_sandbox_required");
    return sandbox.check();
  }

  function state() {
    return loaded ??= Promise.all([
      readPluginCatalog(bundledDir, log, "builtin"), readJson(configFile, []), readJson(grantsFile, []),
    ]).then(async ([builtin, disabled, grants]) => {
      if (!Array.isArray(disabled) || !disabled.every((id) => typeof id === "string")) throw pluginError("invalid_plugin_state");
      const config = { builtin, catalog: builtin, disabled: new Set(disabled), grants: new Map(grants) };
      await reloadCatalog(config);
      return config;
    });
  }

  async function reloadCatalog(config) {
    if (!installedDir) return;
    const allowed = new Map(config.builtin.map((plugin) => [plugin.id, plugin]));
    for (const plugin of await readPluginCatalog(installedDir, log, "installed")) {
      if (config.grants.get(plugin.id) !== grant(plugin)) continue;
      allowed.set(plugin.id, { ...plugin, builtin: allowed.has(plugin.id) });
    }
    config.catalog = [...allowed.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function snapshot({ catalog, disabled }) {
    return catalog.map(({ id, name, description, i18n, version, mode, source, builtin }) => ({
      id, name, ...(description !== undefined ? { description } : {}), ...(i18n ? { i18n } : {}),
      version, mode, builtin: source === "builtin" || builtin === true,
      // An installed upgrade can share a bundled ID, but cannot grant the native selection capability.
      ...(id === "desktop-auto" && source === "builtin" && { desktopAuto: true }),
      enabled: !disabled.has(id),
      error: disabled.has(id) ? undefined : failures.get(id) ?? hostError,
      toolProblem: disabled.has(id) ? undefined : toolProblems.get(id),
    }));
  }

  function notify(config) {
    if (!listeners.size) return;
    const statuses = snapshot(config);
    for (const listener of listeners) listener(statuses);
  }

  function transition(work) {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }

  function stop() {
    const previous = host;
    host = undefined;
    return previous?.stop();
  }

  function deactivate(id) {
    const withdrawn = Promise.resolve(onTools?.(id, [])).catch(() => {});
    onDeactivated?.(id);
    return withdrawn;
  }

  async function reconcile(config) {
    if (closing) return;
    hostError = undefined;
    failures = new Map();
    const descriptors = [];
    const previous = [...enabled.keys()];
    enabled.clear();
    for (const plugin of config.catalog) {
      if (config.disabled.has(plugin.id)) continue;
      try {
        const dataDir = path.join(stateDir, "plugin-data", plugin.id);
        let command;
        if (plugin.source === "installed") {
          await checkInstall();
          await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
          if (!(await fs.lstat(dataDir)).isDirectory()) throw pluginError("invalid_data_dir");
          command = await sandbox.command(plugin, dataDir, idleMs);
        }
        enabled.set(plugin.id, plugin);
        const { id, name, description, i18n, version, entry, permissions, activation, fsReadScopeMap } = plugin;
        descriptors.push({
          id, name, ...(description !== undefined ? { description } : {}), ...(i18n ? { i18n } : {}),
          version, entry, permissions, activation, dataDir, source: plugin.source, sandbox: command, locale: currentLocale,
          ...(permissions.includes("fs:read") && { fsReadScopeMap }),
        });
      } catch (error) {
        failures.set(plugin.id, toPluginError(error));
      }
    }
    await Promise.all(previous.filter((id) => !enabled.has(id)).map((id) => deactivate(id)));
    try {
      const result = await onDescriptors?.([...enabled.values()]);
      for (const { id, code, message } of result?.errors ?? []) failures.set(id, toPluginError({ code: code ?? "overlay_invalid", message }));
      if (!descriptors.length) {
        await stop();
        return;
      }
      if (!host?.alive) {
        await stop();
        if (closing) return;
        const bun = bunForPlugins();
        if (!bun) throw pluginError("bun_not_found");
        const child = connectPluginChild({
          command: bun, args: ["--no-env-file", path.join(runtimeDir, "host.mjs"), String(idleMs)], cwd: runtimeDir, env: brokerEnv(), log,
          onExit: (error) => {
            if (host !== child) return;
            hostError = toPluginError(error);
            for (const id of enabled.keys()) deactivate(id);
            onPermissionsChanged?.();
            notify(config);
          },
          onCall: ({ pluginId, method, args }) => {
            const plugin = enabled.get(pluginId);
            if (!plugin || !capability) throw new Error("Plugin capability is unavailable");
            return capability(plugin, method, args);
          },
          onEvent: ({ pluginId, event, value }) => {
            if (event === "deactivated") deactivate(pluginId);
            if (event === "tools" && enabled.get(pluginId)?.permissions.includes("agent:tools")) onTools?.(pluginId, value);
            else if (event === "settings" && enabled.has(pluginId)) {
              for (const listener of settingsListeners) listener(pluginId, value);
            } else if (event === "error" && enabled.has(pluginId)) {
              failures.set(pluginId, toPluginError(value));
              onPermissionsChanged?.();
              notify(config);
            }
          },
        });
        host = child;
      }
      const initialEvents = getInitialEvents?.();
      for (const descriptor of descriptors) descriptor.initialEvents = initialEvents;
      for (const [id, error] of await host.request("configure", { descriptors })) failures.set(id, toPluginError(error));
    } catch (error) {
      hostError = toPluginError(error);
      log(`Desktop plugins: ${error?.message ?? String(error)}`);
    } finally {
      onPermissionsChanged?.();
      notify(config);
    }
  }

  async function settings(method, payload) {
    await queue;
    if (closing || !host?.alive) {
      if (method === "close" || method === "release") return null;
      throw pluginError(hostError?.code ?? "host_not_running", hostError?.params);
    }
    return host.request(method, payload);
  }

  return {
    hasPermission(permission) {
      if (closing || hostError) return false;
      for (const plugin of enabled.values()) {
        if (!failures.has(plugin.id) && plugin.permissions.includes(permission)) return true;
      }
      return false;
    },
    reportToolProblems(problems) {
      toolProblems = problems;
      if (loaded) void loaded.then(notify, () => {});
    },
    start: () => transition(async () => {
      if (!closing && !host?.alive) await reconcile(await state());
    }),
    async list() {
      await queue;
      return snapshot(await state());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeSettings(listener) {
      settingsListeners.add(listener);
      return () => settingsListeners.delete(listener);
    },
    checkInstall,
    replace: (prepared, commit) => transition(async () => {
      await checkInstall();
      const config = await state();
      const { id } = prepared;
      if (enabled.has(id)) {
        config.disabled.add(id);
        await reconcile(config);
      }
      const persistDisabled = await readJson(configFile, []);
      const wasDisabled = persistDisabled.includes(id);
      try {
        const installed = await commit();
        const grants = new Map(config.grants).set(id, grant(installed));
        await writeJson(grantsFile, [...grants]);
        config.grants = grants;
        await reloadCatalog(config);
      } finally {
        if (!wasDisabled) config.disabled.delete(id);
        await reconcile(config);
      }
      return snapshot(config);
    }),
    uninstall: (id, remove) => transition(async () => {
      const config = await state();
      if (config.builtin.some((plugin) => plugin.id === id) || !config.catalog.some((plugin) => plugin.id === id)) {
        throw pluginError("cannot_uninstall");
      }
      const wasDisabled = config.disabled.has(id);
      config.disabled.add(id);
      await reconcile(config);
      try {
        await remove(id);
        const grants = new Map(config.grants);
        grants.delete(id);
        await writeJson(grantsFile, [...grants]);
        config.grants = grants;
        await reloadCatalog(config);
        config.disabled.delete(id);
        await writeJson(configFile, [...config.disabled]);
      } finally {
        if (!wasDisabled) config.disabled.delete(id);
        await reconcile(config);
      }
      return snapshot(config);
    }),
    setEnabled: (id, enabled) => transition(async () => {
      const config = await state();
      if (closing || typeof enabled !== "boolean" || !config.catalog.some((plugin) => plugin.id === id)) throw pluginError("invalid_plugin_change");
      if (config.disabled.has(id) === enabled) {
        const next = new Set(config.disabled);
        if (enabled) next.delete(id);
        else next.add(id);
        await writeJson(configFile, [...next]);
        config.disabled = next;
        await reconcile(config);
      } else if (enabled && !host?.alive) {
        await reconcile(config);
      }
      return snapshot(config);
    }),
    open: (pluginId, client) => settings("open", { pluginId, client }),
    close: (pluginId, client) => settings("close", { pluginId, client }),
    action: (pluginId, client, action) => settings("action", { pluginId, client, action }),
    release: (client) => settings("release", { client }),
    windowRpc: (pluginId, windowId, name, data) => {
      if (closing || !enabled.has(pluginId) || !host?.alive) throw pluginError("plugin_inactive");
      return host.request("windowRpc", { pluginId, windowId, name, data });
    },
    invokeTool: (pluginId, name, callId, data) => settings("tool", { pluginId, name, callId, data }),
    cancelTool: (pluginId, callId) => settings("cancel", { pluginId, callId }),
    setLocale(nextLocale) {
      const normalized = normalizeLocale(nextLocale, "");
      if (!normalized || normalized === currentLocale) return;
      currentLocale = normalized;
      if (!host?.alive || closing) return;
      void host.request("locale", { locale: currentLocale }).catch((error) => log(error.message));
    },
    publish(event, data) {
      if (!host?.alive || closing) return;
      for (const plugin of enabled.values()) {
        if (plugin.permissions.includes(EVENT_PERMISSION[event])) {
          void host.request("publish", { pluginId: plugin.id, event, data }).catch((error) => log(error.message));
        }
      }
    },
    shutdown() {
      closing = true;
      for (const id of enabled.keys()) deactivate(id);
      enabled.clear();
      onPermissionsChanged?.();
      onDescriptors?.([]);
      return stop();
    },
  };
}
