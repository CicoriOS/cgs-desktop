import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import type { RingState, ToolCall, Turn } from "../../core/types";
import { useActions, useClientState, useReadOnly } from "../client-context";
import { formatDuration } from "../format";
import { compactModeName, useCompactBusy } from "../CompactButton";
import { getCompactMode, useCompactMode } from "../compact-mode";
import { CheckIcon, CompactIcon, CopyIcon, ForkIcon } from "../icons";
import { Ring } from "../ring";
import { ImageZoom } from "../image-preview";
import { Markdown } from "./Markdown";
import { callNames, type Step, viewTurn } from "./process";
import { CompactionNote } from "./CompactionNote";
import { NoticeCard } from "./NoticeCard";
import { SafeguardCard } from "./SafeguardCard";
import { useInSubagent, useRunScope } from "./scope";
import { AskCard } from "./tools/AskCard";
import { ToolCard } from "./tools/ToolCard";
import { useT } from "../../i18n";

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

function Fold({ className, summary, children, defaultOpen = false }: { className: string; summary: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  // A chain folds into one line; a failure or live output that arrives later still shows itself once.
  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [defaultOpen]);
  return (
    <details className={className} open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

function CallChain({ calls }: { calls: ToolCall[] }) {
  const t = useT();
  const { streaming, level } = useRunScope();
  const running = calls.some((c) => c.status === "running");
  const failed = calls.some((c) => c.status === "fail");
  const state: RingState = running ? (streaming ? "work" : "idle") : failed ? "fail" : "ok";
  const names = callNames(calls);
  const text = running && streaming ? t("turn.running", { names }) : failed ? t("turn.callFailed", { names }) : t("turn.used", { names });
  // A call that streams output opens the chain on it, the way a terminal shows a command's output as it prints.
  return (
    <Fold className={`chain${failed ? " err" : ""}`} defaultOpen={failed || calls.some((c) => c.status === "running" && c.stream)} summary={<><Ring small state={state} level={level} /><span className="cs">{text}</span></>}>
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

export const TurnView = memo(function TurnView({ turn, index, isLast, tools }: { turn: Turn; index: number; isLast: boolean; tools: Record<string, ToolCall> }) {
  const t = useT();
  const actions = useActions();
  const inSubagent = useInSubagent();
  const readOnly = useReadOnly() || inSubagent;
  const mainRun = useClientState((s) => s.run);
  const scope = useRunScope();
  const level = scope.level;
  const run = inSubagent ? { state: scope.streaming ? ("work" as const) : ("idle" as const), streaming: scope.streaming } : mainRun;
  const view = useMemo(() => viewTurn(turn, tools), [turn, tools]);

  const live = turn.state === "running";
  const hasReply = view.replies.length > 0;
  const ring: RingState = isLast && run.state !== "idle" ? run.state : turn.state === "failed" ? "fail" : turn.state === "interrupted" ? "stop" : "idle";
  const interrupted = turn.state === "interrupted" || turn.state === "failed";
  const lastMessage = turn.assistant.at(-1);
  const errorText = lastMessage?.stopReason === "error" && lastMessage.errorMessage ? lastMessage.errorMessage : turn.errorText;
  const showAssistant = live || turn.assistant.length > 0 || !!errorText;
  const canFork = !run.streaming && turn.state === "done" && turn.assistant.length > 0;
  const userImages = (turn.user.images ?? []).map((image, i) => ({
    src: `data:${image.mimeType};base64,${image.data}`,
    mimeType: image.mimeType,
    title: t("preview.image", { n: i + 1 }),
  }));

  const parts: string[] = [];
  if (view.hasThinking) parts.push(t("turn.thoughtFor", { d: formatDuration((turn.replyAt ?? turn.startedAt) - turn.startedAt) }));
  if (view.callCount) parts.push(t("turn.calls", { n: view.callCount }));
  const failedCall = view.steps.some((s) => s.kind === "calls" && s.calls.some((c) => c.status === "fail"));
  const lastStep = view.steps.length - 1;
  const line = (s: Step, i: number) => <StepLine key={i} step={s} live={live} thinkingNow={!hasReply && live && isLast && run.state === "think" && i === lastStep} />;
  const isKept = (s: Step) => s.kind === "ask" || s.kind === "safeguard";
  const processSteps = view.steps.flatMap((s, i) => (hasReply && isKept(s) ? [] : [line(s, i)]));
  // Once the reply starts the process folds, but questions and Safeguard cards stay in view above it.
  const keptAsks = hasReply ? view.steps.flatMap((s, i) => (isKept(s) ? [line(s, i)] : [])) : [];

  return (
    <>
      {turn.compaction && <CompactionNote mark={turn.compaction} />}
      {turn.user.text && (
        <div className="msg user">
          <div className="bubble">
            {turn.user.images?.map((im, i) => (
              <ImageZoom key={i} items={userImages} index={i} className="att-zoom">
                <img className="att" alt="" src={`data:${im.mimeType};base64,${im.data}`} />
              </ImageZoom>
            ))}
            {turn.user.text}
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
            <Ring state={ring} level={level} />
          </div>
          <div className="body">
            {processSteps.length > 0 &&
              (hasReply ? (
                <Fold className={`proc${failedCall ? " err" : ""}`} summary={parts.join(t("sep.parts")) || t("turn.process")}>
                  <div className="plist">{processSteps}</div>
                </Fold>
              ) : (
                <div className="proc live">
                  <div className="plist">{processSteps}</div>
                </div>
              ))}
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
            {errorText && <div className="errline">{errorText}</div>}
          </div>
        </div>
      )}
    </>
  );
});
