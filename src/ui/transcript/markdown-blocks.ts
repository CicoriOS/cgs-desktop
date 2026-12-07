// Model Markdown never passes raw HTML through. Only the renderers for code, math, and diagrams produce markup.
import katex from "katex";
import { closesFence, readFence } from "./fences";
import { highlightHtml } from "./tools/highlight";

export type MdBlock = { kind: "html"; html: string } | { kind: "mermaid"; src: string };

interface RefDef {
  href: string;
  title?: string;
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ESC[c]!);

const LIST = /^(\s*)([-*+]|(\d+)[.)])\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const REF_DEF = /^\s{0,3}\[([^\]\n]+)\]:\s*(?:<(https?:\/\/[^\s<>]+)>|(https?:\/\/\S+))(?:\s+(?:"([^"\n]*)"|'([^'\n]*)'|\(([^)\n]*)\)))?\s*$/;
const SAFE_URL = /^(?:https?|file):\/\//i;
// Bare GFM autolinks stop before whitespace, quotes, angle brackets and CJK/fullwidth punctuation.
const BARE_URL = /(?<![A-Za-z0-9_])https?:\/\/[^\u0000\s<>"'\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u2018-\u201f]+/g;
const INLINE_MARKER = /\\[\\*_`$~]|\\\(|\$/;
const INLINE_OR_LINK = new RegExp(`${INLINE_MARKER.source}|\\[|<|${BARE_URL.source}`);
const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
const normRef = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

function renderLink(href: string, labelHtml: string, title?: string): string {
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
  return `<a href="${escapeHtml(href)}"${titleAttr} target="_blank" rel="noreferrer noopener">${labelHtml}</a>`;
}

function trimBareUrl(raw: string): [url: string, tail: string] {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (".,;:!?".includes(ch)) {
      end--;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const open = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      let opens = 0;
      let closes = 0;
      for (let i = 0; i < end; i++) {
        if (raw[i] === open) opens++;
        else if (raw[i] === ch) closes++;
      }
      if (closes > opens) {
        end--;
        continue;
      }
    }
    break;
  }
  return [raw.slice(0, end), raw.slice(end)];
}

/** Pair delimiter runs before escaping text, so nested spans work and `word_parts` stays literal. */
function formatEmphasis(src: string): string {
  interface Opener {
    marker: string;
    count: number;
    mayClose: boolean;
    part: number;
    tags: string;
    length: number;
  }
  const parts: string[] = [];
  const openers: Opener[] = [];
  const punctuation = /[\p{P}\p{S}]/u;
  let from = 0;
  for (const match of src.matchAll(/\*+|_+|~{2,}/g)) {
    const index = match.index!;
    const run = match[0];
    const marker = run[0]!;
    if (marker === "~" && run.length !== 2) continue;
    const before = src[index - 1];
    const after = src[index + run.length];
    const spaceBefore = before === undefined || /\s/.test(before);
    const spaceAfter = after === undefined || /\s/.test(after);
    const punctBefore = before !== undefined && punctuation.test(before);
    const punctAfter = after !== undefined && punctuation.test(after);
    const left = !spaceAfter && (!punctAfter || spaceBefore || punctBefore);
    const right = !spaceBefore && (!punctBefore || spaceAfter || punctAfter);
    const mayOpen = left && (marker !== "_" || !right || punctBefore);
    const mayClose = right && (marker !== "_" || !left || punctAfter);
    parts.push(escapeHtml(src.slice(from, index)));
    from = index + run.length;
    let count = run.length;
    let closingTags = "";
    if (mayClose) {
      for (let j = openers.length - 1; j >= 0 && count > 0; j--) {
        const open = openers[j]!;
        if (open.marker !== marker) continue;
        // A run that can either open or close may not split a three-marker combination across runs.
        if (marker !== "~" && (open.mayClose || mayOpen) && (open.length + run.length) % 3 === 0 && (open.length % 3 !== 0 || run.length % 3 !== 0)) continue;
        while (open.count && count) {
          const used = Math.min(open.count, count) >= 2 ? 2 : 1;
          const tag = marker === "~" ? "del" : used === 2 ? "strong" : "em";
          open.count -= used;
          count -= used;
          open.tags = `<${tag}>${open.tags}`;
          closingTags += `</${tag}>`;
        }
        parts[open.part] = marker.repeat(open.count) + open.tags;
        openers.length = j + Number(open.count > 0);
      }
    }
    parts.push(closingTags);
    if (mayOpen && count > 0) openers.push({ marker, count, mayClose, part: parts.length, tags: "", length: run.length });
    parts.push(marker.repeat(count));
  }
  parts.push(escapeHtml(src.slice(from)));
  return parts.join("");
}

/** Parses `[label](dest)` or `[label][ref]` starting at `start` (`src[start] === "["`). */
function parseBracketLink(src: string, start: number, refs: ReadonlyMap<string, RefDef>): { end: number; label: string; href: string; title?: string } | undefined {
  let depth = 0;
  let close = -1;
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      i++;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return undefined;
  const label = src.slice(start + 1, close);
  if (!label || label.includes("\n")) return undefined;
  const after = close + 1;

  // Inline link: [label](url "optional title") or [label](<url>)
  if (src[after] === "(") {
    let i = after + 1;
    while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
    let href = "";
    if (src[i] === "<") {
      const gt = src.indexOf(">", i + 1);
      if (gt < 0) return undefined;
      href = src.slice(i + 1, gt);
      i = gt + 1;
    } else {
      const destStart = i;
      let parens = 0;
      while (i < src.length) {
        const ch = src[i]!;
        if (ch === "\\" && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (ch === " " || ch === "\t" || ch === "\n") break;
        if (ch === "(") parens++;
        else if (ch === ")") {
          if (parens === 0) break;
          parens--;
        }
        i++;
      }
      href = src.slice(destStart, i);
    }
    while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
    let title: string | undefined;
    if (i < src.length && (src[i] === '"' || src[i] === "'")) {
      const quote = src[i]!;
      const endQuote = src.indexOf(quote, i + 1);
      if (endQuote < 0) return undefined;
      title = src.slice(i + 1, endQuote);
      i = endQuote + 1;
      while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
    }
    if (src[i] !== ")" || !SAFE_URL.test(href)) return undefined;
    return { end: i + 1, label, href, title };
  }

  // Reference link: [label][ref], [label][], or shortcut [label]
  if (src[after] === "[") {
    const refEnd = src.indexOf("]", after + 1);
    if (refEnd > after) {
      const key = normRef(src.slice(after + 1, refEnd) || label);
      const def = refs.get(key);
      if (def) return { end: refEnd + 1, label, href: def.href, title: def.title };
    }
  } else if (refs.size > 0) {
    const def = refs.get(normRef(label));
    if (def) return { end: after, label, href: def.href, title: def.title };
  }
  return undefined;
}

function escapedAt(src: string, index: number): boolean {
  let i = index;
  while (i > 0 && src[i - 1] === "\\") i--;
  return (index - i) % 2 === 1;
}

function renderMath(tex: string, displayMode: boolean): string {
  // Untrusted TeX must not open links, include external images, or generate arbitrary HTML attributes.
  const html = katex.renderToString(tex, { displayMode, throwOnError: false, strict: "ignore", trust: false, maxSize: 100 });
  return displayMode ? html : `<span class="inline-math">${html}</span>`;
}

type Protect = (html: string, text: string) => string;

function protectCode(src: string, protect: Protect): string {
  const runs = /`+/g;
  const unclosed = new Set<number>();
  let from = 0;
  let out = "";
  for (let open = runs.exec(src); open; open = runs.exec(src)) {
    const start = open.index + Number(escapedAt(src, open.index));
    const after = runs.lastIndex;
    const length = after - start;
    if (!length || unclosed.has(length)) continue;
    let close: RegExpExecArray | null;
    do {
      close = runs.exec(src);
    } while (close && close[0].length !== length);
    if (!close) {
      unclosed.add(length);
      runs.lastIndex = after;
      continue;
    }
    let body = src.slice(after, close.index).replace(/\n/g, " ");
    if (body.startsWith(" ") && body.endsWith(" ") && /[^ ]/.test(body)) body = body.slice(1, -1);
    out += src.slice(from, start) + protect(`<code>${escapeHtml(body)}</code>`, src.slice(start, runs.lastIndex));
    from = runs.lastIndex;
  }
  return out + src.slice(from);
}

function inlineMathEnd(src: string, from: number, dollar: boolean): number {
  if (dollar && (!src[from] || /[\s$]/.test(src[from]!) || src[from - 2] === "$")) return -1;
  for (let i = from; i < src.length; i++) {
    const char = src[i];
    if (char === "\n" || char === "\u0000") break; // math cannot consume an already-protected code span
    if (char === "\\") {
      const next = src[i + 1];
      if (!dollar && next === ")") return i;
      if (!dollar && next === "(") break;
      if (next === "\\" || (dollar && next === "$")) i++;
    } else if (dollar && char === "$") {
      // Do not skip a non-matching dollar and consume a later, unrelated formula.
      return i > from && !/[\s$]/.test(src[i - 1]!) && !/[\d$]/.test(src[i + 1] ?? "") ? i : -1;
    }
  }
  return -1;
}

function inline(src: string, refs: ReadonlyMap<string, RefDef>): string {
  const tokens: { html: string; text: string }[] = [];
  // Generated tokens are unforgeable by the source and only expand in text context, never into attributes.
  const protect: Protect = (html, text) => `\u0000${tokens.push({ html, text }) - 1}\u0000`;
  const restore = (s: string, field: "html" | "text") => s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => tokens[Number(i)]![field]);
  const format = (source: string, allowLinks: boolean): string => {
    const scanner = new RegExp(allowLinks ? INLINE_OR_LINK : INLINE_MARKER, "g");
    let out = "";
    let from = 0;
    for (let match = scanner.exec(source); match; match = scanner.exec(source)) {
      const token = match[0];
      const start = match.index;
      let fragment: string;
      if (token === "$" || token === "\\(") {
        const end = inlineMathEnd(source, scanner.lastIndex, token === "$");
        if (end < 0) continue;
        const tex = source.slice(scanner.lastIndex, end);
        if (!tex.trim()) continue;
        scanner.lastIndex = end + token.length;
        fragment = renderMath(tex, false);
      } else if (token[0] === "\\") {
        fragment = escapeHtml(token[1]!);
      } else if (token === "[") {
        const parsed = parseBracketLink(source, start, refs);
        if (!parsed) continue;
        const href = restore(parsed.href, "text");
        const title = parsed.title === undefined ? undefined : restore(parsed.title, "text");
        fragment = renderLink(href, format(parsed.label, false), title);
        scanner.lastIndex = parsed.end;
      } else if (token === "<") {
        const gt = source.indexOf(">", scanner.lastIndex);
        if (gt < 0) continue;
        const candidate = restore(source.slice(scanner.lastIndex, gt), "text");
        if (!SAFE_URL.test(candidate) || /[\s<>]/.test(candidate)) continue;
        fragment = renderLink(candidate, escapeHtml(candidate));
        scanner.lastIndex = gt + 1;
      } else {
        const [url, tail] = trimBareUrl(token);
        if (url.length <= "https://".length) continue;
        fragment = renderLink(url, escapeHtml(url));
        scanner.lastIndex -= tail.length;
      }
      out += source.slice(from, start) + protect(fragment, source.slice(start, scanner.lastIndex));
      from = scanner.lastIndex;
    }
    return restore(formatEmphasis(out + source.slice(from)).replace(/\n/g, "<br>"), "html");
  };
  return format(protectCode(src.replace(/\u0000/g, ""), protect), true);
}

const MATH_OPEN = /^ {0,3}(\$\$(?!\$)|\\\[)/;

function mathBlock(lines: string[], start: number): { tex: string; next: number } | undefined {
  const open = MATH_OPEN.exec(lines[start]!);
  if (!open) return undefined;
  const close = open[1] === "$$" ? "$$" : "\\]";
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!.trimEnd();
    if (i > start) {
      if (readFence(line)) break;
      const nextOpen = MATH_OPEN.exec(line);
      if (nextOpen && (close !== "$$" || line.trim() !== "$$")) break;
    }
    const end = line.length - close.length;
    if (end < (i === start ? open[0].length : 0) || !line.endsWith(close) || escapedAt(line, end)) continue;
    if (close === "$$" && line[end - 1] === "$") continue;
    const tex = i === start
      ? line.slice(open[0].length, end)
      : [lines[start]!.slice(open[0].length), ...lines.slice(start + 1, i), line.slice(0, end)].join("\n");
    return { tex: tex.trim(), next: i + 1 };
  }
  return undefined;
}

function blockStart(lines: string[], i: number): boolean {
  const l = lines[i]!;
  return !!readFence(l) || HEADING.test(l) || QUOTE.test(l) || MATH_OPEN.test(l) || LIST.test(l) || RULE.test(l)
    || (l.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!));
}

function fenceEnd(lines: string[], start: number, fence: NonNullable<ReturnType<typeof readFence>>): number {
  let end = start + 1;
  while (end < lines.length && !closesFence(lines[end]!, fence)) end++;
  return end;
}

function fenceBody(lines: string[], start: number, end: number, indent: number): string {
  const body = lines.slice(start + 1, end);
  if (indent) {
    for (let i = 0; i < body.length; i++) {
      const line = body[i]!;
      let skip = 0;
      while (skip < indent && line[skip] === " ") skip++;
      body[i] = line.slice(skip);
    }
  }
  return body.join("\n");
}

function codeHtml(body: string, language: string): string {
  return `<pre><code>${highlightHtml(body, language) ?? escapeHtml(body)}</code></pre>`;
}

/** Keep all user prose literal. Only complete fences are rendered, always as code (even SVG, Mermaid or math). */
export function userMessageHtml(src: string): string | undefined {
  if (!src.includes("```") && !src.includes("~~~")) return undefined;
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let out = "";
  let from = 0;
  for (let i = 0; i < lines.length; i++) {
    const fence = readFence(lines[i]!);
    if (!fence) continue;
    const end = fenceEnd(lines, i, fence);
    if (end === lines.length) break;
    out += escapeHtml(lines.slice(from, i).join("\n")) + codeHtml(fenceBody(lines, i, end, fence.indent), fence.language);
    from = end + 1;
    i = end;
  }
  return from ? out + escapeHtml(lines.slice(from).join("\n")) : undefined;
}

function indentOf(line: string): number {
  return /^[ \t]*/.exec(line)![0].length;
}

/** Ends a list item at the next peer, outer block, or blank line not followed by indented content. */
function listItemEnd(lines: string[], start: number, base: number): number {
  let i = start + 1;
  for (; i < lines.length; i++) {
    if (!lines[i]!.trim()) {
      let next = i + 1;
      while (next < lines.length && !lines[next]!.trim()) next++;
      if (next >= lines.length || indentOf(lines[next]!) <= base) break;
      i = next;
    } else if (indentOf(lines[i]!) <= base) break;
  }
  return i;
}

function nestedHtml(lines: string[], allowImagePreview: boolean, refs: ReadonlyMap<string, RefDef>): string {
  const [block] = renderBlocks(lines, false, allowImagePreview, refs);
  return block?.kind === "html" ? block.html : "";
}

function list(lines: string[], start: number, refs: ReadonlyMap<string, RefDef>, allowImagePreview: boolean): [string, number] {
  const first = LIST.exec(lines[start]!)!;
  const base = first[1]!.length;
  const ordered = first[3] !== undefined;
  const startNum = ordered ? Number(first[3]) : 1;
  const tag = ordered ? "ol" : "ul";
  const startAttr = ordered && startNum !== 1 ? ` start="${startNum}"` : "";
  let out = `<${tag}${startAttr}>`;
  let i = start;
  while (i < lines.length) {
    const line = lines[i]!;
    const m = LIST.exec(line);
    if (!m || m[1]!.length !== base || (m[3] !== undefined) !== ordered || RULE.test(line)) break;
    const task = /^\[([ xX])\]\s+(.*)$/.exec(m[4]!);
    const bodyFirst = task?.[2] ?? m[4]!;
    const end = listItemEnd(lines, i, base);
    let body: string;
    if (end === i + 1 && !blockStart([bodyFirst], 0)) {
      body = inline(bodyFirst, refs);
    } else {
      const contentIndent = line.length - m[4]!.length;
      const children = [bodyFirst];
      for (let j = i + 1; j < end; j++) {
        const child = lines[j]!;
        children.push(child.slice(Math.min(indentOf(child), contentIndent)));
      }
      body = nestedHtml(children, allowImagePreview, refs).replace(/^<p>([\s\S]*?)<\/p>/, "$1");
    }
    out += task
      ? `<li class="task"><input type="checkbox" disabled${task[1] === " " ? "" : " checked"}> ${body}</li>`
      : `<li>${body}</li>`;
    i = end;
    // Keep loose lists together across blank lines.
    while (i < lines.length && !lines[i]!.trim()) i++;
  }
  return [`${out}</${tag}>`, i];
}

function table(lines: string[], start: number, refs: ReadonlyMap<string, RefDef>): [string, number] {
  const align = cells(lines[start + 1]!).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
  const cell = (tag: string, c: string, k: number) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ""}>${inline(c, refs)}</${tag}>`;
  const head = cells(lines[start]!).map((c, k) => cell("th", c, k)).join("");
  const rows: string[] = [];
  let i = start + 2;
  for (; i < lines.length && lines[i]!.trim() && lines[i]!.includes("|"); i++) rows.push(`<tr>${cells(lines[i]!).map((c, k) => cell("td", c, k)).join("")}</tr>`);
  return [`<div class="tbl"><table><thead><tr>${head}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`, i];
}

/** Definitions are extracted here, but literal blocks and nested containers are kept intact. */
function collectRefs(rawLines: string[], inheritedRefs?: ReadonlyMap<string, RefDef>): { lines: string[]; refs: ReadonlyMap<string, RefDef> } {
  const refs = new Map<string, RefDef>();
  const lines: string[] = [];
  for (let i = 0; i < rawLines.length; ) {
    const line = rawLines[i]!;
    const fence = readFence(line);
    const math = !fence && mathBlock(rawLines, i);
    const item = !fence && !math && !RULE.test(line) && LIST.exec(line);
    const keep = fence ? fenceEnd(rawLines, i, fence) + 1 : math ? math.next : item ? listItemEnd(rawLines, i, item[1]!.length) : 0;
    if (keep) {
      for (; i < keep && i < rawLines.length; i++) lines.push(rawLines[i]!);
      continue;
    }
    const m = REF_DEF.exec(line);
    if (m) {
      const key = normRef(m[1]!);
      // Drop the inline renderer's private marker from source-derived attribute values as well.
      const href = (m[2] ?? m[3]!).replaceAll("\u0000", "");
      const title = (m[4] ?? m[5] ?? m[6])?.replaceAll("\u0000", "");
      if (key && !refs.has(key)) refs.set(key, { href, ...(title ? { title } : {}) });
    } else lines.push(line);
    i++;
  }
  return { lines, refs: inheritedRefs ? (refs.size ? new Map([...inheritedRefs, ...refs]) : inheritedRefs) : refs };
}

/** Converts markdown to blocks; consecutive HTML is merged so the page renders one chunk per run of ordinary text. */
export function markdownBlocks(src: string, allowDiagrams = true, allowImagePreview = true, inheritedRefs?: ReadonlyMap<string, RefDef>): MdBlock[] {
  return renderBlocks(src.replace(/\r\n?/g, "\n").split("\n"), allowDiagrams, allowImagePreview, inheritedRefs);
}

function renderBlocks(rawLines: string[], allowDiagrams: boolean, allowImagePreview: boolean, inheritedRefs?: ReadonlyMap<string, RefDef>): MdBlock[] {
  const out: MdBlock[] = [];
  const html = (h: string) => {
    const last = out.at(-1);
    if (last?.kind === "html") last.html += h;
    else out.push({ kind: "html", html: h });
  };
  const { lines, refs } = collectRefs(rawLines, inheritedRefs);
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const fence = readFence(line);
    const math = !fence && mathBlock(lines, i);
    const head = HEADING.exec(line);
    if (fence) {
      const end = fenceEnd(lines, i, fence);
      const closed = end < lines.length; // special blocks stay code until the closing delimiter arrives
      const body = fenceBody(lines, i, end, fence.indent);
      const lang = fence.language;
      i = end + 1;
      if (closed && allowDiagrams && lang === "mermaid") out.push({ kind: "mermaid", src: body });
      else if (closed && lang === "svg") html(`<div class="svg-box"><img${allowImagePreview ? ' class="zoomable"' : ""} alt="svg" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(body.toWellFormed())}"></div>`);
      else if (closed && lang === "math") html(renderMath(body.trim(), true));
      else html(codeHtml(body, lang));
    } else if (math) {
      html(renderMath(math.tex, true));
      i = math.next;
    } else if (head) {
      html(`<h${head[1]!.length}>${inline(head[2]!, refs)}</h${head[1]!.length}>`);
      i++;
    } else if (RULE.test(line)) {
      html("<hr>");
      i++;
    } else if (QUOTE.test(line)) {
      const q: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]!); i++) q.push(lines[i]!.replace(QUOTE, ""));
      html(`<blockquote>${nestedHtml(q, allowImagePreview, refs)}</blockquote>`);
    } else if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!)) {
      const [h, next] = table(lines, i, refs);
      html(h);
      i = next;
    } else if (LIST.test(line)) {
      const [h, next] = list(lines, i, refs, allowImagePreview);
      html(h);
      i = next;
    } else if (!line.trim()) {
      i++;
    } else {
      const para: string[] = [];
      for (; i < lines.length && lines[i]!.trim() && (!para.length || !blockStart(lines, i)); i++) para.push(lines[i]!);
      html(`<p>${inline(para.join("\n"), refs)}</p>`);
    }
  }
  return out;
}
