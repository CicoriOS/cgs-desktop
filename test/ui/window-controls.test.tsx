import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test.each([
  ["darwin", true, 0],
  ["darwin", false, 0],
  ["linux", true, 3],
  ["win32", false, 2],
  [undefined, true, 0],
] as const)("window controls on %s (maximizable: %s) render %i buttons", async (platform, maximizable, count) => {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  const isMaximized = vi.fn(async () => false);
  const onMaximized = vi.fn(() => () => {});
  const desktop = platform ? { platform, window: { isMaximized, onMaximized } } : undefined;
  Object.assign(window, { cgsDesktop: desktop });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { WindowControls } = await import("../../src/ui/WindowControls");
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);

  try {
    await act(async () => root.render(<WindowControls maximizable={maximizable} />));
    expect(document.querySelectorAll(".win-controls")).toHaveLength(count ? 1 : 0);
    expect(document.querySelectorAll(".win-controls button")).toHaveLength(count);
    expect(isMaximized).toHaveBeenCalledTimes(count ? 1 : 0);
    expect(onMaximized).toHaveBeenCalledTimes(count ? 1 : 0);
  } finally {
    await act(async () => root.unmount());
    delete (window as unknown as Window).cgsDesktop;
  }
});
