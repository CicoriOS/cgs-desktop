import { Check, ExternalLink, KeyRound, Plus, RefreshCw, Search, X } from "lucide-react";
import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { PROVIDER_APIS, type ProviderAccount, type ProviderApi, type ProviderCustom, type ProviderCustomInput, type ProviderOAuthFlow, type ProviderOAuthProvider, type ProviderPreset, type ProvidersApi, type ProvidersView } from "../../core/settings";
import type { ProviderQuotaWindow, ThirdPartyQuotaSnapshot } from "../../core/types";
import { getLocale, useT, type MessageKey } from "../../i18n";
import { providerLogo } from "../../ui/provider-logos";
import { UsageMeter } from "../../ui/UsageMeter";

/** What the custom-provider form edits; `preset` is the selected catalog entry, empty for a free-form provider. */
export interface ProviderDraft {
  id: string;
  name: string;
  api: ProviderApi;
  baseUrl: string;
  apiKey: string;
  keySet: boolean;
  preset: string;
  models: { id: string; name?: string }[];
}

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PAGE_SIZE = 5;
const API_LABELS: Record<ProviderApi, MessageKey> = {
  "openai-completions": "set.providers.api.openaiCompletions",
  "openai-responses": "set.providers.api.openaiResponses",
  "openai-codex-responses": "set.providers.api.openaiCodexResponses",
  "anthropic-messages": "set.providers.api.anthropicMessages",
  "google-generative-ai": "set.providers.api.googleGenerativeAi",
  "google-gemini-cli": "set.providers.api.googleGeminiCli",
};

/** A blank draft, or one filled from a preset / an existing `models.yml` entry. */
export function providerDraft(source?: ProviderPreset | ProviderCustom): ProviderDraft {
  const preset = source && !("source" in source) ? source : undefined;
  const custom = source && "source" in source ? source : undefined;
  return {
    id: preset?.id ?? custom?.id ?? "",
    name: preset?.name ?? custom?.name ?? "",
    api: preset?.api ?? custom?.api ?? "openai-completions",
    baseUrl: preset?.baseUrl ?? custom?.baseUrl ?? "",
    apiKey: "",
    keySet: custom?.apiKey === "set",
    preset: preset?.id ?? "",
    models: custom?.models.length ? custom.models.map(({ id, name }) => ({ id, ...(name ? { name } : {}) })) : [{ id: "" }],
  };
}

/** The IPC write shape; `undefined` means the form is not valid. An omitted key keeps the stored one, `""` clears it. */
export function providerDraftInput(draft: ProviderDraft, clearKey: boolean): ProviderCustomInput | undefined {
  const id = draft.id.trim();
  const models = draft.models
    .map(({ id: modelId, name }) => ({ id: modelId.trim(), ...(name?.trim() ? { name: name.trim() } : {}) }))
    .filter((model) => model.id);
  if (!PROVIDER_ID.test(id) || models.length === 0 || new Set(models.map((model) => model.id)).size !== models.length) return undefined;
  return {
    id,
    ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
    api: draft.api,
    ...(draft.baseUrl.trim() ? { baseUrl: draft.baseUrl.trim() } : {}),
    ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : clearKey && draft.keySet ? { apiKey: "" } : {}),
    models,
  };
}

const percent = (value: number): number => (Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0);

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? `${words[0]![0]!}${words[1]![0]!}` : name.slice(0, 2)).toUpperCase();
}

function timeUntil(at: number, now: number): string {
  const minutes = Math.ceil((at - now) / 60_000);
  if (minutes <= 0) return "";
  const relative = new Intl.RelativeTimeFormat(getLocale() === "zh" ? "zh-CN" : "en", { numeric: "auto" });
  if (minutes < 60) return relative.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  return hours < 24 ? relative.format(hours, "hour") : relative.format(Math.round(hours / 24), "day");
}

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString(getLocale() === "zh" ? "zh-CN" : "en", { hour: "2-digit", minute: "2-digit" });
}

function ProviderMark({ id, name }: { id: string; name: string }) {
  const logo = providerLogo(id);
  return logo
    ? <img src={logo} alt="" />
    : <span className="provider-initials" aria-hidden="true">{initials(name)}</span>;
}

/** A refreshed snapshot carries the account's current quota state; the rest of the account card stays. */
function mergeQuotas(view: ProvidersView, quotas: ThirdPartyQuotaSnapshot[]): ProvidersView {
  return {
    ...view,
    quotas,
    accounts: view.accounts.map((account) => {
      const snapshot = quotas.find((item) => item.providerId === account.providerId);
      return snapshot
        ? { ...account, plan: snapshot.plan ?? account.plan, windows: snapshot.windows, stale: snapshot.stale, fetchedAt: snapshot.fetchedAt }
        : account;
    }),
  };
}

/**
 * Settings → Models: third-party OAuth accounts and custom providers (ADR 0073). Everything is driven by the local
 * sidecar; this component never sees a token or a key, only whether one is stored.
 */
export function ProvidersPanel({ api }: { api?: ProvidersApi }) {
  const t = useT();
  const [view, setView] = useState<ProvidersView>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState<string | null>(null);
  const [flow, setFlow] = useState<ProviderOAuthFlow>();
  const [code, setCode] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [clearKey, setClearKey] = useState(false);
  const [formError, setFormError] = useState<string>();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const opened = useRef<Set<string>>(new Set());
  // The sidecar can emit the first flow event before the oauthStart response arrives; the id lets the response
  // keep the newer state instead of overwriting an input prompt with "waiting".
  const activeFlow = useRef<string | undefined>(undefined);
  const setActiveFlow = (next?: ProviderOAuthFlow): void => {
    activeFlow.current = next?.flowId;
    setFlow(next);
  };

  const fail = (failure: unknown): string => {
    const code = failure instanceof Error ? failure.message : "";
    return code ? `${t("set.ui.actionFailed")} (${code})` : t("set.ui.actionFailed");
  };

  const openFlow = (next: ProviderOAuthFlow, force = false): void => {
    if (!next.url || (!force && opened.current.has(next.flowId))) return;
    opened.current.add(next.flowId);
    // The shell's window-open handler sends http(s) to the system browser and keeps the app window on the client.
    window.open(next.url, "_blank", "noopener,noreferrer");
  };

  useEffect(() => {
    if (!api) return;
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const next = await api.read();
        if (!active) return;
        setView(next);
        setLoadFailed(false);
        setNow(Date.now());
      } catch {
        if (active) setLoadFailed(true);
      }
    };
    void load();
    const stop = api.watch((event) => {
      if (!active) return;
      if (event.type === "view") {
        setView(event.view);
        setNow(Date.now());
        return;
      }
      if (event.type === "quotas") {
        setNow(Date.now());
        setView((current) => (current ? mergeQuotas(current, event.quotas) : current));
        return;
      }
      const next = event.flow;
      if (next.state === "authorized" || next.state === "failed" || next.state === "cancelled") {
        if (activeFlow.current !== next.flowId) return;
        setActiveFlow(undefined);
        setCode("");
        if (next.state === "authorized") {
          setMessage(t("set.providers.oauthDone"));
          void load();
        } else if (next.state === "failed") {
          setError(next.error ? `${t("set.ui.actionFailed")} (${next.error})` : t("set.ui.actionFailed"));
        }
      } else {
        setActiveFlow(next);
        openFlow(next);
      }
    });
    // The reset countdown ages while the page stays open; one tick a minute is enough for a label.
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => {
      active = false;
      stop();
      clearInterval(timer);
    };
  }, [api]);

  const run = (key: string, action: () => Promise<void>): void => {
    setBusy(key);
    setError(undefined);
    setMessage(undefined);
    void action()
      .catch((failure) => setError(fail(failure)))
      .finally(() => setBusy(null));
  };

  const refreshQuotas = (): void =>
    run("quotas", async () => {
      if (!api) return;
      const { quotas } = await api.refreshQuotas();
      setView((current) => (current ? mergeQuotas(current, quotas) : current));
      setMessage(t("set.providers.quotaRefreshed"));
      setNow(Date.now());
    });

  const signIn = (provider: ProviderOAuthProvider): void =>
    run(`oauth:${provider.id}`, async () => {
      if (!api) return;
      const started = await api.oauthStart(provider.id);
      if (activeFlow.current === started.flowId) return;
      setActiveFlow(started);
      openFlow(started);
    });

  const submitCode = (event: SubmitEvent): void => {
    event.preventDefault();
    if (!api || !flow || !code.trim()) return;
    run("code", async () => {
      await api.oauthSubmitInput(flow.flowId, code.trim());
      setCode("");
      setMessage(t("set.providers.waiting"));
    });
  };

  const cancelOAuth = (): void =>
    run("cancel", async () => {
      if (!api || !flow) return;
      await api.oauthCancel(flow.flowId);
      setActiveFlow(undefined);
      setCode("");
    });

  const signOut = (account: ProviderAccount): void =>
    run(`logout:${account.providerId}`, async () => {
      if (!api) return;
      setView(await api.logout(account.providerId));
      setMessage(t("set.providers.loggedOut", { name: account.displayName }));
      setConfirm(null);
    });

  const removeCustom = (provider: ProviderCustom): void =>
    run(`remove:${provider.id}`, async () => {
      if (!api) return;
      setView(await api.removeCustom(provider.id));
      setMessage(t("set.providers.removed", { name: provider.name || provider.id }));
      setConfirm(null);
    });

  const startAdd = (): void => {
    setEditing(null);
    setDraft(providerDraft());
    setClearKey(false);
    setFormError(undefined);
  };

  const startEdit = (provider: ProviderCustom): void => {
    setEditing(provider.id);
    setDraft(providerDraft(provider));
    setClearKey(false);
    setFormError(undefined);
    setConfirm(null);
  };

  const closeForm = (): void => {
    setEditing(null);
    setDraft(null);
    setClearKey(false);
    setFormError(undefined);
  };

  const choosePreset = (id: string): void => {
    setDraft(providerDraft(view?.presets.find((preset) => preset.id === id)));
    setClearKey(false);
    setFormError(undefined);
  };

  const save = (event: SubmitEvent): void => {
    event.preventDefault();
    if (!draft) return;
    const provider = providerDraftInput(draft, clearKey);
    if (!provider) {
      setFormError(t("set.providers.formInvalid"));
      return;
    }
    setFormError(undefined);
    run("save", async () => {
      if (!api) return;
      setView(await api.saveCustom(provider));
      setMessage(t("set.providers.saved"));
      closeForm();
    });
  };

  const resetText = (window: ProviderQuotaWindow): string => {
    if (window.resetAt === undefined) return t("set.providers.used", { n: Math.round(percent(window.usedPercent)) });
    const time = timeUntil(window.resetAt, now);
    return time ? t("set.providers.resetIn", { time }) : t("set.providers.resetSoon");
  };

  if (!api) return <p className="set-card muted">{t("set.providers.unavailable")}</p>;
  if (!view) return <p className="set-card muted" role="status">{t(loadFailed ? "set.ui.loadFailed" : "set.ui.loading")}</p>;

  const query = search.trim().toLowerCase();
  const matches = view.oauth.filter(({ id, name }) => !query || id.toLowerCase().includes(query) || name.toLowerCase().includes(query));
  const pages = Math.ceil(matches.length / PAGE_SIZE);
  const currentPage = pages > 0 ? Math.min(page, pages - 1) : 0;
  const visibleMatches = matches.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  const flowProvider = flow && view.oauth.find((provider) => provider.id === flow.providerId);
  const flowName = flowProvider?.name ?? flow?.providerId ?? "";
  return (
    <section className="set-card providers" aria-labelledby="providers-title">
      <header className="providers-head">
        <div>
          <h3 id="providers-title">{t("set.providers.title")}</h3>
          <p className="set-desc">{t("set.providers.desc")}</p>
        </div>
        <button type="button" className="set-btn" disabled={busy !== null} onClick={refreshQuotas}>
          <RefreshCw className="i" />
          {t(busy === "quotas" ? "set.providers.refreshing" : "set.providers.refresh")}
        </button>
      </header>
      {error && <p className="providers-status" role="alert">{error}</p>}
      {message && <p className="providers-status" role="status"><Check className="i" />{message}</p>}

      <section aria-labelledby="providers-accounts">
        <div className="providers-head">
          <h4 id="providers-accounts">{t("set.providers.accounts")}</h4>
        </div>
        {view.accounts.length === 0 ? <p className="set-desc">{t("set.providers.noAccounts")}</p> : (
          <div className="providers-grid">
            {view.accounts.map((account) => (
              <div className="providers-account" key={account.providerId}
                data-provider={account.providerId === "openai-codex" ? "codex" : account.providerId === "anthropic" ? "claude" : undefined}>
                <div className="providers-account-head">
                  <b className="providers-brand">
                    <ProviderMark id={account.providerId} name={account.displayName} />
                    {account.displayName}
                  </b>
                  {account.plan && <span className="providers-plan">{account.plan}</span>}
                </div>
                {(account.email || account.orgName) && <p className="set-desc">{account.email ?? account.orgName}</p>}
                {account.windows.length > 0 ? account.windows.map((window) => (
                  <div className="providers-limit" key={window.id}>
                    <div>
                      <span>{window.label}</span>
                      <strong className="usage-value">{t("set.providers.remaining", { n: Math.round(percent(window.remainingPercent)) })}</strong>
                    </div>
                    <UsageMeter used={percent(window.usedPercent)} label={`${account.displayName} · ${window.label}`} />
                    <small className="set-desc">{resetText(window)}</small>
                  </div>
                )) : <p className="set-desc">{t("set.providers.noQuota")}</p>}
                <div className="set-actions">
                  {account.stale && <span className="set-desc">{t("set.providers.stale")}</span>}
                  {account.fetchedAt !== undefined && <span className="set-desc">{t("set.providers.updated", { time: clockTime(account.fetchedAt) })}</span>}
                  <span className="grow" />
                  {confirm === `logout:${account.providerId}` ? (
                    <>
                      <button type="button" className="set-btn" disabled={busy !== null} onClick={() => setConfirm(null)}>{t("set.providers.cancel")}</button>
                      <button type="button" className="set-btn danger" disabled={busy !== null} onClick={() => signOut(account)}>{t("set.providers.confirmLogout")}</button>
                    </>
                  ) : (
                    <button type="button" className="set-btn" disabled={busy !== null} onClick={() => setConfirm(`logout:${account.providerId}`)}>{t("set.providers.logout")}</button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="providers-native">
        <h4 id="providers-native">{t("set.providers.native")}</h4>
        <p className="set-desc">{t("set.providers.oauthHelp")}</p>
        <div className="providers-choices">
          <label className="set-search providers-search">
            <Search className="i" aria-hidden="true" />
            <input type="search" aria-label={t("set.providers.filter")} placeholder={t("set.providers.filter")}
              value={search}
              onChange={(event) => {
                setSearch(event.currentTarget.value);
                setPage(0);
              }}
              onInput={(event) => {
                setSearch(event.currentTarget.value);
                setPage(0);
              }} />
          </label>
          {matches.length === 0 && <p className="set-desc" role="status">{t("set.providers.none")}</p>}
          {visibleMatches.map((provider) => (
            <button type="button" className="providers-choice" key={provider.id}
              aria-expanded={flow?.providerId === provider.id || undefined}
              disabled={provider.connected || busy !== null || flow !== undefined}
              onClick={() => signIn(provider)}>
              <span className="providers-brand">
                <ProviderMark id={provider.id} name={provider.name} />
                {provider.name}
              </span>
              <span className="providers-login">
                {t(provider.connected ? "set.providers.connected" : "set.providers.signIn")}
                {!provider.connected && <ExternalLink className="i" />}
              </span>
            </button>
          ))}
          {pages > 1 && (
            <div className="providers-pagination">
              <button type="button" className="set-btn" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
                {t("set.providers.prev")}
              </button>
              <span aria-live="polite">{currentPage + 1} / {pages}</span>
              <button type="button" className="set-btn" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>
                {t("set.providers.next")}
              </button>
            </div>
          )}
        </div>
        {flow && (
          <div className="providers-auth" role="group" aria-label={t("set.providers.native")}>
            <p>{t("set.providers.authorize", { name: flowName })}</p>
            {flow.userCode && <p><span className="set-label">{t("set.providers.userCode")}</span> <code translate="no">{flow.userCode}</code></p>}
            {flow.instructions && <p className="set-desc">{flow.instructions}</p>}
            {flow.state === "waiting" && <p className="set-desc" role="status">{t("set.providers.waiting")}</p>}
            {flow.url && <div className="set-actions">
              <button type="button" className="set-btn" onClick={() => openFlow(flow, true)}>
                <ExternalLink className="i" />{t("set.providers.openBrowser")}
              </button>
            </div>}
            {flow.state === "input" && (
              <form className="providers-form" onSubmit={submitCode}>
                <label className="provider-full">
                  {t("set.providers.callbackCode")}
                  <input className="set-text" aria-label={t("set.providers.callbackCode")} autoComplete="off"
                    value={code} onChange={(event) => setCode(event.currentTarget.value)} />
                </label>
                <p className="set-desc provider-full">{t("set.providers.callbackHint")}</p>
                <div className="set-actions provider-full">
                  <button type="submit" className="set-btn primary" disabled={!code.trim() || busy !== null}>{t("set.providers.submitCode")}</button>
                  <button type="button" className="set-btn" disabled={busy !== null} onClick={cancelOAuth}>{t("set.providers.cancel")}</button>
                </div>
              </form>
            )}
            {flow.state !== "input" && <div className="set-actions">
              <button type="button" className="set-btn" disabled={busy !== null} onClick={cancelOAuth}>{t("set.providers.cancel")}</button>
            </div>}
          </div>
        )}
      </section>

      <section className="providers-custom" aria-labelledby="providers-custom-title">
        <div className="providers-head">
          <h4 id="providers-custom-title">{t("set.providers.custom")}</h4>
          <button type="button" className="set-btn" aria-expanded={draft !== null} aria-controls="providers-add" disabled={busy !== null}
            onClick={() => (draft ? closeForm() : startAdd())}>
            {draft ? <X className="i" /> : <Plus className="i" />}
            {t(draft ? "set.providers.close" : "set.providers.add")}
          </button>
        </div>
        <p className="set-desc">{t("set.providers.customHelp")}</p>
        {view.custom.length === 0 ? <p className="set-desc">{t("set.providers.noCustom")}</p> : (
          <ul>
            {view.custom.map((provider) => {
              const customLogo = providerLogo(provider.id);
              return (
              <li key={provider.id}>
                <span className="providers-brand">{customLogo ? <img src={customLogo} alt="" /> : <KeyRound className="i" />}</span>
                <div>
                  <b>{provider.name || provider.id}</b>
                  <p className="set-desc">{t(API_LABELS[provider.api])} · {t(provider.apiKey === "set" ? "set.providers.keySet" : "set.providers.keyMissing")}</p>
                  <p className="set-desc">{provider.baseUrl ?? provider.id} · {provider.models.map((model) => (model.name ? `${model.name} (${model.id})` : model.id)).join(", ")}</p>
                </div>
                <span className="grow" />
                {confirm === `remove:${provider.id}` ? (
                  <>
                    <button type="button" className="set-btn" disabled={busy !== null} onClick={() => setConfirm(null)}>{t("set.providers.cancel")}</button>
                    <button type="button" className="set-btn danger" disabled={busy !== null} onClick={() => removeCustom(provider)}>{t("set.providers.confirmRemove")}</button>
                  </>
                ) : (
                  <>
                    <button type="button" className="set-btn" disabled={busy !== null} onClick={() => startEdit(provider)}>{t("set.providers.edit")}</button>
                    <button type="button" className="set-btn danger" disabled={busy !== null} onClick={() => setConfirm(`remove:${provider.id}`)}>{t("set.providers.remove")}</button>
                  </>
                )}
              </li>
              );
            })}
          </ul>
        )}
        <div id="providers-add" hidden={draft === null}>
          {draft && (
            <form className="providers-form" onSubmit={save}>
              {editing === null && view.presets.length > 0 && (
                <label>
                  {t("set.providers.preset")}
                  <select className="set-select" aria-label={t("set.providers.preset")} value={draft.preset} onChange={(event) => choosePreset(event.currentTarget.value)}>
                    <option value="">{t("set.providers.presetCustom")}</option>
                    {view.presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
                  </select>
                </label>
              )}
              <label>
                {t("set.providers.id")}
                <input className="set-text" aria-label={t("set.providers.id")} value={draft.id} spellCheck={false}
                  disabled={editing !== null || draft.preset !== ""}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setDraft((current) => current && { ...current, id: value });
                  }} />
              </label>
              <label>
                {t("set.providers.name")}
                <input className="set-text" aria-label={t("set.providers.name")} value={draft.name}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setDraft((current) => current && { ...current, name: value });
                  }} />
              </label>
              <label>
                {t("set.providers.protocol")}
                <select className="set-select" aria-label={t("set.providers.protocol")} value={draft.api}
                  onChange={(event) => {
                    const value = event.currentTarget.value as ProviderApi;
                    setDraft((current) => current && { ...current, api: value });
                  }}>
                  {PROVIDER_APIS.map((protocol) => <option key={protocol} value={protocol}>{t(API_LABELS[protocol])}</option>)}
                </select>
              </label>
              <label className="provider-full">
                {t("set.providers.endpoint")}
                <input className="set-text" type="url" aria-label={t("set.providers.endpoint")} value={draft.baseUrl} placeholder="https://api.example.com/v1"
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setDraft((current) => current && { ...current, baseUrl: value });
                  }} />
              </label>
              <div className="provider-full">
                <span className="set-label">{t("set.providers.models")}</span>
                {draft.models.map((model, index) => (
                  <div className="set-actions" key={index}>
                    <span className="grow">
                      <input className="set-text" aria-label={`${t("set.providers.modelId")} ${index + 1}`} value={model.id} placeholder="model-id" spellCheck={false}
                        onChange={(event) => {
                          const value = event.currentTarget.value;
                          setDraft((current) => current && { ...current, models: current.models.with(index, { ...current.models[index]!, id: value }) });
                        }} />
                    </span>
                    {draft.models.length > 1 && (
                      <button type="button" className="set-btn" aria-label={t("set.providers.removeModel", { id: model.id || index + 1 })}
                        onClick={() => setDraft((current) => current && { ...current, models: current.models.filter((_, i) => i !== index) })}>
                        <X className="i" />
                      </button>
                    )}
                  </div>
                ))}
                <button type="button" className="set-btn" onClick={() => setDraft((current) => current && { ...current, models: [...current.models, { id: "" }] })}>
                  <Plus className="i" />{t("set.providers.addModel")}
                </button>
              </div>
              <label className="provider-full">
                {t("set.providers.key")}
                <input className="set-text" type="password" autoComplete="off" aria-label={t("set.providers.key")} value={draft.apiKey}
                  placeholder={draft.keySet ? t("set.providers.keyKeep") : t("set.providers.keyOptional")}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setClearKey(false);
                    setDraft((current) => current && { ...current, apiKey: value });
                  }} />
              </label>
              {draft.keySet && (
                <div className="set-actions provider-full">
                  <button type="button" className="set-btn" aria-pressed={clearKey} onClick={() => setClearKey(!clearKey)}>
                    {t(clearKey ? "set.providers.keepKey" : "set.providers.clearKey")}
                  </button>
                </div>
              )}
              {formError && <p className="set-desc provider-full" role="alert">{formError}</p>}
              <div className="set-actions provider-full">
                <button type="submit" className="set-btn primary" disabled={busy !== null}>{t(busy === "save" ? "set.providers.saving" : "set.providers.save")}</button>
                <button type="button" className="set-btn" onClick={closeForm}>{t("set.providers.cancel")}</button>
              </div>
            </form>
          )}
        </div>
      </section>
    </section>
  );
}
