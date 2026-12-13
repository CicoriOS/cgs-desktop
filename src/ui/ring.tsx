import type { CSSProperties } from "react";
import type { DesktopAutoMode, RingState, ThinkingLevel } from "../core/types";
import { type MessageKey, t, useT } from "../i18n";
import type { TabSession } from "./tabs/runtime";

// Status ring semantics: ADR 0087 and ADR 0067.
const BLUE_FROM = [0x7f, 0xe0, 0xe8];
const BLUE_TO = [0x1d, 0x4e, 0xd8];
const LEVEL_T: Partial<Record<string, number>> = { auto: 0, minimal: 0.2, low: 0.4, medium: 0.7, high: 1 };
const ORANGE = "#ff8c1a";
const GREY = "#8a8a8a";
const TEAL = "#14b8a6";
const BLUE_DAILY = "#2563eb";
const ORANGE_RED = "#f04438";
export const AUTO_TIERS = ["instant", "auto", "eco", "daily", "pro", "mad_dog"] as const;
export type AutoTier = (typeof AUTO_TIERS)[number];
const TIER_KEYS: Record<Exclude<DesktopAutoMode, "manual">, MessageKey> = {
  instant: "auto.tier.instant",
  auto: "auto.tier.auto",
  eco: "auto.tier.eco",
  daily: "auto.tier.daily",
  pro: "auto.tier.pro",
  mad_dog: "auto.tier.mad_dog",
};
export const tierName = (tier: Exclude<DesktopAutoMode, "manual">) => t(TIER_KEYS[tier]);
export function tierColor(tier: Exclude<DesktopAutoMode, "manual">): string {
  switch (tier) {
    case "instant": return GREY;
    case "auto": return levelColor("auto");
    case "eco": return TEAL;
    case "daily": return BLUE_DAILY;
    case "pro": return ORANGE;
    case "mad_dog": return ORANGE_RED;
  }
}
const MOTION: Record<string, [base: number, breath: number, brighter: string]> = {
  work: [3.2, 2, "#eef4fc"],
  tool: [2.8, 1.8, "color-mix(in srgb, var(--accent) 32%, #fff)"],
  ok: [1.8, 1.4, "#9ef7be"],
  fail: [1.5, 1.2, "#ffb4ae"],
  auto: [4.8, 2.4, "#eef4fc"],
  minimal: [4.2, 2.2, "#7fe0e8"],
  low: [3.6, 2, levelColor("minimal")],
  medium: [3, 1.8, levelColor("low")],
  high: [2.3, 1.55, levelColor("medium")],
  xhigh: [3.6, 1.1, "#ffe159"],
  max: [1.15, .85, "#ffe159"],
};
const LEVEL_KEYS: Record<string, MessageKey> = {
  off: "level.off", auto: "level.auto", minimal: "level.minimal", low: "level.low", medium: "level.medium", high: "level.high", xhigh: "level.xhigh", max: "level.max",
};
const RING_KEYS: Record<Exclude<RingState, "think">, MessageKey> = {
  idle: "ring.idle", work: "ring.work", tool: "ring.tool", ok: "ring.ok", fail: "ring.fail", stop: "ring.stop", done: "ring.done",
};

export const levelName = (l: string) => (LEVEL_KEYS[l] ? t(LEVEL_KEYS[l]) : l);
/** `xhigh` and `max` breathe fast and turn orange. */
export function isHot(level: string): boolean {
  return level === "xhigh" || level === "max";
}

/** `off` is grey (thinking is not used), `auto` is the aqua end of the scale, then deeper blue with effort, orange when hot. */
export function levelColor(level: string): string {
  if (level === "off") return GREY;
  if (isHot(level)) return ORANGE;
  const t = LEVEL_T[level] ?? 0;
  return `rgb(${BLUE_FROM.map((a, i) => Math.round(a + (BLUE_TO[i]! - a) * t)).join(",")})`;
}

export function ringName(state: RingState, level: string): string {
  return state === "think" ? t("ring.think", { level: levelName(level) }) : t(RING_KEYS[state]);
}

/** Window chrome shares one view of a local tab's activity. Reading a settled tab removes its marker. */
export function tabRing(tab: TabSession, active: boolean): { ring: RingState; level: ThinkingLevel; unseen: boolean; spin: boolean } {
  const { run, thinking, dialogs, autoPreview } = tab.state;
  const unseen = !active && (tab.unseen || dialogs.length > 0);
  const ring = autoPreview
    ? "work"
    : run.state === "done"
      ? (!active && (unseen || run.streaming) ? "done" : "idle")
      : run.streaming ? run.state : "idle";
  return { ring, level: tab.state.model?.capabilities?.instant ? "off" : thinking.resolved, unseen, spin: run.pulse === true };
}

export function Ring({ state, level, small, spin }: { state: RingState; level: ThinkingLevel | string; small?: boolean; spin?: boolean }) {
  useT();
  const name = ringName(state, level);
  const motion =
    state === "work" || state === "tool"
      ? MOTION[state]
      : state === "think" && level !== "off"
        ? MOTION[level] ?? MOTION.auto
        : spin && (state === "ok" || state === "fail")
          ? MOTION[state]
          : undefined;
  const style: CSSProperties & Record<string, string> = {};
  if (state === "think") style["--c"] = levelColor(level);
  if (motion) {
    const [base, breath, arc] = motion;
    style["--spin"] = `${base}s`;
    style["--breath"] = `${breath}s`;
    style["--arc"] = arc;
  }
  return (
    <span className={small ? "ring sm" : "ring"} role="img" data-s={state} data-motion={motion ? "" : undefined} aria-label={name} title={name} style={style}>
      <span className="ring-light" aria-hidden="true">
        <span className="ring-sweep"><i className="b1" /><i className="b2" /><i className="b3" /></span>
      </span>
    </span>
  );
}

