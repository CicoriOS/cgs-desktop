import { ChevronRight } from "lucide-react";
import { useLocale, useT } from "../../i18n";
import { useClient } from "../client-context";
import { cx } from "../format";
import type { LinkSnapshot } from "../link-context";
import { useState, useSyncExternalStore } from "react";

const VISIBLE_FRAMES = 200;
const LABEL_CHARS = 256;
const PREVIEW_CHARS = 160;
const EMPTY: readonly { dir: "in" | "out"; text: string }[] = [];

/** Both directions' raw JSON frames, newest first. Label and preview come from the head of the frame, so a long history frame is never parsed whole. */
function RpcLog() {
  const t = useT();
  const client = useClient();
  const frames = useSyncExternalStore(client.raw.subscribe, () => (client.raw.frames().length === 0 ? EMPTY : client.raw.frames()));
  const rows = frames.slice(-VISIBLE_FRAMES).reverse();
  return (
    <div className="link-rpc-log">
      <div className="link-rpc-count">{t("link.rpc.frames", { n: frames.length })}</div>
      {rows.map((f, i) => {
        const head = f.text.slice(0, LABEL_CHARS);
        const type = /"type":"([^"]+)"/.exec(head)?.[1];
        const command = /"command":"([^"]+)"/.exec(head)?.[1];
        const label = type ? `${type}${command ? `:${command}` : ""}` : "(raw)";
        return (
          <details key={`${frames.length - i}`} className={cx("link-frame", f.dir)}>
            <summary>
              <span className="t">{`${f.dir === "out" ? "→" : "←"} ${label}`}</span>{" "}
              <span className="p">{f.text.length > PREVIEW_CHARS ? `${f.text.slice(0, PREVIEW_CHARS)}…` : f.text}</span>
            </summary>
            <pre>{f.text}</pre>
          </details>
        );
      })}
    </div>
  );
}

/** The Connect page's link: which path the session takes, where it dials, which device key it confirmed, and the raw RPC frames. */
export function LinkPane({ link }: { link: LinkSnapshot }) {
  const t = useT();
  const locale = useLocale();
  const [rpc, setRpc] = useState(false);
  return (
    <div className="link-pane">
      <dl className="link-rows">
        <div className="link-row">
          <dt>{t("link.mode")}</dt>
          <dd>{link.mode ? <span className={cx("link-mode", link.mode)}>{link.mode === "p2p" ? "P2P" : "Relay"}</span> : t("link.unknown")}</dd>
        </div>
        <div className="link-row">
          <dt>{t("link.address")}</dt>
          <dd className="link-address">{link.address ?? t("link.unknown")}</dd>
        </div>
        <div className="link-row">
          <dt>{t("link.fingerprint")}</dt>
          <dd>
            {link.fingerprint.length ? (
              <div className="link-fp">
                {link.fingerprint.map((mark, i) => (
                  <div key={i}>
                    <div className="g">{mark.emoji}</div>
                    <div className="n">{locale === "zh" ? mark.zh : mark.en}</div>
                  </div>
                ))}
              </div>
            ) : (
              <span className="link-address">{t("link.unknown")}</span>
            )}
          </dd>
        </div>
      </dl>
      <button type="button" className="link-rpc-toggle" aria-expanded={rpc} onClick={() => setRpc((v) => !v)}>
        <ChevronRight className={cx("i", rpc && "open")} aria-hidden="true" />
        {t("link.rpc")}
      </button>
      {rpc && <RpcLog />}
    </div>
  );
}
