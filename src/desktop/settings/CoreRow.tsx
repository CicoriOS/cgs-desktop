import { useT } from "../../i18n";
import { desktop } from "../../ui/desktop";
import { useCoreUpdate } from "../core-update";

/**
 * The core's row (ADR 0058): its version, a button that checks GitHub for a newer release, and, once one is known, a button
 * that upgrades. Checking only informs; the upgrade is the user's click (and a confirmation from the shell).
 */
export function CoreRow({ version, disabled }: { version: string; disabled: boolean }) {
  const t = useT();
  const api = desktop?.core;
  const status = useCoreUpdate();
  const phase = status?.phase ?? "idle";
  const busy = phase === "checking" || phase === "upgrading";
  const note =
    phase === "available" ? t("set.ui.updateAvailable", { version: status?.latest ?? "?" })
    : phase === "current" ? t("set.ui.upToDate", { version: status?.current ?? version })
    : phase === "error" ? t("set.core.error", { error: status?.error ?? "?" })
    : phase === "checking" ? t("set.core.checking")
    : phase === "upgrading" ? t("set.core.upgrading")
    : "";
  return (
    <div className="set-row" data-core-update={phase}>
      <div className="set-text-col">
        <div className="set-label">{t("set.row.core")}</div>
        <div className="set-desc">{version}</div>
        <div className="set-desc">{t("set.row.core.d")}</div>
        {note && <div className="set-desc" role="status">{note}</div>}
      </div>
      {api && phase !== "unmanaged" && (phase === "available"
        ? <button type="button" className="set-btn" disabled={disabled || busy} onClick={() => void api.upgrade()}>{t("set.core.upgrade", { version: status?.latest ?? "" })}</button>
        : <button type="button" className="set-btn" disabled={disabled || busy} onClick={() => void api.check()}>{t("set.row.checkUpdate")}</button>)}
    </div>
  );
}
