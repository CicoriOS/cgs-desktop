import { setTimeout as delay } from "node:timers/promises";

const route = "/api/desktop/plugin-tools/";
const same = (a, b) => a && b && a.id === b.id && a.key === b.key;

/** Electron-main-only adapter. A link generation owns its catalog, poll and every dispatched call. */
export function createPluginToolConnector({ request, invoke, cancel, confirm, onProblems }) {
  const plugins = new Map();
  let desktopAuto = false;
  let desired = new Map();
  let revision = 0;
  let link;

  function abort(state, callId) {
    const call = state.calls.get(callId);
    if (!call) return;
    state.calls.delete(callId);
    call.controller.abort();
    if (call.running) void Promise.resolve(cancel(call.tool.id, callId)).catch(() => {});
  }

  function problems(tools, rejected = [], injected = []) {
    const errors = new Map(duplicates);
    for (const { name, reason } of rejected) {
      const tool = tools.get(name);
      const code = reason === "plugin" || reason === "duplicate" ? "conflict" : reason;
      if (tool) errors.set(tool.id, { name, code });
    }
    for (const { names, error } of injected) {
      if (!error) continue;
      for (const name of names) {
        const tool = tools.get(name);
        if (tool && !errors.has(tool.id)) errors.set(tool.id, { name, code: "injection" });
      }
    }
    onProblems(errors);
  }

  function sync(state) {
    if (state.syncPromise) return state.syncPromise;
    if (!state.sent && !desired.size && !desktopAuto) return;
    const run = (async () => {
      let backoffMs = 250;
      while (state === link && state.revision !== revision) {
        const tools = desired;
        state.revision = revision;
        state.sent = true;
        let response;
        try {
          response = await request(`${route}catalog`, { desktopAuto, tools: Array.from(tools.values(), ({ definition }) => definition) });
        } catch {
          response = { status: 0 };
        }
        if (state !== link || state.revision !== revision) continue;
        const { status, body } = response;
        if (status === 404 || status === 405) {
          state.accepted.clear();
          problems(tools, Array.from(tools.keys(), (name) => ({ name, reason: "unsupported" })));
          continue;
        }
        if (status !== 200 || !Array.isArray(body?.accepted)) {
          // Sidecar not configured yet (503) or transient link race: retry once configured without falsely claiming unsupported.
          state.accepted.clear();
          state.revision = -1;
          await delay(backoffMs, undefined, { ref: false });
          backoffMs = Math.min(backoffMs * 2, 2_000);
          continue;
        }
        backoffMs = 250;
        state.accepted = new Map(body.accepted.flatMap((name) => tools.has(name) ? [[name, tools.get(name)]] : []));
        problems(tools, body.rejected, body.injected);
        if (!state.polling && state.accepted.size) void poll(state);
      }
    })().finally(() => {
      if (state.syncPromise === run) state.syncPromise = undefined;
    });
    state.syncPromise = run;
    return run;
  }

  async function result(state, callId, value) {
    if (state !== link) return;
    try {
      const reply = await request(`${route}result`, { callId, result: value });
      if (reply.status === 413 && state === link) {
        await request(`${route}result`, { callId, result: { status: "error", message: "Plugin tool result exceeds the size limit" } });
      }
    } catch {
      // The authoritative Host deadline or link teardown settles a call whose response cannot be delivered.
    }
  }

  function dispatch(state, { callId, name, childId, args }) {
    if (typeof callId !== "string" || !callId || state.calls.has(callId)) return;
    const tool = state.accepted.get(name);
    if (!same(tool, desired.get(name))) {
      void result(state, callId, { status: "unavailable", message: "Plugin tool is inactive" });
      return;
    }
    const call = { tool, controller: new AbortController(), running: false };
    const { signal } = call.controller;
    state.calls.set(callId, call);
    const live = () => state === link && !signal.aborted && same(tool, desired.get(name));
    // A cancellation from the same poll batch wins before a prompt or handler can run.
    void Promise.resolve().then(async () => {
      if (!live()) return;
      let value;
      try {
        if (tool.definition.risk === "confirm" && !await confirm(tool.id, { name, childId, args, signal })) {
          value = { status: "error", message: "Desktop user did not approve the plugin tool" };
        } else {
          if (!live()) return;
          const authorization = await request(`${route}check`, { callId });
          if (!live() || authorization.status !== 200) return;
          call.running = true;
          const raw = await invoke(tool.id, name, callId, args);
          value = raw && typeof raw === "object" && !Array.isArray(raw) && ["ok", "unavailable", "error"].includes(raw.status)
            ? {
                status: raw.status,
                ...(raw.value !== undefined ? { value: raw.value } : {}),
                ...(raw.message !== undefined ? { message: String(raw.message).slice(0, 4096) } : {}),
              }
            : { status: "error", message: "Invalid plugin tool response" };
        }
      } catch (error) {
        value = { status: "error", message: String(error?.message ?? error).slice(0, 4096) };
      }
      if (live()) await result(state, callId, value);
    }).finally(() => {
      if (state.calls.get(callId) === call) state.calls.delete(callId);
    });
  }

  async function poll(state) {
    state.polling = true;
    try {
      while (state === link && state.accepted.size) {
        let answer;
        try { answer = await request(`${route}next`, {}); } catch { answer = undefined; }
        if (state !== link) break;
        const events = answer?.status === 200 && answer.body?.events;
        if (Array.isArray(events) && events.length) {
          for (const event of events) {
            if (event?.kind === "call") dispatch(state, event);
            if (event?.kind === "cancel") abort(state, event.callId);
          }
        } else {
          // Hosts with no controlled child answer immediately. Do not spin until the first Tab attaches.
          await delay(250, undefined, { ref: false });
        }
      }
    } finally {
      state.polling = false;
    }
  }

  let duplicates = new Map();
  return {
    setDesktopAuto(enabled) {
      if (desktopAuto === enabled) return;
      desktopAuto = enabled;
      revision++;
      if (link) return sync(link);
    },
    setTools(id, definitions) {
      const clean = Array.isArray(definitions)
        ? definitions.filter((d) => d && typeof d === "object" && !Array.isArray(d) && typeof d.name === "string" && d.name.length > 0 && (d.risk === "safe" || d.risk === "confirm"))
        : [];
      if (clean.length) plugins.set(id, clean);
      else if (!plugins.delete(id)) return;
      const next = new Map();
      duplicates = new Map();
      for (const [pluginId, pluginDefs] of [...plugins.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        for (const definition of pluginDefs) {
          if (next.has(definition.name)) {
            duplicates.set(pluginId, { name: definition.name, code: "conflict" });
          } else {
            next.set(definition.name, { id: pluginId, definition, key: JSON.stringify(definition) });
          }
        }
      }
      desired = next;
      revision++;
      if (!link) return;
      for (const [id, call] of link.calls) {
        if (!same(call.tool, desired.get(call.tool.definition.name))) abort(link, id);
      }
      return sync(link);
    },
    setOnline(online) {
      if (online === Boolean(link)) return;
      if (!online) {
        const previous = link;
        link = undefined;
        for (const callId of previous.calls.keys()) abort(previous, callId);
        return;
      }
      link = { revision: -1, accepted: new Map(), calls: new Map() };
      void sync(link);
    },
    resync() {
      if (!link) return;
      revision++;
      void sync(link);
    },
  };
}
