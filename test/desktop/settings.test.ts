// src/desktop/settings.ts over a fake host link and a fake updater: which sidecar call each SettingsApi method makes,
// the shapes it returns, and the dev fallback when the shell has no updater.
import { expect, test, vi } from "vitest";
import type { ModelOption, Orchestration, ProviderCustomInput, ProviderEvent, ProviderOAuthFlow, ProvidersView, UsageReport } from "../../src/core/settings";
import { createSettingsApi, type Updater, type UpdaterStatus } from "../../src/desktop/settings";

interface Call {
  method: string;
  params?: unknown;
}

function fakeHost(replies: Record<string, unknown>) {
  const calls: Call[] = [];
  const listeners = new Set<(name: string, data: unknown) => void>();
  return {
    calls,
    emit(name: string, data: unknown) {
      for (const listener of listeners) listener(name, data);
    },
    host: {
      call: async <T>(method: string, params?: unknown): Promise<T> => {
        calls.push({ method, ...(params === undefined ? {} : { params }) });
        if (!(method in replies)) throw new Error(`unexpected ${method}`);
        return replies[method] as T;
      },
      onEvent: (listener: (name: string, data: unknown) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
}

function fakeUpdater(overrides: Partial<Updater> = {}) {
  const autoCheck = { value: true };
  const updater: Updater = {
    check: vi.fn(async () => ({ version: "0.3.0-next", available: "0.4.0" })),
    getAutoCheck: vi.fn(async () => autoCheck.value),
    setAutoCheck: vi.fn(async (enabled: boolean) => {
      autoCheck.value = enabled;
    }),
    status: vi.fn(async (): Promise<UpdaterStatus> => ({ phase: "idle" })),
    download: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    onStatus: () => () => {},
    ...overrides,
  };
  return updater;
}

const DEVICE = { version: "19.2.1-cgs.5", remote: false, hasPassword: false };

test("usage, safety, agents and save go to the matching sidecar calls", async () => {
  const report: UsageReport = { currency: "CNY", entries: [], serverEntries: [], serverStatus: "ok" };
  const models: ModelOption[] = [{ id: "cgs-claude/claude-opus-4.5", label: "Opus 4.5", thinking: ["high"] }];
  const layout: Orchestration = { main: { model: "cgs-claude/claude-opus-4.5", thinking: "high" }, agents: [], web: "" };
  const { host, calls } = fakeHost({
    "settings.usage": report,
    "settings.safety.read": { approvalMode: "safeguard" },
    "settings.safety.save": { approvalMode: "write" },
    "settings.agents.read": { models, layout, defaults: layout },
    "settings.agents.save": layout,
  });
  const api = createSettingsApi(host, fakeUpdater());
  expect(api).toBeDefined();

  await expect(api!.usage()).resolves.toEqual(report);
  await expect(api!.safety!.read()).resolves.toEqual({ approvalMode: "safeguard" });
  await expect(api!.safety!.save({ approvalMode: "write" })).resolves.toEqual({ approvalMode: "write" });
  await expect(api!.agents.read()).resolves.toEqual({ models, layout, defaults: layout });
  await expect(api!.agents.save(layout)).resolves.toEqual(layout);
  expect(calls).toEqual([
    { method: "settings.usage" },
    { method: "settings.safety.read" },
    { method: "settings.safety.save", params: { approvalMode: "write" } },
    { method: "settings.agents.read" },
    { method: "settings.agents.save", params: { layout } },
  ]);
});

test("device.read combines the sidecar's device state with the shell's auto-check switch", async () => {
  const { host } = fakeHost({ "settings.device.read": DEVICE });
  const updater = fakeUpdater();
  const api = createSettingsApi(host, updater)!;
  await expect(api.device.read()).resolves.toEqual({ version: DEVICE.version, remote: false, hasPassword: false, autoUpdate: true });
  expect(updater.getAutoCheck).toHaveBeenCalled();
});

test("setRemote sends enabled and keeps the updater's auto-check value", async () => {
  const { host, calls } = fakeHost({ "settings.device.setRemote": { ...DEVICE, remote: true } });
  const api = createSettingsApi(host, fakeUpdater())!;
  await expect(api.device.setRemote(true)).resolves.toEqual({ version: DEVICE.version, remote: true, hasPassword: false, autoUpdate: true });
  expect(calls).toEqual([{ method: "settings.device.setRemote", params: { enabled: true } }]);
});

test("without an updater the device is still readable and update checks fall back to the CLI version", async () => {
  const { host, calls } = fakeHost({ "settings.device.read": DEVICE });
  const api = createSettingsApi(host, undefined)!;
  await expect(api.device.read()).resolves.toEqual({ version: DEVICE.version, remote: false, hasPassword: false, autoUpdate: false });
  await expect(api.device.checkUpdate()).resolves.toEqual({ version: DEVICE.version });
  await expect(api.device.setAutoUpdate(true)).resolves.toMatchObject({ autoUpdate: false });
  expect(calls.filter((call) => call.method === "settings.device.read")).toHaveLength(3);
});

test("setAutoUpdate writes the shell's auto-check switch and returns the new state", async () => {
  const { host } = fakeHost({ "settings.device.read": DEVICE });
  const updater = fakeUpdater();
  const api = createSettingsApi(host, updater)!;
  await expect(api.device.setAutoUpdate(false)).resolves.toEqual({ version: DEVICE.version, remote: false, hasPassword: false, autoUpdate: false });
  expect(updater.setAutoCheck).toHaveBeenCalledWith(false);
  await expect(api.device.checkUpdate()).resolves.toEqual({ version: "0.3.0-next", available: "0.4.0" });
});

test("signOut asks the sidecar for logout", async () => {
  const { host, calls } = fakeHost({ logout: null });
  const api = createSettingsApi(host, fakeUpdater())!;
  await api.device.signOut();
  expect(calls).toEqual([{ method: "logout" }]);
});

test("no host link means no settings API", () => {
  expect(createSettingsApi(undefined, fakeUpdater())).toBeUndefined();
});

test("the device shows two versions: the experience package as N.M and the core from the sidecar", async () => {
  vi.stubGlobal("window", { cgsDesktop: { appVersion: "1.3.0" } });
  try {
    const { host } = fakeHost({ "settings.device.read": { ...DEVICE, fingerprint: { emoji: ["😀"], zh: ["笑脸"], en: ["grin"] } } });
    const api = createSettingsApi(host, fakeUpdater())!;
    await expect(api.device.read()).resolves.toMatchObject({ packageVersion: "1.3", version: DEVICE.version, fingerprint: { emoji: ["😀"] } });
  } finally {
    vi.unstubAllGlobals();
  }
});

test("the first password travels with the switch, and a later change is its own call", async () => {
  const { host, calls } = fakeHost({
    "settings.device.setRemote": { ...DEVICE, remote: true, hasPassword: true },
    "settings.device.setPassword": { ...DEVICE, remote: true, hasPassword: true },
  });
  const api = createSettingsApi(host, fakeUpdater())!;
  await expect(api.device.setRemote(true, "first-password")).resolves.toMatchObject({ remote: true, hasPassword: true });
  await api.device.setPassword("second-password");
  expect(calls).toEqual([
    { method: "settings.device.setRemote", params: { enabled: true, password: "first-password" } },
    { method: "settings.device.setPassword", params: { password: "second-password" } },
  ]);
});

const QUOTA_WINDOW = { id: "5h", label: "5h", usedPercent: 32, remainingPercent: 68, resetAt: 1_800_000_000_000 };
const PROVIDERS: ProvidersView = {
  oauth: [
    { id: "anthropic", name: "Claude Code", connected: true },
    { id: "openai-codex", name: "ChatGPT Codex", connected: false },
  ],
  presets: [{ id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1" }],
  accounts: [{ providerId: "anthropic", displayName: "Alice", email: "alice@example.com", plan: "Max", connected: true, windows: [QUOTA_WINDOW], stale: false, fetchedAt: 1_800_000_000_000 }],
  custom: [{ id: "lab", name: "Model Lab", api: "openai-completions", baseUrl: "https://api.example.com/v1", models: [{ id: "lab-1" }], apiKey: "set", source: "models.yml" }],
  quotas: [{ providerId: "anthropic", displayName: "Alice", plan: "Max", windows: [QUOTA_WINDOW], stale: false, fetchedAt: 1_800_000_000_000 }],
};

test("provider reads, writes and quota refreshes use the matching settings.providers calls", async () => {
  const flow: ProviderOAuthFlow = { flowId: "flow-1", providerId: "openai-codex", state: "waiting", url: "https://example.com/auth", expiresAt: 1 };
  const provider: ProviderCustomInput = { id: "lab", api: "openai-completions", models: [{ id: "lab-1" }], apiKey: "" };
  const { host, calls } = fakeHost({
    "settings.providers.read": PROVIDERS,
    "settings.providers.oauthStart": flow,
    "settings.providers.oauthSubmitInput": { accepted: true },
    "settings.providers.oauthCancel": { cancelled: true },
    "settings.providers.logout": PROVIDERS,
    "settings.providers.saveCustom": PROVIDERS,
    "settings.providers.removeCustom": PROVIDERS,
    "settings.providers.refreshQuotas": { quotas: PROVIDERS.quotas },
  });
  const api = createSettingsApi(host, undefined)!;
  const providers = api.providers!;

  await expect(providers.read()).resolves.toEqual(PROVIDERS);
  await expect(providers.oauthStart("openai-codex")).resolves.toEqual(flow);
  await expect(providers.oauthSubmitInput("flow-1", "code-123")).resolves.toEqual({ accepted: true });
  await expect(providers.oauthCancel("flow-1")).resolves.toEqual({ cancelled: true });
  await expect(providers.logout("anthropic")).resolves.toEqual(PROVIDERS);
  await expect(providers.saveCustom(provider)).resolves.toEqual(PROVIDERS);
  await expect(providers.removeCustom("lab")).resolves.toEqual(PROVIDERS);
  await expect(providers.refreshQuotas()).resolves.toEqual({ quotas: PROVIDERS.quotas });
  expect(calls).toEqual([
    { method: "settings.providers.read" },
    { method: "settings.providers.oauthStart", params: { providerId: "openai-codex" } },
    { method: "settings.providers.oauthSubmitInput", params: { flowId: "flow-1", value: "code-123" } },
    { method: "settings.providers.oauthCancel", params: { flowId: "flow-1" } },
    { method: "settings.providers.logout", params: { providerId: "anthropic" } },
    { method: "settings.providers.saveCustom", params: { provider } },
    { method: "settings.providers.removeCustom", params: { id: "lab" } },
    { method: "settings.providers.refreshQuotas" },
  ]);
});

test("only provider events are forwarded, with quota arrays accepted bare or wrapped", () => {
  const flow: ProviderOAuthFlow = { flowId: "flow-1", providerId: "openai-codex", state: "input", instructions: "Paste the code" };
  const { host, emit } = fakeHost({});
  const api = createSettingsApi(host, undefined)!;
  const events: ProviderEvent[] = [];
  const stop = api.providers!.watch((event) => events.push(event));

  emit("providerOAuth", flow);
  emit("providerQuotas", PROVIDERS.quotas);
  emit("providerQuotas", { quotas: PROVIDERS.quotas });
  emit("providers", PROVIDERS);
  emit("unrelated", { anything: true });
  emit("providerOAuth", { flowId: 7 });
  stop();
  emit("providers", PROVIDERS);

  expect(events).toEqual([
    { type: "oauth", flow },
    { type: "quotas", quotas: PROVIDERS.quotas },
    { type: "quotas", quotas: PROVIDERS.quotas },
    { type: "view", view: PROVIDERS },
  ]);
});
