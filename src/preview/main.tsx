import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Copy, Download, Maximize2, RotateCw, SunMoon, X, ZoomIn, ZoomOut } from "lucide-react";
import { useT } from "../i18n";
import "../ui/theme";
import type { ImagePreviewPayload } from "../desktop/protocol";
import { type PreviewItem } from "./api";
import "./preview.css";

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const BACKGROUNDS = ["checker", "light", "dark"] as const;
type Background = (typeof BACKGROUNDS)[number];

const clampZoom = (value: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));

function readAsDataUrl(blob: Blob): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
  return promise;
}

/** Saving a blob means materialising it locally first; a data URL is already the original bytes. */
async function originalDataUrl(src: string): Promise<string> {
  if (src.startsWith("data:")) return src;
  if (!src.startsWith("blob:")) throw new Error("unsupported_source");
  const response = await fetch(src);
  return readAsDataUrl(await response.blob());
}

export function ImagePreviewApp() {
  const t = useT();
  const api = typeof window === "undefined" ? undefined : window.cgsPreview;
  const [payload, setPayload] = useState<ImagePreviewPayload>();
  const [index, setIndex] = useState(0);
  const [natural, setNatural] = useState<{ width: number; height: number }>();
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [fit, setFit] = useState(true);
  const [manualZoom, setManualZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [background, setBackground] = useState<Background>("checker");
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [toast, setToast] = useState<string>();

  const viewRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; panX: number; panY: number } | undefined>(undefined);

  const applyPayload = useCallback((next: ImagePreviewPayload) => {
    if (!next || !Array.isArray(next.items) || next.items.length === 0) return;
    setPayload(next);
    setIndex(Math.min(Math.max(next.index, 0), next.items.length - 1));
  }, []);

  useEffect(() => {
    if (!api) return;
    let live = true;
    void api.get().then((next) => {
      if (live && next) applyPayload(next);
    }, () => {});
    const off = api.onPayload((next) => {
      if (live) applyPayload(next);
    });
    return () => {
      live = false;
      off();
    };
  }, [api, applyPayload]);

  const items = payload?.items ?? [];
  const current: PreviewItem | undefined = items[index];
  const total = items.length;

  // A different picture starts fitted and upright, like a fresh viewer; the payload object also changes when the main
  // process swaps the gallery, even if the first src repeats.
  useEffect(() => {
    setNatural(undefined);
    setFit(true);
    setManualZoom(1);
    setRotation(0);
    setPan({ x: 0, y: 0 });
    setLoading(true);
    setFailed(false);
  }, [payload, index]);

  const adoptNatural = useCallback((image: HTMLImageElement) => {
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
    setNatural({ width: image.naturalWidth, height: image.naturalHeight });
    setLoading(false);
    setFailed(false);
  }, []);

  // A data URL can finish decoding before React's onLoad listener is attached (especially a 1×1 test image); adopt it here.
  useEffect(() => {
    const image = imageRef.current;
    if (!image?.complete) return;
    if (image.naturalWidth > 0) adoptNatural(image);
    else {
      setLoading(false);
      setFailed(true);
    }
  }, [adoptNatural, current?.src, payload, index]);

  useEffect(() => {
    document.title = current?.title ? `${current.title} - CGS` : t("preview.window");
  }, [current?.title, t]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(undefined), 1800);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const element = viewRef.current;
    if (!element) return;
    const measure = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const fitScale = useMemo(() => {
    if (!natural || viewport.width <= 0 || viewport.height <= 0) return 1;
    const sideways = rotation % 180 !== 0;
    const width = sideways ? natural.height : natural.width;
    const height = sideways ? natural.width : natural.height;
    return Math.max(0.01, Math.min(MAX_ZOOM, Math.min((viewport.width - 32) / width, (viewport.height - 32) / height)));
  }, [natural, rotation, viewport]);

  const zoom = fit ? fitScale : manualZoom;

  const zoomAt = useCallback((next: number, clientX?: number, clientY?: number) => {
    const element = viewRef.current;
    if (!element) return;
    const old = fit ? fitScale : manualZoom;
    const target = clampZoom(next);
    if (!Number.isFinite(target) || Math.abs(target - old) < 1e-4) return;
    if (clientX !== undefined && clientY !== undefined) {
      const rect = element.getBoundingClientRect();
      const x = clientX - rect.left - rect.width / 2;
      const y = clientY - rect.top - rect.height / 2;
      const ratio = target / old;
      setPan((currentPan) => ({ x: (1 - ratio) * x + ratio * currentPan.x, y: (1 - ratio) * y + ratio * currentPan.y }));
    }
    setManualZoom(target);
    setFit(false);
  }, [fit, fitScale, manualZoom]);

  const wheel = useCallback((event: WheelEvent) => {
    event.preventDefault();
    const old = fit ? fitScale : manualZoom;
    zoomAt(old * Math.exp(-event.deltaY * 0.0015), event.clientX, event.clientY);
  }, [fit, fitScale, manualZoom, zoomAt]);

  // React's wheel listener is passive in some builds; the viewport needs preventDefault.
  useEffect(() => {
    const element = viewRef.current;
    if (!element) return;
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [wheel]);

  const toggleFit = useCallback(() => {
    setPan({ x: 0, y: 0 });
    if (fit) {
      setManualZoom(1);
      setFit(false);
    } else {
      setFit(true);
    }
  }, [fit]);

  const rotate = useCallback(() => {
    setRotation((value) => (value + 90) % 360);
    setPan({ x: 0, y: 0 });
  }, []);

  const go = useCallback((delta: number) => {
    if (total < 2) return;
    setIndex((value) => (value + delta + total) % total);
  }, [total]);

  const copyImage = useCallback(async () => {
    const image = imageRef.current;
    if (!api || !image || !natural || natural.width <= 0 || natural.height <= 0) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = natural.width;
      canvas.height = natural.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("canvas");
      context.drawImage(image, 0, 0, natural.width, natural.height);
      // Electron 45's main-process clipboard.image path is a no-op on Linux; the standard renderer API is the reliable route.
      if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        try {
          const { promise, resolve, reject } = Promise.withResolvers<Blob>();
          canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("canvas"))), "image/png");
          await navigator.clipboard.write([new ClipboardItem({ "image/png": await promise })]);
          setToast(t("preview.copied"));
          return;
        } catch {
          /* fall through to the main-process clipboard */
        }
      }
      const copied = await api.copy(canvas.toDataURL("image/png"));
      setToast(copied ? t("preview.copied") : t("preview.copyFailed"));
    } catch {
      setToast(t("preview.copyFailed"));
    }
  }, [api, natural, t]);

  const saveImage = useCallback(async () => {
    if (!api || !current) return;
    try {
      const dataUrl = await originalDataUrl(current.src);
      const result = await api.save({ dataUrl, title: current.title, mimeType: current.mimeType });
      if (result.ok && !result.canceled) {
        const name = (result.path ?? "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";
        setToast(t("preview.saved", { name }));
      } else if (!result.ok) setToast(t("preview.saveFailed", { error: result.error ?? "" }));
    } catch (error) {
      setToast(t("preview.saveFailed", { error: error instanceof Error ? error.message : String(error) }));
    }
  }, [api, current, t]);

  const actions = useRef({ copyImage, saveImage, toggleFit, rotate, go });
  actions.current = { copyImage, saveImage, toggleFit, rotate, go };

  useEffect(() => {
    if (!api) return;
    const offCopy = api.onCopyRequest(() => void actions.current.copyImage());
    const offSave = api.onSaveRequest(() => void actions.current.saveImage());
    return () => {
      offCopy();
      offSave();
    };
  }, [api]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const command = event.metaKey || event.ctrlKey;
      if (event.key === "Escape") {
        event.preventDefault();
        api?.close();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        actions.current.go(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        actions.current.go(1);
      } else if (command && event.key.toLowerCase() === "c") {
        event.preventDefault();
        void actions.current.copyImage();
      } else if (command && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void actions.current.saveImage();
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomAt((fit ? fitScale : manualZoom) * 1.2);
      } else if (event.key === "-") {
        event.preventDefault();
        zoomAt((fit ? fitScale : manualZoom) / 1.2);
      } else if (event.key === "0") {
        event.preventDefault();
        actions.current.toggleFit();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [api, fit, fitScale, manualZoom, zoomAt]);

  if (!api) return <div className="pv-fallback">{t("preview.noSupport")}</div>;
  if (!current) return <div className="pv-fallback">{t("preview.loading")}</div>;

  return (
    <div className="pv-root" data-preview-root>
      <header className="pv-bar">
        <div className="pv-title" title={current.title}>{current.title || t("preview.window")}</div>
        <div className="pv-meta">
          {total > 1 && <span data-preview-position>{t("preview.position", { index: index + 1, total })}</span>}
          {natural && <span data-preview-dimensions>{t("preview.dimensions", { width: natural.width, height: natural.height })}</span>}
        </div>
        <div className="pv-tools">
          <button type="button" className="pv-btn" data-preview-action="prev" title={t("preview.prev")} aria-label={t("preview.prev")} disabled={total < 2} onClick={() => go(-1)}>
            <ChevronLeft />
          </button>
          <button type="button" className="pv-btn" data-preview-action="next" title={t("preview.next")} aria-label={t("preview.next")} disabled={total < 2} onClick={() => go(1)}>
            <ChevronRight />
          </button>
          <span className="pv-divider" />
          <button type="button" className="pv-btn" data-preview-action="zoom-out" title={t("preview.zoomOut")} aria-label={t("preview.zoomOut")} onClick={() => zoomAt((fit ? fitScale : manualZoom) / 1.2)}>
            <ZoomOut />
          </button>
          <span className="pv-zoom-label" data-preview-zoom>{Math.round(zoom * 100)}%</span>
          <button type="button" className="pv-btn" data-preview-action="zoom-in" title={t("preview.zoomIn")} aria-label={t("preview.zoomIn")} onClick={() => zoomAt((fit ? fitScale : manualZoom) * 1.2)}>
            <ZoomIn />
          </button>
          <button type="button" className="pv-btn pv-wide" data-preview-action="fit" data-preview-fit={fit ? "true" : "false"} title={fit ? t("preview.actual") : t("preview.fit")} aria-pressed={fit} onClick={toggleFit}>
            <Maximize2 /> <span>{fit ? "1:1" : t("preview.fit")}</span>
          </button>
          <span className="pv-divider" />
          <button type="button" className="pv-btn" data-preview-action="rotate" title={t("preview.rotate")} aria-label={t("preview.rotate")} onClick={rotate}>
            <RotateCw />
          </button>
          <button type="button" className="pv-btn" data-preview-action="background" data-preview-background={background} title={t("preview.background")} aria-label={t("preview.background")} onClick={() => setBackground((value) => BACKGROUNDS[(BACKGROUNDS.indexOf(value) + 1) % BACKGROUNDS.length]!)}>
            <SunMoon />
          </button>
          <span className="pv-divider" />
          <button type="button" className="pv-btn" data-preview-action="copy" title={t("preview.copy")} aria-label={t("preview.copy")} onClick={() => void copyImage()}>
            <Copy />
          </button>
          <button type="button" className="pv-btn" data-preview-action="save" title={t("preview.save")} aria-label={t("preview.save")} onClick={() => void saveImage()}>
            <Download />
          </button>
          <button type="button" className="pv-btn pv-close" data-preview-action="close" title={t("preview.close")} aria-label={t("preview.close")} onClick={() => api.close()}>
            <X />
          </button>
        </div>
      </header>
      <div
        ref={viewRef}
        className={`pv-view pv-bg-${background}`}
        data-preview-view
        onDoubleClick={(event) => {
          if ((event.target as Element | null)?.closest?.("button")) return;
          toggleFit();
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || (event.target as Element | null)?.closest?.("button")) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
        }}
        onPointerMove={(event) => {
          const started = drag.current;
          if (!started || started.pointer !== event.pointerId) return;
          if (started.x === event.clientX && started.y === event.clientY) return;
          if (fit) {
            setManualZoom(fitScale);
            setFit(false);
          }
          setPan({ x: started.panX + event.clientX - started.x, y: started.panY + event.clientY - started.y });
        }}
        onPointerUp={(event) => {
          if (drag.current?.pointer !== event.pointerId) return;
          drag.current = undefined;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={() => {
          drag.current = undefined;
        }}
      >
        {(loading || failed) && <div className={failed ? "pv-note pv-error" : "pv-note"}>{failed ? t("preview.failed") : t("preview.loading")}</div>}
        <img
          ref={imageRef}
          key={current.src}
          src={current.src}
          alt={current.title ?? ""}
          draggable={false}
          onLoad={(event) => adoptNatural(event.currentTarget)}
          onError={() => {
            setLoading(false);
            setFailed(true);
          }}
          style={
            natural
              ? {
                  width: `${natural.width}px`,
                  height: `${natural.height}px`,
                  opacity: failed ? 0 : 1,
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) rotate(${rotation}deg) scale(${zoom})`,
                }
              : { visibility: "hidden" }
          }
        />
        {total > 1 && (
          <>
            <button type="button" className="pv-nav pv-prev" title={t("preview.prev")} aria-label={t("preview.prev")} onClick={() => go(-1)}>
              <ChevronLeft />
            </button>
            <button type="button" className="pv-nav pv-next" title={t("preview.next")} aria-label={t("preview.next")} onClick={() => go(1)}>
              <ChevronRight />
            </button>
          </>
        )}
        {toast && <div className="pv-toast" role="status">{toast}</div>}
      </div>
    </div>
  );
}
