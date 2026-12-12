import { useSyncExternalStore } from "react";
import { desktop } from "../ui/desktop";
import { en } from "./en";
import { type MessageKey, zh } from "./zh";

export type Locale = "zh" | "en";
export type LocalePreference = Locale | "system";
export type { MessageKey };

const DICTIONARIES: Record<Locale, Record<MessageKey, string>> = { zh, en };

const STORAGE_KEY = "cgs.locale";
function storedLocale(): LocalePreference {
  if (desktop) {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === "zh" || saved === "en") return saved;
    } catch { /* Storage unavailable. */ }
  }
  return "system";
}

let preference = storedLocale();
const resolveLocale = (): Locale => {
  if (preference !== "system") return preference;
  const lang = desktop?.systemLocale || globalThis.navigator?.language;
  return !lang || /^zh(?:[-_]|$)/i.test(lang) ? "zh" : "en";
};
let current = resolveLocale();
const listeners = new Set<() => void>();
const preferenceListeners = new Set<() => void>();

export const getLocale = (): Locale => current;

/**
 * Plugins use the explicit desktop choice or the full OS language tag in system mode.
 */
export function getEffectiveLocaleTag(): string {
  if (preference !== "system") return preference;
  const raw = (desktop?.systemLocale || globalThis.navigator?.language || "en").trim().replaceAll("_", "-");
  return /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}$/.test(raw) ? raw : "en";
}

function updateLocale(): void {
  const next = resolveLocale();
  if (next === current) return;
  current = next;
  if (typeof document !== "undefined") document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
  for (const cb of listeners) cb();
}

if (typeof window !== "undefined") {
  window.addEventListener("languagechange", updateLocale);
  if (desktop) window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY || event.key === null) applyPreference(storedLocale());
  });
}

function applyPreference(next: LocalePreference): void {
  if (next === preference) return;
  preference = next;
  updateLocale();
  for (const cb of preferenceListeners) cb();
}

export function setLocale(next: LocalePreference): void {
  if (desktop) {
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch { /* Keep the choice for this session. */ }
  }
  applyPreference(next);
}

const subscribePreference = (cb: () => void) => (preferenceListeners.add(cb), () => preferenceListeners.delete(cb));
export function useLocalePreference(): LocalePreference {
  return useSyncExternalStore(subscribePreference, () => preference);
}

/** Translates `key`, filling `{name}` placeholders. Not reactive: components use `useT` so they re-render on a language change. */
export function t(key: MessageKey, params?: Record<string, string | number>): string {
  const text = DICTIONARIES[current][key];
  return params ? text.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m)) : text;
}

export const subscribeLocale = (cb: () => void) => (listeners.add(cb), () => listeners.delete(cb));
/** Plugins get the raw OS tag, which can change without the built-in locale changing (en-US -> ja-JP): watch the browser too. */
export const subscribeEffectiveLocale = (cb: () => void) => {
  const offPreference = subscribePreference(cb);
  if (typeof window !== "undefined") window.addEventListener("languagechange", cb);
  return () => {
    offPreference();
    if (typeof window !== "undefined") window.removeEventListener("languagechange", cb);
  };
};

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale);
}
export function useEffectiveLocaleTag(): string {
  return useSyncExternalStore(subscribeEffectiveLocale, getEffectiveLocaleTag);
}
/** `t` bound to a subscription: the calling component re-renders when the language changes. */
export function useT(): typeof t {
  useLocale();
  return t;
}
