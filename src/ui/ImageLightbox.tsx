import { ChevronLeft, ChevronRight, Download, X } from "lucide-react";
import { type PointerEvent as StagePointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n";
import "./styles/lightbox.css";

interface GalleryItem {
  src: string;
  title?: string;
}

interface Gallery {
  items: readonly GalleryItem[];
  index: number;
  id: number;
}

// The application has one lightbox host per window. It owns the gallery so leaving the app also releases the images.
let showGallery: ((gallery: Gallery) => void) | undefined;
let galleryId = 0;

/** Accepts the already-filtered payload from the shared image-preview trigger. */
export function openDomImageLightbox(items: readonly GalleryItem[], index: number) {
  showGallery?.({ items, index, id: ++galleryId });
}

export function ImageLightbox() {
  const [gallery, setGallery] = useState<Gallery>();
  useLayoutEffect(() => {
    showGallery = setGallery;
    return () => {
      if (showGallery === setGallery) showGallery = undefined;
    };
  }, []);

  return gallery ? createPortal(
    <GalleryDialog key={gallery.id} gallery={gallery} onClose={() => setGallery(undefined)} />,
    document.body,
  ) : null;
}

function GalleryDialog({ gallery, onClose }: { gallery: Gallery; onClose: () => void }) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState(gallery.index);
  const [controls, setControls] = useState(true);
  const { items } = gallery;
  const item = items[index]!;
  const title = item.title || t("preview.image", { n: index + 1 });
  const step = (delta: number) => setIndex((at) => (at + delta + items.length) % items.length);

  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  return (
    <dialog
      className="image-lightbox"
      ref={dialog}
      aria-label={t("preview.window")}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
        else if (event.key === "ArrowLeft") step(-1);
        else if (event.key === "ArrowRight") step(1);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <ImageStage key={index} src={item.src} title={title} onTap={() => setControls((visible) => !visible)} onClose={onClose} onStep={step} />
      <header className="image-lightbox-bar" hidden={!controls}>
        <button type="button" aria-label={t("preview.close")} title={t("preview.close")} onClick={onClose}>
          <X aria-hidden="true" />
        </button>
        <span className="image-lightbox-position" aria-live="polite">{t("preview.position", { index: index + 1, total: items.length })}</span>
        <span className="image-lightbox-title" title={title}>{title}</span>
        <a href={item.src} download={item.title || ""} aria-label={t("preview.save")} title={t("preview.save")}>
          <Download aria-hidden="true" />
        </a>
      </header>
      {controls && items.length > 1 && (
        <>
          <button type="button" className="image-lightbox-prev" aria-label={t("preview.prev")} title={t("preview.prev")} onClick={() => step(-1)}>
            <ChevronLeft aria-hidden="true" />
          </button>
          <button type="button" className="image-lightbox-next" aria-label={t("preview.next")} title={t("preview.next")} onClick={() => step(1)}>
            <ChevronRight aria-hidden="true" />
          </button>
        </>
      )}
    </dialog>
  );
}

type Point = { x: number; y: number };
type View = Point & { scale: number; dismiss: number };
type Drag = {
  kind: "drag";
  start: Point;
  view: View;
  mode: "pending" | "pan" | "swipe" | "dismiss" | "ignore";
  mouse: boolean;
  backdrop: boolean;
};
type Pinch = { kind: "pinch"; center: Point; distance: number; view: View };
const FIT: View = { scale: 1, x: 0, y: 0, dismiss: 0 };
const TAP_SLOP = 8;
const DOUBLE_TAP_MS = 280;
const SWIPE_THRESHOLD = 48;
const DISMISS_THRESHOLD = 96;
const pointOf = (event: { clientX: number; clientY: number }): Point => ({ x: event.clientX, y: event.clientY });
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function ImageStage({ src, title, onTap, onClose, onStep }: {
  src: string;
  title: string;
  onTap: () => void;
  onClose: () => void;
  onStep: (delta: number) => void;
}) {
  const t = useT();
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState(FIT);
  const current = useRef(FIT);
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Drag | Pinch | null>(null);
  const lastTap = useRef<{ point: Point; timer: ReturnType<typeof setTimeout> } | null>(null);

  const paint = useCallback((next: View) => {
    current.current = next;
    setView(next);
  }, []);

  const bound = useCallback((scale: number, x: number, y: number): View => {
    const frame = stage.current;
    const picture = image.current;
    if (scale <= 1 || !frame || !picture) return FIT;
    // Layout dimensions exclude the CSS transform. Along a fitting axis, keep the picture centred.
    const maxX = Math.max(0, (picture.offsetWidth * scale - frame.clientWidth) / 2);
    const maxY = Math.max(0, (picture.offsetHeight * scale - frame.clientHeight) / 2);
    return { scale, x: clamp(x, -maxX, maxX), y: clamp(y, -maxY, maxY), dismiss: 0 };
  }, []);

  const zoom = useCallback((from: View, wanted: number, anchor: Point, at = anchor) => {
    const rect = stage.current!.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const scale = clamp(wanted, 1, 6);
    const ratio = scale / from.scale;
    // Keep the point under the original finger(s) under the moving midpoint, until an edge is reached.
    paint(bound(scale, at.x - cx - (anchor.x - cx - from.x) * ratio, at.y - cy - (anchor.y - cy - from.y) * ratio));
  }, [bound, paint]);

  const clearTap = useCallback(() => {
    if (!lastTap.current) return;
    clearTimeout(lastTap.current.timer);
    lastTap.current = null;
  }, []);

  useEffect(() => {
    const frame = stage.current!;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (gesture.current || !image.current || failed) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.clientHeight : 1;
      const from = current.current;
      clearTap();
      zoom(from, from.scale * Math.exp(-event.deltaY * unit / 300), pointOf(event));
    };
    const resize = () => {
      const { scale, x, y } = current.current;
      paint(bound(scale, x, y));
    };
    frame.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("resize", resize);
    return () => {
      frame.removeEventListener("wheel", wheel);
      window.removeEventListener("resize", resize);
      clearTap();
    };
  }, [bound, clearTap, failed, paint, zoom]);

  function tap(point: Point) {
    const previous = lastTap.current;
    clearTap();
    if (previous) {
      if (!failed && distance(previous.point, point) <= 32) {
        const from = current.current;
        zoom(from, from.scale === 1 ? 2.5 : 1, point);
        return;
      }
      onTap();
    }
    lastTap.current = { point, timer: setTimeout(() => {
      lastTap.current = null;
      onTap();
    }, DOUBLE_TAP_MS) };
  }

  function start(event: StagePointerEvent<HTMLDivElement>) {
    const tracked = pointers.current;
    if (event.button !== 0 || tracked.size >= 2 || (tracked.size && event.pointerType === "mouse")) return;
    const point = pointOf(event);
    tracked.set(event.pointerId, point);
    event.currentTarget.setPointerCapture(event.pointerId);
    if (tracked.size === 1) {
      gesture.current = {
        kind: "drag", start: point, view: current.current, mode: "pending",
        mouse: event.pointerType === "mouse", backdrop: event.target !== image.current,
      };
    } else {
      clearTap();
      const previous = gesture.current as Drag;
      const from = previous.mode === "dismiss" || previous.mode === "swipe" ? FIT : current.current;
      const first = tracked.values().next().value!;
      paint(from);
      gesture.current = { kind: "pinch", center: midpoint(first, point), distance: Math.max(1, distance(first, point)), view: from };
    }
  }

  function move(event: StagePointerEvent<HTMLDivElement>) {
    const tracked = pointers.current;
    const g = gesture.current;
    if (!g || !tracked.has(event.pointerId)) return;
    const point = pointOf(event);
    tracked.set(event.pointerId, point);
    if (g.kind === "pinch") {
      if (failed) return;
      const pair = tracked.values();
      const a = pair.next().value!;
      const b = pair.next().value!;
      zoom(g.view, g.view.scale * distance(a, b) / g.distance, g.center, midpoint(a, b));
      return;
    }

    const dx = point.x - g.start.x;
    const dy = point.y - g.start.y;
    if (g.mode === "pending") {
      if (Math.max(Math.abs(dx), Math.abs(dy)) <= TAP_SLOP) return;
      clearTap();
      if (g.view.scale > 1) g.mode = "pan";
      else if (g.mouse) g.mode = "ignore";
      else if (Math.abs(dx) > Math.abs(dy)) g.mode = "swipe";
      else g.mode = dy > 0 ? "dismiss" : "ignore";
    }
    if (g.mode === "pan") paint(bound(g.view.scale, g.view.x + dx, g.view.y + dy));
    else if (g.mode === "swipe") paint({ ...FIT, x: dx / 3 });
    else if (g.mode === "dismiss") {
      const y = Math.max(0, dy);
      const dismiss = Math.min(1, y / Math.max(1, event.currentTarget.clientHeight * 0.5));
      paint({ ...FIT, y, dismiss });
    }
  }

  function finish(event: StagePointerEvent<HTMLDivElement>, cancelled: boolean) {
    const tracked = pointers.current;
    const g = gesture.current;
    if (!g || !tracked.delete(event.pointerId)) return;
    gesture.current = null;
    if (g.kind === "pinch") {
      const remaining = tracked.values().next().value;
      if (remaining) gesture.current = {
        kind: "drag", start: remaining, view: current.current, mode: "pan", mouse: false, backdrop: false,
      };
      return;
    }
    if (g.mode === "pan" || g.mode === "ignore") return;
    if (g.mode !== "pending") paint(FIT);
    if (cancelled) return;

    const point = pointOf(event);
    const dx = point.x - g.start.x;
    const dy = point.y - g.start.y;
    if (g.mode === "swipe" && Math.abs(dx) >= SWIPE_THRESHOLD) onStep(dx < 0 ? 1 : -1);
    else if (g.mode === "dismiss" && dy >= DISMISS_THRESHOLD) onClose();
    else if (g.mode === "pending" && Math.max(Math.abs(dx), Math.abs(dy)) <= TAP_SLOP) {
      if (g.mouse && g.backdrop) onClose();
      else tap(point);
    }
  }

  return (
    <div
      className="image-lightbox-stage"
      ref={stage}
      style={{ backgroundColor: `rgb(0 0 0 / ${0.95 - view.dismiss * 0.7})` }}
      data-zoomed={view.scale > 1 || undefined}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={(event) => finish(event, false)}
      onPointerCancel={(event) => finish(event, true)}
      onLostPointerCapture={(event) => finish(event, true)}
    >
      {failed ? <p role="status">{t("preview.failed")}</p> : (
        <img ref={image} src={src} alt={title} draggable={false} onError={() => setFailed(true)}
          style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale * (1 - view.dismiss * 0.3)})` }}
        />
      )}
    </div>
  );
}
