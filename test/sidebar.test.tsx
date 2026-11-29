import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { createClient } from "../src/core/client";
import { initialState } from "../src/core/reducer";
import type { Actions, Client, ClientState } from "../src/core/types";
import { t } from "../src/i18n";
import { ClientProvider } from "../src/ui/client-context";
import { Sidebar } from "../src/ui/Sidebar";
import { fakeHost, tick } from "./core/fake";

test("with no workspace the only primary action is Add workspace", async () => {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const add = vi.fn();
  const spawn = vi.fn(fakeHost.openChild);
  const client = createClient(() => { throw new Error("must not attach without a workspace"); }, {
    ...fakeHost, info: async () => ({ cwd: "" }), children: async () => [], openChild: spawn,
  });
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  try {
    await act(async () => {
      root.render(<ClientProvider client={client}><Sidebar onAddWorkspace={add} onNavigate={() => {}} onOpenSettings={() => {}} /></ClientProvider>);
      await tick();
    });
    const buttons = document.querySelectorAll(".side-top button");
    expect(buttons.length).toBe(1);
    expect(buttons[0]?.textContent).toBe(t("side.addWorkspace"));
    expect(buttons[0]?.classList.contains("primary")).toBe(true);
    await act(async () => buttons[0]?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(add).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    client.close();
    vi.unstubAllGlobals();
  }
});
/** The sidebar over a stub client with two workspaces: `/a` has a conversation and is open, `/b` has none. */
async function renderTree() {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const newSession = vi.fn(async () => {});
  const state = {
    ...initialState(),
    activeCwd: "/a",
    workspaces: [
      { cwd: "/a", sessions: [{ path: "/a/s.jsonl", id: "s", title: "old", updatedAt: 1 }] },
      { cwd: "/b", sessions: [] },
    ],
  } as ClientState;
  const client = { getState: () => state, subscribe: () => () => {}, actions: { newSession } as unknown as Actions } as unknown as Client;
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root.render(<ClientProvider client={client}><Sidebar onAddWorkspace={() => {}} onNavigate={() => {}} onOpenSettings={() => {}} /></ClientProvider>));
  const doc = document as unknown as Document;
  return { doc, newSession, head: (cwd: string) => doc.querySelector(`.ws-head[title="${cwd}"]`) as HTMLElement };
}

test("a workspace without conversations starts one when clicked, so it never has to be dropped in again", async () => {
  const { head, newSession } = await renderTree();
  await act(async () => head("/b").click());
  expect(newSession).toHaveBeenCalledWith("/b");
});

test("New chat starts in the workspace that was clicked, not the one that was open", async () => {
  const { doc, head, newSession } = await renderTree();
  const newChat = () => doc.querySelector("#new-chat") as HTMLElement;
  await act(async () => newChat().click());
  expect(newSession).toHaveBeenLastCalledWith(undefined); // nothing clicked: the open conversation's workspace
  await act(async () => head("/a").click());
  await act(async () => newChat().click());
  expect(newSession).toHaveBeenLastCalledWith("/a");
});
