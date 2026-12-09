import { lazy, Suspense, useState } from "react";
import { useT } from "../i18n";
import { useClientState } from "../ui/client-context";
import type { DesktopReport, ReportContext, ReportScreenshot, ReportTarget } from "./report";
import "./report.css";

const ReportIssueModal = lazy(() => import("./ReportIssueModal").then((module) => ({ default: module.ReportIssueModal })));

export function StreamReportButton({ report, context }: { report: DesktopReport; context: ReportContext }) {
  const t = useT();
  const sessionPath = useClientState((state) => state.sessionFile);
  const sessionId = useClientState((state) => state.sessionId);
  const [capturing, setCapturing] = useState(false);
  const [draft, setDraft] = useState<{ target: ReportTarget; screenshot?: ReportScreenshot; captureFailed?: boolean }>();

  async function open() {
    if (capturing || draft) return;
    const target = { sessionPath, sessionId: sessionPath ? sessionId : undefined, context: { ...context, session_id: sessionId } };
    setCapturing(true);
    try {
      setDraft({ target, screenshot: await report.captureScreenshot() });
    } catch {
      setDraft({ target, captureFailed: true });
    } finally {
      setCapturing(false);
    }
  }

  const display = (value: string | number | null | undefined) => value ?? t("report.unknown");
  return <>
    <button type="button" className="pill" disabled={capturing} onClick={() => void open()}>{t(capturing ? "report.capturing" : "report.unexpected")}</button>
    {draft && <Suspense fallback={null}>
      <ReportIssueModal
        report={report}
        target={draft.target}
        screenshot={draft.screenshot}
        captureFailed={draft.captureFailed}
        initialTitle={t("report.streamTitle")}
        initialBody={t("report.streamBody", {
          error: context.error_code,
          connection: display(context.connection_id),
          generation: display(context.generation),
          request: display(context.request_id),
          session: display(draft.target.context?.session_id),
        })}
        onClose={() => setDraft(undefined)}
      />
    </Suspense>}
  </>;
}
