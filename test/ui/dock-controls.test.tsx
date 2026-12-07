import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { initialState } from "../../src/core/reducer";
import type { Actions, Client, ClientState, SubagentInfo, TodoPhase } from "../../src/core/types";
import { t } from "../../src/i18n";
import { ClientProvider } from "../../src/ui/client-context";
import { PAGES } from "../../src/desktop/settings/schema";
import { DOCK_AUTO_CLOSE_KEY, Dock, setDockAutoClose } from "../../src/ui/Dock";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const PHASES: TodoPhase[] = [
  { name: "Plan", tasks: [{ content: "read the code", status: "completed" }, { content: "write the fix", status: "in_progress" }] },
  { name: "Ship", tasks: [{ content: "run tests", status: "pending" }] },
];
const COMPLETE: TodoPhase[] = [
  { name: "Plan", tasks: [{ content: "read the code", status: "completed" }, { content: "write the fix", status: "completed" }] },
];
const SUBAGENTS: SubagentInfo[] = [
  { id: "Sage", index: 0, agent: "scout", status: "running", description: "map the repo" },
  { id: "Ash", index: 1, agent: "scout", status: "completed", description: "clean the tests" },
];
const FINISHED: SubagentInfo[] = [
  { id: "Sage", index: 0, agent: "scout", status: "completed", description: "map the repo" },
  { id: "Ash", index: 1, agent: "scout", status: "completed", description: "clean the tests" },
];

function clientState(overrides: Partial<ClientState>): ClientState {
  return { ...initialState(), sessionFile: "/a.jsonl", run: { state: "work", streaming: true }, ...overrides };
}

function mount(state: ClientState, onOpenSubagent: (id: string) => void = () => {}) {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("Element", window.Element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = { getState: () => state, subscribe: () => () => {}, actions: { notify: () => {} } as unknown as Actions } as unknown as Client;
  const root: Root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  const render = async () => {
    await act(async () => {
      root.render(<ClientProvider client={client}><Dock onOpenSubagent={onOpenSubagent} /></ClientProvider>);
    });
  };
  const escape = () => act(async () => {
    window.dispatchEvent(Object.assign(new window.Event("keydown"), { key: "Escape" }));
  });
  return { document: document as unknown as Document, render, escape, unmount: () => act(async () => root.unmount()) };
}

const click = async (element: Element | null) => {
  expect(element).not.toBeNull();
  await act(async () => (element as HTMLElement).click());
};

test("one dock bar starts collapsed and only one drawer can open", async () => {
  const state = clientState({ todos: PHASES, subagents: SUBAGENTS.toReversed() });
  const onOpenSubagent = vi.fn();
  const { document, render, escape, unmount } = mount(state, onOpenSubagent);
  await render();

  const todo = document.querySelector('.dock-bar [data-dock="todo"]');
  const subs = document.querySelector('.dock-bar [data-dock="subagents"]');
  expect(document.querySelector(".dock-drawer")).toBeNull();
  expect(todo?.textContent).toContain("1/3 · write the fix");
  expect(subs?.querySelector(".ring")?.getAttribute("data-s")).toBe("work");
  expect(subs?.textContent).toContain(t("dock.running", { n: 1 }));

  await click(todo);
  expect(todo?.getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelector('[data-drawer="todo"] .todo-compact')?.textContent).toContain("run tests");
  await click(subs);
  expect(todo?.getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelectorAll(".dock-drawer")).toHaveLength(1);
  expect(Array.from(document.querySelectorAll(".sub-list .sub-row"), (el) => el.getAttribute("data-status"))).toEqual(["running", "completed"]);
  expect(document.querySelector(".dock-drawer details")).toBeNull();
  await click(document.querySelector('.sub-row[data-status="completed"]'));
  expect(onOpenSubagent).toHaveBeenCalledWith("Ash");
  await click(subs);
  expect(document.querySelector(".dock-drawer")).toBeNull();
  await click(todo);
  await escape();
  expect(document.querySelector(".dock-drawer")).toBeNull();
  await click(todo);
  await click(document.querySelector(".dock-close"));
  expect(todo?.getAttribute("aria-expanded")).toBe("false");
  await unmount();
});

test("round-end auto-close removes completed capsules and closes their drawer", async () => {
  const state = clientState({ todos: COMPLETE, subagents: FINISHED, run: { state: "work", streaming: true } });
  const { document, render, unmount } = mount(state);
  await render();
  await click(document.querySelector('[data-dock="subagents"]'));
  expect(document.querySelector('[data-drawer="subagents"]')).not.toBeNull();

  state.run = { state: "idle", streaming: false };
  await render();
  expect(document.querySelector("#dock")).toBeNull();
  await unmount();
});

test("the subagent drawer stays available until late subagents finish", async () => {
  const state = clientState({ todos: PHASES, subagents: SUBAGENTS });
  const { document, render, unmount } = mount(state);
  await render();
  await click(document.querySelector('[data-dock="subagents"]'));

  state.run = { state: "idle", streaming: false };
  await render();
  expect(document.querySelector('[data-drawer="subagents"]')).not.toBeNull();
  state.subagents = FINISHED;
  await render();
  expect(document.querySelector('[data-dock="subagents"]')).toBeNull();
  expect(document.querySelector(".dock-drawer")).toBeNull();
  expect(document.querySelector('[data-dock="todo"]')).not.toBeNull();
  await unmount();
});

test("new unfinished items bring back capsules and leave the drawers closed", async () => {
  const state = clientState({ todos: COMPLETE, subagents: FINISHED });
  const { document, render, unmount } = mount(state);
  await render();
  await click(document.querySelector('[data-dock="todo"]'));

  state.run = { state: "idle", streaming: false };
  await render();
  expect(document.querySelector("#dock")).toBeNull();

  state.run = { state: "work", streaming: true };
  await render();
  expect(document.querySelector("#dock")).toBeNull();

  state.todos = PHASES;
  state.subagents = SUBAGENTS;
  await render();
  expect(document.querySelectorAll(".dock-pill")).toHaveLength(2);
  expect(document.querySelector(".dock-drawer")).toBeNull();
  await unmount();
});

test("drawers are kept per conversation and history loads do not auto-close completed entries", async () => {
  const state = clientState({ todos: COMPLETE });
  const { document, render, unmount } = mount(state);
  await render();
  await click(document.querySelector('[data-dock="todo"]'));

  state.loading = true;
  state.run = { state: "idle", streaming: false };
  await render();
  expect(document.querySelector("#dock")).toBeNull();

  state.sessionFile = "/b.jsonl";
  state.loading = false;
  await render();
  expect(document.querySelector('[data-dock="todo"]')).not.toBeNull();
  expect(document.querySelector(".dock-drawer")).toBeNull();

  state.sessionFile = "/a.jsonl";
  await render();
  expect(document.querySelector('[data-drawer="todo"]')).not.toBeNull();
  await unmount();
});

test("run activity and each widget show summaries and share the single drawer", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const state = clientState({ todos: PHASES });
  state.progress = {
    ...state.progress,
    compaction: { kind: "auto", reason: "overflow", startedAt: 1_000 },
    retry: { attempt: 1, maxAttempts: 3, startedAt: 1_000, delayMs: 5_000, reason: "Transport reset" },
    widgets: [
      { key: "two", placement: "belowEditor", lines: ["CI", "18%"] },
      { key: "one", placement: "aboveEditor", lines: ["Upload", "96/128 transferred"] },
    ],
  };
  const { document, render, unmount } = mount(state);
  await render();

  const status = document.querySelector('[data-dock="status"]');
  expect(status?.textContent).toBe(`${t("run.retry", { attempt: 1, max: 3 })} · ${t("run.retry.countdown", { n: 5 })}`);
  expect(Array.from(document.querySelectorAll('[data-dock^="widget:"]'), (el) => el.textContent)).toEqual(["Upload75%", "CI18%"]);
  expect(document.querySelector(".run-card, .run-widget")).toBeNull();
  await click(status);
  expect(document.querySelector('.run-row[data-kind="retry"]')?.textContent).toContain("Transport reset");
  expect(document.querySelector('.run-row[data-kind="compaction"]')?.textContent).toContain(t("run.compaction.reason.overflow"));
  await act(async () => { vi.advanceTimersByTime(2_000); });
  expect(status?.textContent).toContain(t("run.retry.countdown", { n: 3 }));
  expect(document.querySelector(".run-count")?.textContent).toBe(t("run.retry.countdown", { n: 3 }));

  await click(document.querySelector('[data-dock="widget:one"]'));
  expect(document.querySelector(".run-card")).toBeNull();
  expect(document.querySelector('[data-widget="one"] .rw-body')?.textContent).toBe("96/128 transferred");
  expect(document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("75");
  state.progress = { ...state.progress, widgets: [] };
  await render();
  expect(document.querySelector(".dock-drawer")).toBeNull();
  await unmount();
});

test("configuration warnings can be dismissed and a new warning restores the collapsed capsule", async () => {
  const state = clientState({});
  state.progress = { ...state.progress, warnings: 1 };
  const { document, render, unmount } = mount(state);
  await render();

  const status = () => document.querySelector('[data-dock="status"]');
  expect(status()?.textContent).toBe(t("dock.configWarnings"));
  await click(status());
  await click(document.querySelector(".run-close"));
  expect(document.querySelector("#dock")).toBeNull();
  state.progress = { ...state.progress, warnings: 2 };
  await render();
  expect(status()?.getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector(".dock-drawer")).toBeNull();
  await unmount();
});

test("auto-close lives under Subagents settings, not in a dock popover, and controls round-end close", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const agentsPage = PAGES.find((p) => p.id === "agents");
  expect(agentsPage?.sections.some((s) => s.rows.some((r) => r.id === "set.row.dockAutoClose"))).toBe(true);
  const generalPage = PAGES.find((p) => p.id === "general");
  expect(generalPage?.sections.some((s) => s.rows.some((r) => r.id === "set.row.dockAutoClose"))).toBe(false);

  const state = clientState({ todos: COMPLETE, subagents: FINISHED, run: { state: "work", streaming: true } });
  const { document, render, unmount } = mount(state);
  await render();
  expect(document.querySelector(".dock-menu")).toBeNull();

  try {
    await act(async () => setDockAutoClose(false));
    expect(values.get(DOCK_AUTO_CLOSE_KEY)).toBe("0");
    await click(document.querySelector('[data-dock="todo"]'));
    state.run = { state: "idle", streaming: false };
    await render();
    expect(document.querySelector('[data-drawer="todo"]')).not.toBeNull();
    expect(document.querySelector('[data-dock="subagents"]')).not.toBeNull();
  } finally {
    await act(async () => setDockAutoClose(true));
    await unmount();
  }
  expect(values.get(DOCK_AUTO_CLOSE_KEY)).toBe("1");
});
