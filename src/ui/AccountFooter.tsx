import { Settings } from "lucide-react";
import { useT } from "../i18n";
import { useClientState } from "./client-context";
import { FEATURES } from "./features";
import type { PreviewSignIns } from "./provider-preview";
import { ProviderPreviews, UsageCard } from "./UsageCard";

/**
 * The bottom of the sidebar in the browser (the PWA and the local web client): the usage of the CGS account and the settings
 * button on its first row. There is no signed-in user row; the account is the one the page was opened with, and the usage
 * is what this corner is for. The desktop app has its own footer (`desktop/AccountFooter.tsx`).
 * Settings stays reachable when the device reports no account (an older device, or none signed in).
 */
export function AccountFooter({ now, onOpenSettings, previewSignIns }: { now: number; onOpenSettings: () => void; previewSignIns?: PreviewSignIns }) {
  const t = useT();
  const account = useClientState((s) => s.account);
  const gear = FEATURES.settings && (
    <button type="button" className="gear" title={t("side.settings")} aria-label={t("side.settings")} onClick={onOpenSettings}>
      <Settings className="i" />
    </button>
  );

  return (
    <>
      <ProviderPreviews signIns={previewSignIns} />
      {account ? <UsageCard account={account} now={now} action={gear} /> : gear && <div id="side-user" className="gear-only">{gear}</div>}
    </>
  );
}
