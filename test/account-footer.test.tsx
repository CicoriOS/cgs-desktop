import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { createClient } from "../src/core/client";
import type { AccountSnapshot } from "../src/core/types";
import DesktopAccountFooter from "../src/desktop/AccountFooter";
import { AccountFooter } from "../src/ui/AccountFooter";
import { ClientProvider } from "../src/ui/client-context";
import { fakeHost, tick } from "./core/fake";

afterEach(() => vi.unstubAllGlobals());

const snapshot: AccountSnapshot = {
  username: "alice", tier: "pro", balance: "¥19.90", stale: false, fetchedAt: 0,
  subscriptions: [{ id: 1, planTitle: "Pro", unlimited: false, amountUsed: 25, amountTotal: 100, usedDisplay: "25", totalDisplay: "100", resetPeriod: "never", nextResetAt: 0, endTime: 0 }],
};

/** The footer as the user sees it once the device has answered `GET /api/account` (or has not: `account` undefined). */
async function footer(Footer: (props: { now: number; onOpenSettings: () => void }) => ReactNode, account: AccountSnapshot | undefined): Promise<Document> {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = createClient(() => { throw new Error("no workspace"); }, { ...fakeHost, info: async () => ({ cwd: "" }), children: async () => [], account: async () => { if (!account) throw new Error("not found"); return account; } });
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => {
    root.render(<ClientProvider client={client}><Footer now={0} onOpenSettings={() => {}} /></ClientProvider>);
    await tick();
    await tick();
  });
  return document as unknown as Document;
}

test("the browser footer shows the usage straight away and no signed-in user row", async () => {
  const document = await footer(AccountFooter, snapshot);
  expect(document.querySelector("#usage")?.textContent).toContain("¥19.90");
  expect(document.querySelector("#usage .usage-plan")?.textContent).toBe("Pro");
  expect(document.querySelector("#side-user")).toBeNull();
  expect(document.querySelector(".avatar")).toBeNull();
  expect(document.body.textContent).not.toContain("alice");
});

test("the desktop footer keeps the signed-in user under the usage", async () => {
  const document = await footer(DesktopAccountFooter, snapshot);
  expect(document.querySelector("#usage")?.textContent).toContain("¥19.90");
  expect(document.querySelector("#side-user .user-name")?.textContent).toBe("alice");
  expect(document.querySelector("#side-user .avatar")).not.toBeNull();
});

test("the browser footer stays empty when the device reports no account: no settings button stands in for it", async () => {
  const document = await footer(AccountFooter, undefined);
  expect(document.querySelector("#usage")).toBeNull();
  expect(document.querySelector("#side-user")).toBeNull();
  expect(document.querySelector("button")).toBeNull();
});
