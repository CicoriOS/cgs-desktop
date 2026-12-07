import { useEffect, useMemo, useState } from "react";
import type { RunProgress } from "../core/types";
import type { MessageKey } from "../i18n";
import { useT } from "../i18n";
import { useClientState } from "./client-context";
import { CloseIcon } from "./icons";
import { Ring } from "./ring";

const COMPACTION_REASONS: Record<string, MessageKey> = {
  threshold: "run.compaction.reason.threshold",
  overflow: "run.compaction.reason.overflow",
  idle: "run.compaction.reason.idle",
  incomplete: "run.compaction.reason.incomplete",
};
/** The `/compact <mode>` subcommands the client knows a name for; anything else is shown as omp sent it. */
const COMPACT_MODES: Record<string, MessageKey> = {
  snapcompact: "compact.mode.snapcompact",
  soft: "compact.mode.soft",
  remote: "compact.mode.remote",
  handoff: "compact.mode.handoff",
};

/** Keeps the capsule and the retry detail in sync with a single clock. */
export function useRunStatus(expanded: boolean, active: boolean, conversation: string) {
  const t = useT();
  const progress = useClientState((s) => s.progress);
  const autoCompactReason = useClientState((s) => s.autoCompactReason);
  const { compaction, retry, fallback, warming, goal, warnings, statuses } = progress;
  const statusText = useMemo(() => Object.values(statuses).join(" · "), [statuses]);
  const [dismissed, setDismissed] = useState<{ conversation: string; warnings: number }>();
  const showWarnings = warnings > 0 && (dismissed?.conversation !== conversation || dismissed.warnings !== warnings);
  // A history reload can restart the warning counter.
  useEffect(() => {
    if (warnings === 0) setDismissed(undefined);
  }, [warnings]);

  const [now, setNow] = useState(() => Date.now());
  const deadline = retry?.delayMs ? retry.startedAt + retry.delayMs : undefined;
  useEffect(() => {
    if (deadline === undefined || !active) return;
    const started = Date.now();
    setNow(started);
    if (started >= deadline) return;
    const timer = setInterval(() => {
      const tick = Date.now();
      setNow(tick);
      if (tick >= deadline) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [deadline, active]);

  const retryLabel = retry && t("run.retry", { attempt: retry.attempt, max: retry.maxAttempts });
  const left = deadline === undefined ? 0 : Math.max(0, Math.ceil((deadline - Math.max(now, retry?.startedAt ?? 0)) / 1000));
  const retryTime = retry && (left ? t("run.retry.countdown", { n: left }) : t("run.retry.now"));
  const compactionLabel = compaction
    ? t(compaction.kind === "auto" ? "run.compaction.auto" : "run.compaction.manual")
    : autoCompactReason ? t("compact.running") : undefined;
  const fallbackLabel = fallback && t(fallback.ok ? "run.fallback.ok" : "run.fallback", { model: fallback.to });
  const warmingLabel = warming && t("run.warming");
  const goalLabel = goal && t("run.goal", { goal: goal.objective });
  const summary = retryLabel ? `${retryLabel} · ${retryTime}` :
    compactionLabel || warmingLabel || fallbackLabel || (showWarnings ? t("dock.configWarnings") : "") || goalLabel || statusText;
  if (!expanded || !summary) return { summary, body: null };

  const reasonKey = compaction?.kind === "auto" && compaction.reason ? COMPACTION_REASONS[compaction.reason] : undefined;
  const modeKey = compaction?.kind === "manual" && compaction.mode ? COMPACT_MODES[compaction.mode] : undefined;
  return {
    summary,
    body: (
      <div className="run-card" role="status">
        {compactionLabel && (
          <div className="run-row" data-kind="compaction">
            <Ring small state="work" level="auto" />
            <span className="run-text">{[
              compactionLabel,
              reasonKey ? t(reasonKey) : compaction?.kind === "auto" ? compaction.reason : undefined,
              modeKey ? t(modeKey) : compaction?.kind === "manual" ? compaction.mode : undefined,
              autoCompactReason,
            ].filter(Boolean).join(" · ")}</span>
          </div>
        )}
        {retry && (
          <div className="run-row" data-kind="retry">
            <Ring small state="work" level="auto" />
            <b>{retryLabel}</b>
            <span className="run-count">{retryTime}</span>
            {retry.reason && <span className="run-reason">{retry.reason}</span>}
          </div>
        )}
        {fallback && fallbackLabel && (
          <div className="run-row" data-kind="fallback">
            <span className="run-text">{[fallbackLabel, fallback.from && t("run.fallback.from", { from: fallback.from }), fallback.reason].filter(Boolean).join(" · ")}</span>
          </div>
        )}
        {warmingLabel && (
          <div className="run-row" data-kind="warming">
            <Ring small state="work" level="auto" />
            <span className="run-text">{warmingLabel}</span>
          </div>
        )}
        {goalLabel && (
          <div className="run-row" data-kind="goal">
            <span className="run-text">{goalLabel}</span>
          </div>
        )}
        {statusText && (
          <div className="run-row" data-kind="status">
            <span className="run-text">{statusText}</span>
          </div>
        )}
        {showWarnings && (
          <div className="run-row warn" data-kind="warnings">
            <span className="run-text">{t("run.configWarnings")}</span>
            <button type="button" className="run-close" title={t("run.dismiss")} aria-label={t("run.dismiss")} onClick={() => setDismissed({ conversation, warnings })}>
              <CloseIcon />
            </button>
          </div>
        )}
      </div>
    ),
  };
}

const FRACTION = /(\d+)\s*\/\s*(\d+)/;
const PERCENT = /(\d{1,3}(?:\.\d+)?)\s*%/;

/** A widget is plain text; a "96/128" or "80%" in it is read as how far along it is. */
export function widgetPercent(lines: readonly string[]): number | undefined {
  for (const re of [FRACTION, PERCENT]) {
    for (const line of lines) {
      const m = re.exec(line);
      if (!m) continue;
      const ratio = re === FRACTION ? (Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : NaN) : Number(m[1]) / 100;
      if (Number.isFinite(ratio)) return Math.round(100 * Math.min(1, Math.max(0, ratio)));
    }
  }
  return undefined;
}

export function RunWidget({ widget, percent }: { widget: RunProgress["widgets"][number]; percent?: number }) {
  const [title, ...rest] = widget.lines;
  return (
    <div className="run-widget" data-widget={widget.key}>
      {rest.length > 0 && <div className="rw-body">{rest.join("\n")}</div>}
      {percent !== undefined && (
        <div className="rw-bar" role="progressbar" aria-label={title || widget.key} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <i style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  );
}
