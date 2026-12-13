import type { SettingsAction, SettingsSection } from "../../packages/desktop-plugin-sdk";
import type { ActivitySignal, ActivitySnapshot } from "./plugin-activity";
import type { Locale } from "../i18n";

export type PluginErrorCode =
  | "ipc_main_window_required"
  | "ipc_app_page_required"
  | "install_in_progress"
  | "no_pending_install"
  | "cannot_uninstall"
  | "invalid_source"
  | "unsafe_source"
  | "invalid_manifest"
  | "conflict"
  | "install_failed"
  | "commit_failed"
  | "cancelled"
  | "unknown_token"
  | "chromium_sandbox_required"
  | "bubblewrap_required"
  | "sandbox_unsupported_platform"
  | "sandbox_probe_failed"
  | "bun_not_found"
  | "host_not_running"
  | "host_exited"
  | "host_timeout"
  | "plugin_disabled"
  | "plugin_inactive"
  | "invalid_plugin_change"
  | "invalid_plugin_state"
  | "invalid_data_dir"
  | "settings_not_open"
  | "invalid_settings_action"
  | "invalid_settings_schema"
  | "overlay_invalid"
  | "overlay_css_rejected"
  | "overlay_css_read_failed"
  | "permission_required"
  | "invalid_payload"
  | "session_import_invalid"
  | "session_import_failed"
  | "activate_failed"
  | "unknown_error";

export interface PluginErrorPayload {
  code: PluginErrorCode;
  params?: Record<string, string | number>;
}

export interface PluginLocalizedMeta {
  name?: string;
  description?: string;
}

export interface DesktopPluginStatus {
  id: string;
  name: string;
  description?: string;
  i18n?: Record<string, PluginLocalizedMeta>;
  version: string;
  mode: "normal" | "overlay";
  builtin: boolean;
  desktopAuto?: boolean;
  enabled: boolean;
  error?: PluginErrorPayload;
  toolProblem?: { name: string; code: "builtin" | "conflict" | "invalid" | "unsupported" | "injection" };
}

export interface PluginReview {
  kind: "git" | "bun";
  source: string;
  action: "install" | "upgrade";
  existing: { version?: string } | null;
  id: string;
  name: string;
  description?: string;
  i18n?: Record<string, PluginLocalizedMeta>;
  version: string;
  mode: DesktopPluginStatus["mode"];
  permissions: string[];
  fsReadScopes: string[];
  network: string[];
  highlights: string[];
  sensitivePaths: { path: string; reason: string }[];
  commit?: string;
  package?: { installed?: string };
}
export type PluginSessionCommand =
  | { kind: "fill"; text: string }
  | { kind: "select"; target: { childId: string } };

export interface DesktopPlugins {
  list(): Promise<DesktopPluginStatus[]>;
  setEnabled(id: string, enabled: boolean): Promise<DesktopPluginStatus[]>;
  open(id: string): Promise<SettingsSection[]>;
  close(id: string): Promise<null>;
  action(id: string, action: SettingsAction): Promise<SettingsSection[]>;
  prepare(kind: PluginReview["kind"], source: string): Promise<PluginReview>;
  commit(): Promise<DesktopPluginStatus[] | null>;
  discard(): Promise<void>;
  uninstall(id: string): Promise<DesktopPluginStatus[] | null>;
  contentConsent?(): Promise<boolean>;
  onContentConsent?(listener: (allowed: boolean) => void): () => void;
  setLocale(locale: string): void;
  reportActivity(snapshot: ActivitySnapshot | null): void;
  reportSessionEvent(signal: ActivitySignal): void;
  onSessionCommand(listener: (command: PluginSessionCommand) => void): () => void;
  onSessionsChanged(listener: () => void): () => void;
  onSettings(listener: (id: string, schema: SettingsSection[]) => void): () => void;
  onChanged(listener: (statuses: DesktopPluginStatus[]) => void): () => void;
}
