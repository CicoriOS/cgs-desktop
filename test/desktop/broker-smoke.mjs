import { app, BrowserWindow, ipcMain, protocol } from "electron";
import { resolve } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { APP_URL, handleAppRequests, registerAppScheme } from "../../desktop/app-protocol.mjs";
import { registerRemoteBroker } from "../../desktop/remote-broker.mjs";

app.setPath("userData", mkdtempSync(resolve(tmpdir(), "cgs-broker-")));
registerAppScheme(protocol);
app.whenReady().then(async () => {
handleAppRequests({ protocol, root: resolve("dist") });
const parent = new BrowserWindow({ show: false, webPreferences: { preload: resolve("desktop/preload.cjs") } });
await parent.loadURL("about:blank");
registerRemoteBroker({ ipcMain, BrowserWindow, mainWindows: new Set([parent]), url: APP_URL });
ipcMain.handle("cgs:host:call", (_, method) => {
  console.log("broker request", method);
  return { user_id: 1, org_id: null, device_id: 1, origin: "https://example.invalid", items: [] };
});
app.on("web-contents-created", (_, c) => c.on("console-message", event => console.log(event.message)));
const phase = await parent.webContents.executeJavaScript(`new Promise(resolve => {
  const broker = window.cgsDesktop.remoteBroker;
  broker.subscribe(({state}) => { if(state && state.phase !== 'connecting') resolve(state.phase); });
  broker.send({ id: 'first', op: 'start', target: {user_id:1,org_id:null,device_id:1,id:2,origin:'https://example.invalid'} });
  setTimeout(() => resolve('timeout'), 4000);
})`);
console.log("phase", phase);
app.exit(phase === "missing" ? 0 : 1);
}).catch(error => { console.error(error); app.exit(1); });
