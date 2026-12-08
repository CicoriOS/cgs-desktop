import { ArrowLeft } from "lucide-react";
import { useEffect, useState } from "react";
import type { SettingsAction, SettingsControl, SettingsSection } from "../../../packages/desktop-plugin-sdk";
import { useEffectiveLocaleTag, useLocale } from "../../i18n";
import type { DesktopPlugins, DesktopPluginStatus, PluginReview } from "../plugins";
import { formatPluginError, localizePluginMeta, pluginText } from "../plugins-i18n";

export function PluginsPanel({ api, initialPluginId }: { api: DesktopPlugins; initialPluginId?: string }) {
  const locale = useLocale();
  const localeTag = useEffectiveLocaleTag();
  const text = pluginText[locale];
  const [list, setList] = useState<DesktopPluginStatus[]>();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [selectedId, select] = useState(initialPluginId);
  const [manager, setManager] = useState(false);
  const selected = list?.find((item) => item.id === selectedId && item.enabled);
  useEffect(() => {
    let live = true;
    let changed = false;
    const off = api.onChanged((next) => {
      changed = true;
      setList(next);
      select((id) => next.some((item) => item.id === id && item.enabled) ? id : undefined);
    });
    void api.list().then((next) => {
      if (live && !changed) setList(next);
    }, (err: unknown) => {
      if (live && !changed) setError(err);
    });
    return () => { live = false; off(); };
  }, [api]);

  const toggle = async (item: DesktopPluginStatus) => {
    setBusy(true);
    setError(undefined);
    try {
      setList(await api.setEnabled(item.id, !item.enabled));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  if (selected) return <PluginDetail key={selected.id} api={api} item={selected} back={() => select(undefined)} />;
  if (manager) return <PackageManager api={api} back={() => setManager(false)} />;
  return (
    <>
      <div className="set-card">
        <button type="button" className="set-btn" onClick={() => setManager(true)}>{text.manager}</button>
      </div>
      {error !== undefined && <p className="set-note" role="alert">{text.failed}: {formatPluginError(locale, error)}</p>}
      {!list && error === undefined && <p className="set-note" role="status">{text.loading}</p>}
      {list?.length === 0 && <p className="set-note">{text.empty}</p>}
      {list && list.length > 0 && <div className="set-rows">
        {list.map((item) => {
          const display = localizePluginMeta(item, localeTag);
          return (
            <div className="set-row" key={item.id}>
              <div className="set-text-col">
                <div className="set-label">{display.name}</div>
                {display.description && <div className="set-desc">{display.description}</div>}
                <div className="set-desc">{item.version} · {item.builtin ? text.builtin : text.installed} · {text[item.mode]}</div>
                {item.error && <div className="set-desc" role="alert">{text.failed}: {formatPluginError(locale, item.error)}</div>}
                {item.toolProblem && <div className="set-desc" role="alert">{item.toolProblem.name}: {text.toolProblem[item.toolProblem.code]}</div>}
              </div>
              {!item.builtin && <button type="button" className="set-btn danger" disabled={busy} onClick={() => {
                setBusy(true);
                setError(undefined);
                void api.uninstall(item.id).then((next) => { if (next) setList(next); }, (err: unknown) => setError(err))
                  .finally(() => setBusy(false));
              }}>{text.uninstall}</button>}
              <button type="button" className="set-btn" disabled={busy || !item.enabled || !!item.error} onClick={() => select(item.id)}>{text.settings}</button>
              <button type="button" className="sw" role="switch" aria-label={display.name} aria-checked={item.enabled} disabled={busy}
                onClick={() => void toggle(item)}><i /></button>
            </div>
          );
        })}
      </div>}
    </>
  );
}

function PackageManager({ api, back }: { api: DesktopPlugins; back(): void }) {
  const locale = useLocale();
  const localeTag = useEffectiveLocaleTag();
  const text = pluginText[locale];
  const [kind, setKind] = useState<PluginReview["kind"]>("git");
  const [source, setSource] = useState("");
  const [review, setReview] = useState<PluginReview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  useEffect(() => () => { void api.discard().catch(() => {}); }, [api]);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try { await work(); }
    catch (err) { setError(err); }
    finally { setBusy(false); }
  }

  const sensitiveByPath = new Map(review?.sensitivePaths.map(({ path, reason }) => [path, reason]) ?? []);

  return (
    <>
      <button type="button" className="set-back" disabled={busy} onClick={back}><ArrowLeft className="i" />{text.back}</button>
      <h3>{text.manager}</h3>
      {error !== undefined && <p className="set-note" role="alert">{text.failed}: {formatPluginError(locale, error)}</p>}
      <form className="set-rows" onSubmit={(event) => {
        event.preventDefault();
        void run(async () => setReview(await api.prepare(kind, source.trim())));
      }}>
        <div className="set-row">
          <select className="set-select" aria-label={text.source} disabled={busy || !!review} value={kind}
            onChange={(event) => setKind(event.target.value === "bun" ? "bun" : "git")}>
            <option value="git">{text.sourceGit}</option><option value="bun">{text.sourceBun}</option>
          </select>
          <input className="set-text" aria-label={text.source} value={source} onChange={(event) => setSource(event.target.value)}
            disabled={busy || !!review} placeholder={kind === "git" ? "https://…/plugin.git" : "@scope/plugin"} />
          <button type="submit" className="set-btn" disabled={busy || !!review || !source.trim()}>{text.review}</button>
        </div>
      </form>
      {review && (() => {
        const display = localizePluginMeta(review, localeTag);
        return <div className="set-card">
          <p>
            <strong>{text.reviewAction[review.action]}: {display.name}</strong> · {review.version}
            {review.existing?.version ? ` (← ${review.existing.version})` : ""}
          </p>
          {display.description && <div className="set-desc">{display.description}</div>}
          <div className="set-desc">{text.reviewFields.id}: {review.id} · {text[review.mode]}</div>
          <div className="set-desc">{text.reviewFields.source}: {review.source}</div>
          {review.commit && <div className="set-desc">{text.reviewFields.commit}: {review.commit}</div>}
          {review.package?.installed && <div className="set-desc">{text.reviewFields.packageVersion}: {review.package.installed}</div>}
          <p className="set-note">{text.sandboxReview}</p>
          <div className="set-label">{text.reviewFields.permissions}</div>
        {review.permissions.length === 0 ? (
          <div className="set-desc">{text.reviewFields.noPermissions}</div>
        ) : (
          <ul>
            {review.permissions.map((permission) => {
              const high = review.highlights.includes(permission);
              return (
                <li key={permission}>
                  {high ? "⚠ " : "• "}
                  {text.permissions[permission] ?? permission}
                  {high && <span className="set-desc"> ({text.reviewFields.highImpact})</span>}
                </li>
              );
            })}
          </ul>
        )}
        {review.fsReadScopes.length > 0 && <>
          <div className="set-label">{text.reviewFields.fsReadScopes}</div>
          <ul>
            {review.fsReadScopes.map((scope) => {
              const reason = sensitiveByPath.get(scope);
              const reasonLabel = reason ? (text.sensitivePathReasons[reason] ?? reason) : undefined;
              return (
                <li key={scope}>
                  {reason ? "⚠ " : "• "}
                  <code>{scope}</code>
                  {reasonLabel && <span className="set-desc"> ({reasonLabel})</span>}
                </li>
              );
            })}
          </ul>
        </>}
        {review.network.length > 0 && <>
          <div className="set-label">{text.reviewFields.network}</div>
          <ul>
            {review.network.map((domain) => <li key={domain}>• <code>{domain}</code></li>)}
          </ul>
        </>}
        <div>
          <button type="button" className="set-btn primary" disabled={busy} onClick={() => void run(async () => {
            try { if (await api.commit()) back(); }
            finally { setReview(undefined); }
          })}>{review.action === "upgrade" ? text.confirmUpgrade : text.confirmInstall}</button>
          <button type="button" className="set-btn" disabled={busy} onClick={() => void run(async () => {
            await api.discard();
            setReview(undefined);
          })}>{text.cancel}</button>
        </div>
      </div>;
      })()}
    </>
  );
}

function PluginDetail({ api, item, back }: { api: DesktopPlugins; item: DesktopPluginStatus; back(): void }) {
  const locale = useLocale();
  const localeTag = useEffectiveLocaleTag();
  const text = pluginText[locale];
  const display = localizePluginMeta(item, localeTag);
  const [sections, setSections] = useState<SettingsSection[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const { id } = item;
  useEffect(() => {
    let live = true;
    let changed = false;
    const off = api.onSettings((pluginId, schema) => {
      if (pluginId === id) {
        changed = true;
        setSections(schema);
      }
    });
    void api.open(id).then((schema) => {
      if (live && !changed) setSections(schema);
    }, (err: unknown) => {
      if (live) setError(err);
    });
    return () => {
      live = false;
      off();
      void api.close(id).catch(() => {});
    };
  }, [id, api]);

  async function act(action: SettingsAction) {
    setBusy(true);
    setError(undefined);
    try {
      setSections(await api.action(id, action));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="set-back" onClick={back}><ArrowLeft className="i" />{text.back}</button>
      <h3>{display.name}</h3>
      {display.description && <p className="set-note">{display.description}</p>}
      {error !== undefined && <p className="set-note" role="alert">{text.failed}: {formatPluginError(locale, error)}</p>}
      {!sections && error === undefined && <p className="set-note" role="status">{text.loading}</p>}
      {sections?.length === 0 && <p className="set-note">{text.noSettings}</p>}
      {sections?.map((section, index) => <PluginSection key={index} {...section} busy={busy} act={act} />)}
    </>
  );
}

type ControlProps = { busy: boolean; act(action: SettingsAction): void };

function PluginSection({ title, controls, ...props }: SettingsSection & ControlProps) {
  return <section className="set-section"><h4 className="set-sec">{title}</h4><Controls controls={controls} {...props} /></section>;
}

function Controls({ controls, ...props }: { controls: SettingsControl[] } & ControlProps) {
  return <div className="set-rows">{controls.map((control, index) =>
    <PluginControl key={"id" in control ? control.id : `${control.kind}:${index}`} control={control} {...props} />,
  )}</div>;
}

function PluginTabs({ title, tabs, ...props }: { title: string; tabs: SettingsSection[] } & ControlProps) {
  const [active, setActive] = useState(0);
  const index = active < tabs.length ? active : 0;
  return <div className="set-card">
    <h4>{title}</h4>
    <div aria-label={title}>{tabs.map((tab, i) =>
      <button type="button" className="set-btn" aria-pressed={index === i} key={i} onClick={() => setActive(i)}>{tab.title}</button>,
    )}</div>
    {tabs[index] && <Controls key={index} controls={tabs[index].controls} {...props} />}
  </div>;
}

function PluginControl({ control, busy, act }: { control: SettingsControl } & ControlProps) {
  if (control.kind === "section") return <PluginSection {...control} busy={busy} act={act} />;
  if (control.kind === "card") return <div className="set-card"><PluginSection {...control} busy={busy} act={act} /></div>;
  if (control.kind === "accordion") return <details className="set-card"><summary>{control.title}</summary><Controls controls={control.controls} busy={busy} act={act} /></details>;
  if (control.kind === "tabs") return <PluginTabs {...control} busy={busy} act={act} />;
  if (control.kind === "list" || control.kind === "grid") return (
    <div className="set-row stack">
      <strong>{control.label}</strong>
      <ul aria-label={control.label} style={control.kind === "grid"
        ? { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 160px), 1fr))", gap: 12 }
        : undefined}>
        {control.items.map((item, index) => <li key={index}>{item.label}{item.description && <div className="set-desc">{item.description}</div>}</li>)}
      </ul>
    </div>
  );
  if (!("label" in control)) return null;
  const change = (value?: SettingsAction["value"]) => {
    if ("id" in control) act(value === undefined ? { id: control.id } : { id: control.id, value });
  };
  return <div className="set-row">
    <div className="set-text-col"><div className="set-label">{control.label}</div>
      {"description" in control && control.description && <div className="set-desc">{control.description}</div>}</div>
    {control.kind === "switch" && <button type="button" className="sw" role="switch" aria-label={control.label} aria-checked={control.value}
      disabled={busy} onClick={() => change(!control.value)}><i /></button>}
    {control.kind === "button" && <button type="button" className="set-btn" disabled={busy} onClick={() => change()}>{control.buttonLabel}</button>}
    {control.kind === "select" && <select className="set-select" aria-label={control.label} disabled={busy} value={control.value}
      onChange={(event) => change(event.target.value)}>
      {control.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>}
    {control.kind === "input" && <input className="set-text" type={control.secret ? "password" : "text"}
      aria-label={control.label} disabled={busy} maxLength={2048}
      key={control.value} defaultValue={control.value} placeholder={control.placeholder}
      onBlur={(event) => { if (event.target.value !== control.value) change(event.target.value); }}
      onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }} />}
    {control.kind === "slider" && <input type="range" aria-label={control.label} disabled={busy} value={control.value}
      min={control.min} max={control.max} step={control.step} onChange={(event) => change(event.target.valueAsNumber)} />}
    {control.kind === "progress" && <progress aria-label={control.label} max={1} value={control.value} />}
  </div>;
}
