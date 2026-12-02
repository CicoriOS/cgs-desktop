import type { AccountSnapshot } from "../core/types";
import { useT } from "../i18n";

/** The wallet balance of the signed-in CGS account. */
export function UsageCard({ account }: { account: AccountSnapshot; now?: number }) {
  const t = useT();
  return (
    <div id="usage" className={account.stale ? "stale" : undefined} title={account.stale ? t("acct.stale") : undefined}>
      <div className="usage-head">
        <span className="usage-badge">CGS</span>
        <span className="usage-plan">{t("acct.balance")}</span>
        {account.stale && <i className="usage-stale" aria-label={t("acct.stale")} />}
      </div>
      <div className="usage-line">
        <span className="usage-balance">
          <span className="usage-value">{account.balance || "—"}</span>
        </span>
      </div>
    </div>
  );
}
