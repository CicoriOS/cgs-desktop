import { spawn } from "node:child_process";
import { encodePluginError, PluginError } from "./errors.mjs";
import { VERSION, readMessages, writeMessage } from "./protocol.mjs";

/** One protocol peer, used by Electron for the broker and by the broker for isolated Bun workers. */
const MAX_INCOMING_CALLS = 32;

export function connectPluginChild({ command, args, cwd, env, log, onExit, onCall, onEvent }) {
  const child = spawn(command, args, { cwd, ...(env ? { env } : {}), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const pending = new Map();
  const { promise: closed, resolve: markClosed } = Promise.withResolvers();
  let failure;
  let sequence = 0;
  let activeCalls = 0;
  function fail(error) {
    if (failure) return;
    failure = error;
    for (const finish of pending.values()) finish(error);
    pending.clear();
  }
  function abort(error) {
    fail(error);
    child.kill("SIGKILL");
  }
  function send(message) {
    if (failure) return;
    try {
      writeMessage(child.stdin, message);
    } catch (error) {
      abort(error);
    }
  }
  child.stderr.setEncoding("utf8").on("data", (text) => log(text.trimEnd()));
  child.stdin.on("error", abort);
  child.on("error", fail);
  child.once("close", (code, signal) => {
    fail(new Error(`Desktop plugin process exited (${signal ?? code})`));
    markClosed();
    onExit?.(failure);
  });
  readMessages(child.stdout, (message) => {
    if (message.type === "call") {
      if (!Number.isSafeInteger(message.id) || typeof message.method !== "string") throw new Error("Invalid plugin RPC");
      if (activeCalls >= MAX_INCOMING_CALLS) {
        send({ type: "return", id: message.id, ok: false, error: "Too many concurrent plugin capability calls" });
        return;
      }
      activeCalls += 1;
      Promise.resolve().then(() => onCall(message)).then(
        (value) => send({ type: "return", id: message.id, ok: true, value }),
        (error) => send({ type: "return", id: message.id, ok: false,
          error: error instanceof PluginError ? encodePluginError(error) : error?.message ?? String(error) }),
      ).finally(() => { activeCalls -= 1; });
    } else if (message.type === "event") {
      onEvent?.(message);
    } else {
      const finish = pending.get(message.id);
      if (!finish) return;
      pending.delete(message.id);
      if (message.ok === true) finish(undefined, message.value);
      else finish(new Error(message.error ?? "Invalid desktop plugin reply"));
    }
  }, abort);

  return {
    get alive() { return !failure; },
    async stop() {
      const deadline = setTimeout(() => abort(new Error("Desktop plugin shutdown timed out")), 2_000);
      child.stdin.end();
      await closed;
      clearTimeout(deadline);
    },
    request(method, payload, timeout = 18_000) {
      if (failure) return Promise.reject(failure);
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const deadline = setTimeout(() => abort(new Error("Desktop plugin process timed out")), timeout);
        pending.set(id, (error, value) => {
          clearTimeout(deadline);
          if (error) reject(error);
          else resolve(value);
        });
        send({ ...payload, id, version: VERSION, method });
      });
    },
  };
}
