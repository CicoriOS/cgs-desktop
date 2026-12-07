import { expect, test } from "vitest";
import { markdownBlocks, userMessageHtml } from "./markdown-blocks";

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

test("links only allow http(s) and file", () => {
  expect(html("[x](javascript:alert(1)) [y](https://a.b/c)")).toBe('<p>[x](javascript:alert(1)) <a href="https://a.b/c" target="_blank" rel="noreferrer noopener">y</a></p>');
  expect(html("见 [host.ts](file:///mnt/a/host.ts#L17)。")).toBe('<p>见 <a href="file:///mnt/a/host.ts#L17" target="_blank" rel="noreferrer noopener">host.ts</a>。</p>');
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

test("inline math protects TeX punctuation and works inside emphasis and link labels", () => {
  const out = html(String.raw`**$x_i < y^2 * z$** and [\(b_i > a_i\)](https://example.test)`);
  expect(out.match(/class="katex"/g)).toHaveLength(2);
  expect(out).toContain('<strong><span class="inline-math">');
  expect(out).toContain('<annotation encoding="application/x-tex">x_i &lt; y^2 * z</annotation>');
  expect(out).toContain('href="https://example.test" target="_blank" rel="noreferrer noopener"><span class="inline-math">');
  expect(out).toContain('<annotation encoding="application/x-tex">b_i &gt; a_i</annotation>');
});

test("inline dollar math leaves currency, escaped dollars, code, URLs, and partial math alone", () => {
  const prose = "It costs $5 or $10. $ x$, $x $, $z$2, and $pending.";
  expect(html(prose)).toBe(`<p>${prose}</p>`);
  expect(html(String.raw`Price: \$20, expression: $x+1$, unfinished: \(y`)).toContain("Price: $20, expression: <span");
  expect(html(String.raw`Price: \$20, expression: $x+1$, unfinished: \(y`)).toContain(String.raw`unfinished: \(y</p>`);
  expect(html("`$x$` and `` `y` $z$ ``")).toBe("<p><code>$x$</code> and <code>`y` $z$</code></p>");
  expect(html("https://example.test/$x$")).toContain('href="https://example.test/$x$"');
});

test("all display math delimiters work with single and multiple lines", () => {
  for (const src of ["$$x_i$$", "$$\nx_i\n$$", "\\[x_i\\]", "\\[\nx_i\n\\]", "```math\nx_i\n```"]) {
    expect(html(src)).toContain('class="katex-display"');
    expect(html(src)).toContain('<annotation encoding="application/x-tex">x_i</annotation>');
  }
  expect(html("$$\n\\frac{a}{")).toBe("<p>$$<br>\\frac{a}{</p>");
  expect(html("$$\\frac{1}{$$")).toContain('class="katex-error"');
  expect(html("```math\nx_i")).toBe("<pre><code>x_i</code></pre>");
});

test("TeX does not enable links, image loads, or user-defined HTML attributes", () => {
  const out = html(String.raw`$\href{https://evil.test}{x}\includegraphics{https://evil.test/x}\htmlClass{injected}{y}$`);
  expect(out).not.toMatch(/<(?:a|img)(?:\s|>)/);
  expect(out).not.toContain('class="injected"');
});

test("Markdown backslash escapes and delimiter runs preserve literal punctuation and nested emphasis", () => {
  const escaped = "\\*x\\* \\_y\\_ \\$z\\\\ \\` literal";
  expect(html(escaped)).toBe("<p>*x* _y_ $z\\ ` literal</p>");
  expect(html("__bold__ _italic_ ***both*** **nested _text_** foo_bar_baz")).toBe(
    "<p><strong>bold</strong> <em>italic</em> <em><strong>both</strong></em> <strong>nested <em>text</em></strong> foo_bar_baz</p>",
  );
  expect(html("[`` `x` ``](https://example.test)")).toContain("<code>`x`</code></a>");
});

test("code fences match by marker and minimum length, ignore apparent link definitions, and highlight known languages", () => {
  const src = "[label][ref]\n\n````text\n```js\n[ref]: https://example.test\n~~~\n``` trailing\n`````\n\n~~~js extra\nconst x = '<tag>';\n~~~";
  const out = html(src);
  expect(out).toContain("<p>[label][ref]</p>");
  expect(out).toContain("<pre><code>```js\n[ref]: https://example.test\n~~~\n``` trailing</code></pre>");
  expect(out).toContain('<span class="hljs-keyword">const</span>');
  expect(out).toContain("&lt;tag&gt;");
});

test("quotes and lists can contain each other and fenced code", () => {
  const out = html("> - a\n>   > quote\n>   > > deeper\n>   > > 2. item\n>   > >    ~~~\n>   > >    <literal>\n>   > >    ~~~");
  expect(out).toBe("<blockquote><ul><li>a<blockquote><p>quote</p><blockquote><p>deeper</p><ol start=\"2\"><li>item<pre><code>&lt;literal&gt;</code></pre></li></ol></blockquote></blockquote></li></ul></blockquote>");
});

test("user messages keep non-fence prose literal and treat every complete fence as safe code", () => {
  const src = "**literal** <img src=x onerror=alert(1)> https://example.test\n\n````\n```\n<literal>\n````\n~~~math\nx_i\n~~~\n~~~mermaid\ngraph LR\n~~~\n~~~svg\n<svg/>\n~~~";
  const out = userMessageHtml(src)!;
  expect(out).toContain("**literal** &lt;img src=x onerror=alert(1)&gt; https://example.test");
  expect(out).toContain("<pre><code>```\n&lt;literal&gt;</code></pre>");
  expect(out).toContain("<pre><code>x_i</code></pre>");
  expect(out).toContain("<pre><code>graph LR</code></pre>");
  expect(out).not.toMatch(/<(?:img|a|strong|svg)(?:\s|>)/);
  expect(userMessageHtml("```js\nunclosed")).toBeUndefined();
  expect(userMessageHtml("plain **prose**")).toBeUndefined();
});
