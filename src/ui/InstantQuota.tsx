import { RefreshCw } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { AccountSnapshot } from "../core/types";
import { useLocale, useT, type MessageKey } from "../i18n";
import { useActions, useClientState, useReadOnly, useReconnecting } from "./client-context";
import { QuotaBar } from "./QuotaBar";

const STATUS: Record<string, MessageKey> = {
  available: "instant.available", exhausted: "instant.exhausted", recharge_required: "instant.rechargeRequired",
  suspended: "instant.suspended", budget_paused: "instant.budgetPaused", unavailable: "instant.unavailable",
};

function RefreshTime({ seconds, countdown }: { seconds?: number; countdown?: "sidebar" | "usage" }) {
  const t = useT();
  const locale = useLocale();
  const date = new Date((seconds ?? NaN) * 1000);
  if (!seconds || seconds < 0 || !Number.isFinite(date.getTime())) return t("instant.refreshAt", { date: t("stats.unknown") });
  const stamp = date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  const label = t("instant.refreshAt", { date: stamp });
  if (!countdown) return <time dateTime={date.toISOString()}>{label}</time>;
  return <time className="instant-countdown" dateTime={date.toISOString()} title={label}>
    <RefreshCountdown key={seconds} seconds={seconds} />
    {countdown === "usage" && <span>{stamp}</span>}
  </time>;
}

function RefreshCountdown({ seconds }: { seconds: number }) {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  const left = seconds - Math.floor(now / 1000);
  const running = left > 0;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (!running) return t("instant.refreshPending");
  const days = Math.floor(left / 86400);
  const clock = [Math.floor(left / 3600) % 24, Math.floor(left / 60) % 60, left % 60]
    .map((n) => String(n).padStart(2, "0")).join(":");
  const duration = days > 0 ? `${t("time.day", { n: days })} ${clock}` : clock;
  return t("instant.refreshIn", { duration });
}

export function InstantQuota({ account, sidebar = false }: { account?: AccountSnapshot; sidebar?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const actions = useActions();
  const instant = useClientState((s) => s.model?.capabilities?.instant === true);
  const choice = useClientState((s) => s.instantQuotaChoice);
  const writable = useClientState((s) => s.control?.you === true && s.connection === "ready");
  const readOnly = useReadOnly();
  const quota = account?.instant;
  const status = choice?.state.status ?? quota?.status ?? (account?.instant === null ? "unavailable" : undefined);
  const nextRefreshAt = choice?.state.nextRefreshAt ?? quota?.nextRefreshAt;
  const watch = sidebar && (!!quota || instant);

  // The sidebar drives refreshes; usage panels share the same request.
  useEffect(() => {
    if (!watch) return;
    const wake = () => {
      if (document.visibilityState !== "hidden") void actions.refreshAccount(true);
    };
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [actions, watch]);
  useEffect(() => {
    if (!watch || !nextRefreshAt || !Number.isFinite(nextRefreshAt)) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const left = nextRefreshAt * 1000 - Date.now();
      if (left <= 0) void actions.refreshAccount(true);
      else timer = setTimeout(schedule, Math.min(left, 2_147_483_647));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [actions, nextRefreshAt, watch]);

  if (!quota && !instant) return null;
  const percent = quota?.quotaPercent;
  const label = status && Object.hasOwn(STATUS, status) ? STATUS[status]! : "stats.unknown";
  const showPercent = typeof percent === "number" && percent >= 0 && percent <= 100 && (!choice || quota?.status === "exhausted");
  return <section className="instant-quota" aria-label={t("instant.quota")}>
    <div className="usage-head">
      <b className="usage-plan">{t("instant.quota")}</b>
      {account?.stale && <i className="usage-stale" title={t("acct.stale")} aria-label={t("acct.stale")} />}
      {showPercent && <b className="usage-value">{new Intl.NumberFormat(locale, { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(percent / 100)}</b>}
      <button type="button" className="icon instant-refresh" title={t("instant.refresh")} aria-label={t("instant.refresh")}
        onClick={(event) => {
          if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
          event.currentTarget.querySelector("svg")?.animate?.(
            [{ transform: "rotate(0turn)" }, { transform: "rotate(1turn)" }],
            { duration: 450, easing: "ease-out", composite: "add" },
          );
        }}>
        <RefreshCw className="i" />
      </button>
    </div>
    {showPercent && <QuotaBar label={t("instant.quota")} remaining={percent} />}
    <div className="instant-quota-status">
      <span>{t(label)}</span>
      <RefreshTime seconds={nextRefreshAt} countdown={sidebar ? "sidebar" : "usage"} />
    </div>
    {instant && status === "exhausted" && !choice && writable && !readOnly && <button type="button" className="instant-review" onClick={() => void actions.reviewInstantQuota()}>{t("instant.review")}</button>}
  </section>;
}

export function InstantQuotaDecision({ active }: { active: boolean }) {
  const t = useT();
  const id = useId();
  const actions = useActions();
  const choice = useClientState((s) => s.instantQuotaChoice);
  const ready = useClientState((s) => s.model?.capabilities?.instant === true && s.connection === "ready" && s.control?.you === true && !s.dialogs.length);
  const busy = useClientState((s) => s.run.streaming || s.compacting);
  const readOnly = useReadOnly();
  const reconnecting = useReconnecting();
  const [switching, setSwitching] = useState(false);
  const target = choice?.state.mainAgent;
  if (!active || !ready || readOnly || reconnecting || !choice) return null;
  if (choice.dismissed) return <div className="instant-waiting" role="status">
    {t("instant.exhausted")} <RefreshTime seconds={choice.state.nextRefreshAt} />
    <button type="button" onClick={() => void actions.reviewInstantQuota()}>{t("instant.review")}</button>
  </div>;
  return <div className="dlg-wrap">
    <div className="dlg" role="alertdialog" aria-labelledby={id} aria-describedby={id + "-body"} onKeyDown={(event) => {
      if (event.key === "Escape" && !switching) { event.preventDefault(); actions.waitForInstantRefresh(); }
    }}>
      <div id={id} className="dlg-title">{t("instant.exhausted")}</div>
      <div id={id + "-body"} className="dlg-body instant-decision-body">
        <p><RefreshTime seconds={choice.state.nextRefreshAt} /></p>
        <p>{target ? t("instant.mainTarget", { model: target.provider + "/" + target.modelId }) : t("instant.noTarget")}</p>
        {target && <p>{t("instant.switchBilling")}</p>}
      </div>
      <div className="dlg-btns instant-decision-buttons">
        <button type="button" className="primary" autoFocus disabled={switching} onClick={actions.waitForInstantRefresh}>{t("instant.wait")}</button>
        <button type="button" disabled={!target || busy || switching} onClick={() => {
          if (!target) return;
          setSwitching(true);
          void actions.switchInstantToMain(target).finally(() => setSwitching(false));
        }}>{t("instant.switch")}</button>
      </div>
    </div>
  </div>;
}
