import { expect, test, vi } from "vitest";
import type { Workspace } from "../../src/core/types";
import type { PluginActivityReporter } from "../../src/desktop/plugin-activity";
import { childA, fakeHost, fakeTransport, tick } from "../core/fake";
import { AppRuntime } from "../../src/ui/tabs/runtime";

test("the tab runtime attaches, selects and releases the activity reporter with the active tab", () => {
  const calls: string[] = [];
  const activity: PluginActivityReporter = {
    attach: (tabId) => calls.push(`attach:${tabId}`),
    select: (tabId) => calls.push(`select:${tabId}`),
    detach: (tabId) => calls.push(`detach:${tabId}`),
    notify: () => calls.push("notify"),
    dispose: () => calls.push("dispose"),
  };
  const runtime = new AppRuntime({ connect: () => fakeTransport().transport, host: fakeHost, activity });
  try {
    runtime.start();
    const first = runtime.activeId;
    expect(first).not.toBe("");
    expect(calls.slice(0, 2)).toEqual([`attach:${first}`, `select:${first}`]);

    const incognito = runtime.openIncognito();
    expect(calls.slice(2, 4)).toEqual([`attach:${incognito.id}`, `select:${incognito.id}`]);

    const firstSession = runtime.create({ cwd: "/w", sessionPath: "/s1.jsonl", mode: "session" });
    const secondSession = runtime.create({ cwd: "/w", sessionPath: "/s2.jsonl", mode: "session" });
    expect(runtime.activeId).toBe(secondSession.id);
    runtime.sessionCommand({ kind: "select", target: { sessionPath: "/s1.jsonl" } });
    expect(runtime.activeId).toBe(firstSession.id);
    runtime.sessionCommand({ kind: "fill", text: "a draft, not a send" });
    expect(firstSession.draft.state.text).toBe("a draft, not a send");
    expect(secondSession.draft.state.text).toBe("");
    expect(firstSession.client.getState().turns).toEqual([]);

    runtime.closeTab(first);
    expect(calls).toContain(`detach:${first}`);
  } finally {
    runtime.dispose();
  }
  expect(calls.at(-1)).toBe("dispose");
});

test.each(["open", "add"] as const)("%s workspace reuses the active new tab and keeps its draft", async (entry) => {
  const runtime = new AppRuntime({
    connect: () => fakeTransport().transport,
    host: {
      ...fakeHost,
      openChild: async (cwd) => ({ ...childA, cwd, sessionPath: `${cwd}/reserved.jsonl` }),
      addWorkspace: async (cwd) => ({ cwd: `${cwd}-resolved` }),
    },
  });
  try {
    const original = runtime.newTab("/original")!;
    original.draft.set("text", "unsent draft");
    await tick();
    expect(original.state.sessionFile).toBe("/original/reserved.jsonl");
    if (entry === "add") await runtime.addWorkspaceTab("/target");
    else runtime.openWorkspace("/target");
    await tick();
    expect(runtime.tabs).toEqual([original]);
    expect(runtime.activeId).toBe(original.id);
    expect(original.state.activeCwd).toBe(entry === "add" ? "/target-resolved" : "/target");
    expect(original.draft.state.text).toBe("unsent draft");
  } finally {
    runtime.dispose();
  }
});

test.each(["session", "incognito"] as const)("opening a workspace does not replace a %s tab", (mode) => {
  const runtime = new AppRuntime({ connect: () => fakeTransport().transport, host: fakeHost });
  try {
    const original = mode === "session"
      ? runtime.create({ cwd: "/original", sessionPath: "/previous.jsonl", mode })
      : runtime.openIncognito();
    runtime.openWorkspace("/target");
    expect(runtime.tabs).toHaveLength(2);
    expect(runtime.tabs[0]).toBe(original);
    expect(runtime.active?.state.activeCwd).toBe("/target");
    if (mode === "session") expect(original.state.sessionFile).toBe("/previous.jsonl");
  } finally {
    runtime.dispose();
  }
});

test("an import notification refreshes the sidebar even while the previous poll is in flight", async () => {
  const stale = Promise.withResolvers<Workspace[]>();
  const imported = [{ cwd: "/w", sessions: [{ id: "imported", path: "/s1.jsonl", title: "Imported", updatedAt: 1 }] }];
  const sessions = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue(imported);
  const runtime = new AppRuntime({ connect: () => fakeTransport().transport, host: { ...fakeHost, sessions } });
  try {
    expect(sessions).toHaveBeenCalledTimes(1);
    const refreshed = runtime.refreshSessions();
    stale.resolve([]);
    await refreshed;
    expect(sessions).toHaveBeenCalledTimes(2);
    expect(runtime.workspaces).toEqual(imported);
  } finally {
    runtime.dispose();
  }
});
