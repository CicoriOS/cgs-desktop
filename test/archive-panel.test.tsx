import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import type { ArchivedSession } from "../src/core/types";
import { ArchivePanel } from "../src/desktop/ArchivePanel";
import { createArchiveApi, matchesArchiveQuery, archiveWorkspaces, sortArchived } from "../src/desktop/archive";
import { getLocale, setLocale, t } from "../src/i18n";

const original = getLocale();
const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  setLocale(original);
  vi.unstubAllGlobals();
});

const rows: ArchivedSession[] = [
  { sessionPath: "/sessions/a/alpha.jsonl", id: "a", title: "Alpha plan", cwd: "/work/alpha", updatedAt: 5_000, archivedAt: 1_000 },
  { sessionPath: "/sessions/b/beta.jsonl", id: "b", title: "Beta review", cwd: "/work/beta", updatedAt: 2_000, archivedAt: 9_000 },
  { sessionPath: "/sessions/a/gamma.jsonl", id: "g", title: "Gamma notes", cwd: "/work/alpha", updatedAt: 8_000, archivedAt: 3_000 },
];

function fakeApi(list = async () => rows) {
  return {
    list: vi.fn(list),
    setArchived: vi.fn(async () => {}),
    trash: vi.fn(async (sessionPath: string) => ({ sessionPath })),
  };
}

async function render(api = fakeApi(), props: { openPaths?: string[] } = {}) {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  const onClose = vi.fn();
  const onOpenSession = vi.fn();
  const onSessionsChanged = vi.fn();
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  roots.push(root);
  await act(async () => {
    root.render(<ArchivePanel api={api} onClose={onClose} onOpenSession={onOpenSession} onSessionsChanged={onSessionsChanged} openPaths={props.openPaths} />);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
  const doc = document as unknown as Document;
  return { doc, root, api, onClose, onOpenSession, onSessionsChanged };
}

test("the archive sorts by archive time, groups by workspace, and marks sessions open in tabs", async () => {
  const { doc } = await render(fakeApi(), { openPaths: ["/sessions/b/beta.jsonl"] });
  expect(doc.querySelector("#archive-title")?.textContent).toBe(t("archive.title"));
  expect(doc.querySelector(".archive-heading p")?.textContent).toBe(t("archive.subtitle", { n: 3 }));
  expect([...doc.querySelectorAll(".archive-row")].map((row) => row.getAttribute("data-path"))).toEqual([
    "/sessions/b/beta.jsonl",
    "/sessions/a/gamma.jsonl",
    "/sessions/a/alpha.jsonl",
  ]);
  expect([...doc.querySelectorAll(".archive-ws-head span")].map((node) => node.textContent)).toEqual(["beta", "alpha"]);
  expect(doc.querySelector(".archive-row .archive-open-badge")?.textContent).toBe(t("archive.openBadge"));
});

test("search matches title, workspace and path; workspace chips narrow the list; the order can follow the conversation", async () => {
  const { doc, api } = await render();
  const input = doc.querySelector(".archive-search") as HTMLInputElement;
  // linkedom's window owns its own constructors; vitest's node environment has no HTMLInputElement global.
  const LinkedomWindow = window as unknown as { HTMLInputElement: typeof HTMLInputElement };
  const setter = Object.getOwnPropertyDescriptor(LinkedomWindow.HTMLInputElement.prototype, "value")!.set!;
  const type = async (text: string) => {
    await act(async () => {
      setter.call(input, text);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      input.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
  };
  await type("gamma");
  expect([...doc.querySelectorAll(".archive-row")].map((row) => row.getAttribute("data-path"))).toEqual(["/sessions/a/gamma.jsonl"]);
  expect(api.list).toHaveBeenCalledOnce();

  await type("");
  await act(async () => (doc.querySelector(".archive-filters button[title='/work/alpha']") as HTMLButtonElement).click());
  expect([...doc.querySelectorAll(".archive-row")].map((row) => row.getAttribute("data-path"))).toEqual([
    "/sessions/a/gamma.jsonl",
    "/sessions/a/alpha.jsonl",
  ]);

  await act(async () => (doc.querySelector(".archive-orders button:last-child") as HTMLButtonElement).click());
  await act(async () => (doc.querySelector(".archive-filters button:first-child") as HTMLButtonElement).click());
  expect([...doc.querySelectorAll(".archive-row")].map((row) => row.getAttribute("data-path"))).toEqual([
    "/sessions/a/gamma.jsonl",
    "/sessions/a/alpha.jsonl",
    "/sessions/b/beta.jsonl",
  ]);
});

test("opening a row goes through onOpenSession", async () => {
  const { doc, onOpenSession } = await render();
  await act(async () => (doc.querySelector(".archive-row .archive-open") as HTMLButtonElement).click());
  expect(onOpenSession).toHaveBeenCalledWith("/sessions/b/beta.jsonl", "/work/beta");
});

test("restore calls the host, drops the row, and reports the change", async () => {
  const { doc, api, onSessionsChanged } = await render();
  await act(async () => (doc.querySelector(".archive-row .archive-restore") as HTMLButtonElement).click());
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(api.setArchived).toHaveBeenCalledWith("/sessions/b/beta.jsonl", false);
  expect(onSessionsChanged).toHaveBeenCalledWith({ kind: "restore", sessionPath: "/sessions/b/beta.jsonl", cwd: "/work/beta" });
  expect([...doc.querySelectorAll(".archive-row")].map((row) => row.getAttribute("data-path"))).not.toContain("/sessions/b/beta.jsonl");
});

test("trash needs two confirmations; only the second calls the Electron bridge", async () => {
  const { doc, api, onSessionsChanged } = await render();
  await act(async () => (doc.querySelector(".archive-row .archive-trash") as HTMLButtonElement).click());
  expect(doc.querySelector(".trash-title")?.textContent).toBe(t("trash.title"));
  expect(api.trash).not.toHaveBeenCalled();

  await act(async () => (doc.querySelector(".trash-continue") as HTMLButtonElement).click());
  expect(doc.querySelector(".trash-title")?.textContent).toBe(t("trash.finalTitle"));
  expect(api.trash).not.toHaveBeenCalled();

  await act(async () => (doc.querySelector(".trash-confirm") as HTMLButtonElement).click());
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect(api.trash).toHaveBeenCalledWith("/sessions/b/beta.jsonl");
  expect(onSessionsChanged).toHaveBeenCalledWith({ kind: "trash", sessionPath: "/sessions/b/beta.jsonl", cwd: "/work/beta" });
  expect(doc.querySelector(".trash-dialog")).toBeNull();
  expect([...doc.querySelectorAll(".archive-row")].map((row) => row.getAttribute("data-path"))).not.toContain("/sessions/b/beta.jsonl");
});

test("back from the second stage runs nothing; cancel closes the dialog", async () => {
  const { doc, api } = await render();
  await act(async () => (doc.querySelector(".archive-row .archive-trash") as HTMLButtonElement).click());
  await act(async () => (doc.querySelector(".trash-continue") as HTMLButtonElement).click());
  await act(async () => (doc.querySelector(".trash-back") as HTMLButtonElement).click());
  expect(doc.querySelector(".trash-title")?.textContent).toBe(t("trash.title"));
  await act(async () => (doc.querySelector(".trash-cancel") as HTMLButtonElement).click());
  expect(doc.querySelector(".trash-dialog")).toBeNull();
  expect(api.trash).not.toHaveBeenCalled();
});

test("a trash refusal stays in the dialog with the localized code", async () => {
  const api = fakeApi();
  api.trash.mockRejectedValueOnce(new Error("session_busy"));
  const { doc } = await render(api);
  await act(async () => (doc.querySelector(".archive-row .archive-trash") as HTMLButtonElement).click());
  await act(async () => (doc.querySelector(".trash-continue") as HTMLButtonElement).click());
  await act(async () => (doc.querySelector(".trash-confirm") as HTMLButtonElement).click());
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(doc.querySelector(".trash-error")?.textContent).toBe(t("archive.error.busy"));
  expect(doc.querySelector(".trash-dialog")).not.toBeNull();
});

test("a restore failure shows its localized message and keeps the row", async () => {
  const api = fakeApi();
  api.setArchived.mockRejectedValueOnce(new Error("session_not_found"));
  const { doc } = await render(api);
  await act(async () => (doc.querySelector(".archive-row .archive-restore") as HTMLButtonElement).click());
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(doc.querySelector(".archive-error")?.textContent).toBe(t("archive.error.notFound"));
  expect(doc.querySelector(".archive-row")).not.toBeNull();
});

test("an unavailable list shows the failure and a retry", async () => {
  const api = fakeApi();
  api.list.mockRejectedValueOnce(new Error("link_down"));
  const { doc } = await render(api);
  expect(doc.querySelector(".archive-failed")?.textContent).toContain(t("archive.failed"));
  expect(doc.querySelector(".archive-failed")?.textContent).toContain(t("archive.error.offline"));
  await act(async () => (doc.querySelector(".archive-failed button") as HTMLButtonElement).click());
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect(api.list).toHaveBeenCalledTimes(2);
  expect(doc.querySelectorAll(".archive-row")).toHaveLength(3);
});

test("an empty archive says so", async () => {
  const { doc } = await render(fakeApi(async () => []));
  expect(doc.querySelector(".archive-note")?.textContent).toBe(t("archive.empty"));
});

test("archive helpers filter and order without touching the originals", () => {
  expect(sortArchived(rows, "archived").map((row) => row.id)).toEqual(["b", "g", "a"]);
  expect(sortArchived(rows, "updated").map((row) => row.id)).toEqual(["g", "a", "b"]);
  expect(matchesArchiveQuery(rows[0]!, "ALPHA")).toBe(true);
  expect(matchesArchiveQuery(rows[0]!, "/work/alpha")).toBe(true);
  expect(matchesArchiveQuery(rows[0]!, "beta")).toBe(false);
  expect(matchesArchiveQuery(rows[0]!, "   ")).toBe(true);
  expect(archiveWorkspaces(rows)).toEqual([
    { cwd: "/work/beta", count: 1, at: 9_000 },
    { cwd: "/work/alpha", count: 2, at: 3_000 },
  ]);
});

test("createArchiveApi composes host routes with the Electron trash bridge and disappears without either half", async () => {
  const host = { archivedSessions: vi.fn(async () => rows), archiveSession: vi.fn(async () => {}) };
  const bridge = { trash: vi.fn(async (sessionPath: string) => ({ sessionPath })) };
  const api = createArchiveApi(host, bridge);
  expect(api).toBeDefined();
  await expect(api!.list()).resolves.toBe(rows);
  await api!.setArchived("/s/a.jsonl", true, true);
  expect(host.archiveSession).toHaveBeenCalledWith("/s/a.jsonl", true, true);
  await expect(api!.trash!("/s/a.jsonl")).resolves.toEqual({ sessionPath: "/s/a.jsonl" });
  const remote = createArchiveApi(host, null);
  expect(remote?.trash).toBeUndefined();
  await remote!.setArchived("/s/b.jsonl", false);
  expect(host.archiveSession).toHaveBeenCalledWith("/s/b.jsonl", false, undefined);
  expect(createArchiveApi({ archivedSessions: host.archivedSessions }, bridge)).toBeUndefined();
  expect(createArchiveApi(host, undefined)).toBeUndefined();
});
