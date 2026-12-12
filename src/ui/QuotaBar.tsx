/** All quota bars show remaining, not consumed, quota. */
export function QuotaBar({ label, remaining }: { label: string; remaining: number }) {
  return <div className="usage-bar" role="progressbar" aria-label={label} aria-valuenow={remaining}
    data-tone={remaining <= 20 ? "high" : remaining <= 50 ? "warn" : undefined}>
    <i style={{ width: `${remaining}%` }} />
  </div>;
}
