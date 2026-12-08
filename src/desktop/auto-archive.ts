import type { ChildStatus, HostApi, SessionRow, Workspace } from "../core/types";

export const AUTO_ARCHIVE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const ENABLED_KEY = "cgs.autoArchive";
const EXEMPTIONS_KEY = "cgs.autoArchive.exempt";
const EXEMPTION_LIMIT = 500;
const FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
const listeners = new Set<() => void>();
let unsavedEnabled: boolean | undefined;

export function autoArchiveEnabled(): boolean {
  if (unsavedEnabled !== undefined) return unsavedEnabled;
  try { return localStorage.getItem(ENABLED_KEY) !== "false"; } catch { return true; }
}

export function setAutoArchiveEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(ENABLED_KEY, String(enabled));
    unsavedEnabled = undefined;
  } catch {
    unsavedEnabled = enabled;
  }
  for (const listener of listeners) listener();
}

export function subscribeAutoArchive(listener: () => void): () => void {
  const storageWindow = typeof window === "undefined" ? undefined : window;
  const onStorage = (event: StorageEvent) => {
    if (event.key === ENABLED_KEY || event.key === null) listener();
  };
  listeners.add(listener);
  storageWindow?.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    storageWindow?.removeEventListener("storage", onStorage);
  };
}

let exemptionData: string | null = null;
const exemptions = new Map<string, number>();

function readExemptions(): Map<string, number> {
  try {
    const data = localStorage.getItem(EXEMPTIONS_KEY);
    if (data === exemptionData) return exemptions;
    exemptionData = data;
    exemptions.clear();
    if (data !== null) {
      const parsed: unknown = JSON.parse(data);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        for (const [path, updatedAt] of Object.entries(parsed)) {
          if (typeof updatedAt === "number" && Number.isFinite(updatedAt)) exemptions.set(path, updatedAt);
        }
      }
    }
  } catch {
    // Keep the current window's exemptions when storage is unavailable.
  }
  return exemptions;
}

function saveExemptions(): void {
  try {
    const data = JSON.stringify(Object.fromEntries(exemptions));
    localStorage.setItem(EXEMPTIONS_KEY, data);
    exemptionData = data;
  } catch {
    // The in-memory map still protects sessions restored in this window.
  }
}

export function exemptFromAutoArchive(sessionPath: string, updatedAt: number): void {
  const current = readExemptions();
  current.delete(sessionPath);
  current.set(sessionPath, updatedAt > 0 ? updatedAt : Date.now());
  for (const path of current.keys()) {
    if (current.size <= EXEMPTION_LIMIT) break;
    current.delete(path);
  }
  saveExemptions();
}

export function clearAutoArchiveExemption(sessionPath: string): void {
  if (readExemptions().delete(sessionPath)) saveExemptions();
}

export function isAutoArchiveExempt(
  sessionPath: string,
  updatedAt: number,
  current: ReadonlyMap<string, number> = readExemptions(),
): boolean {
  const exemptAt = current.get(sessionPath);
  return exemptAt !== undefined && exemptAt >= updatedAt;
}

interface ArchiveSnapshot {
  workspaces: readonly Workspace[];
  openPaths: Iterable<string>;
  children: readonly Pick<ChildStatus, "sessionPath">[];
  skipPaths?: Iterable<string>;
}

export function staleArchiveCandidates(
  { workspaces, openPaths, children, now, cutoffMs = AUTO_ARCHIVE_AGE_MS, skipPaths }: ArchiveSnapshot & {
    now: number;
    cutoffMs?: number;
  },
  current: ReadonlyMap<string, number> = readExemptions(),
): SessionRow[] {
  const excluded = new Set(openPaths);
  for (const { sessionPath } of children) if (sessionPath) excluded.add(sessionPath);
  if (skipPaths) for (const path of skipPaths) excluded.add(path);
  const candidates: SessionRow[] = [];
  for (const { sessions } of workspaces) {
    for (const session of sessions) {
      const { path, updatedAt } = session;
      if (!(updatedAt > 0 && now - updatedAt > cutoffMs)) continue;
      if (excluded.has(path) || isAutoArchiveExempt(path, updatedAt, current)) continue;
      candidates.push(session);
      excluded.add(path);
    }
  }
  return candidates;
}

export function createAutoArchiver(
  host: Pick<HostApi, "archiveSession">,
  { now = Date.now, cooldownMs = FAILURE_COOLDOWN_MS } = {},
) {
  let running = false;
  const retryAfter = new Map<string, number>();

  return async (snapshot: ArchiveSnapshot, canArchive?: (path: string) => boolean): Promise<number> => {
    if (running || typeof host.archiveSession !== "function" || !autoArchiveEnabled()) return 0;
    running = true;
    try {
      const sweepTime = now();
      for (const [key, expires] of retryAfter) if (expires <= sweepTime) retryAfter.delete(key);
      let archived = 0;
      for (const { path, updatedAt } of staleArchiveCandidates({ ...snapshot, now: sweepTime })) {
        if (!autoArchiveEnabled()) break;
        const key = `${updatedAt}:${path}`;
        if ((retryAfter.get(key) ?? 0) > sweepTime || canArchive?.(path) === false || isAutoArchiveExempt(path, updatedAt)) continue;
        try {
          // Let the host refuse busy sessions and sessions controlled by a terminal.
          await host.archiveSession(path, true);
          archived++;
        } catch {
          retryAfter.set(key, now() + cooldownMs);
        }
      }
      return archived;
    } finally {
      running = false;
    }
  };
}
