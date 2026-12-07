import { EventEmitter } from "node:events";
import { expect, test, vi } from "vitest";
import { canSend, safeSend, trackWebContents } from "../../desktop/safe-send.mjs";

function makeContents({ destroyed = false, crashed = false, frameDestroyed = false, throwFrame = false, throwSend = false } = {}) {
  const emitter = new EventEmitter();
  const send = vi.fn(() => {
    if (throwSend) throw new Error("Render frame was disposed before WebFrameMain could be accessed");
  });
  const contents = Object.assign(emitter, {
    isDestroyed: () => destroyed,
    isCrashed: () => crashed,
    send,
  });
  Object.defineProperty(contents, "mainFrame", {
    configurable: true,
    get() {
      if (throwFrame) throw new Error("disposed");
      return { isDestroyed: () => frameDestroyed };
    },
  });
  return contents;
}

test("canSend and safeSend skip destroyed, crashed, or disposed frames without calling send", () => {
  expect(canSend(undefined)).toBe(false);
  expect(safeSend(null, "ch", 1)).toBe(false);

  const destroyed = makeContents({ destroyed: true });
  expect(canSend(destroyed)).toBe(false);
  expect(safeSend(destroyed, "ch", 1)).toBe(false);
  expect(destroyed.send).not.toHaveBeenCalled();

  const crashed = makeContents({ crashed: true });
  expect(canSend(crashed)).toBe(false);
  expect(safeSend(crashed, "ch", 1)).toBe(false);
  expect(crashed.send).not.toHaveBeenCalled();

  const disposedFrame = makeContents({ frameDestroyed: true });
  expect(canSend(disposedFrame)).toBe(false);
  expect(safeSend(disposedFrame, "ch", 1)).toBe(false);
  expect(disposedFrame.send).not.toHaveBeenCalled();

  const throwingFrame = makeContents({ throwFrame: true });
  expect(canSend(throwingFrame)).toBe(false);
  expect(safeSend(throwingFrame, "ch", 1)).toBe(false);
  expect(throwingFrame.send).not.toHaveBeenCalled();
});

test("safeSend catches synchronous disposed-frame send errors and returns false", () => {
  const contents = makeContents({ throwSend: true });
  expect(canSend(contents)).toBe(true);
  expect(safeSend(contents, "cgs:host:status", "ready")).toBe(false);
  expect(contents.send).toHaveBeenCalledTimes(1);
});

test("trackWebContents blocks sends on render-process-gone and restores on did-start-loading", () => {
  const contents = makeContents();
  trackWebContents(contents);
  expect(safeSend(contents, "ping", 1)).toBe(true);

  contents.emit("render-process-gone", {}, { reason: "oom" });
  expect(canSend(contents)).toBe(false);
  expect(safeSend(contents, "ping", 2)).toBe(false);
  expect(contents.send).toHaveBeenCalledTimes(1);

  contents.emit("did-start-loading");
  expect(canSend(contents)).toBe(true);
  expect(safeSend(contents, "ping", 3)).toBe(true);
  expect(contents.send).toHaveBeenCalledTimes(2);
});
