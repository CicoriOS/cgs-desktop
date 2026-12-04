import fs from "node:fs";
import path from "node:path";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi, type Mock } from "vitest";
import type { ProviderEvent, ProviderOAuthFlow, ProvidersApi, ProvidersView } from "../../src/core/settings";
import { providerDraft, providerDraftInput, ProvidersPanel } from "../../src/desktop/settings/Providers";
import { t } from "../../src/i18n";
import { PROVIDER_LOGO_FILES } from "../../src/ui/provider-logos";
import { tick } from "../core/fake";

const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const WINDOW = { id: "5h", label: "5h", usedPercent: 32, remainingPercent: 68, resetAt: 1_800_000_000_000 };
const VIEW: ProvidersView = {
  oauth: [
    { id: "anthropic", name: "Claude Code", connected: true },
    { id: "openai-codex", name: "ChatGPT Codex", connected: false },
  ],
  presets: [{ id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1" }],
  accounts: [{ providerId: "anthropic", displayName: "Alice", email: "alice@example.com", plan: "Max", connected: true, windows: [WINDOW], stale: true, fetchedAt: 1_800_000_000_000 }],
  custom: [{ id: "lab", name: "Model Lab", api: "openai-completions", baseUrl: "https://api.example.com/v1", models: [{ id: "lab-1" }], apiKey: "set", source: "models.yml" }],
  quotas: [{ providerId: "anthropic", displayName: "Alice", plan: "Max", windows: [WINDOW], stale: true, fetchedAt: 1_800_000_000_000 }],
};
const FLOW: ProviderOAuthFlow = {
  flowId: "flow-1",
  providerId: "openai-codex",
  state: "waiting",
  url: "https://example.com/oauth",
  instructions: "Sign in with your subscription",
  userCode: "ABCD-EFGH",
  expiresAt: 1_800_000_000_000,
};

function fakeProviders(overrides: Partial<ProvidersApi> = {}) {
  const listeners: Array<(event: ProviderEvent) => void> = [];
  const api: ProvidersApi = {
    read: vi.fn(async () => VIEW),
    oauthStart: vi.fn(async () => FLOW),
    oauthSubmitInput: vi.fn(async () => ({ accepted: true as const })),
    oauthCancel: vi.fn(async () => ({ cancelled: true as const })),
    logout: vi.fn(async () => VIEW),
    saveCustom: vi.fn(async () => VIEW),
    removeCustom: vi.fn(async () => VIEW),
    refreshQuotas: vi.fn(async () => ({ quotas: VIEW.quotas })),
    watch: (listener) => {
      listeners.push(listener);
      return () => {
        listeners.splice(listeners.indexOf(listener), 1);
      };
    },
    ...overrides,
  };
  return { api, listeners };
}

type OpenWindow = (url: string, target?: string, features?: string) => Window | null;

async function mount(api: ProvidersApi): Promise<{ document: Document; open: Mock<OpenWindow> }> {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  const open = vi.fn<OpenWindow>();
  // linkedom's window has no typed `open`; the panel only needs the shell's popup seam in this test.
  const browserWindow = window as unknown as { open: OpenWindow };
  browserWindow.open = open;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  roots.push(root);
  await act(async () => {
    root.render(<ProvidersPanel api={api} />);
    await tick();
    await tick();
  });
  return { document: document as unknown as Document, open };
}

async function press(document: Document, label: string): Promise<void> {
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
  expect(button).toBeDefined();
  await act(async () => {
    (button as HTMLButtonElement).click();
    await tick();
  });
}

test("the custom provider form stops invalid drafts and keeps an omitted or cleared key distinct", () => {
  const blank = providerDraft();
  expect(providerDraftInput(blank, false)).toBeUndefined();
  expect(providerDraftInput({ ...blank, id: "lab", models: [{ id: " " }] }, false)).toBeUndefined();
  expect(providerDraftInput({ ...blank, id: "lab", models: [{ id: "m1" }, { id: "m1" }] }, false)).toBeUndefined();
  expect(providerDraftInput({ ...blank, id: "bad id", models: [{ id: "m1" }] }, false)).toBeUndefined();

  expect(providerDraftInput({ ...blank, id: "lab", name: " Model Lab ", baseUrl: " https://api.example.com/v1 ", apiKey: " secret ", models: [{ id: " m1 " }] }, false)).toEqual({
    id: "lab", name: "Model Lab", api: "openai-completions", baseUrl: "https://api.example.com/v1", apiKey: "secret", models: [{ id: "m1" }],
  });

  const existing = providerDraft({ id: "lab", api: "anthropic-messages", models: [{ id: "m1", name: "One" }], apiKey: "set", source: "models.yml" });
  expect(providerDraftInput(existing, false)).not.toHaveProperty("apiKey");
  expect(providerDraftInput(existing, true)).toEqual({ id: "lab", api: "anthropic-messages", apiKey: "", models: [{ id: "m1", name: "One" }] });
  expect(providerDraftInput({ ...existing, apiKey: "new-key" }, true)).toMatchObject({ apiKey: "new-key" });

  expect(providerDraft({ id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1" })).toMatchObject({
    id: "openai", name: "OpenAI", api: "openai-responses", preset: "openai", keySet: false, models: [{ id: "" }],
  });
});

test("the panel shows real accounts and custom providers, then starts and finishes OAuth locally", async () => {
  const { api, listeners } = fakeProviders();
  const { document, open } = await mount(api);

  expect(document.querySelector("#providers-title")?.textContent).toBe(t("set.providers.title"));
  expect(document.body.textContent).toContain("Alice");
  expect(document.body.textContent).toContain("Max");
  expect(document.body.textContent).toContain(t("set.providers.remaining", { n: 68 }));
  expect(document.body.textContent).toContain(t("set.providers.stale"));
  expect(document.body.textContent).toContain(t("set.providers.keySet"));
  expect(document.querySelector(".providers-account .usage-bar")).not.toBeNull();

  await press(document, "ChatGPT Codex");
  expect(api.oauthStart).toHaveBeenCalledWith("openai-codex");
  expect(open).toHaveBeenCalledWith("https://example.com/oauth", "_blank", "noopener,noreferrer");
  expect(document.body.textContent).toContain("ABCD-EFGH");
  expect(document.body.textContent).toContain(t("set.providers.authorize", { name: "ChatGPT Codex" }));

  await act(async () => {
    listeners[0]!({ type: "oauth", flow: { ...FLOW, state: "authorized" } });
    await tick();
    await tick();
  });
  expect(document.body.textContent).toContain(t("set.providers.oauthDone"));
  expect(api.read).toHaveBeenCalledTimes(2);

  await act(async () => {
    listeners[0]!({ type: "oauth", flow: { ...FLOW, flowId: "flow-2", state: "input", instructions: "Paste the code" } });
    await tick();
  });
  expect(document.querySelector(`input[aria-label="${t("set.providers.callbackCode")}"]`)).not.toBeNull();
});

test("an input event that beats the oauthStart response keeps the input prompt", async () => {
  const { api, listeners } = fakeProviders();
  vi.mocked(api.oauthStart).mockImplementationOnce(async () => {
    listeners[0]!({ type: "oauth", flow: { ...FLOW, state: "input", instructions: "Paste the code" } });
    return FLOW;
  });
  const { document } = await mount(api);

  await press(document, "ChatGPT Codex");

  expect(document.querySelector(`input[aria-label="${t("set.providers.callbackCode")}"]`)).not.toBeNull();
  expect(document.body.textContent).not.toContain(t("set.providers.waiting"));
});

test("refreshing quotas merges the new snapshot, and logout needs a second press", async () => {
  const { api } = fakeProviders();
  vi.mocked(api.refreshQuotas).mockResolvedValueOnce({
    quotas: [{ ...VIEW.quotas[0]!, windows: [{ ...WINDOW, usedPercent: 80, remainingPercent: 20 }] }],
  });
  const { document } = await mount(api);

  await press(document, t("set.providers.refresh"));
  expect(document.body.textContent).toContain(t("set.providers.remaining", { n: 20 }));
  expect(document.body.textContent).toContain(t("set.providers.quotaRefreshed"));

  await press(document, t("set.providers.logout"));
  expect(api.logout).not.toHaveBeenCalled();
  await press(document, t("set.providers.confirmLogout"));
  expect(api.logout).toHaveBeenCalledWith("anthropic");
  expect(document.body.textContent).toContain(t("set.providers.loggedOut", { name: "Alice" }));
});

test("the native subscription list paginates 5 per page, resets page on search, and renders bundled logos", async () => {
  const many: ProvidersView = {
    ...VIEW,
    oauth: [
      { id: "openai-codex", name: "ChatGPT Codex", connected: false },
      { id: "anthropic", name: "Claude Code", connected: false },
      { id: "deepseek", name: "DeepSeek", connected: false },
      { id: "github-copilot", name: "GitHub Copilot", connected: false },
      { id: "cursor", name: "Cursor", connected: false },
      { id: "kimi-code", name: "Kimi Code", connected: false },
      { id: "qwen-portal", name: "Qwen Portal", connected: false },
    ],
    custom: [
      { id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", models: [{ id: "or-1" }], apiKey: "set", source: "models.yml" },
    ],
  };
  const { api } = fakeProviders({ read: vi.fn(async () => many) });
  const { document } = await mount(api);

  const choices = () => [...document.querySelectorAll(".providers-choice")].map((node) => node.textContent ?? "");
  expect(choices()).toHaveLength(5);
  expect(choices().some((text) => text.includes("Cursor"))).toBe(true);
  expect(choices().some((text) => text.includes("Kimi Code"))).toBe(false);
  expect(document.querySelector(".providers-pagination")?.textContent).toContain("1 / 2");
  expect(document.querySelector('.providers-choice img[src$="provider-logos/deepseek-color.svg"]')).not.toBeNull();
  expect(document.querySelector('.providers-custom img[src$="provider-logos/openrouter-color.svg"]')).not.toBeNull();

  await press(document, t("set.providers.next"));
  expect(choices()).toHaveLength(2);
  expect(choices().some((text) => text.includes("Kimi Code"))).toBe(true);
  expect(document.querySelector(".providers-pagination")?.textContent).toContain("2 / 2");
  expect(document.querySelector('.providers-choice img[src$="provider-logos/kimi-color.svg"]')).not.toBeNull();

  const searchInput = document.querySelector(`input[type="search"]`) as HTMLInputElement;
  const LinkedomWindow = window as unknown as { HTMLInputElement: typeof HTMLInputElement; Event: typeof Event };
  const setter = Object.getOwnPropertyDescriptor(LinkedomWindow.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(searchInput, "kimi");
    searchInput.dispatchEvent(new LinkedomWindow.Event("input", { bubbles: true }));
    searchInput.dispatchEvent(new LinkedomWindow.Event("change", { bubbles: true }));
    await tick();
  });
  expect(choices()).toHaveLength(1);
  expect(choices()[0]).toContain("Kimi Code");
  expect(document.querySelector(".providers-pagination")).toBeNull();

  const publicDir = path.resolve(import.meta.dirname, "../../public");
  for (const file of new Set(Object.values(PROVIDER_LOGO_FILES))) {
    expect(fs.existsSync(path.join(publicDir, file)), `missing bundled logo public/${file}`).toBe(true);
  }
});
