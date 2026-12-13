import { fileURLToPath } from "node:url";
import { safeSend } from "./safe-send.mjs";

// A hidden renderer owns WebRTC. Reloading or tearing off a visible window only drops its leases.
export function registerRemoteBroker({ ipcMain, BrowserWindow, mainWindows, url }) {
  const clients = new Map();
  const channel = "cgs:remote:event";
  let broker;
  let ready;
  function ensure() {
    if (broker) return ready;
    broker = new BrowserWindow({ show: false, webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      contextIsolation: true, sandbox: true, backgroundThrottling: false,
    } });
    const win = broker;
    // loadURL can finish before the renderer's dynamic import registers its IPC listener.
    const startup = ready = Promise.withResolvers();
    const timer = setTimeout(() => win.destroy(), 15000);
    const contents = win.webContents;
    // Only the native broker uses a device ticket. Browser relay requests keep their original Origin.
    contents.session.webRequest.onBeforeSendHeaders({ urls: ["ws://*/cgi/relay*", "wss://*/cgi/relay*"] }, (details, done) => {
      const headers = details.requestHeaders;
      if (details.webContentsId === broker?.webContents.id && new URL(details.url).pathname === "/cgi/relay") {
        for (const key of Object.keys(headers)) if (key.toLowerCase() === "origin") delete headers[key];
      }
      done({ requestHeaders: headers });
    });
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", event => event.preventDefault());
    contents.on("render-process-gone", () => win.destroy());
    win.once("closed", () => {
      clearTimeout(timer);
      startup.resolve(false);
      broker = undefined;
      for (const [id, sender] of clients) {
        safeSend(sender, channel, startup.started ? { id, lost: true } : { id, failed: true });
      }
      clients.clear();
    });
    const target = new URL(url);
    target.searchParams.set("remoteBroker", "1");
    startup.promise.then(() => clearTimeout(timer));
    void win.loadURL(target.href).catch(() => { if (!win.isDestroyed()) win.destroy(); });
    return ready;
  }
  function detach(id) {
    if (!clients.delete(id)) return;
    if (broker) safeSend(broker.webContents, channel, { id, op: "close" });
    if (!clients.size) broker?.destroy();
  }
  const tracked = new WeakSet();
  ipcMain.on("cgs:remote:send", (event, message) => {
    const sender = event.sender;
    if (!message || event.senderFrame !== sender.mainFrame) return;
    if (sender === broker?.webContents && message.op === "broker-ready") {
      ready.started = true;
      ready.resolve(true);
      return;
    }
    if (typeof message.id !== "string") return;
    const id = message.id;
    if (sender === broker?.webContents) {
      const target = clients.get(id);
      if (target) safeSend(target, channel, message);
      return;
    }
    if (!mainWindows.has(BrowserWindow.fromWebContents(sender))) return;
    if (message.op === "start") {
      if (clients.has(id)) return;
      clients.set(id, sender);
      if (!tracked.has(sender)) {
        tracked.add(sender);
        const cleanup = () => { for (const [key, owner] of clients) if (owner === sender) detach(key); };
        sender.on("destroyed", cleanup);
        sender.on("render-process-gone", cleanup);
        sender.on("did-start-navigation", (_event, _url, inPlace, main) => { if (main && !inPlace) cleanup(); });
      }
      ensure();
    }
    if (clients.get(id) !== sender) return;
    if (message.op === "close") return detach(id);
    void ready.promise.then(started => {
      if (started && broker && clients.get(id) === sender) safeSend(broker.webContents, channel, message);
    });
  });
}
