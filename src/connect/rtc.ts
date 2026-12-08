import { encodeMessage, encodeRtcChunks, FrameDecoder, RtcChunkReassembler, type BrowserSession, type Channel, type WireMessage } from "@cgs/wire";

const UPGRADE_MS = 10_000;
const BARRIER_MS = 500;
/** ICE stats: the selected pair can be nominated after the channel opens, and WebKit needs a beat to fill it in. */
const PEER_POLL_MS = 500;
const PEER_POLL_TRIES = 20;
const ICE_SERVERS: RTCIceServer[] = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];

export interface RtcDeps {
  createPeerConnection?(config: RTCConfiguration): RTCPeerConnection;
  iceServers?: RTCIceServer[];
  upgradeTimeoutMs?: number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

type RtcSignal = Extract<WireMessage, { epoch: number }>;
type RtcIce = Extract<RtcSignal, { k: "rtc_ice" }>;
type RtcEnd = Extract<RtcSignal, { k: "rtc_end" }>;
export type RtcDiagnostic = "rtc_offer" | "rtc_p2p" | "rtc_fallback" | "rtc_timeout" | "rtc_end";
export type RtcEndReason = "timeout" | "negotiation" | "closed" | "channel_error" | "ice_failed" | "send_failed" | "decode_failed" | "peer_end" | "teardown" | "delivery_window_full" | "delivery_timeout" | "switch_timeout";

interface RtcHooks {
  signal(message: RtcSignal): void;
  switchOutbound(): void;
  receive(message: WireMessage): void;
  ended(): void;
  /** The selected ICE pair's remote address once the data channel is carrying traffic, e.g. "203.0.113.7:41000 udp". */
  peer?(address: string): void;
  diagnostic(event: RtcDiagnostic, reason?: RtcEndReason): void;
}

/** One attempt per authenticated relay session. Its cipher, sequence and decoder never touch the relay's state. */
export class RtcUpgrade {
  #pc?: RTCPeerConnection;
  #dc?: RTCDataChannel;
  #cipher?: Channel;
  #decoder = new FrameDecoder();
  #chunks = new RtcChunkReassembler();
  #seq = 0;
  #signals = Promise.resolve();
  #inbound = Promise.resolve();
  #localIce: RtcIce[] = [];
  #remoteIce: RTCIceCandidateInit[] = [];
  #held: WireMessage[] = [];
  #upgradeTimer: unknown;
  #barrierTimer: unknown;
  #offered = false;
  #probed = false;
  #acknowledged = false;
  #relayBarrier = false;
  #active = false;
  #stopped = false;
  #disposed = false;
  #end?: RtcEnd;
  /** Remote address of the selected candidate pair; read once the pair is nominated, for the Connection panel. */
  #peer?: string;
  #peerTimer?: unknown;
  #peerTries = 0;
  #peerReading = false;

  constructor(
    readonly epoch: number,
    private readonly session: BrowserSession,
    private readonly deps: RtcDeps,
    private readonly hooks: RtcHooks,
  ) {}

  get active(): boolean { return this.#active; }
  get stopping(): boolean { return this.#stopped; }
  get peer(): string | undefined { return this.#peer; }

  async start(): Promise<void> {
    if (this.#stopped) return;
    try {
      const pc = this.deps.createPeerConnection?.({ iceServers: this.deps.iceServers ?? ICE_SERVERS });
      if (!pc) return;
      this.#pc = pc;
      this.#cipher = this.session.openP2pChannel(this.epoch);
      this.#upgradeTimer = this.deps.setTimeout(() => this.#stop("timeout"), this.deps.upgradeTimeoutMs ?? UPGRADE_MS);
      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "closed") this.#stop("ice_failed");
        if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") this.#pollPeer();
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "connected") this.#pollPeer();
      };
      pc.onicecandidate = ({ candidate }) => {
        if (this.#stopped || !candidate) return;
        const msg: RtcIce = {
          k: "rtc_ice", epoch: this.epoch, candidate: candidate.candidate,
          sdpMid: candidate.sdpMid ?? null, sdpMLineIndex: candidate.sdpMLineIndex ?? null,
        };
        if (this.#offered) this.hooks.signal(msg);
        else this.#localIce.push(msg);
      };
      const dc = pc.createDataChannel("cgs-wire", { ordered: true });
      this.#dc = dc;
      dc.binaryType = "arraybuffer";
      dc.onopen = () => this.#probe();
      dc.onclose = () => this.#stop("closed");
      dc.onerror = () => this.#stop("channel_error");
      dc.onmessage = ({ data }) => {
        this.#inbound = this.#inbound.then(() => this.#read(data)).catch(() => {
          this.#stop("decode_failed");
          this.#cipher = undefined;
        });
      };
      const offer = await pc.createOffer();
      if (this.#stopped) return;
      await pc.setLocalDescription(offer);
      if (this.#stopped) return;
      const sdp = pc.localDescription?.sdp ?? offer.sdp;
      if (!sdp) throw new Error("missing offer SDP");
      this.#offered = true;
      this.hooks.signal({ k: "rtc_offer", epoch: this.epoch, sdp });
      this.hooks.diagnostic("rtc_offer");
      for (const ice of this.#localIce) this.hooks.signal(ice);
      this.#localIce = [];
      if (dc.readyState === "open") this.#probe();
    } catch {
      this.#stop("negotiation");
    }
  }

  receiveRelay(message: RtcSignal): void {
    if (message.epoch !== this.epoch) return;
    if (message.k === "rtc_switch_ack" && message.target === "p2p") {
      this.#flushBarrier();
    } else if (message.k === "rtc_end") {
      this.#stop("peer_end");
      this.#flushBarrier();
    } else if (message.k === "rtc_answer" || message.k === "rtc_ice") {
      this.#signals = this.#signals.then(async () => {
        const pc = this.#pc;
        if (!pc || this.#stopped) return;
        if (message.k === "rtc_ice") {
          const candidate = { candidate: message.candidate, sdpMid: message.sdpMid ?? null, sdpMLineIndex: message.sdpMLineIndex ?? null };
          if (pc.remoteDescription) await pc.addIceCandidate(candidate);
          else this.#remoteIce.push(candidate);
        } else if (!pc.remoteDescription) {
          await pc.setRemoteDescription({ type: "answer", sdp: message.sdp });
          for (const candidate of this.#remoteIce) {
            if (this.#stopped) return;
            await pc.addIceCandidate(candidate);
          }
          this.#remoteIce = [];
        }
      }).catch(() => this.#stop("negotiation"));
    }
  }

  /** Called from the relay's outbound queue, only after writing its final switch marker. */
  activate(): boolean {
    if (this.#stopped) return false;
    if (this.#dc?.readyState !== "open") {
      this.#stop("closed");
      return false;
    }
    this.deps.clearTimeout(this.#upgradeTimer);
    this.#active = true;
    this.hooks.diagnostic("rtc_p2p");
    return true;
  }

  /** False if the caller must send the same message over relay instead. */
  async send(message: WireMessage): Promise<boolean> {
    const dc = this.#dc;
    const cipher = this.#cipher;
    if (!dc || !cipher || this.#stopped) return false;
    try {
      const records = await encodeMessage(message);
      if (this.#stopped) return false;
      for (const record of records) {
        for (const chunk of encodeRtcChunks(cipher.seal(record), this.#seq++)) {
          if (this.#stopped) return false;
          if (dc.readyState !== "open") throw new Error("data channel closed");
          dc.send(chunk);
        }
      }
      return true;
    } catch {
      this.#stop("send_failed");
      return false;
    }
  }

  takeEnd(): RtcEnd | undefined {
    const end = this.#end;
    this.#end = undefined;
    return end;
  }

  fallback(reason: "delivery_window_full" | "delivery_timeout" = "delivery_window_full"): void {
    this.#stop(reason);
  }

  close(notifyPeer = false): void {
    this.#disposed = true;
    this.#held = [];
    this.deps.clearTimeout(this.#barrierTimer);
    this.#stop("teardown", notifyPeer);
    this.#cipher = undefined;
  }

  #probe(): void {
    if (!this.#offered || this.#probed || this.#stopped) return;
    this.#probed = true;
    void this.send({ k: "rtc_switch", epoch: this.epoch, target: "p2p" });
    this.#pollPeer();
  }

  /** Retries the stats read until a selected pair with an address shows up; each attempt is one getStats(), and it stops at the first hit. */
  #pollPeer(): void {
    if (this.#stopped || this.#peer !== undefined || this.#peerReading || this.#peerTimer !== undefined) return;
    this.#peerReading = true;
    void this.#readPeer().then((found) => {
      this.#peerReading = false;
      if (found || this.#stopped || this.#peerTries >= PEER_POLL_TRIES) return;
      this.#peerTries++;
      this.#peerTimer = this.deps.setTimeout(() => {
        this.#peerTimer = undefined;
        this.#pollPeer();
      }, PEER_POLL_MS);
    });
  }

  /**
   * The selected candidate pair's remote address, from the browser's stats: what the Connection panel shows instead of
   * the relay URL. Pair selection covers Chrome's transport stat, WebKit's `selected` flag and the spec's nominated pair,
   * and the address is read from either `address` (spec) or `ip` (older WebKit).
   */
  async #readPeer(): Promise<boolean> {
    const pc = this.#pc;
    if (!pc || this.#stopped) return false;
    try {
      const report = await pc.getStats();
      if (this.#stopped) return false;
      type CandidateStat = { address?: string; ip?: string; port?: number; protocol?: string };
      const candidates = new Map<string, CandidateStat>();
      const pairs: RTCIceCandidatePairStats[] = [];
      let selectedPairId: string | undefined;
      report.forEach((stat) => {
        if (stat.type === "transport") {
          if ("selectedCandidatePairId" in stat && typeof stat.selectedCandidatePairId === "string") selectedPairId = stat.selectedCandidatePairId;
        } else if (stat.type === "candidate") {
          candidates.set(stat.id, {
            address: "address" in stat && typeof stat.address === "string" ? stat.address : undefined,
            ip: "ip" in stat && typeof stat.ip === "string" ? stat.ip : undefined,
            port: "port" in stat && typeof stat.port === "number" ? stat.port : undefined,
            protocol: "protocol" in stat && typeof stat.protocol === "string" ? stat.protocol : undefined,
          });
        } else if (stat.type === "candidate-pair") {
          pairs.push(stat as RTCIceCandidatePairStats);
        }
      });
      const pair = pairs.find((p) => p.id === selectedPairId)
        ?? pairs.find((p) => "selected" in p && p.selected === true)
        ?? pairs.find((p) => p.nominated && p.state === "succeeded")
        ?? pairs.find((p) => p.state === "succeeded");
      if (!pair) return false;
      const remote = candidates.get(pair.remoteCandidateId);
      const address = remote?.address || remote?.ip;
      if (!address || typeof remote?.port !== "number") return false;
      const next = `${address}:${remote.port}${remote.protocol ? ` ${remote.protocol}` : ""}`;
      if (next === this.#peer) return true;
      this.#peer = next;
      this.hooks.peer?.(next);
      return true;
    } catch {
      return false; // stats are best effort: the panel keeps showing "unknown" rather than failing the upgrade
    }
  }

  async #read(data: unknown): Promise<void> {
    if (this.#disposed || !this.#cipher) return;
    if (!(data instanceof ArrayBuffer)) throw new Error("non-binary data channel frame");
    const sealed = this.#chunks.push(new Uint8Array(data));
    if (!sealed) return;
    const message = await this.#decoder.push(this.#cipher.open(sealed));
    if (!message || this.#disposed || !this.#cipher) return;
    if (message.k === "rtc_switch_ack") {
      if (message.epoch !== this.epoch || message.target !== "p2p" || !this.#probed || this.#acknowledged || this.#stopped) return;
      this.#acknowledged = true;
      if (!this.#relayBarrier) {
        this.#barrierTimer = this.deps.setTimeout(() => {
          this.#held = [];
          this.#cipher = undefined;
          this.#stop("switch_timeout");
        }, BARRIER_MS);
      }
      this.hooks.switchOutbound();
    } else if (message.k === "rtc_data" || !message.k.startsWith("rtc_")) {
      if (!this.#acknowledged) {
        if (this.#stopped) return;
        throw new Error("application traffic before data channel acknowledgement");
      }
      if (this.#relayBarrier) this.hooks.receive(message);
      else this.#held.push(message);
    }
  }

  #flushBarrier(): void {
    if (this.#relayBarrier || this.#disposed) return;
    this.#relayBarrier = true;
    this.deps.clearTimeout(this.#barrierTimer);
    const held = this.#held;
    this.#held = [];
    for (const message of held) {
      if (this.#disposed) break;
      this.hooks.receive(message);
    }
  }

  #stop(reason: RtcEndReason, notifyPeer = reason !== "peer_end"): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#active = false;
    this.deps.clearTimeout(this.#upgradeTimer);
    this.deps.clearTimeout(this.#peerTimer);
    this.#peerTimer = undefined;
    if (notifyPeer && this.#offered) this.#end = { k: "rtc_end", epoch: this.epoch, reason };
    if (reason !== "teardown") this.hooks.diagnostic(reason === "timeout" ? "rtc_timeout" : "rtc_fallback", reason);
    this.hooks.diagnostic("rtc_end", reason);
    if (reason !== "teardown" || notifyPeer) this.hooks.ended();
    const dc = this.#dc;
    const pc = this.#pc;
    this.#dc = undefined;
    this.#pc = undefined;
    this.#peer = undefined;
    this.#localIce = [];
    this.#remoteIce = [];
    if (dc) {
      dc.onopen = dc.onclose = dc.onerror = dc.onmessage = null;
      dc.close();
    }
    if (pc) {
      pc.oniceconnectionstatechange = pc.onicecandidate = null;
      pc.close();
    }
  }
}
