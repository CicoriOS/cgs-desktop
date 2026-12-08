// Desktop context menus (ADR 0069 §4): one keyboard-operable, viewport-aware menu for the three objects that have one —
// sidebar sessions, sidebar workspaces, and top tab labels. The generic `ContextMenu` owns placement and interaction;
// the three wrappers only name the items. They never call the host: callers pass what they can do.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n";
import "./context-menu.css";

export interface ContextMenuItem {
  key: string;
  label: string;
  /** A second line under the label (a consequence or hint); keep it short. */
  detail?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Items with the same group sit together; a rule separates groups. */
  group?: number;
  onSelect?: () => void;
}

const EDGE = 6;
const FALLBACK_WIDTH = 232;
const FALLBACK_HEIGHT = 220;

/**
 * A fixed-position menu at `x`/`y`, flipped or nudged so it stays inside the viewport after it has been measured.
 * `Esc`, a click elsewhere, a resize, a scroll, or the window losing focus closes it; Arrow keys/Home/End walk the
 * enabled items and Enter/Space select the focused one.
 */
export function ContextMenu({ x, y, items, label, onClose }: { x: number; y: number; items: readonly ContextMenuItem[]; label?: string; onClose: () => void }) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const rect = root.current?.getBoundingClientRect();
    const width = rect?.width || FALLBACK_WIDTH;
    const height = rect?.height || FALLBACK_HEIGHT;
    const viewWidth = typeof window === "undefined" ? 1024 : window.innerWidth || 1024;
    const viewHeight = typeof window === "undefined" ? 768 : window.innerHeight || 768;
    const left = Math.max(EDGE, Math.min(x, Math.max(EDGE, viewWidth - width - EDGE)));
    const top = Math.max(EDGE, Math.min(y, Math.max(EDGE, viewHeight - height - EDGE)));
    setPos((current) => (current.left === left && current.top === top ? current : { left, top }));
  }, [x, y, items]);

  // The menu mounts for one open; a later parent render (a tab's live status, a list refresh) must not steal focus back
  // from the item the user walked to with the arrow keys.
  useEffect(() => {
    const first = root.current?.querySelector<HTMLButtonElement>(".ctx-item:not(:disabled)");
    first?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const close = () => onClose();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    document.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
      document.removeEventListener("keydown", key);
    };
  }, [onClose]);

  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const enabled = Array.from(root.current?.querySelectorAll<HTMLButtonElement>(".ctx-item:not(:disabled)") ?? []);
    if (!enabled.length) return;
    const at = enabled.findIndex((item) => item === document.activeElement);
    let next: number | undefined;
    if (event.key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % enabled.length;
    else if (event.key === "ArrowUp") next = at <= 0 ? enabled.length - 1 : at - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = enabled.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    enabled[next]?.focus();
  };

  const choose = (item: ContextMenuItem) => {
    if (item.disabled) return;
    onClose();
    item.onSelect?.();
  };

  return createPortal(
    <div
      ref={root}
      className="ctx-menu"
      role="menu"
      aria-label={label ?? t("menu.label")}
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={move}
    >
      {items.map((item, index) => {
        const separated = index > 0 && (item.group ?? 0) !== (items[index - 1]?.group ?? 0);
        return (
          <div key={item.key} className="ctx-group">
            {separated && <div className="ctx-sep" role="separator" />}
            <button type="button" role="menuitem" className={`ctx-item${item.danger ? " danger" : ""}`} disabled={item.disabled} onClick={() => choose(item)}>
              <span className="ctx-label">{item.label}</span>
              {item.detail && <small className="ctx-detail">{item.detail}</small>}
            </button>
          </div>
        );
      })}
    </div>,
    document.body,
  );
}

export interface SessionMenuTarget {
  sessionPath: string;
  cwd: string;
  title: string;
}

export interface SessionContextMenuProps {
  x: number;
  y: number;
  session: SessionMenuTarget;
  /** This row is in the archive view: the archive item reads "Remove from archive". */
  archived?: boolean;
  onClose: () => void;
  onOpenTab?: () => void;
  onOpenWindow?: () => void;
  onRename?: () => void;
  onCopyPath?: () => void;
  onReportIssue?: () => void;
  /** Archive (`archived` false) or restore (`archived` true). */
  onArchive?: () => void;
  onTrash?: () => void;
}

/** Right-click menu of a sidebar session row (ADR 0069 §4). */
export function SessionContextMenu({ x, y, session, archived = false, onClose, onOpenTab, onOpenWindow, onRename, onCopyPath, onReportIssue, onArchive, onTrash }: SessionContextMenuProps) {
  const t = useT();
  const items: ContextMenuItem[] = [];
  if (onOpenTab) items.push({ key: "open-tab", group: 0, label: t("menu.openTab"), onSelect: onOpenTab });
  if (onOpenWindow) items.push({ key: "open-window", group: 0, label: t("menu.openWindow"), onSelect: onOpenWindow });
  if (onRename) items.push({ key: "rename", group: 0, label: t("menu.rename"), onSelect: onRename });
  if (onCopyPath) items.push({ key: "copy-path", group: 1, label: t("menu.copyPath"), onSelect: onCopyPath });
  if (onReportIssue) items.push({ key: "report-issue", group: 1, label: t("report.issue"), onSelect: onReportIssue });
  if (onArchive) items.push({ key: "archive", group: 2, label: t(archived ? "menu.unarchive" : "menu.archive"), onSelect: onArchive });
  if (onTrash) items.push({ key: "trash", group: 2, label: t("menu.trash"), danger: true, onSelect: onTrash });
  return <ContextMenu x={x} y={y} items={items} label={session.title || session.sessionPath} onClose={onClose} />;
}

export interface WorkspaceContextMenuProps {
  x: number;
  y: number;
  cwd: string;
  pinned: boolean;
  onClose: () => void;
  onNewChat?: () => void;
  onTogglePin?: () => void;
  onReveal?: () => void;
  /** Callers ask for the second confirmation before archiving. */
  onArchiveIdle?: () => void;
  onRemove?: () => void;
}

/** Right-click menu of a sidebar workspace row. */
export function WorkspaceContextMenu({ x, y, cwd, pinned, onClose, onNewChat, onTogglePin, onReveal, onArchiveIdle, onRemove }: WorkspaceContextMenuProps) {
  const t = useT();
  const items: ContextMenuItem[] = [];
  if (onNewChat) items.push({ key: "new-chat", group: 0, label: t("menu.newChatHere"), onSelect: onNewChat });
  if (onTogglePin) items.push({ key: "pin", group: 1, label: t(pinned ? "side.unpinWorkspace" : "side.pinWorkspace"), onSelect: onTogglePin });
  if (onReveal) items.push({ key: "reveal", group: 1, label: t("menu.reveal"), onSelect: onReveal });
  if (onArchiveIdle) items.push({ key: "archive-idle", group: 2, label: t("menu.archiveIdle"), detail: t("menu.archiveIdle.d"), onSelect: onArchiveIdle });
  if (onRemove) items.push({ key: "remove", group: 2, label: t("side.removeWorkspace"), detail: t("side.removeWorkspace.d"), onSelect: onRemove });
  return <ContextMenu x={x} y={y} items={items} label={cwd} onClose={onClose} />;
}

export interface TabContextMenuProps {
  x: number;
  y: number;
  label: string;
  onClose: () => void;
  onCloseTab?: () => void;
  onCloseOthers?: () => void;
  onCloseRight?: () => void;
  onRename?: () => void;
  /** False when this tab is the only one; the item stays visible but disabled. */
  canCloseOthers?: boolean;
  /** False when no tab sits to the right. */
  canCloseRight?: boolean;
  onSplit?: () => void;
  onArchiveClose?: () => void;
}

/** Right-click menu of a top tab label (ADR 0066 / 0069 §4). */
export function TabContextMenu({ x, y, label, onClose, onCloseTab, onCloseOthers, onCloseRight, onRename, canCloseOthers = true, canCloseRight = true, onSplit, onArchiveClose }: TabContextMenuProps) {
  const t = useT();
  const items: ContextMenuItem[] = [];
  if (onCloseTab) items.push({ key: "close", group: 0, label: t("menu.tab.close"), onSelect: onCloseTab });
  if (onCloseOthers) items.push({ key: "close-others", group: 0, label: t("menu.tab.closeOthers"), disabled: !canCloseOthers, onSelect: onCloseOthers });
  if (onCloseRight) items.push({ key: "close-right", group: 0, label: t("menu.tab.closeRight"), disabled: !canCloseRight, onSelect: onCloseRight });
  if (onRename) items.push({ key: "rename", group: 0, label: t("menu.rename"), onSelect: onRename });
  if (onSplit) items.push({ key: "split", group: 1, label: t("menu.tab.split"), onSelect: onSplit });
  if (onArchiveClose) items.push({ key: "archive-close", group: 1, label: t("menu.tab.archiveClose"), onSelect: onArchiveClose });
  return <ContextMenu x={x} y={y} items={items} label={label} onClose={onClose} />;
}
