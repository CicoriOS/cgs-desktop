import { afterEach, expect, test } from "vitest";
import { webSocketTransport } from "../../src/core/transport";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  onopen: (() => void) | undefined;
  onmessage: ((event: { data: string }) => void) | undefined;
  onclose: ((event: { code: number }) => void) | undefined;
  readonly sent: string[] = [];

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(frame: string): void {
    this.sent.push(frame);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  closeFromPeer(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }

  message(data: string): void {
    this.onmessage?.({ data });
  }
}

const OriginalWebSocket = globalThis.WebSocket;

afterEach(() => {
  globalThis.WebSocket = OriginalWebSocket;
  FakeWebSocket.instances = [];
});

test("ignores events from a stale socket after reconnecting", async () => {
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  const received: string[] = [];
  const statuses: string[] = [];
  const transport = webSocketTransport("ws://test", 0)("child");
  transport.onFrame((frame) => received.push(frame));
  transport.onStatus((status) => statuses.push(status));

  const first = FakeWebSocket.instances[0]!;
  first.open();
  first.closeFromPeer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const second = FakeWebSocket.instances[1]!;
  second.open();

  first.message("stale");
  first.closeFromPeer();
  second.message("current");

  expect(received).toEqual(["current"]);
  expect(statuses).toEqual(["ready", "closed", "connecting", "ready"]);
  transport.close();
});
