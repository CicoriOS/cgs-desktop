export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type PluginPermission =
  | "window:overlay" | "ui:style" | "session:read" | "session:content" | "session:control"
  | "sessions:import" | "fs:read" | "account:balance" | "network" | "agent:tools";

export type ImportContentPart =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "image"; mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string };

export interface ImportSessionMessage {
  role: "user" | "assistant";
  content: string | ImportContentPart[];
  timestamp?: number | string;
  model?: string;
  provider?: string;
}

export interface ImportSessionPayload {
  cwd?: string | null;
  title?: string;
  createdAt?: number | string;
  updatedAt?: number | string;
  source?: string;
  messages: ImportSessionMessage[];
}

export interface ImportSessionResult {
  sessionId: string;
  cwd: string;
  usedFallbackCwd: boolean;
  title: string;
  entryCount: number;
}

export interface PluginLocalizedMeta {
  name?: string;
  description?: string;
}

export interface PluginManifest {
  apiVersion: 1;
  id: string;
  name: string;
  description?: string;
  i18n?: Record<string, PluginLocalizedMeta>;
  version: string;
  entry: string;
  activation: "onStartup" | "onDemand";
  mode?: "normal" | "overlay";
  permissions: PluginPermission[];
  assetsDir?: string;
  overlay?: string;
  fsReadScopes?: string[];
  network?: string[];
}

export type PluginLocale = string;
export type PluginTranslationParams = Record<string, string | number>;
export type PluginMessages = Record<string, Record<string, string>>;
export interface PluginI18n {
  /** Effective BCP-47 locale (explicit app choice, or OS preferred locale when following system). */
  readonly locale: PluginLocale;
  /** Subscribe to live desktop locale changes; returns an unsubscribe callback. */
  onChange(handler: (locale: PluginLocale) => void | Promise<void>): () => void;
  /** Translate `key` from `{ [locale]: { [key]: template } }` with BCP-47 prefix matching -> English (`en`) fallback -> `key`. */
  t(messages: PluginMessages, key: string, params?: PluginTranslationParams, locale?: PluginLocale): string;
  /** Pick a localized value from `{ [locale]: T }` with BCP-47 prefix matching -> English (`en`) fallback -> `fallback`. */
  pick<T>(byLocale: Record<string, T>, fallback?: T, locale?: PluginLocale): T | undefined;
  /** Bind a multi-locale dictionary so calls track live `ctx.i18n.locale` automatically. */
  createTranslator(messages: PluginMessages): (key: string, params?: PluginTranslationParams, locale?: PluginLocale) => string;
}
interface Control {
  id: string;
  label: string;
  description?: string;
}

type InteractiveControl = Control & (
  | { kind: "switch"; value: boolean }
  | { kind: "button"; buttonLabel: string }
  | { kind: "input"; value: string; placeholder?: string; secret?: boolean }
  | { kind: "slider"; value: number; min: number; max: number; step: number }
  | { kind: "select"; value: string; options: { value: string; label: string }[] }
);

export type SettingsControl =
  | InteractiveControl
  | { kind: "section" | "card" | "accordion"; title: string; controls: SettingsControl[] }
  | { kind: "tabs"; title: string; tabs: SettingsSection[] }
  | { kind: "list" | "grid"; label: string; items: Omit<Control, "id">[] }
  | { kind: "progress"; label: string; value: number; description?: string };

export interface SettingsSection {
  title: string;
  controls: SettingsControl[];
}

export type SettingsAction = { id: string; value?: boolean | number | string };

export interface WindowBounds { x: number; y: number; width: number; height: number }
export type PluginWindowId = string;
export type PluginWindowOptions = {
  page: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  transparent?: boolean;
  alwaysOnTop?: boolean;
  clickThrough?: boolean;
  followMainWindow?: boolean | { offset: { x: number; y: number } };
};

export interface PluginToolDefinition {
  name: string;
  description: string;
  parameters: { type: "object"; [key: string]: JsonValue };
  risk: "safe" | "confirm";
  promptHint?: string;
}

export interface PluginToolUnavailable { status: "unavailable"; message: string }

interface ActiveTab {
  windowId: number;
  tabId: string;
  childId?: string;
  sessionId?: string;
  incognito: boolean;
  connection: "connecting" | "ready" | "closed";
  ring: "idle" | "think" | "work" | "ok" | "fail" | "stop";
  activeTools: ("read" | "edit" | "search" | "shell" | "network" | "agent" | "plan" | "ui" | "other")[];
  runningCount: number;
  needsYou: boolean;
  model: { provider: string; id: string; name?: string; family: string | null } | null;
  thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  compaction?: "auto" | "manual";
  retry?: number;
  fallback?: { from: string; to: string; role?: string; ok?: boolean };
  theme?: "light" | "dark";
}

type SessionEvent = { windowId: number; tabId: string; childId: string; sessionId?: string; id: string };
type Outcome = "success" | "failure" | "cancelled";

export interface PluginEvents {
  "session:activity": ActiveTab | { windowId: number; tabId: null; model: null } | null;
  "session:turn": SessionEvent & { outcome: Outcome };
  "session:tool": SessionEvent & { outcome?: Outcome };
  "session:message": SessionEvent & { role: "user" | "assistant" };
  "session:content": SessionEvent & { role: "user" | "assistant"; summary: string };
  "app:window": {
    activeWindowId: number | null;
    windows: (WindowBounds & { windowId: number; focused: boolean; visible: boolean; minimized: boolean })[];
  };
}

export interface PluginContext {
  readonly plugin: Readonly<Pick<PluginManifest, "id" | "name" | "version" | "description" | "i18n"> & { assetsUrl: string }>;
  readonly i18n: PluginI18n;
  readonly storage: {
    get(key: string): JsonValue | undefined;
    set(key: string, value: JsonValue): Promise<void>;
    delete(key: string): Promise<void>;
  };
  readonly ui: {
    renderSettings(schema: SettingsSection[]): void;
    onSettingsAction(handler: (action: SettingsAction) => void | Promise<void>): void;
  };
  readonly events: {
    on<K extends keyof PluginEvents>(event: K, handler: (data: PluginEvents[K]) => void | Promise<void>): () => void;
  };
  readonly windows: {
    open(options: PluginWindowOptions): Promise<{ windowId: PluginWindowId; bounds: WindowBounds }>;
    close(windowId: PluginWindowId): Promise<{ closed: number }>;
    resize(windowId: PluginWindowId, size: Pick<WindowBounds, "width" | "height">): Promise<WindowBounds>;
    setAlwaysOnTop(windowId: PluginWindowId, enabled: boolean): Promise<{ alwaysOnTop: boolean }>;
    setClickThrough(windowId: PluginWindowId, enabled: boolean): Promise<{ clickThrough: boolean }>;
    bounds(windowId: PluginWindowId): Promise<WindowBounds>;
    followMainWindow(windowId: PluginWindowId, enabled: boolean): Promise<{ followMainWindow: { enabled: boolean; offset?: { x: number; y: number } } }>;
    send(windowId: PluginWindowId, name: string, data?: JsonValue): Promise<{ sent: boolean }>;
    onRpc(handler: (windowId: PluginWindowId, name: string, data: JsonValue) => JsonValue | void | Promise<JsonValue | void>): void;
  };
  readonly fs: {
    /** Approved manifest scope templates mapped to their expanded host paths. */
    readonly scopes: Readonly<Record<string, string>>;
    readFile(path: string, options?: { offset?: number; length?: number }): Promise<{ base64: string; size: number; eof: boolean }>;
    readdir(path: string): Promise<{ name: string; kind: "file" | "directory" | "other" }[]>;
    stat(path: string): Promise<{ kind: "file" | "directory" | "other"; size: number; modifiedAt: number }>;
    sqlite(path: string, sql: string, params?: (number | string | null)[]): Promise<Record<string, JsonValue>[]>;
  };
  readonly account: {
    balance(): Promise<{ balance: number | null; level: string | null; currency: string | null } | null>;
  };
  readonly network: {
    fetch(url: string, options?: { method?: "GET" | "POST" | "HEAD"; headers?: Record<string, string>; body?: string }): Promise<{
      status: number; contentType: string | null; base64: string;
    }>;
  };
  readonly sessions: {
    focus(): Promise<null>;
    select(target: { childId: string }): Promise<null>;
    fill(text: string): Promise<null>;
    importSession(payload: ImportSessionPayload): Promise<ImportSessionResult>;
  };
  readonly services: {
    provide(name: string, handler: (payload: JsonValue, caller: string) => JsonValue | void | Promise<JsonValue | void>): void;
    call(pluginId: string, service: string, payload: JsonValue): Promise<JsonValue | undefined>;
  };
  readonly tools: {
    register(definition: PluginToolDefinition,
      handler: (args: Record<string, JsonValue>, signal: AbortSignal) => JsonValue | PluginToolUnavailable | void | Promise<JsonValue | PluginToolUnavailable | void>): void;
  };
}

/** Export `activate` and, for resources needing cleanup, `deactivate` from the entry module. */
export interface PluginModule {
  activate(context: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
