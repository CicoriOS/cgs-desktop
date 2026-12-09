import { parseHTML } from "linkedom";
import { setTimeout as delay } from "node:timers/promises";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { createClient } from "../../src/core/client";
import { streamReportContext, type DesktopReport } from "../../src/desktop/report";
import { StreamReportButton } from "../../src/desktop/StreamReportButton";
import { setLocale } from "../../src/i18n";
import { ClientProvider } from "../../src/ui/client-context";
import { fakeHost, fakeTransport } from "../core/fake";

const restores: Array<() => void> = [];

afterEach(() => {
  setLocale("zh");
  vi.unstubAllGlobals();
  while (restores.length > 0) restores.pop()!();
});

test("streamReportContext extracts explicit correlation identifiers and rejects non-transport errors", () => {
  expect(streamReportContext(undefined)).toBeUndefined();
  expect(streamReportContext("Model rate limit exceeded (429)")).toBeUndefined();

  expect(streamReportContext(
    "gateway_stream_lost: connection_id=conn-99 generation=12 request_id=req-42",
  )).toEqual({
    error_code: "gateway_stream_lost",
    connection_id: "conn-99",
    generation: 12,
    request_id: "req-42",
  });

  expect(streamReportContext(
    "request is unknown to gateway on reconnect (conn: c-7, gen: 3)",
  )).toEqual({
    error_code: "gateway_stream_unknown",
    connection_id: "c-7",
    generation: 3,
    request_id: null,
  });
});

test("StreamReportButton and ReportIssueModal capture screenshot, display manifest, and submit report", async () => {
  setLocale("en");
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  // linkedom lacks HTMLDialogElement.prototype.showModal/close.
  const proto = window.HTMLElement.prototype;
  const origShowModal = Object.getOwnPropertyDescriptor(proto, "showModal");
  const origClose = Object.getOwnPropertyDescriptor(proto, "close");
  Reflect.set(proto, "showModal", function showModal(this: HTMLElement) { this.setAttribute("open", ""); });
  Reflect.set(proto, "close", function close(this: HTMLElement) { this.removeAttribute("open"); });
  restores.push(() => {
    if (origShowModal) Object.defineProperty(proto, "showModal", origShowModal);
    else Reflect.deleteProperty(proto, "showModal");
    if (origClose) Object.defineProperty(proto, "close", origClose);
    else Reflect.deleteProperty(proto, "close");
  });

  const t = fakeTransport();
  const client = createClient(() => {
    queueMicrotask(() => t.push({ type: "ready" }));
    return t.transport;
  }, fakeHost);

  const report: DesktopReport = {
    captureScreenshot: vi.fn(async () => ({
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      sizeBytes: 120,
    })),
    prepare: vi.fn(async () => ({
      id: "rep-1",
      sizeBytes: 256,
      items: [{ name: "session.jsonl", sizeBytes: 200 }, { name: "sidecar.log", sizeBytes: 56 }],
    })),
    submit: vi.fn(async () => ({ ticket_id: 91, ticket_no: "SUP-91" })),
    discard: vi.fn(async () => {}),
  };

  const el = document.getElementById("root") as unknown as HTMLElement;
  const root = createRoot(el);
  try {
    await act(async () => {
      root.render(
        <ClientProvider client={client}>
          <StreamReportButton
            report={report}
            context={{ error_code: "gateway_closed", connection_id: "conn-5", generation: 3, request_id: "req-9" }}
          />
        </ClientProvider>,
      );
    });

    const trigger = el.querySelector("button")!;
    expect(trigger.textContent).toBe("Unexpected? Report Issue");

    await act(async () => {
      trigger.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    for (let i = 0; i < 10 && !document.querySelector(".report-dialog"); i++) {
      await act(async () => { await delay(10); });
    }

    const dialog = document.querySelector(".report-dialog")!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain("session.jsonl");
    expect(dialog.textContent).toContain("sidecar.log");

    const submitBtn = dialog.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);

    await act(async () => {
      const form = dialog.querySelector("form")!;
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(report.submit).toHaveBeenCalledWith({
      id: "rep-1",
      title: "Agent stream was interrupted",
      body: expect.stringContaining("gateway_closed"),
      screenshots: ["data:image/png;base64,iVBORw0KGgo="],
    });
    expect(dialog.textContent).toContain("SUP-91");
  } finally {
    await act(async () => {
      root.unmount();
    });
    client.close();
  }
});
