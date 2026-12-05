import { encodePluginError, pluginError } from "./errors.mjs";
import { normalizeLocale, pickLocalized, translateMessages } from "./locale.mjs";

export const EVENT_PERMISSION = {
  "session:activity": "session:read",
  "session:turn": "session:read",
  "session:message": "session:read",
  "session:tool": "session:read",
  "session:content": "session:content",
  "app:window": "window:overlay",
};

const TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const MAX_TOOL_PARAMETERS_BYTES = 64 * 1024;

export function validateToolDefinition(tool) {
  if (!tool || typeof tool !== "object" || Array.isArray(tool) ||
      typeof tool.name !== "string" || !TOOL_NAME.test(tool.name) ||
      typeof tool.description !== "string" || !tool.description.trim() || tool.description.length > 2048 ||
      !tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters) || tool.parameters.type !== "object" ||
      !["safe", "confirm"].includes(tool.risk) ||
      (tool.promptHint !== undefined && (typeof tool.promptHint !== "string" || tool.promptHint.length > 512))) {
    throw new TypeError("Invalid desktop plugin tool");
  }
  const encodedParams = JSON.stringify(tool.parameters);
  if (!encodedParams || Buffer.byteLength(encodedParams, "utf8") > MAX_TOOL_PARAMETERS_BYTES) {
    throw new TypeError("Plugin tool parameters schema exceeds size limit");
  }
  const { name, description, parameters, risk, promptHint } = tool;
  return { name, description, parameters: structuredClone(parameters), risk, ...(promptHint !== undefined ? { promptHint } : {}) };
}

function permitted(plugin, permission) {
  if (!plugin.permissions?.includes(permission)) throw new Error(`Plugin permission required: ${permission}`);
}

export function createPluginContext(plugin, active, { storage, broker, parseSettings, changed }) {
  const { id, name, version, description, i18n: manifestI18n } = plugin;
  const invoke = (permission, method, ...args) => {
    permitted(plugin, permission);
    return broker(method, args);
  };
  const currentLocale = () => normalizeLocale(plugin.locale, "en");
  const i18n = {
    get locale() { return currentLocale(); },
    onChange(handler) {
      if (typeof handler !== "function") throw new TypeError("Expected a locale change handler");
      active.localeListeners.add(handler);
      return () => active.localeListeners.delete(handler);
    },
    t(messages, key, params, locale) {
      return translateMessages(messages, key, params, locale ?? currentLocale());
    },
    pick(byLocale, fallback, locale) {
      return pickLocalized(byLocale, locale ?? currentLocale(), fallback);
    },
    createTranslator(messages) {
      return (key, params, locale) => translateMessages(messages, key, params, locale ?? currentLocale());
    },
  };
  return {
    plugin: Object.freeze({
      id, name, version, ...(description !== undefined ? { description } : {}),
      ...(manifestI18n ? { i18n: structuredClone(manifestI18n) } : {}),
      assetsUrl: `cgs-plugin://${id}/`,
    }),
    i18n,
    storage,
    events: {
      on(event, handler) {
        const permission = Object.hasOwn(EVENT_PERMISSION, event) && EVENT_PERMISSION[event];
        if (!permission || typeof handler !== "function") throw new TypeError("Invalid plugin event subscription");
        permitted(plugin, permission);
        let list = active.events.get(event);
        if (!list) active.events.set(event, list = new Set());
        list.add(handler);
        if (plugin.lastEvents.has(event)) {
          Promise.resolve(handler(structuredClone(plugin.lastEvents.get(event)))).catch((error) => {
            console.error(`[${plugin.id}] ${event}:`, error);
          });
        }
        return () => list.delete(handler);
      },
    },
    ui: {
      renderSettings(schema) {
        active.settings = parseSettings(schema);
        changed("settings", active.settings.schema);
      },
      onSettingsAction(handler) {
        if (typeof handler !== "function") throw new TypeError("Expected a settings action handler");
        active.action = handler;
      },
    },
    windows: {
      open: (options) => invoke("window:overlay", "windows.open", options),
      close: (windowId) => invoke("window:overlay", "windows.close", windowId),
      resize: (windowId, size) => invoke("window:overlay", "windows.resize", windowId, size),
      setAlwaysOnTop: (windowId, enabled) => invoke("window:overlay", "windows.setAlwaysOnTop", windowId, enabled),
      setClickThrough: (windowId, enabled) => invoke("window:overlay", "windows.setClickThrough", windowId, enabled),
      bounds: (windowId) => invoke("window:overlay", "windows.bounds", windowId),
      followMainWindow: (windowId, enabled) => invoke("window:overlay", "windows.followMainWindow", windowId, enabled),
      send: (windowId, name, data) => invoke("window:overlay", "windows.send", windowId, name, data ?? null),
      onRpc(handler) {
        permitted(plugin, "window:overlay");
        if (typeof handler !== "function") throw new TypeError("Expected a plugin window RPC handler");
        active.windowRpc = handler;
      },
    },
    sessions: {
      focus: () => invoke("session:control", "session.focus"),
      select: (target) => invoke("session:control", "session.select", target),
      fill: (text) => invoke("session:control", "session.fill", text),
      importSession(payload) {
        const permission = "sessions:import";
        if (!plugin.permissions.includes(permission)) throw new Error(encodePluginError(pluginError("permission_required", { permission })));
        return broker("session.import", [payload]);
      },
    },
    fs: {
      scopes: Object.freeze(plugin.permissions.includes("fs:read") ? { ...plugin.fsReadScopeMap } : {}),
      readFile: (file, options) => options === undefined
        ? invoke("fs:read", "fs.readFile", file)
        : invoke("fs:read", "fs.readFile", file, options),
      readdir: (dir) => invoke("fs:read", "fs.readdir", dir),
      stat: (file) => invoke("fs:read", "fs.stat", file),
      sqlite: (file, sql, params = []) => invoke("fs:read", "fs.sqlite", file, sql, params),
    },
    account: {
      balance: () => invoke("account:balance", "account.balance"),
    },
    network: {
      fetch: (url, options = {}) => invoke("network", "network.fetch", url, options),
    },
    services: {
      provide(name, handler) {
        if (!TOOL_NAME.test(name) || typeof handler !== "function" || active.services.has(name)) throw new TypeError("Invalid or duplicate plugin service");
        active.services.set(name, handler);
      },
      call: (target, service, payload) => broker("services.call", [target, service, payload]),
    },
    tools: {
      register(tool, handler) {
        permitted(plugin, "agent:tools");
        if (typeof handler !== "function") throw new TypeError("Invalid or duplicate desktop plugin tool");
        const definition = validateToolDefinition(tool);
        if (active.tools.has(definition.name)) throw new TypeError("Invalid or duplicate desktop plugin tool");
        active.tools.set(definition.name, { definition, handler });
        changed("tools", Array.from(active.tools.values(), (entry) => entry.definition));
      },
    },
  };
}
