import { expect, test } from "vitest";
import { markdownBlocks } from "./markdown-blocks";

const html = (src: string) => markdownBlocks(src).map((b) => (b.kind === "html" ? b.html : `[mermaid:${b.src}]`)).join("");

test("raw html in model output is escaped, never passed through", () => {
  expect(html("<img src=x onerror=alert(1)> **bold**")).toBe("<p>&lt;img src=x onerror=alert(1)&gt; <strong>bold</strong></p>");
});

test("tables keep alignment and escape cells", () => {
  const out = html("| a | b |\n|:--|--:|\n| <1> | 2 |");
  expect(out).toContain('<th>a</th><th style="text-align:right">b</th>');
  expect(out).toContain("&lt;1&gt;");
});

test("nested and task lists", () => {
  const out = html("- a\n  - b\n- [x] done\n- [ ] todo");
  expect(out).toContain("<ul><li>a<ul><li>b</li></ul></li>");
  expect(out).toContain('<li class="task"><input type="checkbox" disabled checked> done</li>');
  expect(out).toContain('<input type="checkbox" disabled> todo');
});

test("a mermaid fence becomes its own block once closed; a streaming one stays code", () => {
  expect(markdownBlocks("前\n```mermaid\nflowchart LR\nA-->B\n```\n后").map((b) => b.kind)).toEqual(["html", "mermaid", "html"]);
  expect(markdownBlocks("```mermaid\nflowchart LR").map((b) => b.kind)).toEqual(["html"]);
});

test("links only allow http(s)", () => {
  expect(html("[x](javascript:alert(1)) [y](https://a.b/c)")).toBe('<p>[x](javascript:alert(1)) <a href="https://a.b/c" target="_blank" rel="noreferrer noopener">y</a></p>');
});

test("svg fences gain the preview hook only where the desktop preview exists", () => {
  const svg = "```svg\n<svg xmlns='http://www.w3.org/2000/svg'/>\n```";
  expect(markdownBlocks(svg).map((b) => (b.kind === "html" ? b.html : "")).join("")).toContain('class="zoomable"');
  expect(markdownBlocks(svg, true, false).map((b) => (b.kind === "html" ? b.html : "")).join("")).not.toContain("zoomable");
});

test("bare URLs, angle autolinks, balanced parens, titles, and reference links all render safely", () => {
  const bare = html("见 https://www.reuters.com/world/a/ ；https://www.semafor.com/article/x。");
  expect(bare).toContain('<a href="https://www.reuters.com/world/a/" target="_blank" rel="noreferrer noopener">https://www.reuters.com/world/a/</a> ；<a href="https://www.semafor.com/article/x" target="_blank" rel="noreferrer noopener">https://www.semafor.com/article/x</a>。');

  const wiki = html("参考 (https://en.wikipedia.org/wiki/Rust_(programming_language)) 与 <https://npr.org/a> 和 `https://not-a-link.test`");
  expect(wiki).toContain('(<a href="https://en.wikipedia.org/wiki/Rust_(programming_language)" target="_blank" rel="noreferrer noopener">https://en.wikipedia.org/wiki/Rust_(programming_language)</a>)');
  expect(wiki).toContain('<a href="https://npr.org/a" target="_blank" rel="noreferrer noopener">https://npr.org/a</a>');
  expect(wiki).toContain("<code>https://not-a-link.test</code>");

  const inlineComplex = html('[**Rust** [2026]](https://en.wikipedia.org/wiki/Rust_(programming_language) "Wiki") [tilde](https://example.com/~a~b*c*) [angle](<https://a.b/x(y)>)');
  expect(inlineComplex).toContain('<a href="https://en.wikipedia.org/wiki/Rust_(programming_language)" title="Wiki" target="_blank" rel="noreferrer noopener"><strong>Rust</strong> [2026]</a>');
  expect(inlineComplex).toContain('<a href="https://example.com/~a~b*c*" target="_blank" rel="noreferrer noopener">tilde</a>');
  expect(inlineComplex).toContain('<a href="https://a.b/x(y)" target="_blank" rel="noreferrer noopener">angle</a>');

  const ref = html("来源：[Reuters][r1] 与 [NPR]。\n\n[r1]: https://reuters.com/1 \"News\"\n[npr]: https://npr.org/2");
  expect(ref).toContain('<a href="https://reuters.com/1" title="News" target="_blank" rel="noreferrer noopener">Reuters</a>');
  expect(ref).toContain('<a href="https://npr.org/2" target="_blank" rel="noreferrer noopener">NPR</a>');
  expect(ref).not.toContain("[r1]:");

  expect(html("<javascript:alert(1)> [x][bad]\n\n[bad]: javascript:alert(1)")).not.toContain("<a ");
});

test("ordered lists keep indented URL continuations, loose spacing, and non-1 start numbers", () => {
  const out = html("1. 第一条\n   https://a.example/1\n\n2. 第二条\n   https://a.example/2\n\n**分段**\n\n4. 第四条");
  expect(out).toContain('<ol><li>第一条<br><a href="https://a.example/1" target="_blank" rel="noreferrer noopener">https://a.example/1</a></li><li>第二条<br><a href="https://a.example/2" target="_blank" rel="noreferrer noopener">https://a.example/2</a></li></ol>');
  expect(out).toContain('<ol start="4"><li>第四条</li></ol>');
});
