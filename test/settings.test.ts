import { describe, expect, it } from "vitest";
import type { UsageEntry } from "../src/core/settings";
import type { MessageKey } from "../src/i18n";
import { en } from "../src/i18n/en";
import { zh } from "../src/i18n/zh";
import { searchSettings } from "../src/desktop/settings/schema";
import { alignUsageSeries, groupUsage, shouldOverlayLocalUsage, sumUsage, usageWindow } from "../src/desktop/settings/usage";
const chinese = (k: MessageKey) => zh[k];
const english = (k: MessageKey) => en[k];

describe("settings search", () => {
  it("matches names, help, sections and pages, and needs every word", () => {
    expect(searchSettings("   ", chinese)).toEqual([]);
    expect(searchSettings("界面 词语补全", chinese).map((h) => h.row?.id)).toEqual(["set.row.wordCompletion"]);
    expect(searchSettings("压缩 自动", chinese).map((h) => h.row?.id)).toContain("set.row.autoCompact");
    expect(searchSettings("压缩 不存在的词", chinese)).toEqual([]);
    expect(searchSettings("智能 正常轮次", chinese).map((h) => h.row?.id)).toEqual(["set.row.autoCompact"]);
  });

  it("searches in the language on screen", () => {
    expect(searchSettings("WORD COMPLETION", english).map((h) => h.row?.id)).toEqual(["set.row.wordCompletion"]);
    expect(searchSettings("词语补全", english)).toEqual([]);
  });

  it("directs panel-specific queries to the new pages and no longer offers the old pages", () => {
    expect(searchSettings("统计范围", chinese).map((h) => [h.page.group, h.page.id])).toEqual([["app", "usage"]]);
    expect(searchSettings("网络搜索方式", chinese).map((h) => h.page.id)).toEqual(["agents"]);
    expect(searchSettings("自动关闭 子智能体", chinese).map((h) => [h.page.id, h.row?.id])).toEqual([["agents", "set.row.dockAutoClose"]]);
    expect(searchSettings("退出登录", chinese).map((h) => h.page.id)).toEqual(["hosts"]);
    expect(searchSettings("审批模式", chinese).map((h) => h.page.id)).toEqual(["safety"]);
    expect(searchSettings("Safeguard", english).map((h) => h.page.id)).toEqual(["safety"]);
    expect(searchSettings("完成提示音", chinese)).toEqual([]);
    expect(searchSettings("账单", chinese)).toEqual([]);
  });
});

describe("usage report", () => {
  it("applies the requested date range to both totals and groupings across a month boundary", () => {
    const entry = (at: string, model: string, cost: number): UsageEntry => ({
      at: Date.parse(at), model, project: "desktop", input: 12, cacheRead: 5, output: 3, cost, cacheSavings: 0,
    });
    const entries = [
      entry("2026-10-26T23:59:59Z", "old", 100),
      entry("2026-10-27T00:00:00Z", "sonnet", 4),
      entry("2026-10-30T12:00:00Z", "opus", 8),
      entry("2026-11-02T12:00:00Z", "opus", 6),
      entry("2026-11-02T12:00:01Z", "future", 100),
    ];
    const week = usageWindow(entries, 7, Date.parse("2026-11-02T12:00:00Z"));
    expect(sumUsage(week)).toMatchObject({ tokens: 60, cost: 18 });
    expect(groupUsage(week, "model").map(({ key, cost }) => [key, cost])).toEqual([["opus", 14], ["sonnet", 4]]);
    expect(groupUsage(week, "month").map(({ key, cost }) => [key, cost])).toEqual([["2026-10", 12], ["2026-11", 6]]);
  });

  it("overlays local usage only when it diverges meaningfully from API server usage", () => {
    const make = (day: string, cost: number, tokens: number): UsageEntry => ({
      at: Date.parse(`${day}T12:00:00Z`), model: "Opus", project: "app", input: tokens, cacheRead: 0, output: 0, cost, cacheSavings: 0,
    });
    const server = groupUsage([make("2026-11-01", 10, 1000), make("2026-11-02", 20, 2000)], "day");
    const identical = groupUsage([make("2026-11-01", 10, 1000), make("2026-11-02", 20, 2000)], "day");
    const close = groupUsage([make("2026-11-01", 9.6, 980), make("2026-11-02", 19.2, 1950)], "day");
    const diverged = groupUsage([make("2026-11-01", 10, 1000), make("2026-11-02", 8, 800)], "day");
    const tinyDustServer = groupUsage([make("2026-11-01", 0.005, 50)], "day");
    const tinyDustLocal = groupUsage([make("2026-11-01", 0.002, 50)], "day");

    expect(shouldOverlayLocalUsage([], identical, "cost")).toBe(false);
    expect(shouldOverlayLocalUsage(server, identical, "cost")).toBe(false);
    expect(shouldOverlayLocalUsage(server, close, "cost")).toBe(false);
    expect(shouldOverlayLocalUsage(server, close, "tokens")).toBe(false);
    expect(shouldOverlayLocalUsage(tinyDustServer, tinyDustLocal, "cost")).toBe(false);
    expect(shouldOverlayLocalUsage(server, diverged, "cost")).toBe(true);
    expect(shouldOverlayLocalUsage(server, diverged, "tokens")).toBe(true);
    // Zero local spend against non-zero account spend reveals spend from other devices/keys.
    expect(shouldOverlayLocalUsage(server, [], "cost")).toBe(true);

    const aligned = alignUsageSeries(
      groupUsage([make("2026-11-01", 5, 500), make("2026-11-03", 12, 1200)], "day"),
      groupUsage([make("2026-11-02", 3, 300), make("2026-11-03", 4, 400)], "day"),
    );
    expect(aligned.keys).toEqual(["2026-11-01", "2026-11-02", "2026-11-03"]);
    expect(aligned.server.map((p) => p.cost)).toEqual([5, 0, 12]);
    expect(aligned.local.map((p) => p.cost)).toEqual([0, 3, 4]);
  });
});
