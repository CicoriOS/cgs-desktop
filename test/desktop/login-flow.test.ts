// The login page's state machine over a fake local host (cgsconnect/local-channel.md §6.1, ADR 0060):
// OAuth login progress, waiting link (PKCE / Device Code), cancel, done, and error codes.
import { expect, test } from "vitest";
import { createLoginFlow, type LoginHost, type LoginView } from "../../src/desktop/login-flow";

class FakeHost {
  readonly calls: { method: string; params?: unknown }[] = [];
  readonly replies = new Map<string, (params?: unknown) => Promise<unknown>>();
  readonly #listeners = new Set<(name: string, data: unknown) => void>();

  readonly host: LoginHost = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      this.calls.push({ method, params });
      const reply = this.replies.get(method);
      return (reply ? await reply(params) : undefined) as T;
    },
    onEvent: (listener) => {
      this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    },
  };

  emit(name: string, data: unknown): void {
    for (const callback of [...this.#listeners]) callback(name, data);
  }

  login(event: unknown): void {
    this.emit("login", event);
  }
}

function setup() {
  const fake = new FakeHost();
  const flow = createLoginFlow(fake.host);
  const detach = flow.attach();
  return { fake, flow, detach };
}

const expectView = (flow: { getState(): LoginView }, view: Partial<LoginView>) => expect(flow.getState()).toMatchObject(view);

test("browser login: progress, waiting link (PKCE & Device Code), and done come from sidecar events", async () => {
  const { fake, flow } = setup();
  expectView(flow, { screen: "idle" });

  await flow.startLogin();
  expect(fake.calls).toEqual([{ method: "login.start", params: undefined }]);
  expectView(flow, { screen: "progress", step: "creating" });

  fake.login({ phase: "waiting", mode: "pkce", verificationUrl: "https://cgs.example/auth/client-authorize?state=s1", expiresAt: 9_000 });
  expectView(flow, { screen: "waiting", mode: "pkce", verificationUrl: "https://cgs.example/auth/client-authorize?state=s1", expiresAt: 9_000 });

  fake.login({ phase: "waiting", mode: "device_code", verificationUrl: "https://cgs.example/auth/device", userCode: "ABCD-EFGH", expiresAt: 10_000 });
  expectView(flow, { screen: "waiting", mode: "device_code", verificationUrl: "https://cgs.example/auth/device", userCode: "ABCD-EFGH", expiresAt: 10_000 });

  fake.login({ phase: "done", displayName: "alice" });
  expectView(flow, { screen: "done", displayName: "alice" });
});

test("a rejected login.start and a failed event both land on the error screen with the code", async () => {
  const { fake, flow } = setup();
  fake.replies.set("login.start", () => Promise.reject(new Error("link_down")));
  await flow.startLogin();
  expectView(flow, { screen: "error", error: "link_down" });

  fake.replies.delete("login.start");
  await flow.startLogin();
  fake.login({ phase: "failed", error: { code: "device_limit" } });
  expectView(flow, { screen: "error", error: "device_limit" });
});

test("cancel returns to the first screen and ignores the sidecar's cancelled failure", async () => {
  const { fake, flow } = setup();
  await flow.startLogin();
  fake.login({ phase: "waiting", mode: "pkce", verificationUrl: "https://cgs.example/auth/client-authorize" });

  await flow.cancelLogin();
  expect(fake.calls.map((c) => c.method)).toEqual(["login.start", "login.cancel"]);
  expectView(flow, { screen: "idle" });

  fake.login({ phase: "failed", error: { code: "cancelled" } });
  expectView(flow, { screen: "idle" });
});

test("a cancelled failure while still waiting also returns to the first screen", async () => {
  const { fake, flow } = setup();
  await flow.startLogin();
  fake.login({ phase: "waiting", mode: "pkce", verificationUrl: "https://cgs.example/auth/client-authorize" });
  fake.login({ phase: "failed", error: { code: "cancelled" } });
  expectView(flow, { screen: "idle" });
});

test("subscribers hear every change, and detaching stops the event feed", async () => {
  const { fake, flow, detach } = setup();
  const screens: string[] = [];
  const stop = flow.subscribe(() => screens.push(flow.getState().screen));

  await flow.startLogin();
  fake.login({ phase: "waiting", mode: "pkce", verificationUrl: "https://cgs.example/auth/client-authorize" });
  detach();
  fake.login({ phase: "done", displayName: "alice" });
  stop();
  flow.backToIdle();

  expect(screens).toEqual(["progress", "waiting"]);
});
