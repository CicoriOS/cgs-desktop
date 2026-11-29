import { desktop } from "./desktop";

/**
 * Surface differences between desktop, the local web client, and Connect.
 * - attachButton: the "+" in the message box, an image picker (the connect PWA, where there is no clipboard or drag and drop on a phone; the web build attaches images by paste and drop).
 * - rightPanel: the right sidebar for the file viewer and Git changes (needs local file access).
 * - settings: the settings screen, opened from the sidebar gear. The desktop app only: the PWA and the web client have none.
 */
export const FEATURES = {
  attachButton: import.meta.env.MODE === "connect",
  rightPanel: desktop !== undefined,
  settings: desktop !== undefined,
};
