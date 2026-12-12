import { ChevronDown } from "lucide-react";
import { useState } from "react";
import type { AccountSnapshot } from "../core/types";
import { useLocale, useT } from "../i18n";
import { QuotaBar } from "../ui/QuotaBar";

const PROVIDERS = { codex: "Codex", claude: "Claude", antigravity: "Antigravity", workbuddy: "WorkBuddy", kiro: "Kiro" };

export function CloudQuotas({ account, sidebar = false }: { account?: AccountSnapshot; sidebar?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const [expanded, setExpanded] = useState(true);
  const pools = account?.subscriptionPools;
  if (!account || !pools?.length) return null;
  const windows: Record<string, string> = {
    "5h": t("time.hour", { n: 5 }), weekly: t("acct.cloudWeekly"), general: t("acct.cloudGeneral"),
    "weekly-opus": `Opus · ${t("acct.cloudWeekly")}`, "weekly-sonnet": `Sonnet · ${t("acct.cloudWeekly")}`,
  };
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const stamp = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return <section className={sidebar ? "cloud-quotas sidebar-subscriptions" : "cloud-quotas set-card"}>
    <button className="usage-head" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <span className="usage-plan">{t("acct.cloudQuotas")}</span>
      {account.stale && <i className="usage-stale" title={t("acct.stale")} aria-label={t("acct.stale")} />}
      {expanded && <span>{t("acct.cloudRemaining")}</span>}
      <ChevronDown className="i" />
    </button>
    {expanded && <div className="cloud-pools">
      {pools.map((pool) => {
        const name = PROVIDERS[pool.provider];
        return <div key={pool.provider} className="cloud-pool">
          {!pool.windows.length && <div className="usage-line"><b>{name}</b><span>{t("stats.unknown")}</span></div>}
          {pool.windows.map(({ id, status, remainingPercent, nextResetAt, observedAt }) => {
            const label = windows[id] ?? id;
            const known = status !== "unknown" && remainingPercent !== undefined;
            return <div className="cloud-window" key={id} title={observedAt ? t("acct.cloudObserved", { date: stamp.format(Date.parse(observedAt)) }) : undefined}>
              <div className="usage-line">
                <span><b>{name}</b> · {label}</span>
                {status === "partial" && <span className="cloud-note">{t("acct.cloudPartial")}</span>}
                {status === "stale" && <span className="cloud-note">{t("acct.cloudStale")}</span>}
                <span className="usage-value">{known ? percent.format(remainingPercent / 100) : t("stats.unknown")}</span>
              </div>
              {known && <QuotaBar label={`${name} ${label}`} remaining={remainingPercent} />}
              {nextResetAt && <time dateTime={nextResetAt}>{t("acct.cloudReset", { date: stamp.format(Date.parse(nextResetAt)) })}</time>}
            </div>;
          })}
        </div>;
      })}
    </div>}
  </section>;
}
