// Desktop update state and downloads with fake release, PoW, and electron-updater endpoints.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createUpdater, reduceStatus } from "../../desktop/updater.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cgs-updater-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeApp({ packaged = true } = {}) {
  const root = tempDir();
  return {
    isPackaged: packaged,
    getVersion: () => "0.3.0",
    getPath: () => root,
    getPreferredSystemLanguages: () => ["en"],
    root,
  };
}

class FakeUpdater extends EventEmitter {
  checks = 0;
  downloads = 0;
  installed = [];
  info = { version: "0.4.0" };
  setFeedURL = vi.fn();
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  async checkForUpdates() {
    this.checks += 1;
    this.emit("checking-for-update");
    this.emit("update-available", this.info);
    return {};
  }
  async downloadUpdate() {
    this.downloads += 1;
    this.emit("download-progress", { percent: 42.4 });
    this.emit("update-downloaded", { version: "0.4.0" });
  }
  quitAndInstall(silent, force) {
    this.installed.push([silent, force]);
  }
}

test("electron-updater events become the renderer phases", () => {
  const idle = { phase: "idle" };
  expect(reduceStatus(idle, "update-available", { version: "0.4.0" })).toEqual({ phase: "available", version: "0.4.0", percent: 0 });
  expect(reduceStatus({ phase: "available", version: "0.4.0" }, "download-progress", { percent: 42.4 })).toEqual({ phase: "downloading", version: "0.4.0", percent: 42 });
  expect(reduceStatus({ phase: "downloading", version: "0.4.0" }, "update-downloaded", { version: "0.4.0" })).toEqual({ phase: "downloaded", version: "0.4.0", percent: 100 });
  expect(reduceStatus(idle, "update-not-available")).toEqual({ phase: "idle" });
  expect(reduceStatus({ phase: "downloaded", version: "0.4.0", percent: 100 }, "error", new Error("late"))).toMatchObject({ phase: "downloaded" });
  expect(reduceStatus(idle, "error", new Error("offline"))).toEqual({ phase: "error", error: "offline" });
  const feed = new Error("Cannot parse releases feed: Error: Unable to find latest version on GitHub (https://github.com/x/releases/latest), please ensure a production release exists: Error: net::ERR_CONNECTION_TIMED_OUT\n    at newError\nXML: <?xml");
  expect(reduceStatus(idle, "error", feed)).toEqual({ phase: "error", error: "net::ERR_CONNECTION_TIMED_OUT" });
  expect(reduceStatus(idle, "error", new Error(`${"x".repeat(300)}\nsecond line`)).error).toHaveLength(120);
});

test("a development run checks without a network or a download", async () => {
  const app = fakeApp({ packaged: false });
  const updater = new FakeUpdater();
  updater.checkForUpdates = () => {
    throw new Error("must not check in development");
  };
  const api = createUpdater({ app, autoUpdater: updater, env: {}, settingsFile: path.join(app.root, "desktop.json") });
  await expect(api.check()).resolves.toEqual({ version: "0.3.0" });
  await api.download();
  expect(api.status()).toEqual({ phase: "idle" });
  expect(api.enabled()).toBe(false);
});

test("check, download and install follow the user's clicks", async () => {
  const app = fakeApp();
  const updater = new FakeUpdater();
  const shutdownHost = vi.fn(async () => {});
  const requestHost = vi.fn(async () => ({ status: 200, body: { children: [{ id: "c1", ring: "work" }] } }));
  const dialog = { showMessageBox: vi.fn(async () => ({ response: 0 })) };
  const api = createUpdater({ app, autoUpdater: updater, platform: "linux", requestHost, dialog, shutdownHost, env: {}, settingsFile: path.join(app.root, "desktop.json") });

  await expect(api.check()).resolves.toEqual({ version: "0.3.0", available: "0.4.0" });
  expect(api.status()).toMatchObject({ phase: "available", version: "0.4.0" });
  await api.download();
  expect(api.status()).toEqual({ phase: "downloaded", version: "0.4.0", percent: 100 });
  await api.install();
  expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
  expect(shutdownHost).toHaveBeenCalledTimes(1);
  expect(updater.installed).toEqual([[false, true]]);
});

test("cancelling the running-sessions warning keeps the app running", async () => {
  const app = fakeApp();
  const updater = new FakeUpdater();
  const shutdownHost = vi.fn(async () => {});
  const dialog = { showMessageBox: vi.fn(async () => ({ response: 1 })) };
  const api = createUpdater({
    app,
    autoUpdater: updater,
    platform: "linux",
    requestHost: async () => ({ status: 200, body: { children: [{ id: "c1", ring: "think" }] } }),
    dialog,
    shutdownHost,
    env: {},
    settingsFile: path.join(app.root, "desktop.json"),
  });
  await api.check();
  await api.download();
  await api.install();
  expect(shutdownHost).not.toHaveBeenCalled();
  expect(updater.installed).toEqual([]);
});

test("the auto-check setting is stored next to the resident settings", async () => {
  const app = fakeApp({ packaged: false });
  const file = path.join(app.root, "desktop.json");
  const api = createUpdater({ app, autoUpdater: new FakeUpdater(), env: {}, settingsFile: file });
  expect(await api.getAutoCheck()).toBe(true);
  await api.setAutoCheck(false);
  expect(await api.getAutoCheck()).toBe(false);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ autoCheck: false });
});

const archive = "https://archive.test";
const tag = "v0.4.0";
const sessionHeader = "X-Archive-Download-Session";
const releaseApi = `${archive}/repos/CicoriOS/cgs-desktop/releases/latest`;
const assetUrl = (name) => `${archive}/desktop/${tag}/${encodeURIComponent(name)}`;
const githubUrl = (name) => `https://github.com/CicoriOS/cgs-desktop/releases/download/${tag}/${encodeURIComponent(name)}`;
const problem = (code, fields) => Response.json({ error: { code, ...fields } }, { status: 403 });
const powRequired = (file) => problem("download_pow_required", { tag, file, challenge_url: "/desktop/pow/challenge" });

function proofExchange(file) {
  let challenges = 0;
  let verifies = 0;
  const expiry = () => new Date(Date.now() + 60_000).toISOString();
  const challengeUrl = `${archive}/desktop/pow/challenge`;
  const verifyUrl = `${archive}/desktop/pow/verify`;
  return {
    challengeUrl,
    verifyUrl,
    fetch(url, init) {
      const args = JSON.parse(init.body);
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("error");
      expect(init.headers).not.toHaveProperty(sessionHeader);
      if (url === challengeUrl) {
        expect(args).toEqual({ tag, file });
        challenges += 1;
        return Response.json({ challenge: `v1.challenge-${challenges}.signature`, difficulty: 9, expires_at: expiry() });
      }
      expect(url).toBe(verifyUrl);
      const challenge = `v1.challenge-${challenges}.signature`;
      expect(args).toEqual({ tag, file, challenge, fp_hash: "cgs-desktop", nonce: expect.stringMatching(/^\d+$/) });
      const digest = createHash("sha256").update(`${challenge}:cgs-desktop:${args.nonce}`).digest();
      expect(digest[0]).toBe(0);
      expect(digest[1]).toBeLessThan(128);
      verifies += 1;
      return Response.json({ token: `token-${verifies}`, expires_at: expiry() });
    },
  };
}

test.each([
  [{ CGS_ARCHIVE_URL: " https://environment.test/// " }, "http://settings.test/", "https://options.test", "https://environment.test"],
  [{ CGS_ARCHIVE_URL: "file:///bad" }, " http://settings.test/ ", "https://options.test", "http://settings.test"],
  [{}, "not a URL", "https://options.test/", "https://options.test"],
  [{}, null, "ftp://options.test", "https://dl.cnklp.cn"],
])("sets the generic feed using valid overrides in precedence order (%j, %s, %s)", (env, setting, option, expected) => {
  const app = fakeApp();
  const updater = new FakeUpdater();
  const settingsFile = path.join(app.root, "desktop.json");
  writeFileSync(settingsFile, JSON.stringify({ archiveBaseUrl: setting }));
  createUpdater({ app, autoUpdater: updater, platform: "linux", env, settingsFile, archiveBaseUrl: option });
  expect(updater.setFeedURL).toHaveBeenCalledExactlyOnceWith({ provider: "generic", url: `${expected}/desktop` });
});

test("writing auto-check preserves the local archive URL override", async () => {
  const app = fakeApp({ packaged: false });
  const settingsFile = path.join(app.root, "desktop.json");
  writeFileSync(settingsFile, JSON.stringify({ archiveBaseUrl: archive }));
  const api = createUpdater({ app, env: {}, settingsFile });
  await api.setAutoCheck(false);
  expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toMatchObject({ autoCheck: false, archiveBaseUrl: archive });
});

test.each([
  ["win32", "CGS Setup.exe"],
  ["linux", "CGS x64.AppImage"],
])("%s follows overseas routing without solving PoW or passing a session", async (platform, name) => {
  const app = fakeApp();
  const updater = new FakeUpdater();
  updater.info.files = [{ url: `${tag}/${encodeURIComponent(name)}` }];
  updater.requestHeaders = { [sessionHeader]: "stale" };
  const downloadUpdate = vi.spyOn(updater, "downloadUpdate").mockImplementation(async () => {
    expect(updater.requestHeaders).toEqual({});
  });
  const fetch = vi.fn(async () => new Response(null, { status: 301, headers: { Location: githubUrl(name) } }));
  const api = createUpdater({ app, autoUpdater: updater, platform, env: {}, archiveBaseUrl: archive, fetch });
  await api.check();
  await api.download();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(assetUrl(name), { method: "HEAD", redirect: "manual", headers: {} });
  expect(downloadUpdate).toHaveBeenCalledOnce();
});

test.each([401, 403])("the generic feed retries an installer HTTP %i once with a fresh proof", async (statusCode) => {
  const app = fakeApp();
  const updater = new FakeUpdater();
  const name = "CGS x64.AppImage";
  updater.info.path = `${tag}/${encodeURIComponent(name)}`;
  updater.netSession = { webRequest: { onBeforeSendHeaders: vi.fn() } };
  const headers = [];
  const originalDownload = updater.downloadUpdate.bind(updater);
  vi.spyOn(updater, "downloadUpdate").mockImplementation(async () => {
    headers.push(updater.requestHeaders);
    if (headers.length === 1) {
      const error = statusCode === 403
        ? new Error(`Cannot download "${assetUrl(name)}", status 403: Forbidden`)
        : Object.assign(new Error("expired session"), { statusCode });
      updater.emit("error", error);
      throw error;
    }
    await originalDownload();
  });
  const proof = proofExchange(name);
  const fetch = vi.fn(async (url, init) => {
    if (init.method === "POST") return proof.fetch(url, init);
    expect(url).toBe(assetUrl(name));
    expect(init.redirect).toBe("manual");
    expect(init.headers).not.toHaveProperty(sessionHeader);
    return init.method === "HEAD" ? new Response(null, { status: 403 }) : powRequired(name);
  });
  const api = createUpdater({ app, autoUpdater: updater, platform: "linux", env: {}, archiveBaseUrl: archive, fetch });
  const phases = [];
  api.subscribe(({ phase }) => phases.push(phase));
  await api.check();
  await api.download();
  expect(headers).toEqual([{ [sessionHeader]: "token-1" }, { [sessionHeader]: "token-2" }]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    assetUrl(name), assetUrl(name), proof.challengeUrl, proof.verifyUrl,
    assetUrl(name), assetUrl(name), proof.challengeUrl, proof.verifyUrl,
  ]);
  expect(phases).not.toContain("error");
  expect(api.status().phase).toBe("downloaded");
  expect(updater.requestHeaders).toEqual({});

  const [[guard]] = updater.netSession.webRequest.onBeforeSendHeaders.mock.calls;
  const pass = vi.fn();
  guard({ url: assetUrl(name), requestHeaders: { [sessionHeader]: "token-2", Range: "bytes=0-10" } }, pass);
  expect(pass).toHaveBeenLastCalledWith({ requestHeaders: { [sessionHeader]: "token-2", Range: "bytes=0-10" } });
  guard({ url: githubUrl(name), requestHeaders: { [sessionHeader.toLowerCase()]: "token-2", Range: "bytes=0-10" } }, pass);
  expect(pass).toHaveBeenLastCalledWith({ requestHeaders: { Range: "bytes=0-10" } });
});

test("PoW challenge routing can switch to overseas while the installer is being probed", async () => {
  const app = fakeApp();
  const updater = new FakeUpdater();
  const name = "CGS.exe";
  updater.info.path = `${tag}/${name}`;
  const fetch = vi.fn(async (_url, init) => init.method === "POST"
    ? problem("pow_not_required_overseas")
    : powRequired(name));
  const api = createUpdater({ app, autoUpdater: updater, platform: "win32", env: {}, archiveBaseUrl: archive, fetch });
  await api.check();
  await api.download();
  expect(updater.downloads).toBe(1);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([assetUrl(name), `${archive}/desktop/pow/challenge`]);
  expect(updater.requestHeaders).toEqual({});
});

test("a valid cached session is reused only for the asset that earned it", async () => {
  const app = fakeApp();
  const updater = new FakeUpdater();
  const name = "CGS.exe";
  updater.info.path = `${tag}/${name}`;
  const downloadUpdate = vi.spyOn(updater, "downloadUpdate").mockRejectedValue(new Error("disconnected"));
  const proof = proofExchange(name);
  const fetch = vi.fn(async (url, init) => {
    if (init.method === "POST") return proof.fetch(url, init);
    if (url === assetUrl(name) && !init.headers[sessionHeader]) return powRequired(name);
    return new Response(null, { status: 200 });
  });
  const api = createUpdater({ app, autoUpdater: updater, platform: "win32", env: {}, archiveBaseUrl: archive, fetch });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await api.check();
    await expect(api.download()).rejects.toThrow("disconnected");
  }
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([assetUrl(name), proof.challengeUrl, proof.verifyUrl, assetUrl(name)]);
  expect(fetch).toHaveBeenLastCalledWith(assetUrl(name), { method: "HEAD", redirect: "manual", headers: { [sessionHeader]: "token-1" } });

  const next = "different.exe";
  updater.info.path = `${tag}/${next}`;
  downloadUpdate.mockResolvedValue(undefined);
  await api.check();
  await api.download();
  expect(fetch).toHaveBeenLastCalledWith(assetUrl(next), { method: "HEAD", redirect: "manual", headers: {} });
});

const dmgName = "CGS Desktop arm64.dmg";
const macRelease = (assets, overrides) => ({ tag_name: tag, draft: false, prerelease: false, assets, ...overrides });
const dmgAsset = (name = dmgName, size = 8) => ({ name, size, browser_download_url: assetUrl(name) });

test("macOS checks releases, streams a proof-gated DMG after retry, and opens it without quitting", async () => {
  const app = fakeApp();
  const autoUpdater = new FakeUpdater();
  const openPath = vi.fn(async () => "");
  const showItemInFolder = vi.fn();
  const shutdownHost = vi.fn();
  const requestHost = vi.fn();
  const proof = proofExchange(dmgName);
  const getDmg = vi.fn((token) => {
    if (token === "token-1") return new Response(null, { status: 401 });
    expect(token).toBe("token-2");
    return new Response(new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode("test"));
        controller.enqueue(encoder.encode("-dmg"));
        controller.close();
      },
    }));
  });
  const fetch = vi.fn(async (url, init) => {
    if (url === releaseApi) return Response.json(macRelease([dmgAsset("CGS x64.dmg"), dmgAsset()]));
    if (init.method === "POST") return proof.fetch(url, init);
    expect(url).toBe(assetUrl(dmgName));
    expect(init.redirect).toBe("manual");
    if (init.method === "HEAD") return new Response(null, { status: 403 });
    return init.headers[sessionHeader] ? getDmg(init.headers[sessionHeader]) : powRequired(dmgName);
  });
  const shell = { openPath, showItemInFolder };
  const api = createUpdater({ app, autoUpdater, shell, requestHost, shutdownHost, platform: "darwin", env: {}, archiveBaseUrl: archive, fetch });
  const statuses = [];
  api.subscribe((status) => statuses.push(status));
  expect(api.enabled()).toBe(true);
  await expect(api.check()).resolves.toEqual({ version: "0.3.0", available: "0.4.0" });
  expect(api.status()).toEqual({ phase: "available", version: "0.4.0", percent: 0, manualInstall: true });
  await api.download();
  const downloadedPath = path.join(app.root, dmgName);
  expect(readFileSync(downloadedPath, "utf8")).toBe("test-dmg");
  expect(readdirSync(app.root)).toEqual([dmgName]);
  expect(statuses).toContainEqual({ phase: "downloading", version: "0.4.0", percent: 50, manualInstall: true });
  expect(api.status()).toEqual({ phase: "downloaded", version: "0.4.0", percent: 100, manualInstall: true, downloadedPath });
  expect(getDmg.mock.calls).toEqual([["token-1"], ["token-2"]]);
  await api.install();
  expect(openPath).toHaveBeenCalledExactlyOnceWith(downloadedPath);
  expect(showItemInFolder).not.toHaveBeenCalled();
  openPath.mockResolvedValueOnce("Cannot mount disk image");
  await api.install();
  expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(downloadedPath);
  expect(requestHost).not.toHaveBeenCalled();
  expect(shutdownHost).not.toHaveBeenCalled();
  expect(autoUpdater.setFeedURL).not.toHaveBeenCalled();
  expect(autoUpdater.downloads).toBe(0);
  expect(autoUpdater.installed).toEqual([]);
});

test.each([
  macRelease([dmgAsset()], { tag_name: "v0.3.0" }),
  macRelease([dmgAsset()], { tag_name: "v0.2.42" }),
  macRelease([dmgAsset()], { prerelease: true }),
  macRelease([dmgAsset()], { draft: true }),
  macRelease([dmgAsset(), dmgAsset("alternate-arm64.dmg")]),
  macRelease([dmgAsset("../unsafe.dmg")]),
])("macOS offers only newer stable releases with an unambiguous DMG", async (release) => {
  const app = fakeApp();
  const fetch = vi.fn(async () => Response.json(release));
  const api = createUpdater({ app, platform: "darwin", env: {}, archiveBaseUrl: archive, fetch });
  await expect(api.check()).resolves.toEqual({ version: "0.3.0", available: undefined });
  expect(api.status()).toEqual({ phase: "idle" });
  await api.download();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(releaseApi);
});

test("an overseas macOS download does not send a session and discards a partial file on size mismatch", async () => {
  const app = fakeApp();
  const name = "CGS.dmg";
  const fetch = vi.fn(async (url, init) => {
    if (url === releaseApi) return Response.json(macRelease([dmgAsset(name)]));
    expect(url).toBe(assetUrl(name));
    expect(init.headers).not.toHaveProperty(sessionHeader);
    if (init.method === "HEAD") return new Response(null, { status: 301, headers: { Location: githubUrl(name) } });
    expect(init.redirect).toBe("follow");
    return new Response("partial");
  });
  const api = createUpdater({ app, platform: "darwin", env: {}, archiveBaseUrl: archive, fetch });
  await api.check();
  await expect(api.download()).rejects.toThrow("DMG download size mismatch");
  expect(api.status().phase).toBe("error");
  expect(readdirSync(app.root)).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(3);
});
