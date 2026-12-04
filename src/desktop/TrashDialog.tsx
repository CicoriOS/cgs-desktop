// Moving a session to the OS trash: two separate confirmations (ADR 0069 §3). The first says what will happen; the
// second is the destructive step, and it is what calls `onConfirm` (the caller runs the Electron trash IPC). The
// component owns neither the path check nor the file operation: Electron main validates the canonical path itself.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n";
import { archiveErrorText } from "./archive";
import { plainTitle } from "../ui/format";
import "./archive.css";

export interface TrashSessionRequest {
  sessionPath: string;
  cwd?: string;
  title: string;
  /** The session is running or open: the file can only be prepared for trashing after it stops. */
  active?: boolean;
}

export interface TrashSessionDialogProps {
  request: TrashSessionRequest;
  /** Performs the trash (usually `api.trash(sessionPath)`); rejection is shown inside the dialog and keeps it open. */
  onConfirm: (sessionPath: string) => Promise<void>;
  onCancel: () => void;
  onTrashed?: (sessionPath: string) => void;
}

export function TrashSessionDialog({ request, onConfirm, onCancel, onTrashed }: TrashSessionDialogProps) {
  const t = useT();
  const [stage, setStage] = useState<"confirm" | "final">("confirm");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [busy, onCancel]);

  const name = plainTitle(request.title) || request.sessionPath;
  const trash = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onConfirm(request.sessionPath);
      onTrashed?.(request.sessionPath);
    } catch (failure) {
      setError(archiveErrorText(t, failure));
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="trash-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div className={`trash-dialog${stage === "final" ? " danger" : ""}`} role={stage === "final" ? "alertdialog" : "dialog"} aria-modal="true" aria-labelledby="trash-title" aria-describedby="trash-body">
        <h2 id="trash-title" className="trash-title">
          {t(stage === "confirm" ? "trash.title" : "trash.finalTitle")}
        </h2>
        <p id="trash-body" className="trash-body">
          {t(stage === "confirm" ? "trash.body" : "trash.finalBody", { name })}
        </p>
        <p className="trash-note">{t("trash.note")}</p>
        {request.active && <p className="trash-active">{t("trash.active")}</p>}
        {request.cwd && <p className="trash-path" title={request.sessionPath}>{request.cwd}</p>}
        {error && <p className="trash-error" role="alert">{error}</p>}
        <div className="trash-actions">
          {stage === "confirm" ? (
            <>
              <button type="button" className="trash-cancel" autoFocus disabled={busy} onClick={onCancel}>
                {t("trash.cancel")}
              </button>
              <button type="button" className="trash-continue" onClick={() => setStage("final")}>
                {t("trash.continue")}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="trash-back" autoFocus disabled={busy} onClick={() => setStage("confirm")}>
                {t("trash.back")}
              </button>
              <button type="button" className="trash-cancel" disabled={busy} onClick={onCancel}>
                {t("trash.cancel")}
              </button>
              <button type="button" className="trash-confirm" disabled={busy} onClick={() => void trash()}>
                {t(busy ? "trash.working" : "trash.confirm")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
