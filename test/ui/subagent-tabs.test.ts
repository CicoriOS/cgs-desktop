import { expect, test } from "vitest";
import { activateSubagentTab, closeSubagentTab, NO_SUBAGENT_TABS, openSubagentTab, pruneSubagentTabs } from "../../src/ui/SubagentWindow";

test("opening a subagent adds its tab and makes it active; opening it again only activates it", () => {
  let tabs = openSubagentTab(NO_SUBAGENT_TABS, "A");
  expect(tabs).toEqual({ open: ["A"], active: "A" });
  tabs = openSubagentTab(tabs, "B");
  expect(tabs).toEqual({ open: ["A", "B"], active: "B" });
  expect(openSubagentTab(tabs, "A")).toEqual({ open: ["A", "B"], active: "A" });
  expect(activateSubagentTab(tabs, "A")).toEqual({ open: ["A", "B"], active: "A" });
  expect(activateSubagentTab(tabs, null)).toEqual({ open: ["A", "B"], active: null });
});

test("closing the active tab selects the tab on its left, or the main conversation when it was leftmost", () => {
  const tabs = openSubagentTab(openSubagentTab(openSubagentTab(NO_SUBAGENT_TABS, "A"), "B"), "C");
  const withoutC = closeSubagentTab(tabs, "C");
  expect(withoutC).toEqual({ open: ["A", "B"], active: "B" });
  const withoutB = closeSubagentTab(withoutC, "B");
  expect(withoutB).toEqual({ open: ["A"], active: "A" });
  expect(closeSubagentTab(withoutB, "A")).toEqual({ open: [], active: null });
});

test("closing an inactive tab leaves the active conversation alone", () => {
  const tabs = openSubagentTab(openSubagentTab(NO_SUBAGENT_TABS, "A"), "B");
  expect(closeSubagentTab(tabs, "A")).toEqual({ open: ["B"], active: "B" });
});

test("pruning after history loads drops tabs that are no longer in the conversation and falls back to the main chat", () => {
  const tabs = openSubagentTab(openSubagentTab(NO_SUBAGENT_TABS, "A"), "B");
  expect(pruneSubagentTabs(tabs, new Set(["A", "B"]))).toBe(tabs);
  expect(pruneSubagentTabs(tabs, new Set(["B"]))).toEqual({ open: ["B"], active: "B" });
  expect(pruneSubagentTabs(tabs, new Set(["A"]))).toEqual({ open: ["A"], active: null });
});
