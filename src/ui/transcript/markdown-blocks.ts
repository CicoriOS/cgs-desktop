// Safe markdown for model output: no raw HTML ever reaches the page (everything is escaped first).
// Supports headings, paragraphs, emphasis, inline/reference/angle/bare links, nested and task lists, tables, quotes, rules, code, and ```svg / ```mermaid fences.

export type MdBlock = { kind: "html"; html: string } | { kind: "mermaid"; src: string };

interface RefDef {
  href: string;
  title?: string;
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ESC[c]!);

const LIST = /^(\s*)([-*+]|(\d+)[.)])\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const REF_DEF = /^\s{0,3}\[([^\]\n]+)\]:\s*(?:<(https?:\/\/[^\s<>]+)>|(https?:\/\/\S+))(?:\s+(?:"([^"\n]*)"|'([^'\n]*)'|\(([^)\n]*)\)))?\s*$/;
const SAFE_URL = /^https?:\/\//i;
// Bare GFM autolinks stop before whitespace, quotes, angle brackets and CJK/fullwidth punctuation.
const BARE_URL = /(?<![A-Za-z0-9_])https?:\/\/[^\s<>"'\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u2018-\u201f]+/g;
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

function formatEmphasis(escaped: string): string {
  return escaped
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
    .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, "$1<em>$2</em>");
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

function inline(src: string, refs: ReadonlyMap<string, RefDef>): string {
  const codes: string[] = [];
  const links: string[] = [];
  const clean = src.replace(/[\u0000\u0001]/g, "");
  // 1. Extract code spans first so URLs inside backticks stay literal code.
  const withCode = clean.replace(/`([^`\n]+)`/g, (_, c: string) => `\u0000${codes.push(escapeHtml(c)) - 1}\u0000`);

  // 2. Extract Markdown links ([label](url) / [label][ref]) and <https://...> autolinks before emphasis can touch URLs.
  let out = "";
  for (let i = 0; i < withCode.length; ) {
    if (withCode[i] === "[") {
      const parsed = parseBracketLink(withCode, i, refs);
      if (parsed) {
        const labelHtml = formatEmphasis(escapeHtml(parsed.label));
        out += `\u0001${links.push(renderLink(parsed.href, labelHtml, parsed.title)) - 1}\u0001`;
        i = parsed.end;
        continue;
      }
    } else if (withCode[i] === "<") {
      const gt = withCode.indexOf(">", i + 1);
      if (gt > i + 1) {
        const candidate = withCode.slice(i + 1, gt);
        if (SAFE_URL.test(candidate) && !/[\s<>]/.test(candidate)) {
          out += `\u0001${links.push(renderLink(candidate, escapeHtml(candidate))) - 1}\u0001`;
          i = gt + 1;
          continue;
        }
      }
    }
    out += withCode[i]!;
    i++;
  }

  // 3. Autolink bare http(s) URLs in remaining text before emphasis so `_`/`*`/`~` inside URLs stay intact.
  const withBare = out.replace(BARE_URL, (match) => {
    const [url, tail] = trimBareUrl(match);
    if (url.length <= "https://".length) return match;
    return `\u0001${links.push(renderLink(url, escapeHtml(url))) - 1}\u0001${tail}`;
  });

  // 4. Escape remaining plain text, apply emphasis, then restore links and code spans.
  return formatEmphasis(escapeHtml(withBare))
    .replace(/\u0001(\d+)\u0001/g, (_, i: string) => links[Number(i)]!)
    .replace(/\u0000(\d+)\u0000/g, (_, i: string) => `<code>${codes[Number(i)]}</code>`);
}

function blockStart(lines: string[], i: number): boolean {
  const l = lines[i]!;
  return /^(```|#{1,6}\s|>)/.test(l) || LIST.test(l) || RULE.test(l) || (l.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!));
}

function list(lines: string[], start: number, refs: ReadonlyMap<string, RefDef>): [string, number] {
  const first = LIST.exec(lines[start]!)!;
  const base = first[1]!.length;
  const ordered = first[3] !== undefined;
  const startNum = ordered ? Number(first[3]) : 1;
  const items: string[] = [];
  let i = start;
  while (i < lines.length) {
    if (!lines[i]!.trim()) {
      // Keep a loose list (blank line between items of the same kind/indent) in one <ol>/<ul>.
      let peek = i + 1;
      while (peek < lines.length && !lines[peek]!.trim()) peek++;
      const next = peek < lines.length ? LIST.exec(lines[peek]!) : null;
      if (next && next[1]!.length === base && (next[3] !== undefined) === ordered) {
        i = peek;
        continue;
      }
      break;
    }
    const m = LIST.exec(lines[i]!);
    if (!m) {
      // Indented continuation line (e.g. a URL on the next line under a numbered item).
      const indent = /^(\s+)/.exec(lines[i]!)?.[1]?.length ?? 0;
      if (indent > base && items.length > 0 && !blockStart(lines, i)) {
        items[items.length - 1] += `<br>${inline(lines[i]!.trim(), refs)}`;
        i++;
        continue;
      }
      break;
    }
    if (m[1]!.length < base) break;
    if (m[1]!.length > base) {
      const [html, next] = list(lines, i, refs);
      items[items.length - 1] += html;
      i = next;
      continue;
    }
    if ((m[3] !== undefined) !== ordered) break;
    const task = /^\[([ xX])\]\s+(.*)$/.exec(m[4]!);
    items.push(task ? `<input type="checkbox" disabled${task[1] === " " ? "" : " checked"}> ${inline(task[2]!, refs)}` : inline(m[4]!, refs));
    i++;
  }
  const tag = ordered ? "ol" : "ul";
  const startAttr = ordered && startNum !== 1 ? ` start="${startNum}"` : "";
  return [`<${tag}${startAttr}>${items.map((x) => `<li${x.startsWith("<input") ? ' class="task"' : ""}>${x}</li>`).join("")}</${tag}>`, i];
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

/** Extracts reference link definitions outside fenced code blocks. */
function collectRefs(rawLines: string[]): { lines: string[]; refs: Map<string, RefDef> } {
  const refs = new Map<string, RefDef>();
  const lines: string[] = [];
  let inFence = false;
  for (const line of rawLines) {
    if (/^```/.test(line)) {
      inFence = !inFence;
      lines.push(line);
      continue;
    }
    if (!inFence) {
      const m = REF_DEF.exec(line);
      if (m) {
        const key = normRef(m[1]!);
        const href = m[2] ?? m[3]!;
        const title = m[4] ?? m[5] ?? m[6];
        if (key && !refs.has(key)) refs.set(key, { href, ...(title ? { title } : {}) });
        continue;
      }
    }
    lines.push(line);
  }
  return { lines, refs };
}
/** Converts markdown to blocks; consecutive HTML is merged so the page renders one chunk per run of ordinary text. */
export function markdownBlocks(src: string, allowDiagrams = true, allowImagePreview = true, inheritedRefs?: ReadonlyMap<string, RefDef>): MdBlock[] {
  const out: MdBlock[] = [];
  const html = (h: string) => {
    const last = out.at(-1);
    if (last?.kind === "html") last.html += h;
    else out.push({ kind: "html", html: h });
  };
  const collected = collectRefs(src.replace(/\r/g, "").split("\n"));
  const lines = collected.lines;
  const refs = inheritedRefs ? new Map([...inheritedRefs, ...collected.refs]) : collected.refs;
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const fence = /^```(\S*)/.exec(line);
    const head = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (fence) {
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i]!.startsWith("```"); i++) code.push(lines[i]!);
      const closed = i < lines.length; // a fence still streaming stays plain code
      i++;
      const body = code.join("\n");
      const lang = fence[1]!.toLowerCase();
      if (closed && allowDiagrams && lang === "mermaid") out.push({ kind: "mermaid", src: body });
      else if (closed && lang === "svg") html(`<div class="svg-box"><img${allowImagePreview ? ' class="zoomable"' : ""} alt="svg" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(body)}"></div>`);
      else html(`<pre><code>${escapeHtml(body)}</code></pre>`);
    } else if (head) {
      html(`<h${head[1]!.length}>${inline(head[2]!, refs)}</h${head[1]!.length}>`);
      i++;
    } else if (RULE.test(line)) {
      html("<hr>");
      i++;
    } else if (line.startsWith(">")) {
      const q: string[] = [];
      for (; i < lines.length && lines[i]!.startsWith(">"); i++) q.push(lines[i]!.replace(/^>\s?/, ""));
      html(`<blockquote>${markdownBlocks(q.join("\n"), false, allowImagePreview, refs).map((b) => (b.kind === "html" ? b.html : "")).join("")}</blockquote>`);
    } else if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!)) {
      const [h, next] = table(lines, i, refs);
      html(h);
      i = next;
    } else if (LIST.test(line)) {
      const [h, next] = list(lines, i, refs);
      html(h);
      i = next;
    } else if (!line.trim()) {
      i++;
    } else {
      const para: string[] = [];
      for (; i < lines.length && lines[i]!.trim() && (!para.length || !blockStart(lines, i)); i++) para.push(inline(lines[i]!, refs));
      html(`<p>${para.join("<br>")}</p>`);
    }
  }
  return out;
}
