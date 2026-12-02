// The signed-out page (ADR 0046 §4, ADR 0060): browser OAuth sign-in, in the app's own visual language.
// The window has no frame, so the page keeps the same draggable title bar and window buttons as the rest of the shell.
// Every login action goes through `window.cgsDesktop.host` (`login.*`); nothing is fetched from the page.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type MessageKey, useT } from "../i18n";
import { WindowControls } from "../ui/WindowControls";
import { desktopHost } from "./backend";
import { createLoginFlow } from "./login-flow";
import type { DesktopHost, HostState } from "./protocol";
import "./login.css";

/** Sidecar error codes (`cgsconnect/local-channel.md` §6.1) to the page's wording. */
const ERROR_KEYS: Record<string, MessageKey> = {
  network: "login.err.network",
  timeout: "login.err.timeout",
  rate_limited: "login.err.rate_limited",
  server: "login.err.server",
  bad_response: "login.err.bad_response",
  rejected: "login.err.rejected",
  denied: "login.err.denied",
  expired: "login.err.expired",
  cancelled: "login.err.cancelled",
  models: "login.err.models",
  device_limit: "login.err.device_limit",
  inactive_account: "login.err.inactive_account",
  internal: "login.err.internal",
  invalid_request: "login.err.invalid_request",
  configure_failed: "login.err.configure_failed",
  link_down: "login.err.link_down",
  link_not_ready: "login.err.link_not_ready",
  call_failed: "login.err.call_failed",
  unknown_method: "login.err.unknown_method",
};

const pad = (n: number) => String(n).padStart(2, "0");

/** "15:00" until `at` (a Unix-ms instant), clamped at zero. */
function remaining(at: number | undefined, now: number): string {
  const seconds = at === undefined ? 0 : Math.max(0, Math.ceil((at - now) / 1000));
  return `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`;
}

/** A 500 ms clock while a countdown is on screen; stops with the screen. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard writes outside user activation or in restricted sandboxes stay silent; the link stays selectable.
  }
}

export function SignedOutGate({ state }: { state: HostState }) {
  const t = useT();
  const host = desktopHost();
  return (
    <div className="host-screen" data-host-state="signed-out">
      <header className="host-titlebar">
        <span className="host-brand">CGS Desktop</span>
        <WindowControls maximizable={false} />
      </header>
      <section className="host-card login-card">
        {host ? <LoginPage host={host} /> : <p className="host-body">{t("login.err.link_down")}</p>}
        <p className="host-detail login-version">{t("host.gate.cli", { cli: state.cli })}</p>
      </section>
    </div>
  );
}

function LoginPage({ host }: { host: DesktopHost }) {
  const t = useT();
  const flow = useMemo(() => createLoginFlow(host), [host]);
  useEffect(() => flow.attach(), [flow]);
  const view = useSyncExternalStore(flow.subscribe, flow.getState);
  const [copied, setCopied] = useState(false);
  const opened = useRef<string>(undefined);
  const now = useNow(view.screen === "waiting");

  // The browser link opens once per link; the button and copy stay for another browser.
  useEffect(() => {
    const url = view.screen === "waiting" ? view.verificationUrl : undefined;
    if (!url || opened.current === url) return;
    opened.current = url;
    window.open(url, "_blank", "noopener,noreferrer");
  }, [view.screen, view.verificationUrl]);

  const errorText = (name: string | undefined): string => {
    if (!name) return "";
    const key = ERROR_KEYS[name];
    return key ? t(key, { code: name }) : t("login.err.unknown", { code: name });
  };

  const copyLink = async () => {
    if (!view.verificationUrl) return;
    await copy(view.verificationUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  if (view.screen === "idle") {
    return (
      <>
        <h1 className="host-title login-hero">{t("login.title")}</h1>
        <p className="host-body">{t("login.lead")}</p>
        <div className="login-actions">
          <button type="button" className="login-btn primary" onClick={() => void flow.startLogin()}>
            {t("login.signIn")}
          </button>
        </div>
      </>
    );
  }

  if (view.screen === "progress") {
    return (
      <>
        <h1 className="host-title">{t("login.progress.title")}</h1>
        <ol className="login-steps">
          <li data-state="active">
            <i aria-hidden="true" />
            <span>{t("login.step.creating")}</span>
          </li>
        </ol>
        <div className="host-spinner" aria-hidden="true" />
        <button type="button" className="login-btn ghost" onClick={() => void flow.cancelLogin()}>
          {t("common.cancel")}
        </button>
      </>
    );
  }

  if (view.screen === "waiting") {
    return (
      <>
        <h1 className="host-title">{t("login.waiting.title")}</h1>
        <p className="host-body">{t("login.waiting.body")}</p>
        {view.userCode ? (
          <div className="login-linkbox">
            <span>{t("login.waiting.code")}</span>
            <code>{view.userCode}</code>
          </div>
        ) : null}
        <div className="login-linkbox">
          <span>{t("login.waiting.link")}</span>
          <code>{view.verificationUrl}</code>
        </div>
        <div className="login-row">
          <button type="button" className="login-btn primary compact" onClick={() => view.verificationUrl && window.open(view.verificationUrl, "_blank", "noopener,noreferrer")}>
            {t("login.waiting.open")}
          </button>
          <button type="button" className="login-btn secondary compact" onClick={() => void copyLink()}>
            {copied ? t("common.copied") : t("common.copy")}
          </button>
        </div>
        <p className="login-wait" role="status">
          <span className="login-pulse" aria-hidden="true" />
          {t("login.waiting.status")}
          {view.expiresAt !== undefined ? <span className="login-remaining">· {t("login.waiting.remaining", { time: remaining(view.expiresAt, now) })}</span> : null}
        </p>
        <button type="button" className="login-btn ghost" onClick={() => void flow.cancelLogin()}>
          {t("common.cancel")}
        </button>
      </>
    );
  }

  if (view.screen === "done") {
    return (
      <>
        <h1 className="host-title">{t("login.done.title")}</h1>
        {view.displayName ? <p className="host-body">{t("login.done.account", { name: view.displayName })}</p> : null}
        <p className="host-body">{t("login.done.body")}</p>
        <div className="host-spinner" aria-hidden="true" />
      </>
    );
  }

  return (
    <>
      <h1 className="host-title">{t("login.error.title")}</h1>
      <p className="login-error" role="alert">{errorText(view.error)}</p>
      <div className="login-row">
        <button type="button" className="login-btn primary compact" onClick={() => void flow.startLogin()}>
          {t("login.retry")}
        </button>
        <button type="button" className="login-btn secondary compact" onClick={() => flow.backToIdle()}>
          {t("login.back")}
        </button>
      </div>
    </>
  );
}
