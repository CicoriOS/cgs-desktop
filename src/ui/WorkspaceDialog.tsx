import { ArrowRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useActions } from "./client-context";
import { useLink } from "./link-context";
import { baseName, cx, isWindowsPath } from "./format";
import { FolderIcon } from "./icons";
import { useT } from "../i18n";

/** `/…` on a POSIX device, `C:\…` or `\\server\…` on a Windows one. */
const isAbsolutePath = (p: string) => p.startsWith("/") || isWindowsPath(p);

/** The directory a typed path names: without trailing separators, except where the separator is the root (`/`, `C:\`). */
function trimDir(p: string): string {
  const typed = p.trim();
  const drive = /^([A-Za-z]:)[\\/]*$/.exec(typed);
  if (drive) return `${drive[1]}\\`;
  return typed.replace(/[\\/]+$/, "") || "/";
}

/** `dir` as a prefix for what is typed next: the separator its own path uses, once. */
const intoDir = (dir: string) => (/[\\/]$/.test(dir) ? dir : `${dir}${dir.includes("\\") ? "\\" : "/"}`);

/** The "add workspace" box in its own overlay: opened from the sidebar. */
export function WorkspaceDialog({ onClose, onAddWorkspace }: { onClose: () => void; onAddWorkspace?: (cwd: string) => void }) {
  return (
    <div id="ws-dialog" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <WorkspacePicker onClose={onClose} onAddWorkspace={onAddWorkspace} />
    </div>
  );
}

/**
 * Spotlight-style box that suggests directories while an absolute path is typed. `onClose` is both what Escape does and what runs
 * after a workspace is added; without it (the first-run page, where this box replaces the message box) neither does anything.
 */
export function WorkspacePicker({ onClose, onAddWorkspace }: { onClose?: () => void; onAddWorkspace?: (cwd: string) => void }) {
  const t = useT();
  const actions = useActions();
  const target = useLink()?.deviceName;
  const [value, setValue] = useState("");
  const [entries, setEntries] = useState<string[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const [exists, setExists] = useState(false);
  const [sel, setSel] = useState(-1);
  const seq = useRef(0);
  const list = useRef<HTMLDivElement>(null);

  const refresh = async (typed: string) => {
    const mine = ++seq.current;
    let r: { exists: boolean; entries: string[] } = { exists: false, entries: [] };
    try {
      // Nothing typed lists the root: `/` on a POSIX device, the drives on a Windows one.
      r = await actions.completePath(typed.trim() ? typed : "/");
    } catch {
      /* keep an empty list */
    }
    if (mine !== seq.current) return;
    setEntries(r.entries);
    setExists(r.exists);
    setSel(-1);
  };
  useEffect(() => void refresh(""), []); // eslint-disable-line react-hooks/exhaustive-deps

  const open = (p: string) => {
    const cwd = trimDir(p);
    if (!isAbsolutePath(cwd)) return;
    onClose?.();
    if (onAddWorkspace) onAddWorkspace(cwd);
    else void actions.addWorkspace(cwd);
  };

  /** Goes into a directory: the box then shows what is inside it; nothing is added. */
  const enter = (dir: string) => {
    const next = intoDir(dir);
    setValue(next);
    void refresh(next);
    input.current?.focus();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const n = entries.length;
    if (e.key === "Escape") onClose?.();
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!n) return;
      const next = e.key === "ArrowDown" ? (sel + 1) % n : sel <= 0 ? n - 1 : sel - 1;
      setSel(next);
      list.current?.children[next]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Tab") {
      e.preventDefault();
      const target = entries[Math.max(0, sel)];
      if (target) {
        enter(target);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      open(sel >= 0 ? (entries[sel] ?? value) : value);
    }
  };

  const hint = value.trim() && !isAbsolutePath(value) ? t("ws.hint.abs") : sel >= 0 ? t("ws.hint.pick") : exists ? t("ws.hint.here") : t("ws.hint.create");
  return (
    <>
      <div className="ws-card" role="dialog" aria-label={t("ws.aria")}>
        {target && <p className="muted">{target} · {t("remote.path")}</p>}
        <div className="ws-input">
        <input
          ref={input}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          placeholder={t("ws.placeholder")}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            void refresh(e.target.value);
          }}
          onKeyDown={onKey}
        />
        <button type="button" className="ws-go" disabled={!isAbsolutePath(value)} title={t("ws.go")} aria-label={t("ws.go")} onClick={() => open(value)}>
          <ArrowRight className="i" />
        </button>
        </div>
        <div id="ws-list" ref={list}>
          {entries.map((p, i) => (
            <div key={p} className={cx("ws-row", i === sel && "sel")} onClick={() => enter(p)}>
              <FolderIcon />
              <span className="p" title={p}>{baseName(p)}</span>
            </div>
          ))}
        </div>
        <div id="ws-hint">{hint}</div>
      </div>
    </>
  );
}
