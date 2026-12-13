// The desktop's multi-tab window (ADR 0066). It owns the window chrome that is shared by every tab (sidebar, title bar,
// tab strip, settings, archive) and one ClientProvider per tab. The PWA never imports this module: main.tsx loads it only
// when `window.cgsDesktop` is present, so the web product keeps its single-conversation structure.
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ClientOptions } from "../../core/client";
import type { HomeChoice, HostApi, RpcTransport } from "../../core/types";
import type { SettingsApi } from "../../core/settings";
import { getEffectiveLocaleTag, getLocale, subscribeEffectiveLocale, t as translate, useT } from "../../i18n";
import { ArchivePanel } from "../../desktop/ArchivePanel";
import { DeviceGroups } from "../../desktop/device-groups";
import { Devices, DeviceGate, deviceLabel } from "../../desktop/DeviceMenu";
import { LinkProvider } from "../link-context";
import { archiveErrorText, createArchiveApi } from "../../desktop/archive";
import { clearAutoArchiveExemption, exemptFromAutoArchive } from "../../desktop/auto-archive";
import { resolveSafeguardLanguage, subscribeSafeguardLanguage } from "../../desktop/safeguard-language";
import { TrashSessionDialog, type TrashSessionRequest } from "../../desktop/TrashDialog";
import { ClientProvider, useClientState } from "../client-context";
import { desktop } from "../desktop";
import { cx, plainTitle } from "../format";
import { ImageLightbox } from "../ImageLightbox";
import { tabRing } from "../ring";
import { Sidebar, type SidebarTabs } from "../Sidebar";
import { Toast } from "../Toast";
import { isMobile } from "../viewport";
import { WorkspaceDialog } from "../WorkspaceDialog";
import { PluginsPanel } from "../../desktop/settings/PluginsPanel";
import { pluginText } from "../../desktop/plugins-i18n";
import { TabDraftContext } from "./draft";
import { TabBar, tabInsertIndex } from "./TabBar";
import { ConversationView, INITIAL_VIEW_UI, type ViewUi } from "./ConversationView";
import { AppRuntime, type TabSession } from "./runtime";
import "./tabs.css";

const SettingsPage = lazy(() => import("../../desktop/settings/SettingsPage").then((m) => ({ default: m.SettingsPage })));
const DesktopEffects = lazy(() => import("../../desktop/effects"));
const createPluginActivity = import.meta.env.MODE === "desktop"
  ? (await import("../../desktop/plugin-activity")).createPluginActivity
  : undefined;

export interface TabsAppProps {
  connect: (childId: string) => RpcTransport;
  host: HostApi;
  autoCompact?: ClientOptions["autoCompact"];
  profileUrl?: string;
  settingsApi?: SettingsApi;
}

/**
 * The window shell: boots the runtime with the payload a torn-off window was created for (or the usual first tab),
 * wires the main process's tab events, and renders every tab at once. Only the active panel is visible; the others stay
 * mounted so their drafts, scroll anchors and dock/right-bar state survive a switch (ADR 0066 §2.2).
 */
export function TabsApp({ connect, host, autoCompact, profileUrl, settingsApi }: TabsAppProps) {
  // ADR 0077 §4.4: the plugin host gets the active tab's activity only. The bridge is optional (browser, demo), and the
  // capability check inside the factory is what keeps a web renderer from ever injecting plugin events.
  const plugins = import.meta.env.MODE === "desktop" ? desktop?.plugins : undefined;
  const activity = useMemo(() => createPluginActivity?.({
    mode: "desktop",
    bridge: plugins,
  }), []);
  const groups = useMemo(() => new DeviceGroups({
    connect,
    host,
    autoCompact,
    safeguardLanguage: { get: resolveSafeguardLanguage, subscribe: subscribeSafeguardLanguage },
    tabs: desktop?.tabs,
    tabWindow: desktop?.tabWindow,
    activity,
    onAttention: (event) => {
      const fallbackTitle = plainTitle(event.title) || translate("sg.notify.title");
      const title = ("title" in event.dialog && event.dialog.title) ? event.dialog.title : fallbackTitle;
      const body = "message" in event.dialog && event.dialog.message ? event.dialog.message : fallbackTitle;
      desktop?.shell?.notifyAttention?.({
        tabId: event.tabId,
        childId: event.childId,
        sessionPath: event.sessionPath,
        cwd: event.cwd,
        title,
        body,
      });
    },
  }, autoCompact ? desktop?.host : undefined, desktop?.shell), [connect, host, autoCompact, activity]);
  useSyncExternalStore(groups.subscribe, () => groups.version);
  const runtime = groups.runtime;
  useSyncExternalStore(runtime.subscribe, () => runtime.version);
  const [booted, setBooted] = useState(false);
  const [previewScreenX, setPreviewScreenX] = useState<number>();

  useEffect(() => {
    const api = desktop?.tabs;
    const offs: (() => void)[] = [];
    if (api) {
      offs.push(api.onActivate((tabId) => groups.activate(tabId)));
      offs.push(api.onReceive((message) => {
        setPreviewScreenX(undefined);
        const index = message.screenX === undefined || groups.runtime.deviceKey !== message.payload.deviceKey ? undefined : tabInsertIndex(message.screenX, groups.runtime.tabs.length);
        groups.receive(message.payload, index);
      }));
      offs.push(api.onPreview((preview) => setPreviewScreenX(preview?.screenX)));
    }
    // ADR 0074 `session:control`: the plugin host only delivers this to the focused desktop main window. Selection
    // reuses a known tab (or the notification's open-session path); fill only edits the selected tab's draft, never sends.
    if (typeof plugins?.onSessionCommand === "function") {
      offs.push(plugins.onSessionCommand((command) => { if (!groups.active) groups.local.sessionCommand(command); }));
    }
    if (typeof plugins?.onSessionsChanged === "function") {
      offs.push(plugins.onSessionsChanged(() => { void groups.local.refreshSessions(); }));
    }
    if (plugins) {
      const syncLocale = () => plugins.setLocale(getEffectiveLocaleTag());
      syncLocale();
      offs.push(subscribeEffectiveLocale(syncLocale));
    }
    let live = true;
    void (async () => {
      const initial = api ? await api.initial().catch(() => undefined) : undefined;
      if (!live) return;
      groups.start(initial);
      setBooted(true);
    })();
    window.addEventListener("online", groups.resume);
    window.addEventListener("focus", groups.resume);
    return () => {
      live = false;
      window.removeEventListener("online", groups.resume);
      window.removeEventListener("focus", groups.resume);
      for (const off of offs) off();
      groups.dispose();
    };
  }, [groups, plugins]);

  const active = runtime.active;
  if (!booted) return null;
  const remote = groups.active;
  const state = remote?.link.getSnapshot();
  const chrome = active && (
    <ClientProvider key={runtime.deviceKey ?? "local"} client={active.client} readOnly={state?.phase === "readonly"} reconnecting={!!state && state.phase !== "ready" && state.phase !== "readonly"}>
      <TabbedChrome groups={groups} runtime={runtime} previewScreenX={previewScreenX} profileUrl={profileUrl} settingsApi={remote ? undefined : settingsApi} />
    </ClientProvider>
  );
  return <Devices.Provider value={groups}>
    {state && remote ? <LinkProvider link={{ mode: state.transport, fingerprint: state.emoji, address: state.transport === "p2p" ? state.peer : groups.directory?.origin,
      files: Boolean(runtime.host.workspace), deviceName: remote.device.name }}>{chrome}</LinkProvider> : chrome}
    <DeviceGate groups={groups} />
  </Devices.Provider>;
}

function TabbedChrome({ groups, runtime, previewScreenX, profileUrl, settingsApi }: {
  groups: DeviceGroups;
  runtime: AppRuntime;
  previewScreenX?: number;
  profileUrl?: string;
  settingsApi?: SettingsApi;
}) {
  const t = useT();
  const active = runtime.active;
  const empty = useClientState((s) => !s.autoPreview && s.turns.length === 0 && (!s.loading || !!active?.incognito));
  const noWorkspace = useClientState((s) => s.workspacesLoaded && s.workspaces.length === 0 && !s.activeCwd);
  const title = useClientState((s) => s.title);
  const remote = groups.active;
  const phase = remote?.link.getSnapshot().phase;
  const blocked = !!remote && phase !== "ready";
  const [side, setSide] = useState(() => runtime.sideOpen ?? !isMobile());
  useEffect(() => { runtime.sideOpen = side; }, [side, runtime]);
  const [uiByTab, setUiByTab] = useState<Record<string, ViewUi>>({});
  const [workspaceDialog, setWorkspaceDialog] = useState(false);
  const [homeChoice, setHomeChoice] = useState<string>();
  const [settings, setSettings] = useState(false);
  const [archive, setArchive] = useState(false);
  const [confirmIncognito, setConfirmIncognito] = useState<TabSession>();
  const [trashRequest, setTrashRequest] = useState<TrashSessionRequest>();
  const [busyArchive, setBusyArchive] = useState<{ sessionPath: string; cwd: string; tabId?: string }>();
  const archiveApi = useMemo(() => createArchiveApi(runtime.host, runtime.deviceKey ? null : undefined), [runtime]);

  const patchUi = useCallback((tabId: string, patch: Partial<ViewUi>) => {
    setUiByTab((all) => ({ ...all, [tabId]: { ...(all[tabId] ?? INITIAL_VIEW_UI), ...patch } }));
    const tab = runtime.tabs.find((row) => row.id === tabId);
    if (tab && patch.right !== undefined) tab.rightOpen = patch.right;
  }, [runtime]);

  const uiOf = (tab: TabSession): ViewUi => uiByTab[tab.id] ?? { ...INITIAL_VIEW_UI, right: tab.rightOpen };

  const forgetUi = useCallback((tabId: string) => {
    setUiByTab((all) => {
      if (!(tabId in all)) return all;
      const next = { ...all };
      delete next[tabId];
      return next;
    });
  }, []);

  const requestClose = useCallback((tab: TabSession) => {
    // ADR 0066 §4.3: an incognito conversation has no file to reopen, so it is destroyed with its tab.
    if (tab.incognito && tab.busy()) {
      setConfirmIncognito(tab);
      return;
    }
    forgetUi(tab.id);
    runtime.closeTab(tab.id);
  }, [forgetUi, runtime]);

  const openArchive = useCallback(() => setArchive(true), []);
  const addWorkspace = useCallback(() => setWorkspaceDialog(true), []);

  const addWorkspaceTab = useCallback(async (cwd: string, home?: HomeChoice) => {
    try {
      const tab = await runtime.addWorkspaceTab(cwd, home);
      setHomeChoice(undefined);
      return tab?.draft;
    } catch (error) {
      if (error instanceof Error && error.message === "home_choice_required") {
        setHomeChoice(cwd);
      } else {
        active?.client.actions.notify(error instanceof Error ? error.message : String(error));
      }
    }
  }, [active, runtime]);

  const openSettings = useCallback(() => { if (!remote) setSettings(true); }, [remote]);

  const archiveNow = useCallback(async (sessionPath: string, cwd: string, tabId?: string) => {
    if (!archiveApi) return;
    try {
      await archiveApi.setArchived(sessionPath, true);
      if (!runtime.deviceKey) clearAutoArchiveExemption(sessionPath);
      if (tabId) {
        forgetUi(tabId);
        runtime.closeTab(tabId);
      }
      runtime.refresh();
    } catch (error) {
      // A running conversation asks first; everything else is a real failure (ADR 0069 §2.2).
      if (error instanceof Error && error.message === "session_busy") setBusyArchive({ sessionPath, cwd, tabId });
      else active?.client.actions.notify(archiveErrorText(t, error));
    }
  }, [archiveApi, active, forgetUi, runtime, t]);

  const archiveSession = useCallback((sessionPath: string, cwd: string) => void archiveNow(sessionPath, cwd), [archiveNow]);
  const archiveTab = useCallback((tab: TabSession) => {
    if (tab.sessionPath) void archiveNow(tab.sessionPath, tab.cwd, tab.id);
  }, [archiveNow]);

  // Window shortcuts (ADR 0066 §5.3): new/close/switch tabs and reopen the last closed one.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || groups.pending) return;
      const mod = event.ctrlKey || event.metaKey;
      if (!mod || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "," && !event.shiftKey) {
        event.preventDefault();
        if (!remote) setSettings((open) => !open);
        return;
      }
      if (blocked && key === "t") return;
      if (key === "t" && event.shiftKey) {
        event.preventDefault();
        if (!event.repeat) runtime.restoreClosed();
        return;
      }
      if (key === "t") {
        event.preventDefault();
        if (event.repeat) return;
        if (!runtime.newTab()) setWorkspaceDialog(true);
        return;
      }
      if (key === "w") {
        event.preventDefault();
        if (event.repeat) return;
        const tab = runtime.active;
        if (tab) requestClose(tab);
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        const list = runtime.tabs;
        if (list.length < 2) return;
        const current = Math.max(0, list.findIndex((tab) => tab.id === runtime.activeId));
        const delta = event.shiftKey ? -1 : 1;
        runtime.activate(list[(current + delta + list.length) % list.length]!.id);
        return;
      }
      if (/^[1-9]$/.test(event.key)) {
        event.preventDefault();
        const list = runtime.tabs;
        if (!list.length) return;
        const index = event.key === "9" ? list.length - 1 : Math.min(Number(event.key) - 1, list.length - 1);
        const tab = list[index];
        if (tab) runtime.activate(tab.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [requestClose, runtime, remote, groups, blocked]);

  if (!active) return null;
  const workspaces = runtime.workspaces;
  const cwd = active.incognito ? "" : active.state.activeCwd || active.cwd;
  const visibleCwd = workspaces.some((workspace) => workspace.cwd === cwd) ? cwd : "";
  const liveSessions = new Map<string, ReturnType<typeof tabRing>>();
  for (const tab of runtime.tabs) {
    if (tab.incognito) continue;
    const path = tab.state.sessionFile || tab.sessionPath;
    if (path) liveSessions.set(path, tabRing(tab, tab === active));
  }
  const account = runtime.account;
  const tabs: SidebarTabs = {
    remote: !!remote,
    workspaces,
    children: runtime.children,
    liveSessions,
    activeCwd: visibleCwd,
    sessionFile: visibleCwd ? active.state.sessionFile || active.sessionPath : undefined,
    title: visibleCwd ? title : "",
    account: account && "balance" in account ? account : undefined,
    providerQuotas: account?.providerQuotas,
    onNavigate: () => isMobile() && setSide(false),
    onNewTab: (cwd) => {
      if (!runtime.newTab(cwd)) setWorkspaceDialog(true);
    },
    onOpenWorkspace: (cwd) => runtime.openWorkspace(cwd),
    onOpenSession: (sessionPath, cwd) => void runtime.openSession(sessionPath, cwd),
    onAddWorkspace: addWorkspace,
    onIncognito: remote ? undefined : () => runtime.openIncognito(),
    onOpenArchive: remote && !archiveApi ? undefined : openArchive,
    onPinWorkspace: remote && !runtime.host.pinWorkspace ? undefined : (cwd, pinned) => {
      void active.client.actions.pinWorkspace(cwd, pinned).then(() => runtime.refresh());
    },
    onRemoveWorkspace: remote && !runtime.host.removeWorkspace ? undefined : (cwd) => {
      void active.client.actions.removeWorkspace(cwd).then(() => runtime.refresh());
    },
    onOpenWindow: (sessionPath, cwd) => void runtime.openInWindow(sessionPath, cwd),
    onArchiveSession: !blocked && archiveApi ? (sessionPath, cwd) => archiveSession(sessionPath, cwd) : undefined,
    onTrashSession: remote ? undefined : (sessionPath, cwd, title) => {
      if (archiveApi) setTrashRequest({ sessionPath, cwd, title, active: false });
    },
  };
  const overlayOpen = settings || archive || workspaceDialog || Boolean(homeChoice) || Boolean(confirmIncognito) || Boolean(busyArchive) || Boolean(trashRequest);

  return (
    <div id="app" className={cx(empty && "empty", !side && !noWorkspace && "side-hidden")}>
      <div className="app-workspace" inert={settings}>
        <Sidebar onAddWorkspace={addWorkspace} onNavigate={() => isMobile() && setSide(false)} onOpenSettings={openSettings} tabs={tabs} />
        <div className="side-scrim" onClick={() => setSide(false)} />
        <div id="stage">
          <TabBar
            runtime={runtime}
            previewScreenX={previewScreenX}
            firstRun={noWorkspace}
            onToggleSide={() => setSide((value) => !value)}
            onToggleRight={() => patchUi(active.id, { right: !uiOf(active).right })}
            onNewTab={() => {
              if (!runtime.newTab()) setWorkspaceDialog(true);
            }}
            onRequestClose={requestClose}
            onCloseOthers={(tab) => {
              for (const other of runtime.tabs) if (other.id !== tab.id) requestClose(other);
            }}
            onCloseRight={(tab) => {
              const index = runtime.tabs.findIndex((row) => row.id === tab.id);
              if (index < 0) return;
              for (const other of runtime.tabs.slice(index + 1)) requestClose(other);
            }}
            onArchiveTab={archiveApi && !blocked ? archiveTab : undefined}
          />
          <div id="body">
            {runtime.tabs.map((tab) => {
              const isActive = tab.id === runtime.activeId;
              return (
                <div className="tab-view" key={tab.id} data-active={isActive || undefined} inert={!isActive || undefined}>
                  <TabDraftContext.Provider value={tab.draft}>
                    <ClientProvider client={tab.client} readOnly={phase === "readonly"} reconnecting={blocked && phase !== "readonly"}>
                      <ConversationView
                        active={isActive}
                        dialogActive={isActive && !overlayOpen}
                        tab={tab}
                        ui={uiOf(tab)}
                        onClose={() => patchUi(tab.id, { right: false })}
                        onAddWorkspace={addWorkspaceTab}
                      />
                    </ClientProvider>
                  </TabDraftContext.Provider>
                </div>
              );
            })}
          </div>
        </div>
        {workspaceDialog && <WorkspaceDialog onClose={() => setWorkspaceDialog(false)} onAddWorkspace={(cwd) => void addWorkspaceTab(cwd)} />}
      </div>
      {homeChoice && (
        <div id="ws-dialog" onMouseDown={(event) => event.target === event.currentTarget && setHomeChoice(undefined)}>
          <div className="ws-card home-choice" role="alertdialog" aria-label={t("home.title")}>
            <div className="home-title">{t("home.title")}</div>
            <p className="home-body">{t("home.body", { dir: homeChoice })}</p>
            <div className="home-options">
              <button type="button" onClick={() => void addWorkspaceTab(homeChoice, "temp")}>
                <b>{t("home.temp")}</b>
                <small>{t("home.temp.d")}</small>
              </button>
              <button type="button" onClick={() => void addWorkspaceTab(homeChoice, "work")}>
                <b>{t("home.work")}</b>
                <small>{t("home.work.d")}</small>
              </button>
            </div>
            <div className="dlg-btns"><button type="button" onClick={() => setHomeChoice(undefined)}>{t("dialog.dismiss")}</button></div>
          </div>
        </div>
      )}
      {confirmIncognito && (
        <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setConfirmIncognito(undefined)}>
          <div className="ws-card" role="alertdialog" aria-label={t("tabs.incognito.close.title")}>
            <div className="home-title">{t("tabs.incognito.close.title")}</div>
            <p className="home-body">{t("tabs.incognito.close.body")}</p>
            <div className="dlg-btns">
              <button type="button" onClick={() => setConfirmIncognito(undefined)}>{t("common.cancel")}</button>
              <button
                type="button"
                className="danger"
                onClick={() => {
                  const tab = confirmIncognito;
                  setConfirmIncognito(undefined);
                  forgetUi(tab.id);
                  runtime.closeTab(tab.id);
                }}
              >
                {t("tabs.incognito.close.confirm")}
              </button>
            </div>
          </div>
        </div>
      )}
      {busyArchive && archiveApi && (
        <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setBusyArchive(undefined)}>
          <div className="ws-card" role="alertdialog" aria-label={t("tabs.archive.busy.title")}>
            <div className="home-title">{t("tabs.archive.busy.title")}</div>
            <p className="home-body">{t("tabs.archive.busy.body")}</p>
            <div className="dlg-btns">
              <button type="button" onClick={() => setBusyArchive(undefined)}>{t("common.cancel")}</button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  const pending = busyArchive;
                  setBusyArchive(undefined);
                  void archiveApi.setArchived(pending.sessionPath, true, true).then(() => {
                    if (!remote) clearAutoArchiveExemption(pending.sessionPath);
                    if (pending.tabId) {
                      forgetUi(pending.tabId);
                      runtime.closeTab(pending.tabId);
                    }
                    runtime.refresh();
                  }, (error) => active?.client.actions.notify(archiveErrorText(t, error)));
                }}
              >
                {t("tabs.archive.busy.confirm")}
              </button>
            </div>
          </div>
        </div>
      )}
      {settings && !remote && (
        <Suspense fallback={null}>
          <SettingsPage profileUrl={profileUrl} api={settingsApi} onClose={() => setSettings(false)}
            pluginPage={desktop?.plugins ? {
              api: desktop.plugins,
              text: pluginText[getLocale()],
              Panel: PluginsPanel,
            } : undefined} />
        </Suspense>
      )}
      {archive && (archiveApi ? (
        <ArchivePanel
          api={archiveApi}
          onClose={() => setArchive(false)}
          onOpenSession={(sessionPath, cwd) => {
            setArchive(false);
            void runtime.openSession(sessionPath, cwd);
          }}
          onSessionsChanged={(change) => {
            if (!remote && change.kind === "restore") exemptFromAutoArchive(change.sessionPath, Date.now());
            runtime.refresh();
            if (change.kind === "trash") runtime.closeSessionTabs(change.sessionPath);
          }}
          openPaths={runtime.openPaths()}
        />
      ) : (
        <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setArchive(false)}>
          <div className="ws-card" role="alertdialog" aria-label={t("tabs.archive.unavailable.title")}>
            <div className="home-title">{t("tabs.archive.unavailable.title")}</div>
            <p className="home-body">{t("tabs.archive.unavailable.body")}</p>
            <div className="dlg-btns"><button type="button" onClick={() => setArchive(false)}>{t("tabs.archive.close")}</button></div>
          </div>
        </div>
      ))}
      {trashRequest && archiveApi?.trash && (
        <TrashSessionDialog
          request={trashRequest}
          onCancel={() => setTrashRequest(undefined)}
          onConfirm={(sessionPath) => archiveApi.trash!(sessionPath).then(() => undefined)}
          onTrashed={(sessionPath) => {
            setTrashRequest(undefined);
            runtime.closeSessionTabs(sessionPath);
            runtime.refresh();
          }}
        />
      )}
      <Toast />
      {desktop === undefined && <ImageLightbox />}
      <Suspense fallback={null}>
        <DesktopEffects device={deviceLabel(groups)} onOpenTarget={(target) => groups.openTarget(target)} />
      </Suspense>
    </div>
  );
}
