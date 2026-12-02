import type { UsageEntry } from "../../core/settings";

export type Dimension = "day" | "month" | "model" | "project";

const DAY_MS = 86_400_000;

export function usageWindow(entries: UsageEntry[], days: number, now: number): UsageEntry[] {
  const start = (Math.floor(now / DAY_MS) - days + 1) * DAY_MS;
  return entries.filter(({ at }) => at >= start && at <= now);
}

export interface UsageTotals {
  cost: number;
  tokens: number;
  input: number;
  cacheRead: number;
  output: number;
  cacheSavings: number;
}

export type UsageSeriesPoint = UsageTotals & { key: string };

const emptyUsage = (): UsageTotals => ({ cost: 0, tokens: 0, input: 0, cacheRead: 0, output: 0, cacheSavings: 0 });

function addUsage(total: UsageTotals, e: UsageEntry): void {
  total.cost += e.cost;
  total.input += e.input;
  total.cacheRead += e.cacheRead;
  total.output += e.output;
  total.cacheSavings += e.cacheSavings;
  total.tokens += e.input + e.cacheRead + e.output;
}

export function sumUsage(entries: UsageEntry[]): UsageTotals {
  const total = emptyUsage();
  for (const e of entries) addUsage(total, e);
  return total;
}

export function groupUsage(entries: UsageEntry[], by: Dimension): UsageSeriesPoint[] {
  const groups = new Map<string, UsageSeriesPoint>();
  for (const entry of entries) {
    const key = by === "model" || by === "project" ? entry[by] : new Date(entry.at).toISOString().slice(0, by === "month" ? 7 : 10);
    let group = groups.get(key);
    if (!group) groups.set(key, group = { key, ...emptyUsage() });
    addUsage(group, entry);
  }
  return [...groups.values()].sort((a, b) => by === "day" || by === "month" ? a.key.localeCompare(b.key) : b.cost - a.cost);
}

export interface AlignedUsageSeries {
  keys: string[];
  server: UsageSeriesPoint[];
  local: UsageSeriesPoint[];
}

/** Aligns API server and local temporal series onto the sorted union of bucket keys, zero-filling gaps. */
export function alignUsageSeries(serverSeries: readonly UsageSeriesPoint[], localSeries: readonly UsageSeriesPoint[]): AlignedUsageSeries {
  const byServer = new Map(serverSeries.map((p) => [p.key, p]));
  const byLocal = new Map(localSeries.map((p) => [p.key, p]));
  const keys = [...new Set([...byServer.keys(), ...byLocal.keys()])].sort((a, b) => a.localeCompare(b));
  return {
    keys,
    server: keys.map((key) => byServer.get(key) ?? { key, ...emptyUsage() }),
    local: keys.map((key) => byLocal.get(key) ?? { key, ...emptyUsage() }),
  };
}

const OVERLAY_L1_RATIO = 0.1;
const OVERLAY_PEAK_RATIO = 0.15;
const OVERLAY_MIN_COST_DIFF = 0.01;

/**
 * Whether local usage diverges meaningfully from API server usage for the chosen metric (ADR 0061).
 * When both series are identical or close (minor pricing/rounding noise), returns false so the chart stays a single line.
 */
export function shouldOverlayLocalUsage(
  serverSeries: readonly UsageSeriesPoint[],
  localSeries: readonly UsageSeriesPoint[],
  metric: "cost" | "tokens",
): boolean {
  if (serverSeries.length === 0) return false;
  const aligned = alignUsageSeries(serverSeries, localSeries);
  let serverTotal = 0;
  let localTotal = 0;
  let l1Diff = 0;
  let maxAbsDiff = 0;
  let peak = 0;
  for (let i = 0; i < aligned.keys.length; i++) {
    const s = aligned.server[i]![metric];
    const l = aligned.local[i]![metric];
    const diff = Math.abs(s - l);
    serverTotal += s;
    localTotal += l;
    l1Diff += diff;
    if (diff > maxAbsDiff) maxAbsDiff = diff;
    if (s > peak) peak = s;
    if (l > peak) peak = l;
  }
  const maxTotal = Math.max(serverTotal, localTotal);
  if (maxTotal <= 0) return false;
  if (metric === "cost" && Math.abs(serverTotal - localTotal) < OVERLAY_MIN_COST_DIFF && maxAbsDiff < OVERLAY_MIN_COST_DIFF) {
    return false;
  }
  return l1Diff / maxTotal > OVERLAY_L1_RATIO || (peak > 0 && maxAbsDiff / peak > OVERLAY_PEAK_RATIO);
}
