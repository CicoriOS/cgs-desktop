import path from "node:path";
import { createDesktopPluginActivity } from "./activity.mjs";
import { createPluginCapabilities } from "./capabilities.mjs";
import { validatePlugin } from "./files.mjs";
import { formatPluginMessage, pluginMessages } from "./i18n.mjs";
import { localizeManifestMeta, normalizeLocale } from "./locale.mjs";
import { createPluginInstaller } from "./installer.mjs";
import { registerPluginIpc } from "./ipc.mjs";
import { createPluginRuntime } from "./runtime.mjs";
import { createPluginSurfaces } from "./surfaces.mjs";
import { createPluginToolConnector } from "./tool-connector.mjs";

const literal = (value) => JSON.stringify(value);

export function startDesktopPlugins({
  app, BrowserWindow, dialog, ipcMain, session, screen, runtimeDir, bundledDir, stateDir, resolveBun, requestHost, fetch, pageUrl,
}) {
  const installedDir = path.join(stateDir, "plugins");
  const locales = new Map();
  const systemLocale = () => normalizeLocale(app.getPreferredSystemLanguages()[0] ?? app.getLocale(), "en");
  let appLocale = systemLocale();
  const localeFor = (client) => locales.get(client) ?? appLocale ?? systemLocale();
  const messagesFor = (client) => pluginMessages(localeFor(client));
  const installer = createPluginInstaller({ root: installedDir, bundledRoot: bundledDir ?? path.join(runtimeDir, "bundled"), resolveBun, validatePlugin, sandboxRuntimeDir: runtimeDir });
  const surfaces = createPluginSurfaces({
    BrowserWindow, session, screen, ipcMain, preload: path.join(runtimeDir, "window-preload.cjs"),
    rendererRpc: (...args) => runtime.windowRpc(...args),
    onMainChange: () => activity.mainChanged(),
  });
  const activity = createDesktopPluginActivity({
    surfaces,
    stateDir,
    publish: (...args) => runtime.publish(...args),
    hasContentPermission: () => runtime.hasPermission("session:content"),
    async resolveModelFamily({ provider, id }) {
      const reply = await requestHost(`/api/desktop/plugin-model-family?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(id)}`);
      return reply?.status === 200 && typeof reply.body?.family === "string" ? reply.body.family : null;
    },
  });
  const tools = createPluginToolConnector({
    request: requestHost,
    invoke: (...args) => runtime.invokeTool(...args),
    cancel: (...args) => runtime.cancelTool(...args),
    onProblems: (problems) => runtime.reportToolProblems(problems),
    async confirm(id, { name, childId, args, signal }) {
      const win = surfaces.activeMain();
      if (!win || win.isDestroyed() || signal.aborted) return false;
      const text = messagesFor(win.webContents.id);
      const input = literal(args);
      // Do not ask for consent to arguments the dialog cannot show in full.
      if (!input || input.length > 2000) return false;
      try {
        const { response } = await dialog.showMessageBox(win, {
          type: "warning",
          message: formatPluginMessage(text.runTool, { name: literal(name) }),
          detail: `${text.plugin}: ${literal(id)}\n${text.session}: ${literal(childId)}\n${input}`,
          buttons: [text.cancel, text.run],
          defaultId: 0, cancelId: 0, noLink: true, signal,
        });
        return response === 1 && !signal.aborted;
      } catch {
        return false;
      }
    },
  });
  const runtime = createPluginRuntime({
    runtimeDir, bundledDir, stateDir, installedDir, resolveBun,
    initialLocale: appLocale,
    allowThirdParty: !app.commandLine.hasSwitch("no-sandbox"),
    capability: createPluginCapabilities({
      surfaces, requestHost, resolveBun, runtimeDir, fetch, recentWindow: surfaces.activeMain,
      onSessionsImported: () => attach.broadcastSessionsChanged(),
    }),
    getInitialEvents: activity.initialEvents,
    onDescriptors: surfaces.configure,
    onDeactivated: surfaces.closePluginWindows,
    onTools: tools.setTools,
    onPermissionsChanged: () => attach?.broadcastContentConsent?.(),
  });
  runtime.subscribe((statuses) => {
    tools.setDesktopAuto(statuses.some((p) => p.desktopAuto && p.enabled && !p.error));
  });
  surfaces.handle(session.defaultSession.protocol);

  async function approve(sender, { type, message, detail, button, cancel }) {
    const win = BrowserWindow.fromWebContents(sender);
    if (!win || win.isDestroyed()) return false;
    const { response } = await dialog.showMessageBox(win, {
      type, message, detail, buttons: [cancel, button], defaultId: 0, cancelId: 0, noLink: true,
    });
    return response === 1;
  }

  const attach = registerPluginIpc(ipcMain, runtime, pageUrl, {
    installer,
    hasContentPermission: () => runtime.hasPermission("session:content"),
    telemetry(client, payload) {
      if (payload?.kind !== "locale") return activity.report(client, payload);
      const normalized = normalizeLocale(payload.value, "");
      if (normalized) {
        locales.set(client, normalized);
        appLocale = normalized;
        runtime.setLocale(normalized);
      }
    },
    forgetClient(client) {
      locales.delete(client);
      activity.forget(client);
    },
    confirmInstall(sender, review) {
      const locale = localeFor(sender.id);
      const text = pluginMessages(locale);
      const display = localizeManifestMeta(review, locale);
      const action = text[review.action];
      const sensitiveMap = new Map(review.sensitivePaths.map(({ path: file, reason }) => [file, reason]));
      const detail = [
        `${literal(review.id)} ${review.existing?.version ? `${literal(review.existing.version)} → ` : ""}${literal(review.version)}`,
        ...(display.description ? [display.description] : []),
        `${text.source}: ${literal(review.source)}`,
        ...(review.commit ? [`${text.gitCommit}: ${review.commit}`] : []),
        ...(review.package?.installed ? [`${text.packageVersion}: ${literal(review.package.installed)}`] : []),
        "", text.requestedPermissions,
        ...(review.permissions.length ? review.permissions.map((permission) =>
          `${review.highlights.includes(permission) ? "⚠ " : "• "}${text.permissions[permission] ?? permission}`,
        ) : [text.noPermissions]),
        ...(review.fsReadScopes.length ? ["", text.fsReadScopes, ...review.fsReadScopes.map((file) => {
          const reason = sensitiveMap.get(file);
          const label = reason ? ` (${text.sensitivePathReasons[reason] ?? reason})` : "";
          return `  ${reason ? "⚠ " : "• "}${literal(file)}${label}`;
        })] : []),
        ...(review.network.length ? ["", text.networkDomains, ...review.network.map((domain) => `  • ${literal(domain)}`)] : []),
      ].join("\n");
      return approve(sender, {
        type: "warning", message: formatPluginMessage(text.review, { action, name: literal(display.name) }),
        detail, button: action, cancel: text.cancel,
      });
    },
    confirmUninstall(sender, plugin) {
      const locale = localeFor(sender.id);
      const text = pluginMessages(locale);
      const display = localizeManifestMeta(plugin, locale);
      return approve(sender, {
        type: "warning", message: formatPluginMessage(text.review, { action: text.uninstall, name: literal(display.name) }),
        detail: `${literal(plugin.id)} · ${literal(plugin.version)}\n${text.keptData}`,
        button: text.uninstall, cancel: text.cancel,
      });
    },
  });
  let linkReady = false;
  let unitReady = true;
  const syncOnline = () => tools.setOnline(linkReady && unitReady);
  return {
    start: runtime.start,
    hostStatus(status) {
      linkReady = status === "ready";
      if (!linkReady) unitReady = true;
      syncOnline();
      if (linkReady) activity.invalidateModelFamilies();
    },
    hostEvent(name, data) {
      if (name === "state") {
        const phase = data?.phase;
        unitReady = phase === "ready";
        syncOnline();
        if (unitReady && linkReady) {
          tools.resync();
          activity.invalidateModelFamilies();
        }
      } else if (name === "account") {
        activity.invalidateModelFamilies();
      }
    },
    attach(win) {
      attach(win.webContents);
      surfaces.attachMain(win);
    },
    async shutdown() {
      tools.setOnline(false);
      await activity.flush();
      await runtime.shutdown();
      await surfaces.dispose();
    },
  };
}
