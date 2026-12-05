import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { initialState } from "../../src/core/reducer";
import type { Actions, Client, ClientState, SubagentInfo, TodoPhase } from "../../src/core/types";
import { ClientProvider } from "../../src/ui/client-context";
import { PAGES } from "../../src/desktop/settings/schema";
import { DOCK_AUTO_CLOSE_KEY, Dock, setDockAutoClose } from "../../src/ui/Dock";

afterEach(() => vi.unstubAllGlobals());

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

function mount(state: ClientState) {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = { getState: () => state, subscribe: () => () => {}, actions: { notify: () => {} } as unknown as Actions } as unknown as Client;
  const root: Root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  const render = async () => {
    await act(async () => {
      root.render(<ClientProvider client={client}><Dock onOpenSubagent={() => {}} /></ClientProvider>);
    });
  };
  return { document: document as unknown as Document, render };
}

const click = async (element: Element | null) => {
  expect(element).not.toBeNull();
  await act(async () => (element as HTMLElement).click());
};

test("each dock card collapses to its summary and closes into a badge that brings it back", async () => {
  const state = clientState({ todos: PHASES, subagents: SUBAGENTS });
  const { document, render } = mount(state);
  await render();

  expect(document.querySelector(".dock-card.todo .dock-body")).not.toBeNull();
  await click(document.querySelector('[data-dock="collapse-todo"]'));
  expect(document.querySelector(".dock-card.todo .dock-body")).toBeNull();
  expect(document.querySelector(".dock-card.todo .dock-count")?.textContent).toBe("1/3");

  await click(document.querySelector('[data-dock="close-todo"]'));
  expect(document.querySelector(".dock-card.todo")).toBeNull();
  expect(document.querySelector('[data-dock="restore-todo"]')).not.toBeNull();

  await click(document.querySelector('[data-dock="restore-todo"]'));
  expect(document.querySelector(".dock-card.todo")).not.toBeNull();

  await click(document.querySelector('[data-dock="close-subagents"]'));
  expect(document.querySelector(".dock-card.subs")).toBeNull();
  expect(document.querySelector('[data-dock="restore-subagents"]')).not.toBeNull();
  await click(document.querySelector('[data-dock="restore-subagents"]'));
  expect(document.querySelector(".dock-card.subs")).not.toBeNull();
});

test("finished subagents stay folded and the cards close when a finished run ends", async () => {
  const state = clientState({ todos: COMPLETE, subagents: FINISHED, run: { state: "work", streaming: true } });
  const { document, render } = mount(state);
  await render();

  const finished = document.querySelector(".sub-finished");
  expect(finished).not.toBeNull();
  expect(finished?.hasAttribute("open")).toBe(false);

  state.run = { state: "idle", streaming: false };
  await render();
  expect(document.querySelector(".dock-card.todo")).toBeNull();
  expect(document.querySelector(".dock-card.subs")).toBeNull();
  expect(document.querySelector('[data-dock="restore-todo"]')).not.toBeNull();
  expect(document.querySelector('[data-dock="restore-subagents"]')).not.toBeNull();
});

test("a manual close survives mid-run activity but a new run brings unfinished work back", async () => {
  const state = clientState({ todos: PHASES });
  const { document, render } = mount(state);
  await render();
  await click(document.querySelector('[data-dock="close-todo"]'));

  state.todos = [{ name: "Plan", tasks: [{ content: "another pending item", status: "pending" }] }];
  await render();
  expect(document.querySelector(".dock-card.todo")).toBeNull();

  state.run = { state: "idle", streaming: false };
  await render();
  state.run = { state: "work", streaming: true };
  await render();
  expect(document.querySelector(".dock-card.todo")).not.toBeNull();
});

test("an auto-closed todo list resurfaces when the next run makes it unfinished again", async () => {
  const state = clientState({ todos: COMPLETE });
  const { document, render } = mount(state);
  await render();

  state.run = { state: "idle", streaming: false };
  await render();
  expect(document.querySelector(".dock-card.todo")).toBeNull();

  state.run = { state: "work", streaming: true };
  await render();
  expect(document.querySelector(".dock-card.todo")).toBeNull();

  state.todos = PHASES;
  await render();
  expect(document.querySelector(".dock-card.todo")).not.toBeNull();
});

test("dock visibility is kept per conversation, not shared between them", async () => {
  const state = clientState({ todos: PHASES });
  const { document, render } = mount(state);
  await render();
  await click(document.querySelector('[data-dock="close-todo"]'));
  expect(document.querySelector('[data-dock="restore-todo"]')).not.toBeNull();

  const other = { ...state, sessionFile: "/b.jsonl" };
  Object.assign(state, other);
  await render();
  expect(document.querySelector(".dock-card.todo")).not.toBeNull();

  state.sessionFile = "/a.jsonl";
  await render();
  expect(document.querySelector(".dock-card.todo")).toBeNull();
  expect(document.querySelector('[data-dock="restore-todo"]')).not.toBeNull();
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
  const { document, render } = mount(state);
  await render();
  expect(document.querySelector(".dock-menu")).toBeNull();

  await act(async () => setDockAutoClose(false));
  expect(values.get(DOCK_AUTO_CLOSE_KEY)).toBe("0");
  state.run = { state: "idle", streaming: false };
  await render();
  expect(document.querySelector(".dock-card.todo")).not.toBeNull();
  expect(document.querySelector(".dock-card.subs")).not.toBeNull();

  await act(async () => setDockAutoClose(true));
  expect(values.get(DOCK_AUTO_CLOSE_KEY)).toBe("1");
});
