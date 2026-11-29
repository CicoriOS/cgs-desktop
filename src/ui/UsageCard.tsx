import { useT } from "../i18n";
import type { AccountSnapshot } from "../core/types";
import { badgeText, percentText, planTimeText, planTitle, usedPercent } from "./account";
import { UsageMeter } from "./UsageMeter";

/** The balance and plan of the signed-in CGS account. */
export function UsageCard({ account, now }: { account: AccountSnapshot; now: number }) {
  const t = useT();
  const sub = account.subscriptions[0];
  const percent = sub ? usedPercent(sub) : 0;
  const when = sub ? planTimeText(sub, now) : "";
  return (
    <div id="usage" className={account.stale ? "stale" : undefined} title={account.stale ? t("acct.stale") : undefined}>
      <div className="usage-head">
        <span className="usage-badge">{badgeText(account)}</span>
        <span className="usage-plan">{planTitle(account)}</span>
        {account.stale && <i className="usage-stale" aria-label={t("acct.stale")} />}
      </div>
      <div className="usage-line">
        <span className="usage-balance">
          {t("acct.balance")} <span className="usage-value">{account.balance || "—"}</span>
        </span>
        {sub && <span className="usage-pct usage-value">{sub.unlimited ? t("acct.unlimited") : percentText(percent)}</span>}
      </div>
      {sub && !sub.unlimited && (
        <UsageMeter used={percent} label={sub.planTitle || t("acct.subscription")} />
      )}
      {sub && (
        <div className="usage-meta">
          <span className="usage-value">{sub.unlimited ? t("acct.used", { used: sub.usedDisplay || String(sub.amountUsed) }) : `${sub.usedDisplay || sub.amountUsed} / ${sub.totalDisplay || sub.amountTotal}`}</span>
          {when && <span>{when}</span>}
        </div>
      )}
    </div>
  );
}
