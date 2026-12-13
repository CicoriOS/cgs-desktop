// Desktop-only session archive (ADR 0069). The panel and the context menus speak this narrow interface; the host routes
// (`/api/sessions/archived`, `/api/sessions/archive`) and the Electron trash IPC are composed into it at the app edge.
import type { ArchivedSession, HostApi } from "../core/types";
import type { MessageKey } from "../i18n";

/** One archived `.jsonl` as `GET /api/sessions/archived` describes it (the wire type lives in core/types). */
export type { ArchivedSession };

/** What the archive UI can do. A host without archive support leaves the whole panel unavailable. */
export interface ArchiveApi {
  list(): Promise<ArchivedSession[]>;
  /** `confirmed` is the answer to a `session_busy` refusal from the host (the user agreed to archive a running session). */
  setArchived(sessionPath: string, archived: boolean, confirmed?: boolean): Promise<void>;
  /** Electron main validates the path, calls `/api/sessions/trash-prepare` itself, then moves the canonical file to the OS trash. */
  trash?(sessionPath: string): Promise<{ sessionPath: string }>;
}

export type ArchiveChange = { kind: "restore" | "trash"; sessionPath: string; cwd: string };

/** The host half of `ArchiveApi`: both methods are desktop-only entries on `HostApi`. */
export type ArchiveHost = Pick<HostApi, "archivedSessions" | "archiveSession">;

/** The preload half (desktop/preload.cjs `cgsDesktop.archive`). */
export interface ArchiveBridge {
  trash(sessionPath: string): Promise<{ sessionPath: string }>;
}

type DesktopArchiveWindow = { cgsDesktop?: { archive?: ArchiveBridge } };

export function desktopArchiveBridge(): ArchiveBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const bridge = (window as unknown as DesktopArchiveWindow).cgsDesktop?.archive;
  return bridge && typeof bridge.trash === "function" ? bridge : undefined;
}

/**
 * The `ArchiveApi` the app edge injects into the panel and menus: host routes for list/write, the Electron bridge for the
 * trash (main does its own trash-prepare). Undefined when this build or host has no archive capability.
 */
export function createArchiveApi(host: ArchiveHost, bridge: ArchiveBridge | null | undefined = desktopArchiveBridge()): ArchiveApi | undefined {
  // Explicit null selects remote archive: it must never consult the local trash bridge.
  if (!host.archivedSessions || !host.archiveSession || bridge === undefined) return undefined;
  return {
    list: () => host.archivedSessions!(),
    setArchived: (sessionPath, archived, confirmed) => host.archiveSession!(sessionPath, archived, confirmed),
    ...(bridge && { trash: (sessionPath: string) => bridge.trash(sessionPath) }),
  };
}

const ERROR_KEYS: Record<string, MessageKey> = {
  session_busy: "archive.error.busy",
  session_not_found: "archive.error.notFound",
  invalid_session_path: "archive.error.invalidPath",
  desktop_only: "archive.error.desktopOnly",
  link_not_ready: "archive.error.offline",
  link_down: "archive.error.offline",
  relay_unavailable: "archive.error.offline",
  relay_read_only: "archive.error.desktopOnly",
  "relay unavailable": "archive.error.offline",
  "relay is read-only": "archive.error.desktopOnly",
  timeout: "archive.error.offline",
  trash_unavailable: "archive.error.trashUnavailable",
  trash_prepare_failed: "archive.error.trashUnavailable",
  session_path_mismatch: "archive.error.invalidPath",
  sessions_root_missing: "archive.error.notFound",
  not_a_session_file: "archive.error.invalidPath",
};

/** The localized text for an `ArchiveApi` rejection (`Error("session_busy")` from the mux, a preload code, or anything else). */
export function archiveErrorText(t: (key: MessageKey) => string, error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  const key = Object.hasOwn(ERROR_KEYS, code) ? ERROR_KEYS[code] : undefined;
  return key ? t(key) : code;
}

/** The archive view's two orders: when it was put away, or when its conversation last changed. */
export type ArchiveOrder = "archived" | "updated";

export function sortArchived(rows: readonly ArchivedSession[], order: ArchiveOrder): ArchivedSession[] {
  const stamp = order === "archived" ? (row: ArchivedSession) => row.archivedAt : (row: ArchivedSession) => row.updatedAt;
  return [...rows].sort((a, b) => stamp(b) - stamp(a) || a.title.localeCompare(b.title));
}

/** Free-text match on the title, workspace path, and session path (case-insensitive). */
export function matchesArchiveQuery(row: ArchivedSession, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [row.title, row.cwd, row.sessionPath].some((value) => value.toLocaleLowerCase().includes(needle));
}

/** Distinct workspaces in the archive, most recently archived first, with their item counts. */
export function archiveWorkspaces(rows: readonly ArchivedSession[]): { cwd: string; count: number; at: number }[] {
  const byCwd = new Map<string, { cwd: string; count: number; at: number }>();
  for (const row of rows) {
    const seen = byCwd.get(row.cwd);
    if (seen) {
      seen.count += 1;
      seen.at = Math.max(seen.at, row.archivedAt);
    } else byCwd.set(row.cwd, { cwd: row.cwd, count: 1, at: row.archivedAt });
  }
  return [...byCwd.values()].sort((a, b) => b.at - a.at || a.cwd.localeCompare(b.cwd));
}
