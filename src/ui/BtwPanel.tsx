import { useEffect, useState } from "react";
import { useActions, useClientState } from "./client-context";
import { useT } from "../i18n";
import { Markdown } from "./transcript/Markdown";

/** omp's `/btw` side question: answered beside the conversation inside the right panel, never added to it. */
export function BtwPanel() {
  const t = useT();
  const actions = useActions();
  const records = useClientState((s) => s.btw);
  const [q, setQ] = useState("");
  useEffect(() => void actions.loadBtw(), [actions]);
  const running = records.some((r) => r.status === "running");
  return (
    <div className="btw-pane">
      <div className="btw-head">
        <b>{t("btw.title")}</b>
        <span className="muted">{t("btw.note")}</span>
      </div>
      <form
        id="btw-form"
        onSubmit={(e) => {
          e.preventDefault();
          const question = q.trim();
          if (!question) return;
          setQ("");
          void actions.btw(question);
        }}
      >
        <input autoFocus placeholder={t("btw.placeholder")} autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} />
        {running && (
          <button type="button" onClick={() => void actions.btwCancel()}>
            {t("common.cancel")}
          </button>
        )}
      </form>
      <div id="btw-list">
        {records.map((r) => (
          <div key={r.id} className="btw-item">
            <div className="q">{r.question}</div>
            <div className="a">{r.answer ? <Markdown text={r.answer} /> : r.status === "running" ? "…" : ""}</div>
            {r.status && r.status !== "complete" && <div className="st">{r.status}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}
