import { Check, Monitor, MonitorDot, Radio, X } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Notice, StateScreen } from "../connect/screens";
import { t, useT } from "../i18n";
import type { DeviceGroups } from "./device-groups";
import "../connect/connect.css";
import "./devices.css";

export const Devices = createContext<DeviceGroups | undefined>(undefined);

export function deviceLabel(groups?: DeviceGroups): string | undefined {
  const group = groups?.active;
  if (!group) return;
  const state = group.link.getSnapshot();
  const mode = state.phase === "readonly" ? "readonly" : state.phase !== "ready" ? "reconnecting" : state.transport ?? "relay";
  return `${group.device.name} · ${t(`remote.${mode}`)}`;
}

export function DeviceMenu({ children }: { children: ReactNode }) {
  const t = useT();
  const groups = useContext(Devices);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  if (!groups || (!groups.active && !groups.failed && !groups.directory?.items.length)) return <>{children}</>;
  const label = deviceLabel(groups);
  return <div className="device-switch" ref={root}>
    <button type="button" className="device-user" title={label ?? t("remote.switch")} aria-label={t("remote.switch")} aria-expanded={open}
      onClick={() => { if (!open) void groups.refresh(); setOpen(!open); }}>
      {children}
      <span className="device-icon" aria-hidden="true"><Monitor size={19} /><Radio size={12} /></span>
    </button>
    {open && <div className="device-menu" aria-busy={groups.loading}>
      <button type="button" onClick={() => { setOpen(false); groups.select(); }}><Monitor size={17} /><span>{t("remote.local")}</span>{!groups.active && <Check size={16} />}</button>
      {groups.directory?.items.map((item) => {
        const current = groups.active?.device.id === item.id;
        const reason = t(`remote.${item.remote_state}`);
        return <button type="button" key={item.id} disabled={groups.failed || item.remote_state !== "online"}
          title={`${item.name} · ${item.platform} · ${item.app_version}`}
          onClick={() => { setOpen(false); groups.select(item); }}>
          <MonitorDot size={17} /><span>{item.name}</span><small>{reason}</small>{current && <Check size={16} />}
        </button>;
      })}
      {groups.failed && <button className="device-error" type="button" onClick={() => void groups.refresh()}>{t("remote.retry")}</button>}
    </div>}
  </div>;
}

export function DeviceStatus() {
  const groups = useContext(Devices);
  const t = useT();
  const group = groups?.active;
  if (!group) return null;
  const state = group.link.getSnapshot();
  const label = deviceLabel(groups);
  return <div className="device-status" data-phase={state.phase}>
    <span title={label}>{label}</span>
    {state.phase === "readonly" ? <button type="button" onClick={() => group.link.takeover()}>{t("connect.readonly.takeover")}</button>
      : state.phase !== "ready" && <button type="button" onClick={() => group.link.retry()}>{t("connect.retry")}</button>}
  </div>;
}

export function DeviceGate({ groups }: { groups: DeviceGroups }) {
  const t = useT();
  const pending = groups.pending;
  const group = pending ?? groups.active;
  const dialog = useRef<HTMLDialogElement>(null);
  const state = group?.link.getSnapshot();
  const visible = group && state && (pending || ["changed", "fingerprint", "password", "busy", "revoked", "forbidden", "login", "missing", "locked"].includes(state.phase));
  useEffect(() => {
    if (visible) dialog.current?.showModal();
  }, [visible]);
  if (!group || !state || !visible) return null;
  const close = () => pending ? groups.cancel() : groups.select();
  const problem = group.error ?? state.problem;
  const upgrade = problem?.match(/core_upgrade_required: (.+)/);
  return <dialog className="device-gate" ref={dialog} aria-label={group.device.name} onCancel={close}>
    <header><b>{group.device.name}</b><button type="button" onClick={close} aria-label={t("common.cancel")}><X size={18} /></button></header>
    {upgrade ? <Notice title={t("remote.old")} body={t("remote.upgrade", { name: group.device.name, version: upgrade[1]! })} />
      : state.phase === "readonly" ? <Notice title={t("remote.readonly")}><button type="button" onClick={() => group.link.takeover()}>{t("connect.readonly.takeover")}</button></Notice>
      : group.error || state.phase === "login" ? <Notice title={t("connect.error.title")} body={group.error ?? t("remote.unavailable")} />
      : <StateScreen key={group.key} state={state} relay={group.link} />}
  </dialog>;
}
