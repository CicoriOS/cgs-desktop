import { useEffect, useState } from "react";
import { useActions, useClientState, useReadOnly } from "./client-context";
import { CompactSplit } from "./CompactButton";
import { InstantQuota } from "./InstantQuota";
import { formatCost, formatPercent, formatTokens } from "./format";
import { cacheHitRate, type ContextGauge, fill, type StatsView, type Tokens } from "../core/stats";
import { useT } from "../i18n";

const REFRESH_MS = 4000;

function Bar({ gauge }: { gauge: ContextGauge }) {
  const t = useT();
  const f = fill(gauge);
  if (f === undefined) return <span className="muted">{t("stats.unknown")}</span>;
  const left = (gauge.window ?? 0) - (gauge.used ?? 0);
  return (
    <div className="gauge" title={`${formatTokens(gauge.used ?? 0)} / ${formatTokens(gauge.window ?? 0)}`}>
      <div className={f > 0.85 ? "bar hot" : "bar"} role="progressbar" aria-valuenow={Math.round(f * 100)} aria-valuemin={0} aria-valuemax={100}>
        <i style={{ width: `${f * 100}%` }} />
      </div>
      <span className="pct">{formatPercent(f)}</span>
      <span className="muted left">{formatTokens(Math.max(0, left))}</span>
    </div>
  );
}

function Counts({ u }: { u: Tokens }) {
  const t = useT();
  const hit = cacheHitRate(u);
  return (
    <div className="st-counts">
      <span>{t("stats.input")} <b>{formatTokens(u.input)}</b></span>
      <span>{t("stats.output")} <b>{formatTokens(u.output)}</b></span>
      <span>{t("stats.cacheRead")} <b>{formatTokens(u.cacheRead)}</b></span>
      <span>{t("stats.cacheWrite")} <b>{formatTokens(u.cacheWrite)}</b></span>
      <span>{t("stats.hit")} <b>{hit === undefined ? "–" : formatPercent(hit)}</b></span>
      <span>{t("stats.cost")} <b>{formatCost(u.cost)}</b></span>
    </div>
  );
}

/** Usage of the current session: tokens and cost per model, cache hit rate, how full each agent's context window is. */
export function StatsPanel({ active = true }: { active?: boolean }) {
  const t = useT();
  const actions = useActions();
  const readOnly = useReadOnly();
  const account = useClientState((s) => s.account);
  const instant = useClientState((s) => s.model?.capabilities?.instant === true);
  const streaming = useClientState((s) => s.run.streaming);
  const compacting = useClientState((s) => s.compacting);
  const turnsCount = useClientState((s) => s.turns.length);
  const runningSubagents = useClientState((s) => s.subagents.some((sub) => sub.status === "running" || sub.status === "pending"));
  const busy = streaming || compacting || runningSubagents;
  const [view, setView] = useState<StatsView>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
    const schedule = () => {
      clearTimeout(timer);
      if (!live || !busy || !isVisible()) return;
      timer = setTimeout(() => {
        void load();
      }, REFRESH_MS);
    };
    const load = async () => {
      try {
        const v = await actions.loadStats();
        if (!live) return;
        setView(v);
        setFailed(false);
      } catch {
        if (live) setFailed(true);
      } finally {
        schedule();
      }
    };
    const onVisibility = () => {
      if (!live) return;
      if (isVisible()) void load();
      else clearTimeout(timer);
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [actions, active, busy, instant, turnsCount]);

  return (
    <div className="stats-pane">
      <div className="st-body">
        <InstantQuota account={account} />
        {!view && <div className="right-note">{failed ? t("stats.failed") : t("right.loading")}</div>}
        {view && (
          <>
            {!instant && view.total && <section>
              <h4>{t("stats.total")}</h4>
              <Counts u={view.total} />
            </section>}
            {(view.rows.length > 0 || (!instant && view.other)) && <section>
              <h4>{t("stats.models")}</h4>
              {view.rows.map((r) => (
                <div key={r.model} className="st-model">
                  <div className="st-name">
                    <span>{r.model}</span>
                    <span className="muted">{t("stats.requests", { n: r.requests })}</span>
                  </div>
                  <Counts u={r} />
                </div>
              ))}
              {!instant && view.other && (
                <div className="st-model">
                  <div className="st-name">
                    <span>{t("stats.other")}</span>
                  </div>
                  <Counts u={view.other} />
                </div>
              )}
              <div className="muted note">{t("stats.costNote")}</div>
            </section>}
            <section>
              <div className="st-head">
                <h4>{t("stats.context")}</h4>
                {!readOnly && <CompactSplit />}
              </div>
              <div className="st-agent">
                <span className="st-name">{t("stats.main")}</span>
                {instant ? <span className="muted">{t("stats.unknown")}</span> : <Bar gauge={view.main} />}
              </div>
              {view.subagents.length === 0 && <div className="muted">{t("stats.noSubagents")}</div>}
              {view.subagents.map((s) => (
                <div key={s.id} className="st-agent" title={s.description}>
                  <span className="st-name">
                    {s.agent} <span className="muted">{s.status}</span>
                  </span>
                  <Bar gauge={s} />
                </div>
              ))}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
