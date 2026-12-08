import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChildStatus, SessionRow, Workspace } from "../../src/core/types";
import {
  AUTO_ARCHIVE_AGE_MS,
  autoArchiveEnabled,
  clearAutoArchiveExemption,
  createAutoArchiver,
  exemptFromAutoArchive,
  isAutoArchiveExempt,
  setAutoArchiveEnabled,
  staleArchiveCandidates,
  subscribeAutoArchive,
} from "../../src/desktop/auto-archive";
import { AppRuntime } from "../../src/ui/tabs/runtime";
import { childA, fakeHost, fakeTransport } from "../core/fake";

const NOW = Date.UTC(2026, 11, 8);
const STALE = NOW - AUTO_ARCHIVE_AGE_MS - 1;
const COOLDOWN_MS = 10 * 60 * 1000;

const row = (id: string, updatedAt = STALE): SessionRow => ({ id, path: `/s/${id}.jsonl`, title: id, updatedAt });
const picture = (...sessions: SessionRow[]) => ({
  workspaces: [{ cwd: "/work", sessions }],
  openPaths: [],
  children: [],
});

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("archives only known timestamps strictly older than seven days", async () => {
  expect(AUTO_ARCHIVE_AGE_MS).toBe(7 * 24 * 60 * 60 * 1000);
  const old = row("old");
  const archiveSession = vi.fn(async () => {});
  const sweep = createAutoArchiver({ archiveSession }, { now: () => NOW });
  const count = await sweep(picture(old, row("week", STALE + 1), row("recent", NOW), row("unknown", 0), row("negative", -1)));
  expect(count).toBe(1);
  expect(archiveSession.mock.calls).toEqual([[old.path, true]]);
});

test("skips open tabs, live children, and pending session paths", () => {
  const open = row("open");
  const live = row("live");
  const opening = row("opening");
  const old = row("old");
  expect(staleArchiveCandidates({
    ...picture(open, live, opening, old),
    openPaths: [open.path],
    children: [{ sessionPath: live.path }],
    skipPaths: new Set([opening.path]),
    now: NOW,
  })).toEqual([old]);
});

test("preserves restored sessions until new activity has itself aged past seven days", () => {
  const restored = row("restored");
  exemptFromAutoArchive(restored.path, NOW);
  expect(JSON.parse(localStorage.getItem("cgs.autoArchive.exempt")!)).toEqual({ [restored.path]: NOW });
  expect(isAutoArchiveExempt(restored.path, NOW)).toBe(true);
  expect(staleArchiveCandidates({ ...picture(restored), now: NOW + AUTO_ARCHIVE_AGE_MS + 2 })).toEqual([]);

  const updated = { ...restored, updatedAt: NOW + 1 };
  expect(staleArchiveCandidates({ ...picture(updated), now: updated.updatedAt + AUTO_ARCHIVE_AGE_MS })).toEqual([]);
  expect(staleArchiveCandidates({ ...picture(updated), now: updated.updatedAt + AUTO_ARCHIVE_AGE_MS + 1 })).toEqual([updated]);

  clearAutoArchiveExemption(restored.path);
  expect(staleArchiveCandidates({ ...picture(restored), now: NOW })).toEqual([restored]);
});

test("uses the restore time when the session timestamp is unknown", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const restored = row("restored");
  exemptFromAutoArchive(restored.path, 0);
  expect(isAutoArchiveExempt(restored.path, NOW)).toBe(true);
  expect(isAutoArchiveExempt(restored.path, NOW + 1)).toBe(false);
});

test("keeps only the last 500 restored paths", () => {
  const restored = row("restored");
  exemptFromAutoArchive(restored.path, NOW);
  for (let index = 0; index < 500; index++) exemptFromAutoArchive(`/s/restore-${index}.jsonl`, NOW);
  expect(Object.keys(JSON.parse(localStorage.getItem("cgs.autoArchive.exempt")!))).toHaveLength(500);
  expect(isAutoArchiveExempt(restored.path, STALE)).toBe(false);
  expect(isAutoArchiveExempt("/s/restore-499.jsonl", STALE)).toBe(true);
});

test("leaves busy sessions untouched and backs off only their failed timestamps", async () => {
  const busy = row("busy", STALE - 1);
  const updated = { ...busy, updatedAt: STALE };
  const archiveSession = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("session_busy"));
  let now = NOW;
  const sweep = createAutoArchiver({ archiveSession }, { now: () => now });

  expect(await sweep(picture(busy))).toBe(0);
  now += 5_000;
  expect(await sweep(picture(busy))).toBe(0);
  expect(archiveSession.mock.calls).toEqual([[busy.path, true]]);
  expect(await sweep(picture(updated))).toBe(0);
  expect(archiveSession).toHaveBeenCalledTimes(2);
  expect(await sweep(picture(busy))).toBe(0);
  expect(archiveSession).toHaveBeenCalledTimes(2);

  now = NOW + COOLDOWN_MS;
  archiveSession.mockResolvedValueOnce(undefined);
  expect(await sweep(picture(busy))).toBe(1);
  expect(archiveSession).toHaveBeenNthCalledWith(3, busy.path, true);
});

test("applies the live preference and skips overlapping sweeps", async () => {
  const pending = Promise.withResolvers<void>();
  const archiveSession = vi.fn(() => pending.promise);
  const sweep = createAutoArchiver({ archiveSession }, { now: () => NOW });
  const snapshot = picture(row("old"), row("other"));
  const preferenceChanged = vi.fn();
  const unsubscribe = subscribeAutoArchive(preferenceChanged);
  try {
    expect(autoArchiveEnabled()).toBe(true);
    const started = sweep(snapshot);
    expect(await sweep(snapshot)).toBe(0);
    expect(archiveSession).toHaveBeenCalledTimes(1);

    setAutoArchiveEnabled(false);
    expect(preferenceChanged).toHaveBeenCalledTimes(1);
    expect(autoArchiveEnabled()).toBe(false);
    expect(localStorage.getItem("cgs.autoArchive")).toBe("false");
    pending.resolve();
    expect(await started).toBe(1);
    expect(await sweep(snapshot)).toBe(0);
    expect(archiveSession).toHaveBeenCalledTimes(1);

    setAutoArchiveEnabled(true);
    expect(await sweep(snapshot)).toBe(2);
    expect(archiveSession).toHaveBeenCalledTimes(3);
  } finally {
    unsubscribe();
  }
});

test("refreshes the sidebar once after archiving and waits for the first child snapshot", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const children = Promise.withResolvers<ChildStatus[]>();
  const stale = row("old");
  const live = row("live");
  const initial = picture(stale, live).workspaces;
  const sessions = vi.fn<() => Promise<Workspace[]>>()
    .mockResolvedValueOnce(initial)
    .mockResolvedValue(picture(live).workspaces);
  const archiveSession = vi.fn(async () => {});
  const runtime = new AppRuntime({
    connect: () => fakeTransport().transport,
    host: { ...fakeHost, sessions, children: () => children.promise, archiveSession },
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.workspaces).toEqual(initial);
    expect(archiveSession).not.toHaveBeenCalled();

    children.resolve([{ ...childA, sessionPath: live.path }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(archiveSession.mock.calls).toEqual([[stale.path, true]]);
    expect(runtime.workspaces).toEqual(picture(live).workspaces);
    expect(sessions).toHaveBeenCalledTimes(2);
  } finally {
    runtime.dispose();
  }
});

test.each(["unsupported host", "torn-out tab window"])("leaves stale sidebar sessions alone in a %s", async (mode) => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const archiveSession = vi.fn(async () => {});
  const workspaces = picture(row("old", 1)).workspaces;
  const sessions = vi.fn(async () => workspaces);
  const tabWindow = mode === "torn-out tab window";
  const runtime = new AppRuntime({
    connect: () => fakeTransport().transport,
    host: { ...fakeHost, sessions, ...(tabWindow ? { archiveSession } : {}) },
    tabWindow,
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.workspaces).toEqual(workspaces);
    expect(sessions).toHaveBeenCalledTimes(1);
    expect(archiveSession).not.toHaveBeenCalled();
  } finally {
    runtime.dispose();
  }
});
