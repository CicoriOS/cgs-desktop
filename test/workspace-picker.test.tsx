import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { initialState } from "../src/core/reducer";
import type { Actions, Client } from "../src/core/types";
import { ClientProvider } from "../src/ui/client-context";
import { WorkspacePicker } from "../src/ui/WorkspaceDialog";

afterEach(() => vi.unstubAllGlobals());

async function render(listing: Record<string, string[]>, onAddWorkspace?: (cwd: string) => void) {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const completePath = vi.fn(async (typed: string) => ({ exists: true, entries: listing[typed] ?? [] }));
  const addWorkspace = vi.fn(async () => {});
  const client = { getState: () => initialState(), subscribe: () => () => {}, actions: { completePath, addWorkspace } as unknown as Actions } as unknown as Client;
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root.render(<ClientProvider client={client}><WorkspacePicker onAddWorkspace={onAddWorkspace} /></ClientProvider>));
  const doc = document as unknown as Document;
  return { doc, completePath, addWorkspace, rows: () => Array.from(doc.querySelectorAll(".ws-row")) as HTMLElement[] };
}

test("the box starts empty with the drives listed by name; a click goes into a directory and adds nothing, the arrow adds", async () => {
  const { doc, completePath, addWorkspace, rows } = await render({ "/": ["C:\\", "D:\\"], "C:\\": ["C:\\Users", "C:\\Windows"] });
  const input = doc.querySelector(".ws-input input") as HTMLInputElement;
  const go = doc.querySelector(".ws-go") as HTMLButtonElement;
  expect(input.value).toBe("");
  expect(go.disabled).toBe(true);
  expect(rows().map((r) => r.textContent)).toEqual(["C:\\", "D:\\"]);

  await act(async () => rows()[0]!.click());
  expect(completePath).toHaveBeenLastCalledWith("C:\\");
  expect(addWorkspace).not.toHaveBeenCalled();
  expect(rows().map((r) => r.textContent)).toEqual(["Users", "Windows"]);

  await act(async () => rows()[0]!.click());
  expect((doc.querySelector(".ws-go") as HTMLButtonElement).disabled).toBe(false);
  await act(async () => (doc.querySelector(".ws-go") as HTMLButtonElement).click());
  expect(addWorkspace).toHaveBeenCalledWith("C:\\Users");
});

test("a desktop workspace picker delegates the selected path to its tab-opening handler", async () => {
  const onAddWorkspace = vi.fn();
  const { doc, addWorkspace, rows } = await render({ "/": ["/work"] }, onAddWorkspace);
  await act(async () => rows()[0]!.click());
  await act(async () => (doc.querySelector(".ws-go") as HTMLButtonElement).click());
  expect(onAddWorkspace).toHaveBeenCalledWith("/work");
  expect(addWorkspace).not.toHaveBeenCalled();
});
