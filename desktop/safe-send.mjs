// Safe helpers for sending IPC to Electron WebContents whose render frame may be crashed, navigating, or disposed.
const tracked = new WeakSet();
const crashed = new WeakSet();

/** Marks `contents` as crashed when `render-process-gone` fires and clears the mark when a new navigation loads. */
export function trackWebContents(contents) {
  if (!contents || tracked.has(contents) || typeof contents.on !== "function") return;
  tracked.add(contents);
  contents.on("render-process-gone", () => {
    crashed.add(contents);
  });
  contents.on("did-start-loading", () => {
    crashed.delete(contents);
  });
  contents.once?.("destroyed", () => {
    crashed.delete(contents);
  });
}

/** True when `contents` has a live, non-crashed main frame that can receive `webContents.send(...)`. */
export function canSend(contents) {
  if (!contents || contents.isDestroyed?.()) return false;
  trackWebContents(contents);
  if (crashed.has(contents)) return false;
  if (typeof contents.isCrashed === "function" && contents.isCrashed()) return false;
  if ("mainFrame" in contents) {
    try {
      const frame = contents.mainFrame;
      if (!frame || frame.isDestroyed?.()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Sends on `contents` only when its render frame is live; returns false instead of spamming disposed-frame errors. */
export function safeSend(contents, channel, ...args) {
  if (!canSend(contents)) return false;
  try {
    contents.send(channel, ...args);
    return true;
  } catch {
    return false;
  }
}
