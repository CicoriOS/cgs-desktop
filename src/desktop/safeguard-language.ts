import { useSyncExternalStore } from "react";
import { getLocale, subscribeLocale } from "../i18n";

export type SafeguardLanguagePref = "follow" | "zh" | "en";

const STORAGE_KEY = "cgs.safeguardLanguage";
const listeners = new Set<() => void>();

function readPref(): SafeguardLanguagePref {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
    if (raw === "zh" || raw === "en" || raw === "follow") return raw;
  } catch {
    /* private storage mode */
  }
  return "follow";
}

let pref: SafeguardLanguagePref = readPref();

export function getSafeguardLanguagePref(): SafeguardLanguagePref {
  return pref;
}

export function setSafeguardLanguagePref(next: SafeguardLanguagePref): void {
  if (next === pref) return;
  pref = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* ignore storage quota failures */
  }
  for (const cb of listeners) cb();
}

export function useSafeguardLanguagePref(): SafeguardLanguagePref {
  return useSyncExternalStore(
    (cb) => (listeners.add(cb), () => listeners.delete(cb)),
    getSafeguardLanguagePref,
  );
}

/**
 * RPC language argument for `set_safeguard_language` (ADR 0084):
 * - Desktop only (never called by web/PWA or CLI/TUI).
 * - Maps `"follow"` via the active desktop UI locale; `"zh"` -> `"Chinese (Simplified)"`, `"en"` -> `"English"`.
 */
export function resolveSafeguardLanguage(): string {
  const effective = pref === "follow" ? getLocale() : pref;
  return effective === "zh" ? "Chinese (Simplified)" : "English";
}

export function subscribeSafeguardLanguage(cb: () => void): () => void {
  const offPref = (listeners.add(cb), () => listeners.delete(cb));
  const offLocale = subscribeLocale(cb);
  return () => {
    offPref();
    offLocale();
  };
}
