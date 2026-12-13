import { ChevronsDownUp, FilePenLine, Folder, Gauge, GitBranch, MessageSquare, Plug, RefreshCw, X } from "lucide-react";
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n";
import { BtwPanel } from "../BtwPanel";
import { useClientState } from "../client-context";
import { useLink } from "../link-context";
import { FEATURES } from "../features";
import { cx } from "../format";
import { StatsPanel } from "../StatsPanel";
import { TaskPane } from "./Changes";
import { taskChangeCount } from "./task-changes";
import { FilePreview } from "./FilePreview";
import { FileTree } from "./FileTree";
import { LinkPane } from "./LinkPane";
import { GitPane } from "./git/GitPane";
import { pathCount } from "./git/model";
import { useWorkspaceTick } from "./live";
import { type GitState, useGit } from "./useGit";

export type RightTab = "task" | "git" | "files" | "link" | "btw" | "stats";

const WIDTH_KEY = "cgs.rightWidth";
const DEFAULT_WIDTH = 400;
const MIN_WIDTH = 300;

const storedWidth = (): number => {
  const n = Number(localStorage.getItem(WIDTH_KEY));
  return Number.isFinite(n) && n >= MIN_WIDTH ? n : DEFAULT_WIDTH;
};

/**
 * The right side bar: what this task changed, the workspace's Git changes, and its files with a preview. It sits under the title bar
 * (which carries the window buttons), and unlike the left side bar it is a plain opaque surface.
 */
const NO_GIT: GitState = { loading: false, isRepo: false, ahead: 0, behind: 0, files: [] };

export function RightPanel({ active = true, onClose }: { active?: boolean; onClose?: () => void }) {
  const t = useT();
  const turns = useClientState((s) => s.turns);
  const loading = useClientState((s) => s.loading);
  const empty = turns.length === 0 && !loading;
  const [tab, setTab] = useState<RightTab>(FEATURES.rightPanel ? "task" : "btw");
  const [file, setFile] = useState<string>();
  const [manual, setManual] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({}); // commit messages, one per workspace, kept while the tab is away
  const [collapse, setCollapse] = useState(0);
  const [width, setWidth] = useState(storedWidth);
  const link = useLink();
  const workspace = FEATURES.rightPanel && (!link || link.files === true);

  const tabsMeta: { id: RightTab; label: string; icon: typeof Folder }[] = [
    ...(workspace
      ? [
          { id: "task" as const, label: t("right.tab.task"), icon: FilePenLine },
          { id: "git" as const, label: t("right.tab.git"), icon: GitBranch },
          { id: "files" as const, label: t("right.tab.files"), icon: Folder },
        ]
      : []),
    ...(link ? [{ id: "link" as const, label: t("right.tab.link"), icon: Plug }] : []),
    ...(!empty
      ? [
          { id: "btw" as const, label: t("btw.open"), icon: MessageSquare },
          { id: "stats" as const, label: t("stats.title"), icon: Gauge },
        ]
      : []),
  ];
  if (!tabsMeta.length) return null;
  const activeTab = tabsMeta.some((item) => item.id === tab) ? tab : tabsMeta[0]!.id;

  const shared = {
    active,
    activeTab,
    tabsMeta,
    file,
    setFile,
    setTab,
    drafts,
    setDrafts,
    collapse,
    setCollapse,
    width,
    setWidth,
    manual,
    onRefresh: () => setManual((n) => n + 1),
    onClose,
  };
  return (
    <>
      {onClose && <div className="right-scrim" onClick={onClose} />}
      {workspace ? <DesktopRightPanel {...shared} /> : <RightPanelShell {...shared} git={NO_GIT} taskCount={0} reload={0} />}
    </>
  );
}

interface RightPanelViewProps {
  active: boolean;
  activeTab: RightTab;
  tabsMeta: { id: RightTab; label: string; icon: typeof Folder }[];
  file: string | undefined;
  setFile: (file: string | undefined) => void;
  setTab: (tab: RightTab) => void;
  drafts: Record<string, string>;
  setDrafts: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  collapse: number;
  setCollapse: React.Dispatch<React.SetStateAction<number>>;
  width: number;
  setWidth: React.Dispatch<React.SetStateAction<number>>;
  onRefresh: () => void;
  onClose?: () => void;
}

function DesktopRightPanel(props: RightPanelViewProps & { manual: number }) {
  const workspaceVisible = props.active && (props.activeTab === "task" || props.activeTab === "git" || props.activeTab === "files");
  const reload = props.manual + useWorkspaceTick(workspaceVisible);
  const git = useGit(reload, workspaceVisible);
  const turns = useClientState((s) => s.turns);
  const tools = useClientState((s) => s.tools);
  const taskCount = useMemo(() => (workspaceVisible ? taskChangeCount(turns, tools) : 0), [workspaceVisible, turns, tools]);
  return <RightPanelShell {...props} git={git} taskCount={taskCount} reload={reload} />;
}

function RightPanelShell({
  active,
  activeTab,
  tabsMeta,
  file,
  setFile,
  setTab,
  drafts,
  setDrafts,
  collapse,
  setCollapse,
  width,
  setWidth,
  onRefresh,
  onClose,
  git,
  taskCount,
  reload,
}: RightPanelViewProps & { git: GitState; taskCount: number; reload: number }) {
  const t = useT();
  const cwd = useClientState((s) => s.activeCwd);
  const btwCount = useClientState((s) => s.btw.length);
  const link = useLink();

  useEffect(() => setFile(undefined), [cwd, setFile]);

  const startResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const handle = e.currentTarget;
      handle.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startWidth = width;
      const max = Math.floor(window.innerWidth * 0.6);
      const move = (ev: PointerEvent) => setWidth(Math.min(max, Math.max(MIN_WIDTH, startWidth + startX - ev.clientX)));
      const stop = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", stop);
        setWidth((w) => (localStorage.setItem(WIDTH_KEY, String(w)), w));
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", stop);
    },
    [width, setWidth],
  );

  const counts: Record<RightTab, number> = {
    task: taskCount,
    git: pathCount(git.files),
    files: 0,
    link: 0,
    btw: btwCount,
    stats: 0,
  };

  return (
    <aside className="right-panel" style={{ width }}>
      <div className="right-resize" role="separator" aria-orientation="vertical" title={t("right.resize")} onPointerDown={startResize} onDoubleClick={() => (setWidth(DEFAULT_WIDTH), localStorage.removeItem(WIDTH_KEY))} />
      <div className="right-tabs" role="tablist">
        {tabsMeta.map(({ id, label, icon: Icon }) => {
          const count = counts[id];
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              aria-label={label}
              className={cx("right-tab", activeTab === id && "active")}
              title={count > 0 ? `${label} (${count})` : label}
              onClick={() => (setTab(id), id === "files" && setFile(undefined))}
            >
              <Icon className="i" aria-hidden="true" />
              {count > 0 && <span className="right-count">{count}</span>}
            </button>
          );
        })}
        <span className="grow" />
        {activeTab === "files" && !file && (
          <button type="button" className="icon small" title={t("right.collapse")} aria-label={t("right.collapse")} onClick={() => setCollapse((n) => n + 1)}>
            <ChevronsDownUp className="i" />
          </button>
        )}
        {(activeTab === "git" || activeTab === "files") && (
          <button type="button" className="icon small" title={t("right.refresh")} aria-label={t("right.refresh")} onClick={onRefresh}>
            <RefreshCw className={cx("i", git.loading && "spin")} />
          </button>
        )}
        {onClose && (
          <button type="button" className="icon small right-close" title={t("dock.close")} aria-label={t("dock.close")} onClick={onClose}>
            <X className="i" aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="right-body">
        {activeTab === "task" && <TaskPane cwd={cwd} />}
        {activeTab === "git" && <GitPane git={git} cwd={cwd} draft={drafts[cwd] ?? ""} setDraft={(text) => setDrafts((d) => ({ ...d, [cwd]: text }))} onChanged={onRefresh} />}
        {activeTab === "files" && (file ? <FilePreview cwd={cwd} path={file} reload={reload} onBack={() => setFile(undefined)} /> : <FileTree cwd={cwd} git={git} reload={reload} collapse={collapse} onOpen={setFile} />)}
        {activeTab === "link" && link && <LinkPane link={link} />}
        {activeTab === "btw" && <BtwPanel />}
        {activeTab === "stats" && <StatsPanel active={active} />}
      </div>
    </aside>
  );
}
