import { expect, test, vi } from "vitest";
import type { RelayState } from "../../src/connect/connection";
import { DeviceGroups } from "../../src/desktop/device-groups";
import type { DesktopHost } from "../../src/desktop/protocol";
import { deviceKey, remoteCapabilities, type DeviceDirectory } from "../../src/desktop/remote-devices";
import type { RemoteLink } from "../../src/desktop/remote-link";
import { fakeHost, fakeTransport, tick } from "../core/fake";

const target = { id: 12, name: "work", app_version: "19.2.1-cgs.6.5", platform: "Linux", remote_state: "online" as const };
const identity: DeviceDirectory = { origin: "https://example.org", user_id: 1, org_id: null, device_id: 10, items: [target] };

test.each(["6.5", "6.4", "6.3", "6.2", "6.1", "6.10", "7"])("running core %s without optional capabilities permits chat only", (version) => {
  expect(remoteCapabilities({ coreVersion: `19.2.1-cgs.${version}`, protocol: 1 })).toEqual([]);
});

test("running core and protocol, not the discovery hint, gate access", () => {
  for (const info of [
    { coreVersion: "19.2.1-cgs.6", protocol: 1 },
    { coreVersion: "19.2.1-cgs.6.10", protocol: 2 },
    { app_version: target.app_version, protocol: 1 },
    { device: "work", cwd: "/work" },
  ]) expect(() => remoteCapabilities(info)).toThrow("core_upgrade_required");
});

function fixture() {
  const server = { ...identity, items: [{ ...target, id: identity.device_id }, target] };
  const host = { call: vi.fn(async () => server) } as unknown as DesktopHost;
  let state: RelayState = { phase: "connecting", everLive: false, reconnecting: false, emoji: [], name: "desktop" };
  const listeners = new Set<() => void>();
  const change = (phase: RelayState["phase"]) => {
    state = { ...state, phase };
    for (const listener of listeners) listener();
  };
  const info = vi.fn(async () => ({ cwd: "/work", coreVersion: target.app_version, protocol: 1, capabilities: ["files"] }));
  const sessions = vi.fn(fakeHost.sessions);
  const close = vi.fn();
  const dial = vi.fn(() => ({
    getSnapshot: () => state,
    subscribe: (cb: () => void) => { listeners.add(cb); return () => listeners.delete(cb); },
    start: () => change("connecting"), close, enableCapabilities: vi.fn(),
    host: { ...fakeHost, info, sessions }, transport: () => fakeTransport().transport,
  } as unknown as RemoteLink));
  const groups = new DeviceGroups({ host: fakeHost, connect: () => fakeTransport().transport }, host, undefined, dial);
  groups.start({ tabId: "local", cwd: "/work", sessionPath: "/s.jsonl" });
  return { groups, change, info, sessions, close, dial, server };
}

test("a stale directory version does not block a compatible running host", async () => {
  const { groups, change } = fixture();
  try {
    await groups.refresh();
    groups.select({ ...target, app_version: "19.2.1-cgs.1" });
    change("ready");
    await tick();
    expect(groups.active?.device.id).toBe(target.id);
  } finally { groups.dispose(); }
});

test("a cancelled or incompatible connection cannot switch hosts, even if hydration completes late", async () => {
  const { groups, change, info, sessions, close } = fixture();
  try {
    await groups.refresh();
    expect(groups.directory?.items).toEqual([target]);
    groups.local.active!.draft.set("text", "stay here");
    const waiting = Promise.withResolvers<[]>();
    sessions.mockReturnValueOnce(waiting.promise);
    groups.select(target);
    change("password");
    expect(groups.runtime).toBe(groups.local);
    change("ready");
    await tick();
    groups.cancel();
    waiting.resolve([]);
    await tick();
    expect(close).toHaveBeenCalledOnce();
    expect(groups.runtime).toBe(groups.local);
    info.mockResolvedValueOnce({ cwd: "/work", coreVersion: "19.2.1-cgs.5.11", protocol: 1, capabilities: [] });
    groups.select(target);
    change("ready");
    await tick();
    expect(groups.pending?.error).toContain("core_upgrade_required");
    expect(groups.runtime.active?.draft.state.text).toBe("stay here");
  } finally { groups.dispose(); }
});

test("a transferred tab, focus and notification resolve by device even when both paths and child IDs collide", async () => {
  const { groups, change, dial } = fixture();
  try {
    await groups.refresh();
    const key = deviceKey(identity, target.id);
    groups.local.active!.draft.set("text", "local");
    groups.receive({ deviceKey: key, tabId: "incoming", cwd: "/work", sessionPath: "/s.jsonl", right: true, scrollTop: 124,
      draft: { text: "remote", images: [], refs: ["/work/file"], pastes: [] } });
    await tick();
    change("ready");
    await tick();
    const remote = groups.runtime;
    expect(remote.active?.payload()).toMatchObject({ deviceKey: key, tabId: "incoming", right: true, scrollTop: 124, draft: { text: "remote" } });
    expect(() => groups.local.receive(remote.active!.payload())).toThrow("wrong_device");
    expect(() => remote.openIncognito()).toThrow("desktop_only");
    change("offline");
    expect(groups.active?.key).toBe(key);
    expect(remote.active?.draft.state.refs).toEqual(["/work/file"]);
    groups.openTarget({ id: "a", sessionPath: "/s.jsonl", cwd: "/work" });
    expect(groups.runtime.active?.draft.state.text).toBe("local");
    change("ready");
    groups.openTarget({ id: "a", deviceKey: key, tabId: "incoming" });
    expect(groups.runtime).toBe(remote);
    expect(dial).toHaveBeenCalledOnce();
  } finally { groups.dispose(); }
});

test("personal and organisation devices do not share a lease or tab history", async () => {
  const { groups, change, server, close } = fixture();
  try {
    await groups.refresh();
    groups.select(target);
    change("ready");
    await tick();
    groups.runtime.active!.draft.set("text", "private");
    Object.assign(server, { org_id: 7 });
    await groups.refresh();
    expect(close).toHaveBeenCalledOnce();
    expect(groups.runtime).toBe(groups.local);
    groups.select(target);
    change("ready");
    await tick();
    expect(groups.active?.key).toBe(deviceKey({ ...identity, org_id: 7 }, target.id));
    expect(groups.runtime.active?.draft.state.text).toBe("");
  } finally { groups.dispose(); }
});
