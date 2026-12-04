import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Bot, ChevronRight, ListTodo, Settings2 } from "lucide-react";
import { isFinished } from "../core/subagents";
import { summarizeTodos } from "../core/todos";
import type { RingState, SubagentInfo, SubagentStatus } from "../core/types";
import { useT } from "../i18n";
import { useClientState } from "./client-context";
import { CloseIcon } from "./icons";
import { Ring } from "./ring";
import { TodoList } from "./TodoList";

const SUB_RING: Record<SubagentStatus, RingState> = { pending: "idle", running: "work", completed: "ok", failed: "fail", aborted: "stop" };
const SUB_STATUS = { pending: "tool.pending", running: "tool.running", completed: "tool.completed", failed: "tool.err", aborted: "tool.cancelled" } as const;

// ------------------------------------------------------------------ persistent preference (ADR 0070 §2)
export const DOCK_AUTO_CLOSE_KEY = "cgs.dock.autoClose";

function storedAutoClose(): boolean {
  try {
    return localStorage.getItem(DOCK_AUTO_CLOSE_KEY) !== "0";
  } catch {
    return true;
  }
}

let autoClosePreference = storedAutoClose();
const autoCloseListeners = new Set<() => void>();
const subscribeAutoClose = (cb: () => void) => (autoCloseListeners.add(cb), () => autoCloseListeners.delete(cb));
const notifyAutoClose = () => {
  for (const cb of autoCloseListeners) cb();
};

/** Default on; stored once per origin so the desktop app and the PWA each keep their own copy. */
export function setDockAutoClose(next: boolean): void {
  if (autoClosePreference === next) return;
  autoClosePreference = next;
  try {
    localStorage.setItem(DOCK_AUTO_CLOSE_KEY, next ? "1" : "0");
  } catch {
    /* storage unavailable (private mode, tests): the choice lives for this page load */
  }
  notifyAutoClose();
}

export function useDockAutoClose(): boolean {
  return useSyncExternalStore(subscribeAutoClose, () => autoClosePreference);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== DOCK_AUTO_CLOSE_KEY) return;
    const next = event.newValue !== "0";
    if (next === autoClosePreference) return;
    autoClosePreference = next;
    notifyAutoClose();
  });
}

// ------------------------------------------------------------------ per-conversation card state (ADR 0070 §1, §2)
export type DockCard = "todo" | "subagents";
export interface DockCardUi {
  visible: boolean;
  collapsed: boolean;
  /** Why the last close happened. A manually closed card does not reopen mid-run; an auto-closed one does. */
  closedBy?: "auto" | "manual";
}
export interface DockUiState {
  todo: DockCardUi;
  subagents: DockCardUi;
}

export const INITIAL_DOCK_UI: DockUiState = {
  todo: { visible: true, collapsed: false },
  subagents: { visible: true, collapsed: false },
};

/** The state belongs to one conversation (the key on `Dock`), never to the app as a whole. */
export function toggleDockCard(ui: DockUiState, card: DockCard): DockUiState {
  const current = ui[card];
  return { ...ui, [card]: { ...current, collapsed: !current.collapsed } };
}

export function showDockCard(ui: DockUiState, card: DockCard): DockUiState {
  const current = ui[card];
  if (current.visible) return ui;
  return { ...ui, [card]: { ...current, visible: true, closedBy: undefined } };
}

/** Closing an already hidden card keeps the reason it was hidden. */
export function hideDockCard(ui: DockUiState, card: DockCard, by: "auto" | "manual"): DockUiState {
  const current = ui[card];
  if (!current.visible) return ui;
  return { ...ui, [card]: { ...current, visible: false, closedBy: by } };
}

/** A new run brings back cards that have unfinished work, even if the user closed them before. */
export function dockRoundStarted(ui: DockUiState, info: { todoIncomplete: boolean; subagentsLive: boolean }): DockUiState {
  let next = ui;
  if (info.todoIncomplete) next = showDockCard(next, "todo");
  if (info.subagentsLive) next = showDockCard(next, "subagents");
  return next;
}

/** Only cards that are visible and wholly finished close at the moment the run ends; the setting can be off. */
export function dockRoundEnded(ui: DockUiState, info: { autoClose: boolean; todoComplete: boolean; subagentsComplete: boolean }): DockUiState {
  if (!info.autoClose) return ui;
  let next = ui;
  if (info.todoComplete) next = hideDockCard(next, "todo", "auto");
  if (info.subagentsComplete) next = hideDockCard(next, "subagents", "auto");
  return next;
}

/** A todo list that turns unfinished again after an auto-close reappears while the run is still going. */
export function dockTodoActivity(ui: DockUiState, info: { incomplete: boolean; running: boolean }): DockUiState {
  if (!info.running || !info.incomplete) return ui;
  const card = ui.todo;
  return card.visible || card.closedBy !== "auto" ? ui : showDockCard(ui, "todo");
}

/** A newly started subagent reappears its card without undoing a manual close of an already running one. */
export function dockNewSubagent(ui: DockUiState, started: boolean): DockUiState {
  return started ? showDockCard(ui, "subagents") : ui;
}

// ------------------------------------------------------------------ cards
function DockMenu() {
  const t = useT();
  const autoClose = useDockAutoClose();
  return (
    <details className="dock-menu">
      <summary className="dock-btn" data-dock="menu" title={t("dock.settings")} aria-label={t("dock.settings")}>
        <Settings2 className="i" aria-hidden="true" />
      </summary>
      <div className="dock-menu-pop">
        <label className="dock-menu-row">
          <input type="checkbox" checked={autoClose} onChange={(e) => setDockAutoClose(e.currentTarget.checked)} />
          <span>{t("dock.autoClose")}</span>
        </label>
        <small>{t("dock.autoCloseHint")}</small>
      </div>
    </details>
  );
}

function CardActions({ card, collapsed, onToggle, onClose, menu }: { card: DockCard; collapsed: boolean; onToggle: () => void; onClose: () => void; menu: boolean }) {
  const t = useT();
  const label = t(collapsed ? "dock.expand" : "dock.collapse");
  return (
    <span className="dock-actions">
      <button type="button" className="dock-btn" data-dock={`collapse-${card}`} aria-expanded={!collapsed} title={label} aria-label={label} onClick={onToggle}>
        <ChevronRight className="i dock-chev" aria-hidden="true" />
      </button>
      <button type="button" className="dock-btn" data-dock={`close-${card}`} title={t("dock.close")} aria-label={t("dock.close")} onClick={onClose}>
        <CloseIcon />
      </button>
      {menu && <DockMenu />}
    </span>
  );
}

function TodoCard({ ui, onToggle, onClose, menu }: { ui: DockCardUi; onToggle: () => void; onClose: () => void; menu: boolean }) {
  const t = useT();
  const phases = useClientState((s) => s.todos);
  const { done, total, current } = summarizeTodos(phases);
  if (!total) return null;
  return (
    <div className="dock-card todo">
      <div className="dock-head">
        <ListTodo className="i dock-icon" aria-hidden="true" />
        <span className="dock-title">{t("dock.todo")}</span>
        <span className="dock-count">{t("dock.todoCount", { done, total })}</span>
        {current && <span className="dock-sum" title={current}>{current.split("\n", 1)[0]}</span>}
        <CardActions card="todo" collapsed={ui.collapsed} onToggle={onToggle} onClose={onClose} menu={menu} />
      </div>
      {!ui.collapsed && (
        <div className="dock-body">
          <TodoList phases={phases} />
        </div>
      )}
    </div>
  );
}

function SubagentRow({ info, onOpen }: { info: SubagentInfo; onOpen: (id: string) => void }) {
  const t = useT();
  const name = info.description || info.id;
  return (
    <button type="button" className="sub-row" data-status={info.status} title={t("dock.open", { name })} aria-label={t("dock.open", { name })} onClick={() => onOpen(info.id)}>
      <span className="sub-label">
        <span className="sub-name">{name}</span>
        {name !== info.agent && <small className="sub-agent">{info.agent}</small>}
      </span>
      <span className="sub-state">
        <Ring small state={SUB_RING[info.status]} level={info.level ?? "auto"} />
        <small>{t(SUB_STATUS[info.status])}</small>
      </span>
    </button>
  );
}

function SubagentCard({ ui, onOpen, onToggle, onClose, menu }: { ui: DockCardUi; onOpen: (id: string) => void; onToggle: () => void; onClose: () => void; menu: boolean }) {
  const t = useT();
  const subagents = useClientState((s) => s.subagents);
  if (!subagents.length) return null;
  const live = subagents.filter((s) => !isFinished(s.status));
  const finished = subagents.filter((s) => isFinished(s.status));
  return (
    <div className="dock-card subs">
      <div className="dock-head">
        <Bot className="i dock-icon" aria-hidden="true" />
        <span className="dock-title">{t("dock.subagents")}</span>
        <span className="dock-count">{live.length ? t("dock.running", { n: live.length }) : t("dock.finished", { n: finished.length })}</span>
        <CardActions card="subagents" collapsed={ui.collapsed} onToggle={onToggle} onClose={onClose} menu={menu} />
      </div>
      {!ui.collapsed && (
        <div className="dock-body sub-list">
          {live.map((s) => (
            <SubagentRow key={s.id} info={s} onOpen={onOpen} />
          ))}
          {finished.length > 0 && (
            <details className="sub-finished">
              <summary>{t("dock.finished", { n: finished.length })}<ChevronRight className="i dock-chevron" aria-hidden="true" /></summary>
              <div className="sub-list">
                {finished.map((s) => (
                  <SubagentRow key={s.id} info={s} onOpen={onOpen} />
                ))}
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The todo list and the subagents above the message box (ADR 0037, ADR 0070): todo first, subagents below it.
 * Each card can collapse to its one-line summary or close entirely; a close leaves a badge that brings it back.
 * Visibility and collapse state is kept per conversation (`sessionFile`), so opening another conversation and
 * returning shows the cards as that conversation left them. The auto-close preference itself is global.
 */
export function Dock({ onOpenSubagent }: { onOpenSubagent: (id: string) => void }) {
  const t = useT();
  const autoClose = useDockAutoClose();
  const phases = useClientState((s) => s.todos);
  const subagents = useClientState((s) => s.subagents);
  const streaming = useClientState((s) => s.run.streaming);
  const loading = useClientState((s) => s.loading);
  const session = useClientState((s) => s.sessionFile);
  const { done, total } = summarizeTodos(phases);
  const live = subagents.filter((s) => !isFinished(s.status));

  const conversation = session ?? "new";
  const [uiByConversation, setUiByConversation] = useState<Record<string, DockUiState>>({});
  const ui = uiByConversation[conversation] ?? INITIAL_DOCK_UI;
  const update = useCallback(
    (change: (current: DockUiState) => DockUiState) =>
      setUiByConversation((all) => {
        const current = all[conversation] ?? INITIAL_DOCK_UI;
        const next = change(current);
        return next === current ? all : { ...all, [conversation]: next };
      }),
    [conversation],
  );

  // The run and live-subagent transitions are remembered per conversation; switching back must not look like a run end.
  const seen = useRef({ conversation, streaming, live: live.map((s) => s.id) });
  useEffect(() => {
    if (seen.current.conversation === conversation) return;
    seen.current = { conversation, streaming, live: live.map((s) => s.id) };
  }, [conversation]);

  useEffect(() => {
    const was = seen.current.streaming;
    seen.current.streaming = streaming;
    // A history load clears `streaming` before the host answers; that is not the end of a round.
    if (loading || was === streaming) return;
    if (streaming) {
      update((current) => dockRoundStarted(current, { todoIncomplete: total > 0 && done < total, subagentsLive: live.length > 0 }));
    } else {
      update((current) =>
        dockRoundEnded(current, {
          autoClose,
          todoComplete: total > 0 && done === total,
          subagentsComplete: subagents.length > 0 && live.length === 0,
        }),
      );
    }
  }, [loading, streaming, autoClose, done, total, subagents.length, live.length, update]);

  useEffect(() => {
    if (!streaming) return;
    update((current) => dockTodoActivity(current, { incomplete: total > 0 && done < total, running: streaming }));
  }, [streaming, done, total, phases, update]);

  // A subagent id that was not live on the previous frame is a new start: reopen the card even after a manual close.
  const liveIds = live.map((s) => s.id).join("\n");
  useEffect(() => {
    const current = new Set(live.map((s) => s.id));
    const started = [...current].some((id) => !seen.current.live.includes(id));
    seen.current.live = [...current];
    if (started) update((state) => dockNewSubagent(state, true));
  }, [liveIds, update]);

  const hasTodo = total > 0;
  const hasSubagents = subagents.length > 0;
  if (!hasTodo && !hasSubagents) return null;

  const todoVisible = hasTodo && ui.todo.visible;
  const subagentsVisible = hasSubagents && ui.subagents.visible;
  const todoHidden = hasTodo && !todoVisible;
  const subagentsHidden = hasSubagents && !subagentsVisible;

  return (
    <div id="dock">
      {(todoHidden || subagentsHidden) && (
        <div className="dock-badges">
          {todoHidden && (
            <button type="button" className="dock-badge" data-dock="restore-todo" title={t("dock.showTodo", { done, total })} aria-label={t("dock.showTodo", { done, total })} onClick={() => update((current) => showDockCard(current, "todo"))}>
              <ListTodo className="i" aria-hidden="true" />
              {t("dock.todo")}
              <b>{t("dock.todoCount", { done, total })}</b>
            </button>
          )}
          {subagentsHidden && (
            <button type="button" className="dock-badge" data-dock="restore-subagents" title={t("dock.showSubagents", { n: subagents.length })} aria-label={t("dock.showSubagents", { n: subagents.length })} onClick={() => update((current) => showDockCard(current, "subagents"))}>
              <Bot className="i" aria-hidden="true" />
              {t("dock.subagents")}
              <b>{subagents.length}</b>
            </button>
          )}
          {!todoVisible && !subagentsVisible && <DockMenu />}
        </div>
      )}
      {todoVisible && <TodoCard ui={ui.todo} menu onToggle={() => update((current) => toggleDockCard(current, "todo"))} onClose={() => update((current) => hideDockCard(current, "todo", "manual"))} />}
      {subagentsVisible && (
        <SubagentCard
          ui={ui.subagents}
          onOpen={onOpenSubagent}
          menu={!todoVisible}
          onToggle={() => update((current) => toggleDockCard(current, "subagents"))}
          onClose={() => update((current) => hideDockCard(current, "subagents", "manual"))}
        />
      )}
    </div>
  );
}
