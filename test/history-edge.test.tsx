import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { t } from "../src/i18n";
import { initialState } from "../src/core/reducer";
import type { Actions, Client, HistoryWindow, Turn } from "../src/core/types";
import { ClientProvider } from "../src/ui/client-context";
import { CompactionNote } from "../src/ui/transcript/CompactionNote";
import { HistoryEdge } from "../src/ui/transcript/HistoryEdge";

afterEach(() => vi.unstubAllGlobals());

/** The page with `history` as the client reports it; `loadOlder` and `notify` are what the test watches. */
async function render(history: HistoryWindow, readOnly = false) {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const loadOlder = vi.fn(async () => {});
  const notify = vi.fn();
  const state = { ...initialState(), history };
  const client = { getState: () => state, subscribe: () => () => {}, actions: { loadOlder, notify } as unknown as Actions } as unknown as Client;
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root.render(<ClientProvider client={client} readOnly={readOnly}><HistoryEdge /></ClientProvider>));
  return { document: document as unknown as Document, loadOlder, notify };
}

test("nothing is drawn at the start of the conversation, and an empty row of fixed height keeps the place while older turns are behind", async () => {
  expect((await render({ folded: false, status: "idle" })).document.querySelector(".history-edge")).toBeNull();
  const idle = await render({ before: "e5", folded: false, status: "idle" });
  expect(idle.document.querySelector(".history-edge")?.textContent).toBe("");
  const loading = await render({ before: "e5", folded: false, status: "loading" });
  expect(loading.document.querySelector(".history-edge[role=status]")?.textContent).toBe(t("history.older.loading"));
});

test("a failed page offers a retry", async () => {
  const { document, loadOlder } = await render({ before: "e5", folded: false, status: "failed" });
  expect(document.querySelector(".history-edge")?.textContent).toContain(t("history.older.failed"));
  (document.querySelector(".history-edge button") as HTMLButtonElement).click();
  expect(loadOlder).toHaveBeenCalledOnce();
});

test("behind a compaction the older turns wait for the button, which a read-only view may press too", async () => {
  for (const readOnly of [false, true]) {
    const { document, loadOlder, notify } = await render({ before: "c1", folded: true, status: "idle" }, readOnly);
    const button = document.querySelector(".history-edge button") as HTMLButtonElement;
    expect(button.textContent).toBe(t("compaction.viewBefore"));
    button.click();
    expect(loadOlder).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  }
});

test("the compaction note names the size it replaced and shows the short summary once opened", async () => {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const mark: NonNullable<Turn["compaction"]> = { id: "c1", summary: "long summary", shortSummary: "short summary", tokensBefore: 120_000 };
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root.render(<CompactionNote mark={mark} />));
  const details = document.querySelector("details.compaction") as unknown as HTMLDetailsElement;
  expect(details.querySelector("summary")?.textContent).toContain("120.0k");
  expect(document.querySelector(".compaction-body")).toBeNull();
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new window.Event("toggle"));
  });
  expect(document.querySelector(".compaction-body")?.textContent).toContain("short summary");
  expect(document.body.textContent).not.toContain("long summary");
});
