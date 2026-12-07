import { useActions, useClientState } from "./client-context";
import { useT } from "../i18n";

export function Toast() {
  const t = useT();
  const actions = useActions();
  const toast = useClientState((s) => s.toast);
  if (!toast) return null;
  return (
    <button
      type="button"
      id="toast"
      role="status"
      title={t("toast.dismiss")}
      aria-label={`${toast.text} · ${t("toast.dismiss")}`}
      onClick={() => actions.dismissToast(toast.seq)}
    >
      {toast.text}
    </button>
  );
}
