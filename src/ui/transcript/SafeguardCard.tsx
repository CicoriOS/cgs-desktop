import { Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import { useState } from "react";
import type { SafeguardCardItem } from "../../core/types";
import { useT } from "../../i18n";

function outcomeTone(item: SafeguardCardItem): "ok" | "warn" | "err" {
  if (item.cardKind === "redaction") return "ok";
  if (item.outcome === "blocked") return "err";
  if (item.outcome === "confirmed") return "warn";
  return "ok";
}

function reviewSuffixKey(humanReview: "approved" | "denied" | "timeout" | "no_ui" | undefined) {
  if (humanReview === "timeout") return "sg.review.timeout" as const;
  if (humanReview === "no_ui") return "sg.review.noUi" as const;
  if (humanReview === "denied") return "sg.review.denied" as const;
  return undefined;
}

/**
 * Safeguard security card in the conversation transcript (ADR 0059): shows audit verdicts,
 * 15s confirmation outcomes, and local secret redactions without entering model context.
 */
export function SafeguardCard({ item }: { item: SafeguardCardItem }) {
  const t = useT();
  const tone = outcomeTone(item);
  const [open, setOpen] = useState(() => item.cardKind === "audit" && (item.outcome === "blocked" || item.outcome === "confirmed"));
  const Icon = tone === "err" ? ShieldAlert : tone === "warn" ? Shield : ShieldCheck;

  if (item.cardKind === "redaction") {
    const labelText = item.labels.length > 0 ? item.labels.join(", ") : t("sg.redaction.sensitivePath");
    const summaryTitle =
      item.source === "input"
        ? t("sg.redaction.input", { labels: labelText })
        : t("sg.redaction.tool", { tool: item.toolName || "tool", labels: labelText });
    return (
      <details
        className="sg-card"
        data-tone={tone}
        data-kind="redaction"
        open={open}
        onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary>
          <Icon className="i" aria-hidden="true" />
          <span className="sg-title">{summaryTitle}</span>
        </summary>
        {open && (
          <div className="sg-body">
            <div className="sg-note">{t("sg.redaction.note")}</div>
            {item.labels.length > 0 && (
              <div className="sg-tags">
                {item.labels.map((label, idx) => (
                  <span key={`${label}-${idx}`} className="sg-tag">
                    {label}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </details>
    );
  }

  const suffixKey = item.outcome === "blocked" ? reviewSuffixKey(item.humanReview) : undefined;
  const headText =
    item.outcome === "approved"
      ? t("sg.audit.approved", { tool: item.toolName })
      : item.outcome === "confirmed"
        ? t("sg.audit.confirmed", { tool: item.toolName })
        : suffixKey
          ? t("sg.audit.blockedWith", { tool: item.toolName, detail: t(suffixKey) })
          : t("sg.audit.blocked", { tool: item.toolName });

  return (
    <details
      className="sg-card"
      data-tone={tone}
      data-kind="audit"
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>
        <Icon className="i" aria-hidden="true" />
        <span className="sg-title">{headText}</span>
        {item.reason && <span className="sg-reason">{item.reason}</span>}
      </summary>
      {open && (
        <div className="sg-body">
          {item.reason && (
            <div className="sg-row">
              <span className="sg-lab">{t("sg.field.reason")}</span>
              <span>{item.reason}</span>
            </div>
          )}
          {item.model && (
            <div className="sg-row">
              <span className="sg-lab">{t("sg.field.model")}</span>
              <span className="sg-mono">{item.model}</span>
            </div>
          )}
          {item.triggerReasons.length > 0 && (
            <div className="sg-row">
              <span className="sg-lab">{t("sg.field.triggers")}</span>
              <div className="sg-tags">
                {item.triggerReasons.map((r, idx) => (
                  <span key={`${r}-${idx}`} className="sg-tag">
                    {r}
                  </span>
                ))}
              </div>
            </div>
          )}
          {item.commandPreview && (
            <div className="sg-preview">
              <div className="sg-lab">{t("sg.field.payload")}</div>
              <pre>{item.commandPreview}</pre>
            </div>
          )}
        </div>
      )}
    </details>
  );
}
