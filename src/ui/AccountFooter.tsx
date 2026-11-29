import { useClientState } from "./client-context";
import { UsageCard } from "./UsageCard";

/**
 * The bottom of the sidebar in the browser (the PWA and the local web client): the usage of the CGS account and nothing
 * else. No user row and no settings button (the settings screen is the desktop's); with no usage to show (an older device,
 * or none signed in) the corner stays empty. The desktop app has its own footer (`desktop/AccountFooter.tsx`).
 */
export function AccountFooter({ now }: { now: number }) {
  const account = useClientState((s) => s.account);
  return account ? <UsageCard account={account} now={now} /> : null;
}
