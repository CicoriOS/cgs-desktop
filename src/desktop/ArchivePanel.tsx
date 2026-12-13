// The archived-chat browser (ADR 0069 §2.3): keyword search, workspace filter, archive-time or update-time order, and
// open/restore/trash per row. Trashing is the two-stage `TrashSessionDialog`; this panel never writes files itself.
import { useEffect, useState } from "react";
import { useT } from "../i18n";
import { baseName, plainTitle, relativeTime } from "../ui/format";
import { archiveErrorText, archiveWorkspaces, matchesArchiveQuery, sortArchived, type ArchiveApi, type ArchiveChange, type ArchiveOrder, type ArchivedSession } from "./archive";
import { TrashSessionDialog } from "./TrashDialog";
import "./archive.css";

export interface ArchivePanelProps {
  api: ArchiveApi;
  onClose: () => void;
  /** Open the archived chat in a tab; the app decides whether the archive view stays open. */
  onOpenSession: (sessionPath: string, cwd: string) => void;
  /** A row left the archive (restored or trashed): refresh the sidebar and close any tab using it. */
  onSessionsChanged?: (change: ArchiveChange) => void;
  /** Session paths currently open in tabs, marked in the list. */
  openPaths?: readonly string[];
}

export function ArchivePanel({ api, onClose, onOpenSession, onSessionsChanged, openPaths }: ArchivePanelProps) {
  const t = useT();
  const [rows, setRows] = useState<readonly ArchivedSession[]>();
  const [loading, setLoading] = useState(true);
  const [loadFailure, setLoadFailure] = useState<unknown>();
  const [actionError, setActionError] = useState<string>();
  const [query, setQuery] = useState("");
  const [workspace, setWorkspace] = useState("all");
  const [order, setOrder] = useState<ArchiveOrder>("archived");
  const [busyPath, setBusyPath] = useState<string>();
  const [trashRow, setTrashRow] = useState<ArchivedSession>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setLoadFailure(undefined);
    api.list().then(
      (next) => {
        if (!live) return;
        setRows(next);
        setLoading(false);
      },
      (failure) => {
        if (!live) return;
        setLoadFailure(failure);
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [api, attempt]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || trashRow) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose, trashRow]);

  const all = rows ?? [];
  const spaces = archiveWorkspaces(all);
  const activeWorkspace = workspace === "all" || spaces.some((entry) => entry.cwd === workspace) ? workspace : "all";
  const visible = sortArchived(
    all.filter((row) => (activeWorkspace === "all" || row.cwd === activeWorkspace) && matchesArchiveQuery(row, query)),
    order,
  );
  // The sort already orders rows; grouping in first-seen order puts the workspace with the newest row on top and keeps
  // every row inside its group sorted the same way.
  const groups: { cwd: string; rows: ArchivedSession[] }[] = [];
  for (const row of visible) {
    const last = groups.at(-1);
    if (last?.cwd === row.cwd) last.rows.push(row);
    else {
      const seen = groups.find((group) => group.cwd === row.cwd);
      if (seen) seen.rows.push(row);
      else groups.push({ cwd: row.cwd, rows: [row] });
    }
  }
  const open = new Set(openPaths ?? []);
  const now = Date.now();

  const restore = async (row: ArchivedSession) => {
    setBusyPath(row.sessionPath);
    setActionError(undefined);
    try {
      await api.setArchived(row.sessionPath, false);
      setRows((current) => current?.filter((item) => item.sessionPath !== row.sessionPath));
      onSessionsChanged?.({ kind: "restore", sessionPath: row.sessionPath, cwd: row.cwd });
    } catch (failure) {
      setActionError(archiveErrorText(t, failure));
    } finally {
      setBusyPath(undefined);
    }
  };

  return (
    <>
      <div
        className="archive-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <section className="archive-panel" role="dialog" aria-modal="true" aria-labelledby="archive-title">
          <header className="archive-head">
            <div className="archive-heading">
              <h1 id="archive-title">{t("archive.title")}</h1>
              <p>{t("archive.subtitle", { n: all.length })}</p>
            </div>
            <button type="button" className="archive-close" aria-label={t("archive.close")} title={t("archive.close")} onClick={onClose}>
              ×
            </button>
          </header>

          <div className="archive-tools">
            <input
              className="archive-search"
              type="search"
              autoFocus
              placeholder={t("archive.search")}
              aria-label={t("archive.search")}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              onInput={(event) => setQuery(event.currentTarget.value)}
            />
            <div className="archive-filters" role="tablist" aria-label={t("archive.all")}>
              <button type="button" role="tab" aria-selected={activeWorkspace === "all"} className={activeWorkspace === "all" ? "on" : undefined} onClick={() => setWorkspace("all")}>
                {t("archive.all")}
              </button>
              {spaces.map((entry) => (
                <button
                  type="button"
                  role="tab"
                  key={entry.cwd}
                  title={entry.cwd}
                  aria-selected={activeWorkspace === entry.cwd}
                  className={activeWorkspace === entry.cwd ? "on" : undefined}
                  onClick={() => setWorkspace(entry.cwd)}
                >
                  {baseName(entry.cwd)}
                  <small>{entry.count}</small>
                </button>
              ))}
            </div>
            <div className="archive-orders">
              <button type="button" aria-pressed={order === "archived"} className={order === "archived" ? "on" : undefined} onClick={() => setOrder("archived")}>
                {t("archive.order.archived")}
              </button>
              <button type="button" aria-pressed={order === "updated"} className={order === "updated" ? "on" : undefined} onClick={() => setOrder("updated")}>
                {t("archive.order.updated")}
              </button>
            </div>
          </div>

          {actionError && <div className="archive-error" role="alert">{actionError}</div>}

          <div className="archive-body">
            {loading ? (
              <p className="archive-note">{t("archive.loading")}</p>
            ) : loadFailure ? (
              <div className="archive-failed" role="alert">
                <p>{t("archive.failed")}</p>
                <p className="archive-code">{archiveErrorText(t, loadFailure)}</p>
                <button type="button" onClick={() => setAttempt((n) => n + 1)}>{t("archive.retry")}</button>
              </div>
            ) : !all.length ? (
              <p className="archive-note">{t("archive.empty")}</p>
            ) : !visible.length ? (
              <p className="archive-note">{t("archive.noMatch")}</p>
            ) : (
              groups.map((group) => (
                <div className="archive-ws" key={group.cwd}>
                  <div className="archive-ws-head" title={group.cwd}>
                    <span>{baseName(group.cwd)}</span>
                    <small>{group.rows.length}</small>
                  </div>
                  {group.rows.map((row) => (
                    <div className="archive-row" key={row.sessionPath} data-path={row.sessionPath}>
                      <button type="button" className="archive-main" title={row.sessionPath} onClick={() => onOpenSession(row.sessionPath, row.cwd)}>
                        <span className="archive-row-title">
                          {plainTitle(row.title) || baseName(row.cwd)}
                          {open.has(row.sessionPath) && <span className="archive-open-badge">{t("archive.openBadge")}</span>}
                        </span>
                        <span className="archive-meta">
                          <span>{baseName(row.cwd)}</span>
                          <span>{t("archive.updatedAt", { time: relativeTime(row.updatedAt, now) })}</span>
                          <span>{t("archive.archivedAt", { time: relativeTime(row.archivedAt, now) })}</span>
                        </span>
                      </button>
                      <div className="archive-actions">
                        <button type="button" className="archive-open" onClick={() => onOpenSession(row.sessionPath, row.cwd)}>
                          {t("archive.openTab")}
                        </button>
                        <button type="button" className="archive-restore" disabled={busyPath === row.sessionPath} onClick={() => void restore(row)}>
                          {t(busyPath === row.sessionPath ? "archive.restoring" : "archive.restore")}
                        </button>
                        {api.trash && <button type="button" className="archive-trash" onClick={() => setTrashRow(row)}>
                          {t("archive.trash")}
                        </button>}
                      </div>
                    </div>
                  ))}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
      {trashRow && api.trash && (
        <TrashSessionDialog
          request={{ sessionPath: trashRow.sessionPath, cwd: trashRow.cwd, title: trashRow.title, active: open.has(trashRow.sessionPath) }}
          onConfirm={(sessionPath) => api.trash!(sessionPath).then(() => {})}
          onCancel={() => setTrashRow(undefined)}
          onTrashed={(sessionPath) => {
            const cwd = trashRow.cwd;
            setRows((current) => current?.filter((item) => item.sessionPath !== sessionPath));
            setTrashRow(undefined);
            onSessionsChanged?.({ kind: "trash", sessionPath, cwd });
          }}
        />
      )}
    </>
  );
}
