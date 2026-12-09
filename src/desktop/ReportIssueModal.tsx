import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { type MessageKey, useLocale, useT } from "../i18n";
import type { DesktopReport, ReportScreenshot, ReportTarget } from "./report";
import "./report.css";

const LIMIT = 32 * 1024 * 1024;
const MAX_SCREENSHOTS = 8;
const IMAGE_TYPE = /^image\/(?:png|jpeg|webp|gif)$/;
type Attachment = { key: number; sizeBytes: number; preview: string; file?: File };

const ERROR_KEYS: Record<string, MessageKey> = {
  report_invalid_session: "report.invalidSession",
  report_invalid_text: "report.invalidText",
  report_invalid_screenshot: "report.invalidScreenshot",
  report_not_signed_in: "report.notSignedIn",
  report_rate_limited: "report.rateLimited",
  report_too_large: "report.tooLarge",
  report_unavailable: "report.unavailable",
};

function asDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("report_invalid_screenshot"));
    reader.onerror = () => reject(new Error("report_invalid_screenshot"));
    reader.readAsDataURL(file);
  });
}

interface ReportIssueModalProps {
  report: DesktopReport;
  target: ReportTarget;
  initialTitle?: string;
  initialBody?: string;
  screenshot?: ReportScreenshot;
  captureFailed?: boolean;
  onClose(): void;
}

export function ReportIssueModal(props: ReportIssueModalProps) {
  return createPortal(<ReportDialog {...props} />, document.body);
}

function ReportDialog({ report, target, initialTitle = "", initialBody = "", screenshot, captureFailed, onClose }: ReportIssueModalProps) {
  const t = useT();
  const locale = useLocale();
  const label = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const objectUrls = useRef(new Set<string>());
  const nextAttachment = useRef(1);
  const [title, setTitle] = useState(initialTitle);
  const [body, setBody] = useState(initialBody);
  const [attachments, setAttachments] = useState<Attachment[]>(() =>
    screenshot ? [{ key: 0, sizeBytes: screenshot.sizeBytes, preview: screenshot.dataUrl }] : []);
  const [manifest, setManifest] = useState<Awaited<ReturnType<DesktopReport["prepare"]>>>();
  const [prepareFailed, setPrepareFailed] = useState(false);
  const [error, setError] = useState<MessageKey>();
  const [busy, setBusy] = useState(false);
  const [ticket, setTicket] = useState<string>();

  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  useEffect(() => {
    let active = true;
    let id: string | undefined;
    const discard = (value: string) => void report.discard(value).catch(() => {});
    void report.prepare(target).then((value) => {
      id = value.id;
      if (active) setManifest(value);
      else discard(id);
    }).catch((e: unknown) => {
      if (!active) return;
      setPrepareFailed(true);
      setError(e instanceof Error ? ERROR_KEYS[e.message] ?? "report.unavailable" : "report.unavailable");
    });
    return () => {
      active = false;
      if (id) discard(id);
    };
  }, [report, target]);

  useEffect(() => {
    const urls = objectUrls.current;
    return () => { for (const url of urls) URL.revokeObjectURL(url); };
  }, []);

  function addFiles(files: File[]) {
    if (busy || ticket || !files.length) return;
    if (files.some((file) => !IMAGE_TYPE.test(file.type) || !file.size)) return setError("report.invalidScreenshot");
    if (files.some((file) => file.size > LIMIT)) return setError("report.tooLarge");
    if (attachments.length + files.length > MAX_SCREENSHOTS) return setError("report.tooManyScreenshots");
    const added = files.map((file) => {
      const preview = URL.createObjectURL(file);
      objectUrls.current.add(preview);
      return { key: nextAttachment.current++, sizeBytes: file.size, file, preview };
    });
    setAttachments((previous) => [...previous, ...added]);
    setError(undefined);
  }

  function remove(attachment: Attachment) {
    if (objectUrls.current.delete(attachment.preview)) URL.revokeObjectURL(attachment.preview);
    setAttachments((previous) => previous.filter(({ key }) => key !== attachment.key));
    setError(undefined);
  }

  const size = (manifest?.sizeBytes ?? 0) + attachments.reduce((sum, file) => sum + file.sizeBytes, 0);
  const tooLarge = size > LIMIT;
  const titleValid = title.trim().length > 0 && [...title.trim()].length <= 200;
  const bodyValid = body.trim().length > 0 && [...body.trim()].length <= 20_000;
  const enabled = !!manifest && titleValid && bodyValid && !tooLarge && !busy;
  const problem = tooLarge ? "report.tooLarge" : error ?? (prepareFailed ? "report.unavailable" : undefined);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!manifest || !enabled) return;
    setBusy(true);
    setError(undefined);
    try {
      const screenshots = await Promise.all(attachments.map((item) => item.file ? asDataUrl(item.file) : item.preview));
      const receipt = await report.submit({ id: manifest.id, title, body, screenshots });
      setTicket(receipt.ticket_no);
    } catch (e) {
      setError(e instanceof Error ? ERROR_KEYS[e.message] ?? "report.submitFailed" : "report.submitFailed");
    } finally {
      setBusy(false);
    }
  }

  const bytes = new Intl.NumberFormat(locale, { style: "unit", unit: "byte", unitDisplay: "short" });
  const mib = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  return (
    <dialog
      className="report-dialog"
      ref={dialog}
      aria-labelledby={label}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
      onPaste={(event) => {
        const images = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/"));
        if (!images.length) return;
        event.preventDefault();
        event.stopPropagation();
        addFiles(images);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = busy || ticket ? "none" : "copy";
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        addFiles([...event.dataTransfer.files]);
      }}
    >
      <h2 id={label}>{t("report.issue")}</h2>
      {ticket ? (
        <>
          <p role="status">{t("report.receipt", { ticket })}</p>
          <footer><button className="pill primary" type="button" onClick={onClose}>{t("common.close")}</button></footer>
        </>
      ) : (
        <form onSubmit={submit}>
          <label>{t("report.title")}<input autoFocus required disabled={busy} value={title} maxLength={400} onChange={(e) => setTitle(e.target.value)} /></label>
          <label>{t("report.body")}<textarea required disabled={busy} value={body} maxLength={40_000} rows={5} onChange={(e) => setBody(e.target.value)} /></label>
          <section aria-label={t("report.files")}>
            <h3>{t("report.files")}</h3>
            {!manifest && !prepareFailed && <p role="status">{t("report.preparing")}</p>}
            {manifest && <ul className="report-files">{manifest.items.map((item) => (
              <li key={item.name}><span>{item.name}</span><span>{bytes.format(item.sizeBytes)}</span></li>
            ))}</ul>}
          </section>
          <section aria-label={t("report.screenshots")}>
            <h3>{t("report.screenshots")}</h3>
            <p>{t("report.screenshotHelp")}</p>
            {captureFailed && <p role="status">{t("report.captureFailed")}</p>}
            {attachments.length > 0 && <ul className="report-screenshots">{attachments.map((item, i) => (
              <li key={item.key}>
                <img src={item.preview} alt={t("preview.image", { n: i + 1 })} />
                <span>{bytes.format(item.sizeBytes)}</span>
                <button type="button" className="pill" disabled={busy} onClick={() => remove(item)} aria-label={t("report.removeScreenshotN", { n: i + 1 })}>
                  {t("report.removeScreenshot")}
                </button>
              </li>
            ))}</ul>}
          </section>
          <p role="status">{t("report.size", { size: mib.format(size / (1024 * 1024)) })}</p>
          <p className="report-privacy">{t("report.privacy")}</p>
          {problem && <p className="errline" role="alert">{t(problem)}</p>}
          <footer>
            <button type="button" className="pill" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
            <button type="submit" className="pill primary" disabled={!enabled}>{t(busy ? "report.sending" : "report.send")}</button>
          </footer>
        </form>
      )}
    </dialog>
  );
}
