import { useEffect, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { createClient, type ClientOptions } from "./core/client";
import { bridgeHost, webSocketTransport } from "./core/transport";
import type { HostApi, RpcTransport } from "./core/types";
import type { DesktopHost } from "./desktop/protocol";
import type { DesktopBackend } from "./desktop/backend";
import { ClosePrompt } from "./desktop/close-prompt";
import { getLocale } from "./i18n";
import { App } from "./ui/App";
import { ClientProvider } from "./ui/client-context";
import { desktop } from "./ui/desktop";
// Applies the stored or system theme to the page at load; the Settings screen is a lazy chunk and cannot be what does it.
import "./ui/theme";
import "./ui/styles/base.css";
import "./ui/styles/chat.css";
import "./ui/styles/dock.css";
import "./ui/styles/notice.css";
import "./ui/styles/right.css";
import "./ui/styles/settings.css";
import "./ui/styles/desktop.css";

document.documentElement.lang = getLocale() === "zh" ? "zh-CN" : "en";
if (desktop) {
  document.documentElement.dataset.shell = "desktop";
  document.documentElement.dataset.platform = desktop.platform;
}
if (desktop?.glass) document.documentElement.dataset.glass = "";

type Connect = (childId: string) => RpcTransport;
type Backend = { kind: "web"; connect: Connect; host: HostApi } | (DesktopBackend & { kind: "desktop"; link: DesktopHost });

/**
 * Three backends, in order: `?demo` (in-memory sessions, the desktop dev shell's default), the desktop sidecar
 * (`window.cgsDesktop.host`, ADR 0046), and the dev bridge over WebSocket.
 */
async function backend(): Promise<Backend> {
  if (new URLSearchParams(location.search).has("demo")) {
    // Loaded only on request: a static import would ship the demo conversations in the PWA.
    const { createDemoBackend } = await import("./demo/backend");
    return { kind: "web", ...createDemoBackend() };
  }
  const link = desktop?.host;
  if (link) {
    const { createDesktopBackend } = await import("./desktop/backend");
    return { kind: "desktop", link, ...createDesktopBackend(link) };
  }
  const wsUrl = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
  return { kind: "web", connect: webSocketTransport(wsUrl), host: bridgeHost };
}

function AppRoot({ connect, host, autoCompact, profileUrl }: { connect: Connect; host: HostApi; autoCompact?: ClientOptions["autoCompact"]; profileUrl?: string }) {
  const client = useMemo(() => createClient(connect, host, { autoCompact }), [connect, host, autoCompact]);
  // The desktop shell unmounts the app while the link is down (startup/link page): its polling must stop with it.
  useEffect(() => () => client.close(), [client]);
  return (
    <ClientProvider client={client}>
      <App profileUrl={profileUrl} settingsApi={host.settings} />
    </ClientProvider>
  );
}

if (desktop?.remoteBroker && desktop.host && new URLSearchParams(location.search).has("remoteBroker")) {
  const { runBroker } = await import("./desktop/remote-link");
  runBroker(desktop.remoteBroker, desktop.host);
  desktop.remoteBroker.send({ op: "broker-ready" });
} else {
  await mount();
}

async function mount() {
const resolved = await backend();
const server = import.meta.env.VITE_CGS_BASE_URL;
const profileUrl = typeof server === "string" && /^https?:\/\//i.test(server) && URL.canParse(server) ? new URL("/profile", server).href : undefined;
const root = createRoot(document.getElementById("root")!);
// The element is not mounted here; the desktop shell mounts it only in the `ready` phase (ADR 0046 §1).
// One shell: every window of the desktop app, the in-memory demo included, is the multi-tab window (ADR 0066).
// Only a plain browser (the web client and the PWA) keeps the single-conversation app.
const multiTab = desktop?.tabs !== undefined;
const { TabsApp } = multiTab ? await import("./ui/tabs/TabsApp") : { TabsApp: undefined };
const app = multiTab && TabsApp
  ? <TabsApp connect={resolved.connect} host={resolved.host} autoCompact={resolved.kind === "desktop" ? resolved.autoCompact : undefined} profileUrl={profileUrl} settingsApi={resolved.host.settings} />
  : <AppRoot connect={resolved.connect} host={resolved.host} autoCompact={resolved.kind === "desktop" ? resolved.autoCompact : undefined} profileUrl={profileUrl} />;

// The window close prompt exists in every desktop phase, including the startup pages; it renders nothing in a browser.
if (resolved.kind === "desktop") {
  // Only the desktop build downloads the startup/link pages; the web client and the demo never show them.
  const { DesktopShell } = await import("./desktop/state");
  root.render(
    <>
      <DesktopShell host={resolved.link} app={app} />
      <ClosePrompt />
    </>,
  );
} else {
  root.render(
    <>
      {app}
      <ClosePrompt />
    </>,
  );
}
}
