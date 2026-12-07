import { useEffect } from "react";
import { useClientState } from "../ui/client-context";
import { baseName, plainTitle } from "../ui/format";
import type { ShellChildTarget } from "./protocol";
import { useShellOpenChild } from "./shell";

/** What only the desktop app does while the conversation view is up: the window title and notification clicks (ADR 0046 §5). Renders nothing. */
export default function DesktopEffects({
  onOpenSession,
  onOpenTarget,
}: {
  onOpenSession?: (sessionPath: string, cwd: string) => void;
  onOpenTarget?: (target: ShellChildTarget) => boolean;
} = {}): null {
  const title = useClientState((s) => {
    const workspace = s.workspaces.find((w) => w.cwd === s.activeCwd);
    const saved = s.sessionFile && workspace?.sessions.find((row) => row.path === s.sessionFile);
    const child = s.children.find((row) => row.id === s.childId);
    const name = plainTitle((saved && saved.title) || child?.title || "");
    return name || (s.activeCwd ? baseName(s.activeCwd.replaceAll("\\", "/")) : "");
  });
  useShellOpenChild(onOpenSession, onOpenTarget);
  useEffect(() => {
    document.title = title ? `CGS Desktop - ${title}` : "CGS Desktop";
  }, [title]);
  return null;
}
