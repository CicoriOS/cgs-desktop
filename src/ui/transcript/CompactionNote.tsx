import { ChevronsDownUp } from "lucide-react";
import { useState } from "react";
import type { CompactionMark } from "../../core/types";
import { useT } from "../../i18n";
import { formatTokens } from "../format";
import { Markdown } from "./Markdown";

/** Where the conversation was compacted: what comes after is what the model went on with, and this is the summary it got in place of the rest. */
export function CompactionNote({ mark }: { mark: CompactionMark }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const text = mark.shortSummary || mark.summary;
  return (
    <details className="compaction" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <ChevronsDownUp className="i" aria-hidden="true" />
        <span>{mark.tokensBefore ? t("compaction.titleTokens", { n: formatTokens(mark.tokensBefore) }) : t("compaction.title")}</span>
      </summary>
      {open && text && <div className="compaction-body"><Markdown text={text} /></div>}
    </details>
  );
}
