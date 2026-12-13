import { Settings } from "lucide-react";
import { useContext } from "react";
import { deviceLabel, DeviceMenu, Devices } from "./DeviceMenu";
import type { ClientState } from "../core/types";
import { useT } from "../i18n";
import { AccountAvatar } from "../ui/AccountAvatar";
import { desktop } from "../ui/desktop";
import { InstantQuota } from "../ui/InstantQuota";
import { ThirdPartyQuotaList } from "../ui/ThirdPartyQuotaList";
import { UsageCard } from "../ui/UsageCard";
import { CloudQuotas } from "./CloudQuotas";
import { coreBadge, useCoreUpdate } from "./core-update";
import { updateBadge, useUpdaterStatus } from "./updater";

/**
 * The bottom of the sidebar in the desktop app: the CGS balance and plan, then who is signed in (picture and name) with the
 * settings button on the right. The browser's footer (`ui/AccountFooter.tsx`) shows the usage only.
 */
export default function DesktopAccountFooter({ now, onOpenSettings, account, providerQuotas }: Pick<ClientState, "account" | "providerQuotas"> & { now: number; onOpenSettings: () => void }) {
  const t = useT();
  const devices = useContext(Devices);
  const label = deviceLabel(devices);
  const user = label ? devices?.local.account : account;
  const identity = user && "displayName" in user ? user : account;
  const update = useUpdaterStatus();
  const core = useCoreUpdate();
  const loading = account === undefined && providerQuotas === undefined && desktop?.host !== undefined;

  return (
    <>
      <ThirdPartyQuotaList quotas={providerQuotas} now={now} local={!label} />
      <CloudQuotas account={account} sidebar />
      {account && <UsageCard account={account} now={now} />}
      <InstantQuota account={account} sidebar />
      <div id="side-user">
        <DeviceMenu>
        {identity ? (
          <>
            <AccountAvatar name={identity.displayName || identity.email || "CGS"} url={identity.avatarUrl} />
            <span className="user-name" title={identity.email || identity.displayName}>
              {identity.displayName || identity.email}
              {label && <small>{label}</small>}
            </span>
          </>
        ) : label ? <span className="user-name">{label}</span> : loading ? (
          // The desktop is signed in by the time it shows the app; the snapshot just has not arrived yet.
          <>
            <span className="avatar skeleton" aria-hidden="true" />
            <span className="user-name"><span className="skeleton skeleton-name" role="status" aria-label={t("acct.loading")} /></span>
          </>
        ) : (
          <span className="user-name">{t("side.settings")}</span>
        )}
        </DeviceMenu>
        {!label && <button type="button" className="gear" title={t("side.settings")} aria-label={t("side.settings")} onClick={onOpenSettings}>
          <Settings className="i" />
          {/* ADR 0046 §6: the update is only announced here; installing stays a user action in the settings screen. */}
          {updateBadge(update) || coreBadge(core) ? <span className="gear-dot" aria-hidden="true" data-update-badge /> : null}
        </button>}
      </div>
    </>
  );
}
