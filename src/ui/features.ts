import { desktop } from "./desktop";

/**
 * Surface differences between desktop, the local web client, and Connect.
 * - attachButton: the "+" in the message box, an image picker (the connect PWA, where there is no clipboard or drag and drop on a phone; the web build attaches images by paste and drop).
 * - rightPanel: the right sidebar for the file viewer and Git changes (needs local file access).
 * - settings: the settings screen, opened from the sidebar gear. The desktop app only: the PWA and the web client have none.
 * - imagePreview: the standalone image preview window (ADR 0071). Desktop only; the PWA keeps images static.
 * - tabs: multi-tab windows, incognito chats and the 2:1:1 sidebar entry (ADR 0066). Desktop only; the PWA stays single-session.
 */
export const FEATURES = {
  attachButton: import.meta.env.MODE === "connect",
  rightPanel: desktop !== undefined,
  settings: desktop !== undefined,
  imagePreview: desktop !== undefined,
  tabs: desktop !== undefined,
};
