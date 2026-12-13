// One conversation's screen: transcript, composer, dock, dialogs and the per-conversation right bar. In the desktop it
// is one panel per tab, kept mounted so its layout, dock and right-bar state survive a switch (ADR 0066 §2.2); the web
// client and the PWA render exactly one. It deliberately owns no window chrome (sidebar, title bar, settings).
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { useClientState, useReadOnly, useReconnecting } from "../client-context";
import { Composer } from "../composer/Composer";
import { desktop } from "../desktop";
import { Dock } from "../Dock";
import { useFileDrop } from "../drop";
import { DialogHost } from "../dialogs/DialogHost";
import { FEATURES } from "../features";
import { HistoryLoading } from "../HistoryLoading";
import { HomeChoiceDialog } from "../HomeChoiceDialog";
import { InstantQuotaDecision } from "../InstantQuota";
import { ArrowDownIcon, FolderIcon } from "../icons";
import { RightPanel } from "../right/RightPanel";
import { activateSubagentTab, closeSubagentTab, NO_SUBAGENT_TABS, openSubagentTab, pruneSubagentTabs, SubagentTab, SubTabs, type SubagentTabsState } from "../SubagentWindow";
import { Transcript } from "../transcript/Transcript";
import { WorkspacePicker } from "../WorkspaceDialog";
import type { DraftController } from "./draft";
import type { TabSession } from "./runtime";

const NEAR_BOTTOM_PX = 48;

/** Which of the per-conversation panels are open. The tab keeps these, so switching tabs restores each one's layout. */
export interface ViewUi {
  right: boolean;
}

export const INITIAL_VIEW_UI: ViewUi = { right: false };

/**
 * `active` is false for a background tab: its DOM stays mounted but hidden, and global drop handling belongs to the
 * visible tab only. `tab` is absent in the PWA, where there is no TabSession.
 */
export function ConversationView({ active = true, dialogActive, tab, ui, onClose, onAddWorkspace }: {
  active?: boolean;
  dialogActive?: boolean;
  tab?: TabSession;
  ui: ViewUi;
  onClose?: () => void;
  onAddWorkspace?: (cwd: string) => Promise<DraftController | undefined>;
}) {
  const t = useT();
  const empty = useClientState((s) => !s.autoPreview && s.turns.length === 0 && (!s.loading || !!tab?.incognito));
  // Before the first workspace there is nothing to work in: the message box gives way to the path box, and the chrome that needs a workspace goes.
  const noWorkspace = useClientState((s) => s.workspacesLoaded && s.workspaces.length === 0 && !s.activeCwd);
  const workspacesPending = useClientState((s) => !s.workspacesLoaded && s.connection !== "closed");
  const readOnly = useReadOnly();
  const reconnecting = useReconnecting();
  const session = useClientState((s) => s.sessionFile);
  const activeCwd = useClientState((s) => s.activeCwd);
  const turns = useClientState((s) => s.turns);
  const preview = useClientState((s) => s.autoPreview);
  const tools = useClientState((s) => s.tools);
  const subagentList = useClientState((s) => s.subagents);
  const historyLoading = useClientState((s) => s.loading);
  const loading = useClientState((s) => s.loading);
  // Per conversation (ADR 0066 / ADR 0070 §3): the open sub-tabs and the active one belong to the session in this view.
  // With one panel per tab this state is naturally per tab; the key still makes a reused panel reset when its session changes.
  const [tabsBySession, setTabsBySession] = useState<Record<string, SubagentTabsState>>({});
  const conversation = session ?? "new";
  const tabs = historyLoading ? NO_SUBAGENT_TABS : (tabsBySession[conversation] ?? NO_SUBAGENT_TABS);
  const activeSubagent = tabs.active && tabs.open.includes(tabs.active) ? tabs.active : null;
  const changeTabs = (change: (current: SubagentTabsState) => SubagentTabsState) =>
    setTabsBySession((all) => {
      const current = all[conversation] ?? NO_SUBAGENT_TABS;
      const next = change(current);
      return next === current ? all : { ...all, [conversation]: next };
    });
  const openSubagent = (id: string) => changeTabs((current) => openSubagentTab(current, id));
  const closeSubagent = (id: string) => changeTabs((current) => closeSubagentTab(current, id));
  const showMain = () => changeTabs((current) => activateSubagentTab(current, null));
  const scrollerRef = useRef<HTMLElement>(null);
  const autoFollowRef = useRef(tab ? tab.autoFollow : true);
  const ignoringScrollRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const lastClientHeightRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const [showToBottom, setShowToBottom] = useState(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const rafRef = useRef<number | undefined>(undefined);

  const cancelPinFrame = useCallback(() => {
    if (rafRef.current !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
    }
    rafRef.current = undefined;
    ignoringScrollRef.current = false;
  }, []);

  useEffect(() => cancelPinFrame, [cancelPinFrame]);

  useEffect(() => {
    if (!active) cancelPinFrame();
  }, [active, cancelPinFrame]);

  const syncBottomButton = useCallback((el: HTMLElement) => {
    const canScrollDown = el.scrollHeight - el.clientHeight > NEAR_BOTTOM_PX && el.scrollTop + el.clientHeight < el.scrollHeight - NEAR_BOTTOM_PX;
    const show = !autoFollowRef.current && canScrollDown;
    setShowToBottom((prev) => (prev === show ? prev : show));
  }, []);

  const pinToBottom = useCallback((el: HTMLElement) => {
    cancelPinFrame();
    ignoringScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    lastClientHeightRef.current = el.clientHeight;
    lastScrollHeightRef.current = el.scrollHeight;
    el.dataset.autofollow = "1";
    setShowToBottom(false);
    if (tab) {
      tab.autoFollow = true;
      tab.scrollTop = el.scrollTop;
    }
    if (typeof requestAnimationFrame === "function") {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = undefined;
        ignoringScrollRef.current = false;
      });
    } else {
      ignoringScrollRef.current = false;
    }
  }, [tab, cancelPinFrame]);

  const scrollToBottom = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    autoFollowRef.current = true;
    pinToBottom(el);
  }, [pinToBottom]);

  const lastSubagent = useRef(activeSubagent);
  useEffect(() => {
    if (lastSubagent.current === activeSubagent) return;
    lastSubagent.current = activeSubagent;
    const el = scrollerRef.current;
    if (!el) return;
    if (activeSubagent) {
      el.scrollTop = 0;
      autoFollowRef.current = false;
      el.dataset.autofollow = "";
      syncBottomButton(el);
    } else {
      autoFollowRef.current = true;
      pinToBottom(el);
    }
  }, [activeSubagent, pinToBottom, syncBottomButton]);

  // A reloaded conversation keeps only the tabs whose subagent history still lists; the rest were not of this session.
  useEffect(() => {
    if (!session || historyLoading) return;
    const ids = new Set(subagentList.map((s) => s.id));
    setTabsBySession((all) => {
      const current = all[session];
      if (!current) return all;
      const next = pruneSubagentTabs(current, ids);
      return next === current ? all : { ...all, [session]: next };
    });
  }, [session, historyLoading, subagentList]);

  useFileDrop(active, onAddWorkspace);

  // Track scroll position, free upward drag, COT manual toggle detach, and window resize anchoring (ADR 0083 §2).
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    lastScrollTopRef.current = el.scrollTop;
    lastClientHeightRef.current = el.clientHeight;
    lastScrollHeightRef.current = el.scrollHeight;
    el.dataset.autofollow = autoFollowRef.current ? "1" : "";

    const detachAutoFollow = () => {
      autoFollowRef.current = false;
      el.dataset.autofollow = "";
      if (tab) tab.autoFollow = false;
      syncBottomButton(el);
    };

    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) detachAutoFollow();
    };

    const onSummaryClick = (event: MouseEvent) => {
      const summary = event.target instanceof Element ? event.target.closest("details > summary") : null;
      if (!summary) return;
      if (summary.closest(".transcript, .sub-body")) detachAutoFollow();
    };

    const onScroll = () => {
      if (tab) tab.scrollTop = el.scrollTop;
      if (ignoringScrollRef.current) {
        lastScrollTopRef.current = el.scrollTop;
        return;
      }
      if (el.clientHeight !== lastClientHeightRef.current) {
        lastClientHeightRef.current = el.clientHeight;
        if (autoFollowRef.current) {
          pinToBottom(el);
          return;
        }
      }
      if (el.scrollTop < lastScrollTopRef.current - 2) {
        lastScrollTopRef.current = el.scrollTop;
        lastScrollHeightRef.current = el.scrollHeight;
        detachAutoFollow();
        return;
      }
      if (autoFollowRef.current && el.scrollHeight !== lastScrollHeightRef.current) {
        pinToBottom(el);
        return;
      }
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - NEAR_BOTTOM_PX;
      autoFollowRef.current = atBottom;
      el.dataset.autofollow = atBottom ? "1" : "";
      if (tab) tab.autoFollow = atBottom;
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      syncBottomButton(el);
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("click", onSummaryClick, true);

    const observer = typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(() => {
          if (!activeRef.current) return;
          if (autoFollowRef.current) pinToBottom(el);
          else syncBottomButton(el);
        });
    observer?.observe(el);
    const content = el.querySelector<HTMLElement>(".transcript, .sub-body");
    if (content) observer?.observe(content);

    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("click", onSummaryClick, true);
      observer?.disconnect();
    };
  }, [tab, empty, noWorkspace, activeSubagent, pinToBottom, syncBottomButton]);

  const restored = useRef<string | undefined>(undefined);
  const lastSession = useRef(session);
  if (lastSession.current !== session) {
    lastSession.current = session;
    // The initial hydration of a transferred tab must not wipe its saved scroll anchor.
    if (!tab || tab.autoFollow || restored.current === tab.id) {
      autoFollowRef.current = true;
      if (tab) tab.autoFollow = true;
    }
  }

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el || empty || noWorkspace) return;
    if (tab && !loading && restored.current !== tab.id) {
      restored.current = tab.id;
      if (tab.autoFollow === false && tab.scrollTop > 0) {
        autoFollowRef.current = false;
        el.dataset.autofollow = "";
        el.scrollTop = tab.scrollTop;
        lastScrollTopRef.current = el.scrollTop;
        syncBottomButton(el);
        return;
      }
    }
    if (!active) return;
    if (autoFollowRef.current) pinToBottom(el);
    else syncBottomButton(el);
  }, [tab, loading, turns, preview, tools, empty, noWorkspace, active, activeSubagent, pinToBottom, syncBottomButton]);

  const displayCwd = activeCwd || (!tab?.incognito ? tab?.cwd : "") || "";
  const showWorkspaceHint = Boolean(desktop && empty && !noWorkspace && !workspacesPending && !tab?.incognito && displayCwd);
  const emptyView = empty || noWorkspace;

  return (
    <>
      <main className="main-pane">
        <SubTabs tabs={tabs} subagents={subagentList} onMain={showMain} onActivate={openSubagent} onClose={closeSubagent} />
        <section className="scroller" ref={scrollerRef}>
          {emptyView ? (
            empty && <div className="empty-hello">{t(noWorkspace ? "empty.noWorkspace" : "empty.hello")}</div>
          ) : activeSubagent ? (
            <SubagentTab key={activeSubagent} id={activeSubagent} active={active} />
          ) : (
            <>
              <Transcript turns={preview ? [...turns, preview] : turns} />
              <HistoryLoading />
            </>
          )}
        </section>
        <div className="chat-dock" data-empty={emptyView || undefined}>
          {!emptyView && showToBottom && (
            <button type="button" className="scroll-bottom-btn" title={t("scroll.toBottom")} aria-label={t("scroll.toBottom")} onClick={scrollToBottom}>
              <ArrowDownIcon />
            </button>
          )}
          <Dock active={active} onOpenSubagent={openSubagent} />
          {!readOnly && <DialogHost active={dialogActive ?? active} />}
          <InstantQuotaDecision active={dialogActive ?? active} />
          {noWorkspace ? <div className="ws-first"><WorkspacePicker onAddWorkspace={onAddWorkspace} /></div> : (!readOnly || reconnecting) && !workspacesPending && <Composer />}
        </div>
        {showWorkspaceHint && (
          <div className="composer-ws" title={displayCwd} aria-label={t("composer.workspaceDir", { dir: displayCwd })}>
            <FolderIcon />
            <span>{displayCwd}</span>
          </div>
        )}
      </main>
      {ui.right && (FEATURES.rightPanel || !empty) && <RightPanel active={active} onClose={onClose} />}
      {!readOnly && <HomeChoiceDialog />}
    </>
  );
}
