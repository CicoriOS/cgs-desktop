import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createClient } from "../core/client";
import type { Client } from "../core/types";
import { useT } from "../i18n";
import { App } from "../ui/App";
import { ClientProvider } from "../ui/client-context";
import { RelayConnection } from "./connection";
import { StateScreen } from "./screens";

/** The connect page for one `(userId, deviceId)`. The controller owns the link; this view only renders its state and forwards user intent. */
export function ConnectView({ userId, deviceId }: { userId: string; deviceId: string }) {
  const t = useT();
  const relay = useMemo(() => new RelayConnection(userId, deviceId), [userId, deviceId]);
  const state = useSyncExternalStore(relay.subscribe, relay.getSnapshot);
  const [client, setClient] = useState<Client>();
  const live = state.phase === "ready" || state.phase === "readonly";

  useEffect(() => {
    relay.start();
    return () => relay.close();
  }, [relay]);

  // Coming back from the background (or regaining the network): check the link now instead of waiting for a timer Safari may have suspended.
  useEffect(() => {
    const wake = () => {
      if (document.visibilityState === "visible") relay.resume();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    window.addEventListener("online", wake);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pageshow", wake);
      window.removeEventListener("online", wake);
    };
  }, [relay]);

  // The client lives while the link is up: created on ready, kept across ready -> readonly, dropped on any other phase
  // so that the next ready builds a fresh one.
  useEffect(() => {
    if (!live) return;
    const c = createClient(relay.transport, relay.host, { cache: relay.history });
    setClient(c);
    return () => {
      c.close();
      setClient(undefined);
    };
  }, [live, relay]);

  if (live && client) {
    const readOnly = state.phase === "readonly";
    return (
      <ClientProvider client={client} readOnly={readOnly}>
        <div className="connect-shell">
          {readOnly && (
            <div className="connect-banner" role="status">
              <span>{state.by ? t("connect.readonly.bannerBy", { by: state.by }) : t("connect.readonly.banner")}</span>
              <button type="button" onClick={() => relay.takeover()}>
                {t("connect.readonly.takeover")}
              </button>
            </div>
          )}
          <div className="connect-app">
            <App profileUrl="/profile" />
          </div>
        </div>
      </ClientProvider>
    );
  }

  return <StateScreen state={state} relay={relay} />;
}
