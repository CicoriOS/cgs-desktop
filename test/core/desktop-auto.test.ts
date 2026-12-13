import { afterEach, expect, test } from "vitest";
import { createClient } from "../../src/core/client";
import { initialState } from "../../src/core/reducer";
import type { DesktopAutoMode, DeviceAccountSnapshot, HostApi } from "../../src/core/types";
import { t } from "../../src/i18n";
import { childA, fakeHost, fakeTransport, tick } from "./fake";

const clients = new Set<{ close(): void }>();
afterEach(() => {
  for (const c of clients) c.close();
  clients.clear();
});

async function connectedDesktopAuto({ initialEnabled = true, available = true, mode = "instant" as DesktopAutoMode } = {}) {
  const socket = fakeTransport();
  let pushEnabled: ((enabled: boolean) => void) | undefined;
  let pushAccount: ((account: DeviceAccountSnapshot | null) => void) | undefined;
  const host: HostApi = {
    ...fakeHost,
    watchAccount: (listener) => {
      pushAccount = listener;
      return () => { pushAccount = undefined; };
    },
    watchDesktopAuto: (listener: (enabled: boolean) => void) => {
      pushEnabled = listener;
      if (initialEnabled) listener(true);
      return () => {
        pushEnabled = undefined;
      };
    },
  };
  const c = createClient(() => socket.transport, host, { holdMs: 0 });
  clients.add(c);
  await tick();
  socket.open();
  await tick();
  socket.respond("set_title_language");
  socket.respond("get_state", { model: { provider: "cgs-openai", id: "cgs-instant", name: "Instant", capabilities: { instant: true }, input: ["text"] }, isStreaming: false });
  await tick();
  socket.respond("get_entries", { entries: [], leafId: null });
  await tick();
  if (initialEnabled) {
    socket.respond("get_desktop_auto", { available, mode });
    await tick();
  }
  return {
    socket,
    c,
    pushAccount: (account: DeviceAccountSnapshot) => pushAccount?.(account),
    setPluginEnabled: (enabled: boolean) => pushEnabled?.(enabled),
  };
}

test("opening the picker discovers layouts published after hydration without blocking normal models", async () => {
  const { socket, c } = await connectedDesktopAuto({ available: false });
  const rows = c.actions.pickerRows();
  socket.respond("get_model_picker", { rows: [{ provider: "p", id: "m" }], recent: 0, total: 1 });
  expect((await rows).rows[0]?.id).toBe("m");
  socket.respond("get_desktop_auto", { available: true, mode: "manual" });
  await tick();
  expect(c.getState().desktopAuto).toEqual({ available: true, mode: "manual" });
});

test("a post-bootstrap account push exposes Auto without reopening the conversation", async () => {
  const { socket, c, pushAccount } = await connectedDesktopAuto({ available: false });
  pushAccount({ displayName: "Test", balance: "1", stale: false, fetchedAt: 42 });
  socket.respond("get_desktop_auto", { available: true, mode: "instant" });
  await tick();
  expect(c.getState().desktopAuto).toEqual({ available: true, mode: "instant" });
});

test("initialState defaults desktopAuto to unavailable manual non-resolving", () => {
  expect(initialState().desktopAuto).toEqual({ available: false, mode: "manual" });
});

test("without watchDesktopAuto, desktop auto RPCs are never invoked", async () => {
  const socket = fakeTransport();
  const c = createClient(() => socket.transport, fakeHost, { holdMs: 0 });
  clients.add(c);
  await tick();
  socket.open();
  await tick();
  socket.respond("set_title_language");
  socket.respond("get_state", { model: { provider: "p", id: "m", name: "M" }, isStreaming: false });
  await tick();
  socket.respond("get_entries", { entries: [], leafId: null });
  await tick();

  expect(socket.sent.some((f) => f.type === "get_desktop_auto")).toBe(false);
  await c.actions.setDesktopAuto("auto");
  expect(socket.sent.some((f) => f.type === "set_desktop_auto")).toBe(false);
  expect(c.getState().desktopAuto).toEqual({ available: false, mode: "manual" });
});

test("watchDesktopAuto enables lazily and disabling cancels pending resolve and restores draft without RPCs", async () => {
  const { socket, c, setPluginEnabled } = await connectedDesktopAuto({ initialEnabled: false });
  expect(socket.sent.some((f) => f.type === "get_desktop_auto")).toBe(false);

  setPluginEnabled(true);
  await tick();
  socket.respond("get_desktop_auto", { available: true, mode: "auto" });
  await tick();
  expect(c.getState().desktopAuto).toEqual({ available: true, mode: "auto" });

  const sending = c.actions.send("keep my prompt");
  await tick();
  expect(c.getState().autoPreview?.user.text).toBe("keep my prompt");
  expect(socket.sent.filter((f) => f.type === "resolve_desktop_auto")).toHaveLength(1);

  const sentBeforeDisable = socket.sent.length;
  setPluginEnabled(false);
  expect(c.getState().desktopAuto).toEqual({ available: false, mode: "manual" });
  expect(c.getState().autoPreview).toBeUndefined();
  expect(c.getState().draftRestore?.text).toBe("keep my prompt");
  expect(socket.sent.length).toBe(sentBeforeDisable);

  // Late classification result is ignored and never sends prompt.
  socket.respond("resolve_desktop_auto", { available: true, mode: "daily" });
  await sending;
  expect(socket.sent.some((f) => f.type === "prompt")).toBe(false);
  expect(c.getState().desktopAuto).toEqual({ available: false, mode: "manual" });
});

test("auto mode resolves once before prompt, updates state, and skips steer and slash commands", async () => {
  const { socket, c } = await connectedDesktopAuto({ mode: "instant" });

  const setP = c.actions.setDesktopAuto("auto");
  await tick();
  socket.respond("set_desktop_auto", { available: true, mode: "auto" });
  await tick();
  socket.respond("get_state", { model: { provider: "cgs-openai", id: "cgs-instant", capabilities: { instant: true } }, isStreaming: false });
  await setP;
  expect(c.getState().desktopAuto).toEqual({ available: true, mode: "auto" });

  const sending = c.actions.send("refactor parser");
  const preview = c.getState().autoPreview;
  expect(preview?.user.text).toBe("refactor parser");
  expect(c.getState().run.streaming).toBe(false);
  await tick();
  expect(socket.sent.at(-1)).toMatchObject({ type: "resolve_desktop_auto", text: "refactor parser" });
  expect(socket.sent.some((f) => f.type === "prompt")).toBe(false);

  socket.respond("resolve_desktop_auto", { available: true, mode: "daily" });
  await tick();
  expect(c.getState().desktopAuto).toEqual({ available: true, mode: "daily" });
  expect(c.getState().autoPreview?.id).toBe(preview?.id);
  socket.respond("get_state", { model: { provider: "cgs-claude", id: "sonnet", name: "Sonnet" }, thinkingLevel: "medium", configuredThinkingLevel: "medium", isStreaming: false });
  await tick();
  expect(socket.sent.at(-1)).toMatchObject({ type: "prompt", message: "refactor parser" });
  expect(c.getState().autoPreview).toBeUndefined();
  expect(c.getState().turns.map((turn) => turn.id)).toEqual([preview?.id]);
  socket.respond("prompt", { agentInvoked: true });
  await sending;

  // Steering while busy must not classify even if re-armed to auto.
  socket.push({ type: "agent_start" });
  const steerSend = c.actions.send("also check tests");
  await tick();
  expect(socket.sent.filter((f) => f.type === "resolve_desktop_auto")).toHaveLength(1);
  expect(socket.sent.at(-1)).toMatchObject({ type: "steer", message: "also check tests" });
  socket.respond("steer");
  await steerSend;
  socket.push({ type: "prompt_result", status: "completed", sessionSettled: true });
  socket.respond("get_state", { model: { provider: "cgs-claude", id: "sonnet", name: "Sonnet" }, isStreaming: false });
  await tick();

  // Local slash command skips resolve_desktop_auto.
  const rearm = c.actions.setDesktopAuto("auto");
  await tick();
  socket.respond("set_desktop_auto", { available: true, mode: "auto" });
  await tick();
  socket.respond("get_state", {});
  await rearm;

  const slashSend = c.actions.send("/compact soft");
  await tick();
  expect(socket.sent.filter((f) => f.type === "resolve_desktop_auto")).toHaveLength(1);
  expect(socket.sent.at(-1)).toMatchObject({ type: "prompt", message: "/compact soft" });
  socket.respond("prompt", { agentInvoked: false });
  await slashSend;
});

test("stop, setDesktopAuto(manual), and setModel cancel in-flight resolve, restore draft, and drop late results", async () => {
  const { socket, c } = await connectedDesktopAuto({ mode: "auto" });

  // 1. Cancel via stop()
  const send1 = c.actions.send("first attempt");
  await tick();
  expect(c.getState().autoPreview?.user.text).toBe("first attempt");
  const stopping = c.actions.stop();
  expect(c.getState().autoPreview).toBeUndefined();
  expect(c.getState().turns).toEqual([]);
  expect(c.getState().draftRestore?.text).toBe("first attempt");
  await tick();
  expect(socket.sent.at(-1)).toMatchObject({ type: "set_desktop_auto", mode: "manual" });
  socket.respond("set_desktop_auto", { available: true, mode: "manual" });
  await stopping;
  socket.respond("resolve_desktop_auto", { available: true, mode: "pro" });
  await send1;
  expect(socket.sent.some((f) => f.type === "prompt")).toBe(false);
  expect(c.getState().desktopAuto.mode).toBe("manual");

  // 2. Cancel via setModel()
  const arm = c.actions.setDesktopAuto("auto");
  await tick();
  socket.respond("set_desktop_auto", { available: true, mode: "auto" });
  await tick();
  socket.respond("get_state", {});
  await arm;

  const send2 = c.actions.send("second attempt");
  await tick();
  const switching = c.actions.setModel("cgs-openai", "gpt-5");
  expect(c.getState().autoPreview).toBeUndefined();
  expect(c.getState().draftRestore?.text).toBe("second attempt");
  await tick();
  socket.respond("set_model");
  await tick();
  socket.respond("get_state", { model: { provider: "cgs-openai", id: "gpt-5", name: "GPT-5" } });
  await tick();
  socket.respond("get_desktop_auto", { available: true, mode: "manual" });
  await switching;
  socket.respond("resolve_desktop_auto", { available: true, mode: "eco" });
  await send2;
  expect(socket.sent.some((f) => f.type === "prompt")).toBe(false);
  expect(c.getState().desktopAuto.mode).toBe("manual");
});

test("losing control during resolve cancels without RPC and regaining control refreshes desktopAuto", async () => {
  const { socket, c } = await connectedDesktopAuto({ mode: "auto" });
  const send = c.actions.send("lost control prompt");
  await tick();
  expect(c.getState().autoPreview?.user.text).toBe("lost control prompt");

  const countBeforeLoss = socket.sent.length;
  socket.push({ type: "cgs_control", childId: "a", controller: { kind: "remote", name: "Phone" }, you: false });
  expect(c.getState().desktopAuto).toEqual({ available: true, mode: "manual" });
  expect(c.getState().autoPreview).toBeUndefined();
  expect(c.getState().draftRestore?.text).toBe("lost control prompt");
  expect(socket.sent.length).toBe(countBeforeLoss);

  socket.respond("resolve_desktop_auto", { available: true, mode: "daily" });
  await send;
  expect(socket.sent.some((f) => f.type === "prompt")).toBe(false);

  socket.push({ type: "cgs_control", childId: "a", controller: { kind: "desktop", name: "MacBook" }, you: true });
  await tick();
  expect(socket.sent.at(-1)).toMatchObject({ type: "get_desktop_auto" });
  socket.respond("get_desktop_auto", { available: true, mode: "manual" });
  await tick();
});

test("desktop_auto_failed, instant_unavailable, and instant image restriction preserve input without sending prompt", async () => {
  const { socket, c } = await connectedDesktopAuto({ mode: "auto" });

  // 1. desktop_auto_failed during resolve
  const sendFail = c.actions.send("classify fail");
  await tick();
  socket.fail("resolve_desktop_auto", "desktop_auto_failed", "desktop_auto_failed");
  await sendFail;
  expect(c.getState().autoPreview).toBeUndefined();
  expect(c.getState().turns).toEqual([]);
  expect(c.getState().draftRestore?.text).toBe("classify fail");
  expect(c.getState().toast?.text).toBe(t("auto.failed"));
  expect(socket.sent.some((f) => f.type === "prompt")).toBe(false);
  socket.respond("get_desktop_auto", { available: true, mode: "auto" });
  socket.respond("get_state", {});
  await tick();

  // 2. instant_unavailable on setDesktopAuto
  const setInstant = c.actions.setDesktopAuto("instant");
  await tick();
  socket.fail("set_desktop_auto", "instant_unavailable", "instant_unavailable");
  await setInstant;
  expect(c.getState().toast?.text).toBe(t("instant.unavailable"));
  socket.respond("get_desktop_auto", { available: true, mode: "auto" });
  socket.respond("get_state", {});
  await tick();

  // 3. Auto resolves to text-only instant when user attached an image
  const img = { mimeType: "image/png", data: "aGVsbG8=" };
  const sendImg = c.actions.send("describe image", [img]);
  await tick();
  socket.respond("resolve_desktop_auto", { available: true, mode: "instant" });
  await tick();
  socket.respond("get_state", { model: { provider: "cgs-openai", id: "cgs-instant", capabilities: { instant: true }, input: ["text"] }, isStreaming: false });
  await sendImg;
  expect(c.getState().autoPreview).toBeUndefined();
  expect(c.getState().draftRestore).toMatchObject({ text: "describe image", images: [img] });
  expect(c.getState().toast?.text).toBe(t("instant.textOnly"));
  expect(socket.sent.some((f) => f.type === "prompt")).toBe(false);

  // 4. resolve_desktop_auto resolves to instant and prompt fails with instant_quota_exhausted -> opens choice, preserves input, no paid fallback
  const hostExhausted = await connectedDesktopAuto({ mode: "auto" });
  const exhaustedSock = hostExhausted.socket;
  const exhaustedClient = hostExhausted.c;

  const sendExhausted = exhaustedClient.actions.send("chitchat");
  await tick();
  exhaustedSock.respond("resolve_desktop_auto", { available: true, mode: "instant" });
  await tick();
  exhaustedSock.respond("get_state", { model: { provider: "cgs-openai", id: "cgs-instant", capabilities: { instant: true }, input: ["text"] }, isStreaming: false });
  await tick();
  expect(exhaustedSock.sent.at(-1)).toMatchObject({ type: "prompt", message: "chitchat" });
  exhaustedSock.fail("prompt", "quota exhausted", "instant_quota_exhausted");
  await sendExhausted;
  expect(exhaustedClient.getState().draftRestore?.text).toBe("chitchat");
  expect(exhaustedClient.getState().instantQuotaChoice?.state.status).toBe("exhausted");

  // 5. Code-less desktop_auto_failed message also maps to localized toast
  const setFail = exhaustedClient.actions.setDesktopAuto("eco");
  await tick();
  exhaustedSock.fail("set_desktop_auto", "desktop_auto_failed");
  await setFail;
  expect(exhaustedClient.getState().toast?.text).toBe(t("auto.failed"));
});

test("navigating to another session discards late resolve without restoring old draft into new session", async () => {
  const { socket, c } = await connectedDesktopAuto({ mode: "auto" });
  const send = c.actions.send("old session draft");
  await tick();
  expect(c.getState().autoPreview?.user.text).toBe("old session draft");

  const opening = c.actions.openSession("/other.jsonl", "/work");
  await tick();
  expect(c.getState().desktopAuto).toEqual({ available: false, mode: "manual" });
  expect(c.getState().autoPreview).toBeUndefined();
  expect(c.getState().draftRestore).toBeUndefined();

  // Resolve on old socket completes late -> ignored, no prompt, no draftRestore bleed.
  socket.respond("resolve_desktop_auto", { available: true, mode: "daily" });
  await send;
  expect(socket.sent.some((f) => f.type === "prompt")).toBe(false);
  expect(c.getState().draftRestore).toBeUndefined();

  socket.open();
  await opening;
});

test("older server returning Unknown command for get_desktop_auto leaves desktopAuto unavailable without toast", async () => {
  const socket = fakeTransport();
  const c = createClient(() => socket.transport, {
    ...fakeHost,
    watchDesktopAuto: (listener) => {
      listener(true);
      return () => {};
    },
  }, { holdMs: 0 });
  clients.add(c);
  await tick();
  socket.open();
  await tick();
  socket.respond("set_title_language");
  socket.respond("get_state", { model: { provider: "p", id: "m", name: "M" }, isStreaming: false });
  await tick();
  socket.respond("get_entries", { entries: [], leafId: null });
  await tick();
  socket.fail("get_desktop_auto", "Unknown command: get_desktop_auto");
  await tick();
  expect(c.getState().desktopAuto).toEqual({ available: false, mode: "manual" });
  expect(c.getState().toast).toBeUndefined();
});

test("model_changed arriving between resolve_desktop_auto dispatch and response does not cancel the submit", async () => {
  const { socket, c } = await connectedDesktopAuto({ mode: "auto" });
  const sending = c.actions.send("classify with model_changed");
  await tick();
  expect(c.getState().autoPreview?.user.text).toBe("classify with model_changed");
  const getDesktopAutoBefore = socket.sent.filter((f) => f.type === "get_desktop_auto").length;

  // omp emits model_changed while applying the tier during resolve_desktop_auto.
  socket.push({ type: "model_changed" });
  await tick();
  expect(socket.sent.filter((f) => f.type === "get_desktop_auto")).toHaveLength(getDesktopAutoBefore);
  socket.respond("get_state", { model: { provider: "cgs-claude", id: "sonnet", name: "Sonnet" }, isStreaming: false });
  await tick();
  expect(c.getState().autoPreview?.user.text).toBe("classify with model_changed");

  socket.respond("resolve_desktop_auto", { available: true, mode: "daily" });
  await tick();
  socket.respond("get_state", { model: { provider: "cgs-claude", id: "sonnet", name: "Sonnet" }, isStreaming: false });
  await tick();
  expect(socket.sent.at(-1)).toMatchObject({ type: "prompt", message: "classify with model_changed" });
  socket.respond("prompt", { agentInvoked: true });
  await sending;
});

test("quick send before setDesktopAuto(auto) settles waits instead of sending prematurely on previous paid model", async () => {
  const { socket, c } = await connectedDesktopAuto({ mode: "manual" });

  const switching = c.actions.setDesktopAuto("auto");
  const sending = c.actions.send("wait for auto");
  expect(c.getState().autoPreview?.user.text).toBe("wait for auto");
  await tick();

  // Only set_desktop_auto is in flight; no premature prompt was sent on manual paid model.
  expect(socket.sent.some((f) => f.type === "prompt")).toBe(false);
  expect(socket.sent.some((f) => f.type === "resolve_desktop_auto")).toBe(false);

  socket.respond("set_desktop_auto", { available: true, mode: "auto" });
  await tick();
  socket.respond("get_state", { model: { provider: "cgs-claude", id: "sonnet", name: "Sonnet" }, isStreaming: false });
  await switching;
  await tick();

  // Now send proceeds into resolve_desktop_auto!
  expect(socket.sent.at(-1)).toMatchObject({ type: "resolve_desktop_auto", text: "wait for auto" });
  socket.respond("resolve_desktop_auto", { available: true, mode: "instant" });
  await tick();
  socket.respond("get_state", { model: { provider: "cgs-openai", id: "cgs-instant", capabilities: { instant: true }, input: ["text"] }, isStreaming: false });
  await tick();
  expect(socket.sent.at(-1)).toMatchObject({ type: "prompt", message: "wait for auto" });
  socket.respond("prompt", { agentInvoked: true });
  await sending;

  // If switching to auto fails while send is waiting, restore draft and never send on paid model.
  const switchToManual = c.actions.setDesktopAuto("manual");
  await tick();
  socket.respond("set_desktop_auto", { available: true, mode: "manual" });
  await tick();
  socket.respond("get_state", { model: { provider: "cgs-claude", id: "sonnet", name: "Sonnet" }, isStreaming: false });
  await switchToManual;

  const failSwitch = c.actions.setDesktopAuto("auto");
  const blockedSend = c.actions.send("must not pay");
  await tick();
  const promptsBefore = socket.sent.filter((f) => f.type === "prompt").length;
  socket.fail("set_desktop_auto", "desktop_auto_failed", "desktop_auto_failed");
  await failSwitch;
  await blockedSend;
  expect(c.getState().autoPreview).toBeUndefined();
  expect(socket.sent.filter((f) => f.type === "prompt")).toHaveLength(promptsBefore);
  expect(c.getState().draftRestore?.text).toBe("must not pay");
  socket.respond("get_desktop_auto", { available: true, mode: "manual" });
  socket.respond("get_state", {});
  await tick();
});
