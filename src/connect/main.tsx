import { createRoot } from "react-dom/client";
import { getLocale } from "../i18n";
// Follow the browser's color scheme, including changes while connected.
import "../ui/theme";
import "../ui/styles/base.css";
import "../ui/styles/chat.css";
import "../ui/styles/dock.css";
import "../ui/styles/notice.css";
import "../ui/styles/right.css";
import "./connect.css";
import { ConnectView } from "./ConnectView";
import { MissingPage } from "./screens";
import { trackVisualViewport } from "./viewport";

trackVisualViewport();
document.documentElement.lang = getLocale() === "zh" ? "zh-CN" : "en";

// `/connect/{user_id}/{device_id}` (ADR 0036, ADR 0060). Without valid positive integer IDs nothing is constructed.
const MATCH = /^\/connect\/([1-9][0-9]*)\/([1-9][0-9]*)(?:\/|$)/.exec(location.pathname);

createRoot(document.getElementById("root")!).render(
  MATCH ? <ConnectView userId={MATCH[1]!} deviceId={MATCH[2]!} /> : <MissingPage />,
);
