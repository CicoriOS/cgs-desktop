import { useEffect, useRef } from "react";
import { useT } from "../i18n";
import { useActions, useClientState } from "./client-context";

/**
 * Shown when the user adds their home directory as a workspace. omp would quietly work in a temporary folder instead, so the
 * user says what they meant: work in the home directory itself, or start a temporary project.
 */
export function HomeChoiceDialog() {
  const t = useT();
  const actions = useActions();
  const cwd = useClientState((s) => s.homeChoice);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (cwd) first.current?.focus();
  }, [cwd]);
  if (!cwd) return null;
  return (
    <div id="ws-dialog" onMouseDown={(e) => e.target === e.currentTarget && void actions.chooseHome("cancel")}>
      <div className="ws-card home-choice" role="alertdialog" aria-label={t("home.title")} onKeyDown={(e) => e.key === "Escape" && void actions.chooseHome("cancel")}>
        <div className="home-title">{t("home.title")}</div>
        <p className="home-body">{t("home.body", { dir: cwd })}</p>
        <div className="home-options">
          <button ref={first} type="button" onClick={() => void actions.chooseHome("temp")}>
            <b>{t("home.temp")}</b>
            <small>{t("home.temp.d")}</small>
          </button>
          <button type="button" onClick={() => void actions.chooseHome("work")}>
            <b>{t("home.work")}</b>
            <small>{t("home.work.d")}</small>
          </button>
        </div>
        <div className="dlg-btns"><button type="button" onClick={() => void actions.chooseHome("cancel")}>{t("dialog.dismiss")}</button></div>
      </div>
    </div>
  );
}
