import { t } from "../i18n";
import { plainTitle } from "../ui/format";
import { AppRuntime, type TabRuntimeDeps } from "../ui/tabs/runtime";
import type { DesktopHost, DesktopShell, ShellChildTarget, TabsReport, TabWindowPayload } from "./protocol";
import { deviceKey, remoteCapabilities, type DeviceDirectory, type RemoteDevice } from "./remote-devices";
import { createRemoteLink, type RemoteLink } from "./remote-link";

interface RemoteGroup {
  key: string;
  device: RemoteDevice;
  link: RemoteLink;
  unsubscribe: () => void;
  runtime?: AppRuntime;
  checking?: boolean;
  error?: string;
}

type Focus = { tabId?: string; target?: ShellChildTarget };

/** One window, one visible runtime. No host reference is ever retargeted in place. */
export class DeviceGroups {
  readonly local: AppRuntime;
  active?: RemoteGroup;
  pending?: RemoteGroup;
  directory?: DeviceDirectory;
  failed = false;
  loading = false;
  version = 0;
  #disposed = false;
  #listeners = new Set<() => void>();
  #remote = new Map<string, RemoteGroup>();
  #parked = new Map<string, ReturnType<AppRuntime["snapshot"]>>();
  #reports = new Map<string | undefined, TabsReport>();
  #incoming = new Map<string, TabWindowPayload[]>();
  #focus?: Focus;
  #refreshing?: Promise<void>;
  #idle?: ReturnType<typeof setInterval>;
  #tabs?: TabRuntimeDeps["tabs"];

  constructor(private deps: TabRuntimeDeps, private host?: DesktopHost, private shell?: DesktopShell,
    private dial = createRemoteLink) {
    const tabs = deps.tabs;
    if (tabs) this.#tabs = {
      ...tabs,
      report: (report) => {
        this.#reports.set(report.tabs[0]?.deviceKey, report);
        this.#publishTabs();
      },
    };
    this.local = new AppRuntime({ ...deps, tabs: this.#tabs });
  }

  get runtime() { return this.active?.runtime ?? this.local; }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  #notify() {
    this.version++;
    for (const listener of this.#listeners) listener();
  }

  #publishTabs() {
    this.deps.tabs?.report({ tabs: [...this.#reports.values()].flatMap((r) => r.tabs), activeId: this.runtime.activeId });
  }

  start(initial?: TabWindowPayload) {
    if (!initial?.deviceKey) this.local.start(initial);
    else this.receive(initial);
    if (!this.host) return;
    void this.refresh();
    this.#idle = setInterval(() => {
      for (const group of this.#remote.values()) {
        if (group === this.active || group === this.pending || !group.runtime) continue;
        if (group.runtime.tabs.some((tab) => tab.busy() || tab.state.loading || !tab.idleSince || Date.now() - tab.idleSince < 120_000)) continue;
        this.#parked.set(group.key, group.runtime.snapshot());
        this.#release(group);
      }
    }, 30_000);
  }

  readonly refresh = (): Promise<void> => {
    if (!this.host || this.#disposed) return Promise.resolve();
    if (this.#refreshing) return this.#refreshing;
    this.loading = true;
    this.#notify();
    this.#refreshing = this.host.call<DeviceDirectory>("remote.devices").then((directory) => {
      if (this.#disposed) return;
      const items = directory.items.filter((item) => item.id !== directory.device_id);
      const previous = this.directory;
      if (previous && deviceKey(previous, 0) !== deviceKey(directory, 0)) this.#forgetRemote();
      this.directory = { ...directory, items };
      this.failed = false;
      for (const group of this.#remote.values()) {
        const device = items.find((d) => d.id === group.device.id);
        if (device) group.device = device;
      }
    }).catch(() => { this.failed = true; }).finally(() => {
      this.#refreshing = undefined;
      this.loading = false;
      this.#notify();
    });
    return this.#refreshing;
  };

  #release(group: RemoteGroup) {
    this.#remote.delete(group.key);
    group.unsubscribe();
    group.runtime?.dispose();
    group.link.close();
  }

  #forgetRemote() {
    this.active = this.pending = undefined;
    for (const group of this.#remote.values()) this.#release(group);
    for (const key of this.#reports.keys()) if (key) this.#reports.delete(key);
    this.#incoming.clear();
    this.#parked.clear();
    this.#focus = undefined;
    if (!this.#disposed) this.#show();
  }

  dispose() {
    this.#disposed = true;
    clearInterval(this.#idle);
    this.#forgetRemote();
    this.local.dispose();
    this.#listeners.clear();
    this.deps.tabs?.report({ tabs: [], activeId: "" });
  }

  cancel() {
    const pending = this.pending;
    this.pending = undefined;
    this.#focus = undefined;
    if (pending && !pending.runtime) this.#release(pending);
    if (!this.runtime.hasTabs) this.local.start();
    this.#notify();
  }

  select(device?: RemoteDevice, focus?: Focus) {
    if (this.#disposed) return;
    if (this.pending) this.cancel();
    if (!device) return this.#show(undefined, focus);
    const directory = this.directory;
    // The directory may still report the version from sign-in. Check the live host in #prepare.
    if (!directory || device.remote_state !== "online") return;
    const key = deviceKey(directory, device.id);
    const existing = this.#remote.get(key);
    if (existing?.runtime) return this.#show(existing, focus);
    const { origin, user_id, org_id, device_id } = directory;
    const link = this.dial({ origin, user_id, org_id, device_id, id: device.id });
    const group: RemoteGroup = { key, device, link, unsubscribe: link.subscribe(() => this.#changed(group)) };
    this.#remote.set(key, group);
    this.pending = group;
    this.#focus = focus;
    this.#notify();
    void link.start();
  }

  #changed(group: RemoteGroup) {
    const { phase } = group.link.getSnapshot();
    if (this.#disposed || this.#remote.get(group.key) !== group) return;
    if (this.pending === group && !group.checking && !group.error && phase === "ready") {
      void this.#prepare(group);
    }
    this.#notify();
  }

  async #prepare(group: RemoteGroup) {
    group.checking = true;
    const { link, key, device } = group;
    try {
      const info = await link.host.info();
      const names = remoteCapabilities(info);
      const workspaces = await link.host.sessions();
      if (this.pending !== group || !["ready", "readonly"].includes(link.getSnapshot().phase)) return;
      link.enableCapabilities(names);
      const runtime = new AppRuntime({
        deviceKey: key, tabs: this.#tabs, tabWindow: this.deps.tabWindow,
        host: link.host, connect: link.transport,
        autoCompact: names.includes("smartCompact") ? this.deps.autoCompact : undefined,
        initialWorkspaces: workspaces,
        onAttention: (event) => this.shell?.notifyAttention?.({
          deviceKey: key, tabId: event.tabId, childId: event.childId, sessionPath: event.sessionPath, cwd: event.cwd,
          title: `${device.name} · ${plainTitle(event.title) || t("sg.notify.title")}`,
          body: "message" in event.dialog && event.dialog.message ? event.dialog.message : t("sg.notify.title"),
        }),
        onFinished: (tab) => this.shell?.notifyAttention?.({
          deviceKey: key, tabId: tab.id, childId: tab.state.childId, sessionPath: tab.sessionPath, cwd: tab.cwd,
          title: `${device.name} · ${t("remote.finished")}`, body: plainTitle(tab.state.title) || device.name,
        }),
      });
      group.runtime = runtime;
      const parked = this.#parked.get(key);
      if (parked) runtime.restore(parked);
      this.#parked.delete(key);
      this.#show(group, this.#focus);
    } catch (error) {
      if (this.pending === group) group.error = error instanceof Error ? error.message : String(error);
    } finally {
      group.checking = false;
      this.#notify();
    }
  }

  #show(group?: RemoteGroup, focus?: Focus) {
    if (this.active !== group) this.runtime.setForeground(false);
    this.active = group;
    this.pending = undefined;
    this.#focus = undefined;
    const runtime = this.runtime;
    if (group) {
      for (const payload of this.#incoming.get(group.key) ?? []) runtime.receive(payload);
      this.#incoming.delete(group.key);
    }
    if (!runtime.hasTabs) runtime.start();
    runtime.setForeground(true);
    const target = focus?.target;
    const tabId = focus?.tabId ?? target?.tabId;
    if (tabId && runtime.tabs.some((tab) => tab.id === tabId)) runtime.activate(tabId);
    else if (target) runtime.sessionCommand({ kind: "select", target: { childId: target.id, sessionPath: target.sessionPath, cwd: target.cwd } });
    this.#publishTabs();
    this.#notify();
  }

  receive(payload: TabWindowPayload, index?: number) {
    const key = payload.deviceKey;
    if (!key) {
      this.local.receive(payload, index);
      this.select();
      return;
    }
    const group = this.#remote.get(key);
    if (group?.runtime) {
      group.runtime.receive(payload, index);
      this.#show(group);
      return;
    }
    this.#incoming.set(key, [...(this.#incoming.get(key) ?? []), payload]);
    void this.#locate(key, { tabId: payload.tabId });
  }

  activate(tabId: string) {
    for (const [key, report] of this.#reports) {
      if (report.tabs.some((tab) => tab.tabId === tabId)) return void this.#locate(key, { tabId });
    }
  }

  openTarget(target: ShellChildTarget) {
    void this.#locate(target.deviceKey, { target });
    return true;
  }

  async #locate(key: string | undefined, focus: Focus) {
    if (this.#disposed) return;
    if (!key) return this.select(undefined, focus);
    const live = this.#remote.get(key);
    if (live?.runtime) return this.#show(live, focus);
    await this.refresh();
    if (this.#disposed || this.pending?.key === key) return;
    const directory = this.directory;
    const device = directory?.items.find((d) => deviceKey(directory, d.id) === key);
    if (device?.remote_state === "online") this.select(device, focus);
    else {
      if (!this.runtime.hasTabs) this.local.start();
      this.runtime.active?.client.actions.notify(t("remote.unavailable"));
      this.#notify();
    }
  }

  readonly resume = () => {
    for (const group of this.#remote.values()) group.link.resume();
    if (!this.directory?.items.length) void this.refresh();
  };
}
