/** ADR 0108. A ticket is issued by the signed-in device, never a browser login. */
export interface ControllerIdentity {
  origin: string;
  user_id: number;
  org_id: number | null;
  device_id: number;
}

export interface RemoteDevice {
  id: number;
  name: string;
  platform: string;
  app_version: string;
  remote_state: "online" | "offline" | "off" | "unavailable";
}

export interface DeviceDirectory extends ControllerIdentity {
  items: RemoteDevice[];
}

export function deviceKey(identity: ControllerIdentity, targetId: number): string {
  return JSON.stringify([new URL(identity.origin).origin, identity.user_id, identity.org_id, identity.device_id, targetId]);
}

// Published GitHub releases, newest first. Do not derive this list by subtracting from a version.
export const SUPPORTED_CORES = ["19.2.1-cgs.6.5", "19.2.1-cgs.6.4", "19.2.1-cgs.6.3", "19.2.1-cgs.6.2", "19.2.1-cgs.6.1"];

function versionParts(version: string) {
  const parts = /^(\d+)\.(\d+)\.(\d+)-cgs\.([1-9]\d*)(?:\.([1-9]\d*))?$/.exec(version)?.slice(1).map((part) => Number(part ?? 0));
  return parts?.every(Number.isSafeInteger) ? parts : undefined;
}

/** An unknown or stale directory version is not evidence about the running daemon. */
export function supportedCore(version: string): boolean | undefined {
  if (SUPPORTED_CORES.includes(version)) return true;
  const parts = versionParts(version);
  if (!parts) return undefined;
  const newest = versionParts(SUPPORTED_CORES[0]!)!;
  const changed = parts.findIndex((part, index) => part !== newest[index]);
  return changed !== -1 && parts[changed]! > newest[changed]!;
}

export function remoteCapabilities(info: unknown): string[] {
  const meta = info as { coreVersion?: unknown; protocol?: unknown; capabilities?: unknown } | null;
  if (typeof meta?.coreVersion !== "string" || !supportedCore(meta.coreVersion) || meta.protocol !== 1) {
    throw new Error(`core_upgrade_required: ${typeof meta?.coreVersion === "string" ? meta.coreVersion : "?"}`);
  }
  return Array.isArray(meta.capabilities) ? meta.capabilities.filter((key): key is string => typeof key === "string") : [];
}
