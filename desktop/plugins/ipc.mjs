import { encodePluginError, pluginError } from "./errors.mjs";

/** Only registered application windows and their top-level frames can manage plugins. */
export function registerPluginIpc(ipcMain, runtime, pageUrl, { installer, confirmInstall, confirmUninstall, telemetry, forgetClient, hasContentPermission } = {}) {
  const clients = new Set();
  const stages = new Map();
  const page = new URL(pageUrl);
  const channel = (method) => `cgs:desktop-plugins:${method}`;
  function clientOf(event) {
    const { sender, senderFrame } = event;
    if (!clients.has(sender) || !senderFrame || senderFrame !== sender.mainFrame) throw pluginError("ipc_main_window_required");
    const source = new URL(senderFrame.url);
    if (source.protocol !== page.protocol || source.host !== page.host || source.pathname !== page.pathname) {
      throw pluginError("ipc_app_page_required");
    }
    return sender;
  }
  const handle = (method, fn) => ipcMain.handle(channel(method), async (event, ...args) => {
    try {
      return await fn(clientOf(event).id, ...args);
    } catch (error) {
      throw new Error(encodePluginError(error));
    }
  });
  handle("list", () => runtime.list());
  handle("enable", (_client, id, enabled) => runtime.setEnabled(id, enabled));
  handle("open", (client, id) => runtime.open(id, client));
  handle("close", (client, id) => runtime.close(id, client));
  handle("action", (client, id, action) => runtime.action(id, client, action));
  handle("contentConsent", () => Boolean(hasContentPermission?.()));
  if (telemetry) {
    ipcMain.on(channel("telemetry"), (event, payload) => {
      try {
        telemetry(clientOf(event).id, payload);
      } catch {
        // A stale document or malformed event must not affect the host.
      }
    });
  }
  if (installer) {
    const confirm = (callback, client, data) => {
      for (const sender of clients) if (sender.id === client && !sender.isDestroyed()) return callback?.(sender, data) ?? false;
      return false;
    };
    handle("prepare", async (client, kind, source) => {
      if (stages.has(client)) throw pluginError("install_in_progress");
      const stage = { abort: new AbortController() };
      stages.set(client, stage);
      try {
        await runtime.checkInstall();
        const prepared = await installer.prepare({ kind, source, signal: stage.abort.signal });
        if (stage.abort.signal.aborted) {
          await installer.discard(prepared.token);
          throw stage.abort.signal.reason;
        }
        stage.prepared = prepared;
        return prepared.review;
      } catch (error) {
        if (stages.get(client) === stage) stages.delete(client);
        throw error;
      }
    });
    handle("commit", async (client) => {
      const stage = stages.get(client);
      if (!stage?.prepared || stage.committing) throw pluginError("no_pending_install");
      stage.committing = true;
      const { token, descriptor, review } = stage.prepared;
      try {
        if (!await confirm(confirmInstall, client, review) || stage.abort.signal.aborted) return null;
        return await runtime.replace(descriptor, () => installer.commit(token));
      } finally {
        if (stages.get(client) === stage) stages.delete(client);
        await installer.discard(token);
      }
    });
    handle("discard", discard);
    handle("uninstall", async (client, id) => {
      const plugin = (await runtime.list()).find((item) => item.id === id && !item.builtin);
      if (!plugin) throw pluginError("cannot_uninstall");
      if (!await confirm(confirmUninstall, client, plugin)) return null;
      return runtime.uninstall(id, installer.uninstall);
    });
  }
  runtime.subscribe((statuses) => {
    for (const client of clients) if (!client.isDestroyed()) client.send(channel("changed"), statuses);
  });
  runtime.subscribeSettings((id, schema) => {
    for (const client of clients) if (!client.isDestroyed()) client.send(channel("settings"), id, schema);
  });
  function broadcastContentConsent() {
    if (!hasContentPermission) return;
    const allowed = Boolean(hasContentPermission());
    for (const client of clients) if (!client.isDestroyed()) client.send(channel("content-consent"), allowed);
  }

  async function discard(id) {
    const stage = stages.get(id);
    if (!stage || stage.committing) return;
    stages.delete(id);
    stage.abort.abort();
    if (stage.prepared) await installer.discard(stage.prepared.token);
  }

  const attach = (client) => {
    clients.add(client);
    const id = client.id;
    const release = () => {
      stages.get(id)?.abort.abort();
      void discard(id).catch(() => {});
      void runtime.release(id).catch(() => {});
      forgetClient?.(id);
    };
    client.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) release();
    });
    client.on("render-process-gone", release);
    client.once("destroyed", () => {
      clients.delete(client);
      release();
    });
    if (hasContentPermission && !client.isDestroyed()) client.send(channel("content-consent"), Boolean(hasContentPermission()));
  };
  attach.broadcastContentConsent = broadcastContentConsent;
  attach.broadcastSessionsChanged = () => {
    for (const client of clients) if (!client.isDestroyed()) client.send(channel("sessions-changed"));
  };
  return attach;
}
