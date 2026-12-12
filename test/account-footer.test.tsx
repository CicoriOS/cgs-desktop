import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { createClient } from "../src/core/client";
import type { AccountSnapshot, Actions, Client, ClientState, DeviceAccountSnapshot } from "../src/core/types";
import { initialState } from "../src/core/reducer";
import type { SidebarTabs } from "../src/ui/Sidebar";
import DesktopAccountFooter from "../src/desktop/AccountFooter";
import { AccountFooter } from "../src/ui/AccountFooter";
import { ClientProvider } from "../src/ui/client-context";
import { fakeHost, tick } from "./core/fake";

afterEach(() => vi.unstubAllGlobals());

const snapshot: AccountSnapshot = {
  displayName: "alice",
  email: "alice@example.com",
  balance: "¥19.90",
  wallet: {
    balance: "¥15.00",
    bonus: "¥4.90",
    available: "¥19.90",
    totalSpent: "¥25.00",
    requestCount: 8,
  },
  stale: false,
  fetchedAt: 0,
};

/** The footer as the user sees it once the device has answered `GET /api/account` (or has not: `account` undefined). */
async function footer(Footer: (props: { now: number; onOpenSettings: () => void }) => ReactNode, account: DeviceAccountSnapshot | undefined, onRead?: () => void): Promise<Document> {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = createClient(() => { throw new Error("no workspace"); }, { ...fakeHost, info: async () => ({ cwd: "" }), children: async () => [], account: async () => {
    onRead?.();
    if (!account) throw new Error("not found");
    return account;
  } });
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => {
    root.render(<ClientProvider client={client}><Footer now={0} onOpenSettings={() => {}} /></ClientProvider>);
    await tick();
    await tick();
  });
  return document as unknown as Document;
}

test("the browser footer shows the wallet balance straight away and no signed-in user row", async () => {
  const document = await footer(AccountFooter, snapshot);
  expect(document.querySelector("#usage")?.textContent).toContain("¥19.90");
  expect(document.querySelector("#usage .usage-badge")?.textContent).toBe("CGS");
  expect(document.querySelector("#usage .usage-meta")).toBeNull();
  expect(document.querySelector("#side-user")).toBeNull();
  expect(document.querySelector(".avatar")).toBeNull();
  expect(document.body.textContent).not.toContain("alice");
});

test("the desktop footer keeps the signed-in user under the usage", async () => {
  const document = await footer((props) => <DesktopAccountFooter {...props} account={snapshot} />, snapshot);
  expect(document.querySelector("#usage")?.textContent).toContain("¥19.90");
  expect(document.querySelector("#side-user .user-name")?.textContent).toBe("alice");
  expect(document.querySelector("#side-user .avatar")).not.toBeNull();
});

test("collapsing cloud windows leaves the wallet and Instant countdown visible; expiry does not refill quota", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const account: AccountSnapshot = {
      ...snapshot,
      instant: { status: "available", quotaPercent: 37.5, nextRefreshAt: Math.floor(Date.now() / 1000) + 2 },
      subscriptionPools: [{ provider: "codex", windows: [
        { id: "5h", status: "partial", remainingPercent: 100 / 3 },
        { id: "weekly", status: "unknown" },
      ] }],
    };
    const doc = await footer((props) => <DesktopAccountFooter {...props} account={account} />, account);
    const cloud = doc.querySelector(".cloud-quotas")!;
    expect(cloud.textContent).toContain("33.3%");
    expect(cloud.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    const toggle = cloud.querySelector("button")!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(cloud.textContent).not.toContain("Codex");
    expect(doc.querySelector("#usage")?.textContent).toContain("¥19.90");
    const quota = doc.querySelector("#usage + .instant-quota")!;
    expect(quota.textContent).toContain("00:00:02");
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(quota.textContent).toContain("00:00:01");
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(quota.textContent).not.toContain("00:00:");
    expect(quota.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("37.5");
    await act(async () => toggle.click());
    expect(cloud.textContent).toContain("Codex");
  } finally {
    vi.useRealTimers();
  }
});

test("desktop keeps local logins identifiable and collapses accounts and cloud independently", async () => {
  const account: AccountSnapshot = { ...snapshot, subscriptionPools: [
    { provider: "claude", windows: [{ id: "5h", status: "available", remainingPercent: 75 }] },
  ] };
  const quotas = ["Max", "Pro"].map((plan, i) => ({
    providerId: "anthropic", displayName: "Claude", email: `local${i}@example.org`, plan, stale: false, fetchedAt: 0,
    windows: [{ id: "5h", label: "5h", remainingPercent: 60 - i, usedPercent: 40 + i }],
  }));
  const doc = await footer((props) => <DesktopAccountFooter {...props} account={account} providerQuotas={quotas} />, account);
  const local = doc.querySelector(".local-quotas")!;
  const cloud = doc.querySelector(".cloud-quotas")!;
  const first = local.querySelector(".provider-quota button") as HTMLButtonElement;
  await act(async () => first.click());
  expect(first.textContent).toContain("local0@example.org");
  expect(first.textContent).toContain("Max");
  expect(local.textContent).not.toContain("60%");
  expect(local.textContent).toContain("59%");
  expect(local.querySelector<HTMLElement>("[role=progressbar] i")?.style.width).toBe("59%");
  const toggle = local.querySelector("button")!;
  await act(async () => toggle.click());
  expect(local.querySelector("[hidden]")).not.toBeNull();
  expect(cloud.textContent).toContain("75%");
  await act(async () => { toggle.click(); cloud.querySelector("button")!.click(); });
  expect(cloud.textContent).not.toContain("75%");
  expect(local.querySelector("[hidden]")).toBeNull();
  expect(first.getAttribute("aria-expanded")).toBe("false");
});

test("repeated Instant button clicks never force an account read or change the displayed quota", async () => {
  const read = vi.fn();
  const account: AccountSnapshot = { ...snapshot, instant: {
    status: "available", quotaPercent: 42, nextRefreshAt: Math.floor(Date.now() / 1000) + 3600,
  } };
  const doc = await footer((props) => <DesktopAccountFooter {...props} account={account} />, account, read);
  const button = doc.querySelector<HTMLButtonElement>(".instant-refresh")!;
  read.mockClear();
  await act(async () => { button.click(); button.click(); button.click(); });
  expect(read).not.toHaveBeenCalled();
  expect(doc.querySelector(".instant-quota [role=progressbar]")?.getAttribute("aria-valuenow")).toBe("42");
});

test("the quota is distinct from the wallet and zero percent can still be available", async () => {
  const nextRefreshAt = Math.floor(Date.now() / 1000) + 3600;
  const document = await footer(AccountFooter, { ...snapshot, instant: { status: "available", quotaPercent: 0, nextRefreshAt } });
  expect(document.querySelector("#usage")?.textContent).toContain("¥19.90");
  const quota = document.querySelector(".instant-quota");
  expect(quota?.textContent).toContain("0.0%");
  const time = quota?.querySelector("time");
  expect(time?.getAttribute("datetime") ?? time?.getAttribute("dateTime")).toBe(new Date(nextRefreshAt * 1000).toISOString());
  expect(quota?.querySelector(".instant-review")).toBeNull();
});

test("the browser footer stays empty when the device reports no account: no settings button stands in for it", async () => {
  const document = await footer(AccountFooter, undefined);
  expect(document.querySelector("#usage")).toBeNull();
  expect(document.querySelector("#side-user")).toBeNull();
  expect(document.querySelector("button")).toBeNull();
});

test("the browser footer shows device quotas without inventing a CGS wallet", async () => {
  const document = await footer(AccountFooter, {
    providerQuotas: [
      { providerId: "openai-codex", displayName: "Codex", stale: false, fetchedAt: 0, windows: [{ id: "5h", label: "5h", usedPercent: 85, remainingPercent: 15 }] },
      { providerId: "custom", displayName: "Custom API", stale: false, fetchedAt: 0, windows: [] },
    ],
  });
  expect(document.querySelector(".provider-quota")?.textContent).toContain("15%");
  expect(document.querySelector(".provider-quota .usage-bar")?.getAttribute("data-tone")).toBe("high");
  expect(document.body.textContent).not.toContain("Custom API");
  expect(document.querySelector("#usage")).toBeNull();
});

test("the desktop sidebar keeps its shared wallet and quotas when switching to a blank client", async () => {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(window, { cgsDesktop: { host: {} } });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetModules();
  const [{ ClientProvider }, { Sidebar }] = await Promise.all([
    import("../src/ui/client-context"), import("../src/ui/Sidebar"),
  ]);
  const client = (state: ClientState): Client => ({
    getState: () => state, subscribe: () => () => {}, actions: {} as Actions,
    raw: { frames: () => [], subscribe: () => () => {} },
    close: () => {},
  });
  const signedIn = client({ ...initialState(), account: { ...snapshot, displayName: "Per-tab account" } });
  const blank = client(initialState());
  const tabs: SidebarTabs = {
    workspaces: [], children: [], liveSessions: new Map(), activeCwd: "", title: "",
    account: snapshot,
    providerQuotas: [
      { providerId: "openai-codex", displayName: "Codex", stale: false, fetchedAt: 0, windows: [{ id: "5h", label: "5h", usedPercent: 85, remainingPercent: 15 }] },
    ],
    onNavigate: vi.fn(), onNewTab: vi.fn(), onOpenWorkspace: vi.fn(), onOpenSession: vi.fn(), onAddWorkspace: vi.fn(),
    onIncognito: vi.fn(), onOpenArchive: vi.fn(), onPinWorkspace: vi.fn(), onRemoveWorkspace: vi.fn(),
  };
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  const render = (active: Client) => act(async () => {
    root.render(<ClientProvider client={active}><Sidebar tabs={tabs} onAddWorkspace={tabs.onAddWorkspace} onNavigate={tabs.onNavigate} onOpenSettings={() => {}} /></ClientProvider>);
  });
  try {
    await render(signedIn);
    // Resolve the footer's actual lazy import before asserting continuity.
    await act(async () => { await import("../src/desktop/AccountFooter"); });
    const wallet = document.querySelector("#usage");
    const quota = document.querySelector(".provider-quota");
    expect(wallet?.textContent).toContain("¥19.90");
    expect(quota?.textContent).toContain("15%");
    expect(document.querySelector("#side-user .user-name")?.textContent).toBe("alice");
    await render(blank);
    expect(document.querySelector("#usage")).toBe(wallet);
    expect(document.querySelector(".provider-quota")).toBe(quota);
    expect(document.querySelector("#side-user .user-name")?.textContent).toBe("alice");
    expect(document.querySelector("#side-user .skeleton")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
