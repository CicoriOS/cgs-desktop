import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { createClient } from "../src/core/client";
import type { ApprovalMode, SafetySettings, UsageReport } from "../src/core/settings";
import type { AccountSnapshot } from "../src/core/types";
import { SafetyPanel } from "../src/desktop/settings/SafetyPanel";
import { UsagePanel } from "../src/desktop/settings/UsagePanel";
import { ClientProvider } from "../src/ui/client-context";
import { fakeHost, tick } from "./core/fake";

afterEach(() => vi.unstubAllGlobals());

const ACCOUNT_WITH_WALLET: AccountSnapshot = {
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

async function mount(node: ReactNode, account: AccountSnapshot | undefined = ACCOUNT_WITH_WALLET): Promise<Document> {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = createClient(
    () => {
      throw new Error("no workspace");
    },
    {
      ...fakeHost,
      info: async () => ({ cwd: "" }),
      children: async () => [],
      account: async () => {
        if (!account) throw new Error("not found");
        return account;
      },
    },
  );
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => {
    root.render(<ClientProvider client={client}>{node}</ClientProvider>);
    await tick();
    await tick();
  });
  return document as unknown as Document;
}

test("UsagePanel shows current cloud and free quotas even without historical usage", async () => {
  const doc = await mount(<UsagePanel />, {
    ...ACCOUNT_WITH_WALLET,
    subscriptionPools: [{ provider: "claude", windows: [{ id: "weekly", status: "stale", remainingPercent: 0 }] }],
    instant: { status: "available", quotaPercent: 73.2, nextRefreshAt: Math.floor(Date.now() / 1000) + 3600 },
  });
  expect(doc.querySelector(".cloud-pool")?.textContent).toContain("Claude");
  expect(doc.querySelector(".cloud-window .cloud-note")?.textContent).toBeTruthy();
  expect(doc.querySelector(".cloud-window .usage-value")?.textContent).toBe("0%");
  expect(doc.querySelector(".instant-quota [role=progressbar]")?.getAttribute("aria-valuenow")).toBe("73.2");
  expect(doc.querySelector(".instant-countdown")?.textContent).toMatch(/\d\d:\d\d:\d\d/);
});

test("UsagePanel omits redundant Balance header when wallet is present and hides local overlay when server and local match", async () => {
  const now = Date.now();
  const report: UsageReport = {
    currency: "CNY",
    entries: [
      { at: now - 86_400_000, model: "Opus 4.5", project: "app", input: 1000, cacheRead: 0, output: 500, cost: 10, cacheSavings: 0 },
      { at: now - 3_600_000, model: "Opus 4.5", project: "app", input: 2000, cacheRead: 0, output: 500, cost: 20, cacheSavings: 0 },
    ],
    serverEntries: [
      { at: now - 86_400_000, model: "Opus 4.5", project: "", input: 1000, cacheRead: 0, output: 500, cost: 10.2, cacheSavings: 0 },
      { at: now - 3_600_000, model: "Opus 4.5", project: "", input: 2000, cacheRead: 0, output: 500, cost: 19.8, cacheSavings: 0 },
    ],
    serverStatus: "ok",
  };
  const doc = await mount(<UsagePanel load={async () => report} />);
  const walletCard = doc.querySelector(".set-wallet-card");
  expect(walletCard?.textContent).toContain("¥15.00");
  expect(walletCard?.textContent).toContain("¥25.00");
  // Redundant top-level Balance row is omitted when wallet summary is shown.
  expect(walletCard?.querySelector(".set-plan-head")).toBeNull();
  // Primary API server trend line renders; extra local line is omitted because difference is negligible.
  expect(doc.querySelector('polyline[data-series="server"]')).not.toBeNull();
  expect(doc.querySelector('polyline[data-series="local"]')).toBeNull();
  expect(doc.querySelector(".set-trend-legend")).toBeNull();
});

test("UsagePanel overlays local usage line when account spend meaningfully exceeds local spend", async () => {
  const now = Date.now();
  const report: UsageReport = {
    currency: "CNY",
    entries: [
      { at: now - 86_400_000, model: "Opus 4.5", project: "app", input: 1000, cacheRead: 0, output: 500, cost: 5, cacheSavings: 0 },
      { at: now - 3_600_000, model: "Opus 4.5", project: "app", input: 1000, cacheRead: 0, output: 500, cost: 5, cacheSavings: 0 },
    ],
    serverEntries: [
      { at: now - 86_400_000, model: "Opus 4.5", project: "", input: 4000, cacheRead: 0, output: 2000, cost: 25, cacheSavings: 0 },
      { at: now - 3_600_000, model: "Opus 4.5", project: "", input: 3000, cacheRead: 0, output: 1500, cost: 18, cacheSavings: 0 },
    ],
    serverStatus: "ok",
  };
  const doc = await mount(<UsagePanel load={async () => report} />);
  expect(doc.querySelector('polyline[data-series="server"]')).not.toBeNull();
  expect(doc.querySelector('polyline[data-series="local"]')).not.toBeNull();
  expect(doc.querySelector(".set-trend-legend")).not.toBeNull();
  expect(doc.querySelector(".set-usage-sub")).not.toBeNull();
});

test("SafetyPanel lists Safeguard, write, always-ask, and yolo with Safeguard selected by default and persists changes", async () => {
  let stored: ApprovalMode = "safeguard";
  const saved: SafetySettings[] = [];
  const doc = await mount(
    <SafetyPanel
      api={{
        read: async () => ({ approvalMode: stored }),
        save: async (next) => {
          saved.push(next);
          stored = next.approvalMode;
          return { approvalMode: stored };
        },
      }}
    />,
  );
  const radios = [...doc.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  expect(radios.map((r) => r.value)).toEqual(["safeguard", "write", "always-ask", "yolo"]);
  expect(radios[0]!.checked).toBe(true);

  const yoloRadio = radios.find((r) => r.value === "yolo")!;
  await act(async () => {
    yoloRadio.click();
    await tick();
  });
  expect(saved).toEqual([{ approvalMode: "yolo" }]);
  expect(yoloRadio.checked).toBe(true);
});
