// BCP-47 locale matching and English-fallback i18n helpers shared by Electron main, Bun host, sandboxed workers, and renderer.
// Allows any plugin to adapt to locales CGS Desktop itself has not translated yet (e.g. `ja`, `ko`, `zh-TW`), falling back to `en`.
export const LOCALE_TAG = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}$/;

export function normalizeLocale(input, fallback = "en") {
  if (typeof input !== "string") return fallback;
  const cleaned = input.trim().replaceAll("_", "-");
  if (!cleaned || cleaned.length > 32 || !LOCALE_TAG.test(cleaned)) return fallback;
  const parts = cleaned.split("-");
  return parts.map((part, index) => {
    if (index === 0) return part.toLowerCase();
    if (part.length === 4) return part[0].toUpperCase() + part.slice(1).toLowerCase();
    if (part.length === 2 && /^[a-zA-Z]{2}$/.test(part)) return part.toUpperCase();
    return part.toLowerCase();
  }).join("-");
}

/** Ordered lowercase BCP-47 fallback chain: exact -> progressive prefixes -> "en". */
export function localeCandidates(locale) {
  const normalized = normalizeLocale(locale, "en").toLowerCase();
  const out = [];
  const parts = normalized.split("-");
  for (let i = parts.length; i >= 1; i--) {
    const candidate = parts.slice(0, i).join("-");
    if (!out.includes(candidate)) out.push(candidate);
  }
  if (!out.includes("en")) out.push("en");
  return out;
}

function normalizedEntries(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return [];
  const entries = [];
  for (const [rawKey, value] of Object.entries(map)) {
    const key = normalizeLocale(rawKey, "");
    if (key) entries.push([key.toLowerCase(), value]);
  }
  return entries;
}

/** Pick the best matching value from a `{ [locale]: T }` map with BCP-47 prefix matching and English fallback. */
export function pickLocalized(map, locale, fallback = undefined) {
  const entries = normalizedEntries(map);
  if (!entries.length) return fallback;
  const byKey = new Map(entries);
  for (const candidate of localeCandidates(locale)) {
    if (byKey.has(candidate) && byKey.get(candidate) !== undefined) return byKey.get(candidate);
  }
  for (const [key, value] of entries) {
    if (key.startsWith("en-") && value !== undefined) return value;
  }
  return fallback;
}

/** Interpolate `{name}` placeholders cleanly without mutating unmatched tokens. */
export function formatTemplate(template, params) {
  if (!params || typeof params !== "object") return template;
  return template.replace(/\{(\w+)\}/g, (match, key) => (Object.hasOwn(params, key) ? String(params[key]) : match));
}

/** Translate `key` from `{ [locale]: { [key]: template } }` with per-key BCP-47 -> English (`en`) fallback. */
export function translateMessages(messages, key, params, locale) {
  if (typeof key !== "string") return "";
  const entries = normalizedEntries(messages);
  const byKey = new Map(entries);
  for (const candidate of localeCandidates(locale)) {
    const table = byKey.get(candidate);
    if (table && typeof table === "object" && Object.hasOwn(table, key) && typeof table[key] === "string") {
      return formatTemplate(table[key], params);
    }
  }
  for (const [tag, table] of entries) {
    if (tag.startsWith("en-") && table && typeof table === "object" && Object.hasOwn(table, key) && typeof table[key] === "string") {
      return formatTemplate(table[key], params);
    }
  }
  return key;
}

/** Resolve localized manifest metadata (`name` / `description`) with English fallback and manifest default fallback. */
export function localizeManifestMeta(meta, locale) {
  const baseName = typeof meta?.name === "string" ? meta.name : "";
  const baseDesc = typeof meta?.description === "string" ? meta.description : undefined;
  const entries = normalizedEntries(meta?.i18n);
  if (!entries.length) return { name: baseName, description: baseDesc };
  const byKey = new Map(entries);
  const pickField = (field, fallback) => {
    for (const candidate of localeCandidates(locale)) {
      const value = byKey.get(candidate)?.[field];
      if (typeof value === "string" && value.trim()) return value;
    }
    for (const [tag, table] of entries) {
      if (tag.startsWith("en-") && typeof table?.[field] === "string" && table[field].trim()) return table[field];
    }
    return fallback;
  };
  return {
    name: pickField("name", baseName),
    description: pickField("description", baseDesc),
  };
}
