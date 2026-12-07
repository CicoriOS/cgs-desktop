import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { createClient } from "../src/core/client";
import { initialState } from "../src/core/reducer";
import type { Actions, Client, ClientState, ToolCall, Turn } from "../src/core/types";
import { getSafeguardLanguagePref, resolveSafeguardLanguage, setSafeguardLanguagePref } from "../src/desktop/safeguard-language";
import { SafetyPanel } from "../src/desktop/settings/SafetyPanel";
import { setLocale } from "../src/i18n";
import { ClientProvider } from "../src/ui/client-context";
import { DialogHost } from "../src/ui/dialogs/DialogHost";
import { AppRuntime } from "../src/ui/tabs/runtime";
import { TabBar } from "../src/ui/tabs/TabBar";
import { Toast } from "../src/ui/Toast";
import { TurnView } from "../src/ui/transcript/TurnView";
import { fakeHost, fakeTransport, tick } from "./core/fake";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  setLocale("zh");
  setSafeguardLanguagePref("follow");
});

function setupDom() {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  const storage = new Map<string, string>();
  const localStorageStub = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
  };
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  Object.defineProperty(document, "hasFocus", { value: () => true, configurable: true });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("localStorage", localStorageStub);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { window, document: document as unknown as Document, rootEl: document.getElementById("root") as unknown as HTMLElement };
}

test("TurnView keeps COT collapsed, uses the shared live pulse for its only LED, and leaves completed turns white", async () => {
  setLocale("zh");
  const { rootEl, document } = setupDom();
  const state: ClientState = {
    ...initialState(),
    run: { state: "tool", streaming: true },
  };
  const client = {
    getState: () => state,
    subscribe: () => () => {},
    actions: { notify: () => {}, restoreDraft: () => {}, fork: async () => {}, compact: async () => {} } as unknown as Actions,
  } as unknown as Client;

  const runningCall: ToolCall = { id: "c1", name: "bash", args: { command: "ls" }, status: "running", stream: { text: "out", at: 1 } };
  const liveTurn: Turn = {
    id: "t-live",
    user: { text: "run bash" },
    state: "running",
    startedAt: 100,
    assistant: [
      { id: "m1", items: [{ kind: "thinking", text: "planning" }, { kind: "tool", callId: "c1" }] },
    ],
  };

  const root = createRoot(rootEl);
  await act(async () => {
    root.render(
      <ClientProvider client={client}>
        <TurnView turn={liveTurn} index={0} isLast tools={{ c1: runningCall }} />
      </ClientProvider>,
    );
  });

  // 1. Live turn has COT collapsed by default, and ONLY the single primary gutter Ring (no inner rings in CallChain/ToolCard).
  const proc = document.querySelector("details.proc") as HTMLDetailsElement | null;
  expect(proc).not.toBeNull();
  expect(proc!.hasAttribute("open")).toBe(false);
  expect(document.querySelectorAll(".ring")).toHaveLength(1);
  expect(document.querySelector(".gutter > .ring")).not.toBeNull();
  expect(document.querySelector(".tool-dot")?.getAttribute("data-s")).toBe("running");
  const primaryRing = document.querySelector(".gutter > .ring")!;
  const light = primaryRing.querySelector(".ring-light");
  expect(primaryRing.getAttribute("data-s")).toBe("tool");

  // 2. Live tool failure triggers transient fail spin on primary LED and marks collapsed outer .proc.err with failure count.
  const failedCall: ToolCall = { ...runningCall, status: "fail", result: { isError: true, content: [{ type: "text", text: "err" }] } };
  await act(async () => {
    state.run = { state: "fail", streaming: true, pulse: true };
    root.render(
      <ClientProvider client={client}>
        <TurnView turn={{ ...liveTurn }} index={0} isLast tools={{ c1: failedCall }} />
      </ClientProvider>,
    );
  });
  expect(document.querySelector("details.proc.err")).not.toBeNull();
  expect(document.querySelector("details.proc > summary")?.textContent).toContain("1 项失败");
  expect(document.querySelector("details.tool")?.hasAttribute("open")).toBe(false);
  expect(document.querySelector(".tool-dot")?.getAttribute("data-s")).toBe("fail");
  expect(primaryRing.getAttribute("data-s")).toBe("fail");
  expect(primaryRing.hasAttribute("data-motion")).toBe(true);

  // The same light layer stays mounted so it can fade out while the base color transitions.
  await act(async () => {
    state.run = { state: "done", streaming: false };
    root.render(
      <ClientProvider client={client}>
        <TurnView turn={{ ...liveTurn, state: "done" }} index={0} isLast tools={{ c1: failedCall }} />
      </ClientProvider>,
    );
  });
  expect(primaryRing.getAttribute("data-s")).toBe("done");
  expect(primaryRing.hasAttribute("data-motion")).toBe(false);
  expect(primaryRing.querySelector(".ring-light")).toBe(light);

  // History replay uses the same static completed ring.
  const doneTurn: Turn = {
    id: "t-hist",
    user: { text: "old" },
    state: "done",
    startedAt: 1,
    replyAt: 1001,
    assistant: [
      { id: "hm1", items: [{ kind: "tool", callId: "h1" }] },
      { id: "hm2", items: [{ kind: "text", text: "ok" }] },
    ],
  };
  await act(async () => {
    root.render(
      <ClientProvider client={client}>
        <TurnView
          turn={doneTurn}
          index={0}
          isLast={false}
          tools={{ h1: { id: "h1", name: "read", args: { path: "a.ts" }, status: "ok", result: { isError: false, content: [] } } }}
        />
      </ClientProvider>,
    );
  });
  const histRing = document.querySelector(".gutter > .ring")!;
  expect(histRing.getAttribute("data-s")).toBe("done");
  expect(histRing.hasAttribute("data-motion")).toBe(false);
  await act(async () => root.unmount());
});

test("Toast auto-clears from ClientState and dismisses on click so tab switching never replays old toasts", async () => {
  vi.useFakeTimers();
  const { rootEl, document } = setupDom();
  const socket = fakeTransport();
  const client = createClient(() => socket.transport, fakeHost);
  const root = createRoot(rootEl);
  try {
    await act(async () => {
      root.render(
        <ClientProvider client={client}>
          <Toast />
        </ClientProvider>,
      );
      client.actions.notify("One-shot notice");
    });
    expect(client.getState().toast?.text).toBe("One-shot notice");
    const toastEl = document.querySelector("#toast") as HTMLElement | null;
    expect(toastEl?.textContent).toBe("One-shot notice");

    // Clicking clears ClientState.toast immediately.
    await act(async () => toastEl?.click());
    expect(client.getState().toast).toBeUndefined();
    expect(document.querySelector("#toast")).toBeNull();

    // Auto-expiry timer clears state.toast after 4.5s even without clicking.
    await act(async () => {
      client.actions.notify("Expiring notice");
    });
    expect(client.getState().toast?.text).toBe("Expiring notice");
    await act(async () => {
      vi.advanceTimersByTime(4600);
    });
    expect(client.getState().toast).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    client.close();
  }
});

test("AppRuntime clears tab & sidebar unseen dots immediately on activation/focus and sends attention notification for background dialogs", async () => {
  const { rootEl, document } = setupDom();
  const notifications: string[] = [];
  const childrenReply = [
    { id: "c1", cwd: "/w", sessionPath: "/s1.jsonl", title: "Session 1", ring: "idle" as const, level: "high" as const, updatedAt: 100, unseen: true },
    { id: "c2", cwd: "/w", sessionPath: "/s2.jsonl", title: "Session 2", ring: "idle" as const, level: "high" as const, updatedAt: 200, unseen: false },
  ];
  const sockets = new Map<string, ReturnType<typeof fakeTransport>>();
  const runtime = new AppRuntime({
    connect: (id) => {
      const s = fakeTransport();
      sockets.set(id, s);
      return s.transport;
    },
    host: {
      ...fakeHost,
      sessions: async () => [{ cwd: "/w", sessions: [
        { id: "s1", path: "/s1.jsonl", title: "Session 1", updatedAt: 100 },
        { id: "s2", path: "/s2.jsonl", title: "Session 2", updatedAt: 200 },
      ] }],
      children: async () => childrenReply,
      openChild: async (_cwd, sessionPath) => sessionPath === "/s1.jsonl" ? childrenReply[0]! : childrenReply[1]!,
    },
    onAttention: (ev) => notifications.push(`${ev.tabId}:${ev.dialog.id}`),
  });

  try {
    const t1 = runtime.create({ cwd: "/w", sessionPath: "/s1.jsonl", mode: "session" });
    const t2 = runtime.create({ cwd: "/w", sessionPath: "/s2.jsonl", mode: "session" });
    await tick();
    // Active tab is t2, so t1 is in background. Connect t1's transport and push a Safeguard confirm dialog.
    const sock1 = sockets.get("c1")!;
    sock1.open();
    await tick();
    sock1.respond("set_title_language");
    sock1.respond("get_state", { sessionFile: "/s1.jsonl", isStreaming: true });
    await tick();
    sock1.respond("get_entries", { entries: [], leafId: null });
    await tick();

    sock1.push({ type: "extension_ui_request", id: "sg-bg-1", method: "confirm", title: "Safeguard", message: "Allow?", timeout: 15_000 });
    expect(t1.unseen).toBe(true);
    expect(notifications).toEqual([`${t1.id}:sg-bg-1`]);

    const barRoot = createRoot(rootEl);
    await act(async () => {
      barRoot.render(
        <TabBar
          runtime={runtime}
          firstRun={false}
          onToggleSide={() => {}}
          onToggleRight={() => {}}
          onNewTab={() => {}}
          onRequestClose={() => {}}
          onCloseOthers={() => {}}
          onCloseRight={() => {}}
        />,
      );
    });
    expect(document.querySelector(`[data-tab-id="${t1.id}"] .tab-dot[data-unseen]`)).not.toBeNull();
    const tabRing = () => document.querySelector(`[data-tab-id="${t1.id}"] .tab-status .ring`);
    await act(async () => {
      sock1.push({ type: "extension_ui_request", method: "cancel", targetId: "sg-bg-1" });
      sock1.push({ type: "tool_execution_start", toolCallId: "c1-live" });
    });
    expect(tabRing()?.getAttribute("data-s")).toBe("tool");
    await act(async () => {
      sock1.push({ type: "tool_execution_end", toolCallId: "c1-live" });
    });
    expect(tabRing()?.getAttribute("data-s")).toBe("ok");
    expect(tabRing()?.hasAttribute("data-motion")).toBe(true);
    const light = tabRing()?.querySelector(".ring-light");
    await act(async () => sock1.push({ type: "session_settled" }));
    expect(tabRing()?.getAttribute("data-s")).toBe("done");
    expect(tabRing()?.hasAttribute("data-motion")).toBe(false);
    expect(tabRing()?.querySelector(".ring-light")).toBe(light);
    expect(document.querySelector(`[data-tab-id="${t1.id}"] .tab-dot[data-unseen]`)).not.toBeNull();
    expect(t1.busy()).toBe(false);

    // Activating t1 immediately clears t1.unseen AND suppresses c1's child.unseen even after switching away.
    await act(async () => {
      runtime.activate(t1.id);
    });
    expect(t1.unseen).toBe(false);
    expect(document.querySelector(`[data-tab-id="${t1.id}"] .tab-dot[data-unseen]`)).toBeNull();
    expect(tabRing()).toBeNull();
    expect(runtime.children.find((c) => c.id === "c1")?.unseen).toBe(false);
    await act(async () => {
      runtime.activate(t2.id);
    });
    expect(runtime.children.find((c) => c.id === "c1")?.unseen).toBe(false);
    await act(async () => barRoot.unmount());
  } finally {
    runtime.dispose();
  }
});

test("RightPanel renders pure icon tabs for btw & stats, hides them when empty, and strips btw/stats buttons from topbar", async () => {
  setLocale("zh");
  const { rootEl, document } = setupDom();
  const root = createRoot(rootEl);

  const renderState = async (turns: Turn[], withDesktop: boolean) => {
    const win = document.defaultView as unknown as { cgsDesktop?: unknown };
    if (withDesktop) win.cgsDesktop = { host: {} };
    else delete win.cgsDesktop;
    vi.stubGlobal("window", win);
    const state: ClientState = { ...initialState(), activeCwd: "/w", turns, btw: [{ id: "b1", question: "q", answer: "a", status: "complete" }] };
    const client = {
      getState: () => state,
      subscribe: () => () => {},
      actions: {
        loadBtw: async () => {},
        loadStats: async () => ({ total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, rows: [], main: { used: 0, window: 100 }, subagents: [] }),
        renameSession: async () => {},
        watchWorkspace: () => () => {},
        gitStatus: async () => ({ isRepo: false, ahead: 0, behind: 0, files: [] }),
      } as unknown as Actions,
    } as unknown as Client;
    // Re-evaluate `src/ui/desktop.ts` module boundary across desktop vs web globals.
    vi.resetModules();
    const [
      { ClientProvider: ProviderMod },
      { setLocale: setLocaleMod },
      { Topbar: TopbarMod },
      { RightPanel: RightMod },
    ] = await Promise.all([
      import("../src/ui/client-context"),
      import("../src/i18n"),
      import("../src/ui/Topbar"),
      import("../src/ui/right/RightPanel"),
    ]);
    setLocaleMod("zh");
    await act(async () => {
      root.render(
        <ProviderMod client={client}>
          <TopbarMod onToggleSide={() => {}} onToggleRight={() => {}} inSession={turns.length > 0} firstRun={false} />
          <RightMod />
        </ProviderMod>,
      );
      await tick();
    });
  };

  try {
    // 1. Desktop empty: topbar has no btw/stats, RightPanel has 3 workspace icon tabs only.
    await renderState([], true);
    expect(document.querySelectorAll("#topbar button.icon")).toHaveLength(2); // left + right panel toggle only
    const emptyTabs = [...document.querySelectorAll(".right-tab")];
    expect(emptyTabs).toHaveLength(3);
    expect(emptyTabs.every((el) => el.querySelector("span:not(.right-count)") === null)).toBe(true);

    // 2. Desktop non-empty: 5 icon tabs (task, git, files, btw, stats); clicking btw shows BtwPanel.
    const sampleTurn: Turn = { id: "t1", user: { text: "hi" }, assistant: [], state: "done", startedAt: 1 };
    await renderState([sampleTurn], true);
    const fullTabs = [...document.querySelectorAll(".right-tab")];
    expect(fullTabs).toHaveLength(5);
    await act(async () => (fullTabs[3] as HTMLElement).click());
    expect(document.querySelector("#btw-form")).not.toBeNull();
    expect(document.querySelector(".btw-head")?.textContent).toContain("旁路问题");

    // 3. Web/PWA non-empty: only btw & stats (no task/git/files).
    await renderState([sampleTurn], false);
    expect(document.querySelectorAll(".right-tab")).toHaveLength(2);

    // 4. Web/PWA empty: RightPanel hidden (returns null) and Topbar omits right-panel toggle.
    await renderState([], false);
    expect(document.querySelector(".right-panel")).toBeNull();
    expect(document.querySelectorAll("#topbar button.icon")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
  }
});

test("ConfirmDialog sends extension_ui_activity to pause countdown on presence and restarts 15s countdown on blur/tab switch", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  setLocale("zh");
  const { window, rootEl, document } = setupDom();
  const t = fakeTransport();
  const client = createClient(() => t.transport, fakeHost);
  const root = createRoot(rootEl);

  const renderHost = async (active: boolean) => {
    await act(async () => {
      root.render(
        <ClientProvider client={client}>
          <DialogHost active={active} />
        </ClientProvider>,
      );
      await vi.advanceTimersByTimeAsync(0);
    });
  };

  try {
    await renderHost(true);
    await act(async () => {
      t.open();
      t.respond("set_title_language");
      t.respond("get_state", { sessionFile: "/s.jsonl", isStreaming: false });
      for (let i = 0; i < 6; i++) await Promise.resolve();
      t.respond("get_entries", { entries: [], leafId: null });
      for (let i = 0; i < 6; i++) await Promise.resolve();
      t.push({ type: "extension_ui_request", id: "sg-p1", method: "confirm", title: "Safeguard", message: "Check", timeout: 15_000 });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(document.querySelector(".dlg-countdown")?.textContent).toContain("15s");

    // Mouse movement enters presence -> pauses countdown and sends active: true.
    await act(async () => {
      window.dispatchEvent(new window.Event("pointermove"));
    });
    expect(document.querySelector(".dlg-waiting")?.textContent).toBe("等待你的决策");
    expect(t.sent.some((f) => f.type === "extension_ui_activity" && f.id === "sg-p1" && f.active === true)).toBe(true);

    // Even after 20s, OK remains enabled while present.
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect((document.querySelector(".dlg-btns .primary") as HTMLButtonElement).disabled).toBe(false);

    // Switching away (active=false) restarts 15s countdown and sends active: false, timeoutMs: 15000.
    await renderHost(false);
    expect(t.sent.some((f) => f.type === "extension_ui_activity" && f.id === "sg-p1" && f.active === false && f.timeoutMs === 15_000)).toBe(true);
    expect(document.querySelector(".dlg-countdown")?.textContent).toContain("15s");
  } finally {
    await act(async () => root.unmount());
    client.close();
  }
});

test("SafetyPanel safeguard language selector updates desktop safeguardLanguage sync without affecting non-desktop clients", async () => {
  setLocale("zh");
  const { rootEl, document } = setupDom();
  const socket = fakeTransport();
  const client = createClient(() => socket.transport, fakeHost, {
    safeguardLanguage: {
      get: resolveSafeguardLanguage,
      subscribe: (cb) => {
        const timer = setInterval(cb, 0);
        return () => clearInterval(timer);
      },
    },
  });
  const root = createRoot(rootEl);

  try {
    await act(async () => {
      root.render(
        <ClientProvider client={client}>
          <SafetyPanel api={{ read: async () => ({ approvalMode: "safeguard" }), save: async (s) => s }} />
        </ClientProvider>,
      );
      await tick();
      socket.open();
      await tick();
    });
    expect(socket.sent.some((f) => f.type === "set_safeguard_language" && f.language === "Chinese (Simplified)")).toBe(true);

    const select = document.querySelector('select[aria-label="Safeguard 提示语言"]') as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    expect(getSafeguardLanguagePref()).toBe("follow");
    setSafeguardLanguagePref("en");
    expect(resolveSafeguardLanguage()).toBe("English");

    // Non-desktop client (no safeguardLanguage option) never sends set_safeguard_language.
    const webSock = fakeTransport();
    const webClient = createClient(() => webSock.transport, fakeHost);
    webSock.open();
    await tick();
    expect(webSock.sent.some((f) => f.type === "set_safeguard_language")).toBe(false);
    webClient.close();
  } finally {
    await act(async () => root.unmount());
    client.close();
  }
});

test("ConversationView shows the desktop workspace hint and keeps the dock and dialogs outside transcript scrolling", async () => {
  const { rootEl, document } = setupDom();
  const root = createRoot(rootEl);

  const mountView = async (withDesktop: boolean, incognito: boolean, turns: Turn[]) => {
    const win = document.defaultView as unknown as { cgsDesktop?: unknown };
    if (withDesktop) win.cgsDesktop = { host: {} };
    else delete win.cgsDesktop;
    vi.stubGlobal("window", win);
    vi.resetModules();
    const [{ ClientProvider: ProviderMod }, { ConversationView: ViewMod, INITIAL_VIEW_UI: InitUi }] = await Promise.all([
      import("../src/ui/client-context"),
      import("../src/ui/tabs/ConversationView"),
    ]);
    const state: ClientState = {
      ...initialState(),
      workspacesLoaded: true,
      workspaces: [{ cwd: "/repo/demo", sessions: [] }],
      activeCwd: "/repo/demo",
      turns,
      dialogs: turns.length > 0 ? [{ id: "d1", method: "confirm", title: "Review request", message: "Continue?" }] : [],
      todos: turns.length > 0 ? [{ name: "Plan", tasks: [{ content: "Pending task", status: "pending" }] }] : [],
    };
    const client = {
      getState: () => state,
      subscribe: () => () => {},
      actions: { notify: () => {} } as unknown as Actions,
    } as unknown as Client;
    await act(async () => {
      root.render(
        <ProviderMod client={client}>
          <ViewMod tab={{ incognito, cwd: "/repo/demo", autoFollow: true, scrollTop: 0 } as never} ui={InitUi} />
        </ProviderMod>,
      );
    });
  };

  try {
    await mountView(true, false, []);
    expect(document.querySelector(".composer-ws")?.textContent).toBe("/repo/demo");

    await mountView(true, true, []);
    expect(document.querySelector(".composer-ws")).toBeNull();

    await mountView(false, false, []);
    expect(document.querySelector(".composer-ws")).toBeNull();

    await mountView(true, false, [{ id: "t1", user: { text: "hello" }, assistant: [], state: "done", startedAt: 1 }]);
    expect(document.querySelector(".composer-ws")).toBeNull();
    expect(document.querySelector(".main-pane > .scroller + .chat-dock #composer")).not.toBeNull();
    expect(document.querySelector(".chat-dock > .dlg-wrap [role=alertdialog]")?.textContent).toContain("Review request");
    expect(document.querySelector('.chat-dock > #dock [data-dock="todo"]')?.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".scroller .dock-drawer")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

test("AppRuntime.openIncognito keeps incognito isolated and never steals or closes an existing session tab's child stream", async () => {
  setupDom();
  const openChildCalls: Array<{ cwd: string; sessionPath?: string; incognito?: boolean }> = [];
  const closedIds: string[] = [];
  const sockets = new Map<string, ReturnType<typeof fakeTransport>>();
  const normalChild = { id: "c-normal", cwd: "/repo/demo", sessionPath: "/s1.jsonl", title: "Normal", ring: "idle" as const, level: "high" as const, updatedAt: 100, unseen: false };
  const incogChild = { id: "c-incog", cwd: "/tmp/cgs-incognito-test", title: "", ring: "idle" as const, level: "high" as const, updatedAt: 200, unseen: false, incognito: true as const };
  const runtime = new AppRuntime({
    connect: (id) => {
      const s = fakeTransport();
      const baseClose = s.transport.close;
      s.transport.close = () => {
        closedIds.push(id);
        baseClose();
      };
      sockets.set(id, s);
      return s.transport;
    },
    host: {
      ...fakeHost,
      sessions: async () => [{ cwd: "/repo/demo", sessions: [{ id: "s1", path: "/s1.jsonl", title: "Normal", updatedAt: 100 }] }],
      children: async () => [normalChild],
      openChild: async (cwd, sessionPath, options) => {
        openChildCalls.push({ cwd, sessionPath, incognito: options?.incognito });
        return options?.incognito ? incogChild : normalChild;
      },
    },
  });
  try {
    const sessionTab = runtime.create({ cwd: "/repo/demo", sessionPath: "/s1.jsonl", mode: "session" });
    await tick();
    expect(sessionTab.state.childId).toBe("c-normal");

    const incogTab = runtime.openIncognito();
    await tick();
    expect(incogTab.state.childId).toBe("c-incog");
    expect(openChildCalls.some((c) => c.incognito === true)).toBe(true);
    expect(closedIds).not.toContain("c-normal");

    runtime.closeTab(incogTab.id);
    expect(closedIds).toContain("c-incog");
    expect(closedIds).not.toContain("c-normal");
    expect(sessionTab.state.childId).toBe("c-normal");
  } finally {
    runtime.dispose();
  }
});
