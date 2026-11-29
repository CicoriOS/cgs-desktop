// The desktop's check for a newer core (cgscli) and its manual upgrade (ADR 0058). A check only produces a status the page turns
// into a red dot; nothing downloads or installs until the user presses the upgrade button.
import { latestCliVersion } from "./cli-release.mjs";

/** `0` when equal, positive when `a` is newer. The numbers of `19.2.1-cgs.5.7` are compared one by one; a missing part is 0. */
export function compareCliVersions(a, b) {
  const parts = (version) => String(version).split(/[.-]cgs\.|\./).map((part) => Number.parseInt(part, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * `status.phase`: `idle` (nothing known), `checking`, `current`, `available` (`latest` is newer), `unmanaged` (a CLI the user
 * installed, not ours to upgrade), `upgrading`, `error` (`error` is the code).
 */
export function createCoreUpdate({ sync, fetch, autoCheck, stopHost, onHostStopped }) {
  let status = { phase: "idle" };
  const listeners = new Set();
  const publish = (next) => {
    status = next;
    for (const listener of listeners) listener({ ...status });
    return status;
  };

  /** `silent` is the startup check: it leaves no error behind. */
  async function check({ silent = false } = {}) {
    const state = sync.state();
    if (status.phase === "checking" || status.phase === "upgrading") return status;
    if (state.phase !== "ready" || state.bypassed || !state.version) return publish({ phase: "idle" });
    if (!state.managed) return publish({ phase: "unmanaged", current: state.version });
    publish({ phase: "checking", current: state.version });
    try {
      const latest = await latestCliVersion({ fetch });
      return publish({ phase: compareCliVersions(latest, state.version) > 0 ? "available" : "current", current: state.version, latest });
    } catch (error) {
      if (silent) return publish({ phase: "idle", current: state.version });
      return publish({ phase: "error", current: state.version, error: error?.code ?? "cli_version_unknown" });
    }
  }

  async function upgrade() {
    if (status.phase !== "available" || !status.latest) return status;
    const { latest, current } = status;
    publish({ phase: "upgrading", current, latest });
    let hostStopped = false;
    try {
      const after = await sync.upgrade({
        version: latest,
        beforeInstall: async () => {
          await stopHost();
          hostStopped = true;
          onHostStopped();
        },
      });
      if (after.phase !== "ready") return publish({ phase: "error", current, latest, error: after.code ?? "install_failed" });
      return publish(compareCliVersions(after.version, current) > 0 ? { phase: "current", current: after.version, latest } : { phase: "available", current, latest });
    } catch (error) {
      return publish({ phase: "error", current, latest, error: hostStopped ? "install_failed" : (error?.message ?? "install_failed") });
    }
  }

  return {
    status: () => ({ ...status }),
    check,
    upgrade,
    /** The startup check: once the sync first reports a usable CLI, if the user keeps automatic checks on. */
    start() {
      const startup = () => Promise.resolve(autoCheck()).then((on) => (on ? check({ silent: true }) : undefined));
      if (sync.state().phase === "ready") return void startup();
      const stop = sync.subscribe((state) => {
        if (state.phase !== "ready") return;
        stop();
        void startup();
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** `core` IPC, mirrored in desktop/preload.cjs. */
export const CORE_CHANNELS = {
  check: "cgs:core:check",
  status: "cgs:core:status",
  upgrade: "cgs:core:upgrade",
  changed: "cgs:core:changed",
};

export function registerCoreUpdateIpc(ipcMain, coreUpdate) {
  ipcMain.handle(CORE_CHANNELS.check, () => coreUpdate.check());
  ipcMain.handle(CORE_CHANNELS.status, () => coreUpdate.status());
  ipcMain.handle(CORE_CHANNELS.upgrade, () => coreUpdate.upgrade());
}
