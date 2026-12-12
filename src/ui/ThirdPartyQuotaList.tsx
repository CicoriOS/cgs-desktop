import { ChevronDown } from "lucide-react";
import { useState } from "react";
import type { ThirdPartyQuotaSnapshot } from "../core/types";
import { useT } from "../i18n";
import { QuotaBar } from "./QuotaBar";
import { providerLogo } from "./provider-logos";

export function ThirdPartyQuotaList({ quotas, now, local = false }: { quotas?: readonly ThirdPartyQuotaSnapshot[]; now: number; local?: boolean }) {
  const t = useT();
  const [expanded, setExpanded] = useState(true);
  if (!quotas?.some(q => q.windows.length)) return null;
  const rows = quotas.map((quota, index) => quota.windows.length > 0 &&
    <ProviderQuota key={`${quota.providerId}:${quota.email ?? ""}:${index}`} quota={quota} now={now} local={local} />);
  if (!local) return rows;
  return <section className="local-quotas sidebar-subscriptions">
    <button className="usage-head" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <span className="usage-plan">{t("acct.localQuotas")}</span>
      <ChevronDown className="i" />
    </button>
    <div hidden={!expanded}>{rows}</div>
  </section>;
}

function ProviderQuota({ quota, now, local }: { quota: ThirdPartyQuotaSnapshot; now: number; local: boolean }) {
  const t = useT();
  const [expanded, setExpanded] = useState(true);
  const { providerId, displayName, email, plan, stale, windows } = quota;
  const logo = providerLogo(providerId);
  const identity = local && email ? email : displayName;
  const header = <>
    {logo ? <img src={logo} alt={displayName} /> : <span className="usage-badge">{displayName.slice(0, 1)}</span>}
    <span className="usage-plan">{identity}</span>
    {plan && <span className="local-plan">{plan}</span>}
    {stale && <i className="usage-stale" aria-label={t("acct.stale")} title={t("acct.stale")} />}
  </>;
  return <div className="provider-quota">
    {local ? <button type="button" className="usage-head" aria-expanded={expanded}
      title={[displayName, email, plan].filter(Boolean).join(" · ")} onClick={() => setExpanded(!expanded)}>
      {header}<ChevronDown className="i" />
    </button> : <div className="usage-head">{header}</div>}
    {expanded && windows.map(({ id, label, remainingPercent, resetAt }) => {
      const minutes = resetAt === undefined ? undefined : Math.max(0, Math.ceil((resetAt - now) / 60_000));
      const reset = minutes === undefined ? undefined : t("acct.quotaReset", { h: Math.floor(minutes / 60), m: minutes % 60 });
      return (
        <div key={id} title={reset}>
          <div className="usage-line"><span>{label}</span><span className="usage-pct">{t("acct.quotaRemaining", { n: remainingPercent })}</span></div>
          <QuotaBar label={`${identity} · ${label}`} remaining={remainingPercent} />
        </div>
      );
    })}
  </div>;
}
