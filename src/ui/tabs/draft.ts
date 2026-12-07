// Per-Tab draft state (ADR 0066 §2.2): the text and attachments of an unsent message belong to the tab, not
// to the Composer instance and not to the app. The Composer keeps its own useState when no provider is above it (the
// web client and the PWA), so its behaviour is unchanged there; on the desktop each tab wraps it in one of these.
import { createContext, useContext, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import type { ImageRef } from "../../core/types";

export interface TabDraft {
  text: string;
  images: ImageRef[];
  refs: string[];
  pastes: string[];
}

export const EMPTY_TAB_DRAFT: TabDraft = { text: "", images: [], refs: [], pastes: [] };

/** A picture as it travels between windows: the same shape the client sends and stores. */
function cleanImages(value: unknown): ImageRef[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const image = raw as { mimeType?: unknown; data?: unknown };
    return typeof image.mimeType === "string" && typeof image.data === "string" ? [{ mimeType: image.mimeType, data: image.data }] : [];
  });
}

/** One tab's draft, observable by the Composer fields that show it. */
export class DraftController {
  #draft: TabDraft;
  readonly #listeners = new Set<() => void>();

  constructor(initial?: Partial<TabDraft>) {
    this.#draft = {
      text: typeof initial?.text === "string" ? initial.text : "",
      images: cleanImages(initial?.images),
      refs: Array.isArray(initial?.refs) ? initial.refs.filter((ref): ref is string => typeof ref === "string") : [],
      pastes: Array.isArray(initial?.pastes) ? initial.pastes.filter((paste) => typeof paste === "string" && paste.length > 0) : [],
    };
  }

  get state(): TabDraft {
    return this.#draft;
  }

  /** A detached copy for a window handoff; the live arrays stay with the tab. */
  snapshot(): TabDraft {
    const { text, images, refs, pastes } = this.#draft;
    return { text, images: [...images], refs: [...refs], pastes: [...pastes] };
  }

  set<K extends keyof TabDraft>(key: K, value: TabDraft[K]): void {
    if (Object.is(this.#draft[key], value)) return;
    this.#draft = { ...this.#draft, [key]: value };
    for (const listener of this.#listeners) listener();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
}

export const TabDraftContext = createContext<DraftController | undefined>(undefined);

const noopSubscribe = () => () => {};

/**
 * The fields of the Composer that must not be lost when its tab goes to the background or another window. Without a
 * `TabDraftContext` this is exactly `useState(initial)`.
 */
export function useDraftField<K extends keyof TabDraft>(key: K, initial: TabDraft[K]): [TabDraft[K], Dispatch<SetStateAction<TabDraft[K]>>] {
  const controller = useContext(TabDraftContext);
  const [local, setLocal] = useState(initial);
  const stored = useSyncExternalStore(
    controller?.subscribe ?? noopSubscribe,
    () => controller?.state[key],
    () => controller?.state[key],
  );
  const value = (controller ? stored : local) ?? initial;
  const setValue: Dispatch<SetStateAction<TabDraft[K]>> = (next) => {
    if (!controller) {
      setLocal(next);
      return;
    }
    const current = controller.state[key];
    controller.set(key, typeof next === "function" ? (next as (previous: TabDraft[K]) => TabDraft[K])(current) : next);
  };
  return [value, setValue];
}
