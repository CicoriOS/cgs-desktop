import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { ChildStatus, ClientState, ThinkingLevel, Workspace } from "../core/types";
import { AccountFooter } from "./AccountFooter";
import { desktop } from "./desktop";
import { WORKSPACE_DROP } from "./drop";
import { useActions, useClientState, useReadOnly } from "./client-context";
import { baseName, cx, plainTitle, relativeTime } from "./format";
import { ArchiveIcon, ChevronIcon, EditIcon, FolderIcon, FolderPlusIcon, DeviceIcon, IncognitoIcon, PinIcon } from "./icons";
import { Ring } from "./ring";
import { useT } from "../i18n";

// The desktop app has its own footer with the signed-in user; the browser build never downloads it.
const DesktopAccountFooter = import.meta.env.MODE === "connect" ? undefined : lazy(() => import("../desktop/AccountFooter"));
// ADR 0069's session menu is desktop-only; the PWA build has no such route at all.
const DesktopSessionMenu = import.meta.env.MODE === "connect" ? undefined : lazy(() => import("../desktop/ContextMenu").then((m) => ({ default: m.SessionContextMenu })));

const REFRESH_AGE_MS = 30_000;

function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/**
 * Desktop tab mode (ADR 0066 §3): the sidebar reads the window's shared runtime picture and its clicks open or focus
 * tabs instead of replacing the conversation on screen. Absent in the PWA, which keeps its single-conversation sidebar.
 */
export interface SidebarTabs {
  workspaces: readonly Workspace[];
  children: readonly ChildStatus[];
  workspacesLoaded: boolean;
  activeCwd: string;
  sessionFile?: string;
  title: string;
  run: ClientState["run"];
  level: ThinkingLevel;
  /** Clicks leave the sidebar (mobile drawer closes). */
  onNavigate(): void;
  onNewTab(cwd?: string): void;
  onOpenSession(sessionPath: string, cwd: string): void;
  onAddWorkspace(): void;
  onIncognito(): void;
  onOpenArchive(): void;
  onPinWorkspace(cwd: string, pinned: boolean): void;
  onRemoveWorkspace(cwd: string): void;
  /** ADR 0069 session menu (desktop only): the same conversation in its own window, or into the archive. */
  onOpenWindow?(sessionPath: string, cwd: string): void;
  onArchiveSession?(sessionPath: string, cwd: string, title: string): void;
  onTrashSession?(sessionPath: string, cwd: string, title: string): void;
}

/**
 * Right-click menu of a workspace row (CGS Desktop only). Removing is not deleting: the conversations stay on disk and are
 * back when the directory is added again, and the menu says so, so nobody hesitates.
 */
function WorkspaceMenu({ pinned, x, y, onClose, onPin, onRemove }: { cwd: string; pinned: boolean; x: number; y: number; onClose: () => void; onPin: (pinned: boolean) => void; onRemove: () => void }) {
  const t = useT();
  useEffect(() => {
    const close = () => onClose();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    document.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      document.removeEventListener("keydown", key);
    };
  }, [onClose]);
  return createPortal(
    <div id="ws-menu" role="menu" style={{ left: Math.min(x, innerWidth - 232), top: Math.min(y, innerHeight - 124) }} onMouseDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
      <button type="button" role="menuitem" autoFocus onClick={() => (onClose(), onPin(!pinned))}>
        <span>{t(pinned ? "side.unpinWorkspace" : "side.pinWorkspace")}</span>
      </button>
      <button type="button" role="menuitem" onClick={() => (onClose(), onRemove())}>
        <span>{t("side.removeWorkspace")}</span>
        <small>{t("side.removeWorkspace.d")}</small>
      </button>
    </div>,
    document.body,
  );
}

/** `onNavigate` runs after a pick that leaves the sidebar (a session, a new chat): the mobile drawer closes then. */
export function Sidebar({ onAddWorkspace, onNavigate, onOpenSettings, tabs }: { onAddWorkspace: () => void; onNavigate: () => void; onOpenSettings: () => void; tabs?: SidebarTabs }) {
  const t = useT();
  const actions = useActions();
  const readOnly = useReadOnly();
  const connection = useClientState((s) => s.connection);
  const status = readOnly ? "readonly" : connection;
  const singleWorkspaces = useClientState((s) => s.workspaces);
  const singleChildren = useClientState((s) => s.children);
  const singleTitle = useClientState((s) => s.title);
  const singleActiveCwd = useClientState((s) => s.activeCwd);
  const singleSessionFile = useClientState((s) => s.sessionFile);
  const singleRun = useClientState((s) => s.run);
  const singleLevel = useClientState((s) => s.thinking.resolved);
  const device = useClientState((s) => s.device);
  const workspaces = tabs?.workspaces ?? singleWorkspaces;
  const children = tabs?.children ?? singleChildren;
  const title = tabs?.title ?? singleTitle;
  const activeCwd = tabs?.activeCwd ?? singleActiveCwd;
  const sessionFile = tabs?.sessionFile ?? singleSessionFile;
  const run = tabs?.run ?? singleRun;
  const level = tabs?.level ?? singleLevel;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<{ cwd: string; pinned: boolean; x: number; y: number }>();
  const [sessionMenu, setSessionMenu] = useState<{ x: number; y: number; sessionPath: string; cwd: string; title: string }>();
  /** The workspace the user last clicked: "New chat" starts there. Opening any conversation makes its own workspace the target again. */
  const [picked, setPicked] = useState<string>();
  useEffect(() => setPicked(undefined), [activeCwd]);
  const now = useNow(REFRESH_AGE_MS);
  const hasWorkspace = !!activeCwd || workspaces.length > 0;
  const byPath = useMemo(() => new Map(children.filter((c) => c.sessionPath).map((c) => [c.sessionPath!, c])), [children]);
  const tree = useMemo(() => {
    // omp only writes a new session file once it has something to save. Show live sessions even before then.
    const pending = children.flatMap((c) => c.sessionPath && c.title ? [{ cwd: c.cwd, path: c.sessionPath, id: c.id, title: c.title, updatedAt: c.updatedAt }] : []);
    if (activeCwd && sessionFile && title) pending.push({ cwd: activeCwd, path: sessionFile, id: sessionFile, title, updatedAt: now });
    const byCwd = new Map(workspaces.map((w) => [w.cwd, [...w.sessions]]));
    const pins = new Map(workspaces.flatMap((w) => (w.pinnedAt === undefined ? [] : [[w.cwd, w.pinnedAt] as const])));
    if (activeCwd && !byCwd.has(activeCwd)) byCwd.set(activeCwd, []);
    for (const { cwd, ...row } of pending) {
      // A workspace taken off the list does not come back through a conversation that is still winding down.
      if (!byCwd.has(cwd)) continue;
      const rows = byCwd.get(cwd) ?? [];
      if (!rows.some((r) => r.path === row.path)) rows.unshift(row);
      byCwd.set(cwd, rows);
    }
    // The device orders them already; a workspace that only appeared through the open conversation joins unpinned, at the end of the list.
    return [...byCwd].map(([cwd, sessions]) => ({ cwd, sessions, pinnedAt: pins.get(cwd) })).sort((a, b) => (b.pinnedAt !== undefined ? 1 : 0) - (a.pinnedAt !== undefined ? 1 : 0) || (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
  }, [workspaces, children, activeCwd, sessionFile, title, now]);

  const target = tree.some((w) => w.cwd === picked) ? picked : undefined;
  const navigate = tabs?.onNavigate ?? onNavigate;
  const openSession = (path: string, cwd: string) => {
    if (tabs) tabs.onOpenSession(path, cwd);
    else void actions.openSession(path, cwd);
  };
  const newChat = (cwd?: string) => {
    if (tabs) tabs.onNewTab(cwd);
    else void actions.newSession(cwd);
  };

  return (
    <aside id="sidebar" data-drop={desktop ? WORKSPACE_DROP : undefined}>
      <div className="brand">
        <img src={`${import.meta.env.BASE_URL}cgs-logo.svg`} alt="" width={30} height={30} />
        <span>{desktop ? "CGS Desktop" : t("app.title")}</span>
      </div>
      {!readOnly && (
      <div className={cx("side-top", tabs && "triad")}>
        {tabs ? (
          <>
            <button type="button" id="new-ws" className="pill primary" title={t("side.addWorkspace")} onClick={() => (navigate(), tabs.onAddWorkspace())}>
              <FolderPlusIcon />
              <span>{t("side.addWorkspace")}</span>
            </button>
            <button type="button" id="open-archive" className="pill" title={t("side.archive")} aria-label={t("side.archive")} onClick={() => (navigate(), tabs.onOpenArchive())}>
              <ArchiveIcon />
            </button>
            <button type="button" id="new-incognito" className="pill" title={t("side.incognito")} aria-label={t("side.incognito")} onClick={() => (navigate(), tabs.onIncognito())}>
              <IncognitoIcon />
            </button>
          </>
        ) : hasWorkspace ? (
          <>
            <button type="button" id="new-chat" className="pill primary" title={t("side.newChat")} onClick={() => (navigate(), newChat(target))}>
              <EditIcon />
              <span>{t("side.newChat")}</span>
            </button>
            <button type="button" id="new-ws" className="pill" title={t("side.addWorkspace")} aria-label={t("side.addWorkspace")} onClick={() => (navigate(), onAddWorkspace())}>
              <FolderPlusIcon />
            </button>
          </>
        ) : (
          <button type="button" id="new-ws" className="pill primary" onClick={() => (navigate(), onAddWorkspace())}>
            <FolderPlusIcon />
            <span>{t("side.addWorkspace")}</span>
          </button>
        )}
      </div>
      )}
      <nav id="tree">
        {tree.map((w) => {
          const current = w.cwd === activeCwd;
          const aimed = (target ?? activeCwd) === w.cwd;
          const open = expanded[w.cwd] ?? (current || w.sessions.some((s) => {
            const c = byPath.get(s.path);
            return c && (c.ring !== "idle" || c.unseen);
          }));
          return (
            <div key={w.cwd} className={cx("ws", open && "open", current && "current", aimed && "aimed")}>
              <div
                className="ws-head"
                title={w.cwd}
                onClick={() => {
                  if (tabs) {
                    // ADR 0066 §3.2: the row body opens a blank conversation in this workspace; only the arrow expands.
                    navigate();
                    tabs.onNewTab(w.cwd);
                    return;
                  }
                  setExpanded((x) => ({ ...x, [w.cwd]: !open }));
                  // A workspace with no conversation has nothing else to click: it starts one, so it never needs to be dropped in again.
                  if (!w.sessions.length) return navigate(), newChat(w.cwd);
                  setPicked(w.cwd);
                }}
                onContextMenu={desktop && !readOnly ? (e) => { e.preventDefault(); setMenu({ cwd: w.cwd, pinned: w.pinnedAt !== undefined, x: e.clientX, y: e.clientY }); } : undefined}
              >
                <button
                  type="button"
                  className="ws-chev"
                  aria-label={t(open ? "side.collapse" : "side.expand")}
                  aria-expanded={open}
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpanded((x) => ({ ...x, [w.cwd]: !open }));
                  }}
                >
                  <ChevronIcon />
                </button>
                <FolderIcon />
                <span className="name">{baseName(w.cwd)}</span>
                {w.pinnedAt !== undefined && <span className="pin" role="img" title={t("side.pinned")} aria-label={t("side.pinned")}><PinIcon /></span>}
              </div>
              {open && (
                <div className="ws-sessions">
                  {w.sessions.length ? (
                    w.sessions.map((s) => {
                      const active = s.path === sessionFile;
                      const child = byPath.get(s.path);
                      const ring = active ? (run.streaming ? (run.state === "think" ? "think" : "work") : "idle") : child?.ring ?? "idle";
                      const unseen = !active && child?.unseen;
                      return (
                        <button
                          type="button"
                          key={s.path}
                          className={cx("sess", active && "active")}
                          title={plainTitle(s.title)}
                          aria-current={active ? "true" : undefined}
                          onClick={() => (navigate(), openSession(s.path, w.cwd))}
                          onContextMenu={tabs && desktop ? (event) => {
                            event.preventDefault();
                            setSessionMenu({ x: event.clientX, y: event.clientY, sessionPath: s.path, cwd: w.cwd, title: s.title });
                          } : undefined}
                        >
                          <span className="t">{plainTitle(active && title ? title : s.title)}</span>
                          {ring !== "idle" && <Ring small state={ring} level={active ? level : child?.level ?? "high"} />}
                          {unseen && <span className="unseen" role="img" title={t("side.unseen")} aria-label={t("side.unseen")} />}
                          {/* Another client controls it; our own control needs no mark (ADR 0047). */}
                          {child?.controller && !child.controller.mine && <span className="ctrl" role="img" title={t("control.sideBadge", { name: child.controller.name })} aria-label={t("control.sideBadge", { name: child.controller.name })} />}
                          {ring === "idle" && !unseen && <span className="age">{relativeTime(s.updatedAt, now)}</span>}
                        </button>
                      );
                    })
                  ) : (
                    <div className="ws-empty">{t("side.noChats")}</div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </nav>
      {!desktop && device && (
        <div id="device" title={t("side.device", { name: device })}>
          <DeviceIcon />
          <span>{device}</span>
          <span className="dev-status" data-status={status} role="status">
            <i aria-hidden="true" />
            {t(`side.status.${status}`)}
          </span>
        </div>
      )}
      {sessionMenu && tabs && DesktopSessionMenu && (
        <Suspense fallback={null}>
          <DesktopSessionMenu
            x={sessionMenu.x}
            y={sessionMenu.y}
            session={sessionMenu}
            onClose={() => setSessionMenu(undefined)}
            onOpenTab={() => {
              setSessionMenu(undefined);
              tabs.onOpenSession(sessionMenu.sessionPath, sessionMenu.cwd);
            }}
            onOpenWindow={tabs.onOpenWindow ? () => {
              setSessionMenu(undefined);
              tabs.onOpenWindow!(sessionMenu.sessionPath, sessionMenu.cwd);
            } : undefined}
            onCopyPath={() => {
              setSessionMenu(undefined);
              void navigator.clipboard?.writeText(sessionMenu.sessionPath).catch(() => {});
            }}
            onArchive={tabs.onArchiveSession ? () => {
              setSessionMenu(undefined);
              tabs.onArchiveSession!(sessionMenu.sessionPath, sessionMenu.cwd, sessionMenu.title);
            } : undefined}
            onTrash={tabs.onTrashSession ? () => {
              setSessionMenu(undefined);
              tabs.onTrashSession!(sessionMenu.sessionPath, sessionMenu.cwd, sessionMenu.title);
            } : undefined}
          />
        </Suspense>
      )}
      {menu && (
        <WorkspaceMenu
          {...menu}
          onClose={() => setMenu(undefined)}
          onPin={(pinned) => (tabs ? tabs.onPinWorkspace(menu.cwd, pinned) : void actions.pinWorkspace(menu.cwd, pinned))}
          onRemove={() => (tabs ? tabs.onRemoveWorkspace(menu.cwd) : void actions.removeWorkspace(menu.cwd))}
        />
      )}
      {desktop && DesktopAccountFooter ? (
        <Suspense fallback={null}>
          <DesktopAccountFooter now={now} onOpenSettings={onOpenSettings} />
        </Suspense>
      ) : (
        <AccountFooter now={now} />
      )}
      {desktop && <div className="drop-hint">{t("side.dropHint")}</div>}
    </aside>
  );
}
