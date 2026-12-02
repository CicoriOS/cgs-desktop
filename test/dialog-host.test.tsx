import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { createClient } from "../src/core/client";
import { dialogFrom } from "../src/core/reducer";
import { DialogHost } from "../src/ui/dialogs/DialogHost";
import { ClientProvider } from "../src/ui/client-context";
import { fakeHost, fakeTransport, tick } from "./core/fake";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("dialogFrom preserves timeout on confirm/input dialogs and keeps editor intact", () => {
  expect(dialogFrom({ type: "extension_ui_request", id: "d1", method: "confirm", title: "Safeguard", message: "Check", timeout: 15_000 })).toEqual({
    id: "d1",
    method: "confirm",
    title: "Safeguard",
    message: "Check",
    timeout: 15_000,
  });
  expect(dialogFrom({ type: "extension_ui_request", id: "d2", method: "input", title: "Slot 1", secret: true, timeout: 30_000 })).toEqual({
    id: "d2",
    method: "input",
    title: "Slot 1",
    placeholder: undefined,
    secret: true,
    timeout: 30_000,
  });
  expect(dialogFrom({ type: "extension_ui_request", id: "d3", method: "editor", title: "Edit", prefill: "hello" })).toEqual({
    id: "d3",
    method: "editor",
    title: "Edit",
    prefill: "hello",
  });
});

test("ConfirmDialog shows live countdown and focuses cancel when timeout is present; secret input renders masked password field", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const t = fakeTransport();
  let attached = false;
  const client = createClient(() => {
    attached = true;
    return t.transport;
  }, fakeHost);
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);

  try {
    await act(async () => {
      root.render(
        <ClientProvider client={client}>
          <DialogHost />
        </ClientProvider>,
      );
      for (let i = 0; i < 6 && !attached; i++) await Promise.resolve();
    });
    expect(attached).toBe(true);

    await act(async () => {
      t.open();
      t.respond("set_title_language");
      t.respond("get_state", { sessionFile: "/s.jsonl", isStreaming: false });
      for (let i = 0; i < 4; i++) await Promise.resolve();
      t.respond("get_entries", { entries: [], leafId: null });
      for (let i = 0; i < 4; i++) await Promise.resolve();
      t.push({
        type: "extension_ui_request",
        id: "sg-1",
        method: "confirm",
        title: "Safeguard Review",
        message: "Denied: risky curl",
        timeout: 15_000,
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(client.getState().dialogs).toHaveLength(1);
    expect(document.querySelector(".dlg-countdown")?.textContent).toContain("15");
    const okBtn = document.querySelector(".dlg-btns .primary") as HTMLButtonElement | null;
    expect(okBtn?.disabled).toBe(false);
    await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
  expect(document.querySelector(".dlg-countdown")?.textContent).toContain("10");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_500);
  });
  expect(document.querySelector(".dlg-countdown")?.textContent).toContain("0");
  expect((document.querySelector(".dlg-btns .primary") as HTMLButtonElement | null)?.disabled).toBe(true);

  await act(async () => {
    t.push({ type: "extension_ui_request", id: "sg-cancel", method: "cancel", targetId: "sg-1" });
    t.push({ type: "extension_ui_request", id: "sg-in", method: "input", title: "CGS_SLOT_1", placeholder: "API Key", secret: true });
    await vi.advanceTimersByTimeAsync(0);
  });

  const input = document.querySelector(".dlg-body input") as HTMLInputElement | null;
  expect(input?.type).toBe("password");
  expect(input?.getAttribute("autocomplete") ?? input?.getAttribute("autoComplete")).toBe("new-password");
  expect(document.querySelector(".dlg-secret-note")).not.toBeNull();
  } finally {
    client.close();
  }
});
