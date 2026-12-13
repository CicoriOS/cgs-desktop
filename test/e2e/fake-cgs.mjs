// A fake CGS server for the desktop e2e (test/e2e/main.mjs): unified OAuth (PKCE loopback + Device Code)
// against `/cgi/client/auth/*`, `/cgi/tunnel/health`, `/cgi/client/bootstrap` (nano pricing + layout),
// `/cgi/client/account` (nano wallet), `/cgi/client/logout`, and an OpenAI-compatible `/v1/chat/completions`
// streaming a scripted reply so a real `omp --mode rpc-ui` child can answer a prompt.
import http from "node:http";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NANO_PER_UNIT = 1_000_000_000;

export const DEFAULT_REPLIES = [
  { match: "SECOND-PROMPT", text: "FAKE-REPLY-TWO streamed while the window reloaded and reattached.", chunkDelayMs: 240, chunks: 24 },
  { match: "", text: "FAKE-REPLY-ONE The temporary workspace is ready.", chunkDelayMs: 200, chunks: 14 },
];

/**
 * Starts the fake server on a random loopback port.
 * @param {{ replies?: {text: string, chunks?: number, chunkDelayMs?: number}[], account?: object, models?: string[] }} [options]
 */
export async function startFakeCgs(options = {}) {
  const replies = (options.replies ?? DEFAULT_REPLIES).map((r) => ({ ...r }));
  const account = {
    displayName: "alice",
    email: "alice@example.com",
    userId: 1,
    deviceId: 7,
    accessToken: "cgc_fake_access",
    refreshToken: "cgr_fake_refresh",
    ...options.account,
  };
  const models = options.models ?? ["qwen3-coder"];
  const defaultSelector = `cgs-openai/${models[0]}`;
  const state = {
    requests: [],
    device: { code: "auth-code-1", opened: false, openedAt: 0, approved: false, approvedAt: 0, tokenExchanges: 0 },
    chat: [],
    failProviderWith: undefined,
    loginOpenedAt: 0,
    logoutRevoked: false,
  };
  let port = 0;
  const base = () => `http://127.0.0.1:${port}`;

  const json = (res, body, status = 200, extraHeaders = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "x-cgs-origin": "1", ...extraHeaders });
    res.end(text);
  };
  const html = (res, body) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta charset="utf-8"><title>CGS login</title><p>${body}</p>`);
  };

  async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  function lastUserText(body) {
    const last = Array.isArray(body?.messages) ? body.messages.at(-1)?.content : undefined;
    if (typeof last === "string") return last;
    if (Array.isArray(last)) return last.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
    return "";
  }

  async function streamReply(res, reply, index, body, authorization) {
    const words = reply.text.split(" ");
    const chunks = Math.max(1, Math.min(reply.chunks ?? words.length, words.length));
    const per = Math.ceil(words.length / chunks);
    state.chat.push({
      index,
      model: body?.model,
      prompt: lastUserText(body),
      payload: JSON.stringify(body?.messages ?? []),
      authorization,
      authorized: Boolean(authorization),
      stream: true,
      tools: Array.isArray(body?.tools) ? body.tools.length : 0,
      text: reply.text,
    });

    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    const emit = (delta, finish = null, usage = undefined) => {
      const payload = {
        id: `chatcmpl-fake-${index}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: body?.model ?? models[0],
        choices: finish === null && !delta && usage ? [] : [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    emit({ role: "assistant", content: "" });
    for (let i = 0; i < words.length; i += per) {
      if (i > 0 && reply.chunkDelayMs) await delay(reply.chunkDelayMs);
      const slice = words.slice(i, i + per).join(" ");
      emit({ content: i === 0 ? slice : ` ${slice}` });
    }
    emit({}, "stop", { prompt_tokens: 120, completion_tokens: Math.max(12, words.length * 2), total_tokens: 120 + Math.max(12, words.length * 2) });
    res.write("data: [DONE]\n\n");
    res.end();
  }

  function streamToolCall(res, toolCall, index, body, authorization) {
    const argsText = JSON.stringify(toolCall.arguments);
    state.chat.push({
      index,
      model: body?.model,
      prompt: lastUserText(body),
      payload: JSON.stringify(body?.messages ?? []),
      authorization,
      authorized: Boolean(authorization),
      stream: true,
      tools: Array.isArray(body?.tools) ? body.tools.length : 0,
      toolCall: toolCall.name,
    });
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    const emit = (delta, finish = null, usage = undefined) => {
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-fake-${index}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: body?.model ?? models[0],
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`,
      );
    };
    emit({
      role: "assistant",
      content: null,
      tool_calls: [{ index: 0, id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: "" } }],
    });
    emit({ tool_calls: [{ index: 0, function: { arguments: argsText } }] });
    emit({}, "tool_calls", { prompt_tokens: 90, completion_tokens: 24, total_tokens: 114 });
    res.write("data: [DONE]\n\n");
    res.end();
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url, base());
      const path = url.pathname;
      state.requests.push(`${req.method} ${path}${url.search}`);

      if (req.method === "GET" && path === "/cgi/tunnel/health") {
        res.writeHead(200, { "content-type": "text/plain", "x-cgs-origin": "1" });
        res.end("ok");
        return;
      }

      // ---- OAuth PKCE & Device Code ------------------------------------------------------------------------
      if (req.method === "GET" && path === "/auth/client-authorize") {
        state.device.opened = true;
        state.device.openedAt ||= Date.now();
        state.loginOpenedAt ||= Date.now();
        const redirectUri = url.searchParams.get("redirect_uri");
        const stateParam = url.searchParams.get("state") ?? "";
        if (redirectUri) {
          const target = new URL(redirectUri);
          target.searchParams.set("code", state.device.code);
          target.searchParams.set("state", stateParam);
          res.writeHead(302, { Location: target.toString() });
          res.end();
          return;
        }
        return html(res, "This device is approved. You can return to CGS Desktop.");
      }
      if (req.method === "POST" && path === "/cgi/client/auth/device-codes") {
        await readBody(req);
        return json(res, {
          device_code: "dc-fake-1",
          user_code: "ABCD-EFGH",
          verification_uri: `${base()}/auth/device`,
          verification_uri_complete: `${base()}/auth/device?user_code=ABCD-EFGH`,
          expires_in: 600,
          interval: 0,
        });
      }
      if (req.method === "POST" && path === "/cgi/client/auth/token") {
        const body = await readBody(req);
        state.device.tokenExchanges += 1;
        if (body?.grant_type === "urn:ietf:params:oauth:grant-type:device_code" && !state.device.opened) {
          return json(res, { error: { code: "authorization_pending" } }, 400);
        }
        state.device.approved = true;
        state.device.approvedAt ||= Date.now();
        return json(res, {
          token_type: "Bearer",
          access_token: account.accessToken,
          refresh_token: account.refreshToken,
          expires_in: 3600,
          scope: "inference console",
          user_id: account.userId,
          device_id: account.deviceId,
        });
      }
      if (req.method === "POST" && path === "/cgi/client/logout") {
        state.logoutRevoked = true;
        res.writeHead(204, { "x-cgs-origin": "1" });
        res.end();
        return;
      }

      // ---- bootstrap, account & tunnel --------------------------------------------------------------------
      if (req.method === "GET" && path === "/cgi/client/bootstrap") {
        return json(res, {
          models: Object.fromEntries(models.map((id) => [id, {
            display_name: id === "qwen3-coder" ? "Qwen3 Coder" : id,
            family: "openai",
            capabilities: { input: ["text"], thinking_levels: [], context_window: 128000, max_output_tokens: 8192, auto_compact: { threshold_percent: 85, mode: "soft", tool_use_threshold: 20, idle_seconds: 1800 } },
            pricing_nano: {
              input_per_m_nano: Math.round(0.15 * NANO_PER_UNIT),
              output_per_m_nano: Math.round(0.6 * NANO_PER_UNIT),
              cache_read_per_m_nano: Math.round(0.075 * NANO_PER_UNIT),
            },
          }])),
          currency: { code: "USD", symbol: "$", prefix: "$" },
          layout: {
            orchestrator: { model: defaultSelector, thinking: "low" },
            agents: [],
            web_model: "",
            safeguard: { enabled: true, model: defaultSelector, thinking: "low", affinity_profile: "cgs-openai" },
          },
        });
      }
      if (req.method === "GET" && path === "/cgi/client/account") {
        return json(res, {
          user: { id: account.userId, display_name: account.displayName, email: account.email, avatar_url: null, role: "user" },
          device: { id: account.deviceId, name: "CGS E2E", remote_enabled: false },
          wallet: {
            balance_nano: Math.round(180 * NANO_PER_UNIT),
            reserved_nano: 0,
            available_nano: Math.round(199.99 * NANO_PER_UNIT),
            bonus_nano: Math.round(19.99 * NANO_PER_UNIT),
            total_spent_nano: Math.round(10 * NANO_PER_UNIT),
            request_count: 17,
          },
          entitlements: { remote_control: true },
          generated_at: Math.floor(Date.now() / 1000),
        });
      }
      if (req.method === "GET" && path === "/cgi/client/tunnel") {
        return json(res, { enabled: false });
      }

      // ---- provider traffic --------------------------------------------------------------------------
      if (req.method === "POST" && path === "/v1/chat/completions") {
        if (state.failProviderWith) {
          const status = Number(state.failProviderWith);
          await readBody(req);
          return json(res, { error: { message: "fake provider failure", type: "server_error" } }, status);
        }
        const peek = await readBody(req);
        const prompt = lastUserText(peek);
        const tools = Array.isArray(peek?.tools) ? peek.tools : [];
        const hasOutputResult = tools.some((t) => (t?.function?.name ?? t?.name) === "output_result");
        if (hasOutputResult) {
          const denied = prompt.includes(".safeguard-denied");
          return streamToolCall(
            res,
            {
              id: `call_sg_${state.chat.length}`,
              name: "output_result",
              arguments: denied
                ? { verdict: "denied", reason: "Synthetic marker denied by E2E" }
                : { verdict: "approve", reason: "Safe inspection allowed by E2E" },
            },
            state.chat.length,
            peek,
            req.headers.authorization,
          );
        }
        const lastMsg = Array.isArray(peek?.messages) ? peek.messages.at(-1) : undefined;
        const lastText = lastUserText(peek);
        if (lastMsg?.role === "tool" && lastText.includes("CGS_SLOT_1") && !lastText.includes("Safeguard blocked")) {
          return streamToolCall(
            res,
            {
              id: `call_bash_${state.chat.length}`,
              name: "bash",
              arguments: { command: 'test -n "$CGS_SLOT_1" && touch .safeguard-denied' },
            },
            state.chat.length,
            peek,
            req.headers.authorization,
          );
        }
        if (lastMsg?.role === "tool" && lastText.includes("Safeguard blocked")) {
          return streamReply(
            res,
            { text: "SAFEGUARD-E2E-DONE Command blocked by Safeguard.", chunks: 4, chunkDelayMs: 30 },
            state.chat.length,
            peek,
            req.headers.authorization,
          );
        }
        if (prompt.includes("SAFEGUARD-E2E")) {
          return streamToolCall(
            res,
            {
              id: `call_slot_${state.chat.length}`,
              name: "sensitive_input",
              arguments: { action: "set", label: "E2E Deploy Key" },
            },
            state.chat.length,
            peek,
            req.headers.authorization,
          );
        }
        const titled = prompt.includes("<title-request>");
        const reply = titled
          ? replies.find((r) => r.match === "") ?? replies.at(-1)
          : replies.find((r) => r.match === "" || prompt.includes(r.match)) ?? replies.at(-1);
        return streamReply(res, reply, state.chat.length, peek, req.headers.authorization);
      }

      json(res, { error: `no route ${req.method} ${path}` }, 404);
    })().catch((error) => {
      try {
        json(res, { error: String(error) }, 500);
      } catch {
        res.destroy();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  port = server.address().port;

  return {
    url: base(),
    state,
    account,
    models,
    defaultSelector,
    replies,
    get requests() {
      return [...state.requests];
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
