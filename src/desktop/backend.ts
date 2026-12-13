// The desktop backend (ADR 0046 §1): the same RelayMux the remote client uses, but over `window.cgsDesktop.host` instead of
// the relay socket. The mux sees `send`/`receive` exactly as it does on the web, so host calls and child streams behave the
// same in both products.
import { RelayMux } from "../connect/mux";
import type { ChildTiming, DeviceAccountSnapshot, HostApi, RpcTransport } from "../core/types";
import type { DesktopHost } from "./protocol";
import type { DesktopPluginStatus } from "./plugins";
import { createSettingsApi } from "./settings";
import { createWorkspaceApi } from "./workspace";
import { smartCompactPolicy } from "./smart-compact";

function isAccountSnapshot(value: unknown): value is DeviceAccountSnapshot {
  if (typeof value !== "object" || value === null) return false;
  return (
    ("displayName" in value && typeof value.displayName === "string" && "balance" in value && typeof value.balance === "string")
    || ("providerQuotas" in value && Array.isArray(value.providerQuotas))
  );
}

function isChildTiming(value: unknown): value is ChildTiming {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string"
    && typeof candidate.cwd === "string"
    && typeof candidate.warm === "boolean"
    && typeof candidate.incognito === "boolean"
    && typeof candidate.spawnStart === "number"
    && Number.isFinite(candidate.spawnStart)
  );
}

export interface DesktopBackend {
  connect: (childId: string) => RpcTransport;
  host: HostApi;
  autoCompact: ReturnType<typeof smartCompactPolicy>;
}

/** The shell's host link, when the page runs inside CGS Desktop. */
export function desktopHost(): DesktopHost | undefined {
  return typeof window === "undefined" ? undefined : window.cgsDesktop?.host;
}

export function createDesktopBackend(link: DesktopHost = requiredHost()): DesktopBackend {
  const mux = new RelayMux((message) => link.send(message));
  link.onMessage((message) => mux.receive(message));
  link.onStatus((status) => {
    // A lost link is not the end of this mux: it keeps streams alive so they reopen when the sidecar returns. A protocol
    // mismatch is final (no fallback, ADR 0041); the startup page replaces the app until the CLI is updated.
    if (status === "down" || status === "connecting") mux.linkLost();
    else if (status === "upgrade") mux.disconnect();
  });
  // The single composition point for the desktop host: the local-only capabilities attach here before the UI sees the
  // host (ADR 0046 §7). `workspace` needs the shell's file/Git bridge; `settings` needs the same sidecar link.
  mux.enableWorkspaceEditing();
  const host: HostApi = mux.host;
  const plugins = typeof window === "undefined" ? undefined : window.cgsDesktop?.plugins;
  if (plugins) {
    const listeners = new Set<(enabled: boolean) => void>();
    let enabled = false;
    let changed = false;
    const publish = (statuses: DesktopPluginStatus[]) => {
      const next = statuses.some((p) => p.desktopAuto && p.enabled && !p.error);
      if (next === enabled) return;
      enabled = next;
      for (const listener of listeners) listener(enabled);
    };
    plugins.onChanged((statuses) => {
      changed = true;
      publish(statuses);
    });
    void plugins.list().then((statuses) => { if (!changed) publish(statuses); }, () => {});
    host.watchDesktopAuto = (listener) => {
      listeners.add(listener);
      listener(enabled);
      return () => { listeners.delete(listener); };
    };
  }
  const workspace = createWorkspaceApi();
  if (workspace) host.workspace = workspace;
  host.watchAccount = (listener) => link.onEvent((name, data) => {
    if (name === "account") listener(isAccountSnapshot(data) ? data : null);
  });
  host.watchTiming = (listener) => link.onEvent((name, data) => {
    if (name === "timing" && isChildTiming(data)) listener(data);
  });
  const settings = createSettingsApi(link);
  if (settings) host.settings = settings;
  return { connect: mux.transport, host, autoCompact: smartCompactPolicy((id) => mux.modelCompactionCapability(id)) };
}

function requiredHost(): DesktopHost {
  const host = desktopHost();
  if (!host) throw new Error("window.cgsDesktop.host is not available");
  return host;
}
