// One browser <-> device connection through the relay (ADR 0036). It owns the socket and the phase the page shows;
// the mux (mux.ts) turns host calls and child streams into messages, and the shared wire library (@cgs/wire) does the
// handshake, the pin and the encryption. Nothing here reads message content except to route it.
import { BrowserSession, fingerprint, fromBase64, RtcDelivery, toBase64, UNKNOWN_CHILD_REASON, WireError, type Step, type WireEvent, type WireMessage } from "@cgs/wire";
import type { HostApi, RpcTransport } from "../core/types";
import { t } from "../i18n";
import { deviceStore, type DeviceStore } from "./browser-store";
import { deviceHistory, type DeviceHistory } from "./history-cache";
import { RelayMux, type MuxMessage } from "./mux";
import { RtcUpgrade, type RtcDeps, type RtcDiagnostic, type RtcEndReason } from "./rtc";

/** One symbol of a device fingerprint, shown on the confirmation page (ADR 0036). */
export interface DeviceMark {
  readonly emoji: string;
  readonly zh: string;
  readonly en: string;
}

export type Phase = "connecting" | "missing" | "login" | "forbidden" | "disabled" | "offline" | "error" | "limited" | "revoked" | "locked" | "password" | "fingerprint" | "changed" | "busy" | "ready" | "readonly";

export interface RelayState {
  phase: Phase;
  everLive: boolean;
  reconnecting: boolean;
  transport?: "relay" | "p2p";
  /** The P2P peer's `ip:port proto`, once the selected ICE pair is known. Part of the state so a late stats read re-renders the panel. */
  peer?: string;
  /** The device's fingerprint when known: shown once, to confirm it. */
  emoji: readonly DeviceMark[];
  /** What the device lists this browser as, read from the user agent ("Chrome on Linux"). */
  name: string;
  problem?: string;
  /** Who holds control (busy) or took it (readonly). */
  by?: string;
  /** When a lock (locked) or a rate limit (limited) ends. */
  until?: number;
}

type Diagnostic = { at: number } & (
  | { event: "phase"; phase: Phase }
  | { event: "relay_http" | "refresh_http"; status: number }
  | { event: "ws_close"; code: number; reason?: string }
  | { event: "probe_timeout" | "protocol_error" | "dial_failed" }
  | { event: "retry"; ms: number }
  | { event: RtcDiagnostic; epoch: number; reason?: RtcEndReason }
);
const DIAGNOSTICS_CAP = 200;
// Never copy free-form close text, exceptions, server bodies, or URLs into the diagnostic timeline.
const KNOWN_CLOSE_REASONS = new Set([
  "session closed", "superseded by a newer connection", "invalid envelope", "text frames only",
  "relay unavailable", "peer stalled", "unauthenticated", "remote control not allowed",
  "device not found", "remote control disabled", "device offline", "hangup", "stopped",
]);
type DiagnosticEvent = Diagnostic extends infer D ? D extends Diagnostic ? Omit<D, "at"> : never : never;

export interface RelayDeps extends RtcDeps {
  /** Desktop credentials stay in the local sidecar. Browser connections use the same-origin ticket endpoint. */
  ticket?: () => Promise<string>;
  scopeKey?: string;
  verifyInfo?: (info: unknown) => void;
  receiveMux?: (message: MuxMessage) => void;
  /** The call signature only: Bun's global `fetch` also carries `preconnect`, which no caller uses. */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  createSocket(url: string): WebSocket;
  idb: IDBFactory;
  origin: URL;
  locks?: LockManager;
  userAgent: string;
  /** Wall clock in ms; tests move it. */
  now?(): number;
}

export function browserDeps(): RelayDeps {
  return {
    fetch: (...a) => fetch(...a),
    createSocket: (url) => new WebSocket(url),
    createPeerConnection: typeof RTCPeerConnection === "undefined" ? undefined : (config) => new RTCPeerConnection(config),
    idb: indexedDB,
    origin: new URL(location.href),
    locks: navigator.locks,
    userAgent: navigator.userAgent,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  };
}

/** Relay close codes (relay-protocol.md). */
const CLOSE_PHASE: Record<number, Phase> = { 4401: "login", 4403: "forbidden", 4404: "missing", 4409: "disabled", 4410: "offline" };
const UNKNOWN_CHILD_CODE = 4004;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
const IDLE_RETRY_MS = 10_000;
const LIMITED_RETRY_MS = 60_000;
const AUTH_LOCK = "cgs:auth-refresh";
/**
 * How long a fingerprint the user confirmed stays good while the password is typed and the link is re-made. The first
 * connection is split in two (fingerprint, then password) and the browser may be suspended or lose the network between
 * them, so nothing is held on the wire: the page remembers the confirmed key, and a new socket within this window
 * continues from it. Memory only; a reload starts over.
 */
const FINGERPRINT_WINDOW_MS = 15 * 60_000;
/** How long a returning tab waits for the device to answer before it calls the link dead. */
const PROBE_MS = 5000;

/** A short, human name for this browser: "Chrome on Linux". The user can change it in the password form. */
export function defaultBrowserName(ua: string): string {
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

export function marksOf(pin: string): DeviceMark[] {
  const fp = fingerprint(fromBase64(pin));
  return fp.emoji.map((emoji, i) => ({ emoji, zh: fp.zh[i] ?? emoji, en: fp.en[i] ?? emoji }));
}

function toWire(m: MuxMessage): WireMessage | null {
  switch (m.type) {
    // The body is what the bridge would have sent as JSON: keys holding undefined do not exist there, and the wire refuses them.
    case "req": return m.body === undefined ? { k: "req", id: m.id, method: "GET", path: m.path } : { k: "req", id: m.id, method: "POST", path: m.path, body: JSON.parse(JSON.stringify(m.body)) };
    // The device attaches a stream to the child named in the path, as the bridge does for `/ws?child=<id>`.
    case "open": return { k: "open", cid: m.cid, path: m.path.includes("?") ? m.path : `${m.path}?child=${encodeURIComponent(m.cid)}` };
    case "frame": return { k: "frame", cid: m.cid, text: m.text };
    case "close": return { k: "close", cid: m.cid };
    default: return null;
  }
}

function toMux(m: WireMessage): MuxMessage | null {
  switch (m.k) {
    case "res": return { type: "res", id: m.id, status: m.status, body: m.body };
    case "ready": return { type: "ready", cid: m.cid };
    case "frame": return { type: "frame", cid: m.cid, text: m.text };
    case "close": return { type: "close", cid: m.cid, reason: m.reason, ...(m.reason === UNKNOWN_CHILD_REASON ? { code: UNKNOWN_CHILD_CODE } : {}) };
    default: return null;
  }
}

/** How long a 429 asks the page to wait (`Retry-After` in seconds), else a minute. */
function retryAfterMs(res: Response): number {
  const seconds = Number(res.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) * 1000 : LIMITED_RETRY_MS;
}

export class RelayFailure extends Error {
  constructor(readonly phase: Phase, readonly detail?: string, readonly retryMs?: number) {
    super(detail ?? phase);
  }
}
const Failure = RelayFailure;

export class RelayConnection {
  readonly #deps: RelayDeps;
  readonly #userId: number;
  readonly #deviceId: number;
  readonly #store: DeviceStore;
  /** The conversations this browser keeps for `(userId, deviceId)`; forgotten together with the pin. */
  readonly history: DeviceHistory;
  readonly #listeners = new Set<() => void>();
  readonly #diagnostics: Diagnostic[] = [];
  #diagnosticCursor = 0;
  #state: RelayState;
  readonly #mux = new RelayMux((m) => this.#fromMux(m));
  #socket: WebSocket | null = null;
  #session: BrowserSession | null = null;
  #rtc: RtcUpgrade | null = null;
  #rtcDelivery: RtcDelivery | null = null;
  #sid = "";
  #seq = 0;
  #inbound: Promise<void> = Promise.resolve();
  #outbound: Promise<void> = Promise.resolve();
  #generation = 0;
  #retryTimer: unknown;
  #probeTimer: unknown;
  #retries = 0;
  #control = false;
  #verified = false;
  #verifying = false;
  #wantControl = false;
  #passive = false;
  #waiting = false;
  #needsConfirm = false;
  #closed = false;
  /** The device key the user confirmed on the fingerprint page, and when. */
  #confirmed: { pin: string; at: number } | null = null;
  /** Typed password, kept only while the handshake it is for may still be re-made inside the window. */
  #pendingPassword: string | undefined;
  /** The key a fingerprint or changed page is showing before the password step. Null when the page shows a saved key's. */
  #probedPin: string | null = null;
  /** The confirmed key this socket's password handshake was answered for: no second fingerprint after it. */
  #trusted: string | null = null;

  constructor(userId: string, deviceId: string, deps: RelayDeps = browserDeps()) {
    this.#deps = deps;
    const positiveInt = /^[1-9][0-9]*$/;
    this.#userId = positiveInt.test(userId) ? Number(userId) : 0;
    this.#deviceId = positiveInt.test(deviceId) ? Number(deviceId) : 0;
    const scopeKey = deps.scopeKey ?? `${userId}:${deviceId}`;
    this.#store = deviceStore(deps.idb, scopeKey);
    this.history = deviceHistory(deps.idb, scopeKey);
    this.#state = { phase: "connecting", everLive: false, reconnecting: false, emoji: [], name: defaultBrowserName(deps.userAgent) };
    this.#record({ event: "phase", phase: "connecting" });
  }

  /** The pin and key go first (the next connection needs the password); what was read from the old device goes with them, best effort. */
  async #forget(): Promise<void> {
    await this.#store.clear();
    await this.history.clear().catch(() => {});
  }

  get host(): HostApi { return this.#mux.host; }
  get transport(): (childId: string) => RpcTransport { return this.#mux.transport; }
  /** Desktop window muxes share this authenticated link, never the browser's control or handshake channel. */
  sendMux(message: MuxMessage): boolean {
    if (this.#state.phase !== "ready" && this.#state.phase !== "readonly") return false;
    return this.#fromMux(message);
  }
  /** The relay endpoint this page dials, shown in the right side bar's Connection tab. */
  get address(): string {
    const url = new URL("/cgi/relay", this.#deps.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return `${url.protocol}//${url.host}${url.pathname}`;
  }
  /** Where P2P traffic actually goes, once known: `ip:port proto`. Undefined over the relay or before ICE stats land. */
  get peer(): string | undefined { return this.#state.peer; }

  readonly subscribe = (cb: () => void): (() => void) => {
    this.#listeners.add(cb);
    return () => this.#listeners.delete(cb);
  };
  readonly getSnapshot = (): RelayState => this.#state;

  getDiagnostics(): readonly Diagnostic[] {
    const entries = this.#diagnostics;
    return [...entries.slice(this.#diagnosticCursor), ...entries.slice(0, this.#diagnosticCursor)];
  }

  #record(data: DiagnosticEvent): void {
    this.#diagnostics[this.#diagnosticCursor] = { at: this.#now(), ...data };
    this.#diagnosticCursor = (this.#diagnosticCursor + 1) % DIAGNOSTICS_CAP;
  }

  #set(patch: Partial<RelayState> & { phase: Phase }): void {
    const { phase } = patch;
    const live = phase === "ready" || phase === "readonly";
    // A denial starts a new gate flow. A retry from that gate must not resurrect the old session.
    const denied = phase === "login" || phase === "forbidden" || phase === "missing" ||
      phase === "revoked" || phase === "changed" || phase === "locked" || phase === "password" || phase === "fingerprint";
    const everLive = live || (this.#state.everLive && !denied);
    if (phase !== this.#state.phase) this.#record({ event: "phase", phase });
    this.#state = {
      emoji: this.#state.emoji, name: this.#state.name, everLive, peer: this.#state.peer,
      reconnecting: everLive && (phase === "connecting" || phase === "offline" || phase === "disabled" || phase === "limited"),
      transport: live ? (this.#rtc?.active ? "p2p" : "relay") : undefined,
      ...patch,
    };
    this.#notify();
    if (live) this.#startRtc();
  }

  #notify(): void {
    for (const cb of this.#listeners) cb();
  }

  #setTransport(transport: "relay" | "p2p"): void {
    if (!this.#state.transport || this.#state.transport === transport) return;
    this.#state = { ...this.#state, transport, ...(transport === "relay" ? { peer: undefined } : {}) };
    this.#notify();
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  /** The key confirmed on the fingerprint page, while its window is open. An expired window also drops the password. */
  #trustedPin(): string | null {
    const c = this.#confirmed;
    if (c && this.#now() - c.at < FINGERPRINT_WINDOW_MS) return c.pin;
    this.#confirmed = null;
    this.#pendingPassword = undefined;
    return null;
  }

  /**
   * A saved key resumes without a password. Otherwise the device key comes first: connect once to read it and show the
   * fingerprint, and only after the user confirmed it ask for the password (`password()` connects again).
   */
  async start(): Promise<void> {
    if (this.#closed) return;
    if (this.#userId === 0 || this.#deviceId === 0) return this.#set({ phase: "missing" });
    const generation = this.#generation;
    const saved = await this.#store.load();
    if (generation !== this.#generation) return;
    if (saved) {
      this.#set({ phase: "connecting", emoji: marksOf(saved.pin) });
      return this.#connect(saved.name);
    }
    if (this.#trustedPin() !== null && this.#pendingPassword === undefined) return this.#set({ phase: "password" });
    this.#set({ phase: "connecting" });
    return this.#connect(this.#state.name);
  }

  password(password: string): void {
    this.#pendingPassword = password;
    this.#set({ phase: "connecting" });
    void this.#connect(this.#state.name);
  }

  retry(): void {
    if (this.#state.phase === "revoked") void this.#forget().then(() => this.#restart());
    else this.#restart();
  }

  /**
   * Confirms the fingerprint on screen. Before the password step that opens the window and asks for the password; for a
   * device that cannot announce its key it confirms the one shown after the handshake. A changed saved device forgets
   * the old pin so the first-connection flow starts again.
   */
  confirm(): void {
    const phase = this.#state.phase;
    if (this.#probedPin !== null && (phase === "fingerprint" || phase === "changed")) {
      this.#confirmed = { pin: this.#probedPin, at: this.#now() };
      this.#probedPin = null;
      this.#set({ phase: "password" });
      return;
    }
    if (phase === "changed") {
      void this.#forget().then(() => this.#restart());
      return;
    }
    this.#needsConfirm = false;
    this.#settle();
  }

  /**
   * The tab came back to the foreground or the network returned. A backgrounded Safari suspends timers and kills sockets
   * without always saying so, so neither the backoff timer nor `onclose` can be relied on: do not wait for them.
   */
  resume(): void {
    if (this.#closed) return;
    if (this.#retryTimer !== undefined) return this.#restart(); // waiting out a backoff that may have been suspended
    const socket = this.#socket;
    // A handshake in flight (the fingerprint probe, or the password step) on a socket the system closed silently.
    if (this.#state.phase === "connecting") return !socket || socket.readyState !== WebSocket.OPEN ? this.#restart() : undefined;
    const phase = this.#state.phase;
    if (phase !== "ready" && phase !== "readonly") return;
    // A waiting device does not answer host RPCs or a heartbeat. Redial passively to check that route.
    if (!socket || socket.readyState !== WebSocket.OPEN || !this.#control) return this.#restart();
    if (this.#probeTimer !== undefined) return;
    // Looks open, but may be a socket the system dropped: it must answer a request.
    const generation = this.#generation;
    const silence = new Promise<never>((_, reject) => {
      this.#probeTimer = this.#deps.setTimeout(() => {
        this.#record({ event: "probe_timeout" });
        reject(new Error("no answer"));
      }, PROBE_MS);
    });
    void Promise.race([this.#mux.host.info(), silence]).then(() => {
      if (generation === this.#generation) this.#clearProbe();
    }, () => {
      if (generation === this.#generation) this.#closedByRelay(1006);
    });
  }

  #clearProbe(): void {
    this.#deps.clearTimeout(this.#probeTimer);
    this.#probeTimer = undefined;
  }

  takeover(): void {
    this.#passive = false;
    this.#wantControl = true;
    if (this.#state.phase === "readonly" && this.#control) {
      this.#settle();
      return;
    }
    if (this.#waiting && this.#say({ k: "takeover" })) {
      this.#set({ phase: "connecting" });
      return;
    }
    this.#restart();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#pendingPassword = undefined;
    this.#confirmed = null;
    this.#mux.disconnect();
    if (this.#rtc && this.#socket?.readyState === WebSocket.OPEN) {
      // Leave the authenticated relay alive just long enough for its serialized, best-effort rtc_end.
      this.#rtc.close(true);
      void this.#outbound.then(() => this.#teardown());
    } else this.#teardown();
  }

  #restart(resetBackoff = true): void {
    if (this.#closed) return;
    if (resetBackoff) this.#retries = 0;
    this.#teardown();
    void this.start();
  }

  #teardown(): void {
    this.#deps.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#teardownSocketOnly();
  }

  #retryLater(ms: number): void {
    if (this.#closed) return;
    this.#record({ event: "retry", ms });
    const generation = this.#generation;
    this.#retryTimer = this.#deps.setTimeout(() => {
      if (generation === this.#generation) this.#restart(false);
    }, ms);
  }

  async #refreshSession(): Promise<void> {
    const refresh = async () => {
      const res = await this.#deps.fetch("/cgi/auth/refresh", { method: "POST", credentials: "same-origin" });
      this.#record({ event: "refresh_http", status: res.status });
      if (res.status === 401 || res.status === 403) throw new Failure("login");
      if (res.status === 429) throw new Failure("limited", undefined, retryAfterMs(res));
      if (!res.ok) throw new Failure("error", `HTTP ${res.status}`);
      const body = (await res.json().catch(() => null)) as { user_id?: unknown } | null;
      if (typeof body?.user_id !== "number") throw new Failure("login");
    };
    return this.#deps.locks ? this.#deps.locks.request(AUTH_LOCK, { mode: "exclusive" }, refresh) : refresh();
  }

  async #requestTicket(): Promise<Response> {
    const res = await this.#deps.fetch("/cgi/remote/tickets", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: this.#userId, device_id: this.#deviceId }),
    });
    this.#record({ event: "relay_http", status: res.status });
    return res;
  }

  async #ticket(): Promise<string> {
    if (this.#deps.ticket) return this.#deps.ticket();
    let res = await this.#requestTicket();
    if (res.status === 401) {
      await this.#refreshSession();
      res = await this.#requestTicket();
    }
    if (res.status === 401) throw new Failure("login");
    if (res.status === 403) throw new Failure("forbidden");
    if (res.status === 404) throw new Failure("missing");
    if (res.status === 429) throw new Failure("limited", undefined, retryAfterMs(res));
    const body = (await res.json().catch(() => null)) as {
      ticket?: unknown;
      error?: { code?: unknown };
    } | null;
    if (res.status === 409) {
      const code = body?.error?.code;
      throw new Failure(code === "remote_disabled" ? "disabled" : "offline");
    }
    if (!res.ok || typeof body?.ticket !== "string" || !body.ticket) throw new Failure("error", `HTTP ${res.status}`);
    return body.ticket;
  }

  async #connect(name: string): Promise<void> {
    const generation = ++this.#generation;
    try {
      const ticket = await this.#ticket();
      if (generation !== this.#generation) return;
      const url = new URL("/cgi/relay", this.#deps.origin);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("ticket", ticket);
      this.#open(this.#deps.createSocket(url.href), generation, name);
    } catch (e) {
      if (generation !== this.#generation) return;
      if (e instanceof Failure) this.#fail(e);
      else {
        this.#record({ event: "dial_failed" });
        if (this.#state.everLive) this.#closedByRelay(1006);
        else this.#fail(new Failure("error"));
      }
    }
  }

  #fail(f: RelayFailure): void {
    this.#teardownSocketOnly();
    this.#set({
      phase: f.phase,
      ...(f.phase === "error" ? { problem: f.detail } : {}),
      ...(f.retryMs === undefined ? {} : { until: Date.now() + f.retryMs }),
    });
    if (f.phase === "offline" || f.phase === "disabled") this.#retryLater(IDLE_RETRY_MS);
    if (f.phase === "limited") this.#retryLater(f.retryMs ?? LIMITED_RETRY_MS);
  }

  #teardownSocketOnly(): void {
    this.#generation++;
    this.#clearProbe();
    this.#rtc?.close();
    this.#rtc = null;
    this.#rtcDelivery?.close();
    this.#rtcDelivery = null;
    const socket = this.#socket;
    this.#socket = null;
    this.#session = null;
    this.#control = false;
    this.#verified = false;
    this.#verifying = false;
    this.#waiting = false;
    this.#mux.linkLost();
    if (socket && socket.readyState <= WebSocket.OPEN) socket.close();
  }

  #open(socket: WebSocket, generation: number, name: string): void {
    this.#socket = socket;
    this.#sid = ""; // every socket is a new relay session: the previous sid made a reconnect ignore the relay's "open"
    this.#seq = 0;
    this.#control = false;
    this.#needsConfirm = false;
    this.#probedPin = null;
    this.#trusted = null;
    this.#inbound = Promise.resolve();
    this.#outbound = Promise.resolve();
    const session = new BrowserSession({ store: this.#store, name });
    this.#session = session;
    socket.onmessage = (ev) => {
      if (this.#closed || generation !== this.#generation || typeof ev.data !== "string") return;
      this.#inbound = this.#inbound.then(() => this.#frame(ev.data as string, session, generation)).catch(() => this.#protocolError(generation));
    };
    socket.onclose = (ev) => {
      if (this.#closed || generation !== this.#generation) return;
      this.#closedByRelay(ev.code, ev.reason);
    };
  }

  #closedByRelay(code: number, reason?: string): void {
    this.#record({ event: "ws_close", code, ...(reason && KNOWN_CLOSE_REASONS.has(reason) ? { reason } : {}) });
    const phase = CLOSE_PHASE[code];
    const current = this.#state.phase;
    if (phase) return this.#fail(new Failure(phase));
    this.#teardownSocketOnly();
    // Terminal screens and a password retry keep their state: the page already knows why the link ended.
    if (current === "locked" || current === "revoked" || current === "changed" || current === "password" || current === "error") return;
    if (current === "ready" || current === "readonly" || current === "connecting" || current === "busy") {
      this.#set({ phase: "connecting", emoji: this.#state.emoji });
      this.#retryLater(Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.#retries++));
    }
  }

  #protocolError(generation: number): void {
    if (this.#closed || generation !== this.#generation) return;
    this.#record({ event: "protocol_error" });
    this.#teardownSocketOnly();
    this.#set({ phase: "error", problem: t("connect.error.protocol") });
  }

  async #frame(text: string, session: BrowserSession, generation: number): Promise<void> {
    if (generation !== this.#generation) return;
    let envelope: { v?: unknown; type?: unknown; sid?: unknown; payload?: unknown };
    try {
      envelope = JSON.parse(text);
    } catch {
      throw new WireError("envelope is not JSON");
    }
    if (envelope.v !== 1 || typeof envelope.sid !== "string") return;
    if (envelope.type === "ctl") {
      const control = envelope.payload as { op?: unknown; reason?: unknown } | null;
      const op = control?.op;
      if (op === "open" && !this.#sid) {
        this.#sid = envelope.sid;
        await this.#apply(await session.start(), generation);
      } else if (op === "close") {
        this.#closedByRelay(1006, typeof control?.reason === "string" ? control.reason : undefined);
      }
      return;
    }
    if (envelope.type !== "data" || typeof envelope.payload !== "string") return;
    await this.#apply(await session.receive(fromBase64(envelope.payload)), generation);
  }

  /** Events first (a pin or a registration must be recorded before anything is forwarded), then the outgoing records. */
  async #apply(step: Step, generation: number): Promise<void> {
    if (this.#closed || generation !== this.#generation) return;
    let answer: string | undefined;
    for (const event of step.events) {
      if (event.type === "challenged") answer = this.#challenged(event.pin);
      else this.#event(event);
    }
    if (generation !== this.#generation) return;
    for (const record of step.outgoing) this.#sendRecord(record);
    const session = this.#session;
    if (answer !== undefined && session) await this.#apply(await session.answer(answer), generation);
  }

  /**
   * The device answered the first-connection request with its key. Returns the password to answer with, or undefined when
   * the page has to show something first (this socket is then dropped: no state is kept on the wire).
   */
  #challenged(pin: string): string | undefined {
    const password = this.#pendingPassword;
    const trusted = this.#trustedPin();
    if (trusted === pin && password !== undefined) {
      this.#trusted = pin;
      return password;
    }
    this.#teardown();
    this.#pendingPassword = undefined; // never answer for a key the user has not confirmed, nor keep the password past that
    if (trusted === pin) return void this.#set({ phase: "password" });
    this.#probedPin = pin;
    // A key other than the one confirmed a moment ago is a changed device, not a new one.
    if (trusted !== null) this.#confirmed = null;
    this.#set({ phase: trusted !== null ? "changed" : "fingerprint", emoji: marksOf(pin) });
    return undefined;
  }

  #sendRecord(payload: Uint8Array): void {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ v: 1, type: "data", sid: this.#sid, seq: this.#seq++, payload: toBase64(payload) }));
  }

  #event(e: WireEvent): void {
    switch (e.type) {
      case "pinned":
        this.#needsConfirm = this.#trusted !== e.pin;
        this.#state = { ...this.#state, emoji: marksOf(e.pin) };
        return;
      case "pin_mismatch":
        this.#teardownSocketOnly();
        this.#set({ phase: "changed", emoji: marksOf(e.received) });
        return;
      case "authenticated":
        this.#pendingPassword = undefined;
        this.#confirmed = null;
        return;
      case "auth_failed":
        this.#authFailed(e.code);
        return;
      case "message":
        this.#message(e.message);
        return;
      default:
        return;
    }
  }

  #authFailed(code: string): void {
    this.#pendingPassword = undefined;
    this.#teardownSocketOnly();
    if (code === "bad_password") this.#set({ phase: "password", problem: t("connect.password.wrong") });
    else if (code === "device_outdated") this.#set({ phase: "error", problem: t("connect.error.outdated") });
    else if (code === "locked") this.#set({ phase: "locked" });
    else if (code === "unknown_browser" || code === "bad_signature") this.#set({ phase: "revoked" });
    else if (code === "no_password") this.#fail(new Failure("disabled"));
    else this.#set({ phase: "error" });
  }

  #message(m: WireMessage): void {
    switch (m.k) {
      case "rtc_ack":
        this.#rtcDelivery?.acknowledge(m);
        return;
      case "rtc_data": {
        const ack = this.#rtcDelivery?.receive(m, (payload) => this.#message(payload));
        if (ack) this.#enqueue(async (session, generation) => {
          await this.#writeRelay(session, generation, ack);
        });
        return;
      }
      case "rtc_offer":
      case "rtc_answer":
      case "rtc_ice":
      case "rtc_end":
      case "rtc_switch":
      case "rtc_switch_ack":
        this.#rtc?.receiveRelay(m);
        return;
      case "hello":
        this.#control = true;
        this.#waiting = false;
        this.#retries = 0;
        this.#settle();
        return;
      case "busy":
        this.#waiting = true;
        if (this.#wantControl) {
          this.#say({ k: "takeover" });
          return;
        }
        this.#retries = 0;
        if (this.#state.everLive) this.#showReadOnly(m.by);
        else this.#set({ phase: "busy", by: m.by });
        return;
      case "taken_over":
        this.#control = false;
        this.#mux.linkLost();
        this.#showReadOnly(m.by);
        return;
      case "error":
        this.#teardownSocketOnly();
        this.#set({ phase: "error" });
        return;
      default: {
        const mux = toMux(m);
        if (mux) {
          this.#mux.receive(mux);
          this.#deps.receiveMux?.(mux);
        }
      }
    }
  }

  #showReadOnly(by?: string): void {
    this.#passive = true;
    this.#wantControl = false;
    this.#mux.setReadOnly();
    this.#set({ phase: "readonly", by });
  }

  #settle(): void {
    if (!this.#control) return;
    this.#wantControl = false;
    this.#mux.setReadOnly(this.#passive);
    if (this.#needsConfirm) this.#set({ phase: "fingerprint" });
    else if (this.#deps.verifyInfo && !this.#verified) {
      if (this.#verifying) return;
      const generation = this.#generation;
      this.#verifying = true;
      this.#set({ phase: "connecting" });
      void this.#mux.host.info().then((info) => {
        if (generation !== this.#generation) return;
        this.#deps.verifyInfo!(info);
        this.#verified = true;
        this.#verifying = false;
        this.#settle();
      }).catch((e: unknown) => {
        if (generation !== this.#generation) return;
        this.#fail(new Failure("error", e instanceof Error ? e.message : undefined));
      });
    }
    else if (this.#passive) this.#showReadOnly();
    else if (this.#state.phase !== "ready") this.#set({ phase: "ready" });
  }

  /** Mux -> device. False when this page does not hold control, so the client never writes into a dead link. */
  #fromMux(m: MuxMessage): boolean {
    const wire = toWire(m);
    if (!wire || !this.#control) return false;
    return this.#say(wire);
  }

  #say(message: WireMessage): boolean {
    if (this.#closed) return false;
    return this.#enqueue(async (session, generation) => {
      if (this.#closed) return;
      const rtc = this.#rtc;
      const data = rtc?.active ? this.#rtcDelivery?.track(message) : undefined;
      if (data && rtc && await rtc.send(data)) return;
      if (this.#closed || generation !== this.#generation) return;
      if (rtc?.active) rtc.fallback();
      if (rtc) await this.#replayRtc(session, generation);
      if (!data && !this.#closed && generation === this.#generation) await this.#writeRelay(session, generation, message);
    });
  }

  #startRtc(): void {
    const session = this.#session;
    if (this.#closed || !session || this.#rtc || !this.#deps.createPeerConnection) return;
    const epoch = 1; // A fresh Noise session gets one upgrade attempt; a dropped epoch is never reopened.
    const rtc = new RtcUpgrade(epoch, session, this.#deps, {
      signal: (message) => this.#enqueue(async (s, generation) => {
        if (!rtc.stopping) await this.#writeRelay(s, generation, message);
      }),
      switchOutbound: () => this.#enqueue(async (s, generation) => {
        if (rtc.stopping) return;
        if (await this.#writeRelay(s, generation, { k: "rtc_switch", epoch, target: "p2p" }) && rtc.activate()) {
          this.#setTransport("p2p");
        }
      }),
      receive: (message) => this.#message(message),
      ended: () => {
        this.#enqueue((s, generation) => this.#replayRtc(s, generation));
        this.#setTransport("relay");
      },
      peer: (address) => {
        if (this.#state.peer === address) return;
        this.#state = { ...this.#state, peer: address };
        this.#notify();
      },
      diagnostic: (event, reason) => this.#record({ event, epoch, ...(reason ? { reason } : {}) }),
    });
    this.#rtcDelivery = new RtcDelivery(() => rtc.fallback("delivery_timeout"), (expire, delay) => {
      const timer = this.#deps.setTimeout(expire, delay);
      return () => this.#deps.clearTimeout(timer);
    });
    this.#rtc = rtc;
    void Promise.resolve().then(() => rtc.start());
  }

  async #replayRtc(session: BrowserSession, generation: number): Promise<void> {
    if (generation !== this.#generation || this.#rtc?.active) return;
    const delivery = this.#rtcDelivery;
    const end = this.#rtc?.takeEnd();
    if (end && !await this.#writeRelay(session, generation, end)) return;
    const replay = delivery?.takePending();
    if (!replay) return;
    for (const data of replay) {
      if (!await this.#writeRelay(session, generation, data)) return;
    }
  }

  async #writeRelay(session: BrowserSession, generation: number, message: WireMessage): Promise<boolean> {
    const records = await session.send(message);
    if (generation !== this.#generation || this.#socket?.readyState !== WebSocket.OPEN) return false;
    for (const record of records) this.#sendRecord(record);
    return true;
  }

  #enqueue(write: (session: BrowserSession, generation: number) => Promise<void>): boolean {
    const session = this.#session;
    if (!session || this.#socket?.readyState !== WebSocket.OPEN) return false;
    const generation = this.#generation;
    // Serialized: records of one message must never interleave with another's.
    this.#outbound = this.#outbound
      .then(async () => {
        if (generation !== this.#generation) return;
        await write(session, generation);
      })
      .catch(() => this.#protocolError(generation));
    return true;
  }
}
