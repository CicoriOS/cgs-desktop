import type { ThirdPartyQuotaSnapshot } from "../core/types";
import { useT } from "../i18n";
import { providerLogo } from "./provider-logos";

export function ThirdPartyQuotaList({ quotas, now }: { quotas?: readonly ThirdPartyQuotaSnapshot[]; now: number }) {
  const t = useT();
  return quotas?.map(({ providerId, displayName, plan, stale, windows }) => {
    if (!windows.length) return null;
    const logo = providerLogo(providerId);
    return (
      <div className="provider-quota" key={providerId}>
        <div className="usage-head">
          {logo ? <img src={logo} alt="" /> : <span className="usage-badge" aria-hidden="true">{displayName.slice(0, 1)}</span>}
          {stale && <i className="usage-stale" aria-label={t("acct.stale")} title={t("acct.stale")} />}
        </div>
        {windows.map(({ id, label, usedPercent, remainingPercent, resetAt }) => {
          const minutes = resetAt === undefined ? undefined : Math.max(0, Math.ceil((resetAt - now) / 60_000));
          const reset = minutes === undefined ? undefined : t("acct.quotaReset", { h: Math.floor(minutes / 60), m: minutes % 60 });
          return (
            <div key={id} title={reset}>
              <div className="usage-line"><span>{label}</span><span className="usage-pct">{t("acct.quotaRemaining", { n: remainingPercent })}</span></div>
              <div className="usage-bar" data-tone={usedPercent >= 80 ? "high" : usedPercent >= 50 ? "warn" : undefined} aria-hidden="true">
                <i style={{ width: `${usedPercent}%` }} />
              </div>
            </div>
          );
        })}
      </div>
    );
  });
}
