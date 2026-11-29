// Adding the device's home directory asks first (the host refuses with `home_choice_required`): the client keeps the question in
// `homeChoice`, and the answer decides which directory the new conversation opens in.
import { afterEach, expect, test, vi } from "vitest";
import { createClient } from "../../src/core/client";
import type { HostApi } from "../../src/core/types";
import { fakeHost, fakeTransport, tick } from "./fake";

const clients = new Set<{ close(): void }>();
afterEach(() => { for (const c of clients) c.close(); clients.clear(); });

function setup() {
  const added = vi.fn<HostApi["addWorkspace"]>(async (cwd, home) => {
    if (cwd === "/home/u" && !home) throw new Error("home_choice_required");
    return { cwd: home === "temp" ? "/tmp/cgs-project-x" : cwd };
  });
  const opened: string[] = [];
  const host: HostApi = { ...fakeHost, addWorkspace: added, openChild: async (cwd, sessionPath) => (opened.push(cwd), { ...(await fakeHost.openChild(cwd, sessionPath)) }) };
  const t = fakeTransport();
  const client = createClient(() => t.transport, host, { holdMs: 0 });
  clients.add(client);
  return { client, added, opened, t };
}

test("the home directory waits for the user's choice and adds nothing meanwhile", async () => {
  const { client, added, opened } = setup();
  await tick();
  const before = opened.length;
  await client.actions.addWorkspace("/home/u");
  expect(client.getState().homeChoice).toBe("/home/u");
  expect(added).toHaveBeenCalledTimes(1);
  expect(opened.length).toBe(before);

  await client.actions.chooseHome("cancel");
  expect(client.getState().homeChoice).toBeUndefined();
  expect(added).toHaveBeenCalledTimes(1);
});

test("a temporary project opens in the directory the host created; working in home opens in home", async () => {
  const a = setup();
  await tick();
  await a.client.actions.addWorkspace("/home/u");
  await a.client.actions.chooseHome("temp");
  expect(a.added).toHaveBeenLastCalledWith("/home/u", "temp");
  expect(a.opened.at(-1)).toBe("/tmp/cgs-project-x");
  expect(a.client.getState().homeChoice).toBeUndefined();

  const b = setup();
  await tick();
  await b.client.actions.addWorkspace("/home/u");
  await b.client.actions.chooseHome("work");
  expect(b.added).toHaveBeenLastCalledWith("/home/u", "work");
  expect(b.opened.at(-1)).toBe("/home/u");
});

test("another directory is added at once, without a question", async () => {
  const { client, added, opened } = setup();
  await tick();
  await client.actions.addWorkspace("/work/project");
  expect(client.getState().homeChoice).toBeUndefined();
  expect(added).toHaveBeenCalledWith("/work/project", undefined);
  expect(opened.at(-1)).toBe("/work/project");
});
