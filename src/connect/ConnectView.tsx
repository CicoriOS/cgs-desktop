import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createClient } from "../core/client";
import type { Client } from "../core/types";
import { useT } from "../i18n";
import { App } from "../ui/App";
import { ClientProvider } from "../ui/client-context";
import { LinkProvider, type LinkSnapshot } from "../ui/link-context";
import { RelayConnection, type RelayState } from "./connection";
import { StateScreen } from "./screens";

/** The connect page for one `(userId, deviceId)`. The controller owns the link; this view only renders its state and forwards user intent. */
export function ConnectView({ userId, deviceId }: { userId: string; deviceId: string }) {
  const relay = useMemo(() => new RelayConnection(userId, deviceId), [userId, deviceId]);
  const state = useSyncExternalStore(relay.subscribe, relay.getSnapshot);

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

  return state.everLive ? <LiveSession relay={relay} state={state} /> : <StateScreen state={state} relay={relay} />;
}

/** A lost socket does not end the session: keep the client and the app's local UI state until the controller gates access. */
function LiveSession({ relay, state }: { relay: RelayConnection; state: RelayState }) {
  const [client, setClient] = useState<Client>();

  useEffect(() => {
    const c = createClient(relay.transport, relay.host, { cache: relay.history });
    setClient(c);
    return () => c.close();
  }, [relay]);

  return client ? <ConnectedSession relay={relay} state={state} client={client} /> : null;
}

function ConnectedSession({ relay, state, client }: { relay: RelayConnection; state: RelayState; client: Client }) {
  const t = useT();
  // Relay authentication can finish before the child RPC stream has reattached and hydrated.
  const waitingForConversation = useSyncExternalStore(client.subscribe, () => {
    const { childId, connection } = client.getState();
    return childId !== undefined && connection !== "ready";
  });
  const readOnly = state.phase === "readonly";
  const reconnecting = state.reconnecting || (state.phase === "ready" && waitingForConversation);
  // Errors that do not gate access still stop writes and need a manual retry.
  const failed = state.phase === "error";
  const link: LinkSnapshot = {
    mode: state.transport,
    address: state.transport === "p2p" ? relay.peer : state.transport === "relay" ? relay.address : undefined,
    fingerprint: state.emoji,
  };
  return (
    <ClientProvider client={client} readOnly={readOnly} reconnecting={reconnecting || failed}>
      <LinkProvider link={link}>
        <div className="connect-shell" data-transport={state.transport}>
          {reconnecting && <div className="connect-banner" role="status">{t("connect.reconnecting.banner")}</div>}
          {failed && (
            <div className="connect-banner" role="status">
              <span>{state.problem ?? t("connect.error.title")}</span>
              <button type="button" onClick={() => relay.retry()}>{t("connect.retry")}</button>
            </div>
          )}
          {readOnly && (
            <div className="connect-banner" role="status">
              <span>{state.by ? t("connect.readonly.bannerBy", { by: state.by }) : t("connect.readonly.banner")}</span>
              <button type="button" onClick={() => relay.takeover()}>{t("connect.readonly.takeover")}</button>
            </div>
          )}
          <div className="connect-app">
            <App profileUrl="/profile" />
          </div>
        </div>
      </LinkProvider>
    </ClientProvider>
  );
}
