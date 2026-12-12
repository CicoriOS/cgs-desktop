import type { ClientOptions } from "../core/client";
import type { ModelRef } from "../core/types";

const KEY = "cgs.smartCompact";

export function smartCompactEnabled(): boolean {
  try { return localStorage.getItem(KEY) === "true"; } catch { return false; }
}

export function setSmartCompactEnabled(enabled: boolean): void {
  localStorage.setItem(KEY, String(enabled));
}

export interface ModelCompactionCapability {
  input?: readonly string[];
  instant?: boolean;
  auto_compact_threshold?: number;
}

export function smartCompactPolicy(
  capabilityFor: (id: string) => Promise<ModelCompactionCapability | undefined>,
): NonNullable<ClientOptions["autoCompact"]> {
  return {
    enabled: smartCompactEnabled,
    async decide(model: ModelRef, used, window) {
      // A third-party model may reuse a CGS model ID; its input modalities come from omp, not CGS.
      const cap = /^cgs-(?:claude|codex|antigravity|openai)$/.test(model.provider) ? await capabilityFor(model.id) : undefined;
      if (model.capabilities?.instant || cap?.instant) return;
      const declared = cap?.auto_compact_threshold;
      const threshold = declared !== undefined && Number.isInteger(declared) && declared >= 1 && declared <= 100 ? declared : undefined;
      const percent = (used / window) * 100;
      if (threshold !== undefined ? percent < threshold : used / window <= .5 && used <= 400_000) return;
      return { mode: (cap?.input ?? model.input)?.includes("image") ? "snapcompact" : "soft", percent: Math.round(percent), threshold };
    },
  };
}
