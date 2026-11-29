import { useT } from "../../i18n";
import { useActions, useClientState } from "../client-context";

/**
 * The top of the transcript when older turns exist (ADR 0042): a note while they load, a retry when that failed, and, behind a
 * compaction, the button that opens what came before it. Otherwise older turns load by themselves as the user scrolls up.
 * It is one row of fixed height in every state.
 */
export function HistoryEdge() {
  const t = useT();
  const actions = useActions();
  const { before, folded, status } = useClientState((s) => s.history);
  if (!before) return null;
  const load = () => void actions.loadOlder();
  if (status === "failed") {
    return (
      <div className="history-edge" role="alert">
        <span>{t("history.older.failed")}</span>
        <button type="button" onClick={load}>{t("history.older.retry")}</button>
      </div>
    );
  }
  if (folded) {
    return (
      <div className="history-edge">
        <button type="button" disabled={status === "loading"} onClick={load}>{t("compaction.viewBefore")}</button>
      </div>
    );
  }
  // The row keeps its height while idle so that its text appearing and disappearing never moves the turns below it.
  return <div className="history-edge" role={status === "loading" ? "status" : undefined}>{status === "loading" ? t("history.older.loading") : null}</div>;
}
