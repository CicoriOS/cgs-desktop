import { browserDeps, RelayConnection, RelayFailure, type RelayState } from "../connect/connection";
import { RelayMux, type MuxMessage } from "../connect/mux";
import { desktop } from "../ui/desktop";
import type { DesktopHost, RemoteBroker } from "./protocol";
import { deviceKey, remoteCapabilities, type ControllerIdentity, type DeviceDirectory } from "./remote-devices";
import { remoteWorkspace } from "./remote-workspace";

type Target = ControllerIdentity & { id: number };
type Action = "start" | "close" | "resume" | "retry" | "confirm" | "password" | "takeover" | "mux";
type Command = { id: string; op: Action; target: Target; password?: string; message?: MuxMessage };
type Reply = { id: string; state?: RelayState; message?: MuxMessage; lost?: boolean; failed?: boolean };

export type RemoteLink = ReturnType<typeof createRemoteLink>;

export function createRemoteLink(target: Target, channel = desktop?.remoteBroker) {
  if (!channel) throw new Error("remote_broker_missing");
  const id = crypto.randomUUID();
  const listeners = new Set<() => void>();
  let startupFailed = false;
  let state: RelayState = { phase: "connecting", name: "CGS Desktop", everLive: false, reconnecting: false, emoji: [] };
  const send = (op: Action, message?: MuxMessage, password?: string) => channel.send({ id, op, target, message, password });
  const mux = new RelayMux(message => {
    if (state.phase !== "ready") return false;
    send("mux", message);
    return true;
  });
  const off = channel.subscribe(input => {
    const reply = input as Reply;
    if (reply.id !== id) return;
    if (reply.message) return mux.receive(reply.message);
    const wasReady = state.phase === "ready";
    startupFailed = !!reply.failed;
    if (reply.failed) {
      state = { ...state, phase: "error", reconnecting: false };
    } else if (reply.lost) {
      state = { ...state, phase: "connecting", reconnecting: true };
      send("start");
    } else if (reply.state) state = reply.state;
    mux.setReadOnly(state.phase !== "ready");
    if (wasReady && state.phase !== "ready") mux.linkLost();
    for (const listener of listeners) listener();
  });
  return {
    host: mux.host, transport: mux.transport,
    start: () => send("start"), retry: () => send(startupFailed ? "start" : "retry"), resume: () => send("resume"),
    confirm: () => send("confirm"), password: (password: string) => send("password", undefined, password),
    takeover: () => send("takeover"),
    close() { off(); mux.disconnect(); send("close"); listeners.clear(); },
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    enableCapabilities(names: readonly string[]) {
      if (names.includes("workspace")) mux.enableWorkspaceEditing(false);
      if (names.includes("archive")) mux.enableArchive();
      if (names.includes("files")) mux.host.workspace = remoteWorkspace(mux.workspaceRequest);
    },
  };
}

interface Lease {
  key: string;
  relay: RelayConnection;
  clients: Map<string, Set<string>>;
}

/** The broker alone has the pairing state. Each visible document has an independent RelayMux. */
export function runBroker(channel: RemoteBroker, host: DesktopHost) {
  const connections = new Map<string, Lease>();
  const leases = new Map<string, Lease>();
  function acquire(target: Target, key: string): Lease {
    const clients = new Map<string, Set<string>>();
    let initialCapabilities: string[] | undefined;
    const relay = new RelayConnection(String(target.user_id), String(target.id), {
      ...browserDeps(), origin: new URL(target.origin), scopeKey: key,
      async ticket() {
        const identity = await host.call<DeviceDirectory>("remote.devices");
        if (deviceKey(identity, target.id) !== key) throw new RelayFailure("login");
        if (!identity.items.some(d => d.id === target.id)) throw new RelayFailure("missing");
        const result = await host.call<{ ticket: string; origin: string }>("remote.ticket", { device_id: target.id });
        if (result.origin !== identity.origin) throw new RelayFailure("login");
        return result.ticket;
      },
      verifyInfo(info) {
        const next = remoteCapabilities(info);
        if (initialCapabilities?.some(cap => !next.includes(cap))) throw new Error("remote_capabilities_changed");
        initialCapabilities ??= next;
      },
      receiveMux(message) {
        const value = "cid" in message ? message.cid : message.id;
        const sep = value.indexOf(":");
        if (sep < 0) return;
        const id = value.slice(0, sep);
        if (!clients.has(id)) return;
        const local = value.slice(sep + 1);
        if (message.type === "close") clients.get(id)?.delete(value);
        channel.send({ id, message: "cid" in message ? { ...message, cid: local } : { ...message, id: local } });
      },
    });
    const lease = { key, relay, clients };
    connections.set(key, lease);
    relay.subscribe(() => {
      const state = relay.getSnapshot();
      for (const id of clients.keys()) channel.send({ id, state });
    });
    void relay.start().catch(() => {
      for (const id of clients.keys()) channel.send({ id, state: { ...relay.getSnapshot(), phase: "error" } });
    });
    return lease;
  }
  channel.subscribe(input => {
    const { id, target, op, password, message } = input as Command;
    if (op === "start") {
      const key = deviceKey(target, target.id);
      const lease = connections.get(key) ?? acquire(target, key);
      lease.clients.set(id, new Set());
      leases.set(id, lease);
      channel.send({ id, state: lease.relay.getSnapshot() });
      return;
    }
    const lease = leases.get(id);
    if (!lease) return;
    const { relay, clients } = lease;
    const streams = clients.get(id)!;
    switch (op) {
      case "close":
        for (const cid of streams) relay.sendMux({ type: "close", cid });
        clients.delete(id);
        leases.delete(id);
        if (!clients.size) { connections.delete(lease.key); relay.close(); }
        return;
      case "resume": return relay.resume();
      case "confirm": return relay.confirm();
      case "password": return relay.password(password!);
      case "retry": return relay.retry();
      case "takeover": return relay.takeover();
      case "mux": {
        if (!message || relay.getSnapshot().phase !== "ready") return;
        if (message.type === "req") relay.sendMux({ ...message, id: id + ":" + message.id });
        else if ("cid" in message) {
          const cid = id + ":" + message.cid;
          if (message.type === "open") {
            streams.add(cid);
            relay.sendMux({ type: "open", cid, path: "/ws?child=" + encodeURIComponent(message.cid) });
          } else if (streams.has(cid)) {
            if (message.type === "close") streams.delete(cid);
            relay.sendMux({ ...message, cid });
          }
        }
      }
    }
  });
}
