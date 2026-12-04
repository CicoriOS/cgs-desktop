// One conversation's screen: transcript, composer, dock, dialogs and the per-conversation right bar. In the desktop it
// is one panel per tab, kept mounted so its layout, dock and right-bar state survive a switch (ADR 0066 §2.2); the web
// client and the PWA render exactly one. It deliberately owns no window chrome (sidebar, title bar, settings).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { BtwPanel } from "../BtwPanel";
import { useClientState, useReadOnly } from "../client-context";
import { Composer } from "../composer/Composer";
import { Dock } from "../Dock";
import { useFileDrop } from "../drop";
import { DialogHost } from "../dialogs/DialogHost";
import { HistoryLoading } from "../HistoryLoading";
import { HomeChoiceDialog } from "../HomeChoiceDialog";
import { RightPanel } from "../right/RightPanel";
import { RunStatus, RunWidgets } from "../RunStatus";
import { activateSubagentTab, closeSubagentTab, NO_SUBAGENT_TABS, openSubagentTab, pruneSubagentTabs, SubagentTab, SubTabs, type SubagentTabsState } from "../SubagentWindow";
import { StatsPanel } from "../StatsPanel";
import { Transcript } from "../transcript/Transcript";
import { WorkspacePicker } from "../WorkspaceDialog";
import type { TabSession } from "./runtime";

/** Which of the per-conversation panels are open. The tab keeps these, so switching tabs restores each one's layout. */
export interface ViewUi {
  right: boolean;
  btw: boolean;
  stats: boolean;
}

export const INITIAL_VIEW_UI: ViewUi = { right: false, btw: false, stats: false };

/**
 * `active` is false for a background tab: its DOM stays mounted but hidden, and global drop handling belongs to the
 * visible tab only. `tab` is absent in the PWA, where there is no TabSession.
 */
export function ConversationView({ active = true, tab, ui, onCloseBtw, onCloseStats }: { active?: boolean; tab?: TabSession; ui: ViewUi; onCloseBtw: () => void; onCloseStats: () => void }) {
  const t = useT();
  const empty = useClientState((s) => s.turns.length === 0 && !s.loading); // while a history loads the page is not "new"
  // Before the first workspace there is nothing to work in: the message box gives way to the path box, and the chrome that needs a workspace goes.
  const noWorkspace = useClientState((s) => s.workspacesLoaded && s.workspaces.length === 0 && !s.activeCwd);
  const workspacesPending = useClientState((s) => !s.workspacesLoaded && s.connection !== "closed");
  const readOnly = useReadOnly();
  const session = useClientState((s) => s.sessionFile);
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

  useEffect(() => {
    // A subagent tab opens at its prompt; the main transcript pins itself to the end when it comes back.
    if (activeSubagent && scrollerRef.current) scrollerRef.current.scrollTop = 0;
  }, [activeSubagent]);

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

  useFileDrop(active);

  // The scroll anchor belongs to the tab (ADR 0066 §2.2): it survives a hidden tab, and a torn-off/merged tab starts
  // where it left off once its history has arrived.
  useEffect(() => {
    if (!tab) return;
    const el = scrollerRef.current;
    if (!el) return;
    const onScroll = () => {
      tab.scrollTop = el.scrollTop;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [tab]);

  const restored = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!tab || loading || restored.current === tab.id) return;
    restored.current = tab.id;
    const el = scrollerRef.current;
    if (el && tab.scrollTop > 0) el.scrollTop = tab.scrollTop;
  }, [tab, loading]);

  return (
    <>
      <main className="main-pane">
        <SubTabs tabs={tabs} subagents={subagentList} onMain={showMain} onActivate={openSubagent} onClose={closeSubagent} />
        <section className="scroller" ref={scrollerRef}>
          {activeSubagent ? (
            <SubagentTab key={activeSubagent} id={activeSubagent} />
          ) : (
            <>
              {empty && <div className="empty-hello">{t(noWorkspace ? "empty.noWorkspace" : "empty.hello")}</div>}
              <Transcript />
              <HistoryLoading />
            </>
          )}
        </section>
        {!readOnly && <DialogHost />}
        <Dock onOpenSubagent={openSubagent} />
        <RunStatus />
        <RunWidgets />
        {noWorkspace ? <div className="ws-first"><WorkspacePicker /></div> : !readOnly && !workspacesPending && <Composer />}
        {ui.btw && !empty && <BtwPanel onClose={onCloseBtw} />}
        {ui.stats && !empty && <StatsPanel onClose={onCloseStats} />}
      </main>
      {ui.right && <RightPanel />}
      {!readOnly && <HomeChoiceDialog />}
    </>
  );
}
