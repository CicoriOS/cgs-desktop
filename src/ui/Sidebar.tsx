import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { ChildStatus, ClientState, Workspace } from "../core/types";
import type { ReportTarget } from "../desktop/report";
import { AccountFooter } from "./AccountFooter";
import { desktop } from "./desktop";
import { WORKSPACE_DROP } from "./drop";
import { useActions, useClientState, useReadOnly } from "./client-context";
import { baseName, cx, plainTitle, relativeTime } from "./format";
import { ArchiveIcon, ChevronIcon, EditIcon, FolderIcon, FolderPlusIcon, DeviceIcon, IncognitoIcon, PinIcon } from "./icons";
import { Ring, type tabRing } from "./ring";
import { useT } from "../i18n";

// The desktop app has its own footer with the signed-in user; the browser build never downloads it.
const DesktopAccountFooter = import.meta.env.MODE === "connect" ? undefined : lazy(() => import("../desktop/AccountFooter"));
// ADR 0069's session menu is desktop-only; the PWA build has no such route at all.
const DesktopSessionMenu = import.meta.env.MODE === "connect" ? undefined : lazy(() => import("../desktop/ContextMenu").then((m) => ({ default: m.SessionContextMenu })));
const ReportIssueModal = import.meta.env.MODE === "connect" ? undefined : lazy(() => import("../desktop/ReportIssueModal").then((m) => ({ default: m.ReportIssueModal })));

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
export interface SidebarTabs extends Pick<ClientState, "account" | "providerQuotas"> {
  remote?: boolean;
  workspaces: readonly Workspace[];
  children: readonly ChildStatus[];
  liveSessions: ReadonlyMap<string, ReturnType<typeof tabRing>>;
  activeCwd: string;
  sessionFile?: string;
  title: string;
  /** Clicks leave the sidebar (mobile drawer closes). */
  onNavigate(): void;
  onNewTab(cwd?: string): void;
  onOpenWorkspace(cwd: string): void;
  onOpenSession(sessionPath: string, cwd: string): void;
  onAddWorkspace(): void;
  onIncognito?(): void;
  onOpenArchive?(): void;
  onPinWorkspace?(cwd: string, pinned: boolean): void;
  onRemoveWorkspace?(cwd: string): void;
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
  const workspaces = useClientState((s) => tabs?.workspaces ?? s.workspaces);
  const children = useClientState((s) => tabs?.children ?? s.children);
  const title = useClientState((s) => tabs?.title ?? s.title);
  const activeCwd = useClientState((s) => tabs?.activeCwd ?? s.activeCwd);
  const sessionFile = useClientState((s) => tabs ? tabs.sessionFile : s.sessionFile);
  const singleRun = useClientState((s) => tabs ? undefined : s.run);
  const singleLevel = useClientState((s) => tabs ? undefined : s.thinking.resolved);
  const account = useClientState((s) => tabs ? tabs.account : desktop ? s.account : undefined);
  const providerQuotas = useClientState((s) => tabs ? tabs.providerQuotas : desktop ? s.providerQuotas : undefined);
  const device = useClientState((s) => s.device);
  const [expanded, setExpanded] = useState(() => new Map<string, boolean>());
  const [workspaceOrder, setWorkspaceOrder] = useState(() => new Map<string, number>());
  const [menu, setMenu] = useState<{ cwd: string; pinned: boolean; x: number; y: number }>();
  const [sessionMenu, setSessionMenu] = useState<{ x: number; y: number; sessionId?: string; sessionPath: string; cwd: string; title: string }>();
  const [reportTarget, setReportTarget] = useState<ReportTarget>();
  /** The workspace the user last clicked: "New chat" starts there. Opening any conversation makes its own workspace the target again. */
  const [picked, setPicked] = useState<string>();
  useEffect(() => setPicked(undefined), [activeCwd]);
  const now = useNow(REFRESH_AGE_MS);
  const hasWorkspace = !!activeCwd || workspaces.length > 0;
  const byPath = useMemo(() => {
    const index = new Map<string, ChildStatus>();
    for (const child of children) {
      if (child.sessionPath && !child.incognito) index.set(child.sessionPath, child);
    }
    return index;
  }, [children]);

  // Keep the first-seen order for the window's lifetime; new workspaces append, and pinning only changes the display order.
  let order = workspaceOrder;
  for (const { cwd } of workspaces) {
    if (order.has(cwd)) continue;
    if (order === workspaceOrder) order = new Map(workspaceOrder);
    order.set(cwd, order.size);
  }
  if (order !== workspaceOrder) setWorkspaceOrder(order);
  const tree = useMemo(() => [...workspaces].sort((a, b) =>
    Number(b.pinnedAt !== undefined) - Number(a.pinnedAt !== undefined)
      || (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)
      || order.get(a.cwd)! - order.get(b.cwd)!
  ), [workspaces, order]);

  // Only listed workspaces and sessions create rows. Live state may open a folder once, but a user collapse overrides it.
  let openFolders = expanded;
  for (const { cwd, sessions } of tree) {
    if (openFolders.has(cwd)) continue;
    if (cwd !== activeCwd && !sessions.some(({ path }) => {
      const live = tabs?.liveSessions.get(path) ?? byPath.get(path);
      return live && (live.ring !== "idle" || live.unseen);
    })) continue;
    if (openFolders === expanded) openFolders = new Map(expanded);
    openFolders.set(cwd, true);
  }
  if (openFolders !== expanded) setExpanded(openFolders);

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
    <aside id="sidebar" data-drop={desktop && !tabs?.remote ? WORKSPACE_DROP : undefined}>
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
            {tabs.onOpenArchive && <button type="button" id="open-archive" className="pill" title={t("side.archive")} aria-label={t("side.archive")} onClick={() => (navigate(), tabs.onOpenArchive?.())}>
              <ArchiveIcon />
            </button>}
            {tabs.onIncognito && <button type="button" id="new-incognito" className="pill" title={t("side.incognito")} aria-label={t("side.incognito")} onClick={() => (navigate(), tabs.onIncognito?.())}>
              <IncognitoIcon />
            </button>}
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
          const aimed = !tabs && !readOnly && (target ?? activeCwd) === w.cwd;
          const open = openFolders.get(w.cwd) === true;
          return (
            <div key={w.cwd} className={cx("ws", open && "open", current && "current", aimed && "aimed")}>
              <div
                className="ws-head"
                title={w.cwd}
                onClick={() => {
                  if (tabs) {
                    navigate();
                    tabs.onOpenWorkspace(w.cwd);
                    return;
                  }
                  // A workspace with no conversation has nothing else to click: it starts one, so it never needs to be dropped in again.
                  if (!w.sessions.length) return navigate(), newChat(w.cwd);
                  setPicked(w.cwd);
                }}
                onContextMenu={desktop && !readOnly && (!tabs || (tabs.onPinWorkspace && tabs.onRemoveWorkspace)) ? (e) => { e.preventDefault(); setMenu({ cwd: w.cwd, pinned: w.pinnedAt !== undefined, x: e.clientX, y: e.clientY }); } : undefined}
              >
                <button
                  type="button"
                  className="ws-chev"
                  aria-label={t(open ? "side.collapse" : "side.expand")}
                  aria-expanded={open}
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpanded((x) => new Map(x).set(w.cwd, !open));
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
                      const local = tabs?.liveSessions.get(s.path);
                      const singleActive = active && !tabs;
                      const ring = local?.ring ?? (singleActive ? (singleRun?.streaming ? singleRun.state : "idle") : child?.ring ?? "idle");
                      const level = local?.level ?? (singleActive ? singleLevel : child?.level) ?? "high";
                      const spin = local?.spin ?? (singleActive && Boolean(singleRun?.pulse));
                      const unseen = !active && (local?.unseen ?? child?.unseen);
                      return (
                        <button
                          type="button"
                          key={s.path}
                          className={cx("sess", active && "active")}
                          title={plainTitle(s.title)}
                          aria-current={active ? "true" : undefined}
                          onClick={() => (navigate(), openSession(s.path, w.cwd))}
                          onContextMenu={desktop && DesktopSessionMenu && (tabs || desktop.report) ? (event) => {
                            event.preventDefault();
                            setSessionMenu({ x: event.clientX, y: event.clientY, sessionPath: s.path, sessionId: s.id || undefined, cwd: w.cwd, title: s.title });
                          } : undefined}
                        >
                          <span className="t">{plainTitle(active && title ? title : s.title)}</span>
                          {ring !== "idle" && <Ring small state={ring} level={level} spin={spin} />}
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
      {sessionMenu && DesktopSessionMenu && (
        <Suspense fallback={null}>
          <DesktopSessionMenu
            x={sessionMenu.x}
            y={sessionMenu.y}
            session={sessionMenu}
            onClose={() => setSessionMenu(undefined)}
            onOpenTab={() => {
              setSessionMenu(undefined);
              openSession(sessionMenu.sessionPath, sessionMenu.cwd);
            }}
            onOpenWindow={tabs?.onOpenWindow ? () => {
              setSessionMenu(undefined);
              tabs.onOpenWindow!(sessionMenu.sessionPath, sessionMenu.cwd);
            } : undefined}
            onCopyPath={() => {
              setSessionMenu(undefined);
              void navigator.clipboard?.writeText(sessionMenu.sessionPath).catch(() => {});
            }}
            onReportIssue={!tabs?.remote && desktop?.report ? () => {
              setReportTarget({ sessionPath: sessionMenu.sessionPath, sessionId: sessionMenu.sessionId });
              setSessionMenu(undefined);
            } : undefined}
            onArchive={tabs?.onArchiveSession ? () => {
              setSessionMenu(undefined);
              tabs.onArchiveSession!(sessionMenu.sessionPath, sessionMenu.cwd, sessionMenu.title);
            } : undefined}
            onTrash={tabs?.onTrashSession ? () => {
              setSessionMenu(undefined);
              tabs.onTrashSession!(sessionMenu.sessionPath, sessionMenu.cwd, sessionMenu.title);
            } : undefined}
          />
        </Suspense>
      )}
      {reportTarget && desktop?.report && ReportIssueModal && (
        <Suspense fallback={null}>
          <ReportIssueModal report={desktop.report} target={reportTarget} onClose={() => setReportTarget(undefined)} />
        </Suspense>
      )}
      {menu && (
        <WorkspaceMenu
          {...menu}
          onClose={() => setMenu(undefined)}
          onPin={(pinned) => (tabs ? tabs.onPinWorkspace?.(menu.cwd, pinned) : void actions.pinWorkspace(menu.cwd, pinned))}
          onRemove={() => (tabs ? tabs.onRemoveWorkspace?.(menu.cwd) : void actions.removeWorkspace(menu.cwd))}
        />
      )}
      {desktop && DesktopAccountFooter ? (
        <Suspense fallback={null}>
          <DesktopAccountFooter now={now} onOpenSettings={onOpenSettings} account={account} providerQuotas={providerQuotas} />
        </Suspense>
      ) : (
        <AccountFooter now={now} />
      )}
      {desktop && <div className="drop-hint">{t("side.dropHint")}</div>}
    </aside>
  );
}
