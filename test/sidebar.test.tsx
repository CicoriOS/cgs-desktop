import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { createClient } from "../src/core/client";
import { initialState } from "../src/core/reducer";
import type { Actions, ChildStatus, Client, ClientState, Workspace } from "../src/core/types";
import { t } from "../src/i18n";
import { ClientProvider } from "../src/ui/client-context";
import { Sidebar, type SidebarTabs } from "../src/ui/Sidebar";
import { fakeHost, tick } from "./core/fake";

afterEach(() => vi.unstubAllGlobals());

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
  }
});
/** The sidebar over a stub client with two workspaces: `/a` has a conversation and is open, `/b` has none. */
async function renderTree(tabs?: SidebarTabs, overrides?: Partial<ClientState>) {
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
    ...overrides,
  } as ClientState;
  const client = { getState: () => state, subscribe: () => () => {}, actions: { newSession } as unknown as Actions } as unknown as Client;
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  const render = async (nextTabs?: SidebarTabs) => {
    await act(async () => root.render(<ClientProvider client={client}><Sidebar onAddWorkspace={() => {}} onNavigate={() => {}} onOpenSettings={() => {}} tabs={nextTabs} /></ClientProvider>));
  };
  await render(tabs);
  const doc = document as unknown as Document;
  const head = (cwd: string) => doc.querySelector<HTMLElement>(`.ws-head[title="${cwd}"]`)!;
  return { doc, render, newSession, head, unmount: () => act(async () => root.unmount()) };
}

test("a workspace without conversations starts one when clicked, so it never has to be dropped in again", async () => {
  const { head, newSession, unmount } = await renderTree();
  try {
    await act(async () => head("/b").click());
    expect(newSession).toHaveBeenCalledWith("/b");
  } finally {
    await unmount();
  }
});

test("New chat starts in the workspace that was clicked, not the one that was open", async () => {
  const { doc, head, newSession, unmount } = await renderTree();
  try {
    const newChat = () => doc.querySelector("#new-chat") as HTMLElement;
    await act(async () => newChat().click());
    expect(newSession).toHaveBeenLastCalledWith(undefined); // nothing clicked: the open conversation's workspace
    await act(async () => head("/a").click());
    await act(async () => newChat().click());
    expect(newSession).toHaveBeenLastCalledWith("/a");
  } finally {
    await unmount();
  }
});

const workspace = (cwd: string, updatedAt = 0): Workspace => ({
  cwd, sessions: [{ path: `${cwd}/s.jsonl`, id: cwd, title: cwd, updatedAt }],
});

const childrenStatus = (cwd: string, status?: Partial<ChildStatus>): ChildStatus => ({
  id: cwd, cwd, sessionPath: `${cwd}/s.jsonl`, title: cwd, updatedAt: 0, ring: "idle", level: "high", unseen: false, ...status,
});

function sidebarTabs(workspaces: readonly Workspace[]): SidebarTabs {
  return {
    workspaces, children: [], liveSessions: new Map(), activeCwd: "/a", sessionFile: "/a/s.jsonl", title: "/a",
    onNavigate: vi.fn(), onNewTab: vi.fn(), onOpenWorkspace: vi.fn(), onOpenSession: vi.fn(), onAddWorkspace: vi.fn(),
    onIncognito: vi.fn(), onOpenArchive: vi.fn(), onPinWorkspace: vi.fn(), onRemoveWorkspace: vi.fn(),
  };
}

test("current and automatically opened folders stay open, and only the arrow toggles them", async () => {
  const tabs = sidebarTabs([workspace("/a"), workspace("/b"), workspace("/c")]);
  const { head, render, unmount } = await renderTree(tabs);
  const arrow = (cwd: string) => head(cwd).querySelector<HTMLButtonElement>(".ws-chev")!;
  const open = (cwd: string) => arrow(cwd).getAttribute("aria-expanded");
  try {
    expect(open("/a")).toBe("true");
    expect(open("/b")).toBe("false");
    await render({ ...tabs, activeCwd: "/c", sessionFile: "/c/s.jsonl", children: [childrenStatus("/b", { ring: "work" })] });
    expect(open("/a")).toBe("true");
    expect(open("/b")).toBe("true");
    expect(open("/c")).toBe("true");
    await render(tabs);
    expect(open("/b")).toBe("true");
    expect(open("/c")).toBe("true");

    await act(async () => arrow("/b").click());
    expect(open("/b")).toBe("false");
    expect(tabs.onOpenWorkspace).not.toHaveBeenCalled();
    await render({ ...tabs, activeCwd: "/b", sessionFile: "/b/s.jsonl", children: [childrenStatus("/b", { unseen: true })] });
    await act(async () => head("/b").click());
    expect(tabs.onOpenWorkspace).toHaveBeenCalledWith("/b");
    expect(tabs.onNewTab).not.toHaveBeenCalled();
    expect(open("/b")).toBe("false");
    await act(async () => arrow("/b").click());
    expect(open("/b")).toBe("true");
  } finally {
    await unmount();
  }
});

test("workspace recency never reshuffles existing unpinned folders and new ones append", async () => {
  const tabs = sidebarTabs([workspace("/a", 2), workspace("/b", 1)]);
  const { doc, render, unmount } = await renderTree(tabs);
  const order = () => [...doc.querySelectorAll(".ws-head")].map((head) => head.getAttribute("title"));
  try {
    expect(order()).toEqual(["/a", "/b"]);
    const refreshed = [workspace("/c", 4), workspace("/b", 3), workspace("/a", 2)];
    await render({ ...tabs, workspaces: refreshed });
    expect(order()).toEqual(["/a", "/b", "/c"]);
    await render({
      ...tabs, workspaces: [{ ...refreshed[0]!, pinnedAt: 1 }, { ...refreshed[1]!, pinnedAt: 2 }, refreshed[2]!],
    });
    expect(order()).toEqual(["/b", "/c", "/a"]);
    await render({ ...tabs, workspaces: refreshed });
    expect(order()).toEqual(["/a", "/b", "/c"]);
  } finally {
    await unmount();
  }
});

test("incognito and archived contexts cannot add rows or select a visible conversation", async () => {
  const tabs = sidebarTabs([workspace("/a")]);
  const { doc, render, unmount } = await renderTree(tabs, { activeCwd: "/tmp/incognito", sessionFile: "/a/s.jsonl", title: "Private" });
  const children = [
    childrenStatus("/tmp/incognito", { incognito: true }),
    childrenStatus("/a", { sessionPath: "/a/archived.jsonl", title: "Archived" }),
  ];
  try {
    expect(doc.querySelector(".sess.active")).not.toBeNull();
    await render({ ...tabs, activeCwd: "", sessionFile: undefined, title: "", children });
    expect(doc.querySelectorAll(".ws-head")).toHaveLength(1);
    expect(doc.querySelectorAll(".sess")).toHaveLength(1);
    expect(doc.querySelector(".sess.active")).toBeNull();
    await render({ ...tabs, activeCwd: "/a", sessionFile: "/a/archived.jsonl", title: "Archived", children });
    expect(doc.querySelectorAll(".sess")).toHaveLength(1);
    expect(doc.querySelector(".sess")?.textContent).not.toContain("Archived");
  } finally {
    await unmount();
  }
});

test("live tab rings and unread dots take precedence over child polling only for open tabs", async () => {
  const tabs = {
    ...sidebarTabs([workspace("/a"), workspace("/b"), workspace("/remote")]),
    children: [childrenStatus("/b"), childrenStatus("/remote", { ring: "think" })],
  };
  const { head, render, unmount } = await renderTree(tabs);
  const row = (cwd: string) => head(cwd).parentElement?.querySelector(".sess");
  const ring = (cwd: string) => row(cwd)?.querySelector(".ring")?.getAttribute("data-s");
  try {
    expect(row("/b")).toBeNull();
    await render({
      ...tabs, liveSessions: new Map([["/b/s.jsonl", { ring: "tool", level: "medium", unseen: false, spin: true }]]),
    });
    expect(ring("/b")).toBe("tool");
    expect(row("/b")?.querySelector(".unseen")).toBeNull();
    expect(ring("/remote")).toBe("think");
    const staleChildren = [childrenStatus("/b", { ring: "think", unseen: true }), tabs.children[1]!];
    await render({
      ...tabs, children: staleChildren, liveSessions: new Map([["/b/s.jsonl", { ring: "done", level: "medium", unseen: true, spin: false }]]),
    });
    expect(ring("/b")).toBe("done");
    expect(row("/b")?.querySelector(".unseen")).not.toBeNull();
    await render({
      ...tabs, children: staleChildren, activeCwd: "/b", sessionFile: "/b/s.jsonl",
      liveSessions: new Map([["/b/s.jsonl", { ring: "idle", level: "medium", unseen: false, spin: false }]]),
    });
    expect(ring("/b")).toBeUndefined();
    expect(row("/b")?.querySelector(".unseen")).toBeNull();
  } finally {
    await unmount();
  }
});
