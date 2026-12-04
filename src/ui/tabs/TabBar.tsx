// The desktop window's tab strip (ADR 0066 §3.4, §5): labels with live status, reorder by drag, tear-off when dragged
// out of the strip, and a merge preview when another window's drag is over this strip. The main process resolves which
// window the pointer is in; everything visual and all tab state stays here.
import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { plainTitle } from "../format";
import { ChatBubbleIcon, CloseIcon, GaugeIcon, IncognitoIcon, PlusIcon, SidebarLeftIcon, SidebarRightIcon } from "../icons";
import { FEATURES } from "../features";
import { Ring } from "../ring";
import { WindowControls } from "../WindowControls";
import { useT } from "../../i18n";
import { TabContextMenu } from "../../desktop/ContextMenu";
import type { DesktopTabs } from "../../desktop/protocol";
import type { AppRuntime, TabSession } from "./runtime";

const DRAG_START_PX = 6;
const DRAG_MOVE_MS = 40;

/**
 * The insertion index for a screen position, for a tab transferred from another window. The main process sends the
 * pointer's screen x; each label's screen centre comes from its client rect plus this window's screen origin (frameless).
 */
export function tabInsertIndex(screenX: number, count: number): number {
  const originX = window.screenX;
  let index = 0;
  const labels = document.querySelectorAll<HTMLElement>("[data-tab-id]");
  for (const label of labels) {
    const rect = label.getBoundingClientRect();
    if (screenX >= originX + rect.left + rect.width / 2) index++;
  }
  return Math.min(index, count);
}

/** The same for a client x inside this window; the dragged label itself does not count. */
function localInsertIndex(clientX: number, skipId: string): number {
  let index = 0;
  for (const label of document.querySelectorAll<HTMLElement>("[data-tab-id]")) {
    if (label.dataset.tabId === skipId) continue;
    const rect = label.getBoundingClientRect();
    if (clientX >= rect.left + rect.width / 2) index++;
  }
  return index;
}

function TabLabel({ tab, active, renaming, onActivate, onClose, onStartRename, onEndRename, onContextMenu, onPointerDown, onPointerMove, onPointerUp, onPointerCancel }: {
  tab: TabSession;
  active: boolean;
  renaming: boolean;
  onActivate: () => void;
  onClose: () => void;
  onStartRename: () => void;
  onEndRename: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
  onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => void;
}) {
  const t = useT();
  const state = useSyncExternalStore(tab.client.subscribe, () => tab.client.getState());
  const rawTitle = plainTitle(state.title);
  const title = rawTitle || t(tab.incognito ? "tab.incognito" : "tab.untitled");
  const ring = state.run.streaming ? state.run.state : "idle";
  // The status slot only takes width when it has something to show: an idle, already-read tab lets its title start at the left edge.
  const status = tab.incognito
    ? <IncognitoIcon />
    : ring !== "idle"
      ? <Ring small state={ring} level={state.thinking.resolved} />
      : tab.unseen
        ? <span className="tab-dot" data-unseen />
        : null;
  const [draft, setDraft] = useState(rawTitle);
  useEffect(() => {
    if (renaming) setDraft(rawTitle);
  }, [renaming, rawTitle]);
  const finish = (save: boolean) => {
    const name = draft.trim();
    onEndRename();
    if (save && name && name !== rawTitle) void tab.client.actions.renameSession(name);
  };
  return (
    <div
      className="tab"
      data-tab-id={tab.id}
      data-active={active || undefined}
      role="tab"
      aria-selected={active}
      title={title}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onClick={(event) => {
        if (event.detail === 0) onActivate(); // keyboard activation; a pointer click activates on pointerup
      }}
      onDoubleClick={(event) => {
        if (!active || tab.incognito || !rawTitle || (event.target as Element).closest(".tab-x, .tab-title-edit")) return;
        onStartRename();
      }}
      onContextMenu={onContextMenu}
    >
      {status && <span className="tab-status">{status}</span>}
      {renaming ? (
        <input
          className="tab-title-edit"
          autoFocus
          maxLength={120}
          value={draft}
          onFocus={(event) => event.currentTarget.select()}
          onPointerDown={(event) => event.stopPropagation()}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={() => finish(true)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) finish(true);
            else if (event.key === "Escape") finish(false);
          }}
        />
      ) : (
        <span className="tab-title">{title}</span>
      )}
      <button
        type="button"
        className="tab-x"
        title={t("tab.close")}
        aria-label={t("tab.close")}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
      >
        <CloseIcon />
      </button>
    </div>
  );
}

export function TabBar({
  runtime,
  previewScreenX,
  inSession,
  firstRun,
  onToggleSide,
  onToggleRight,
  onToggleBtw,
  onToggleStats,
  onNewTab,
  onRequestClose,
  onCloseOthers,
  onCloseRight,
  onArchiveTab,
}: {
  runtime: AppRuntime;
  /** A drag from another window is over this strip; screen x of the pointer. */
  previewScreenX?: number;
  inSession: boolean;
  firstRun: boolean;
  onToggleSide: () => void;
  onToggleRight: () => void;
  onToggleBtw: () => void;
  onToggleStats: () => void;
  onNewTab: () => void;
  onRequestClose: (tab: TabSession) => void;
  onCloseOthers: (tab: TabSession) => void;
  onCloseRight: (tab: TabSession) => void;
  onArchiveTab?: (tab: TabSession) => void;
}) {
  const t = useT();
  useSyncExternalStore(runtime.subscribe, () => runtime.version);
  const bar = useRef<HTMLElement>(null);
  const drag = useRef<{ id: string; pointerId: number; startX: number; startY: number; offsetX: number; started: boolean; tearing: boolean; screenX: number; screenY: number; sentAt: number } | undefined>(undefined);
  const [ghost, setGhost] = useState<{ id: string; title: string; x: number; y: number; offsetX: number; tearing: boolean }>();
  const [insertAt, setInsertAt] = useState<number>();
  const [menu, setMenu] = useState<{ tab: TabSession; x: number; y: number }>();
  const [renamingId, setRenamingId] = useState<string>();
  useEffect(() => {
    if (!ghost) return;
    const cancel = () => {
      drag.current = undefined;
      setGhost(undefined);
      setInsertAt(undefined);
    };
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  }, [ghost]);

  const begin = (event: React.PointerEvent<HTMLDivElement>, tab: TabSession) => {
    if (event.button !== 0 || (event.target as Element).closest(".tab-x")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const rect = event.currentTarget.getBoundingClientRect();
    drag.current = {
      id: tab.id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      started: false,
      tearing: false,
      screenX: event.screenX,
      screenY: event.screenY,
      sentAt: 0,
    };
  };

  const move = (event: React.PointerEvent<HTMLDivElement>, tab: TabSession) => {
    const d = drag.current;
    if (!d || d.id !== tab.id || d.pointerId !== event.pointerId) return;
    if (!d.started) {
      if (Math.hypot(event.clientX - d.startX, event.clientY - d.startY) < DRAG_START_PX) return;
      d.started = true;
    }
    const rect = bar.current?.getBoundingClientRect();
    const inStrip = !!rect && event.clientX >= rect.left - 10 && event.clientX <= rect.right + 10 && event.clientY >= rect.top - 10 && event.clientY <= rect.bottom + 10;
    d.tearing = !inStrip;
    d.screenX = event.screenX;
    d.screenY = event.screenY;
    setGhost({ id: tab.id, title: plainTitle(tab.state.title) || t(tab.incognito ? "tab.incognito" : "tab.untitled"), x: event.clientX, y: event.clientY, offsetX: d.offsetX, tearing: d.tearing });
    if (inStrip) {
      setInsertAt(localInsertIndex(event.clientX, tab.id));
      return;
    }
    setInsertAt(undefined);
    // The main process follows the pointer to another window's tab strip; 25 fps is enough for an insertion preview.
    const now = performance.now();
    if (!tab.incognito && desktopTabs() && now - d.sentAt >= DRAG_MOVE_MS) {
      d.sentAt = now;
      desktopTabs()?.dragMove({ x: event.screenX, y: event.screenY });
    }
  };

  const end = (event: React.PointerEvent<HTMLDivElement>, tab: TabSession) => {
    const d = drag.current;
    drag.current = undefined;
    setGhost(undefined);
    setInsertAt(undefined);
    if (!d || d.id !== tab.id) return;
    if (!d.started) {
      runtime.activate(tab.id);
      return;
    }
    const point = { x: event.screenX || d.screenX, y: event.screenY || d.screenY };
    const rect = bar.current?.getBoundingClientRect();
    const insideOwnStrip = !!rect && event.clientX >= rect.left - 10 && event.clientX <= rect.right + 10 && event.clientY >= rect.top - 10 && event.clientY <= rect.bottom + 10;
    if (!d.tearing || insideOwnStrip) {
      if (insideOwnStrip) runtime.moveTab(tab.id, localInsertIndex(event.clientX, tab.id));
      return;
    }
    // An incognito tab has no file to reopen in another window: its process would die with this stream.
    if (tab.incognito) return;
    const api = desktopTabs();
    if (!api) return;
    const payload = tab.payload();
    const result = api.drop(payload, point).catch(() => undefined);
    void result.then((outcome) => {
      if (!outcome) return;
      if (outcome.tearOff) runtime.detachTab(tab.id);
      else if (outcome.token) {
        // The source stream closes first, so the destination becomes the controller without a ControlLock flash (ADR 0047).
        const token = outcome.token;
        runtime.detachTab(tab.id);
        window.setTimeout(() => api.commit(token), 120);
      }
    });
  };

  const split = (tab: TabSession) => {
    const api = desktopTabs();
    if (!api || tab.incognito) return;
    void api.tearOff(tab.payload()).then((created) => {
      if (created) runtime.detachTab(tab.id);
    });
  };

  const externalIndex = previewScreenX === undefined ? undefined : tabInsertIndex(previewScreenX, runtime.tabs.length);
  const shownIndex = insertAt ?? externalIndex;
  const tabs = runtime.tabs;
  return (
    <header id="topbar" className="tab-bar" ref={bar}>
      {!firstRun && (
        <button type="button" className="icon" title={t("side.toggle")} aria-label={t("side.toggle")} onClick={onToggleSide}>
          <SidebarLeftIcon />
        </button>
      )}
      <div className="tab-strip" role="tablist" aria-label={t("tab.new")}>
        <div className="tab-list">
          {tabs.map((tab, index) => (
            <Fragment key={tab.id}>
              {shownIndex === index && <span className="tab-insert" aria-hidden="true" />}
              <TabLabel
                tab={tab}
                active={tab.id === runtime.activeId}
                renaming={renamingId === tab.id}
                onActivate={() => runtime.activate(tab.id)}
                onClose={() => onRequestClose(tab)}
                onStartRename={() => setRenamingId(tab.id)}
                onEndRename={() => setRenamingId((current) => (current === tab.id ? undefined : current))}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({ tab, x: event.clientX, y: event.clientY });
                }}
                onPointerDown={(event) => begin(event, tab)}
                onPointerMove={(event) => move(event, tab)}
                onPointerUp={(event) => end(event, tab)}
                onPointerCancel={() => {
                  drag.current = undefined;
                  setGhost(undefined);
                  setInsertAt(undefined);
                }}
              />
            </Fragment>
          ))}
          {shownIndex === tabs.length && <span className="tab-insert" aria-hidden="true" />}
        </div>
        <button type="button" className="tab-new" title={t("tab.new")} aria-label={t("tab.new")} onClick={onNewTab}>
          <PlusIcon />
        </button>
      </div>
      {inSession && (
        <>
          <button type="button" className="icon" title={t("stats.open")} onClick={onToggleStats}>
            <GaugeIcon />
          </button>
          <button type="button" className="icon" title={t("btw.open")} onClick={onToggleBtw}>
            <ChatBubbleIcon />
          </button>
        </>
      )}
      {FEATURES.rightPanel && !firstRun && (
        <button type="button" className="icon" title={t("side.toggleRight")} onClick={onToggleRight}>
          <SidebarRightIcon />
        </button>
      )}
      <WindowControls />
      {ghost && createPortal(
        <div className="tab-ghost" style={{ left: ghost.x - ghost.offsetX, top: ghost.y - 16 }} data-tearing={ghost.tearing || undefined}>
          <span className="tab-title">{ghost.title}</span>
        </div>,
        document.body,
      )}
      {menu && (
        <TabContextMenu
          x={menu.x}
          y={menu.y}
          label={plainTitle(menu.tab.state.title) || t(menu.tab.incognito ? "tab.incognito" : "tab.untitled")}
          onClose={() => setMenu(undefined)}
          onCloseTab={() => onRequestClose(menu.tab)}
          onCloseOthers={() => onCloseOthers(menu.tab)}
          onCloseRight={() => onCloseRight(menu.tab)}
          canCloseOthers={tabs.length > 1}
          canCloseRight={tabs.findIndex((tab) => tab.id === menu.tab.id) < tabs.length - 1}
          onRename={!menu.tab.incognito && plainTitle(menu.tab.state.title) ? () => {
            runtime.activate(menu.tab.id);
            setRenamingId(menu.tab.id);
          } : undefined}
          onSplit={menu.tab.incognito ? undefined : () => split(menu.tab)}
          onArchiveClose={onArchiveTab && menu.tab.sessionPath ? () => onArchiveTab(menu.tab) : undefined}
        />
      )}
    </header>
  );
}

function desktopTabs(): DesktopTabs | undefined {
  return typeof window === "undefined" ? undefined : window.cgsDesktop?.tabs;
}
