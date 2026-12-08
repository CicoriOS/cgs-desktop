// A single signed-out → workspace transition for macos-capture.mjs, without a login or an agent.
import readline from "node:readline";

const cwd = process.argv[2];
let state = { phase: "signed-out", protocol: 1, cli: "fake-1.0.0" };
const child = { id: "sample", cwd, updatedAt: 0, ring: "idle", level: "off", unseen: false };
const routes = {
  "/api/info": { cwd },
  "/api/sessions": { workspaces: [{ cwd, sessions: [] }] },
  "/api/account": { displayName: "Sample User", balance: "0.00" },
};
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
send({ type: "hello", protocol: state.protocol, cli: state.cli });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  const { type, id, cid } = message;
  if (type === "shutdown") process.exit(0);
  if (type === "call") {
    send(message.method === "state"
      ? { type: "callres", id, ok: true, result: state }
      : { type: "callres", id, ok: false, error: "unknown_method" });
  } else if (type === "req") {
    if (message.path === "/fixture/enter-workspace") {
      state = { ...state, phase: "ready" };
      send({ type: "event", name: "state", data: state });
      send({ type: "res", id, status: 200, body: {} });
      return;
    }
    const body = message.path === "/api/children"
      ? (message.body ? child : { children: [child] })
      : routes[message.path];
    send({ type: "res", id, status: body ? 200 : 404, body: body ?? { error: "not_found" } });
  } else if (type === "open") {
    send({ type: "ready", cid });
  } else if (type === "frame") {
    const command = JSON.parse(message.text);
    const data = { get_state: { isSettled: true }, get_history_page: { entries: [] } }[command.type];
    send({
      type: "frame", cid,
      text: JSON.stringify({ type: "response", command: command.type, id: command.id, success: Boolean(data), data }),
    });
  }
});
