// The local host contract between the Electron shell and the page (ADR 0046), exactly as written down in
// cgsconnect/local-channel.md §8. The main process implements it in desktop/host-ipc.mjs + desktop/preload.cjs.
import type { MuxMessage } from "../connect/mux";

/** Link state of the main process <-> sidecar pair. */
export type HostLinkStatus = "connecting" | "ready" | "down" | "upgrade";

/** CLI bootstrap failures shown before the sidecar starts (ADR 0052). */
export type CliSyncErrorCode =
  | "bun_missing"
  | "install_failed"
  | "cli_version_unknown"
  | "cli_version_unavailable"
  | "offline"
  | "bundle_missing"
  | "download_failed"
  | "extract_failed"
  | "toolchain_failed"
  | "version_unreadable"
  | "install_unverified"
  | "restart_cancelled"
  | "sync_failed";

/** `shell.syncState()` and `shell:sync`: startup progress of the CLI the sidecar will run. */
export type CliSyncPhase = "checking" | "installing" | "ready" | "error";

/** One Windows first-run component (ADR 0049 §1); absent on the other platforms. */
export interface ToolchainComponent {
  id: "chromium" | "git" | "python" | "llvm" | "rust" | "lsp";
  label: string;
  state: "pending" | "downloading" | "installing" | "done" | "failed";
  /** Bytes received and expected while `downloading`; 0 when unknown. Never reused for anything else. */
  received: number;
  total: number;
  /** Steps done and expected while `installing`, for an installer that reports them (rustup); absent otherwise. */
  step?: number;
  steps?: number;
  /** What the install is working on right now (a Rust component's name), while `installing`. */
  detail?: string;
}

export interface CliSyncState {
  phase: CliSyncPhase;
  /** The toolchain downloads that run beside the CLI install (Windows only). */
  components?: ToolchainComponent[];
  code?: CliSyncErrorCode | "cgs_not_found";
  /** Technical detail: versions, resolved paths, what to install by hand. */
  detail?: string;
  /** Streamed `bun add -g` output, newest last. */
  progress?: string[];
  /** stderr/stdout tail of the failed command (install or version read). */
  log?: string;
  /** The CLI the sidecar starts with, once `phase` is `ready`. */
  cgs?: string;
  version?: string;
  /** Every other `cgs` copy found on this machine (shadowing diagnosis). */
  shadowed?: string[];
  /** Set when `CGS_SIDECAR` bypassed the CLI (development and the smoke test). */
  bypassed?: boolean;
}

/** The phases the settings gear and the settings screen know (ADR 0046 §6). */
export type UpdaterPhase = "idle" | "available" | "downloading" | "downloaded" | "error";

export interface UpdaterStatus {
  phase: UpdaterPhase;
  version?: string;
  percent?: number;
  error?: string;
  manualInstall?: boolean;
  downloadedPath?: string;
}

/** `window.cgsDesktop.updater` (cgsconnect/local-channel.md §8). Only the user installs; nothing downloads by itself. */
export interface DesktopUpdater {
  check(): Promise<{ version: string; available?: string }>;
  getAutoCheck(): Promise<boolean>;
  setAutoCheck(enabled: boolean): Promise<void>;
  status(): Promise<UpdaterStatus>;
  download(): Promise<void>;
  install(): Promise<void>;
  onStatus(cb: (status: UpdaterStatus) => void): () => void;
}

/** `core.status()`: the newest formal cgscli release against the installed one (ADR 0058). `error` is a code (`offline`, `cli_version_unknown`, `install_failed`, ...). */
export interface CoreUpdateStatus {
  phase: "idle" | "checking" | "current" | "available" | "unmanaged" | "upgrading" | "error";
  current?: string;
  latest?: string;
  error?: string;
}

/** `window.cgsDesktop.core`: checking only informs; `upgrade` installs after the user's confirmation and the app restarts. */
export interface DesktopCore {
  check(): Promise<CoreUpdateStatus>;
  status(): Promise<CoreUpdateStatus>;
  upgrade(): Promise<CoreUpdateStatus>;
  onStatus(cb: (status: CoreUpdateStatus) => void): () => void;
}

/** Where a notification click wants the page to go: the conversation that finished or needs attention. */
export interface ShellChildTarget {
  deviceKey?: string;
  id: string;
  tabId?: string;
  sessionPath?: string;
  cwd?: string;
}

export interface ShellAttentionPayload {
  deviceKey?: string;
  tabId?: string;
  childId?: string;
  sessionPath?: string;
  cwd?: string;
  title: string;
  body: string;
}

/** `window.cgsDesktop.shell` (cgsconnect/local-channel.md §8): CLI sync, the close prompt and notification clicks. */
export interface DesktopShell {
  syncState(): Promise<CliSyncState>;
  onSync(cb: (state: CliSyncState) => void): () => void;
  /** Re-runs the CLI sync; a successful run starts the sidecar. */
  retry(): void;
  onOpenChild(cb: (target: ShellChildTarget) => void): () => void;
  /** Asks the main process to raise a native notification that focuses the sender window and activates `tabId`. */
  notifyAttention?(payload: ShellAttentionPayload): void;
  /** The close button needs an answer (see `answerClose`). */
  onClosePrompt(cb: () => void): () => void;
  answerClose(answer: { action: "background" | "quit" | "cancel"; remember?: boolean }): void;
}

/** Extra context for a link state; the startup pages show the error and the sidecar's log tail. */
export interface HostLinkDetail {
  /** Stable error code (cgs_not_found, cgs_sidecar_invalid, sidecar_missing, spawn_failed, sidecar_exited, bad_handshake, handshake_timeout). */
  error?: string;
  /** Last lines of sidecar stderr and startup diagnostics. */
  log?: string;
  /** Set by `upgrade`: the protocol the sidecar announced; `cli` is its version. */
  protocol?: number;
  cli?: string;
}

/** `call('state')` and `event state` (cgsconnect/local-channel.md §6). */
export interface HostState {
  phase: "starting" | "signed-out" | "ready" | "error";
  error?: string;
  protocol: number;
  cli: string;
}

/** `window.cgsDesktop.imagePreview` (ADR 0071): one image per item, already inline or a blob URL the page can load. */
export interface ImagePreviewItem {
  src: string;
  title?: string;
  mimeType?: string;
}

export interface ImagePreviewPayload {
  items: ImagePreviewItem[];
  /** The item to show first; clamped by the main process. */
  index: number;
}

/**
 * The standalone preview window. `open` reuses the existing window and swaps its payload; it resolves false when the payload
 * is not made of safe image sources (the page should not offer such an image in the first place).
 */
export interface DesktopImagePreview {
  open(payload: ImagePreviewPayload): Promise<boolean>;
}

/** The unsent message-box content that travels with a tab across windows (ADR 0066 §5). */
export interface TabDraftPayload {
  text: string;
  images: { mimeType: string; data: string }[];
  refs: string[];
  pastes: string[];
}

/** Everything a torn-off or merged tab needs to come back exactly as it was: identity, draft and the view anchors. */
export interface TabWindowPayload {
  deviceKey?: string;
  tabId: string;
  cwd: string;
  sessionPath?: string;
  incognito?: boolean;
  draft?: TabDraftPayload;
  scrollTop?: number;
  right?: boolean;
  autoFollow?: boolean;
}

/** A tab as the main process needs it for cross-window dedupe; no content, only identity. */
export interface TabWindowSummary {
  deviceKey?: string;
  tabId: string;
  cwd: string;
  sessionPath?: string;
  incognito?: boolean;
  title?: string;
}

export interface TabsReport {
  tabs: TabWindowSummary[];
  activeId: string;
}

/** A drag position in screen (DIP) coordinates; the main process resolves the window under it. */
export interface TabScreenPoint {
  x: number;
  y: number;
}

/**
 * `window.cgsDesktop.tabs` (ADR 0066 §5): which tab a window starts with, cross-window dedupe, and the drag/drop
 * handoff. A merge is reserved by `drop` and delivered by `commit` after the source stopped its stream.
 */
export interface DesktopTabs {
  /** The tab a torn-off window was created for; consumed once. */
  initial(): Promise<TabWindowPayload | undefined>;
  report(state: TabsReport): void;
  /** Focuses the window/tab already showing this session; false when no window has it. */
  findSession(sessionPath: string, deviceKey?: string): Promise<boolean>;
  dragMove(point: TabScreenPoint): void;
  /** Reserves a merge (token) or creates a torn-off window; the source removes its tab next. */
  drop(payload: TabWindowPayload, point: TabScreenPoint): Promise<{ token?: string; tearOff: boolean }>;
  /** Creates a window for this tab without a drop point (the tab menu's "split into a window"). */
  tearOff(payload: TabWindowPayload): Promise<boolean>;
  commit(token: string): void;
  /** A torn-off window whose last tab left asks the main process to close it. */
  closeSelf(): void;
  onActivate(callback: (tabId: string) => void): () => void;
  onReceive(callback: (message: { payload: TabWindowPayload; screenX?: number }) => void): () => void;
  /** Where another window's drag would insert; null when it left this window's tab strip. */
  onPreview(callback: (preview: { screenX: number } | null) => void): () => void;
}

/** `window.cgsDesktop.host` (cgsconnect/local-channel.md §8). */
export interface DesktopHost {
  /** One MuxMessage for the sidecar; false when the link is not usable (nothing is queued). */
  send(message: MuxMessage): boolean;
  /** MuxMessages from the sidecar; returns the way to stop listening. */
  onMessage(callback: (message: MuxMessage) => void): () => void;
  /** Link state; returns the way to stop listening. Fires at once with the current state on subscribe. */
  onStatus(callback: (status: HostLinkStatus, detail?: HostLinkDetail) => void): () => void;
  /** A sidecar call; rejects with the error code as the message. */
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  /** Events pushed by the sidecar (`state`, `account`, …); returns the way to stop listening. */
  onEvent(callback: (name: string, data: unknown) => void): () => void;
}

export interface RemoteBroker {
  send(message: unknown): void;
  subscribe(callback: (message: unknown) => void): () => void;
}

/** Runtime type test for `event state` / `call('state')` payloads. */
export function isHostState(value: unknown): value is HostState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  return (state.phase === "starting" || state.phase === "signed-out" || state.phase === "ready" || state.phase === "error") && (state.error === undefined || typeof state.error === "string");
}
