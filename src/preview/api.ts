// What desktop/image-preview-preload.cjs exposes to the preview page (ADR 0071). The main window has `cgsDesktop`; this page
// only has these four actions.
import type { ImagePreviewItem, ImagePreviewPayload } from "../desktop/protocol";

export interface PreviewSaveResult {
  ok: boolean;
  canceled?: boolean;
  path?: string;
  error?: string;
}

export interface PreviewApi {
  get(): Promise<ImagePreviewPayload | undefined>;
  onPayload(callback: (payload: ImagePreviewPayload) => void): () => void;
  close(): void;
  /** A PNG data URL made from the on-screen pixels. */
  copy(dataUrl: string): Promise<boolean>;
  /** `dataUrl` is the original bytes; the main process shows the native save dialog and never accepts a remote URL. */
  save(item: { dataUrl: string; title?: string; mimeType?: string }): Promise<PreviewSaveResult>;
  /** Ctrl/Cmd+C and Ctrl/Cmd+S are taken from the menu in the main process and forwarded here. */
  onCopyRequest(callback: () => void): () => void;
  onSaveRequest(callback: () => void): () => void;
}

declare global {
  interface Window {
    cgsPreview?: PreviewApi;
  }
}

export type PreviewItem = ImagePreviewItem;
