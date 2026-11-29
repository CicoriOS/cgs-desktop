import { expect, test, vi } from "vitest";
import { compareCliVersions, createCoreUpdate } from "../../desktop/core-update.mjs";

const RELEASE_API = "https://api.github.com/repos/CicoriOS/cgscli/releases/latest";

/** A GitHub that answers the release API with `tag`, or is unreachable when `tag` is undefined. */
function github(tag) {
  return vi.fn(async (url) => {
    if (tag === undefined) throw new TypeError("fetch failed");
    if (url !== RELEASE_API) throw new Error(`unexpected ${url}`);
    return new Response(JSON.stringify({ tag_name: tag, draft: false, prerelease: false }));
  });
}

function fakeSync(state) {
  const listeners = new Set();
  return {
    state: () => state,
    subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    publish(next) {
      state = next;
      for (const listener of listeners) listener(state);
    },
    upgrade: vi.fn(),
  };
}
const ready = { phase: "ready", version: "19.2.1-cgs.5.6", managed: true };

test("versions compare number by number, not as text", () => {
  expect(compareCliVersions("19.2.1-cgs.5.10", "19.2.1-cgs.5.9")).toBeGreaterThan(0);
  expect(compareCliVersions("19.2.1-cgs.5.7", "19.2.1-cgs.5.7")).toBe(0);
  expect(compareCliVersions("19.2.1-cgs.5", "19.2.1-cgs.5.1")).toBeLessThan(0);
  expect(compareCliVersions("19.3.0-cgs.1", "19.2.1-cgs.5.7")).toBeGreaterThan(0);
});

test("a newer release is announced; an equal or older one is not", async () => {
  const newer = createCoreUpdate({ sync: fakeSync(ready), fetch: github("v19.2.1-cgs.5.7") });
  expect(await newer.check()).toEqual({ phase: "available", current: "19.2.1-cgs.5.6", latest: "19.2.1-cgs.5.7" });
  const same = createCoreUpdate({ sync: fakeSync(ready), fetch: github("v19.2.1-cgs.5.6") });
  expect((await same.check()).phase).toBe("current");
  const older = createCoreUpdate({ sync: fakeSync(ready), fetch: github("v19.2.1-cgs.5.5") });
  expect((await older.check()).phase).toBe("current");
});

test("a CLI the user installed is never checked", async () => {
  const fetch = github("v19.2.1-cgs.5.7");
  const update = createCoreUpdate({ sync: fakeSync({ ...ready, managed: false }), fetch });
  expect((await update.check()).phase).toBe("unmanaged");
  expect(fetch).not.toHaveBeenCalled();
});

test("the startup check is silent on failure, a manual one reports it", async () => {
  const sync = fakeSync({ phase: "checking" });
  const update = createCoreUpdate({ sync, fetch: github(undefined), autoCheck: async () => true });
  update.start();
  sync.publish(ready);
  await vi.waitFor(() => expect(update.status()).toEqual({ phase: "idle", current: "19.2.1-cgs.5.6" }));
  expect(await update.check()).toMatchObject({ phase: "error", error: "offline" });
});

test("with automatic checks off the startup does not touch the network", async () => {
  const fetch = github("v19.2.1-cgs.5.7");
  const sync = fakeSync(ready);
  createCoreUpdate({ sync, fetch, autoCheck: async () => false }).start();
  await Promise.resolve();
  await Promise.resolve();
  expect(fetch).not.toHaveBeenCalled();
});

test("only the user's upgrade installs: it needs a known newer version, stops the host and reports the result", async () => {
  const sync = fakeSync(ready);
  const stopHost = vi.fn(async () => {});
  const onHostStopped = vi.fn();
  sync.upgrade.mockImplementation(async ({ version, beforeInstall }) => {
    await beforeInstall();
    return { phase: "ready", version, managed: true };
  });
  const update = createCoreUpdate({ sync, fetch: github("v19.2.1-cgs.5.7"), stopHost, onHostStopped });
  expect((await update.upgrade()).phase).toBe("idle");
  expect(sync.upgrade).not.toHaveBeenCalled();
  await update.check();
  expect(await update.upgrade()).toMatchObject({ phase: "current", current: "19.2.1-cgs.5.7" });
  expect(sync.upgrade).toHaveBeenCalledWith(expect.objectContaining({ version: "19.2.1-cgs.5.7" }));
  expect(stopHost).toHaveBeenCalledTimes(1);
  expect(onHostStopped).toHaveBeenCalledTimes(1);
});

test("a declined or failed upgrade does not claim success", async () => {
  const sync = fakeSync(ready);
  const update = createCoreUpdate({ sync, fetch: github("v19.2.1-cgs.5.7"), stopHost: async () => {}, onHostStopped: () => {} });
  await update.check();
  sync.upgrade.mockResolvedValueOnce(ready);
  expect((await update.upgrade()).phase).toBe("available");
  sync.upgrade.mockResolvedValueOnce({ phase: "error", code: "cli_version_unavailable" });
  expect(await update.upgrade()).toMatchObject({ phase: "error", error: "cli_version_unavailable" });
});
