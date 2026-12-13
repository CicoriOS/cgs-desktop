import type { ClientOptions } from "../core/client";

const KEY = "cgs.smartCompact";
const listeners = new Set<() => void>();

export function smartCompactEnabled(): boolean {
  try { return localStorage.getItem(KEY) !== "false"; } catch { return false; }
}

export function setSmartCompactEnabled(enabled: boolean): void {
  localStorage.setItem(KEY, String(enabled));
  for (const listener of listeners) listener();
}

export function subscribeSmartCompact(listener: () => void): () => void {
  const target = typeof window === "undefined" ? undefined : window;
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener();
  };
  listeners.add(listener);
  target?.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    target?.removeEventListener("storage", onStorage);
  };
}

/** Only the controlling desktop preference crosses the wire. The host owns the model policy. */
export function smartCompactPolicy(): NonNullable<ClientOptions["autoCompact"]> {
  return { enabled: smartCompactEnabled, subscribe: subscribeSmartCompact };
}
