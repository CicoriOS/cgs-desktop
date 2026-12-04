import { afterEach, expect, test, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function featuresIn(mode: string, shell?: unknown) {
  vi.stubEnv("MODE", mode);
  if (shell) vi.stubGlobal("window", { cgsDesktop: shell });
  vi.resetModules();
  return (await import("../src/ui/features")).FEATURES;
}

test("the PWA has no settings screen, no image preview; the picture button stays", async () => {
  const features = await featuresIn("connect");
  expect(features.settings).toBe(false);
  expect(features.rightPanel).toBe(false);
  expect(features.imagePreview).toBe(false);
  expect(features.attachButton).toBe(true);
});

test("the desktop app has the settings screen and image preview", async () => {
  const features = await featuresIn("production", { host: {} });
  expect(features.settings).toBe(true);
  expect(features.rightPanel).toBe(true);
  expect(features.imagePreview).toBe(true);
});
