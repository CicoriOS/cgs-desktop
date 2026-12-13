// The per-window runtime (ADR 0066 §2): one shared host picture for every tab, one SessionClient per tab, and the
// lifecycle rules that keep the host's child limit from being exhausted by idle background tabs. Nothing here is used by
// the web client or the PWA; the desktop imports this module only.
import { createClient, type ClientOptions } from "../../core/client";
import type { ChildStatus, ChildTiming, ClientState, DeviceAccountSnapshot, Dialog, HomeChoice, HostApi, RpcTransport, SessionClient, Workspace } from "../../core/types";
import { createAutoArchiver } from "../../desktop/auto-archive";
import type { DesktopTabs, TabWindowPayload } from "../../desktop/protocol";
import type { PluginActivityReporter, SessionControlCommand } from "../../desktop/plugin-activity";
import { desktop } from "../desktop";
import { DraftController, type TabDraft } from "./draft";

/** A background tab that stays idle this long gives its omp child back (`suspend`). */
const IDLE_RELEASE_MS = 2 * 60_000;
/** Near the host's eight-child quota, idle background tabs are released much sooner. */
const PRESSURE_IDLE_MS = 20_000;
/** Leave one slot for the standby/new conversation; the host recycles the standby first, but tabs should not wait for 409s. */
const CHILD_SOFT_LIMIT = 7;
const CHILD_POLL_MS = 2_000;
const SESSION_POLL_MS = 5_000;
const ACCOUNT_POLL_MS = 5 * 60_000;
const SWEEP_MS = 10_000;
const CHILDREN_TTL_MS = 1_200;
const SESSIONS_TTL_MS = 2_500;
const CLOSED_STACK = 10;

export type TabMode = "auto" | "new" | "session" | "incognito" | "restore";

export interface TabInit {
  id?: string;
  cwd: string;
  sessionPath?: string;
  incognito?: boolean;
  draft?: Partial<TabDraft>;
  scrollTop?: number;
  right?: boolean;
  autoFollow?: boolean;
  mode?: TabMode;
}

export interface AttentionEvent {
  tabId: string;
  childId?: string;
  sessionPath?: string;
  cwd: string;
  title: string;
  dialog: Dialog;
}

export interface TabRuntimeDeps {
  deviceKey?: string;
  initialWorkspaces?: Workspace[];
  connect: (childId: string) => RpcTransport;
  host: HostApi;
  autoCompact?: ClientOptions["autoCompact"];
  safeguardLanguage?: ClientOptions["safeguardLanguage"];
  tabs?: DesktopTabs;
  tabWindow?: boolean;
  /** ADR 0077 §4.4: reports the active tab's activity and live counters; absent in a browser or the demo. */
  activity?: PluginActivityReporter;
  /** ADR 0084 §3: notifies the desktop shell when a background tab or unfocused window receives an interactive dialog. */
  onAttention?: (event: AttentionEvent) => void;
  onFinished?: (tab: TabSession) => void;
}
let tabSeq = 0;
const newTabId = () => `t${Date.now().toString(36)}-${++tabSeq}-${Math.random().toString(36).slice(2, 6)}`;

/** One tab's independent conversation, draft and view anchors (ADR 0066 §2.2). */
export class TabSession {
  readonly deviceKey?: string;
  readonly id: string;
  readonly incognito: boolean;
  readonly draft: DraftController;
  readonly client: SessionClient;
  /** The workspace the tab belongs to; for an incognito tab the host's temporary directory once it answers. */
  cwd: string;
  sessionPath?: string;
  scrollTop: number;
  autoFollow = true;
  rightOpen: boolean;
  lastActiveAt = Date.now();
  /** When the tab last became idle; the LRU sweep measures from here. */
  idleSince = Date.now();
  /** A background tab finished something or awaits attention since it was last looked at. */
  unseen = false;
  #wasStreaming = false;
  #started: boolean;
  #openedBlank: boolean;
  suspended = false;

  constructor(init: TabInit, deps: TabRuntimeDeps) {
    this.deviceKey = deps.deviceKey;
    this.id = init.id ?? newTabId();
    this.incognito = init.incognito === true;
    this.cwd = init.cwd;
    this.sessionPath = init.sessionPath;
    this.#started = Boolean(init.sessionPath);
    this.#openedBlank = !init.sessionPath && (init.mode === "new" || init.mode === "restore");
    this.scrollTop = init.scrollTop ?? 0;
    this.autoFollow = init.autoFollow ?? true;
    this.rightOpen = init.right ?? false;
    this.draft = new DraftController(init.draft);
    const options: ClientOptions = {
      draftFirst: true,
      rawLog: false,
      reportStreamErrors: !deps.deviceKey && !this.incognito && !!desktop?.report,
      ...(this.incognito ? { incognito: true } : {}),
      ...(deps.autoCompact ? { autoCompact: deps.autoCompact } : {}),
      ...(deps.safeguardLanguage ? { safeguardLanguage: deps.safeguardLanguage } : {}),
    };
    this.client = createClient(deps.connect, deps.host, options);
    // An explicit target settles before the client's own bootstrap could attach to the most recent child instead.
    if (!this.incognito) {
      if (init.mode === "session" && init.sessionPath) void this.client.actions.openSession(init.sessionPath, init.cwd);
      else if (init.mode === "new" && init.cwd) void this.client.actions.newSession(init.cwd);
      else if (init.mode === "restore" && init.sessionPath) void this.client.actions.openSession(init.sessionPath, init.cwd, false);
      else if (init.mode === "restore" && init.cwd) void this.client.actions.newSession(init.cwd);
    }
  }

  get state() {
    return this.client.getState();
  }

  /** Tracks a run that ended or a dialog awaiting confirmation while the tab was in the background. */
  noteActivity(active: boolean): void {
    const { run, dialogs, loading } = this.state;
    const finished = this.#wasStreaming && !run.streaming && !loading;
    if (run.streaming || !loading) this.#wasStreaming = run.streaming;
    if (active) this.unseen = false;
    else if (dialogs.length > 0 || finished) {
      this.unseen = true;
    }
  }
  /** Picks up a session path that omp only assigns after the first message, and the incognito temporary directory. */
  syncIdentity(): void {
    const state = this.state;
    if (state.activeCwd) this.cwd = state.activeCwd;
    if (state.sessionFile) this.sessionPath = state.sessionFile;
    if (state.turns.length) this.#started = true;
  }

  /** The host can report a reserved session path before the first message is sent. */
  retargetDraft(cwd: string, workspaces: readonly Workspace[]): boolean {
    const state = this.state;
    if (this.incognito || this.#started || state.turns.length || this.busy()) return false;
    const path = this.sessionPath;
    if (path && !this.#openedBlank && (state.loading || workspaces.some((ws) => ws.sessions.some((session) => session.path === path)))) return false;
    if (state.activeCwd !== cwd || state.connection === "closed") {
      this.#openedBlank = true;
      this.sessionPath = undefined;
      void this.client.actions.newSession(cwd);
    }
    return true;
  }
  busy(): boolean {
    const s = this.state;
    return (s.loading && s.turns.length > 0) || s.compacting || s.run.streaming || !!s.autoPreview || s.dialogs.length > 0 || s.queue.length > 0;
  }
  suspend(): void {
    if (this.incognito || this.suspended) return;
    this.suspended = true;
    this.client.suspend();
  }

  resume(): void {
    if (!this.suspended) return;
    this.suspended = false;
    void this.client.resume();
  }

  /** The transferable state a tear-off/merge carries. Never called for incognito tabs. */
  payload(): TabWindowPayload {
    return {
      ...(this.deviceKey ? { deviceKey: this.deviceKey } : {}),
      tabId: this.id,
      cwd: this.cwd,
      ...(this.sessionPath ? { sessionPath: this.sessionPath } : {}),
      ...(this.incognito ? { incognito: true } : {}),
      draft: this.draft.snapshot(),
      scrollTop: this.scrollTop,
      autoFollow: this.autoFollow,
      right: this.rightOpen,
    };
  }

  close(): void {
    this.client.close();
  }
}

/**
 * The window's tabs and the one shared host picture (ADR 0066 §2.1). The HostApi handed to every tab dedupes
 * `/api/children`, `/api/sessions` and `/api/account`, so N tabs still make one poll each.
 */
export class AppRuntime {
  readonly deviceKey?: string;
  sideOpen?: boolean;
  #foreground = true;
  #onFinished?: TabRuntimeDeps["onFinished"];
  readonly tabs: TabSession[] = [];
  activeId = "";
  readonly tabWindow: boolean;
  readonly host: HostApi;

  #connect: (childId: string) => RpcTransport;
  #rawHost: HostApi;
  #tabsApi?: DesktopTabs;
  #autoCompact?: ClientOptions["autoCompact"];
  #safeguardLanguage?: ClientOptions["safeguardLanguage"];
  #activity?: PluginActivityReporter;
  #onAttention?: TabRuntimeDeps["onAttention"];
  #listeners = new Set<() => void>();
  #version = 0;
  #closed: TabWindowPayload[] = [];
  #workspaces: Workspace[] = [];
  #children: ChildStatus[] = [];
  #suppressedUnseen = new Map<string, number>();
  #notifiedDialogs = new Map<string, Set<string>>();
  #account?: DeviceAccountSnapshot;
  #device = "";
  #workspacesLoaded = false;
  #childrenLoaded = false;
  #autoArchive?: ReturnType<typeof createAutoArchiver>;
  #autoArchiveRunning = false;
  #info?: { cwd: string; device?: string };
  #childrenAt = 0;
  #sessionsAt = 0;
  #accountAt = 0;
  #childrenCall?: Promise<ChildStatus[]>;
  #sessionsCall?: Promise<Workspace[]>;
  #accountCall?: Promise<DeviceAccountSnapshot | undefined>;
  #disposed = false;
  #reportTimer?: ReturnType<typeof setTimeout>;
  #unsubs = new Map<string, () => void>();
  /** Session paths being opened right now, so a double click cannot make two tabs. */
  #opening = new Set<string>();
  #timers: ReturnType<typeof setInterval>[] = [];
  #stopAccountWatch?: () => void;
  #stopTimingWatch?: () => void;
  readonly timings = new Map<string, ChildTiming>();
  #focused = typeof document === "undefined" ? true : document.hasFocus();
  #lastActiveCwd = "";
  #onFocus = () => {
    this.#focused = true;
    if (!this.#foreground) return;
    if (this.active) this.#markTabRead(this.active);
    this.touchActiveWorkspace();
  };
  #onBlur = () => { this.#focused = false; };

  constructor(deps: TabRuntimeDeps) {
    this.deviceKey = deps.deviceKey;
    this.#onFinished = deps.onFinished;
    this.#connect = deps.connect;
    this.#rawHost = deps.host;
    this.#tabsApi = deps.tabs;
    this.#autoCompact = deps.autoCompact;
    this.#safeguardLanguage = deps.safeguardLanguage;
    this.#activity = deps.activity;
    this.#onAttention = deps.onAttention;
    this.tabWindow = deps.tabWindow === true;
    if (!deps.deviceKey && !this.tabWindow && typeof deps.host.archiveSession === "function") this.#autoArchive = createAutoArchiver(deps.host);
    this.host = this.#makeHost();
    this.#stopAccountWatch = deps.host.watchAccount?.((account) => {
      this.#account = account ?? undefined;
      this.#accountAt = Date.now();
      this.bump();
    });
    this.#stopTimingWatch = deps.host.watchTiming?.((timing) => {
      this.timings.set(timing.id, timing);
      if (this.timings.size > 64) {
        const oldest = this.timings.keys().next().value;
        if (oldest !== undefined) this.timings.delete(oldest);
      }
    });
    if (typeof window !== "undefined") {
      window.addEventListener("focus", this.#onFocus);
      window.addEventListener("blur", this.#onBlur);
    }
    this.#timers.push(
      setInterval(() => void this.#refreshChildren().catch(() => {}), CHILD_POLL_MS),
      setInterval(() => void this.#refreshSessions().catch(() => {}), SESSION_POLL_MS),
      setInterval(() => void this.#refreshAccount().catch(() => {}), ACCOUNT_POLL_MS),
      setInterval(() => this.#sweep(), SWEEP_MS),
    );
    if (deps.initialWorkspaces) {
      this.#workspaces = deps.initialWorkspaces;
      this.#workspacesLoaded = true;
      this.#sessionsAt = Date.now();
      void this.#refreshChildren().catch(() => {});
    } else this.refresh();
    void this.#refreshAccount().catch(() => {});
  }

  /** Losing window focus and switching to a different device both leave running tasks alive. */
  setForeground(active: boolean): void {
    this.#foreground = active;
    this.#activity?.select(active ? this.activeId : "");
    if (active && this.active) this.activate(this.activeId);
  }

  snapshot() {
    return { tabs: this.tabs.map((tab) => tab.payload()), activeId: this.activeId, closed: this.#closed, sideOpen: this.sideOpen };
  }

  restore(snapshot: ReturnType<AppRuntime["snapshot"]>): void {
    this.sideOpen = snapshot.sideOpen;
    this.#closed = snapshot.closed;
    for (const payload of snapshot.tabs) this.receive(payload);
    this.activate(snapshot.activeId);
  }

  get version(): number {
    return this.#version;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  get workspaces(): readonly Workspace[] {
    return this.#workspaces;
  }

  get children(): readonly ChildStatus[] {
    return this.#children;
  }

  get workspacesLoaded(): boolean {
    return this.#workspacesLoaded;
  }

  get active(): TabSession | undefined {
    return this.tabs.find((tab) => tab.id === this.activeId);
  }

  get hasTabs(): boolean {
    return this.tabs.length > 0;
  }

  /** Starts the window: the tab it was torn off with, or the usual "most recent conversation" first tab. */
  start(initial?: TabWindowPayload): void {
    if (initial) {
      if (initial.deviceKey !== this.deviceKey) throw new Error("wrong_device");
      this.create({
        id: initial.tabId,
        cwd: initial.cwd,
        sessionPath: initial.sessionPath,
        incognito: initial.incognito,
        draft: initial.draft,
        scrollTop: initial.scrollTop,
        right: initial.right,
        autoFollow: initial.autoFollow,
        mode: initial.incognito ? "incognito" : "restore",
      });
    } else {
      this.create({ cwd: "", mode: "auto" });
    }
    this.report();
  }

  create(init: TabInit): TabSession {
    if (this.deviceKey && init.incognito) throw new Error("desktop_only");
    // One conversation, one tab (ADR 0066 §3.3): a second open of the same file activates the tab that has it instead.
    if (init.sessionPath && !init.incognito) {
      const open = this.tabs.find((tab) => tab.sessionPath === init.sessionPath);
      if (open) {
        this.activate(open.id);
        return open;
      }
    }
    const tab = new TabSession(init, {
      deviceKey: this.deviceKey,
      connect: this.#connect,
      host: this.host,
      autoCompact: this.#autoCompact,
      safeguardLanguage: this.#safeguardLanguage,
      tabWindow: this.tabWindow,
    });
    this.tabs.push(tab);
    this.#watchTab(tab);
    this.#activity?.attach(tab.id, tab.client, tab.incognito);
    this.activate(tab.id);
    this.bump();
    this.report();
    return tab;
  }

  activate(id: string): void {
    const tab = this.tabs.find((row) => row.id === id);
    if (!tab) return;
    const prev = this.active;
    this.activeId = id;
    if (prev && prev.id !== id && prev.state.dialogs.length > 0) prev.unseen = true;
    tab.lastActiveAt = Date.now();
    this.#markTabRead(tab);
    tab.resume();
    this.touchActiveWorkspace();
    this.#activity?.select(id);
    this.bump();
    this.report();
  }

  /** A new blank conversation in `cwd` (the active tab's workspace when the caller does not name one). */
  newTab(cwd?: string): TabSession | undefined {
    const active = this.active;
    const target = cwd || (active && !active.incognito ? active.cwd : "") || this.#workspaces[0]?.cwd;
    if (!target) return undefined;
    return this.create({ cwd: target, mode: "new" });
  }

  /** Workspace selection can retarget a draft, but never a saved, started or incognito conversation. */
  openWorkspace(cwd: string): TabSession {
    const tab = this.active;
    if (tab?.retargetDraft(cwd, this.#workspaces)) return tab;
    return this.create({ cwd, mode: "new" });
  }

  async addWorkspaceTab(cwd: string, home?: HomeChoice): Promise<TabSession | undefined> {
    const added = await this.#rawHost.addWorkspace(cwd, home);
    await this.refreshSessions();
    if (!this.#disposed) return this.openWorkspace(added.cwd);
  }

  /** The sidebar's incognito entry: the host runs it in the system temporary directory and never writes a session file. */
  openIncognito(): TabSession {
    return this.create({ cwd: "", incognito: true, mode: "incognito" });
  }

  /**
   * Sidebar conversation click (ADR 0066 §3.3): focus the tab already showing it in this window, then ask the other
   * windows (the main process), and only then open a new tab here.
   */
  async openSession(sessionPath: string, cwd: string): Promise<void> {
    const own = this.tabs.find((tab) => tab.sessionPath === sessionPath);
    if (own) {
      this.activate(own.id);
      return;
    }
    // Two clicks on the same row must not open two tabs while the other windows are still being asked.
    if (this.#opening.has(sessionPath)) return;
    this.#opening.add(sessionPath);
    try {
      if (this.#tabsApi && await this.#tabsApi.findSession(sessionPath, this.deviceKey).catch(() => false)) return;
      if (this.#disposed) return;
      this.create({ cwd, sessionPath, mode: "session" });
    } finally {
      this.#opening.delete(sessionPath);
    }
  }

  /** A tab received from another window (ADR 0066 §5.1). */
  receive(payload: TabWindowPayload, index?: number): void {
    if (payload.deviceKey !== this.deviceKey || (payload.incognito && this.deviceKey)) throw new Error("wrong_device");
    const existing = this.tabs.find((tab) => tab.id === payload.tabId);
    if (existing) {
      this.activate(existing.id);
      return;
    }
    // The destination may already show this conversation: one conversation never gets a second tab, even from a merge.
    const same = payload.sessionPath && !payload.incognito ? this.tabs.find((tab) => tab.sessionPath === payload.sessionPath) : undefined;
    if (same) {
      this.activate(same.id);
      return;
    }
    const tab = new TabSession(
      {
        id: payload.tabId,
        cwd: payload.cwd,
        sessionPath: payload.sessionPath,
        incognito: payload.incognito,
        draft: payload.draft,
        scrollTop: payload.scrollTop,
        autoFollow: payload.autoFollow,
        right: payload.right,
        mode: payload.incognito ? "incognito" : "restore",
      },
      {
        deviceKey: this.deviceKey,
        connect: this.#connect,
        host: this.host,
        autoCompact: this.#autoCompact,
        safeguardLanguage: this.#safeguardLanguage,
        tabWindow: this.tabWindow,
      },
    );
    const at = index === undefined ? this.tabs.length : Math.min(Math.max(index, 0), this.tabs.length);
    this.tabs.splice(at, 0, tab);
    this.#watchTab(tab);
    this.#activity?.attach(tab.id, tab.client, tab.incognito);
    this.activate(tab.id);
    this.bump();
    this.report();
  }

  /** Reorders tabs after an in-window drag (ADR 0066 §5.1). */
  moveTab(id: string, index: number): void {
    const current = this.tabs.findIndex((tab) => tab.id === id);
    if (current < 0) return;
    const [tab] = this.tabs.splice(current, 1);
    if (!tab) return;
    const at = Math.min(Math.max(index, 0), this.tabs.length);
    this.tabs.splice(at, 0, tab);
    this.bump();
    this.report();
  }

  /** Removes a tab without putting it on the reopen stack (it is moving to another window). */
  detachTab(id: string): TabWindowPayload | undefined {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return undefined;
    const [tab] = this.tabs.splice(index, 1);
    if (!tab) return undefined;
    const payload = tab.incognito ? undefined : tab.payload();
    this.#drop(tab);
    if (this.activeId === id) this.#chooseNeighbor(index);
    this.bump();
    this.report();
    this.#settleEmptyWindow(tab);
    return payload;
  }

  closeTab(id: string, remember = true): void {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    const [tab] = this.tabs.splice(index, 1);
    if (!tab) return;
    if (!tab.incognito && remember) this.#pushClosed(tab.payload());
    this.#drop(tab);
    if (this.activeId === id) this.#chooseNeighbor(index);
    this.bump();
    this.report();
    this.#settleEmptyWindow(tab);
  }

  /** Closes every other tab (the tab context menu, ADR 0069 §4). */
  closeOtherTabs(id: string): void {
    for (const tab of [...this.tabs]) if (tab.id !== id) this.closeTab(tab.id);
  }

  /** Closes every tab to the right of this one. */
  closeRightTabs(id: string): void {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    for (const tab of this.tabs.slice(index + 1)) this.closeTab(tab.id);
  }

  /** Reopens the most recently closed non-incognito tab (Ctrl/Cmd+Shift+T). */
  restoreClosed(): boolean {
    const tab = this.#closed.pop();
    if (!tab) return false;
    this.create({
      id: tab.tabId,
      cwd: tab.cwd,
      sessionPath: tab.sessionPath,
      draft: tab.draft,
      scrollTop: tab.scrollTop,
      autoFollow: tab.autoFollow,
      right: tab.right,
      mode: tab.sessionPath ? "session" : "restore",
    });
    return true;
  }

  /** Tabs whose session file is gone (archived to the trash): close without offering them on the reopen stack. */
  closeSessionTabs(sessionPath: string): void {
    for (const tab of [...this.tabs]) if (tab.sessionPath === sessionPath) this.closeTab(tab.id, false);
  }

  /** Opens an unopened conversation in a torn-off window without first making a tab here (the sidebar menu). */
  async openInWindow(sessionPath: string, cwd: string): Promise<boolean> {
    const own = this.tabs.find((tab) => tab.sessionPath === sessionPath);
    if (own) {
      this.activate(own.id);
      return true;
    }
    if (!this.#tabsApi) return false;
    if (await this.#tabsApi.findSession(sessionPath, this.deviceKey).catch(() => false)) return true;
    return this.#tabsApi.tearOff({ tabId: newTabId(), cwd, sessionPath, deviceKey: this.deviceKey }).catch(() => false);
  }

  /** ADR 0074 `session:control`: select a known tab/child, or put text in the selected tab's draft. Never sends. */
  sessionCommand(command: SessionControlCommand): void {
    if (command.kind === "fill") {
      if (typeof command.text === "string") this.active?.draft.set("text", command.text);
      return;
    }
    if (command.kind !== "select") return;
    const target = command.target;
    const known = target.sessionPath
      ? this.tabs.find((tab) => tab.sessionPath === target.sessionPath)
      : target.childId
        ? this.tabs.find((tab) => tab.state.childId === target.childId)
        : target.cwd
          ? this.tabs.find((tab) => tab.cwd === target.cwd || tab.state.activeCwd === target.cwd)
          : undefined;
    if (known) {
      this.activate(known.id);
      return;
    }
    // A notification target may name a child that is not open in this window yet.
    const child = target.childId ? this.children.find((row) => row.id === target.childId) : undefined;
    const sessionPath = target.sessionPath ?? child?.sessionPath;
    const cwd = target.cwd ?? child?.cwd;
    if (sessionPath && cwd) void this.openSession(sessionPath, cwd);
  }

  /** Refreshes the shared workspace/child/account picture now (after a pin, remove, restore or trash). */
  refresh(): void {
    void this.#refreshSessions().catch(() => {});
    void this.#refreshChildren().catch(() => {});
  }

  /** An import may have landed after an in-flight sidebar poll began. Fetch again after that poll. */
  async refreshSessions(): Promise<void> {
    await this.#sessionsCall?.catch(() => {});
    if (!this.#disposed) await this.#refreshSessions().catch(() => {});
  }

  /** Whether any tab (this window) already shows this archived/open session. */
  openPaths(): string[] {
    return this.tabs.flatMap((tab) => (tab.sessionPath ? [tab.sessionPath] : []));
  }

  /** The focusable workspace of the active tab, for `POST /api/workspace/active` (desktop only, never incognito). */
  touchActiveWorkspace(): void {
    if (!this.#focused || !this.#foreground) return;
    const tab = this.active;
    if (tab?.incognito) return;
    const cwd = tab?.state.activeCwd || tab?.cwd || this.#workspaces[0]?.cwd;
    if (!cwd || cwd === this.#lastActiveCwd) return;
    this.#lastActiveCwd = cwd;
    void this.#rawHost.setActiveWorkspace?.(cwd).catch(() => {});
  }

  /** The SharedArray-free snapshot the sidebar renders; `providerQuotas` travels with the account. */
  get account(): DeviceAccountSnapshot | undefined {
    return this.#account;
  }

  dispose(): void {
    this.#disposed = true;
    for (const timer of this.#timers) clearInterval(timer);
    clearTimeout(this.#reportTimer);
    this.#stopAccountWatch?.();
    this.#stopTimingWatch?.();
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", this.#onFocus);
      window.removeEventListener("blur", this.#onBlur);
    }
    for (const tab of this.tabs) this.#drop(tab);
    this.tabs.length = 0;
    this.#activity?.dispose();
    this.#listeners.clear();
  }

  bump(): void {
    this.#version++;
    for (const listener of this.#listeners) listener();
  }

  /** Sends the tab identity list to the main process for cross-window dedupe (ADR 0066 §3.3). */
  report(): void {
    if (!this.#tabsApi) return;
    if (this.#reportTimer) clearTimeout(this.#reportTimer);
    this.#reportTimer = setTimeout(() => {
      this.#reportTimer = undefined;
      this.#tabsApi?.report({
        tabs: this.tabs.map((tab) => ({
          ...(this.deviceKey ? { deviceKey: this.deviceKey } : {}),
          tabId: tab.id,
          cwd: tab.cwd,
          ...(tab.sessionPath ? { sessionPath: tab.sessionPath } : {}),
          ...(tab.incognito ? { incognito: true } : {}),
          ...(tab.state.title ? { title: tab.state.title } : {}),
        })),
        activeId: this.activeId,
      });
    }, 40);
  }

  /** A torn-off window ends with its last tab; the main window keeps a fresh conversation so it is never a dead shell. */
  #settleEmptyWindow(tab: TabSession): void {
    if (this.tabs.length > 0) return;
    if (this.tabWindow) {
      this.#tabsApi?.closeSelf();
      return;
    }
    const cwd = tab.incognito ? this.#workspaces[0]?.cwd : tab.cwd || this.#workspaces[0]?.cwd;
    this.create(cwd ? { cwd, mode: "new" } : { cwd: "", mode: "auto" });
  }

  #drop(tab: TabSession): void {
    this.#unsubs.get(tab.id)?.();
    this.#unsubs.delete(tab.id);
    this.#notifiedDialogs.delete(tab.id);
    if (tab.state.childId) this.#suppressedUnseen.delete(tab.state.childId);
    if (tab.sessionPath) this.#suppressedUnseen.delete(tab.sessionPath);
    this.#activity?.detach(tab.id);
    tab.close();
  }

  #chooseNeighbor(index: number): void {
    const next = this.tabs[index] ?? this.tabs[index - 1];
    this.activeId = next?.id ?? "";
    if (next) {
      next.lastActiveAt = Date.now();
      this.#markTabRead(next);
    }
    this.#activity?.select(this.activeId);
  }

  #pushClosed(payload: TabWindowPayload): void {
    // A brand-new tab with nothing in it is not worth a reopen entry; one with a draft is.
    if (!payload.sessionPath && !payload.draft?.text && !payload.draft?.images.length && !payload.draft?.refs.length) return;
    this.#closed.push(payload);
    if (this.#closed.length > CLOSED_STACK) this.#closed.splice(0, this.#closed.length - CLOSED_STACK);
  }

  #markTabRead(tab: TabSession): void {
    const hadTabUnseen = tab.unseen;
    tab.unseen = false;
    const childId = tab.state.childId;
    const sessionPath = tab.sessionPath || tab.state.sessionFile;
    let changed = false;
    this.#children = this.#children.map((child) => {
      const matches = (childId && child.id === childId) || (sessionPath && child.sessionPath === sessionPath);
      if (!matches) return child;
      this.#suppressedUnseen.set(child.id, child.updatedAt);
      if (child.sessionPath) this.#suppressedUnseen.set(child.sessionPath, child.updatedAt);
      if (!child.unseen) return child;
      changed = true;
      return { ...child, unseen: false };
    });
    if (childId && !this.#suppressedUnseen.has(childId)) this.#suppressedUnseen.set(childId, Date.now());
    if (sessionPath && !this.#suppressedUnseen.has(sessionPath)) this.#suppressedUnseen.set(sessionPath, Date.now());
    if (changed || hadTabUnseen) this.bump();
  }

  #applyUnseenSuppression(children: ChildStatus[]): ChildStatus[] {
    const active = this.active;
    const activeChildId = active?.state.childId;
    const activeSessionPath = active?.sessionPath || active?.state.sessionFile;
    const liveKeys = new Set<string>();
    for (const tab of this.tabs) {
      if (tab.state.childId) liveKeys.add(tab.state.childId);
      const path = tab.sessionPath || tab.state.sessionFile;
      if (path) liveKeys.add(path);
    }
    const result = children.map((child) => {
      liveKeys.add(child.id);
      if (child.sessionPath) liveKeys.add(child.sessionPath);
      const isActiveTab = Boolean(
        this.#foreground && this.#focused &&
          active &&
          ((activeChildId && child.id === activeChildId) || (activeSessionPath && child.sessionPath === activeSessionPath)),
      );
      if (isActiveTab) {
        this.#suppressedUnseen.set(child.id, child.updatedAt);
        if (child.sessionPath) this.#suppressedUnseen.set(child.sessionPath, child.updatedAt);
        return child.unseen ? { ...child, unseen: false } : child;
      }
      if (!child.unseen) {
        this.#suppressedUnseen.delete(child.id);
        if (child.sessionPath) this.#suppressedUnseen.delete(child.sessionPath);
        return child;
      }
      const suppressedAt = this.#suppressedUnseen.get(child.id) ?? (child.sessionPath ? this.#suppressedUnseen.get(child.sessionPath) : undefined);
      if (suppressedAt !== undefined && child.updatedAt <= suppressedAt && child.ring === "idle") {
        return { ...child, unseen: false };
      }
      if (suppressedAt !== undefined && child.updatedAt > suppressedAt) {
        this.#suppressedUnseen.delete(child.id);
        if (child.sessionPath) this.#suppressedUnseen.delete(child.sessionPath);
      }
      return child;
    });
    for (const key of this.#suppressedUnseen.keys()) {
      if (!liveKeys.has(key)) this.#suppressedUnseen.delete(key);
    }
    return result;
  }

  #watchTab(tab: TabSession): void {
    let previous = tab.state;
    this.#unsubs.set(tab.id, tab.client.subscribe(() => {
      const prior = previous;
      previous = tab.state;
      this.#tabChanged(tab, prior);
    }));
  }

  #tabChanged(tab: TabSession, previous: ClientState): void {
    if (this.#disposed) return;
    const cwdBefore = tab.cwd;
    const pathBefore = tab.sessionPath;
    const unseenBefore = tab.unseen;
    const state = tab.state;
    tab.syncIdentity();
    if (!tab.busy()) tab.idleSince = tab.idleSince || Date.now();
    else tab.idleSince = 0;
    const isActive = this.#foreground && tab.id === this.activeId;
    tab.noteActivity(isActive);
    const windowActive = typeof document === "undefined" ? true : document.visibilityState === "visible" && document.hasFocus();
    if ((!isActive || !windowActive) && previous.run.streaming && !state.run.streaming && !state.loading && state.connection === "ready") this.#onFinished?.(tab);
    let seen = this.#notifiedDialogs.get(tab.id);
    const openIds = new Set(tab.state.dialogs.map((d) => d.id));
    if (seen) {
      for (const id of seen) if (!openIds.has(id)) seen.delete(id);
      if (seen.size === 0 && openIds.size === 0) this.#notifiedDialogs.delete(tab.id);
    }
    for (const dialog of tab.state.dialogs) {
      if (seen?.has(dialog.id)) continue;
      if (!seen) {
        seen = new Set();
        this.#notifiedDialogs.set(tab.id, seen);
      }
      seen.add(dialog.id);
      if (!windowActive || !isActive) {
        if (!isActive) tab.unseen = true;
        this.#onAttention?.({
          tabId: tab.id,
          childId: tab.state.childId,
          sessionPath: tab.sessionPath,
          cwd: tab.cwd,
          title: tab.state.title,
          dialog,
        });
      }
    }
    if (isActive && this.#focused) this.#markTabRead(tab);
    if (isActive) this.touchActiveWorkspace();
    const identityChanged = pathBefore !== tab.sessionPath || cwdBefore !== tab.cwd;
    if (identityChanged || previous.title !== state.title) this.report();
    if (identityChanged || unseenBefore !== tab.unseen || previous.run !== state.run || previous.thinking.resolved !== state.thinking.resolved || previous.desktopAuto !== state.desktopAuto) {
      this.bump();
    }
  }
  /** ADR 0066 §2.2: idle background tabs give their child back; incognito tabs never do. */
  #sweep(): void {
    if (this.#disposed) return;
    const now = Date.now();
    const candidates = this.tabs
      .filter((tab) => tab.id !== this.activeId && !tab.incognito && !tab.suspended && tab.sessionPath && tab.state.connection === "ready")
      .map((tab) => {
        if (!tab.busy()) tab.idleSince = tab.idleSince || now;
        else tab.idleSince = 0;
        return tab;
      })
      .filter((tab) => tab.idleSince > 0)
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    let released = 0;
    for (const tab of candidates) {
      const idleFor = tab.idleSince ? now - tab.idleSince : 0;
      const overQuota = this.#children.length - released >= CHILD_SOFT_LIMIT;
      if (idleFor < (overQuota ? PRESSURE_IDLE_MS : IDLE_RELEASE_MS)) continue;
      tab.suspend();
      // An incognito or running tab keeps its child; the tab itself is still usable when the user comes back.
      released++;
      this.bump();
    }
  }

  #makeHost(): HostApi {
    return {
      ...this.#rawHost,
      info: () => this.#infoCall(),
      children: () => this.#childrenCallNow(),
      sessions: () => this.#sessionsCallNow(),
      account: (refresh) => refresh ? this.#refreshAccount(true) : this.#accountCallNow(),
    };
  }

  async #infoCall(): Promise<{ cwd: string; device?: string }> {
    if (this.#info) return this.#info;
    const info = await this.#rawHost.info();
    this.#info = info;
    this.#device = info.device ?? this.#device;
    return info;
  }

  #childrenCallNow(): Promise<ChildStatus[]> {
    if (Date.now() - this.#childrenAt < CHILDREN_TTL_MS) return Promise.resolve(this.#children);
    return this.#refreshChildren();
  }

  #sessionsCallNow(): Promise<Workspace[]> {
    if (Date.now() - this.#sessionsAt < SESSIONS_TTL_MS) return Promise.resolve(this.#workspaces);
    return this.#refreshSessions();
  }

  #accountCallNow(): Promise<DeviceAccountSnapshot | undefined> {
    if (Date.now() - this.#accountAt < ACCOUNT_POLL_MS) return Promise.resolve(this.#account);
    return this.#refreshAccount();
  }

  #refreshChildren(): Promise<ChildStatus[]> {
    if (this.#childrenCall) return this.#childrenCall;
    const call = this.#rawHost.children().then(
      (rawChildren) => {
        this.#childrenCall = undefined;
        this.#childrenAt = Date.now();
        if (this.#disposed) return rawChildren;
        const children = this.#applyUnseenSuppression(rawChildren);
        if (!sameChildren(this.#children, children)) {
          this.#children = children;
          this.bump();
        }
        if (!this.#childrenLoaded) {
          this.#childrenLoaded = true;
          if (!this.#sessionsCall) void this.#sweepAutoArchive();
        }
        return children;
      },
      (error) => {
        this.#childrenCall = undefined;
        if (this.#children.length) return this.#children;
        throw error;
      },
    );
    this.#childrenCall = call;
    return call;
  }

  #refreshSessions(): Promise<Workspace[]> {
    if (this.#sessionsCall) return this.#sessionsCall;
    const call = this.#rawHost.sessions().then(
      (workspaces) => {
        this.#sessionsCall = undefined;
        this.#sessionsAt = Date.now();
        if (this.#disposed) return workspaces;
        const next = JSON.stringify(workspaces);
        const previous = JSON.stringify(this.#workspaces);
        this.#workspaces = workspaces;
        if (!this.#workspacesLoaded || next !== previous) {
          this.#workspacesLoaded = true;
          this.bump();
        }
        if (!this.#lastActiveCwd && workspaces.length > 0) this.touchActiveWorkspace();
        void this.#sweepAutoArchive();
        return workspaces;
      },
      (error) => {
        this.#sessionsCall = undefined;
        if (this.#workspacesLoaded) return this.#workspaces;
        throw error;
      },
    );
    this.#sessionsCall = call;
    return call;
  }

  async #sweepAutoArchive(): Promise<void> {
    if (!this.#autoArchive || this.#disposed || !this.#childrenLoaded || !this.#workspacesLoaded || this.#autoArchiveRunning) return;
    this.#autoArchiveRunning = true;
    try {
      const archived = await this.#autoArchive({
        workspaces: this.#workspaces,
        openPaths: this.openPaths(),
        children: this.#children,
        skipPaths: this.#opening,
      }, (path) => !this.#disposed && !this.#opening.has(path)
        && !this.tabs.some((tab) => tab.sessionPath === path)
        && !this.#children.some((child) => child.sessionPath === path));
      // Keep the guard through this refresh so its own snapshot cannot start another sweep.
      if (archived > 0) await this.refreshSessions();
    } finally {
      this.#autoArchiveRunning = false;
    }
  }

  #refreshAccount(force = false): Promise<DeviceAccountSnapshot | undefined> {
    if (!this.#rawHost.account) return Promise.resolve(this.#account);
    if (this.#accountCall) return this.#accountCall;
    const call = this.#rawHost.account(force).then(
      (account) => {
        this.#accountCall = undefined;
        this.#accountAt = Date.now();
        if (this.#disposed) return account;
        this.#account = account;
        this.bump();
        return account;
      },
      (error) => {
        this.#accountCall = undefined;
        if (this.#account) return this.#account;
        throw error;
      },
    );
    this.#accountCall = call;
    return call;
  }
}

function sameChildren(a: readonly ChildStatus[], b: readonly ChildStatus[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((left, i) => {
    const right = b[i]!;
    return left.id === right.id
      && left.updatedAt === right.updatedAt
      && left.ring === right.ring
      && left.level === right.level
      && left.unseen === right.unseen
      && left.title === right.title
      && left.sessionPath === right.sessionPath
      && left.cwd === right.cwd
      && left.incognito === right.incognito
      && left.controller?.name === right.controller?.name
      && left.controller?.mine === right.controller?.mine;
  });
}
