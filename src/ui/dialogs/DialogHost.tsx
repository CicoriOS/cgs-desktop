import { useEffect, useRef, useState } from "react";
import type { Dialog, DialogAnswer } from "../../core/types";
import { useT } from "../../i18n";
import { useActions, useClientState } from "../client-context";
import { cx } from "../format";
import { FormDialog } from "./FormDialog";

type Answer = (a: DialogAnswer) => void;

function isWindowPresent(el?: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState === "hidden") return false;
  if (el?.closest?.("[inert]")) return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

function ConfirmDialog({
  d,
  active,
  answer,
  onActivity,
}: {
  d: Extract<Dialog, { method: "confirm" }>;
  active: boolean;
  answer: Answer;
  onActivity: (active: boolean, timeoutMs?: number) => void;
}) {
  const t = useT();
  const timeoutMs = d.timeout && d.timeout > 0 ? d.timeout : 0;
  const hasTimeout = timeoutMs > 0;
  const [remainingMs, setRemainingMs] = useState(timeoutMs);
  const [present, setPresent] = useState(false);
  const presentRef = useRef(false);
  const activeRef = useRef(active);
  const prevActiveRef = useRef(active);
  const deadlineRef = useRef(Date.now() + timeoutMs);
  const rootRef = useRef<HTMLDivElement>(null);
  const onActivityRef = useRef(onActivity);
  onActivityRef.current = onActivity;
  activeRef.current = active;

  useEffect(() => {
    presentRef.current = false;
    setPresent(false);
    prevActiveRef.current = activeRef.current;
    if (!hasTimeout) {
      setRemainingMs(0);
      return;
    }
    deadlineRef.current = Date.now() + timeoutMs;
    setRemainingMs(timeoutMs);
  }, [d.id, hasTimeout, timeoutMs]);

  useEffect(() => {
    if (!hasTimeout) return;
    const enterPresent = () => {
      if (presentRef.current || !activeRef.current || !isWindowPresent(rootRef.current)) return;
      presentRef.current = true;
      setPresent(true);
      onActivityRef.current(true);
    };
    const leavePresent = () => {
      if (!presentRef.current) return;
      presentRef.current = false;
      setPresent(false);
      deadlineRef.current = Date.now() + timeoutMs;
      setRemainingMs(timeoutMs);
      onActivityRef.current(false, timeoutMs);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") leavePresent();
      else enterPresent();
    };
    if (typeof window !== "undefined") {
      window.addEventListener("pointermove", enterPresent, { passive: true });
      window.addEventListener("mousemove", enterPresent, { passive: true });
      window.addEventListener("pointerdown", enterPresent, { passive: true });
      window.addEventListener("keydown", enterPresent);
      window.addEventListener("focus", enterPresent);
      window.addEventListener("blur", leavePresent);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("pointermove", enterPresent);
        window.removeEventListener("mousemove", enterPresent);
        window.removeEventListener("pointerdown", enterPresent);
        window.removeEventListener("keydown", enterPresent);
        window.removeEventListener("focus", enterPresent);
        window.removeEventListener("blur", leavePresent);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [d.id, hasTimeout, timeoutMs]);

  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (!hasTimeout || wasActive === active) return;
    if (active) {
      if (!presentRef.current && isWindowPresent(rootRef.current)) {
        presentRef.current = true;
        setPresent(true);
        onActivityRef.current(true);
      }
    } else if (presentRef.current) {
      presentRef.current = false;
      setPresent(false);
      deadlineRef.current = Date.now() + timeoutMs;
      setRemainingMs(timeoutMs);
      onActivityRef.current(false, timeoutMs);
    }
  }, [active, hasTimeout, timeoutMs]);

  useEffect(() => {
    if (!hasTimeout || present) return;
    const deadline = Date.now() + timeoutMs;
    deadlineRef.current = deadline;
    setRemainingMs(timeoutMs);
    const timer = setInterval(() => {
      const left = Math.max(0, deadlineRef.current - Date.now());
      setRemainingMs(left);
      if (left <= 0) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [d.id, hasTimeout, present, timeoutMs]);

  const remainingSec = Math.ceil(remainingMs / 1000);
  const timedOutLocally = hasTimeout && !present && remainingMs <= 0;

  return (
    <div ref={rootRef} className="dlg" role="alertdialog" onKeyDown={(e) => e.key === "Escape" && answer({ confirmed: false })}>
      <div className="dlg-title">
        <span>{d.title}</span>
        {hasTimeout && (
          <span className={present ? "dlg-waiting" : "dlg-countdown"}>
            {present ? t("dialog.waitingDecision") : t("dialog.timeoutDeny", { n: remainingSec })}
          </span>
        )}
      </div>
      {d.message && <div className="dlg-body"><p className="pre-line">{d.message}</p></div>}
      <div className="dlg-btns">
        <button type="button" autoFocus={hasTimeout} onClick={() => answer({ confirmed: false })}>{t("dialog.confirm.no")}</button>
        <button type="button" className="primary" autoFocus={!hasTimeout} disabled={timedOutLocally} onClick={() => answer({ confirmed: true })}>{t("dialog.confirm.yes")}</button>
      </div>
    </div>
  );
}

function SelectDialog({ d, answer }: { d: Extract<Dialog, { method: "select" }>; answer: Answer }) {
  const t = useT();
  const markable = d.marker ? (d.markableCount ?? d.options.length) : 0;
  const checked = new Set(d.checkedIndices ?? []);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  return (
    <div className="dlg" role="dialog" onKeyDown={(e) => e.key === "Escape" && answer({ cancelled: true })}>
      <div className="dlg-title">{d.title}</div>
      <div className="dlg-body sel-list">
        {d.options.map((o, i) => (
          <button key={i} ref={i === (d.initialIndex ?? 0) ? first : undefined} type="button" className="sel-row" onClick={() => answer({ value: o })}>
            {i < markable && <span className={cx("mark", d.marker, checked.has(i) && "on")} aria-hidden="true" />}
            <span className="sel-t">{o}</span>
            {d.details?.[i] && <span className="muted">{d.details[i]}</span>}
          </button>
        ))}
      </div>
      <div className="dlg-btns"><button type="button" onClick={() => answer({ cancelled: true })}>{t("dialog.dismiss")}</button></div>
    </div>
  );
}

function TextDialog({ d, answer }: { d: Extract<Dialog, { method: "input" | "editor" }>; answer: Answer }) {
  const t = useT();
  const [value, setValue] = useState(d.method === "editor" ? (d.prefill ?? "") : "");
  const submit = () => answer({ value });
  return (
    <form className="dlg" onSubmit={(e) => (e.preventDefault(), submit())} onKeyDown={(e) => e.key === "Escape" && answer({ cancelled: true })}>
      <div className="dlg-title">{d.title}</div>
      <div className="dlg-body">
        {d.method === "editor" ? (
          <textarea autoFocus rows={8} value={value} onChange={(e) => setValue(e.target.value)} />
        ) : (
          <>
            <input autoFocus type={d.secret ? "password" : "text"} autoComplete={d.secret ? "new-password" : "off"} spellCheck={d.secret ? false : undefined} placeholder={d.placeholder} value={value} onChange={(e) => setValue(e.target.value)} />
            {d.secret && <p className="dlg-secret-note">{t("dialog.secretHint")}</p>}
          </>
        )}
      </div>
      <div className="dlg-btns">
        <button type="button" onClick={() => answer({ cancelled: true })}>{t("dialog.dismiss")}</button>
        <button type="submit" className="primary">{t("dialog.input.submit")}</button>
      </div>
    </form>
  );
}

/** The oldest unanswered question from omp, above the message box. The conversation and the box stay usable meanwhile. */
export function DialogHost({ active = true }: { active?: boolean } = {}) {
  const actions = useActions();
  const dialog = useClientState((s) => s.dialogs[0]);
  if (!dialog) return null;
  const answer: Answer = (a) => actions.answerDialog(dialog.id, a);
  return (
    <div className="dlg-wrap" key={dialog.id}>
      {dialog.method === "form" && <FormDialog html={dialog.html} onSubmit={(data) => answer({ data })} onCancel={() => answer({ cancelled: true })} />}
      {dialog.method === "confirm" && (
        <ConfirmDialog
          d={dialog}
          active={active}
          answer={answer}
          onActivity={(isPresent, timeoutMs) => actions.reportDialogActivity(dialog.id, isPresent, timeoutMs)}
        />
      )}
      {dialog.method === "select" && <SelectDialog d={dialog} answer={answer} />}
      {(dialog.method === "input" || dialog.method === "editor") && <TextDialog d={dialog} answer={answer} />}
    </div>
  );
}
