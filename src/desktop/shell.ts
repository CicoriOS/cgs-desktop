// Notification clicks land here (ADR 0046 §5, ADR 0084 §3): activate the exact tab when present, otherwise open the session.
import { useEffect, useRef } from "react";
import { useActions, useClientState } from "../ui/client-context";
import { desktop } from "../ui/desktop";
import type { ShellChildTarget } from "./protocol";

export function useShellOpenChild(
  openSession?: (sessionPath: string, cwd: string) => void,
  openTarget?: (target: ShellChildTarget) => boolean,
): void {
  const actions = useActions();
  const children = useClientState((state) => state.children);
  const latest = useRef(children);
  latest.current = children;
  const openTargetRef = useRef(openTarget);
  openTargetRef.current = openTarget;

  useEffect(() => {
    const shell = desktop?.shell;
    if (!shell) return;
    return shell.onOpenChild((target) => {
      if (openTargetRef.current?.(target)) return;
      const child = latest.current.find((row) => row.id === target.id);
      const sessionPath = target.sessionPath ?? child?.sessionPath;
      const cwd = target.cwd ?? child?.cwd;
      // A child without a session file yet has nothing to open; the next notification will carry it.
      if (!sessionPath || !cwd) return;
      if (openSession) openSession(sessionPath, cwd);
      else void actions.openSession(sessionPath, cwd);
    });
  }, [actions, openSession]);
}
