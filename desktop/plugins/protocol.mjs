import { EventEmitter } from "node:events";

export const VERSION = 1;
const LIMIT = 20 * 1024 * 1024;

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
        if (partial.length + end - start > LIMIT) throw new Error("Desktop plugin frame too large");
        const line = partial + chunk.slice(start, end);
        partial = "";
        receive(JSON.parse(line));
      }
      if (partial.length + chunk.length - start > LIMIT) throw new Error("Desktop plugin frame too large");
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
  if (line.length > LIMIT) throw new Error("Desktop plugin frame too large");
  return output.write(`${line}\n`);
}
