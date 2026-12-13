import { parseHTML } from "linkedom";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Orchestration, SettingsApi } from "../../src/core/settings";
import { initialState } from "../../src/core/reducer";
import type { Actions, Client, ClientState, DesktopAutoMode, ModelPicker, ThinkingLevel } from "../../src/core/types";
import { AgentsPanel } from "../../src/desktop/settings/AgentsPanel";
import { setLocale, t } from "../../src/i18n";
import { zh } from "../../src/i18n/zh";
import { ClientProvider } from "../../src/ui/client-context";
import { Composer } from "../../src/ui/composer/Composer";
import { ModelPopover } from "../../src/ui/composer/ModelPopover";
import { ConversationView, INITIAL_VIEW_UI } from "../../src/ui/tabs/ConversationView";
import { DraftController, TabDraftContext } from "../../src/ui/tabs/draft";
import { tick } from "../core/fake";

let activeRoot: Root | undefined;
afterEach(async () => {
  if (activeRoot) {
    const r = activeRoot;
    activeRoot = undefined;
    await act(async () => r.unmount());
  }
  setLocale("zh");
  vi.unstubAllGlobals();
});

function setupDom() {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("Element", window.Element);
  vi.stubGlobal("HTMLElement", window.HTMLElement);
  vi.stubGlobal("innerWidth", 1024);
  vi.stubGlobal("innerHeight", 768);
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
  activeRoot = root;
  return { window, document, root };
}

const DEFAULT_PICKER: ModelPicker = {
  recent: 1,
  total: 2,
  rows: [
    { provider: "cgs-openai", id: "cgs-instant", name: "Instant", capabilities: { instant: true }, current: true },
    { provider: "cgs-anthropic", id: "claude-sonnet", name: "Claude Sonnet", current: false },
  ],
};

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
      send: vi.fn(async () => {}),
      injectNow: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      deliverQueueNow: vi.fn(async () => {}),
      removeQueued: vi.fn(async () => {}),
      notify: vi.fn(),
      setModel: vi.fn(async () => {}),
      setThinking: vi.fn(async () => {}),
      setDesktopAuto: vi.fn(async () => {}),
      thinkingLevels: vi.fn(async () => ["off", "low", "medium", "high"]),
      pickerRows: vi.fn(async () => DEFAULT_PICKER),
      ...actionsOverride,
    } as unknown as Actions,
  } as unknown as Client;
  const update = (patch: Partial<ClientState>) => {
    state = { ...state, ...patch };
    for (const cb of listeners) cb();
  };
  return { client, update };
}

describe("i18n instant naming", () => {
  test("Chinese dictionary uses 即刻 instead of Instant in all instant.* keys", () => {
    for (const [key, value] of Object.entries(zh)) {
      if (key.startsWith("instant.")) {
        expect(value, key).not.toContain("Instant");
      }
    }
    expect(zh["instant.exhausted"]).toBe("即刻免费额度已用尽");
    expect(zh["instant.unavailable"]).toBe("即刻暂不可用");
  });

  test("ModelPopover and Composer localize Instant display name in zh and keeps Instant in en when desktopAuto is unavailable", async () => {
    const { document, root } = setupDom();
    const anchor = createRef<HTMLButtonElement>();
    const { client } = makeClient({
      ...initialState(),
      connection: "ready",
      control: { you: true },
      model: { provider: "cgs-openai", id: "cgs-instant", name: "Instant", capabilities: { instant: true }, input: ["text"] },
      desktopAuto: { available: false, mode: "manual" },
    });
    const draft = new DraftController();

    await act(async () => {
      root.render(
        <TabDraftContext.Provider value={draft}>
          <ClientProvider client={client}>
            <Composer />
            <ModelPopover anchor={anchor} onClose={() => {}} />
          </ClientProvider>
        </TabDraftContext.Provider>,
      );
    });
    await act(async () => { await tick(); await tick(); });
    expect(document.querySelector("#composer button[aria-haspopup='dialog']")?.getAttribute("title")).toContain("即刻");
    expect(document.querySelector("#popover")?.textContent).toContain("即刻");
    expect(document.querySelector("#popover")?.textContent).not.toContain("Instant");
    setLocale("en");
    await act(async () => {
      root.render(
        <TabDraftContext.Provider value={draft}>
          <ClientProvider client={client}>
            <Composer />
            <ModelPopover anchor={anchor} onClose={() => {}} />
          </ClientProvider>
        </TabDraftContext.Provider>,
      );
      await tick();
    });
    await act(async () => { await tick(); await tick(); });
    expect(document.querySelector("#composer button[aria-haspopup='dialog']")?.getAttribute("title")).toContain("Instant");
    expect(document.querySelector("#popover")?.textContent).toContain("Instant");
  });
});

describe("ModelPopover desktop auto tiers and manual submenu", () => {
  test("late Auto availability replaces an open flat picker with just two choices", async () => {
    const { document, root } = setupDom();
    const anchor = createRef<HTMLButtonElement>();
    const { client, update } = makeClient({ ...initialState(), connection: "ready", control: { you: true } });
    await act(async () => {
      root.render(<ClientProvider client={client}><ModelPopover anchor={anchor} onClose={() => {}} /></ClientProvider>);
    });
    const pop = document.querySelector("#popover")!;
    expect(pop.querySelector("input.search")).not.toBeNull();
    await act(async () => update({ desktopAuto: { available: true, mode: "manual" } }));
    expect(pop.querySelector("input.search")).toBeNull();
    expect([...pop.querySelectorAll("button.mrow .n")].map((label) => label.textContent)).toEqual([t("auto.name"), t("pop.specifyMain")]);
  });

  test("renders 6-tier slider with permanent Free capsule on instant, collapses manual models, and commits only on release/click", async () => {
    setLocale("zh");
    const { window, document, root } = setupDom();
    const anchor = createRef<HTMLButtonElement>();
    const setDesktopAuto = vi.fn(async (_mode: DesktopAutoMode) => {});
    const setModel = vi.fn(async () => {});
    const { client, update } = makeClient({
      ...initialState(),
      connection: "ready",
      control: { you: true },
      model: { provider: "cgs-openai", id: "cgs-instant", name: "Instant", capabilities: { instant: true }, input: ["text"] },
      desktopAuto: { available: true, mode: "instant" },
    }, { setDesktopAuto, setModel });
    await act(async () => {
      root.render(<ClientProvider client={client}><ModelPopover anchor={anchor} onClose={() => {}} /></ClientProvider>);
    });
    await act(async () => { await tick(); await tick(); });

    const pop = document.querySelector("#popover")!;
    expect(pop.textContent).toContain("即刻");
    expect(pop.textContent).toContain("免费");
    expect(pop.textContent).toContain("自动");
    expect(pop.textContent).toContain("节能");
    expect(pop.textContent).toContain("日常");
    expect(pop.textContent).toContain("强效");
    expect(pop.textContent).toContain("疯狗");
    expect(pop.textContent).toContain(t("pop.autoBilling"));
    const menu = pop.querySelectorAll<HTMLButtonElement>("button.mrow");
    expect(menu).toHaveLength(2);
    expect(menu[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(client.actions.pickerRows).not.toHaveBeenCalled();
    expect(pop.textContent).not.toContain("Claude Sonnet");

    // Dragging across intermediate steps does not trigger setDesktopAuto; only pointerup does.
    const slider = pop.querySelector<HTMLInputElement>("input[type='range']")!;
    expect(slider.getAttribute("min")).toBe("0");
    expect(slider.getAttribute("max")).toBe("5");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(slider, "2");
      slider.dispatchEvent(new window.Event("input", { bubbles: true }));
      setter.call(slider, "4");
      slider.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    expect(setDesktopAuto).not.toHaveBeenCalled();

    await act(async () => {
      slider.dispatchEvent(new window.Event("pointerup", { bubbles: true }));
    });
    expect(setDesktopAuto).toHaveBeenCalledExactlyOnceWith("pro");

    // Direct tick click commits immediately.
    setDesktopAuto.mockClear();
    const ticks = pop.querySelectorAll<HTMLButtonElement>(".tick-btn");
    expect(ticks).toHaveLength(6);
    expect(ticks[0]!.firstElementChild?.textContent).toBe(t("instant.name"));
    expect(ticks[5]!.textContent).toBe(t("auto.tier.mad_dog"));
    await act(async () => ticks[5]!.click());
    expect(setDesktopAuto).toHaveBeenCalledExactlyOnceWith("mad_dog");
    await act(async () => update({ desktopAuto: { available: true, mode: "mad_dog" } }));
    expect(ticks[0]!.querySelector(".tier-free")?.textContent).toBe(t("instant.free"));
    expect(pop.querySelectorAll(".tier-free")).toHaveLength(1);

    await act(async () => menu[1]!.click());
    await act(async () => { await tick(); });
    expect(pop.querySelector("input.search")).not.toBeNull();
    expect(pop.querySelector("input[type=range]")).toBeNull();
    expect(pop.textContent).not.toContain(t("instant.name"));
    expect(pop.textContent).toContain("Claude Sonnet");
    const manualBtn = [...pop.querySelectorAll<HTMLButtonElement>(".mrow")].find((b) => b.textContent?.includes("Claude Sonnet"))!;
    await act(async () => manualBtn.click());
    expect(setModel).toHaveBeenCalledExactlyOnceWith("cgs-anthropic", "claude-sonnet", undefined);
    expect(pop.querySelector("input.search")).toBeNull();

    await act(async () => root.unmount());
  });

  test("a manual model keeps its thinking slider but starts with the model list collapsed", async () => {
    setLocale("en");
    const { document, root } = setupDom();
    const anchor = createRef<HTMLButtonElement>();
    const setThinking = vi.fn(async () => {});
    const setDesktopAuto = vi.fn(async () => {});
    const { client } = makeClient({
      ...initialState(),
      connection: "ready",
      control: { you: true },
      model: { provider: "cgs-anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
      thinking: { resolved: "high", configured: "high" },
      desktopAuto: { available: true, mode: "manual" },
    }, { setThinking, setDesktopAuto });
    await act(async () => {
      root.render(<ClientProvider client={client}><ModelPopover anchor={anchor} onClose={() => {}} /></ClientProvider>);
    });
    await act(async () => { await tick(); await tick(); });

    const pop = document.querySelector("#popover")!;
    expect(pop.textContent).toContain(t("pop.thinking"));
    expect(pop.querySelector(".auto-sl")).toBeNull();
    expect(pop.querySelector("input.search")).toBeNull();
    expect(pop.textContent).toContain(t("auto.name"));
    await act(async () => pop.querySelectorAll<HTMLButtonElement>("button.mrow")[1]!.click());
    await act(async () => { await tick(); });
    expect(pop.textContent).toContain("Claude Sonnet");
    await act(async () => pop.querySelector<HTMLButtonElement>(`button[aria-label="${t("right.back")}"]`)!.click());
    expect(client.actions.setModel).not.toHaveBeenCalled();
    expect(setDesktopAuto).not.toHaveBeenCalled();

    const ticks = pop.querySelectorAll<HTMLButtonElement>(".ticks");
    expect(ticks).toHaveLength(1);
    const slider = pop.querySelector<HTMLInputElement>("input[type='range']")!;
    expect(slider.getAttribute("aria-label")).toBe(t("pop.thinking"));
    await act(async () => pop.querySelector<HTMLButtonElement>("button.mrow")!.click());
    expect(setDesktopAuto).toHaveBeenCalledExactlyOnceWith("auto");
    await act(async () => root.unmount());
  });
});

describe("Composer auto resolving & image handling", () => {
  test("Auto leaves the welcome screen immediately and keeps one bubble and work ring across prompt handoff", async () => {
    const { document, root } = setupDom();
    const { client, update } = makeClient({
      ...initialState(), connection: "ready", activeCwd: "/work", workspacesLoaded: true,
      desktopAuto: { available: true, mode: "auto" },
    });
    await act(async () => root.render(<ClientProvider client={client}><ConversationView ui={INITIAL_VIEW_UI} /></ClientProvider>));
    expect(document.querySelector(".empty-hello")).not.toBeNull();
    const turn = { id: "p", user: { text: "review my changes" }, assistant: [], state: "running" as const, startedAt: 1, pending: true };
    await act(async () => update({ autoPreview: turn }));
    expect(document.querySelector(".empty-hello")).toBeNull();
    const bubble = document.querySelector(".msg.user .bubble");
    expect(bubble?.textContent).toContain(turn.user.text);
    const ring = document.querySelector(".msg.asst .ring[data-s='work']");
    expect(ring).not.toBeNull();
    await act(async () => update({ autoPreview: undefined, turns: [turn], run: { state: "work", streaming: true } }));
    expect(document.querySelectorAll(".msg.user")).toHaveLength(1);
    expect(document.querySelector(".msg.user .bubble")).toBe(bubble);
    expect(document.querySelector(".msg.asst .ring")).toBe(ring);
  });

  test("resolving state exposes stop button calling actions.stop() and blocks duplicate submit", async () => {
    setLocale("zh");
    const { window, document, root } = setupDom();
    const stop = vi.fn(async () => {});
    const send = vi.fn(async () => {});
    const { client, update } = makeClient({
      ...initialState(),
      connection: "ready",
      control: { you: true },
      desktopAuto: { available: true, mode: "auto" },
      autoPreview: { id: "p", user: { text: "first" }, assistant: [], state: "running", startedAt: 1 },
    }, { stop, send });
    const draft = new DraftController({ text: "hello" });

    await act(async () => {
      root.render(
        <TabDraftContext.Provider value={draft}>
          <ClientProvider client={client}><Composer /></ClientProvider>
        </TabDraftContext.Provider>,
      );
    });

    const btn = document.querySelector<HTMLButtonElement>("#send")!;
    expect(btn.dataset.mode).toBe("stop");
    expect(btn.disabled).toBe(false);
    const textarea = document.querySelector<HTMLTextAreaElement>("#composer textarea")!;
    expect(textarea.placeholder).toBe(t("composer.placeholder"));

    await act(async () => {
      document.getElementById("composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();

    await act(async () => update({ autoPreview: undefined }));
    expect(btn.dataset.mode).toBe("send");
    await act(async () => {
      document.getElementById("composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(send).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
  });

  test("allows image paste when desktopAuto.mode is auto even if current model is text-only Instant, and blocks when mode is instant", async () => {
    setLocale("zh");
    const { window, document, root } = setupDom();
    const notify = vi.fn();
    const { client, update } = makeClient({
      ...initialState(),
      connection: "ready",
      control: { you: true },
      model: { provider: "cgs-openai", id: "cgs-instant", name: "Instant", capabilities: { instant: true }, input: ["text"] },
      desktopAuto: { available: true, mode: "auto" },
    }, { notify });
    const draft = new DraftController();
    const file = new window.File(["png"], "pic.png", { type: "image/png" });
    const makePaste = () => {
      const ev = new window.Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
      Object.defineProperty(ev, "clipboardData", { value: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }], files: [file], getData: () => "" } });
      return ev;
    };

    await act(async () => {
      root.render(
        <TabDraftContext.Provider value={draft}>
          <ClientProvider client={client}><Composer /></ClientProvider>
        </TabDraftContext.Provider>,
      );
    });
    const textarea = document.querySelector<HTMLTextAreaElement>("#composer textarea")!;
    await act(async () => {
      textarea.dispatchEvent(makePaste());
    });
    expect(notify).not.toHaveBeenCalledWith(t("instant.textOnly"));

    await act(async () => update({ desktopAuto: { available: true, mode: "instant" } }));
    await act(async () => {
      textarea.dispatchEvent(makePaste());
    });
    expect(notify).toHaveBeenCalledWith(t("instant.textOnly"));
    await act(async () => root.unmount());
  });
});

describe("AgentsPanel", () => {
  test("displays managed-tier note and localizes Instant without exposing raw selector", async () => {
    setLocale("zh");
    const { document, root } = setupDom();
    const layout: Orchestration = {
      main: { model: "cgs-openai/cgs-instant", thinking: "" },
      agents: [{ name: "scout", model: "cgs-openai/cgs-instant", thinking: "", builtIn: true }],
      web: "",
    };
    const api: SettingsApi["agents"] = {
      read: vi.fn(async () => ({
        models: [
          { id: "cgs-openai/cgs-instant", label: "Instant", thinking: [], capabilities: { instant: true } },
          { id: "cgs-anthropic/claude-sonnet", label: "Claude Sonnet", thinking: ["low", "high"] satisfies ThinkingLevel[] },
        ],
        layout,
        defaults: layout,
      })),
      save: vi.fn(async (next) => next),
    };
    const { client } = makeClient({
      ...initialState(),
      desktopAuto: { available: true, mode: "eco" },
    });

    await act(async () => {
      root.render(<ClientProvider client={client}><AgentsPanel api={api} /></ClientProvider>);
      await tick();
      await tick();
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain(t("set.ui.autoManagedNote"));
    expect(text).toContain(t("instant.reselectModel"));
    expect(text).toContain(t("instant.reselectSubagent"));
    expect(text).not.toContain("cgs-openai/cgs-instant");

    await act(async () => root.unmount());
  });
});
