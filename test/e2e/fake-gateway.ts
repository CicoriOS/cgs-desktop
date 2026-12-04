/// <reference types="bun-types" />
// Local-only MUX adapter for the scripted provider in fake-cgs.mjs.
import { serve } from "bun";
import {
  decodeEnvelope, encodeEnvelope, GATEWAY_WS_PATH, type GatewayOutboundCtrl,
} from "../../../cgscli/packages/connect/src/gateway/wire.ts";

const upstream = new URL(process.argv[2]!);
if (upstream.protocol !== "http:" || upstream.hostname !== "127.0.0.1") {
  throw new Error("The E2E gateway requires a loopback fixture");
}
type Upload = {
  headers: Headers;
  chunks: Uint8Array[];
  abort: AbortController;
};
type SocketData = { authorization: string; uploads: Map<string, Upload> };
let generation = 0;
const server = serve<SocketData>({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req, server) {
    const { pathname, search } = new URL(req.url);
    if (pathname === GATEWAY_WS_PATH) {
      const data = { authorization: req.headers.get("authorization") ?? "", uploads: new Map() };
      if (server.upgrade(req, { data })) return;
      return new Response(null, { status: 400 });
    }
    const url = new URL(upstream);
    url.pathname = pathname;
    url.search = search;
    return fetch(url, { method: req.method, headers: req.headers, body: req.body, redirect: "manual" });
  },
  websocket: {
    async message(ws, frame) {
      if (typeof frame === "string") return ws.close(1003, "binary frames required");
      const { ctrl, payload } = decodeEnvelope<GatewayOutboundCtrl>(frame);
      const send = (control: object, bytes?: Uint8Array) => ws.send(encodeEnvelope(control, bytes));
      const uploads = ws.data.uploads;
      switch (ctrl.type) {
        case "attach":
          send({
            type: "attach_ok", connection_id: ctrl.connection_id, generation: ++generation,
            limits: { max_frame_bytes: 1 << 20, max_body_bytes: 16 << 20, replay_buffer_bytes: 2 << 20 },
          });
          return;
        case "ping": send({ type: "pong", ts: ctrl.ts }); return;
        case "ack": return;
        case "cancel": {
          const upload = uploads.get(ctrl.request_id);
          upload?.abort.abort();
          send({ type: "cancel_ack", request_id: ctrl.request_id, state: upload ? "cancelled" : "already_finished" });
          return;
        }
        case "req_head": {
          // Never forward arbitrary routes or origins from the device.
          if (ctrl.method !== "POST" || !ctrl.path.endsWith("/v1/chat/completions")) {
            send({ type: "resp_head", request_id: ctrl.request_id, seq: 1, status: 404, headers: [] });
            send({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: true });
            return;
          }
          const headers = new Headers(ctrl.headers);
          headers.delete("content-length");
          if (ws.data.authorization) headers.set("authorization", ws.data.authorization);
          uploads.set(ctrl.request_id, { headers, chunks: [], abort: new AbortController() });
          break;
        }
      }
      const id = ctrl.request_id;
      const upload = uploads.get(id);
      if (!upload) return;
      upload.chunks.push(payload);
      if (!ctrl.eof) {
        if (ctrl.type === "req_head") send({ type: "accepted", request_id: id, state: "uploading" });
        return;
      }
      let seq = 0;
      try {
        send({ type: "accepted", request_id: id, state: "running" });
        const response = await fetch(new URL("/v1/chat/completions", upstream), {
          method: "POST", headers: upload.headers, body: Buffer.concat(upload.chunks), signal: upload.abort.signal,
        });
        send({ type: "resp_head", request_id: id, seq: ++seq, status: response.status, headers: [...response.headers] });
        if (response.body) for await (const bytes of response.body) {
          send({ type: "resp_body", request_id: id, seq: ++seq, eof: false }, bytes);
        }
        send({ type: "resp_body", request_id: id, seq: ++seq, eof: true });
      } catch {
        if (!upload.abort.signal.aborted) {
          send({ type: "stream_error", request_id: id, seq: ++seq, code: "fixture_error", message: "Scripted provider failed" });
        }
      } finally {
        uploads.delete(id);
      }
    },
    close(ws) {
      for (const upload of ws.data.uploads.values()) upload.abort.abort();
      ws.data.uploads.clear();
    },
  },
});
console.log(server.url.origin);
