import {
  addBrowser, createDeviceCredentials, createPasswordVerifier, DeviceSession, encodeMessage, encodeRtcChunks,
  FrameDecoder, fromBase64, RTC_MAX_FRAME_BYTES, RtcChunkReassembler, RtcDelivery, toBase64, type Channel, type WireMessage,
} from "@cgs/wire";
import { IDBFactory } from "fake-indexeddb";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ConnectView } from "../src/connect/ConnectView";
import { RelayConnection, type RelayDeps } from "../src/connect/connection";
import { childA } from "./core/fake";

const PASSWORD = "browser rtc test password";
const OFFER = "rtc-test-offer";
const ANSWER = "rtc-test-answer";
const SENSITIVE = "never-copy-this-exception-into-diagnostics";

class LoopbackDataChannel {
  binaryType = "";
  readyState = "connecting";
  onopen?: (() => void) | null;
  onclose?: (() => void) | null;
  onmessage?: ((ev: { data: ArrayBuffer }) => void) | null;
  readonly sent: number[] = [];
  failAfter?: number;
  discard = false;

  constructor(private readonly device: DeviceLink) {}

  send(bytes: Uint8Array<ArrayBuffer>): void {
    if (this.failAfter === this.sent.length) {
      this.readyState = "closed";
      throw new Error(SENSITIVE);
    }
    expect(this.readyState).toBe("open");
    this.sent.push(bytes.byteLength);
    if (!this.discard) this.device.receiveChunk(bytes);
  }

  deliver(data: ArrayBuffer): void { this.onmessage?.({ data }); }
  open(): void { this.readyState = "open"; this.onopen?.(); }
  close(): void { this.readyState = "closed"; this.onclose?.(); }
}

class LoopbackPeer {
  readonly dc: LoopbackDataChannel;
  readonly ice: RTCIceCandidateInit[] = [];
  localDescription?: RTCSessionDescriptionInit;
  remoteDescription?: RTCSessionDescriptionInit;
  onicecandidate?: (ev: { candidate: Partial<RTCIceCandidate> }) => void;
  closed = false;
  channel?: { label: string; options: RTCDataChannelInit };

  constructor(readonly config: RTCConfiguration, device: DeviceLink) {
    this.dc = new LoopbackDataChannel(device);
    device.dc = this.dc;
  }

  createDataChannel(label: string, options: RTCDataChannelInit): LoopbackDataChannel {
    this.channel = { label, options };
    return this.dc;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> { return { type: "offer", sdp: OFFER }; }
  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
    this.onicecandidate?.({ candidate: { candidate: "local-candidate" } });
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> { this.remoteDescription = description; }
  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> { this.ice.push(candidate); }
  async getStats(): Promise<RTCStatsReport> {
    // The browser's view after ICE: one selected pair whose remote side is the device's public address.
    return new Map(Object.entries({
      transport: { id: "transport", type: "transport", selectedCandidatePairId: "pair-1" },
      "pair-1": { id: "pair-1", type: "candidate-pair", state: "succeeded", nominated: true, remoteCandidateId: "remote-1" },
      "remote-1": { id: "remote-1", type: "candidate", address: "203.0.113.7", port: 41000, protocol: "udp" },
    })) as unknown as RTCStatsReport;
  }
  close(): void { this.closed = true; }
}

type Path = "relay" | "p2p";
type Seen = { path: Path; message: WireMessage };

class DeviceLink {
  readonly seen: Seen[] = [];
  readonly sentChunks: number[] = [];
  readonly failures: unknown[] = [];
  readonly sid = "rtc-test-session";
  readonly #rx = new RtcChunkReassembler();
  readonly #decoder = new FrameDecoder();
  readonly #delivery = new RtcDelivery();
  #seq = 0;
  #cipher?: Channel;
  #relayIn = Promise.resolve();
  #relayOut = Promise.resolve();
  #rtcIn = Promise.resolve();
  #rtcOut = Promise.resolve();
  #wireSwitch?: Extract<WireMessage, { k: "rtc_switch_ack" }>;
  #browserSwitched = false;
  #outPath: Path = "relay";
  #held: WireMessage[] = [];
  dc?: LoopbackDataChannel;
  holdBrowserAck = false;
  readyState = 1;
  onmessage?: (ev: { data: string }) => void;

  constructor(readonly session: DeviceSession, private readonly register: (browser: Parameters<typeof addBrowser>[1]) => void, readonly answer: boolean, readonly holdBarrier: boolean) {
    queueMicrotask(() => this.#deliver("ctl", { op: "open" }));
  }

  #deliver(type: "ctl" | "data", payload: unknown): void {
    queueMicrotask(() => {
      if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify({ v: 1, type, sid: this.sid, payload }) });
    });
  }

  send(text: string): void {
    const { payload } = JSON.parse(text) as { payload: string };
    this.#relayIn = this.#relayIn.then(async () => {
      const step = await this.session.receive(fromBase64(payload));
      for (const record of step.outgoing) this.#deliver("data", toBase64(record));
      for (const event of step.events) {
        if (event.type === "registered") this.register(event.browser);
        if (event.type === "authenticated") await this.sayRelay({ k: "hello", proto: 1 });
        if (event.type === "message") await this.#handle("relay", event.message);
      }
    }).catch((err) => { this.failures.push(err); });
  }

  receiveChunk(chunk: Uint8Array): void {
    this.#rtcIn = this.#rtcIn.then(async () => {
      const sealed = this.#rx.push(chunk);
      if (!sealed) return;
      const message = await this.#decoder.push(this.#cipher!.open(sealed));
      if (message) await this.#handle("p2p", message);
    }).catch((err) => { this.failures.push(err); });
  }

  close(): void { this.readyState = 3; }

  sayRelay(message: WireMessage): Promise<void> {
    this.#relayOut = this.#relayOut.then(async () => {
      for (const record of await this.session.send(message)) this.#deliver("data", toBase64(record));
    });
    return this.#relayOut;
  }

  sayRtc(message: WireMessage): Promise<void> {
    this.#rtcOut = this.#rtcOut.then(async () => {
      for (const record of await encodeMessage(this.#delivery.track(message) ?? message)) {
        for (const chunk of encodeRtcChunks(this.#cipher!.seal(record), this.#seq++)) {
          this.sentChunks.push(chunk.byteLength);
          this.dc!.deliver(chunk.buffer);
        }
      }
    });
    return this.#rtcOut;
  }

  async releaseBarrier(): Promise<void> {
    await this.sayRelay(this.#wireSwitch!);
    this.#outPath = "p2p";
  }

  async #handle(path: Path, message: WireMessage): Promise<void> {
    if (message.k === "rtc_ack") {
      this.#delivery.acknowledge(message);
      return;
    }
    if (message.k === "rtc_data") {
      let routed: Promise<void> | undefined;
      const ack = this.#delivery.receive(message, (payload) => { routed = this.#handle(path, payload); });
      await routed;
      if (!this.holdBrowserAck) await this.sayRelay(ack);
      return;
    }
    this.seen.push({ path, message });
    if (message.k === "rtc_offer" && this.answer) {
      this.#cipher = this.session.openP2pChannel(message.epoch);
      // Trickle may arrive before the answer; the browser must not add this until it sets the answer.
      await this.sayRelay({ k: "rtc_ice", epoch: message.epoch, candidate: "remote-candidate", sdpMid: "0" });
      await this.sayRelay({ k: "rtc_answer", epoch: message.epoch, sdp: ANSWER });
    } else if (message.k === "rtc_switch" && path === "p2p") {
      this.#wireSwitch = { ...message, k: "rtc_switch_ack" };
      await this.sayRtc(this.#wireSwitch);
      if (!this.holdBarrier) await this.releaseBarrier();
    } else if (message.k === "rtc_switch") {
      this.#browserSwitched = true;
      for (const held of this.#held.splice(0)) await this.#reply(held);
    } else if (message.k === "rtc_end") {
      this.#outPath = "relay";
      const replay = this.#delivery.takePending();
      if (replay) for (const data of replay) await this.sayRelay(data);
    } else if (path === "p2p" && !this.#browserSwitched) {
      this.#held.push(message);
    } else {
      await this.#reply(message);
    }
  }

  async #reply(message: WireMessage): Promise<void> {
    const say = (reply: WireMessage) => this.#outPath === "p2p" ? this.sayRtc(reply) : this.sayRelay(reply);
    if (message.k === "req") {
      const body = message.path === "/api/children" ? { children: [childA] }
        : message.path === "/api/sessions" ? { workspaces: [{ cwd: childA.cwd, sessions: [] }] }
        : { cwd: childA.cwd };
      await say({ k: "res", id: message.id, status: 200, body });
    } else if (message.k === "open") {
      await say({ k: "ready", cid: message.cid });
    } else if (message.k === "frame") {
      if (message.text.startsWith("{")) {
        const { id, type } = JSON.parse(message.text) as { id: string; type: string };
        const data = type === "get_history_page" ? { entries: [] } : {};
        await say({ ...message, text: JSON.stringify({ id, type: "response", command: type, success: true, data }) });
      } else {
        await say(message);
      }
    }
  }
}

const connections: RelayConnection[] = [];
const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  for (const connection of connections.splice(0)) connection.close();
  vi.unstubAllGlobals();
});

async function setup({ answer = true, holdBarrier = false } = {}) {
  let credentials = createDeviceCredentials(await createPasswordVerifier(PASSWORD));
  const links: DeviceLink[] = [];
  const peers: LoopbackPeer[] = [];
  const timers = new Map<symbol, { ms: number; fn: () => void }>();
  const iceServers = [{ urls: "stun:rtc.example" }];
  const deps: RelayDeps = {
    fetch: async () => Response.json({ ticket: "rtc-test-ticket" }),
    idb: new IDBFactory(),
    origin: new URL("https://cgs.example/connect/1/2"),
    userAgent: "rtc-test",
    createSocket() {
      const link = new DeviceLink(new DeviceSession({ credentials }), (browser) => { credentials = addBrowser(credentials, browser); }, answer, holdBarrier);
      links.push(link);
      return link as unknown as WebSocket;
    },
    createPeerConnection(config) {
      const peer = new LoopbackPeer(config, links.at(-1)!);
      peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
    iceServers,
    upgradeTimeoutMs: 7000,
    setTimeout(fn, ms) {
      const id = Symbol();
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id as symbol); },
  };
  async function pair(upgrade = true): Promise<RelayConnection> {
    const c = new RelayConnection("1", "2", upgrade ? deps : { ...deps, createPeerConnection: undefined });
    connections.push(c);
    await c.start();
    await until(() => expect(c.getSnapshot().phase).toBe("fingerprint"));
    c.confirm();
    c.password(PASSWORD);
    await until(() => expect(c.getSnapshot().phase).toBe("ready"));
    return c;
  }
  return {
    deps, pair, iceServers, timers,
    peer: () => peers.at(-1)!,
    link: () => links.at(-1)!,
    fire(ms: number) {
      const matching = [...timers.entries()].filter(([, timer]) => timer.ms === ms);
      expect(matching).toHaveLength(1);
      for (const [id, timer] of matching) {
        timers.delete(id);
        timer.fn();
      }
    },
  };
}

function until(check: () => void) { return vi.waitFor(check, { interval: 2, timeout: 3000 }); }

// Reproducible incompressible text: even after wire deflate it spans more than one 64 KiB encrypted record.
function largeText() {
  let state = 0x12345678;
  return toBase64(Uint8Array.from({ length: 96 * 1024 }, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 255;
  }));
}

test("Relay is live before RTC, then the switch barrier orders inbound frames and P2P carries RPCs in bounded chunks", async () => {
  const w = await setup({ holdBarrier: true });
  const c = await w.pair();
  expect(c.getSnapshot()).toMatchObject({ phase: "ready", transport: "relay" });
  expect(await c.host.info()).toEqual({ cwd: childA.cwd });
  const link = w.link();
  expect(link.seen).toContainEqual({ path: "relay", message: expect.objectContaining({ k: "req" }) });
  const stream = c.transport(childA.id);
  let status: string | undefined;
  stream.onStatus((next) => { status = next; });
  const received: string[] = [];
  stream.onFrame((text) => received.push(text));
  await until(() => expect(status).toBe("ready"));
  const peer = w.peer();
  await until(() => expect(peer.ice).toEqual([{ candidate: "remote-candidate", sdpMid: "0", sdpMLineIndex: null }]));
  expect(peer.config.iceServers).toEqual(w.iceServers);
  expect(peer.remoteDescription).toEqual({ type: "answer", sdp: ANSWER });
  expect(peer.channel).toEqual({ label: "cgs-wire", options: { ordered: true } });
  expect(peer.dc.binaryType).toBe("arraybuffer");
  expect(link.seen.filter(({ message }) => message.k === "rtc_offer" || message.k === "rtc_ice")).toEqual([
    { path: "relay", message: { k: "rtc_offer", epoch: 1, sdp: OFFER } },
    { path: "relay", message: { k: "rtc_ice", epoch: 1, candidate: "local-candidate", sdpMid: null, sdpMLineIndex: null } },
  ]);

  peer.dc.open();
  await until(() => expect(c.getSnapshot().transport).toBe("p2p"));
  await until(() => expect(c.getSnapshot().peer).toBe("203.0.113.7:41000 udp"));
  expect(c.peer).toBe("203.0.113.7:41000 udp");
  await link.sayRtc({ k: "frame", cid: childA.id, text: "first P2P" });
  await link.sayRelay({ k: "frame", cid: childA.id, text: "last relay" });
  await until(() => expect(received).toEqual(["last relay"]));
  await link.releaseBarrier();
  await until(() => expect(received).toEqual(["last relay", "first P2P"]));
  await expect(c.host.info()).resolves.toEqual({ cwd: childA.cwd });
  expect(link.seen.slice(-3)).toEqual([
    { path: "p2p", message: { k: "rtc_switch", epoch: 1, target: "p2p" } },
    { path: "relay", message: { k: "rtc_switch", epoch: 1, target: "p2p" } },
    { path: "p2p", message: expect.objectContaining({ k: "req" }) },
  ]);

  const text = largeText();
  const fromBrowser = peer.dc.sent.length;
  const fromDevice = link.sentChunks.length;
  expect(stream.send(text)).toBe(true);
  await until(() => expect(received.at(-1)).toBe(text));
  for (const chunks of [peer.dc.sent.slice(fromBrowser), link.sentChunks.slice(fromDevice)]) {
    expect(chunks.every((length) => length <= RTC_MAX_FRAME_BYTES)).toBe(true);
    expect(chunks.reduce((sum, length) => sum + length, 0)).toBeGreaterThan(64 * 1024);
  }
  expect(link.failures).toEqual([]);
  expect(c.getDiagnostics().map(({ event }) => event)).toContain("rtc_p2p");
  c.close();
  expect(peer.closed).toBe(true);
  await until(() => expect(link.seen.at(-1)).toEqual({ path: "relay", message: { k: "rtc_end", epoch: 1, reason: "teardown" } }));
});

test("a throw after the first chunk replays the whole message and sends queued traffic over the same relay", async () => {
  const w = await setup();
  const c = await w.pair();
  const link = w.link();
  const peer = w.peer();
  await until(() => expect(peer.remoteDescription?.sdp).toBe(ANSWER));
  peer.dc.open();
  await until(() => expect(c.getSnapshot().transport).toBe("p2p"));
  await until(() => expect(c.getSnapshot().peer).toBe("203.0.113.7:41000 udp"));
  expect(c.peer).toBe("203.0.113.7:41000 udp");
  const stream = c.transport(childA.id);
  const received: string[] = [];
  stream.onFrame((text) => received.push(text));
  await new Promise<void>((resolve) => stream.onStatus((status) => { if (status === "ready") resolve(); }));

  const text = largeText();
  peer.dc.failAfter = peer.dc.sent.length + 1;
  expect(stream.send(text)).toBe(true);
  expect(stream.send("queued")).toBe(true);
  const info = c.host.info();
  await until(() => expect(c.getSnapshot()).toMatchObject({ phase: "ready", transport: "relay", reconnecting: false }));
  await expect(info).resolves.toEqual({ cwd: childA.cwd });
  expect(received).toEqual([text, "queued"]);
  expect(link.seen.slice(-4)).toEqual([
    { path: "relay", message: { k: "rtc_end", epoch: 1, reason: "send_failed" } },
    { path: "relay", message: { k: "frame", cid: childA.id, text } },
    { path: "relay", message: { k: "frame", cid: childA.id, text: "queued" } },
    { path: "relay", message: expect.objectContaining({ k: "req" }) },
  ]);
  expect(peer.closed).toBe(true);
  expect(link.failures).toEqual([]);
  expect(JSON.stringify(c.getDiagnostics())).not.toMatch(new RegExp(`protocol_error|${SENSITIVE}|${OFFER}|candidate`));
});

test.each(["close", "delivery timeout"] as const)("DataChannel %s replays queued messages without repeating delivered messages", async (failure) => {
  const w = await setup();
  const c = await w.pair();
  const link = w.link();
  const peer = w.peer();
  await until(() => expect(peer.remoteDescription?.sdp).toBe(ANSWER));
  peer.dc.open();
  await until(() => expect(c.getSnapshot().transport).toBe("p2p"));
  await until(() => expect(c.getSnapshot().peer).toBe("203.0.113.7:41000 udp"));
  expect(c.peer).toBe("203.0.113.7:41000 udp");
  const stream = c.transport(childA.id);
  const received: string[] = [];
  stream.onFrame((text) => received.push(text));
  await new Promise<void>((resolve) => stream.onStatus((status) => { if (status === "ready") resolve(); }));

  link.holdBrowserAck = true;
  expect(stream.send("delivered without acknowledgement")).toBe(true);
  await until(() => expect(received).toEqual(["delivered without acknowledgement"]));
  peer.dc.discard = true;
  const sent = peer.dc.sent.length;
  expect(stream.send("queued before close")).toBe(true);
  await until(() => expect(peer.dc.sent.length).toBeGreaterThan(sent));
  if (failure === "close") peer.dc.close();
  else w.fire(10_000);

  await until(() => expect(received).toEqual(["delivered without acknowledgement", "queued before close"]));
  expect(link.seen.filter(({ message }) => message.k === "frame")).toEqual([
    { path: "p2p", message: { k: "frame", cid: childA.id, text: "delivered without acknowledgement" } },
    { path: "relay", message: { k: "frame", cid: childA.id, text: "queued before close" } },
  ]);
  expect(link.failures).toEqual([]);
});

test("an overdue Relay marker triggers ordered replay without delivering buffered P2P frames early", async () => {
  const w = await setup({ holdBarrier: true });
  const c = await w.pair();
  const link = w.link();
  const stream = c.transport(childA.id);
  const received: string[] = [];
  stream.onFrame((text) => received.push(text));
  await new Promise<void>((resolve) => stream.onStatus((status) => { if (status === "ready") resolve(); }));
  const peer = w.peer();
  await until(() => expect(peer.remoteDescription?.sdp).toBe(ANSWER));
  peer.dc.open();
  await until(() => expect(c.getSnapshot().transport).toBe("p2p"));
  await until(() => expect(c.getSnapshot().peer).toBe("203.0.113.7:41000 udp"));
  expect(c.peer).toBe("203.0.113.7:41000 udp");
  await link.sayRtc({ k: "frame", cid: childA.id, text: "first P2P" });
  expect(received).toEqual([]);
  await link.sayRelay({ k: "frame", cid: childA.id, text: "last Relay" });
  await until(() => expect(received).toEqual(["last Relay"]));
  w.fire(500);
  await until(() => expect(c.getSnapshot().transport).toBe("relay"));
  await until(() => expect(received).toEqual(["last Relay", "first P2P"]));
  await expect(c.host.info()).resolves.toEqual({ cwd: childA.cwd });
  expect(link.failures).toEqual([]);
  expect(c.getDiagnostics()).toContainEqual(expect.objectContaining({ event: "rtc_fallback", epoch: 1, reason: "switch_timeout" }));
});

test("negotiation timeout tears down just RTC and keeps the already live Relay", async () => {
  const w = await setup({ answer: false });
  const c = await w.pair();
  const link = w.link();
  await until(() => expect(link.seen).toContainEqual({ path: "relay", message: { k: "rtc_offer", epoch: 1, sdp: OFFER } }));
  w.fire(7000);
  expect(w.peer().closed).toBe(true);
  expect(c.getSnapshot()).toMatchObject({ phase: "ready", transport: "relay", reconnecting: false });
  expect(c.getSnapshot().problem).toBeUndefined();
  await expect(c.host.info()).resolves.toEqual({ cwd: childA.cwd });
  expect(c.getDiagnostics()).toContainEqual(expect.objectContaining({ event: "rtc_timeout", epoch: 1, reason: "timeout" }));
  expect(link.seen).toContainEqual({ path: "relay", message: { k: "rtc_end", epoch: 1, reason: "timeout" } });
  expect(link.failures).toEqual([]);
  expect(w.timers.size).toBe(0);
});

async function mount(w: Awaited<ReturnType<typeof setup>>, rtc: boolean) {
  (await w.pair(false)).close();
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.defineProperty(document, "visibilityState", { value: "visible" });
  const doc = document as unknown as Document;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", w.deps.origin);
  vi.stubGlobal("indexedDB", w.deps.idb);
  vi.stubGlobal("fetch", w.deps.fetch);
  vi.stubGlobal("WebSocket", Object.assign(function (url: string) { return w.deps.createSocket(url); }, { OPEN: 1 }));
  vi.stubGlobal("RTCPeerConnection", rtc ? function (config: RTCConfiguration) { return w.deps.createPeerConnection!(config); } : undefined);
  const root = createRoot(doc.getElementById("root")!);
  roots.push(root);
  await act(async () => root.render(createElement(ConnectView, { userId: "1", deviceId: "2" })));
  return doc;
}

function viewUntil(check: () => void) {
  return vi.waitFor(async () => {
    await act(async () => {});
    check();
  }, { interval: 2, timeout: 3000 });
}

test("the live App and composer stay mounted as the transport upgrades and immediately falls back on channel close", async () => {
  const w = await setup();
  const doc = await mount(w, true);
  const transport = () => doc.querySelector(".connect-shell")?.getAttribute("data-transport");
  await viewUntil(() => {
    expect(transport()).toBe("relay");
    expect(doc.querySelector("#composer textarea")).not.toBeNull();
    expect(w.peer()?.remoteDescription?.sdp).toBe(ANSWER);
  });
  const app = doc.getElementById("app");
  const area = doc.querySelector<HTMLTextAreaElement>("#composer textarea")!;
  const link = w.link();
  await act(async () => w.peer().dc.open());
  await viewUntil(() => expect(transport()).toBe("p2p"));
  await act(async () => {
    await link.sayRtc({ k: "frame", cid: childA.id, text: JSON.stringify({ type: "extension_ui_request", method: "set_editor_text", text: "unsaved draft" }) });
  });
  await viewUntil(() => expect(area.value).toBe("unsaved draft"));
  await act(async () => w.peer().dc.close());
  expect(transport()).toBe("relay");
  expect(doc.querySelector(".connect-banner")).toBeNull();
  expect(doc.getElementById("app")).toBe(app);
  expect(doc.querySelector("#composer textarea")).toBe(area);
  expect(area.value).toBe("unsaved draft");
  expect(w.peer().closed).toBe(true);
  await until(() => expect(link.seen).toContainEqual({ path: "relay", message: { k: "rtc_end", epoch: 1, reason: "closed" } }));
  expect(link.failures).toEqual([]);
});

test("a browser without RTCPeerConnection shows a silent, usable Relay session", async () => {
  const w = await setup();
  const doc = await mount(w, false);
  await viewUntil(() => {
    expect(doc.querySelector(".connect-shell")?.getAttribute("data-transport")).toBe("relay");
    expect(doc.querySelector("#composer textarea")).not.toBeNull();
  });
  expect(w.peer()).toBeUndefined();
  expect(w.link().seen.some(({ message }) => message.k.startsWith("rtc_"))).toBe(false);
  expect(doc.querySelector(".connect-banner")).toBeNull();
});
