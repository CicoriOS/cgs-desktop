import { Activity, Gauge, ListTodo } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isFinished } from "../core/subagents";
import { summarizeTodos } from "../core/todos";
import type { RingState, SubagentInfo, SubagentStatus } from "../core/types";
import { useT } from "../i18n";
import { useClientState } from "./client-context";
import { CloseIcon } from "./icons";
import { Ring } from "./ring";
import { RunWidget, useRunStatus, widgetPercent } from "./RunStatus";
import { TodoList } from "./TodoList";

const SUB_RING: Record<SubagentStatus, RingState> = { pending: "idle", running: "work", completed: "done", failed: "fail", aborted: "stop" };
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

type Drawer = "todo" | "subagents" | "status" | `widget:${string}`;
interface DockUi {
  open: Drawer | null;
  todoHidden: boolean;
  subagentsHidden: boolean;
}
const INITIAL_UI: DockUi = { open: null, todoHidden: false, subagentsHidden: false };

function SubagentPill({ info, onOpen }: { info: SubagentInfo; onOpen: (id: string) => void }) {
  const t = useT();
  const name = info.description || info.id;
  const status = t(SUB_STATUS[info.status]);
  const action = t("dock.open", { name });
  return (
    <button type="button" className="sub-row" data-status={info.status} title={action} aria-label={`${action} · ${status}`} onClick={() => onOpen(info.id)}>
      <Ring small state={SUB_RING[info.status]} level={info.level ?? "auto"} />
      <span className="sub-name">{name}</span>
      {name !== info.agent && <small className="sub-agent">{info.agent}</small>}
      <small className="sub-state">{status}</small>
    </button>
  );
}

/** One row of summaries and at most one open drawer per conversation (ADR 0087 §5). */
export function Dock({ active = true, onOpenSubagent }: { active?: boolean; onOpenSubagent: (id: string) => void }) {
  const t = useT();
  const autoClose = useDockAutoClose();
  const phases = useClientState((s) => s.todos);
  const subagents = useClientState((s) => s.subagents);
  const streaming = useClientState((s) => s.run.streaming);
  const loading = useClientState((s) => s.loading);
  const widgets = useClientState((s) => s.progress.widgets);
  const conversation = useClientState((s) => s.sessionFile) ?? "new";
  const { done, total, current } = useMemo(() => summarizeTodos(phases), [phases]);
  const subs = useMemo(() => {
    const live: SubagentInfo[] = [];
    const finished: SubagentInfo[] = [];
    let running = 0;
    let failed = false;
    for (const info of subagents) {
      (isFinished(info.status) ? finished : live).push(info);
      if (info.status === "running") running++;
      if (info.status === "failed") failed = true;
    }
    return { live, finished, running, failed };
  }, [subagents]);
  const entries = useMemo(() => {
    const above = widgets.filter((widget) => widget.placement === "aboveEditor");
    const below = widgets.filter((widget) => widget.placement === "belowEditor");
    return above.concat(below).map((widget) => ({
      key: `widget:${widget.key}` as const,
      title: widget.lines[0] || widget.key,
      percent: widgetPercent(widget.lines),
      widget,
    }));
  }, [widgets]);

  const drawerId = useId();
  const dockRef = useRef<HTMLDivElement>(null);
  const [uiByConversation, setUiByConversation] = useState<Record<string, DockUi>>({});
  const ui = uiByConversation[conversation] ?? INITIAL_UI;
  const update = useCallback(
    (change: (current: DockUi) => DockUi) =>
      setUiByConversation((all) => {
        const current = all[conversation] ?? INITIAL_UI;
        const next = change(current);
        return next === current ? all : { ...all, [conversation]: next };
      }),
    [conversation],
  );

  const { summary: runSummary, body: runBody } = useRunStatus(ui.open === "status", active, conversation);
  const hasTodo = phases.length > 0;
  const todoComplete = hasTodo && done === total;
  const hasSubagents = subagents.length > 0;
  const subagentsComplete = hasSubagents && subs.live.length === 0;
  const todoVisible = hasTodo && (!ui.todoHidden || !todoComplete);
  const subagentsVisible = hasSubagents && (!ui.subagentsHidden || !subagentsComplete);
  const openWidget = entries.find((entry) => entry.key === ui.open);
  const available = (
    (ui.open === "todo" && todoVisible) ||
    (ui.open === "subagents" && subagentsVisible) ||
    (ui.open === "status" && runSummary) ||
    openWidget
  );
  const open = !loading && available ? ui.open : null;
  const unavailable = !loading && !available ? ui.open : null;

  // Loading or switching history isn't a run end. A subagent can finish after its parent round has settled.
  const seen = useRef({ conversation, streaming, loading, settled: false, todoComplete, subagentsComplete });
  useEffect(() => {
    const previous = seen.current;
    const continuous = !loading && !previous.loading && previous.conversation === conversation;
    const ended = continuous && previous.streaming && !streaming;
    const settled = continuous && !streaming && (ended || previous.settled);
    seen.current = { conversation, streaming, loading, settled, todoComplete, subagentsComplete };
    if (loading) return;

    const closeTodo = autoClose && settled && todoComplete && (ended || !previous.todoComplete);
    const closeSubagents = autoClose && settled && subagentsComplete && (ended || !previous.subagentsComplete);
    update((current) => {
      const todoHidden = closeTodo || (todoComplete && current.todoHidden);
      const subagentsHidden = closeSubagents || (subagentsComplete && current.subagentsHidden);
      const nextOpen = (current.open === "todo" && todoHidden) || (current.open === "subagents" && subagentsHidden) || current.open === unavailable
        ? null : current.open;
      return todoHidden === current.todoHidden && subagentsHidden === current.subagentsHidden && nextOpen === current.open
        ? current : { open: nextOpen, todoHidden, subagentsHidden };
    });
  }, [conversation, streaming, loading, autoClose, todoComplete, subagentsComplete, unavailable, update]);

  const close = useCallback((restoreFocus: boolean) => {
    update((current) => current.open === null ? current : { ...current, open: null });
    if (restoreFocus) dockRef.current?.querySelector<HTMLButtonElement>(".dock-pill[aria-expanded=true]")?.focus();
  }, [update]);
  useEffect(() => {
    if (!active || !open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".dlg-wrap, [role=dialog], [role=alertdialog]")) return;
      close(Boolean(target?.closest(".dock-drawer")));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, open, close]);

  if (loading || (!todoVisible && !subagentsVisible && !runSummary && entries.length === 0)) return null;

  const pill = (key: Drawer, label: string, icon: ReactNode, detail?: string) => (
    <button
      type="button"
      className="dock-pill"
      key={key}
      data-dock={key}
      title={detail ? `${label} · ${detail}` : label}
      aria-expanded={open === key}
      aria-controls={open === key ? drawerId : undefined}
      onClick={() => update((current) => ({ ...current, open: current.open === key ? null : key }))}
    >
      {icon}
      <span className="dock-label">{label}</span>
      {detail && <span className="dock-detail">{detail}</span>}
    </button>
  );
  const todoCount = t("dock.todoCount", { done, total });
  const todoSummary = current ? `${todoCount} · ${current.split("\n", 1)[0]}` : todoCount;
  const subsSummary = subs.running ? t("dock.running", { n: subs.running })
    : subs.live.length ? t("dock.pending", { n: subs.live.length }) : t("dock.finished", { n: subs.finished.length });
  const subsRing = subs.running ? "work" : subs.live.length ? "idle" : subs.failed ? "fail" : "done";
  const title = open === "todo" ? t("dock.todo")
    : open === "subagents" ? t("dock.subagents")
    : open === "status" ? t("dock.status") : openWidget?.title;

  return (
    <div id="dock" ref={dockRef}>
      <div className="dock-shell">
        <div className="dock-bar">
          {todoVisible && pill("todo", t("dock.todo"), <ListTodo className="i" aria-hidden="true" />, todoSummary)}
          {subagentsVisible && pill("subagents", t("dock.subagents"), <Ring small state={subsRing} level="auto" />, subsSummary)}
          {runSummary && pill("status", runSummary, <Gauge className="i" aria-hidden="true" />)}
          {entries.map(({ key, title, percent }) => pill(key, title, <Activity className="i" aria-hidden="true" />, percent === undefined ? undefined : `${percent}%`))}
        </div>
        {open && (
          <section className="dock-drawer" key={open} id={drawerId} data-drawer={open} aria-label={title}>
            <div className="dock-head">
              <span className="dock-title">{title}</span>
              <button type="button" className="dock-close" title={t("dock.close")} aria-label={t("dock.close")} onClick={() => close(true)}>
                <CloseIcon />
              </button>
            </div>
            <div className="dock-body" tabIndex={0}>
              {open === "todo" && <TodoList phases={phases} compact />}
              {open === "subagents" && (
                <div className="sub-list">
                  {subs.live.concat(subs.finished).map((info) => <SubagentPill key={info.id} info={info} onOpen={onOpenSubagent} />)}
                </div>
              )}
              {open === "status" && runBody}
              {openWidget && <RunWidget widget={openWidget.widget} percent={openWidget.percent} />}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
