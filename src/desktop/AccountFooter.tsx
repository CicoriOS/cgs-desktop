import { Settings } from "lucide-react";
import { useT } from "../i18n";
import { AccountAvatar } from "../ui/AccountAvatar";
import { useClientState } from "../ui/client-context";
import { desktop } from "../ui/desktop";
import { NATIVE_PROVIDERS, type PreviewSignIns } from "../ui/provider-preview";
import { UsageCard } from "../ui/UsageCard";
import { coreBadge, useCoreUpdate } from "./core-update";
import { updateBadge, useUpdaterStatus } from "./updater";

/** Preview rows of the native providers a user has "signed in" to in the settings preview. */
function ProviderPreviews({ signIns }: { signIns?: PreviewSignIns }) {
  const t = useT();
  if (!signIns) return null;
  return NATIVE_PROVIDERS.map(({ id, name, logo, plan }) => signIns[id] ? (
    <div className="side-provider-preview" key={id}>
      <span className="providers-brand"><img src={`${import.meta.env.BASE_URL}${logo}`} alt="" />{name}</span>
      <small>{plan} · {t("set.providers.previewLabel")}</small>
    </div>
  ) : null);
}

/**
 * The bottom of the sidebar in the desktop app: the CGS balance and plan, then who is signed in (picture and name) with the
 * settings button on the right. The browser's footer (`ui/AccountFooter.tsx`) shows the usage only.
 */
export default function DesktopAccountFooter({ now, onOpenSettings, previewSignIns }: { now: number; onOpenSettings: () => void; previewSignIns?: PreviewSignIns }) {
  const t = useT();
  const account = useClientState((s) => s.account);
  const update = useUpdaterStatus();
  const core = useCoreUpdate();
  const loading = account === undefined && desktop?.host !== undefined;

  return (
    <>
      <ProviderPreviews signIns={previewSignIns} />
      {account && <UsageCard account={account} now={now} />}
      <div id="side-user">
        {account ? (
          <>
            <AccountAvatar name={account.displayName || account.email || "CGS"} url={account.avatarUrl} />
            <span className="user-name" title={account.email || account.displayName}>
              {account.displayName || account.email}
            </span>
          </>
        ) : loading ? (
          // The desktop is signed in by the time it shows the app; the snapshot just has not arrived yet.
          <>
            <span className="avatar skeleton" aria-hidden="true" />
            <span className="user-name"><span className="skeleton skeleton-name" role="status" aria-label={t("acct.loading")} /></span>
          </>
        ) : (
          <span className="user-name">{t("side.settings")}</span>
        )}
        <button type="button" className="gear" title={t("side.settings")} aria-label={t("side.settings")} onClick={onOpenSettings}>
          <Settings className="i" />
          {/* ADR 0046 §6: the update is only announced here; installing stays a user action in the settings screen. */}
          {updateBadge(update) || coreBadge(core) ? <span className="gear-dot" aria-hidden="true" data-update-badge /> : null}
        </button>
      </div>
    </>
  );
}
