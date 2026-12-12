import { RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { SettingsApi, UsageReport } from "../../core/settings";
import { useLocale, useT } from "../../i18n";
import { useActions, useClientState } from "../../ui/client-context";
import { InstantQuota } from "../../ui/InstantQuota";
import { formatTokens } from "../../ui/format";
import { CloudQuotas } from "../CloudQuotas";
import type { Dimension } from "./usage";
import { alignUsageSeries, groupUsage, shouldOverlayLocalUsage, sumUsage, usageWindow } from "./usage";

const RANGES = [7, 30, 90] as const;
type Range = typeof RANGES[number];
type Metric = "cost" | "tokens";
const TREND_GROUPS = ["day", "month", "project"] as const;
const TABLE_GROUPS = ["model", "day", "project"] as const;

export function UsagePanel({ load }: { load?: SettingsApi["usage"] }) {
  const t = useT();
  const locale = useLocale();
  const account = useClientState((s) => s.account);
  const actions = useActions();
  const [range, setRange] = useState<Range>(30);
  const [trendBy, setTrendBy] = useState<(typeof TREND_GROUPS)[number]>("day");
  const [breakdownBy, setBreakdownBy] = useState<(typeof TABLE_GROUPS)[number]>("model");
  const [metric, setMetric] = useState<Metric>("cost");
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{ report: UsageReport; now: number }>();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(!!load);
  useEffect(() => {
    if (!load) return;
    let active = true;
    setLoading(true);
    setFailed(false);
    void load().then((report) => {
      if (active) setSnapshot({ report, now: Date.now() });
    }, () => {
      if (active) setFailed(true);
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [load, revision]);

  const localEntries = useMemo(() => (snapshot ? usageWindow(snapshot.report.entries, range, snapshot.now) : []), [snapshot, range]);
  const serverEntries = useMemo(
    () => (snapshot?.report.serverEntries ? usageWindow(snapshot.report.serverEntries, range, snapshot.now) : []),
    [snapshot, range],
  );
  const hasServerSeries = serverEntries.length > 0;
  const localTotal = useMemo(() => sumUsage(localEntries), [localEntries]);
  const serverTotal = useMemo(() => sumUsage(serverEntries), [serverEntries]);
  const primaryTotal = hasServerSeries ? serverTotal : localTotal;

  const localSeries = useMemo(() => groupUsage(localEntries, trendBy), [localEntries, trendBy]);
  const serverSeries = useMemo(() => (trendBy === "project" ? [] : groupUsage(serverEntries, trendBy)), [serverEntries, trendBy]);
  const localDaily = useMemo(() => groupUsage(localEntries, "day"), [localEntries]);
  const serverDaily = useMemo(() => groupUsage(serverEntries, "day"), [serverEntries]);
  const breakdown = useMemo(
    () => groupUsage(breakdownBy === "project" || !hasServerSeries ? localEntries : serverEntries, breakdownBy),
    [localEntries, serverEntries, hasServerSeries, breakdownBy],
  );
  const money = useMemo(() => new Intl.NumberFormat(locale, { style: "currency", currency: snapshot?.report.currency ?? "USD" }), [locale, snapshot?.report.currency]);
  const format = metric === "cost" ? money.format : formatTokens;

  const width = 360;
  const height = 110;
  const temporal = trendBy !== "project";
  const usingServerTrend = temporal && hasServerSeries;
  const showLocalOverlay = usingServerTrend && shouldOverlayLocalUsage(serverSeries, localSeries, metric);
  const showLocalCostDiff = hasServerSeries && shouldOverlayLocalUsage(serverDaily, localDaily, "cost");

  const aligned = useMemo(
    () => (usingServerTrend ? alignUsageSeries(serverSeries, showLocalOverlay ? localSeries : []) : null),
    [usingServerTrend, serverSeries, localSeries, showLocalOverlay],
  );
  const primarySeries = usingServerTrend ? aligned!.server : localSeries;
  const overlaySeries = usingServerTrend && showLocalOverlay ? aligned!.local : [];

  const rawMax = Math.max(
    primarySeries.reduce((highest, point) => Math.max(highest, point[metric]), 0),
    overlaySeries.reduce((highest, point) => Math.max(highest, point[metric]), 0),
  );
  const max = rawMax > 0 ? rawMax : 1;

  // Real time spacing: a quiet week is wider than a quiet day; both lines share the exact X/Y coordinates.
  const plot = (items: typeof primarySeries) => {
    if (!temporal || !items.length) return [];
    const first = Date.parse(items[0]!.key);
    const span = Date.parse(items.at(-1)!.key) - first;
    return items.map((point) => ({
      x: span ? 8 + ((Date.parse(point.key) - first) / span) * (width - 16) : width / 2,
      y: height - 8 - (point[metric] / max) * (height - 16),
      point,
    }));
  };
  const primaryPoints = plot(primarySeries);
  const overlayPoints = plot(overlaySeries);
  const hasAnyUsage = localEntries.length > 0 || serverEntries.length > 0;

  const tabs = <T extends Dimension>(choices: readonly T[], active: T, change: (value: T) => void, label: string) => (
    <div className="set-tabs" role="group" aria-label={label}>
      {choices.map((value) => <button key={value} type="button" aria-pressed={active === value} onClick={() => change(value)}>{t(`set.ui.${value}`)}</button>)}
    </div>
  );

  return (
    <>
      <CloudQuotas account={account} />
      {account && (
        <section className="set-card set-wallet-card">
          {account.wallet ? (
            <>
              {account.stale && <p className="set-desc set-wallet-stale">{t("acct.stale")}</p>}
              <div className="set-stats set-wallet-stats">
                <div className="set-stat"><div className="set-desc">{t("acct.wallet")}</div><b>{account.wallet.balance}</b></div>
                <div className="set-stat"><div className="set-desc">{t("acct.bonus")}</div><b>{account.wallet.bonus}</b></div>
                <div className="set-stat"><div className="set-desc">{t("acct.spent")}</div><b>{account.wallet.totalSpent}</b></div>
                <div className="set-stat"><div className="set-desc">{t("acct.requests")}</div><b>{account.wallet.requestCount.toLocaleString(locale)}</b></div>
              </div>
            </>
          ) : (
            <>
              <div className="set-plan-head"><b>{t("acct.balance")}</b><span className="usage-value">{account.balance || "—"}</span></div>
              {account.stale && <p className="set-desc">{t("acct.stale")}</p>}
            </>
          )}
        </section>
      )}
      <InstantQuota account={account} />
      {load ? (
        <>
          <div className="set-actions usage-filters">
            {tabs(TREND_GROUPS, trendBy, setTrendBy, t("set.ui.groupBy"))}
            <span className="grow" />
            <select className="set-select" aria-label={t("set.ui.range")} value={range} onChange={(e) => {
              const selected = RANGES.find((days) => String(days) === e.target.value);
              if (selected) setRange(selected);
            }}>
              {RANGES.map((r) => <option key={r} value={r}>{t(`set.opt.d${r}`)}</option>)}
            </select>
            <button className="set-btn" type="button" aria-label={t("set.ui.refresh")} disabled={loading} onClick={() => {
              setRevision((n) => n + 1);
              void actions.refreshAccount(true);
            }}><RefreshCw className="i" /></button>
          </div>
          {(failed || loading) && <p className="set-desc" role="status">{t(failed ? "set.ui.loadFailed" : "set.ui.loading")}</p>}
          {snapshot?.report.serverStatus === "error" && (
            <p className="set-desc" role="status">{t("set.ui.serverUsageError")}</p>
          )}
          {snapshot && (hasAnyUsage ? (
            <>
              <div className="set-usage-overview">
                <div className="set-card">
                  <div className="set-sec">{t(hasServerSeries ? "set.ui.accountSpend" : "set.ui.rawCost")}</div>
                  <strong>{money.format(primaryTotal.cost)}</strong>
                  {showLocalCostDiff && (
                    <p className="set-desc set-usage-sub">{t("set.ui.localEstimate", { value: money.format(localTotal.cost) })}</p>
                  )}
                  <p className="set-desc">{t(hasServerSeries ? "set.ui.accountSpendHelp" : "set.ui.rawCostHelp")}</p>
                </div>
                <div className="set-card">
                  <div className="set-usage-chart-head">
                    <h3 className="set-sec">{t(temporal ? "set.ui.trend" : "set.ui.project")}</h3>
                    <div className="set-tabs" role="group" aria-label={t("set.ui.trendMetric")}>
                      {(["cost", "tokens"] as const).map((m) => <button key={m} type="button" aria-pressed={metric === m} onClick={() => setMetric(m)}>{t(`set.ui.${m}`)}</button>)}
                    </div>
                  </div>
                  {temporal ? (
                    <figure className="set-trend">
                      {showLocalOverlay && (
                        <div className="set-trend-legend">
                          <span className="set-legend-item primary"><i aria-hidden="true" />{t("set.ui.seriesServer")}</span>
                          <span className="set-legend-item local"><i aria-hidden="true" />{t("set.ui.seriesLocal")}</span>
                        </div>
                      )}
                      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={t(`set.ui.${metric}`)}>
                        <path className="set-grid" d={`M8 ${height - 8}H${width - 8} M8 ${height / 2}H${width - 8} M8 8H${width - 8}`} />
                        {overlayPoints.length > 1 && (
                          <polyline className="set-trend-local" data-series="local" points={overlayPoints.map(({ x, y }) => `${x},${y}`).join(" ")} />
                        )}
                        {primaryPoints.length > 1 && (
                          <polyline className="set-trend-primary" data-series={usingServerTrend ? "server" : "local"} points={primaryPoints.map(({ x, y }) => `${x},${y}`).join(" ")} />
                        )}
                        {overlayPoints.map(({ x, y, point }) => (
                          <circle className="set-trend-local-dot" key={`local-${point.key}`} cx={x} cy={y} r={overlayPoints.length > 45 ? 1.4 : 2.4}>
                            <title>{`${point.key} · ${t("set.ui.seriesLocal")}: ${format(point[metric])}`}</title>
                          </circle>
                        ))}
                        {primaryPoints.map(({ x, y, point }, idx) => {
                          const localPoint = overlayPoints[idx]?.point;
                          const label = localPoint
                            ? `${point.key} · ${t("set.ui.seriesServer")}: ${format(point[metric])} · ${t("set.ui.seriesLocal")}: ${format(localPoint[metric])}`
                            : `${point.key}: ${format(point[metric])}`;
                          return (
                            <circle className="set-trend-primary-dot" key={point.key} cx={x} cy={y} r={primaryPoints.length > 45 ? 1.5 : 2.8}>
                              <title>{label}</title>
                            </circle>
                          );
                        })}
                      </svg>
                      <figcaption><span>{primarySeries[0]?.key}</span><span>{primarySeries.length > 1 && primarySeries.at(-1)?.key}</span></figcaption>
                    </figure>
                  ) : (
                    <div className="set-project-bars">
                      {primarySeries.map((point) => <div key={point.key}><span>{point.key}</span><meter aria-label={point.key} value={point[metric]} max={max} /><span>{format(point[metric])}</span></div>)}
                    </div>
                  )}
                </div>
              </div>
              <div className="set-stats">
                {([
                  ["tokens", formatTokens(primaryTotal.tokens)],
                  ["cached", formatTokens(primaryTotal.cacheRead)],
                  ["input", formatTokens(primaryTotal.input)],
                  ["output", formatTokens(primaryTotal.output)],
                  ["cacheSaved", money.format(primaryTotal.cacheSavings)],
                ] as const).map(([id, value]) => (
                  <div className="set-card" key={id}><div className="set-desc">{t(`set.ui.${id}`)}</div><b>{value}</b></div>
                ))}
              </div>
              <div className="set-usage-chart-head">
                <h3 className="set-sec">{t("set.ui.breakdown")}</h3>
                {tabs(TABLE_GROUPS, breakdownBy, setBreakdownBy, t("set.ui.breakdown"))}
              </div>
              <table className="set-table">
                <thead><tr><th scope="col">{t(`set.ui.${breakdownBy}`)}</th><th scope="col">{t("set.ui.tokens")}</th><th scope="col">{t("set.ui.cost")}</th></tr></thead>
                <tbody>{breakdown.map((row) => <tr key={row.key}><td>{row.key}</td><td>{formatTokens(row.tokens)}</td><td>{money.format(row.cost)}</td></tr>)}</tbody>
              </table>
            </>
          ) : <p className="set-card muted">{t("set.ui.noUsage")}</p>)}
        </>
      ) : <p className="set-card muted">{t("set.ui.usageUnavailable")}</p>}
    </>
  );
}
