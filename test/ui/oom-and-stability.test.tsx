import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { initialState } from "../../src/core/reducer";
import type { Actions, Client, ClientState, SubagentInfo } from "../../src/core/types";
import { ClientProvider } from "../../src/ui/client-context";
import { StatsPanel } from "../../src/ui/StatsPanel";
import { RightPanel } from "../../src/ui/right/RightPanel";
import { SubagentTab } from "../../src/ui/SubagentWindow";
import { DialogHost } from "../../src/ui/dialogs/DialogHost";
import { InstantQuotaDecision } from "../../src/ui/InstantQuota";
import { t } from "../../src/i18n";
import { Composer } from "../../src/ui/composer/Composer";
import { DraftController, TabDraftContext } from "../../src/ui/tabs/draft";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setupDom() {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (!("localStorage" in globalThis)) {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    });
  }
  const rootEl = document.getElementById("root") as unknown as HTMLElement;
  const root: Root = createRoot(rootEl);
  return { window, document, root };
}

function makeClient(initial: ClientState, actionsOverride: Partial<Actions> = {}) {
  let state = initial;
  const listeners = new Set<() => void>();
  const client = {
    getState: () => state,
    subscribe: (cb: () => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    actions: {
      loadStats: vi.fn(async () => ({
        total: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
        rows: [],
        main: { used: 10, window: 1000 },
        subagents: [],
      })),
      subagentTranscript: vi.fn(async () => ({ messages: [], nextByte: 0 })),
      gitStatus: vi.fn(async () => ({ isRepo: true, ahead: 0, behind: 0, files: [] })),
      watchWorkspace: vi.fn(() => () => {}),
      listDir: vi.fn(async () => []),
      readFile: vi.fn(async () => ({ binary: false, text: "" })),
      answerDialog: vi.fn(),
      send: vi.fn(async () => {}),
      injectNow: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      loadBtw: vi.fn(async () => {}),
      ...actionsOverride,
    } as unknown as Actions,
  } as unknown as Client;
  return {
    client,
    update(patch: Partial<ClientState>) {
      state = { ...state, ...patch };
      for (const cb of listeners) cb();
    },
  };
}

test("StatsPanel only polls when active, busy, and visible", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { window, document, root } = setupDom();
  let visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

  const { client, update } = makeClient({
    ...initialState(),
    turns: [{ id: "t1", state: "done", startedAt: 1, user: { text: "hi" }, assistant: [] }],
    run: { state: "idle", streaming: false },
  });
  const loadStats = client.actions.loadStats as ReturnType<typeof vi.fn>;

  // Inactive tab: zero requests even if mounted.
  await act(async () => {
    root.render(<ClientProvider client={client}><StatsPanel active={false} /></ClientProvider>);
  });
  expect(loadStats).toHaveBeenCalledTimes(0);

  // Active & idle: fetches once, never schedules a 4s loop.
  await act(async () => {
    root.render(<ClientProvider client={client}><StatsPanel active={true} /></ClientProvider>);
  });
  expect(loadStats).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(12_000);
  });
  expect(loadStats).toHaveBeenCalledTimes(1);

  // Busy & visible: polls every 4s.
  await act(async () => {
    update({ run: { state: "work", streaming: true } });
  });
  expect(loadStats).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4000);
  });
  expect(loadStats).toHaveBeenCalledTimes(3);

  // Hidden document pauses polling.
  visibility = "hidden";
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(12_000);
  });
  expect(loadStats).toHaveBeenCalledTimes(3);
  await act(async () => { root.unmount(); });
});

test("RightPanel stops workspace watching and git polling when inactive or switched to stats", async () => {
  const { document, root } = setupDom();
  const { client } = makeClient({
    ...initialState(),
    activeCwd: "/repo",
    turns: [{ id: "t1", state: "done", startedAt: 1, user: { text: "hi" }, assistant: [] }],
  });
  const watchWorkspace = client.actions.watchWorkspace as ReturnType<typeof vi.fn>;
  const gitStatus = client.actions.gitStatus as ReturnType<typeof vi.fn>;

  await act(async () => {
    root.render(<ClientProvider client={client}><RightPanel active={false} /></ClientProvider>);
  });
  expect(watchWorkspace).not.toHaveBeenCalled();
  expect(gitStatus).not.toHaveBeenCalled();

  await act(async () => {
    root.render(<ClientProvider client={client}><RightPanel active={true} /></ClientProvider>);
  });
  const statsTab = [...document.querySelectorAll('[role="tab"]')].at(-1) as HTMLElement | undefined;
  expect(statsTab).toBeDefined();
  const beforeCalls = gitStatus.mock.calls.length;
  await act(async () => { statsTab!.click(); });
  // Switching to stats must not trigger extra gitStatus calls.
  expect(gitStatus).toHaveBeenCalledTimes(beforeCalls);
  await act(async () => { root.unmount(); });
});

test("SubagentTab only loads subagent transcripts when its tab is active", async () => {
  const { root } = setupDom();
  const sub: SubagentInfo = { id: "s1", index: 0, agent: "scout", status: "running", description: "scan" };
  const { client } = makeClient({ ...initialState(), subagents: [sub] });
  const subagentTranscript = client.actions.subagentTranscript as ReturnType<typeof vi.fn>;

  await act(async () => {
    root.render(<ClientProvider client={client}><SubagentTab id="s1" active={false} /></ClientProvider>);
  });
  expect(subagentTranscript).toHaveBeenCalledTimes(0);

  await act(async () => {
    root.render(<ClientProvider client={client}><SubagentTab id="s1" active={true} /></ClientProvider>);
  });
  expect(subagentTranscript).toHaveBeenCalledTimes(1);
  await act(async () => { root.unmount(); });
});

test("DialogHost ignores timeouts and Escape when inactive or inside an inert ancestor", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const { window, document, root } = setupDom();
  const { client } = makeClient({
    ...initialState(),
    dialogs: [{ id: "d1", method: "confirm", title: "Confirm?", message: "Proceed?", timeout: 5000 }],
  });
  const answerDialog = client.actions.answerDialog as ReturnType<typeof vi.fn>;

  await act(async () => {
    root.render(
      <div inert={true as unknown as boolean}>
        <ClientProvider client={client}><DialogHost active={false} /></ClientProvider>
      </div>,
    );
  });

  await act(async () => {
    const ev = Object.assign(new window.Event("keydown", { bubbles: true }), { key: "Escape" });
    document.dispatchEvent(ev);
    await vi.advanceTimersByTimeAsync(6000);
  });
  expect(answerDialog).not.toHaveBeenCalled();
  await act(async () => { root.unmount(); });
});

test("the Instant decision shows the exact paid target only while the current view controls the session", async () => {
  const { window, document, root } = setupDom();
  const target = { provider: "cgs-openai", modelId: "main-model" };
  const wait = vi.fn();
  const switchModel = vi.fn(async () => {});
  const { client, update } = makeClient({
    ...initialState(),
    model: { provider: "cgs-openai", id: "cgs-instant", name: "Instant", capabilities: { instant: true } },
    connection: "ready",
    control: { you: true },
    instantQuotaChoice: { state: { status: "exhausted", nextRefreshAt: 1_800_000_000, mainAgent: target }, observedAt: 0 },
  }, { waitForInstantRefresh: wait, switchInstantToMain: switchModel });
  await act(async () => root.render(<ClientProvider client={client}><InstantQuotaDecision active /></ClientProvider>));
  const dialog = document.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain("cgs-openai/main-model");
  expect(dialog?.textContent).toContain(t("instant.switchBilling"));
  expect(dialog?.querySelector(".primary")?.textContent).toBe(t("instant.wait"));
  await act(async () => dialog?.querySelector(".primary")?.dispatchEvent(new window.Event("click", { bubbles: true })));
  expect(wait).toHaveBeenCalledTimes(1);
  expect(switchModel).not.toHaveBeenCalled();
  await act(async () => [...dialog!.querySelectorAll("button")].at(-1)!.dispatchEvent(new window.Event("click", { bubbles: true })));
  expect(switchModel).toHaveBeenCalledExactlyOnceWith(target);
  await act(async () => update({ control: { you: false } }));
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  await act(async () => root.unmount());
});

test("Composer preserves draftRestore images on remount without duplicating already consumed restores", async () => {
  const { document, root } = setupDom();
  const { client, update } = makeClient({
    ...initialState(),
    draftRestore: {
      seq: 1,
      text: "recovered",
      images: [{ mimeType: "image/png", data: "ZmFrZQ==" }],
    },
  });
  const draft = new DraftController();

  await act(async () => {
    root.render(
      <TabDraftContext.Provider value={draft}>
        <ClientProvider client={client}><Composer /></ClientProvider>
      </TabDraftContext.Provider>,
    );
  });
  expect(draft.state.text).toContain("recovered");
  expect(draft.state.images).toHaveLength(1);

  // Remounting while draftRestore still carries the same seq must not duplicate images or text.
  await act(async () => {
    root.render(
      <TabDraftContext.Provider value={draft}>
        <ClientProvider client={client}><Composer /></ClientProvider>
      </TabDraftContext.Provider>,
    );
  });
  expect(draft.state.text).toBe("recovered");
  expect(draft.state.images).toHaveLength(1);

  // Unmount and remount again with same client & seq: still consumed once.
  await act(async () => { root.unmount(); });
  const root2 = createRoot(document.getElementById("root") as unknown as HTMLElement);
  update({
    draftRestore: {
      seq: 1,
      text: "recovered",
      images: [{ mimeType: "image/png", data: "ZmFrZQ==" }],
    },
  });
  await act(async () => {
    root2.render(
      <TabDraftContext.Provider value={draft}>
        <ClientProvider client={client}><Composer /></ClientProvider>
      </TabDraftContext.Provider>,
    );
  });
  expect(draft.state.text).toBe("recovered");
  expect(draft.state.images).toHaveLength(1);
  await act(async () => { root2.unmount(); });
});

test("Composer previews, removes, restores and submits long clipboard text as draft cards", async () => {
  const { window, document, root } = setupDom();
  const { client } = makeClient({ ...initialState(), activeCwd: "/w", connection: "ready" });
  const draft = new DraftController({ text: "inspect", refs: ["/w/log.txt"] });
  const log = Array.from({ length: 11 }, (_, i) => `line ${i + 1}`).join("\n");
  const second = "second".repeat(200);

  try {
    await act(async () => {
      root.render(
        <TabDraftContext.Provider value={draft}>
          <ClientProvider client={client}><Composer /></ClientProvider>
        </TabDraftContext.Provider>,
      );
    });
    const area = document.querySelector("textarea")!;
    const paste = async (text: string) => {
      const event = Object.assign(new window.Event("paste", { bubbles: true, cancelable: true }), {
        clipboardData: { files: [], getData: () => text },
      });
      await act(async () => { area.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const click = async (selector: string) => {
      await act(async () => { document.querySelector(selector)!.dispatchEvent(new window.Event("click", { bubbles: true })); });
    };

    expect(await paste("short")).toBe(false);
    expect(await paste(log.replaceAll("\n", "\r\n"))).toBe(true);
    expect(await paste(second)).toBe(true);
    expect(draft.state.text).toBe("inspect");
    expect(draft.state.pastes).toEqual([log, second]);
    expect(document.querySelector(".att-paste-preview")?.textContent).toBe("line 1\nline 2\nline 3");
    await click(".att-paste-remove");
    expect(draft.state.pastes).toEqual([second]);
    await click(".att-paste-toggle");
    expect(document.querySelector(".att-paste-body code")?.textContent).toBe(second);

    // LinkeDOM doesn't implement the textarea range API.
    const setRangeText = vi.fn((value: string, start: number, end: number) => {
      area.value = area.value.slice(0, start) + value + area.value.slice(end);
    });
    Object.assign(area, { selectionStart: 0, selectionEnd: 7, setRangeText });
    await click(".att-paste-body button");
    expect(setRangeText).toHaveBeenCalledWith(second, 0, 7, "end");
    expect(draft.state.text).toBe(second);
    expect(draft.state.pastes).toEqual([]);

    expect(await paste(log)).toBe(true);
    await act(async () => { document.getElementById("composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
    expect(client.actions.send).toHaveBeenCalledWith(`@log.txt ${second}\n\n\`\`\`\n${log}\n\`\`\``, []);
    expect(draft.state.pastes).toEqual([]);
    expect(document.querySelector(".att-paste")).toBeNull();
  } finally {
    await act(async () => { root.unmount(); });
  }
});
