import { IDBFactory } from "fake-indexeddb";
import { addBrowser, createDeviceCredentials, createPasswordVerifier, DeviceSession, fromBase64, revokeBrowser, toBase64, type DeviceCredentials, type WireMessage } from "@cgs/wire";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ConnectView } from "../src/connect/ConnectView";
import { RelayConnection, type Phase, type RelayDeps } from "../src/connect/connection";
import { MissingPage } from "../src/connect/screens";
import { setLocale, t } from "../src/i18n";
import { setTheme } from "../src/ui/theme";
import { childA, tick } from "./core/fake";

vi.setConfig({ testTimeout: 30_000 });

const PASSWORD = "correct horse battery";
const SID = "sid-1";

/** The device end of one relay session, built on the same wire library the daemon uses. */
class FakeDevice {
  readonly seen: WireMessage[] = [];
  session: DeviceSession;
  constructor(public credentials: DeviceCredentials, private readonly out: (payload: Uint8Array) => void, private readonly onFrame: (m: WireMessage, d: FakeDevice) => void, private readonly greeting: WireMessage) {
    this.session = new DeviceSession({ credentials: this.credentials });
  }
  async receive(payload: Uint8Array): Promise<void> {
    const step = await this.session.receive(payload);
    for (const e of step.events) {
      if (e.type === "registered") this.credentials = addBrowser(this.credentials, e.browser);
      if (e.type === "message") {
        this.seen.push(e.message);
        this.onFrame(e.message, this);
      }
    }
    for (const o of step.outgoing) this.out(o);
    if (step.events.some((e) => e.type === "authenticated")) await this.say(this.greeting);
  }
  async say(m: WireMessage): Promise<void> {
    for (const o of await this.session.send(m)) this.out(o);
  }
}

class FakeSocket {
  static readonly OPEN = 1;
  readyState = 1;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string, private readonly toDevice: (text: string) => void) {}
  send(text: string) {
    this.sent.push(text);
    this.toDevice(text);
  }
  close() {
    this.readyState = 3;
  }
  deliver(env: unknown) {
    this.onmessage?.({ data: JSON.stringify(env) });
  }
  drop(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

interface World {
  idb: IDBFactory;
  credentials: DeviceCredentials;
  sockets: FakeSocket[];
  devices: FakeDevice[];
  refreshStatus: number;
  ticketStatus: number;
  onFrame: (m: WireMessage, d: FakeDevice) => void;
  /** What the device says once a browser is authenticated: control, or busy. */
  greeting: WireMessage;
  /** The page's clock, which the fingerprint window reads. */
  clock: number;
  /** A device from before the key announcement: its challenge carries no key. */
  outdated: boolean;
  /** How many of the next sockets never get a relay session (a link that dies before it starts). */
  silent: number;
  needsRefresh?: boolean;
}

const open: RelayConnection[] = [];
const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  for (const c of open.splice(0)) c.close();
  vi.unstubAllGlobals();
  setLocale("system");
  setTheme("system");
});

async function world(): Promise<World> {
  return { idb: new IDBFactory(), credentials: createDeviceCredentials(await createPasswordVerifier(PASSWORD)), sockets: [], devices: [], refreshStatus: 200, ticketStatus: 200, onFrame: () => {}, greeting: { k: "hello", proto: 1 }, clock: 1_000_000, outdated: false, silent: 0 };
}

function relayDeps(w: World, device: string, userId: string): RelayDeps {
  let seq = 0;
  let authed = !(w.needsRefresh ?? w.refreshStatus !== 200);
  return {
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (url.endsWith("/cgi/auth/refresh")) {
        if (w.refreshStatus === 200) {
          authed = true;
          return json(200, { user_id: Number(userId), expires_in: 900 });
        }
        return json(w.refreshStatus, { error: { code: "unauthorized" } });
      }
      if (!url.endsWith("/cgi/remote/tickets")) return json(404, { error: "Invalid URL" });
      if (!authed) return json(401, { error: { code: "unauthorized" } });
      if (w.ticketStatus === 409) return json(409, { error: { code: "remote_disabled" } });
      return w.ticketStatus === 200 ? json(200, { ticket: "T", expires_in: 60 }) : json(w.ticketStatus, { error: { code: "forbidden" } });
    }) as typeof fetch,
    createSocket: (url) => {
      let socket!: FakeSocket;
      const device = new FakeDevice(
        w.credentials,
        (payload) => queueMicrotask(() => socket.deliver({ v: 1, type: "data", sid: SID, seq: seq++, payload: toBase64(w.outdated && payload[0] === 0x02 ? payload.slice(0, -32) : payload) })),
        (m, d) => w.onFrame(m, d),
        w.greeting,
      );
      let chain = Promise.resolve();
      socket = new FakeSocket(url, (text) => {
        const env = JSON.parse(text) as { payload: string };
        const bytes = fromBase64(env.payload);
        chain = chain.then(() => device.receive(bytes)).then(() => void (w.credentials = device.credentials));
      });
      w.sockets.push(socket);
      w.devices.push(device);
      if (w.silent > 0) w.silent--;
      else queueMicrotask(() => socket.deliver({ v: 1, type: "ctl", sid: SID, seq: seq++, payload: { op: "open" } }));
      return socket as unknown as WebSocket;
    },
    idb: w.idb,
    origin: new URL(`https://cgs.example/connect/${userId}/${device}`),
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/150.0",
    setTimeout: (fn) => setTimeout(fn, 5),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    now: () => w.clock,
  };
}

function connect(w: World, device = "7", userId = "42"): RelayConnection {
  const c = new RelayConnection(userId, device, relayDeps(w, device, userId));
  open.push(c);
  return c;
}

async function until(c: RelayConnection, phase: Phase): Promise<void> {
  const deadline = Date.now() + 8000;
  while (c.getSnapshot().phase !== phase) {
    if (Date.now() > deadline) throw new Error(`stuck in ${c.getSnapshot().phase}, wanted ${phase}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** The first connection as a user does it: read the fingerprint, confirm it, then type the password. */
async function pair(c: RelayConnection): Promise<void> {
  await c.start();
  await until(c, "fingerprint");
  c.confirm();
  await until(c, "password");
  c.password(PASSWORD);
  await until(c, "ready");
}

function viewDom() {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.defineProperty(document, "visibilityState", { value: "visible" });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const doc = document as unknown as Document;
  const root = createRoot(doc.getElementById("root")!);
  roots.push(root);
  return { window, doc, root };
}

async function waitForView(check: () => void) {
  await vi.waitFor(async () => {
    await act(tick);
    check();
  }, { interval: 1, timeout: 2000 });
}

async function startLiveView() {
  const w = await world();
  const paired = connect(w);
  await pair(paired);
  paired.close();
  w.onFrame = (m, d) => {
    if (m.k === "req") {
      const body = m.path === "/api/info" ? { cwd: childA.cwd }
        : m.path === "/api/children" ? { children: [childA] }
        : m.path === "/api/sessions" ? { workspaces: [{ cwd: childA.cwd, sessions: [] }] } : null;
      void d.say({ k: "res", id: m.id, status: body ? 200 : 404, body });
    } else if (m.k === "open") {
      void d.say({ k: "ready", cid: m.cid });
    } else if (m.k === "frame") {
      const { id, type } = JSON.parse(m.text) as { id: string; type: string };
      const data = type === "get_history_page" ? { entries: [] } : {};
      void d.say({ k: "frame", cid: m.cid, text: JSON.stringify({ id, type: "response", command: type, success: true, data }) });
    }
  };
  const deps = relayDeps(w, "7", "42");
  const dom = viewDom();
  vi.stubGlobal("location", deps.origin);
  vi.stubGlobal("indexedDB", deps.idb);
  vi.stubGlobal("fetch", deps.fetch);
  vi.stubGlobal("WebSocket", Object.assign(function (url: string) { return deps.createSocket(url); }, { OPEN: FakeSocket.OPEN }));
  await act(async () => dom.root.render(createElement(ConnectView, { userId: "42", deviceId: "7" })));
  await waitForView(() => {
    expect(dom.doc.querySelector("#composer textarea")).not.toBeNull();
    expect(w.devices.at(-1)!.seen.some((m) => m.k === "frame" && JSON.parse(m.text).type === "get_history_page")).toBe(true);
  });
  return { ...dom, w };
}

test("a reconnect keeps the live app, draft and paste card mounted, but pauses sending", async () => {
  const { doc, window, w } = await startLiveView();
  const app = doc.getElementById("app");
  const composer = doc.getElementById("composer")!;
  const area = composer.querySelector("textarea")!;
  const send = doc.getElementById("send")!;
  const draft = "Unsaved test draft";
  await act(async () => {
    await w.devices.at(-1)!.say({
      k: "frame",
      cid: childA.id,
      text: JSON.stringify({ type: "extension_ui_request", method: "set_editor_text", text: draft }),
    });
    await tick();
  });
  await waitForView(() => expect(area.value).toBe(draft));
  const paste = Object.assign(new window.Event("paste", { bubbles: true, cancelable: true }), {
    clipboardData: { files: [], getData: () => "long clipboard content\n".repeat(12) },
  });
  await act(async () => { area.dispatchEvent(paste); });
  const card = doc.querySelector(".att-paste-preview");
  expect(card).not.toBeNull();
  expect(send.hasAttribute("disabled")).toBe(false);

  await act(async () => w.sockets.at(-1)!.drop(4410));
  expect(doc.querySelector(".connect-banner")?.textContent).toBe(t("connect.reconnecting.banner"));
  expect(doc.getElementById("app")).toBe(app);
  expect(doc.querySelector("#composer textarea")).toBe(area);
  expect(doc.querySelector(".att-paste-preview")).toBe(card);
  expect(send.hasAttribute("disabled")).toBe(true);
  await act(async () => { composer.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
  expect(area.value).toBe(draft);

  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await waitForView(() => expect(doc.querySelector(".connect-banner")).toBeNull());
  expect(doc.getElementById("composer")).toBe(composer);
  expect(area.value).toBe(draft);
  expect(doc.querySelector(".att-paste-preview")).toBe(card);
  expect(send.hasAttribute("disabled")).toBe(false);

  await act(async () => w.sockets.at(-1)!.drop(4401));
  expect(doc.getElementById("app")).toBeNull();
  expect(doc.querySelector(".connect-card h1")?.textContent).toBe(t("connect.login.title"));
});

test("a revoked saved browser returns a previously live app to the gate", async () => {
  const { doc, window, w } = await startLiveView();
  w.credentials = revokeBrowser(w.credentials, w.credentials.browsers[0]!.id);
  await act(async () => {
    w.sockets.at(-1)!.drop(1006);
    window.dispatchEvent(new window.Event("online"));
  });
  await waitForView(() => expect(doc.querySelector(".connect-card h1")?.textContent).toBe(t("connect.revoked.title")));
  expect(doc.getElementById("app")).toBeNull();
});

test("the gate switches language and light/dark theme without leaving the page", async () => {
  const { doc, root } = viewDom();
  setLocale("en");
  setTheme("light");
  await act(async () => root.render(createElement(MissingPage)));
  const card = doc.querySelector(".connect-card");
  const lang = doc.querySelector<HTMLButtonElement>(".connect-controls .lang")!;
  const theme = doc.querySelector<HTMLButtonElement>(".connect-theme")!;
  expect(lang.textContent).toBe("中");
  expect(card?.querySelector("h1")?.textContent).toBe(t("connect.missing.title"));
  await act(async () => lang.click());
  expect(doc.documentElement.lang).toBe("zh-CN");
  expect(lang.textContent).toBe("EN");
  expect(card?.querySelector("h1")?.textContent).toBe(t("connect.missing.title"));
  expect(theme.getAttribute("aria-label")).toBe(t("connect.theme.toggle"));
  await act(async () => theme.click());
  expect(doc.documentElement.dataset.theme).toBe("dark");
  await act(async () => theme.click());
  expect(doc.documentElement.dataset.theme).toBe("light");
  expect(doc.querySelector(".connect-card")).toBe(card);
});

test("first connection: fingerprint to confirm, then the password, then the host API works end to end", async () => {
  const w = await world();
  w.onFrame = (m, d) => {
    if (m.k === "req") void d.say({ k: "res", id: m.id, status: m.method === "POST" ? 201 : 200, body: { cwd: "/w", device: "box" } });
  };
  const c = connect(w);
  await c.start();
  await until(c, "fingerprint");
  // The device key is shown before any password exists on the page, and nothing is kept on that first link.
  expect(c.getSnapshot().phase).toBe("fingerprint");
  expect(c.getSnapshot().name).toBe("Chrome on Linux");
  expect(c.getSnapshot().emoji).toHaveLength(12);
  expect(w.sockets[0]!.url).toBe("wss://cgs.example/cgi/relay?ticket=T");
  expect(w.sockets[0]!.readyState).toBe(3);
  expect(w.credentials.browsers).toEqual([]);

  c.confirm();
  expect(c.getSnapshot().phase).toBe("password");
  expect(w.sockets).toHaveLength(1);
  c.password(PASSWORD);
  await until(c, "ready");
  expect(w.sockets).toHaveLength(2);

  await expect(c.host.info()).resolves.toEqual({ cwd: "/w", device: "box" });
  expect(w.devices.at(-1)!.seen.find((m) => m.k === "req")).toMatchObject({ method: "GET", path: "/api/info" });
  // A POST whose optional field is undefined (the page's own openChild) must reach the device as plain JSON.
  await expect(c.host.openChild("/w")).resolves.toMatchObject({ cwd: "/w" });
  expect(w.devices.at(-1)!.seen.findLast((m) => m.k === "req")).toMatchObject({ method: "POST", path: "/api/children", body: { cwd: "/w" } });
  expect(w.credentials.browsers.map((b) => b.name)).toEqual(["Chrome on Linux"]);
});

test("a wrong password asks again and does not save a key", async () => {
  const w = await world();
  const c = connect(w);
  await c.start();
  await until(c, "fingerprint");
  c.confirm();
  c.password("not the password");
  await vi.waitFor(() => expect(c.getSnapshot()).toMatchObject({ phase: "password", problem: expect.any(String) }));
  expect(w.credentials.browsers).toEqual([]);
  // The confirmed fingerprint still holds: the next attempt goes straight through, with no second fingerprint.
  c.password(PASSWORD);
  await until(c, "ready");
});

test("a dropped link reconnects by itself with the saved key (every new socket is a new relay session)", async () => {
  const w = await world();
  const c = connect(w);
  await pair(c);
  w.sockets.at(-1)!.drop(1006);
  expect(c.getSnapshot().phase).toBe("connecting");
  await vi.waitFor(() => expect(w.sockets).toHaveLength(3));
  await until(c, "ready");
});

test("coming back to the foreground replaces a socket that died without a close event, and one that no longer answers", async () => {
  const w = await world();
  w.onFrame = (m, d) => {
    if (m.k === "req") void d.say({ k: "res", id: m.id, status: 200, body: { cwd: "/w", device: "box" } });
  };
  const c = connect(w);
  await pair(c);

  // The system closed the socket and the page was never told.
  (w.sockets.at(-1) as { readyState: number }).readyState = 3;
  c.resume();
  await vi.waitFor(() => expect(w.sockets).toHaveLength(3));
  await until(c, "ready");

  // The socket looks open but the device does not answer: the probe gives up and reconnects.
  w.onFrame = () => {};
  c.resume();
  await vi.waitFor(() => expect(w.sockets).toHaveLength(4));
  w.onFrame = (m, d) => {
    if (m.k === "req") void d.say({ k: "res", id: m.id, status: 200, body: {} });
  };
  await until(c, "ready");
  // A healthy link is left alone.
  c.resume();
  await new Promise((r) => setTimeout(r, 60));
  expect(w.sockets).toHaveLength(4);
});

test("a saved key resumes without a password and without a fingerprint step", async () => {
  const w = await world();
  const first = connect(w);
  await pair(first);
  first.close();

  const again = connect(w);
  await again.start();
  await until(again, "ready");
  expect(again.getSnapshot().emoji).toHaveLength(12);
});

test("a device whose key changed is refused until the user confirms and signs in again", async () => {
  const w = await world();
  const first = connect(w);
  await pair(first);
  first.close();

  w.credentials = createDeviceCredentials(await createPasswordVerifier(PASSWORD));
  const again = connect(w);
  await again.start();
  await until(again, "changed");
  again.confirm();
  await until(again, "fingerprint");
});

test("without a console login the page asks to sign in; without the entitlement or when disabled it says so", async () => {
  const w = await world();
  w.refreshStatus = 401;
  const c = connect(w);
  await c.start();
  await until(c, "login");

  const v = await world();
  v.ticketStatus = 403;
  const d = connect(v);
  await d.start();
  await until(d, "forbidden");

  const r = await world();
  r.ticketStatus = 409;
  const e = connect(r);
  await e.start();
  await until(e, "disabled");

  const ref = await world();
  ref.needsRefresh = true;
  const f = connect(ref);
  await f.start();
  await until(f, "fingerprint");
});

test("a child stream is opened at the path naming its child, which is how the device finds it", async () => {
  const w = await world();
  const c = connect(w);
  await pair(c);

  c.transport("child 1");
  await vi.waitFor(() => expect(w.devices.at(-1)!.seen.find((m) => m.k === "open")).toMatchObject({ cid: "child 1", path: "/ws?child=child%201" }));
});

test("a rate-limited sign-in says so with the time it ends and retries by itself", async () => {
  const w = await world();
  w.refreshStatus = 429;
  const c = connect(w);
  await c.start();
  await until(c, "limited");
  expect(c.getSnapshot().until).toBeGreaterThan(Date.now());
  w.refreshStatus = 200;
  await until(c, "fingerprint");
});

test("when another browser holds control the page says so, takes over on request, and goes read-only when taken over", async () => {
  const w = await world();
  w.greeting = { k: "busy", by: "Phone" };
  w.onFrame = (m, d) => {
    if (m.k === "takeover") void d.say({ k: "hello", proto: 1 });
  };
  const c = connect(w);
  await c.start();
  await until(c, "fingerprint");
  c.confirm();
  c.password(PASSWORD);
  await until(c, "busy");
  expect(c.getSnapshot().by).toBe("Phone");
  c.takeover();
  await until(c, "ready");

  void w.devices.at(-1)!.say({ k: "taken_over", by: "Phone" });
  await until(c, "readonly");
  expect(c.getSnapshot().by).toBe("Phone");
  await expect(c.host.info()).rejects.toThrow();
});

test("relay close codes map to pages: device offline keeps retrying", async () => {
  const w = await world();
  const c = connect(w);
  await pair(c);
  w.sockets.at(-1)!.drop(4410);
  await until(c, "offline");
  expect(c.getSnapshot().emoji).toHaveLength(12);
});

test("a fingerprint confirmed more than the window ago is shown again and the password typed after it is not used", async () => {
  const w = await world();
  const c = connect(w);
  await c.start();
  await until(c, "fingerprint");
  c.confirm();
  w.clock += 14 * 60_000;
  expect(c.getSnapshot().phase).toBe("password");

  w.clock += 2 * 60_000; // 16 minutes after the confirmation
  c.password(PASSWORD);
  await until(c, "fingerprint");
  expect(w.credentials.browsers).toEqual([]);

  c.confirm();
  c.password(PASSWORD);
  await until(c, "ready");
});

test("inside the window a link that dies during the password step is re-made with the typed password and no second fingerprint", async () => {
  const w = await world();
  const c = connect(w);
  await c.start();
  await until(c, "fingerprint");
  c.confirm();

  w.silent = 1;
  c.password(PASSWORD);
  await vi.waitFor(() => expect(w.sockets).toHaveLength(2));
  w.clock += 10 * 60_000; // the tab sat in the background
  w.sockets[1]!.drop(1006);
  expect(c.getSnapshot().phase).toBe("connecting");
  await until(c, "ready");
  expect(w.sockets).toHaveLength(3);
});

test("a device key that differs from the confirmed one is a changed device, and confirming it asks for the password", async () => {
  const w = await world();
  const c = connect(w);
  await c.start();
  await until(c, "fingerprint");
  const before = c.getSnapshot().emoji;
  c.confirm();

  w.credentials = createDeviceCredentials(await createPasswordVerifier(PASSWORD));
  c.password(PASSWORD);
  await until(c, "changed");
  expect(c.getSnapshot().emoji).not.toEqual(before);
  expect(w.credentials.browsers).toEqual([]);

  c.confirm();
  await until(c, "password");
  c.password(PASSWORD);
  await until(c, "ready");
});

test("a device from before the key announcement cannot connect: the page says so and never asks for the password", async () => {
  const w = await world();
  w.outdated = true;
  const c = connect(w);
  await c.start();
  await until(c, "error");
  expect(c.getSnapshot().problem).toBe(t("connect.error.outdated"));
  expect(c.getSnapshot().emoji).toEqual([]);
  expect(w.credentials.browsers).toEqual([]);
});
