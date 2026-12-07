import { useEffect, useId, useState } from "react";
import { APPROVAL_MODES, type ApprovalMode, type SettingsApi } from "../../core/settings";
import { useT } from "../../i18n";
import { useReadOnly } from "../../ui/client-context";
import { cx } from "../../ui/format";
import { type SafeguardLanguagePref, setSafeguardLanguagePref, useSafeguardLanguagePref } from "../safeguard-language";
const MODE_LABELS: Record<ApprovalMode, { label: "set.opt.safeguard" | "set.opt.autoEdits" | "set.opt.ask" | "set.opt.yolo"; desc: "set.safety.mode.safeguard.d" | "set.safety.mode.write.d" | "set.safety.mode.alwaysAsk.d" | "set.safety.mode.yolo.d" }> = {
  safeguard: { label: "set.opt.safeguard", desc: "set.safety.mode.safeguard.d" },
  write: { label: "set.opt.autoEdits", desc: "set.safety.mode.write.d" },
  "always-ask": { label: "set.opt.ask", desc: "set.safety.mode.alwaysAsk.d" },
  yolo: { label: "set.opt.yolo", desc: "set.safety.mode.yolo.d" },
};

/** Live approval mode setting persisted to `<agentDir>/config.yml` (`tools.approvalMode`, ADR 0061). */
export function SafetyPanel({ api }: { api?: SettingsApi["safety"] }) {
  const t = useT();
  const readOnly = useReadOnly();
  const group = useId();
  const langPref = useSafeguardLanguagePref();
  const [mode, setMode] = useState<ApprovalMode>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<"saved" | "error" | "loadFailed">();
  useEffect(() => {
    if (!api) return;
    let active = true;
    void api.read().then(
      ({ approvalMode }) => {
        if (active) setMode(approvalMode);
      },
      () => {
        if (active) setStatus("loadFailed");
      },
    );
    return () => {
      active = false;
    };
  }, [api]);

  if (!api) return <p className="set-card muted">{t("set.safety.unavailable")}</p>;
  if (!mode) {
    return (
      <p className="set-card muted" role="status">
        {t(status === "loadFailed" ? "set.ui.loadFailed" : "set.ui.loading")}
      </p>
    );
  }

  const pick = async (next: ApprovalMode) => {
    if (next === mode || busy || readOnly) return;
    const previous = mode;
    setMode(next);
    setBusy(true);
    setStatus(undefined);
    try {
      const saved = await api.save({ approvalMode: next });
      setMode(saved.approvalMode);
      setStatus("saved");
    } catch {
      setMode(previous);
      setStatus("error");
    } finally {
      setBusy(false);
    }
  };


  return (
    <>
      <section className="set-section" data-setting="set.row.approval">
        <div className="set-usage-chart-head">
          <h3 className="set-sec">{t("set.row.approval")}</h3>
          {status && (
            <span className="set-desc" role="status">
              {t(status === "saved" ? "set.safety.saved" : "set.ui.actionFailed")}
            </span>
          )}
        </div>
        <p className="set-desc safety-lead">{t("set.row.approval.d")}</p>
        <div className="safety-modes" role="radiogroup" aria-label={t("set.row.approval")}>
          {APPROVAL_MODES.map((value) => {
            const meta = MODE_LABELS[value];
            const selected = mode === value;
            return (
              <label key={value} className={cx("safety-mode", selected && "active")}>
                <input
                  type="radio"
                  name={group}
                  value={value}
                  checked={selected}
                  disabled={busy || readOnly}
                  onChange={() => void pick(value)}
                />
                <span className="safety-mode-body">
                  <span className="safety-mode-head">
                    <b>{t(meta.label)}</b>
                    {value === "safeguard" && <span className="safety-badge">{t("set.safety.defaultBadge")}</span>}
                  </span>
                  <span className="set-desc">{t(meta.desc)}</span>
                </span>
              </label>
            );
          })}
        </div>
      </section>
      <section className="set-section" data-setting="set.row.safeguardLang">
        <div className="set-rows">
          <div className="set-row">
            <div className="set-text-col">
              <div className="set-label">{t("set.row.safeguardLang")}</div>
              <div className="set-desc">{t("set.row.safeguardLang.d")}</div>
            </div>
            <select
              className="set-select"
              aria-label={t("set.row.safeguardLang")}
              value={langPref}
              disabled={readOnly}
              onChange={(e) => setSafeguardLanguagePref(e.target.value as SafeguardLanguagePref)}
            >
              <option value="follow">{t("set.opt.followUi")}</option>
              <option value="zh">{t("set.opt.zh")}</option>
              <option value="en">{t("set.opt.en")}</option>
            </select>
          </div>
        </div>
      </section>
    </>
  );
}
