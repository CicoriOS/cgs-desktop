// The smallest bridge the renderer gets: what the shell is and what its window can do (host features arrive as the client needs them).
const { contextBridge, ipcRenderer, webUtils } = require("electron");

async function reportCall(action, payload) {
  const result = await ipcRenderer.invoke(`cgs:report:${action}`, payload);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

contextBridge.exposeInMainWorld("cgsDesktop", {
  platform: process.platform,
  systemLocale: process.argv.find((arg) => arg.startsWith("--cgs-system-locale="))?.slice("--cgs-system-locale=".length),
  /** The window itself is translucent (OS blur behind it); the page lets it show through the sidebar. */
  glass: process.argv.includes("--cgs-glass"),
  /** The desktop app's own version (package.json), the experience package of ADR 0048. */
  appVersion: process.argv.find((arg) => arg.startsWith("--cgs-app-version="))?.slice("--cgs-app-version=".length),
  /** The page draws the title bar, so it also drives the window. */
  window: {
    minimize: () => ipcRenderer.send("window:minimize"),
    toggleMaximize: () => ipcRenderer.send("window:toggleMaximize"),
    close: () => ipcRenderer.send("window:close"),
    /** The sign-in pages ask for a small window while they show; false puts the window back. */
    setCompact: (compact) => ipcRenderer.send("window:compact", compact),
    /** The window starts hidden; the page shows it once the app (or a page that needs the user) is ready. */
    reveal: () => ipcRenderer.send("window:reveal"),
    isMaximized: () => ipcRenderer.invoke("window:isMaximized"),
    onMaximized: (listener) => {
      const forward = (_event, maximized) => listener(maximized);
      ipcRenderer.on("window:maximized", forward);
      return () => ipcRenderer.removeListener("window:maximized", forward);
    },
  },
  /** The standalone image preview window (ADR 0071); one child window, reused for every later request. */
  imagePreview: {
    open: (payload) => ipcRenderer.invoke("cgs:image-preview:open", payload),
  },
  report: {
    captureScreenshot: () => reportCall("capture-screenshot"),
    prepare: (target) => reportCall("prepare", target),
    submit: (report) => reportCall("submit", report),
    discard: (id) => reportCall("discard", id),
  },
  ...(process.argv.includes("--cgs-desktop-plugins") && {
    plugins: (() => {
      const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args).catch((error) => {
        const text = String(error instanceof Error ? error.message : error);
        const marker = "Error: ";
        const at = text.lastIndexOf(marker);
        throw new Error(at < 0 ? text : text.slice(at + marker.length));
      });
      return {
        list: () => invoke("cgs:desktop-plugins:list"),
        setEnabled: (id, enabled) => invoke("cgs:desktop-plugins:enable", id, enabled),
        open: (id) => invoke("cgs:desktop-plugins:open", id),
        close: (id) => invoke("cgs:desktop-plugins:close", id),
        action: (id, action) => invoke("cgs:desktop-plugins:action", id, action),
        prepare: (kind, source) => invoke("cgs:desktop-plugins:prepare", kind, source),
        commit: () => invoke("cgs:desktop-plugins:commit"),
        discard: () => invoke("cgs:desktop-plugins:discard"),
        uninstall: (id) => invoke("cgs:desktop-plugins:uninstall", id),
        contentConsent: () => invoke("cgs:desktop-plugins:contentConsent"),
        setLocale: (value) => ipcRenderer.send("cgs:desktop-plugins:telemetry", { kind: "locale", value }),
        reportActivity: (value) => ipcRenderer.send("cgs:desktop-plugins:telemetry", { kind: "activity", value }),
        reportSessionEvent: (value) => ipcRenderer.send("cgs:desktop-plugins:telemetry", { kind: "signal", value }),
        onContentConsent: (listener) => {
          const forward = (_event, allowed) => listener(allowed === true);
          ipcRenderer.on("cgs:desktop-plugins:content-consent", forward);
          return () => ipcRenderer.removeListener("cgs:desktop-plugins:content-consent", forward);
        },
        onSessionCommand: (listener) => {
          const forward = (_event, command) => listener(command);
          ipcRenderer.on("cgs:desktop-plugins:session-command", forward);
          return () => ipcRenderer.removeListener("cgs:desktop-plugins:session-command", forward);
        },
        onSessionsChanged: (listener) => {
          const forward = () => listener();
          ipcRenderer.on("cgs:desktop-plugins:sessions-changed", forward);
          return () => { ipcRenderer.removeListener("cgs:desktop-plugins:sessions-changed", forward); };
        },
        onSettings: (listener) => {
          const forward = (_event, id, schema) => listener(id, schema);
          ipcRenderer.on("cgs:desktop-plugins:settings", forward);
          return () => ipcRenderer.removeListener("cgs:desktop-plugins:settings", forward);
        },
        onChanged: (listener) => {
          const forward = (_event, statuses) => listener(statuses);
          ipcRenderer.on("cgs:desktop-plugins:changed", forward);
          return () => ipcRenderer.removeListener("cgs:desktop-plugins:changed", forward);
        },
      };
    })(),
  }),
  /** This window is a torn-off tab workspace (ADR 0066 §5): it starts at FULL size and, once its last tab leaves, closes. */
  tabWindow: process.argv.includes("--cgs-tab-window"),
  /**
   * Multi-window tabs (ADR 0066 §5). The renderer reports its tab list for cross-window dedupe, receives a torn-off
   * tab's initial payload, and hands drag/drop decisions to the main process, which knows every window's screen bounds.
   */
  tabs: {
    initial: () => ipcRenderer.invoke("cgs:tabs:initial"),
    report: (state) => ipcRenderer.send("cgs:tabs:report", state),
    findSession: (sessionPath, deviceKey) => ipcRenderer.invoke("cgs:tabs:find-session", sessionPath, deviceKey),
    dragMove: (point) => ipcRenderer.send("cgs:tabs:drag-move", point),
    drop: (payload, point) => ipcRenderer.invoke("cgs:tabs:drop", payload, point),
    tearOff: (payload) => ipcRenderer.invoke("cgs:tabs:tear-off", payload),
    commit: (token) => ipcRenderer.send("cgs:tabs:commit", token),
    closeSelf: () => ipcRenderer.send("cgs:tabs:close-self"),
    onActivate(callback) {
      const forward = (_event, tabId) => callback(tabId);
      ipcRenderer.on("cgs:tabs:activate", forward);
      return () => ipcRenderer.removeListener("cgs:tabs:activate", forward);
    },
    onReceive(callback) {
      const forward = (_event, message) => callback(message);
      ipcRenderer.on("cgs:tabs:receive", forward);
      return () => ipcRenderer.removeListener("cgs:tabs:receive", forward);
    },
    onPreview(callback) {
      const forward = (_event, preview) => callback(preview);
      ipcRenderer.on("cgs:tabs:preview", forward);
      return () => ipcRenderer.removeListener("cgs:tabs:preview", forward);
    },
  },
  /**
   * The local host link (ADR 0046, cgsconnect/local-channel.md §8): MuxMessages to one sidecar, plus its calls and events.
   * The status mirrors the link, so `send` can answer synchronously (nothing is queued while it is not ready).
   */
  host: (() => {
    const listeners = new Set();
    let status = "connecting";
    let revision = -1;
    const apply = (next, detail, nextRevision) => {
      // A status poll may answer with an older value than a broadcast that arrived meanwhile; the revision orders them.
      if (typeof nextRevision === "number") {
        if (nextRevision < revision) return;
        revision = nextRevision;
      }
      status = next;
      for (const listener of listeners) listener(next, detail);
    };
    ipcRenderer.on("cgs:host:status", (_event, next, detail, nextRevision) => apply(next, detail, nextRevision));
    return {
      send(message) {
        if (status !== "ready") return false;
        ipcRenderer.send("cgs:host:send", message);
        return true;
      },
      onMessage(callback) {
        const forward = (_event, message) => callback(message);
        ipcRenderer.on("cgs:host:message", forward);
        return () => ipcRenderer.removeListener("cgs:host:message", forward);
      },
      onStatus(callback) {
        listeners.add(callback);
        // Ask for the current status too: a reloaded window has heard no broadcasts yet.
        void ipcRenderer.invoke("cgs:host:status").then((current) => apply(current.status, current.detail, current.revision), () => {});
        return () => listeners.delete(callback);
      },
      call(method, params) {
        return ipcRenderer.invoke("cgs:host:call", method, params).catch((error) => {
          // Electron wraps a handler's rejection ("Error invoking remote method …: Error: code"); the page expects the code.
          const text = String(error instanceof Error ? error.message : error);
          const marker = "Error: ";
          const at = text.lastIndexOf(marker);
          throw new Error(at < 0 ? text : text.slice(at + marker.length));
        });
      },
      onEvent(callback) {
        const forward = (_event, name, data) => callback(name, data);
        ipcRenderer.on("cgs:host:event", forward);
        return () => ipcRenderer.removeListener("cgs:host:event", forward);
      },
    };
  })(),
  remoteBroker: {
    send: (message) => ipcRenderer.send("cgs:remote:send", message),
    subscribe(callback) {
      const forward = (_event, message) => callback(message);
      ipcRenderer.on("cgs:remote:event", forward);
      return () => ipcRenderer.removeListener("cgs:remote:event", forward);
    },
  },
  /** Session archive trash (ADR 0069): main validates the path with the host, then moves it to the OS trash. */
  archive: {
    trash: async (sessionPath) => {
      const result = await ipcRenderer.invoke("cgs:sessions:trash", sessionPath);
      if (!result?.ok) throw new Error(result?.error ?? "trash_prepare_failed");
      return result.value;
    },
  },
  /**
   * The workspace's files and Git (WorkspaceApi): Node fs and the git CLI, in the main process. Every answer is `{ ok, value }` or
   * `{ ok, error }` so Git's own message reaches the page without Electron's "Error invoking remote method" wrapper.
   */
  workspace: (() => {
    const call = async (method, ...args) => {
      const result = await ipcRenderer.invoke(`workspace:${method}`, ...args);
      if (!result?.ok) throw new Error(result?.error ?? "workspace request failed");
      return result.value;
    };
    let next = 0;
    // A watch id only has to be unique among this window's watches; the main process keys them by webContents too.
    const session = Math.random().toString(36).slice(2);
    return {
      list: (cwd, dir) => call("list", cwd, dir),
      read: (cwd, path) => call("read", cwd, path),
      gitStatus: (cwd) => call("gitStatus", cwd),
      gitDiff: (cwd, path, target) => call("gitDiff", cwd, path, target),
      gitStage: (cwd, paths) => call("gitStage", cwd, paths),
      gitUnstage: (cwd, paths) => call("gitUnstage", cwd, paths),
      gitDiscard: (cwd, paths) => call("gitDiscard", cwd, paths),
      gitCommit: (cwd, message) => call("gitCommit", cwd, message),
      gitFetch: (cwd) => call("gitFetch", cwd),
      gitPull: (cwd) => call("gitPull", cwd),
      gitPush: (cwd) => call("gitPush", cwd),
      gitBranches: (cwd) => call("gitBranches", cwd),
      gitCheckout: (cwd, branch, create) => call("gitCheckout", cwd, branch, create),
      gitLog: (cwd, limit) => call("gitLog", cwd, limit),
      gitCommitFiles: (cwd, hash) => call("gitCommitFiles", cwd, hash),
      watch(cwd, listener) {
        const id = `${session}-${++next}`;
        let closed = false;
        const forward = (_event, changed) => {
          if (changed === id) listener();
        };
        ipcRenderer.on("workspace:changed", forward);
        // The main process starts watching asynchronously; if the page stopped meanwhile, stop it once it did start.
        call("watch", cwd, id).then(
          () => {
            if (closed) ipcRenderer.send("workspace:unwatch", id);
          },
          () => {},
        );
        return () => {
          closed = true;
          ipcRenderer.removeListener("workspace:changed", forward);
          ipcRenderer.send("workspace:unwatch", id);
        };
      },
    };
  })(),
  /**
   * Desktop updates (ADR 0046 §6). Only the user installs: `check` asks for a newer release, `download` fetches it, `install`
   * quits and installs it. `onStatus` pushes every phase change; `status()` is the current one.
   */
  updater: {
    check: () => ipcRenderer.invoke("cgs:updater:check"),
    getAutoCheck: () => ipcRenderer.invoke("cgs:updater:getAutoCheck"),
    setAutoCheck: (enabled) => ipcRenderer.invoke("cgs:updater:setAutoCheck", enabled),
    status: () => ipcRenderer.invoke("cgs:updater:status"),
    download: () => ipcRenderer.invoke("cgs:updater:download"),
    install: () => ipcRenderer.invoke("cgs:updater:install"),
    onStatus(callback) {
      const forward = (_event, status) => callback(status);
      ipcRenderer.on("cgs:updater:changed", forward);
      return () => ipcRenderer.removeListener("cgs:updater:changed", forward);
    },
  },
  /** The core (cgscli): `check` asks GitHub, `upgrade` installs after the user's confirmation (ADR 0058). Absent where there is no CLI sync. */
  core: {
    check: () => ipcRenderer.invoke("cgs:core:check"),
    status: () => ipcRenderer.invoke("cgs:core:status"),
    upgrade: () => ipcRenderer.invoke("cgs:core:upgrade"),
    onStatus(callback) {
      const forward = (_event, status) => callback(status);
      ipcRenderer.on("cgs:core:changed", forward);
      return () => ipcRenderer.removeListener("cgs:core:changed", forward);
    },
  },
  /**
   * The shell's own behaviour (ADR 0046 §3, §5): CLI sync before the sidecar starts, the close prompt, and notification
   * clicks. State is pushed on change; the `syncState()` call covers a page that loaded after the last push.
   */
  shell: {
    syncState: () => ipcRenderer.invoke("cgs:shell:sync"),
    retry: () => ipcRenderer.send("cgs:shell:retry"),
    onSync(callback) {
      const forward = (_event, state) => callback(state);
      ipcRenderer.on("cgs:shell:sync", forward);
      void ipcRenderer.invoke("cgs:shell:sync").then((state) => callback(state), () => {});
      return () => ipcRenderer.removeListener("cgs:shell:sync", forward);
    },
    onOpenChild(callback) {
      const forward = (_event, target) => callback(target);
      ipcRenderer.on("cgs:shell:open-child", forward);
      return () => ipcRenderer.removeListener("cgs:shell:open-child", forward);
    },
    notifyAttention: (payload) => ipcRenderer.send("cgs:shell:notify-attention", payload),
    onClosePrompt(callback) {
      const forward = () => callback();
      ipcRenderer.on("cgs:shell:close-prompt", forward);
      return () => ipcRenderer.removeListener("cgs:shell:close-prompt", forward);
    },
    answerClose: (answer) => ipcRenderer.send("cgs:shell:close-answer", answer),
  },
  /** The files and folders of a drag and drop, as paths on this machine (a File object does not carry one), in the order given. */
  async inspectDrop(files) {
    const paths = files.map((file) => webUtils.getPathForFile(file));
    const directories = await ipcRenderer.invoke("fs:areDirectories", paths);
    // The page works with "/" on every platform.
    return paths.map((path, i) => ({ path: path.replaceAll("\\", "/"), directory: directories[i] }));
  },
});
