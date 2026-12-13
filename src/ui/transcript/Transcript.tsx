import { type RefObject, useLayoutEffect, useEffect, useRef } from "react";
import type { Turn } from "../../core/types";
import { useActions, useClientState } from "../client-context";
import { HistoryEdge } from "./HistoryEdge";
import { TurnView } from "./TurnView";

/** Older turns start loading when the top of the transcript is this close to the top of the view. */
const NEAR_TOP_PX = 240;

const scrollerOf = (root: RefObject<HTMLElement | null>) => root.current?.closest<HTMLElement>(".scroller") ?? undefined;

/** ADR 0042: loads the page before the first turn when the user nears the top (or when the page is too short to scroll). */
function useLoadOlder(root: RefObject<HTMLElement | null>) {
  const actions = useActions();
  const history = useClientState((s) => s.history);
  const turns = useClientState((s) => s.turns.length);
  useEffect(() => {
    const scroller = scrollerOf(root);
    if (!scroller || !history.before || history.folded || history.status !== "idle") return;
    const check = () => {
      if (scroller.scrollTop < NEAR_TOP_PX) void actions.loadOlder();
    };
    check();
    scroller.addEventListener("scroll", check, { passive: true });
    return () => scroller.removeEventListener("scroll", check);
  }, [root, actions, history, turns]);
}

/**
 * Older turns arrive in front of the first one: the view must stay on what the user was reading, so the scroll position
 * moves by the height that was added. The height before the change is read while rendering (the DOM still shows the
 * old turns) and applied once the new turns are in place.
 */
function useKeepPosition(root: RefObject<HTMLElement | null>, turnIds: string[]) {
  const first = useRef<string | undefined>(undefined);
  const anchor = useRef<{ first: string; height: number; top: number } | undefined>(undefined);
  const head = turnIds[0];
  if (first.current !== undefined && head !== first.current && head !== undefined && turnIds.includes(first.current)) {
    const scroller = scrollerOf(root);
    if (scroller) anchor.current = { first: head, height: scroller.scrollHeight, top: scroller.scrollTop };
  }
  useLayoutEffect(() => {
    const scroller = scrollerOf(root);
    const held = anchor.current;
    anchor.current = undefined;
    if (scroller && held && held.first === head && scroller.dataset.autofollow !== "1") {
      scroller.scrollTop = held.top + (scroller.scrollHeight - held.height);
    }
    first.current = head;
  });
}

export function Transcript({ turns }: { turns: Turn[] }) {
  const tools = useClientState((s) => s.tools);
  const ref = useRef<HTMLDivElement>(null);
  useKeepPosition(ref, turns.map((t) => t.id));
  useLoadOlder(ref);
  return (
    <div className="transcript" ref={ref}>
      <HistoryEdge />
      {turns.map((t, i) => (
        <TurnView key={t.id} turn={t} index={i} isLast={i === turns.length - 1} tools={tools} />
      ))}
    </div>
  );
}
