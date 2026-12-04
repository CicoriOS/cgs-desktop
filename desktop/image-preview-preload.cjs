// The preview window's whole API (ADR 0071): the current payload, close, copy and save. Nothing from the main window's bridge
// (`host`, `workspace`, window controls) is exposed here; the page can only ask this process to act on safe image data.
const { contextBridge, ipcRenderer } = require("electron");

const CH = {
  payload: "cgs:image-preview:payload",
  get: "cgs:image-preview:get",
  close: "cgs:image-preview:close",
  copy: "cgs:image-preview:copy",
  save: "cgs:image-preview:save",
  copyRequest: "cgs:image-preview:copy-request",
  saveRequest: "cgs:image-preview:save-request",
};

contextBridge.exposeInMainWorld("cgsPreview", {
  get: () => ipcRenderer.invoke(CH.get),
  onPayload: (callback) => {
    const forward = (_event, payload) => callback(payload);
    ipcRenderer.on(CH.payload, forward);
    return () => ipcRenderer.removeListener(CH.payload, forward);
  },
  close: () => ipcRenderer.send(CH.close),
  copy: (dataUrl) => ipcRenderer.invoke(CH.copy, dataUrl),
  save: (item) => ipcRenderer.invoke(CH.save, item),
  onCopyRequest: (callback) => {
    const forward = () => callback();
    ipcRenderer.on(CH.copyRequest, forward);
    return () => ipcRenderer.removeListener(CH.copyRequest, forward);
  },
  onSaveRequest: (callback) => {
    const forward = () => callback();
    ipcRenderer.on(CH.saveRequest, forward);
    return () => ipcRenderer.removeListener(CH.saveRequest, forward);
  },
});
