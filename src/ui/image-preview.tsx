// The page side of the desktop image preview (ADR 0071): a tiny bridge and one shared trigger. Nothing here loads the preview
// page or its UI; the main process owns that window, the PWA bundle never sees this code path light up.
import { ZoomIn } from "lucide-react";
import type { ReactNode } from "react";
import type { ImagePreviewItem } from "../desktop/protocol";
import { useT } from "../i18n";
import type { ImageRef } from "../core/types";
import { desktop } from "./desktop";
import { FEATURES } from "./features";

/** The sources the native window accepts: inline raster/SVG data URLs and blobs (ADR 0071 §2). */
const SAFE_SRC = /^data:image\/(png|jpe?g|gif|webp|svg\+xml)(?:;[^,]*)?,/i;
const SAFE_BLOB = /^blob:.+/i;

export function previewableSrc(src: string): boolean {
  return SAFE_SRC.test(src) || SAFE_BLOB.test(src);
}

export function mimeFromDataUrl(src: string): string | undefined {
  const match = /^data:(image\/[a-z0-9.+-]+)(?:;[^,]*)?,/i.exec(src);
  if (!match) return undefined;
  const mime = String(match[1]).toLowerCase();
  return mime === "image/jpg" ? "image/jpeg" : mime;
}

/** Turn the composer's inline pictures into preview items; the titles are the caller's (usually `preview.image`). */
export function previewItemsFromRefs(images: readonly ImageRef[], title?: (index: number) => string): ImagePreviewItem[] {
  return images.map((image, index) => ({
    src: `data:${image.mimeType};base64,${image.data}`,
    mimeType: image.mimeType,
    ...(title ? { title: title(index) } : {}),
  }));
}

/**
 * Opens (or reuses) the preview window. Only safe items travel, and the clicked item keeps its place after filtering; a browser
 * or the PWA simply does nothing, which is the whole point of `FEATURES.imagePreview`.
 */
export function openImagePreview(items: readonly ImagePreviewItem[], index: number): void {
  if (!FEATURES.imagePreview) return;
  const wanted = items[index];
  if (!wanted || !previewableSrc(wanted.src)) return;
  const safe = items.filter((item) => previewableSrc(item.src));
  const at = safe.indexOf(wanted);
  if (at < 0) return;
  void desktop?.imagePreview?.open({ items: safe, index: at }).catch(() => {});
}

/**
 * A wrapper that makes an existing image clickable (and keyboard reachable) with a hover magnifier. Layout stays with the
 * caller: the class it passes controls how the wrapper sits (block in a bubble, centered in the file panel, filling a thumb).
 */
export function ImageZoom({
  items,
  index,
  className,
  children,
  title,
}: {
  items: readonly ImagePreviewItem[];
  index: number;
  className?: string;
  children: ReactNode;
  title?: string;
}) {
  const t = useT();
  const item = items[index];
  if (!FEATURES.imagePreview || !item || !previewableSrc(item.src)) return <>{children}</>;
  const label = title ?? t("preview.open");
  const open = () => openImagePreview(items, index);
  return (
    <span
      className={className ? `img-zoom ${className}` : "img-zoom"}
      role="button"
      tabIndex={0}
      title={label}
      aria-label={label}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        open();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        open();
      }}
    >
      {children}
      <span className="img-zoom-hint" aria-hidden="true">
        <ZoomIn className="i" />
      </span>
    </span>
  );
}
