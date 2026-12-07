import { useEffect, useMemo, useRef, useState } from "react";
import { turnsFromMessages } from "../core/history";
import type { RawMessage } from "../core/messages";
import { isFinished, taskCallOf } from "../core/subagents";
import type { RingState, SubagentInfo, SubagentStatus, ToolCall } from "../core/types";
import { useT } from "../i18n";
import { useActions, useClientState } from "./client-context";
import { ChatBubbleIcon, CloseIcon } from "./icons";
import { Ring } from "./ring";
import { RunScopeProvider } from "./transcript/scope";
import { Pre } from "./transcript/tools/BodyText";
import { TurnView } from "./transcript/TurnView";

const POLL_MS = 1500;
const RETRY_MS = 3000;
const RING: Record<SubagentStatus, RingState> = { pending: "idle", running: "work", completed: "ok", failed: "fail", aborted: "stop" };

type Load = "loading" | "ready" | "unavailable";

/** The subagent's transcript, kept current while it runs: each pull reads only what was appended (`nextByte`). */
function useTranscript(id: string, running: boolean, active: boolean): { messages: RawMessage[]; load: Load } {
  const actions = useActions();
  const [messages, setMessages] = useState<RawMessage[]>([]);
  const [load, setLoad] = useState<Load>("loading");
  const from = useRef(0);
  useEffect(() => {
    from.current = 0;
    setMessages([]);
    setLoad("loading");
  }, [id]);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let timer: number | undefined;
    const pull = async () => {
      let again = POLL_MS;
      try {
        const r = await actions.subagentTranscript(id, from.current);
        if (!alive) return;
        from.current = r.nextByte;
        setMessages((prev) => (r.reset ? r.messages : r.messages.length ? [...prev, ...r.messages] : prev));
        setLoad("ready");
      } catch {
        if (!alive) return;
        setLoad("unavailable");
        again = RETRY_MS;
      }
      if (alive && running) timer = window.setTimeout(() => void pull(), again);
    };
    void pull();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [actions, active, id, running]);
  return { messages, load };
}

function Body({ id, running, active }: { id: string; running: boolean; active: boolean }) {
  const t = useT();
  const info = useClientState((s) => s.subagents.find((x) => x.id === id));
  const parent: ToolCall | undefined = useClientState((s) => (info?.parentToolCallId ? s.tools[info.parentToolCallId] : undefined));
  const { messages, load } = useTranscript(id, running, active);
  const built = useMemo(() => {
    const { turns, tools } = turnsFromMessages(messages.map((message) => ({ message })));
    // A call without a result is still running while the subagent runs; history marks it done.
    for (const call of Object.values(tools)) if (!call.result) call.status = running ? "running" : "ok";
    const last = turns.at(-1);
    if (last && running) last.state = "running";
    return { turns, tools };
  }, [messages, running]);

  if (load === "unavailable" && !messages.length) {
    const fallback = taskCallOf(parent, id);
    const prompt = fallback.task ?? info?.task;
    return (
      <>
        <div className="sub-note">{t("sub.unavailable")}</div>
        {prompt && <div className="sub-prompt-text">{prompt}</div>}
        {fallback.output && <Pre label={t("sub.result")}>{fallback.output}</Pre>}
      </>
    );
  }
  const [first, ...rest] = built.turns;
  const prompt = first?.user.text || info?.task;
  return (
    <>
      {prompt && (
        <details className="sub-prompt" open>
          <summary>{t("sub.prompt")}</summary>
          <div className="sub-prompt-text">{prompt}</div>
        </details>
      )}
      {first && <TurnView key={0} turn={{ ...first, user: { text: "" } }} index={0} isLast={!rest.length} tools={built.tools} />}
      {rest.map((turn, i) => (
        <TurnView key={i + 1} turn={turn} index={i + 1} isLast={i === rest.length - 1} tools={built.tools} />
      ))}
      {load === "loading" && !messages.length && <div className="sub-note">{t("sub.loading")}</div>}
      {load === "ready" && !messages.length && <div className="sub-note">{t("sub.noCalls")}</div>}
    </>
  );
}

// ------------------------------------------------------------------ per-conversation sub-tabs (ADR 0070 §3)
export interface SubagentTabsState {
  /** Open subagents, in the order they were opened. The main conversation is always at the left and is not in this list. */
  open: string[];
  /** The active subagent, or `null` for the main conversation. */
  active: string | null;
}

export const NO_SUBAGENT_TABS: SubagentTabsState = { open: [], active: null };

export function openSubagentTab(tabs: SubagentTabsState, id: string): SubagentTabsState {
  if (tabs.open.includes(id)) return tabs.active === id ? tabs : { ...tabs, active: id };
  return { open: [...tabs.open, id], active: id };
}

export function activateSubagentTab(tabs: SubagentTabsState, id: string | null): SubagentTabsState {
  if (id === null) return tabs.active === null ? tabs : { ...tabs, active: null };
  if (!tabs.open.includes(id) || tabs.active === id) return tabs;
  return { ...tabs, active: id };
}

/** Closing the active tab goes to its left neighbour, or to the main conversation when it was the leftmost. */
export function closeSubagentTab(tabs: SubagentTabsState, id: string): SubagentTabsState {
  const index = tabs.open.indexOf(id);
  if (index < 0) return tabs;
  const open = tabs.open.filter((x) => x !== id);
  if (tabs.active !== id) return { ...tabs, open };
  return { open, active: index > 0 ? (open[index - 1] ?? null) : null };
}

/** After a reload, drop tabs whose subagent is no longer part of this conversation; the others keep their place. */
export function pruneSubagentTabs(tabs: SubagentTabsState, ids: ReadonlySet<string>): SubagentTabsState {
  const open = tabs.open.filter((id) => ids.has(id));
  if (open.length === tabs.open.length) return tabs;
  return { open, active: tabs.active && open.includes(tabs.active) ? tabs.active : null };
}

/** The sub-tab bar, hidden completely while no subagent tab is open (zero extra height). */
export function SubTabs({
  tabs,
  subagents,
  onMain,
  onActivate,
  onClose,
}: {
  tabs: SubagentTabsState;
  subagents: readonly SubagentInfo[];
  onMain: () => void;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
}) {
  const t = useT();
  if (!tabs.open.length) return null;
  const active = tabs.active && tabs.open.includes(tabs.active) ? tabs.active : null;
  return (
    <div id="sub-tabs" role="tablist" aria-label={t("sub.tabs")}>
      <button type="button" role="tab" className="sub-tab sub-tab-main" aria-selected={active === null} onClick={onMain}>
        <ChatBubbleIcon />
        <span className="sub-tab-name">{t("sub.main")}</span>
      </button>
      {tabs.open.map((id) => {
        const info = subagents.find((s) => s.id === id);
        const name = info?.description ?? id;
        return (
          <div key={id} className="sub-tab-group" data-active={active === id} role="presentation">
            <button type="button" role="tab" className="sub-tab" aria-selected={active === id} title={name} onClick={() => onActivate(id)}>
              <Ring small state={info ? RING[info.status] : "idle"} level={info?.level ?? "auto"} />
              <span className="sub-tab-name">{name}</span>
            </button>
            <button type="button" className="sub-tab-x" title={t("sub.closeTab", { name })} aria-label={t("sub.closeTab", { name })} onClick={() => onClose(id)}>
              <CloseIcon />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** The active subagent's prompt and calls in the main conversation area (no floating window, ADR 0070 §3). */
export function SubagentTab({ id, active = true }: { id: string; active?: boolean }) {
  const info = useClientState((s) => s.subagents.find((x) => x.id === id));
  const running = !!info && !isFinished(info.status);
  return (
    <div className="sub-body" role="tabpanel" aria-label={info?.description ?? id}>
      <RunScopeProvider value={{ streaming: running, level: info?.level ?? "auto" }}>
        <Body id={id} running={running} active={active} />
      </RunScopeProvider>
    </div>
  );
}
