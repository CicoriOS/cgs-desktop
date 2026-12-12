// The demo backend: the same two seams the real client uses (an RPC transport per child, and the host's HTTP-shaped API), answered in
// memory. Selected with `?demo` (see main.tsx); nothing else in the app knows it exists.
import type { ChildStatus, DeviceAccountSnapshot, HostApi, RpcTransport, Workspace } from "../core/types";
import { Log } from "./log";
import { createSession, demoSessions } from "./scenarios";
import type { DemoSession } from "./session";
import { demoSettings } from "./settings";
import { demoWorkspace } from "./workspace";

const HOME = "/home/demo";
const DIRS = ["cgs-web", "payments-api", "progress", "notes", "playground"];

export interface DemoBackend {
  connect: (childId: string) => RpcTransport;
  host: HostApi;
}

/** Demo nano-converted wallet account snapshot. */
function demoAccount(): DeviceAccountSnapshot {
  const now = Date.now();
  return {
    displayName: "林枫",
    email: "linfeng@example.com",
    balance: "¥128.40",
    providerQuotas: [
      {
        providerId: "anthropic", displayName: "Claude", email: "linfeng@example.com", plan: "Max", stale: false, fetchedAt: now,
        windows: [
          { id: "5h", label: "5h", usedPercent: 32, remainingPercent: 68, resetAt: now + 7_200_000 },
          { id: "7d", label: "7d", usedPercent: 68, remainingPercent: 32, resetAt: now + 259_200_000 },
        ],
      },
      {
        providerId: "google-antigravity", displayName: "Antigravity", email: "lin.work@example.org", plan: "Google AI Pro", stale: false, fetchedAt: now,
        windows: [
          { id: "gemini-pro", label: "Gemini Pro", usedPercent: 15, remainingPercent: 85, resetAt: now + 10_800_000 },
          { id: "gemini-flash", label: "Gemini Flash", usedPercent: 5, remainingPercent: 95, resetAt: now + 3_600_000 },
        ],
      },
    ],
    instant: { status: "available", quotaPercent: 72.5, nextRefreshAt: Math.floor(now / 1000) + 100_000 },
    subscriptionPools: [
      { provider: "codex", windows: [
        { id: "5h", status: "available", remainingPercent: 84, nextResetAt: new Date(now + 3_600_000).toISOString() },
        { id: "weekly", status: "partial", remainingPercent: 38 },
      ] },
      { provider: "claude", windows: [{ id: "5h", status: "stale", remainingPercent: 18 }] },
    ],
    wallet: {
      balance: "¥108.40",
      bonus: "¥20.00",
      available: "¥128.40",
      totalSpent: "¥36.80",
      requestCount: 142,
    },
    stale: false,
    fetchedAt: now,
  };
}

export function createDemoBackend(): DemoBackend {
  const sessions: DemoSession[] = [];
  const extraWorkspaces = new Set<string>();
  const removedWorkspaces = new Set<string>();
  const pinnedAt = new Map<string, number>();
  const archive = (s: DemoSession) => void sessions.push(s);
  sessions.push(...demoSessions(archive));
  for (const s of sessions) s.live = true;
  let fresh = 0;
  let signedIn = true;

  const byId = (id: string) => sessions.find((s) => s.id === id);

  const host: HostApi = {
    workspace: demoWorkspace,
    account: async () => signedIn ? demoAccount() : undefined,
    settings: demoSettings(() => { signedIn = false; }),
    info: async () => ({ cwd: sessions[0]?.cwd ?? `${HOME}/${DIRS[0]}`, device: "CGS 演示设备" }),
    sessions: async () => {
      const byCwd = new Map<string, Workspace>();
      for (const cwd of extraWorkspaces) byCwd.set(cwd, { cwd, sessions: [] });
      for (const s of sessions) {
        if (!s.log.entries.length || removedWorkspaces.has(s.cwd)) continue; // omp writes the file with the first message
        const ws = byCwd.get(s.cwd) ?? { cwd: s.cwd, sessions: [] };
        ws.sessions.push({ path: s.path, id: s.id, title: s.shownTitle, updatedAt: s.updatedAt });
        byCwd.set(s.cwd, ws);
      }
      for (const ws of byCwd.values()) ws.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
      for (const ws of byCwd.values()) {
        const at = pinnedAt.get(ws.cwd);
        if (at !== undefined) ws.pinnedAt = at;
      }
      return [...byCwd.values()].sort((a, b) => (b.pinnedAt !== undefined ? 1 : 0) - (a.pinnedAt !== undefined ? 1 : 0) || (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0));
    },
    children: async () => sessions.filter((s) => s.live).map((s) => s.child()),
    complete: async (typed) => {
      const base = typed.slice(0, typed.lastIndexOf("/") + 1);
      const prefix = typed.slice(base.length);
      if (base !== `${HOME}/`) return { exists: typed === HOME, entries: base === "/" ? [HOME] : [] };
      const entries = DIRS.filter((d) => d.startsWith(prefix)).map((d) => `${base}${d}`);
      return { exists: DIRS.includes(prefix), entries };
    },
    addWorkspace: async (cwd) => (removedWorkspaces.delete(cwd), extraWorkspaces.add(cwd), { cwd }),
    removeWorkspace: async (cwd) => void (removedWorkspaces.add(cwd), extraWorkspaces.delete(cwd), pinnedAt.delete(cwd)),
    pinWorkspace: async (cwd, pinned) => void (pinned ? pinnedAt.set(cwd, pinnedAt.get(cwd) ?? Date.now()) : pinnedAt.delete(cwd)),
    openChild: async (cwd, sessionPath): Promise<ChildStatus> => {
      let s = sessionPath ? sessions.find((x) => x.path === sessionPath) : sessions.find((x) => x.cwd === cwd && !x.log.entries.length);
      if (!s) {
        const id = `child-new-${++fresh}`;
        s = createSession({ id, cwd, path: `${cwd.replace(/\//g, "-")}/new-${fresh}.jsonl`, log: new Log(Date.now()) }, archive);
        sessions.push(s);
      }
      s.live = true;
      return s.child();
    },
    // One viewer per conversation in the demo: the click on the lock makes it the controller (ADR 0047).
    takeControl: async (childId) => byId(childId)?.takeControl(),
  };

  const connect = (childId: string): RpcTransport => {
    const frames = new Set<(f: string) => void>();
    const statuses = new Set<(s: "connecting" | "ready" | "closed") => void>();
    const session = byId(childId);
    let closed = false;
    const deliver = (f: string) => {
      if (!closed) for (const cb of frames) cb(f);
    };
    setTimeout(() => {
      if (closed) return;
      if (!session) return void statuses.forEach((cb) => cb("closed"));
      statuses.forEach((cb) => cb("ready"));
      session.attach(deliver);
    }, 0);
    return {
      send: (frame) => {
        if (closed || !session) return false;
        const cmd = JSON.parse(frame);
        setTimeout(() => !closed && session.handle(cmd, deliver), 0);
        return true;
      },
      onFrame: (cb) => (frames.add(cb), () => frames.delete(cb)),
      onStatus: (cb) => (statuses.add(cb), () => statuses.delete(cb)),
      close: () => {
        closed = true;
        session?.detach(deliver);
      },
    };
  };

  return { connect, host };
}
