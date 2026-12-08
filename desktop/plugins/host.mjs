// Run by Bun, not Electron. The broker imports app code; downloaded code is imported only by its isolated peer.
import { Console } from "node:console";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { encodePluginError, pluginError } from "./errors.mjs";
import { readJson, writeJson } from "./files.mjs";
import { normalizeLocale } from "./locale.mjs";
import { createPluginContext, EVENT_PERMISSION, validateToolDefinition } from "./plugin-context.mjs";
import { VERSION, readMessages, writeMessage } from "./protocol.mjs";
import { connectPluginChild } from "./rpc-child.mjs";
import { parseSettings, settingsAction } from "./settings-schema.mjs";
process.title = "cgsdesktop-plugin-host";
const reply = (message) => writeMessage(process.stdout, message);
globalThis.console = new Console(process.stderr);
const idleMs = Number(process.argv[2]);
const isolated = process.argv[3] === "--sandboxed";
const plugins = new Map();
const inflight = new Set();
const upstream = new Map();
let sequence = 0;

function parentCall(pluginId, method, args) {
  if (upstream.size >= 32) return Promise.reject(new Error("Too many plugin capability calls"));
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("Plugin capability timed out")), 16_000);
    const finish = (error, value) => {
      clearTimeout(timer);
      upstream.delete(id);
      if (error) reject(error);
      else resolve(value);
    };
    upstream.set(id, finish);
    try {
      reply({ type: "call", id, pluginId, method, args });
    } catch (error) {
      finish(error);
    }
  });
}

const publish = (plugin, event, value) => reply({ type: "event", pluginId: plugin.id, event, value });

function serial(plugin, run) {
  const result = plugin.tail.then(run);
  plugin.tail = result.catch(() => {});
  return result;
}

const MAX_STORAGE_BYTES = 4 * 1024 * 1024;
const MAX_STORAGE_KEYS = 1024;
const MAX_STORAGE_KEY_CHARS = 256;

function validateToolList(list) {
  if (!Array.isArray(list) || list.length > 64) throw new TypeError("Invalid plugin tool list");
  const seen = new Set();
  return list.map((item) => {
    const def = validateToolDefinition(item);
    if (seen.has(def.name)) throw new TypeError("Duplicate plugin tool in worker list");
    seen.add(def.name);
    return def;
  });
}

function normalizeToolReply(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !["ok", "unavailable", "error"].includes(value.status)) {
    return { status: "error", message: "Invalid plugin tool response" };
  }
  if (value.message !== undefined && typeof value.message !== "string") {
    return { status: value.status, ...(value.value !== undefined ? { value: value.value } : {}), message: String(value.message).slice(0, 4096) };
  }
  return value;
}

async function openStorage(dataDir) {
  const file = path.join(dataDir, "kv.json");
  const rawRows = await readJson(file, []);
  const rows = Array.isArray(rawRows) ? rawRows.filter((entry) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string") : [];
  const values = new Map(rows);
  let tail = Promise.resolve();
  const update = (key, encoded) => {
    if (typeof key !== "string" || !key || key.length > MAX_STORAGE_KEY_CHARS) throw new TypeError("Invalid storage key");
    const result = tail.then(async () => {
      const next = new Map(values);
      if (encoded === undefined) next.delete(key);
      else {
        if (!next.has(key) && next.size >= MAX_STORAGE_KEYS) throw new RangeError("Plugin storage key limit exceeded");
        next.set(key, JSON.parse(encoded));
      }
      const serialized = JSON.stringify([...next]);
      if (Buffer.byteLength(serialized, "utf8") > MAX_STORAGE_BYTES) throw new RangeError("Plugin storage size limit exceeded");
      await writeJson(file, [...next]);
      if (encoded === undefined) values.delete(key);
      else values.set(key, next.get(key));
    });
    tail = result.catch(() => {});
    return result;
  };
  return {
    get: (key) => structuredClone(values.get(key)),
    set: (key, value) => {
      const encoded = JSON.stringify(value);
      if (encoded === undefined) throw new TypeError("Expected a JSON value");
      return update(key, encoded);
    },
    delete: (key) => update(key, undefined),
  };
}

async function deactivate(plugin) {
  clearTimeout(plugin.timer);
  const active = plugin.active;
  plugin.active = undefined;
  if (!active) return;
  for (const controller of active.calls?.values() ?? []) controller.abort();
  publish(plugin, "tools", []);
  if (!isolated) publish(plugin, "deactivated", null);
  try {
    if (active.child) await active.child.stop();
    else await active.module.deactivate?.();
  } catch (error) {
    console.error(`[${plugin.id}] deactivate:`, error);
  }
}

async function activate(plugin) {
  clearTimeout(plugin.timer);
  if (plugin.active && (!plugin.active.child || plugin.active.child.alive)) return plugin.active;
  if (plugin.active) await deactivate(plugin);
  if (!isolated && plugin.source === "installed" && !plugin.sandbox) {
    throw new Error(encodePluginError(pluginError("sandbox_probe_failed")));
  }
  if (plugin.sandbox) {
    if (isolated) throw new Error("Nested plugin sandboxes are not supported");
    const active = { child: null };
    const child = connectPluginChild({
      command: plugin.sandbox.command, args: plugin.sandbox.args,
      cwd: plugin.sandbox.cwd, env: plugin.sandbox.env,
      log: (text) => console.error(`[${plugin.id}] ${text}`),
      onCall: ({ method, args }) => forward(plugin, active, method, args),
      onEvent: ({ event, value }) => {
        if (plugin.active !== active) return;
        if (event === "settings" && plugin.views.size) publish(plugin, event, parseSettings(value).schema);
        if (event === "tools" && plugin.permissions.includes("agent:tools")) publish(plugin, event, validateToolList(value));
      },
      onExit: (error) => {
        if (plugin.active !== active) return;
        plugin.active = undefined;
        plugin.views.clear();
        publish(plugin, "tools", []);
        publish(plugin, "deactivated", null);
        publish(plugin, "error", error.message);
      },
    });
    active.child = child;
    plugin.active = active;
    try {
      const { id, name, description, i18n, version, permissions, sandbox, fsReadScopeMap, locale } = plugin;
      const errors = await child.request("configure", { descriptors: [{
        id, name, ...(description !== undefined ? { description } : {}), ...(i18n ? { i18n } : {}),
        version, permissions, entry: sandbox.entry, dataDir: sandbox.dataDir, activation: "onStartup",
        locale: normalizeLocale(locale, "en"),
        ...(permissions.includes("fs:read") && { fsReadScopeMap }),
        initialEvents: [...plugin.lastEvents],
      }] });
      if (errors.length) throw new Error(errors[0][1]);
      return active;
    } catch (error) {
      await deactivate(plugin);
      throw error;
    }
  }
  const module = await import(pathToFileURL(plugin.entry).href);
  if (typeof module.activate !== "function") throw new TypeError("Plugin entry must export activate()");
  const storage = await openStorage(plugin.dataDir);
  const active = { module, settings: parseSettings([]), tools: new Map(), calls: new Map(), services: new Map(), events: new Map(), localeListeners: new Set() };
  plugin.active = active;
  try {
    await module.activate(createPluginContext(plugin, active, {
      storage, parseSettings,
      broker: (method, args) => forward(plugin, active, method, args),
      changed: (event, value) => {
        if (plugin.active === active && (event !== "settings" || plugin.views.size)) publish(plugin, event, value);
      },
    }));
  } catch (error) {
    await deactivate(plugin);
    throw error;
  }
  return active;
}

function forward(plugin, active, method, args) {
  if (plugin.active !== active || plugins.get(plugin.id) !== plugin) throw new Error("Plugin is inactive");
  if (!isolated && method === "services.call") {
    if (!Array.isArray(args) || args.length !== 3) throw new Error("Invalid plugin service request");
    const [target, name, data] = args;
    if (typeof target !== "string" || typeof name !== "string" || !target || !name) throw new Error("Invalid plugin service request");
    const service = plugins.get(target)?.active;
    if (service?.child) return service.child.request("service", { pluginId: target, name, data, caller: plugin.id });
    if (!service?.services.has(name)) throw new Error("Plugin service is unavailable");
    return service.services.get(name)(data, plugin.id);
  }
  return parentCall(plugin.id, method, args);
}

function deliver(plugin, event, data) {
  if (!Object.hasOwn(EVENT_PERMISSION, event) || !plugin.permissions?.includes(EVENT_PERMISSION[event])) return;
  if (event === "session:activity" || event === "app:window") plugin.lastEvents.set(event, data);
  const active = plugin.active;
  if (active?.child) return active.child.request("publish", { pluginId: plugin.id, event, data });
  for (const handler of active?.events.get(event) ?? []) {
    try {
      Promise.resolve(handler(structuredClone(data))).catch((error) => console.error(`[${plugin.id}] ${event}:`, error));
    } catch (error) {
      console.error(`[${plugin.id}] ${event}:`, error);
    }
  }
}

function scheduleIdle(plugin) {
  clearTimeout(plugin.timer);
  if (plugin.activation === "onDemand" && plugin.active && !plugin.views.size) {
    plugin.timer = setTimeout(() => void serial(plugin, async () => {
      if (!plugin.views.size) await deactivate(plugin);
    }), idleMs);
  }
}

async function configure(descriptors) {
  const wanted = new Set(descriptors.map(({ id }) => id));
  const stopping = [];
  for (const [id, plugin] of plugins) {
    if (wanted.has(id)) continue;
    plugins.delete(id);
    stopping.push(serial(plugin, () => deactivate(plugin)));
  }
  const errors = await Promise.all(descriptors.map(async (descriptor) => {
    let plugin = plugins.get(descriptor.id);
    if (!plugin) {
      plugin = {
        ...descriptor,
        locale: normalizeLocale(descriptor.locale, "en"),
        views: new Set(), tail: Promise.resolve(), lastEvents: new Map(descriptor.initialEvents),
      };
      plugins.set(descriptor.id, plugin);
    } else if (descriptor.locale) {
      plugin.locale = normalizeLocale(descriptor.locale, plugin.locale);
    }
    if (plugin.activation !== "onStartup") return undefined;
    try {
      await serial(plugin, () => activate(plugin));
    } catch (error) {
      console.error(`[${plugin.id}] activate:`, error);
      return [plugin.id, error.message ?? String(error)];
    }
  }));
  await Promise.all(stopping);
  return errors.filter(Boolean);
}

async function closeView(plugin, client) {
  if (!plugin.views.delete(client)) return;
  if (plugin.active?.child?.alive) await plugin.active.child.request("close", { pluginId: plugin.id, client });
  scheduleIdle(plugin);
}

async function setLocale(rawLocale) {
  const next = normalizeLocale(rawLocale, "en");
  await Promise.all([...plugins.values()].map((plugin) => serial(plugin, async () => {
    if (plugin.locale === next) return;
    plugin.locale = next;
    const active = plugin.active;
    if (!active) return;
    if (active.child?.alive) {
      await active.child.request("locale", { locale: next }).catch((error) => console.error(`[${plugin.id}] locale:`, error));
      return;
    }
    for (const listener of active.localeListeners ?? []) {
      try {
        await listener(next);
      } catch (error) {
        console.error(`[${plugin.id}] locale:`, error);
      }
    }
  })));
  return null;
}

async function handle({ version, method, pluginId, client, descriptors, action, event, data, name, caller, callId, windowId, locale }) {
  if (version !== VERSION) throw new Error("Incompatible desktop plugin protocol");
  if (method === "configure") return configure(descriptors);
  if (method === "locale") return setLocale(locale);
  if (method === "release") {
    await Promise.all([...plugins.values()].map((plugin) => serial(plugin, () => closeView(plugin, client))));
    return null;
  }
  const plugin = plugins.get(pluginId);
  if (method === "publish") return plugin ? deliver(plugin, event, data) : null;
  if (method === "close") {
    if (plugin) await serial(plugin, () => closeView(plugin, client));
    return null;
  }
  if (!plugin) throw new Error("Plugin is disabled");
  if (["tool", "cancel", "service", "windowRpc"].includes(method)) {
    const active = plugin.active;
    if (!active) {
      if (method === "tool") return { status: "unavailable", message: "Plugin is inactive" };
      if (method === "cancel") return null;
      throw new Error("Plugin is inactive");
    }
    if (active.child) {
      const reply = await active.child.request(method, { pluginId, name, data, caller, callId, windowId });
      return method === "tool" ? normalizeToolReply(reply) : reply;
    }
    if (method === "cancel") {
      active.calls.get(callId)?.abort();
      return null;
    }
    if (method === "service") {
      const handler = active.services.get(name);
      if (!handler) throw new Error("Plugin service is unavailable");
      return handler(data, caller);
    }
    if (method === "windowRpc") {
      if (!active.windowRpc) throw new Error("Plugin window RPC is unavailable");
      return active.windowRpc(windowId, name, data);
    }
    const tool = active.tools.get(name);
    if (!tool) return { status: "unavailable", message: "Plugin tool is inactive" };
    if (active.calls.has(callId)) throw new Error("Duplicate plugin tool call ID");
    const controller = new AbortController();
    active.calls.set(callId, controller);
    const deadline = setTimeout(() => controller.abort(new Error("Plugin tool timed out")), 15_000);
    try {
      const value = await new Promise((resolve, reject) => {
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
        Promise.resolve(tool.handler(data, controller.signal)).then(resolve, reject);
      });
      return value && typeof value === "object" && !Array.isArray(value) && value.status === "unavailable"
        ? { status: "unavailable", message: typeof value.message === "string" ? value.message.slice(0, 4096) : "Plugin tool is unavailable" }
        : { status: "ok", value };
    } finally {
      clearTimeout(deadline);
      active.calls.delete(callId);
    }
  }
  return serial(plugin, async () => {
    if (method === "open") {
      const active = await activate(plugin);
      const schema = active.child
        ? parseSettings(await active.child.request("open", { pluginId, client })).schema
        : active.settings.schema;
      plugin.views.add(client);
      return schema;
    }
    if (method !== "action" || !plugin.views.has(client)) throw new Error("Plugin settings are not open");
    const active = plugin.active;
    if (active.child) return parseSettings(await active.child.request("action", { pluginId, client, action })).schema;
    if (!active.action) throw new Error("Invalid plugin settings action");
    await active.action(settingsAction(active.settings.controls, action));
    return active.settings.schema;
  });
}

const lines = readMessages(process.stdin, (request) => {
  const id = request.id;
  if (request.type === "return") {
    upstream.get(id)?.(request.ok ? undefined : new Error(request.error), request.value);
    return;
  }
  const task = handle(request).then(
    (value) => reply({ id, ok: true, value }),
    (error) => reply({ id, ok: false, error: error.message ?? String(error) }),
  ).finally(() => inflight.delete(task));
  inflight.add(task);
}, (error) => {
  console.error("Invalid desktop plugin request:", error);
  process.exit(1);
});
lines.on("close", async () => {
  await Promise.all(inflight);
  await configure([]);
  process.exit(0);
});
