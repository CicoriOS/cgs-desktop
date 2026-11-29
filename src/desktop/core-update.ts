// Renderer access to the core's update status (ADR 0058). The gear's red dot and the settings row listen here; where there is no
// `desktop.core` (a browser, the demo) the hook stays idle.
import { useEffect, useState } from "react";
import type { CoreUpdateStatus } from "./protocol";
import { desktop } from "../ui/desktop";

/** A newer core is only announced; the dot goes away once it is installed. */
export function coreBadge(status: CoreUpdateStatus | undefined): boolean {
  return status?.phase === "available";
}

export function useCoreUpdate(): CoreUpdateStatus | undefined {
  const api = desktop?.core;
  const [status, setStatus] = useState<CoreUpdateStatus>();
  useEffect(() => {
    if (!api) return;
    let live = true;
    void api.status().then((current) => {
      if (live) setStatus(current);
    }, () => {});
    const stop = api.onStatus((next) => {
      if (live) setStatus(next);
    });
    return () => {
      live = false;
      stop();
    };
  }, [api]);
  return status;
}
