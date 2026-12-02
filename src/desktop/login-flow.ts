// The login page's state machine (ADR 0046 §4, ADR 0060): unified browser OAuth login (creating -> waiting -> done),
// plus cancel and error screens. Kept out of the component so tests drive it with a fake `host.call`/`host.onEvent`.
import type { DesktopHost } from "./protocol";

export type LoginScreen = "idle" | "progress" | "waiting" | "done" | "error";
export type LoginStep = "creating";

export interface LoginView {
  screen: LoginScreen;
  /** The current step while `screen === "progress"`. */
  step?: LoginStep;
  mode?: "pkce" | "device_code";
  verificationUrl?: string;
  userCode?: string;
  /** Unix milliseconds. */
  expiresAt?: number;
  displayName?: string;
  /** Stable error code (`cgsconnect/local-channel.md` §6.1) of the last failure. */
  error?: string;
}

/** What the page needs from the preload link. */
export type LoginHost = Pick<DesktopHost, "call" | "onEvent">;

const CODE = /^[a-z][a-z0-9_.-]*$/;

/** A `host.call` rejection carries the sidecar's stable code as its message (desktop/preload.cjs). */
function codeOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return CODE.test(text) ? text : "call_failed";
}

const idle: LoginView = { screen: "idle" };

export class LoginFlow {
  readonly #host: LoginHost;
  readonly #listeners = new Set<() => void>();
  #view: LoginView = idle;
  #unsubscribe: (() => void) | null = null;

  constructor(host: LoginHost) {
    this.#host = host;
  }

  /** Subscribes to the sidecar's `login` events; returns the way to stop. Idempotent, so a re-rendered page keeps one. */
  attach(): () => void {
    if (this.#unsubscribe) return this.#unsubscribe;
    const stop = this.#host.onEvent((name, data) => {
      if (name === "login") this.#onEvent(data);
    });
    this.#unsubscribe = () => {
      stop();
      this.#unsubscribe = null;
    };
    return this.#unsubscribe;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getState = (): LoginView => this.#view;

  reset(): void {
    this.#set(idle);
  }

  backToIdle(): void {
    this.#set(idle);
  }

  /** Starts the browser OAuth flow; `login.start` answers at once, so the call settles long before approval. */
  async startLogin(): Promise<void> {
    this.#set({ screen: "progress", step: "creating" });
    try {
      await this.#host.call("login.start");
    } catch (error) {
      this.#set({ screen: "error", error: codeOf(error) });
    }
  }

  /** Aborts the running flow; the page returns to the first screen and ignores the sidecar's `cancelled` failure. */
  async cancelLogin(): Promise<void> {
    if (this.#view.screen !== "progress" && this.#view.screen !== "waiting") return;
    this.#set(idle);
    try {
      await this.#host.call("login.cancel");
    } catch {
      // Closing the page is the visible outcome; a lost link needs no message of its own.
    }
  }

  #onEvent(data: unknown): void {
    const event = (data ?? {}) as {
      phase?: unknown;
      mode?: unknown;
      verificationUrl?: unknown;
      userCode?: unknown;
      expiresAt?: unknown;
      displayName?: unknown;
      error?: { code?: unknown };
    };
    switch (event.phase) {
      case "creating":
        this.#set({ screen: "progress", step: "creating" });
        return;
      case "waiting":
        if (typeof event.verificationUrl !== "string" || !event.verificationUrl) return;
        this.#set({
          screen: "waiting",
          ...(event.mode === "pkce" || event.mode === "device_code" ? { mode: event.mode } : {}),
          verificationUrl: event.verificationUrl,
          ...(typeof event.userCode === "string" && event.userCode ? { userCode: event.userCode } : {}),
          ...(typeof event.expiresAt === "number" ? { expiresAt: event.expiresAt } : {}),
        });
        return;
      case "done":
        this.#set({
          screen: "done",
          ...(typeof event.displayName === "string" && event.displayName ? { displayName: event.displayName } : {}),
        });
        return;
      case "failed": {
        const code = typeof event.error?.code === "string" ? event.error.code : "internal";
        if (code === "cancelled") {
          // The cancel button already moved the page; a flow that finished anyway keeps its own outcome.
          if (this.#view.screen === "progress" || this.#view.screen === "waiting") this.#set(idle);
          return;
        }
        this.#set({ screen: "error", error: code });
        return;
      }
      default:
        return;
    }
  }

  #set(view: LoginView): void {
    this.#view = view;
    for (const listener of this.#listeners) listener();
  }
}

export function createLoginFlow(host: LoginHost): LoginFlow {
  return new LoginFlow(host);
}
