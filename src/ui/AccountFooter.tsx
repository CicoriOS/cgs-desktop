import { useClientState } from "./client-context";
import { ThirdPartyQuotaList } from "./ThirdPartyQuotaList";
import { UsageCard } from "./UsageCard";

/**
 * Read-only device quotas and CGS balance. Account identity and settings stay in the desktop footer.
 */
export function AccountFooter({ now }: { now: number }) {
  const account = useClientState((s) => s.account);
  const quotas = useClientState((s) => s.providerQuotas);
  return <>
    <ThirdPartyQuotaList quotas={quotas} now={now} />
    {account && <UsageCard account={account} now={now} />}
  </>;
}
