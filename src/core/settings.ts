import type { ModelCapabilities, ProviderQuotaWindow, ThirdPartyQuotaSnapshot, ThinkingLevel } from "./types";

export interface UsageEntry {
  at: number;
  model: string;
  project: string;
  input: number;
  cacheRead: number;
  output: number;
  cost: number;
  cacheSavings: number;
}

export type ServerUsageStatus = "ok" | "unavailable" | "error";

export interface UsageReport {
  currency: string;
  /** Local session usage on this device. */
  entries: UsageEntry[];
  /** Account-wide historical usage read from the API server (`GET /cgi/billing/usage`, ADR 0061). */
  serverEntries?: UsageEntry[];
  serverStatus?: ServerUsageStatus;
}

export const APPROVAL_MODES = ["safeguard", "write", "always-ask", "yolo"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "safeguard";

export interface SafetySettings {
  approvalMode: ApprovalMode;
}
export interface ModelOption {
  id: string;
  label: string;
  thinking: ThinkingLevel[];
  capabilities?: ModelCapabilities;
}

export interface RoleModel {
  model: string;
  thinking: ThinkingLevel | "auto" | "";
}

export interface AgentRole extends RoleModel {
  name: string;
  builtIn?: boolean;
}

export interface Orchestration {
  main: RoleModel;
  agents: AgentRole[];
  /** Empty leaves network search to omp's own strategy. Otherwise this is the modelRoles.web selector. */
  web: string;
}

/** Wire protocols omp accepts for a custom provider in `models.yml` (ADR 0073). */
export const PROVIDER_APIS = [
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "google-generative-ai",
  "google-gemini-cli",
] as const;
export type ProviderApi = (typeof PROVIDER_APIS)[number];

/** One native OAuth provider omp can sign in to; `connected` means a local credential exists. */
export interface ProviderOAuthProvider {
  id: string;
  name: string;
  connected: boolean;
}

/** A preset offered by the local host when adding a custom provider. */
export interface ProviderPreset {
  id: string;
  name: string;
  api: ProviderApi;
  baseUrl?: string;
}

/** A signed-in third-party account, without credentials (ADR 0073 §2). */
export interface ProviderAccount {
  providerId: string;
  displayName: string;
  email?: string;
  orgName?: string;
  plan?: string;
  connected: true;
  windows: ProviderQuotaWindow[];
  stale?: boolean;
  fetchedAt?: number;
}

/** One custom provider from `<agentDir>/models.yml`; the key itself never leaves the device. */
export interface ProviderCustom {
  id: string;
  name?: string;
  api: ProviderApi;
  baseUrl?: string;
  models: { id: string; name?: string }[];
  apiKey: "set" | "missing";
  source: "models.yml";
}

/** What `settings.providers.read` returns. */
export interface ProvidersView {
  oauth: ProviderOAuthProvider[];
  presets: ProviderPreset[];
  accounts: ProviderAccount[];
  custom: ProviderCustom[];
  quotas: ThirdPartyQuotaSnapshot[];
}

export type ProviderOAuthState = "waiting" | "input" | "authorized" | "failed" | "cancelled";

/** A running local OAuth flow; `url` is opened in the system browser, `instructions` and `userCode` come from omp. */
export interface ProviderOAuthFlow {
  flowId: string;
  providerId: string;
  state: ProviderOAuthState;
  url?: string;
  instructions?: string;
  userCode?: string;
  /** Unix milliseconds; only the start response has it. */
  expiresAt?: number;
  error?: string;
}

/** The write shape of one custom provider: an omitted `apiKey` keeps the stored one, `""` clears it. */
export interface ProviderCustomInput {
  id: string;
  name?: string;
  api: ProviderApi;
  baseUrl?: string;
  apiKey?: string;
  models: { id: string; name?: string }[];
}

/** Sidecar pushes while the settings page is open. */
export type ProviderEvent =
  | { type: "oauth"; flow: ProviderOAuthFlow }
  | { type: "quotas"; quotas: ThirdPartyQuotaSnapshot[] }
  | { type: "view"; view: ProvidersView };

/** Third-party provider management over the local host (ADR 0073). Only the desktop channel has it. */
export interface ProvidersApi {
  read(): Promise<ProvidersView>;
  oauthStart(providerId: string): Promise<ProviderOAuthFlow>;
  oauthSubmitInput(flowId: string, value: string): Promise<{ accepted: true }>;
  oauthCancel(flowId: string): Promise<{ cancelled: true }>;
  logout(providerId: string): Promise<ProvidersView>;
  saveCustom(provider: ProviderCustomInput): Promise<ProvidersView>;
  removeCustom(id: string): Promise<ProvidersView>;
  refreshQuotas(): Promise<{ quotas: ThirdPartyQuotaSnapshot[] }>;
  /** OAuth progress, quota refreshes and provider changes pushed by the sidecar; returns the way to stop listening. */
  watch(listener: (event: ProviderEvent) => void): () => void;
}

export interface DeviceSettings {
  /** The core: the cgscli the conversations run in (ADR 0048). */
  version: string;
  /** The experience package, `N.M`: the desktop app itself. Absent where there is no desktop app (the web client). */
  packageVersion?: string;
  remote: boolean;
  /** A remote-access password exists; the first time on asks for one. */
  hasPassword: boolean;
  /** This device's mark for pairing: the emoji of its key and their names in the page's language. */
  fingerprint?: { emoji: string[]; zh: string[]; en: string[] };
  autoUpdate: boolean;
}

export interface SettingsApi {
  /** The development host stores changes in memory and never controls a real device. */
  preview?: true;
  /** Local session usage plus optional API server account usage history. */
  usage(): Promise<UsageReport>;
  /** Third-party OAuth accounts and custom providers, local to this device (ADR 0073). A host without it leaves the section unavailable. */
  providers?: ProvidersApi;
  safety?: {
    read(): Promise<SafetySettings>;
    save(settings: SafetySettings): Promise<SafetySettings>;
  };
  agents: {
    read(): Promise<{ models: ModelOption[]; layout: Orchestration; defaults: Orchestration }>;
    save(layout: Orchestration): Promise<Orchestration>;
  };
  device: {
    read(): Promise<DeviceSettings>;
    /** `password` is the first one, sent only when the device has none yet (rejects `password_required` without it). */
    setRemote(enabled: boolean, password?: string): Promise<DeviceSettings>;
    /** Rejects `password_too_short`; every authorized browser has to sign in again afterwards. */
    setPassword(password: string): Promise<DeviceSettings>;
    setAutoUpdate(enabled: boolean): Promise<DeviceSettings>;
    checkUpdate(): Promise<{ version: string; available?: string }>;
    signOut(): Promise<void>;
  };
}
