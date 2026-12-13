import { lazy, memo, Suspense, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { RingState, ToolCall, Turn } from "../../core/types";
import { streamReportContext } from "../../desktop/report";
import { useActions, useClientState, useReadOnly } from "../client-context";
import { desktop } from "../desktop";
import { useLink } from "../link-context";
import { formatDuration } from "../format";
import { compactModeName, useCompactBusy } from "../CompactButton";
import { getCompactMode, useCompactMode } from "../compact-mode";
import { CheckIcon, CompactIcon, CopyIcon, ForkIcon } from "../icons";
import { Ring } from "../ring";
import { ImageZoom } from "../image-preview";
import { Markdown, UserMessageMarkdown } from "./Markdown";
import { callNames, type Step, viewTurn } from "./process";
import { CompactionNote } from "./CompactionNote";
import { NoticeCard } from "./NoticeCard";
import { SafeguardCard } from "./SafeguardCard";
import { useInSubagent, useRunScope } from "./scope";
import { AskCard } from "./tools/AskCard";
import { ToolCard } from "./tools/ToolCard";
import { useT } from "../../i18n";

const StreamReportButton = import.meta.env.MODE === "connect" ? undefined : lazy(() => import("../../desktop/StreamReportButton").then((m) => ({ default: m.StreamReportButton })));

function CopyButton({ text }: { text: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea"); // clipboard API needs a secure context; fall back for plain http
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setDone(true);
    setTimeout(() => setDone(false), 1500);
  };
  return (
    <button type="button" className="act-btn" title={done ? t("common.copied") : t("common.copy")} aria-label={t("common.copy")} onClick={copy}>
      {done ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
}

/** After a round of work the context may be worth shrinking: runs the compaction mode used last (the one picked in the usage panel). */
function CompactTurnButton() {
  const t = useT();
  const actions = useActions();
  const mode = useCompactMode();
  const busy = useCompactBusy();
  const title = t("compact.turn", { mode: compactModeName(mode) });
  return (
    <button type="button" className="act-btn" title={title} aria-label={title} disabled={busy} onClick={() => void actions.compact(getCompactMode())}>
      <CompactIcon />
    </button>
  );
}

function Fold({ className, summary, children }: { className: string; summary: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className={className} open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

function CallChain({ calls }: { calls: ToolCall[] }) {
  const t = useT();
  const { streaming } = useRunScope();
  const running = calls.some((c) => c.status === "running");
  const failed = calls.some((c) => c.status === "fail");
  const names = callNames(calls);
  const text = running && streaming ? t("turn.running", { names }) : failed ? t("turn.callFailed", { names }) : t("turn.used", { names });
  return (
    <Fold className={`chain${failed ? " err" : ""}`} summary={<span className="cs">{text}</span>}>
      <div className="cards">
        {calls.map((c) => (
          <ToolCard key={c.id} call={c} />
        ))}
      </div>
    </Fold>
  );
}

function StepLine({ step, thinkingNow, live }: { step: Step; thinkingNow: boolean; live: boolean }) {
  const t = useT();
  if (step.kind === "ask") return <AskCard call={step.call} live={live} />;
  if (step.kind === "safeguard") return <SafeguardCard item={step.item} />;
  if (step.kind === "calls") return <CallChain calls={step.calls} />;
  if (step.kind === "notice") return <NoticeCard item={step.item} />;
  if (step.kind === "note")
    return (
      <div className="pnote">
        <Markdown text={step.text} />
      </div>
    );
  return (
    <Fold className="thought" summary={<span className="cs">{thinkingNow ? t("turn.thinkingNow") : t("turn.thought")}</span>}>
      <div className="tt">{step.text}</div>
    </Fold>
  );
}

function sameTurnTools(
  prev: { turn: Turn; index: number; isLast: boolean; tools: Record<string, ToolCall> },
  next: { turn: Turn; index: number; isLast: boolean; tools: Record<string, ToolCall> },
): boolean {
  if (prev.turn !== next.turn || prev.index !== next.index || prev.isLast !== next.isLast) return false;
  if (prev.tools === next.tools) return true;
  for (const m of next.turn.assistant) {
    for (const item of m.items) {
      if (item.kind === "tool" && prev.tools[item.callId] !== next.tools[item.callId]) return false;
    }
  }
  return true;
}

export const TurnView = memo(function TurnView({ turn, index, isLast, tools }: { turn: Turn; index: number; isLast: boolean; tools: Record<string, ToolCall> }) {
  const t = useT();
  const actions = useActions();
  const inSubagent = useInSubagent();
  const readOnly = useReadOnly() || inSubagent;
  const mainRun = useClientState((s) => (isLast && !inSubagent && turn !== s.autoPreview ? s.run : undefined));
  const { streaming, level } = useRunScope();
  const view = useMemo(() => viewTurn(turn, tools), [turn, tools]);

  const live = turn.state === "running";
  const hasReply = view.replies.length > 0;
  const interrupted = turn.state === "interrupted" || turn.state === "failed";
  const lastMessage = turn.assistant.at(-1);
  const errorText = lastMessage?.stopReason === "error" && lastMessage.errorMessage ? lastMessage.errorMessage : turn.errorText;
  const remote = useLink();
  const reportContext = !remote && !readOnly && interrupted && desktop?.report && StreamReportButton ? streamReportContext(errorText) : undefined;
  const showAssistant = live || turn.assistant.length > 0 || !!errorText;
  const canFork = !streaming && turn.state === "done" && turn.assistant.length > 0;
  const userImages = (turn.user.images ?? []).map((image, i) => ({
    src: `data:${image.mimeType};base64,${image.data}`,
    mimeType: image.mimeType,
    title: t("preview.image", { n: i + 1 }),
  }));

  const turnCalls = useMemo(
    () => view.steps.flatMap((s) => (s.kind === "calls" ? s.calls : [])),
    [view.steps],
  );
  const runningCalls = useMemo(() => turnCalls.filter((c) => c.status === "running"), [turnCalls]);
  const failedCalls = useMemo(() => turnCalls.filter((c) => c.status === "fail").length, [turnCalls]);

  // Subagent transcripts are polled. Their results have no live frame in the main client's ring state.
  const watchPolledTools = inSubagent && isLast;
  const prevTurnId = useRef(turn.id);
  const prevStatuses = useRef<Map<string, ToolCall["status"]> | undefined>(undefined);
  const wasLive = useRef(live);
  const [flash, setFlash] = useState<{ state: "ok" | "fail"; until: number }>();
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  useEffect(() => {
    if (!watchPolledTools) return;
    if (prevTurnId.current !== turn.id) {
      prevTurnId.current = turn.id;
      wasLive.current = live;
      prevStatuses.current = live ? new Map(turnCalls.map((c) => [c.id, c.status])) : undefined;
      clearTimeout(flashTimer.current);
      setFlash(undefined);
      return;
    }
    if (live) wasLive.current = true;
    if (!live && !wasLive.current) {
      prevStatuses.current = undefined;
      return;
    }
    if (!prevStatuses.current) {
      prevStatuses.current = new Map(turnCalls.map((c) => [c.id, c.status]));
      return;
    }
    let endedOk = false;
    let endedFail = false;
    for (const c of turnCalls) {
      const prev = prevStatuses.current.get(c.id);
      prevStatuses.current.set(c.id, c.status);
      if (prev === "running" || prev === undefined) {
        if (c.status === "fail") endedFail = true;
        else if (c.status === "ok") endedOk = true;
      }
    }
    if (!live) {
      wasLive.current = false;
      prevStatuses.current = undefined;
    }
    if (!endedFail && !endedOk) return;
    const now = Date.now();
    setFlash((cur) => {
      if (!endedFail && cur?.state === "fail" && now < cur.until) return cur;
      const nextState: "ok" | "fail" = endedFail ? "fail" : "ok";
      const duration = endedFail ? 1400 : 1000;
      clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => {
        setFlash(undefined);
      }, duration);
      return { state: nextState, until: now + duration };
    });
  }, [watchPolledTools, turn.id, live, turnCalls]);

  const polledPulse = watchPolledTools ? flash : undefined;
  let ledState: RingState;
  if (turn.state === "failed") ledState = "fail";
  else if (turn.state === "interrupted") ledState = "stop";
  else if (turn.state === "done") ledState = "done";
  else ledState = mainRun?.state ?? polledPulse?.state ?? (runningCalls.length ? "tool" : "work");
  const ledSpin = live && (mainRun?.pulse === true || !!polledPulse);

  const parts: string[] = [];
  if (!hasReply && live) {
    if (view.hasThinking) parts.push(ledState === "think" ? t("turn.thinkingNow") : t("turn.thought"));
    if (runningCalls.length) parts.push(t("turn.running", { names: callNames(runningCalls) }));
    else if (view.callCount) parts.push(t("turn.calls", { n: view.callCount }));
  } else {
    if (view.hasThinking) parts.push(t("turn.thoughtFor", { d: formatDuration((turn.replyAt ?? turn.startedAt) - turn.startedAt) }));
    if (view.callCount) parts.push(t("turn.calls", { n: view.callCount }));
  }
  if (failedCalls > 0) parts.push(t("turn.failedCount", { n: failedCalls }));

  const lastStep = view.steps.length - 1;
  const line = (s: Step, i: number) => <StepLine key={i} step={s} live={live} thinkingNow={!hasReply && live && ledState === "think" && i === lastStep} />;
  const processSteps = view.steps.flatMap((s, i) => (s.kind === "ask" || s.kind === "safeguard" ? [] : [line(s, i)]));
  // Ask and Safeguard cards always remain visible outside the collapsed process fold (ADR 0083 §3.2).
  const keptAsks = view.steps.flatMap((s, i) => (s.kind === "ask" || s.kind === "safeguard" ? [line(s, i)] : []));
  return (
    <>
      {turn.compaction && <CompactionNote mark={turn.compaction} />}
      {(turn.user.text || !!turn.user.images?.length) && (
        <div className="msg user">
          <div className="bubble">
            {turn.user.images?.map((im, i) => (
              <ImageZoom key={i} items={userImages} index={i} className="att-zoom">
                <img className="att" alt="" src={`data:${im.mimeType};base64,${im.data}`} />
              </ImageZoom>
            ))}
            <UserMessageMarkdown text={turn.user.text} />
          </div>
          {!readOnly && interrupted && !!view.steps.length && (
            <button type="button" className="edit-btn" onClick={() => actions.restoreDraft(turn.user.text)}>
              {t("turn.edit")}
            </button>
          )}
        </div>
      )}
      {showAssistant && (
        <div className="msg asst">
          <div className="gutter">
            <Ring state={ledState} level={level} spin={ledSpin} />
          </div>
          <div className="body">
            {processSteps.length > 0 && (
              <Fold className={`proc${failedCalls > 0 ? " err" : ""}`} summary={<span className="proc-sum">{parts.join(t("sep.parts")) || t("turn.process")}</span>}>
                <div className="plist">{processSteps}</div>
              </Fold>
            )}
            {keptAsks}
            {view.replies.map((r, i) => {
              const finished = !live || !!r.stopReason;
              const last = i === view.replies.length - 1;
              return (
                <div key={r.id}>
                  <Markdown text={r.text} />
                  {finished && (
                    <div className="actions">
                      <CopyButton text={r.text} />
                      {last && canFork && !readOnly && (
                        <button type="button" className="act-btn" title={t("turn.fork")} aria-label={t("turn.fork")} onClick={() => actions.fork(index)}>
                          <ForkIcon />
                        </button>
                      )}
                      {last && isLast && canFork && !readOnly && <CompactTurnButton />}
                    </div>
                  )}
                </div>
              );
            })}
            {errorText && <div className={reportContext ? "errline errline-report" : "errline"}>
              <span>{errorText}</span>
              {reportContext && desktop?.report && StreamReportButton && <Suspense fallback={null}>
                <StreamReportButton report={desktop.report} context={reportContext} />
              </Suspense>}
            </div>}
          </div>
        </div>
      )}
    </>
  );
}, sameTurnTools);
