import { EventEmitter } from "node:events";

export const VERSION = 1;
const LIMIT = 20 * 1024 * 1024;
export const SESSION_IMPORT_BYTES = 32 * 1024 * 1024;
// A full session can exceed the ordinary frame limit. Leave room for RPC metadata.
const MAX_LINE = SESSION_IMPORT_BYTES + 1024;
const largeImport = (message) => message?.type === "call" && message.method === "session.import";

// A sandboxed peer can write arbitrary stdout. Bound partial lines as well as complete messages.
export function readMessages(input, receive, fail) {
  const events = new EventEmitter();
  let partial = "";
  let failed = false;
  const abort = (error) => {
    if (failed) return;
    failed = true;
    input.pause();
    fail(error);
  };
  input.setEncoding("utf8").on("data", (chunk) => {
    if (failed) return;
    try {
      let start = 0;
      for (let end; (end = chunk.indexOf("\n", start)) !== -1; start = end + 1) {
        if (partial.length + end - start > MAX_LINE) throw new Error("Desktop plugin frame too large");
        const line = partial + chunk.slice(start, end);
        partial = "";
        const message = JSON.parse(line);
        if (largeImport(message) ? Buffer.byteLength(line) > MAX_LINE : line.length > LIMIT) {
          throw new Error("Desktop plugin frame too large");
        }
        receive(message);
      }
      if (partial.length + chunk.length - start > MAX_LINE) throw new Error("Desktop plugin frame too large");
      partial += chunk.slice(start);
    } catch (error) {
      abort(error);
    }
  });
  input.on("error", abort);
  input.once("end", () => {
    if (partial) abort(new Error("Incomplete desktop plugin frame"));
    events.emit("close");
  });
  return events;
}

export function writeMessage(output, message) {
  const line = JSON.stringify(message);
  if (largeImport(message) ? Buffer.byteLength(line) > MAX_LINE : line.length > LIMIT) throw new Error("Desktop plugin frame too large");
  return output.write(`${line}\n`);
}
