import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SettingsApi } from "../core/settings";
import { useT } from "../i18n";
import { useClientState, useReadOnly } from "./client-context";
import { desktop } from "./desktop";
import { FEATURES } from "./features";
import { cx } from "./format";
import { RpcDrawer } from "./RpcDrawer";
import { Sidebar } from "./Sidebar";
import { Toast } from "./Toast";
import { Topbar } from "./Topbar";
import { ConversationView, INITIAL_VIEW_UI, type ViewUi } from "./tabs/ConversationView";
import { isMobile } from "./viewport";
import { WorkspaceDialog } from "./WorkspaceDialog";

// What only the desktop app does (window title, notification clicks): its own module, never downloaded by the browser build.
// The PWA build does not have them at all: the condition is a build constant, so the imports are dropped with it.
const DesktopEffects = import.meta.env.MODE === "connect" ? undefined : lazy(() => import("../desktop/effects"));
// The settings screen is the desktop's.
const SettingsPage = import.meta.env.MODE === "connect" ? undefined : lazy(() => import("../desktop/settings/SettingsPage").then((m) => ({ default: m.SettingsPage })));

/** The single-conversation app: the web client and the PWA. The desktop's multi-tab shell is `ui/tabs/TabsApp`. */
export function App({ profileUrl, settingsApi }: { profileUrl?: string; settingsApi?: SettingsApi }) {
  const t = useT();
  const empty = useClientState((s) => s.turns.length === 0 && !s.loading); // while a history loads the page is not "new"
  // Before the first workspace there is nothing to work in: the message box gives way to the path box, and the chrome that needs a workspace goes.
  const noWorkspace = useClientState((s) => s.workspacesLoaded && s.workspaces.length === 0 && !s.activeCwd);
  const [side, setSide] = useState(() => !isMobile()); // a drawer on narrow screens: closed until asked for
  const [ui, setUi] = useState<ViewUi>(INITIAL_VIEW_UI);
  const [workspaceDialog, setWorkspaceDialog] = useState(false);
  const [rpc, setRpc] = useState(false);
  const [settings, setSettings] = useState(false);
  const settingsOpener = useRef<HTMLElement>(null);
  const readOnly = useReadOnly();
  const openSettings = useCallback(() => {
    settingsOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSettings(true);
  }, []);

  useEffect(() => {
    if (!desktop) document.title = t("app.title");
  }, [t]);

  useEffect(() => {
    if (!FEATURES.settings) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || e.key !== "," || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      e.preventDefault();
      if (settings) setSettings(false);
      else openSettings();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settings, openSettings]);

  useLayoutEffect(() => {
    if (settings) return;
    settingsOpener.current?.focus({ preventScroll: true });
    settingsOpener.current = null;
  }, [settings]);

  return (
    <div id="app" className={cx(empty && "empty", !side && !noWorkspace && "side-hidden")}>
      <div className="app-workspace" inert={settings}>
        <Sidebar onAddWorkspace={() => setWorkspaceDialog(true)} onNavigate={() => isMobile() && setSide(false)} onOpenSettings={openSettings} />
        <div className="side-scrim" onClick={() => setSide(false)} />
        <div id="stage">
          {/* One title bar over the conversation and the right side bar, so the window buttons stay at the window's corner. */}
          <Topbar
            onToggleSide={() => setSide((v) => !v)}
            onToggleRight={() => setUi((v) => ({ ...v, right: !v.right }))}
            onToggleBtw={() => setUi((v) => ({ ...v, btw: !v.btw }))}
            onToggleStats={() => setUi((v) => ({ ...v, stats: !v.stats }))}
            inSession={!empty}
            firstRun={noWorkspace}
          />
          <div id="body">
            <ConversationView ui={ui} onCloseBtw={() => setUi((v) => ({ ...v, btw: false }))} onCloseStats={() => setUi((v) => ({ ...v, stats: false }))} />
          </div>
        </div>
        {workspaceDialog && !noWorkspace && <WorkspaceDialog onClose={() => setWorkspaceDialog(false)} />}
        {!readOnly && !desktop && <button type="button" id="rpc-pill" title={t("rpc.pill")} onClick={() => setRpc((v) => !v)}>RPC</button>}
        {rpc && !readOnly && !desktop && <RpcDrawer onClose={() => setRpc(false)} />}
      </div>
      {settings && SettingsPage && (
        <Suspense fallback={null}>
          <SettingsPage profileUrl={profileUrl} api={settingsApi} onClose={() => setSettings(false)} />
        </Suspense>
      )}
      <Toast />
      {desktop && DesktopEffects && (
        <Suspense fallback={null}>
          <DesktopEffects />
        </Suspense>
      )}
    </div>
  );
}
