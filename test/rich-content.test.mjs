import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parsePost } from "../src/content/frontmatter.ts";
import { sanitizeMermaidSvg } from "../src/content/mermaidSvg.ts";
import { createTestViteServer, installJsdom } from "./helpers/vite-dom.mjs";

let server;

test.before(async () => {
  server = await createTestViteServer();
});

test.after(async () => {
  await server?.close();
});

test("Markdown rendering strips unsafe markup while keeping safe links, alerts, and tables", async () => {
  const { RichArticleContent } = await server.ssrLoadModule("/src/RichArticleContent.tsx");
  const post = parsePost("xss.md", `---
title: "安全示例"
category: "记录"
date: "2026-10-11"
---
<script>alert(1)</script>
[危险](javascript:alert(1)) [安全](https://example.com)

> [!WARNING]
> 注意内容

| 列 | 值 |
| --- | --- |
| A | 1 |
`);
  const { dom, restore } = installJsdom(renderToStaticMarkup(createElement(RichArticleContent, { post })));
  try {
    const doc = dom.window.document;
    assert.equal(doc.querySelector("script"), null);
    const links = [...doc.querySelectorAll("a")];
    assert.equal(links.some((link) => (link.getAttribute("href") || "").toLowerCase().startsWith("javascript:")), false);
    assert.ok(links.some((link) => link.getAttribute("href") === "https://example.com"));
    assert.ok(doc.querySelector('blockquote[aria-label="警告"]'));
    assert.ok(doc.querySelector("table td"));
  } finally {
    restore();
  }
});

test("Mermaid SVG sanitizer strips executable markup and disguised protocols while preserving safe styles", () => {
  const { dom, restore } = installJsdom("");
  try {
    const dirty = sanitizeMermaidSvg(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 960 420">
      <script>alert(1)</script><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">
        <span ONCLICK="alert(1)">label</span><img src="x" ONERROR="alert(1)"/>
        <iframe src="javascript:alert(1)"></iframe><input autofocus=""/>
      </div></foreignObject>
      <style>.node { fill: #ad467c; }</style>
      <defs><marker id="arrow"><path d="M0 0L1 1"/></marker></defs>
      <g class="edgeLabel"><text>软链</text></g>
      <g class="edgeLabel empty-label"><g class="label"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml" class="labelBkg"><span class="edgeLabel"></span></div></foreignObject></g></g>
      <rect ONLOAD="alert(1)" marker-end="url(#arrow)"/>
      <a href="java&#x9;script:alert(1)"><text>one</text></a>
      <a xlink:href="java&#xA;script:alert(1)"><text>two</text></a>
      <a href="data:text/html,test"><text>three</text></a>
      <a href="#node"><text>safe</text></a>
    </svg>`);
    const container = dom.window.document.createElement("div");
    container.innerHTML = dirty;
    const svgStyle = container.querySelector("svg").getAttribute("style") || "";
    assert.match(svgStyle, /max-width:\s*100%/u);
    assert.doesNotMatch(svgStyle, /max-width:\s*none/u);
    assert.equal(container.querySelector("script, iframe, img, input, [onclick], [onerror]"), null);
    assert.equal(container.querySelector("rect").hasAttribute("onload"), false);
    assert.deepEqual([...container.querySelectorAll("a")].map((link) => link.getAttribute("href")), [null, null, null, "#node"]);
    assert.equal(container.querySelectorAll("a")[1].getAttribute("xlink:href"), null);
    assert.equal(container.querySelector("style").textContent, ".node { fill: #ad467c; }");
    assert.equal(container.querySelector("rect[marker-end]").getAttribute("marker-end"), "url(#arrow)");
    assert.equal(container.querySelectorAll("g.edgeLabel").length, 1);
    for (const invalid of [undefined, 123, "<svg>", "<div/>", '<svg xmlns="http://www.w3.org/1999/xhtml"/>']) {
      assert.equal(sanitizeMermaidSvg(invalid), "");
    }
  } finally {
    restore();
  }
});

test("KaTeX renders accessible inline and display math formulas", async () => {
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { RichArticleContent } = await server.ssrLoadModule("/src/RichArticleContent.tsx");
  const post = parsePost("math.md", `---
title: "公式"
category: "记录"
date: "2026-10-11"
---
行内 $E=mc^2$。

$$
a^2 + b^2 = c^2
$$
`);
  const { dom, restore } = installJsdom('<div id="root"></div>', { pretendToBeVisual: true });
  let root;
  try {
    root = createRoot(dom.window.document.getElementById("root"));
    await act(async () => root.render(createElement(RichArticleContent, { post })));
    for (let i = 0; i < 100 && !dom.window.document.querySelector(".katex-html"); i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
    const doc = dom.window.document;
    assert.ok(doc.querySelector(".katex-html"));
    assert.ok(doc.querySelector("math msup"));
    assert.doesNotMatch(doc.body.textContent, /\$\$/u);
  } finally {
    if (root) await act(async () => root.unmount());
    restore();
  }
});
