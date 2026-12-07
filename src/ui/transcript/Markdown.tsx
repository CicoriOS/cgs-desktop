import { memo, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import "katex/dist/katex.min.css";
import { FEATURES } from "../features";
import { mimeFromDataUrl, openImagePreview } from "../image-preview";
import { markdownBlocks, userMessageHtml } from "./markdown-blocks";

type Mermaid = typeof import("mermaid").default;

let loaded: Promise<Mermaid> | undefined;
let seq = 0;
const MAX_MERMAID_CACHE = 128;
const cache = new Map<string, { svg: string } | { error: string }>();

function cacheGet(key: string) {
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

function cacheSet(key: string, value: { svg: string } | { error: string }) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_MERMAID_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

/** Mermaid is large: it is imported the first time a diagram appears. */
function loadMermaid(): Promise<Mermaid> {
  loaded ??= import("mermaid").then((m) => {
    m.default.initialize({ startOnLoad: false, securityLevel: "strict", theme: "neutral" });
    return m.default;
  });
  return loaded;
}

function Diagram({ src }: { src: string }) {
  const [result, setResult] = useState(() => cacheGet(src));
  useEffect(() => {
    const cached = cacheGet(src);
    if (cached !== undefined) {
      setResult(cached);
      return;
    }
    let live = true;
    const id = `mm${++seq}`;
    loadMermaid()
      .then((m) => m.render(id, src))
      .then((r) => ({ svg: r.svg }))
      .catch((e: unknown) => {
        document.getElementById(`d${id}`)?.remove(); // mermaid leaves its error graphic in the body
        return { error: String(e instanceof Error ? e.message : e).split("\n")[0]! };
      })
      .then((r) => {
        cacheSet(src, r);
        if (live) setResult(r);
      });
    return () => {
      live = false;
    };
  }, [src]);

  if (result && "svg" in result) return <div className="mermaid-box" dangerouslySetInnerHTML={{ __html: result.svg }} />;
  return (
    <div className={result ? "mermaid-box failed" : "mermaid-box pending"}>
      <pre>
        <code>{src}</code>
      </pre>
      {result && "error" in result && <div className="mm-err">{result.error}</div>}
    </div>
  );
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => markdownBlocks(text, true, FEATURES.imagePreview), [text]);
  // SVG fences become ordinary <img> elements inside trusted, escaped HTML; delegation keeps the renderer one source.
  const openImage = (event: ReactMouseEvent<HTMLDivElement>) => {
    const image = (event.target as HTMLElement | null)?.closest?.("img.zoomable") as HTMLImageElement | null;
    if (!image) return;
    const box = image.closest(".md") ?? image.closest(".svg-box");
    const images = Array.from(box?.querySelectorAll<HTMLImageElement>("img.zoomable") ?? []);
    const index = images.indexOf(image);
    if (index < 0) return;
    event.preventDefault();
    openImagePreview(
      images.map((one) => ({ src: one.src, title: one.alt || undefined, mimeType: mimeFromDataUrl(one.src) })),
      index,
    );
  };
  return (
    <>
      {blocks.map((b, i) => (b.kind === "html" ? <div key={i} className="md" onClick={openImage} dangerouslySetInnerHTML={{ __html: b.html }} /> : <Diagram key={`${i}:${b.src}`} src={b.src} />))}
    </>
  );
});

export const UserMessageMarkdown = memo(function UserMessageMarkdown({ text }: { text: string }) {
  const html = useMemo(() => userMessageHtml(text), [text]);
  return html === undefined ? <>{text}</> : <div className="md user-md" dangerouslySetInnerHTML={{ __html: html }} />;
});
