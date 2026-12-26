import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parsePost } from "../src/content/frontmatter.ts";
import { createServer } from "vite";
import { getPostMarkdown } from "../src/richContent.ts";

test("rich content uses the Markdown content field as its only source", () => {
  assert.equal(getPostMarkdown({ content: "  # 正文\n" }), "# 正文");
  assert.equal(getPostMarkdown({ body: ["旧格式正文"] }), "");
  assert.equal(getPostMarkdown({}), "");
});

test("Mermaid labels retain formulas and mixed multiline text through the SVG sanitizer", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
  const originals = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement, CSSStyleSheet: dom.window.CSSStyleSheet,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  // JSDOM has no SVG layout; the contract here is formula output, not geometry.
  dom.window.SVGElement.prototype.getBBox = () => ({ x: 0, y: 0, width: 100, height: 40 });
  dom.window.SVGElement.prototype.getComputedTextLength = () => 100;
  const server = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" }, server: { middlewareMode: true, ws: false, watch: null },
  });
  let root;
  try {
    const { MermaidDiagram } = await server.ssrLoadModule("/src/components/ArticleBodyFeatures.tsx");
    root = createRoot(document.getElementById("root"));
    for (const source of [
      String.raw`flowchart LR
A["$$E=mc^2$$"] -->|"$$\sqrt{x}$$"| B["$$\begin{bmatrix}1 & 2 \\\\ 3 & 4\end{bmatrix}$$"]`,
      'sequenceDiagram\nparticipant A as $$\\alpha$$\nA->>A: $$E=mc^2$$',
      'flowchart LR\nA["$$E=mc^2$$"] --> B["第一行<br/>第二行"]\nB --> C["`**粗体**\n*斜体*`"]',
    ]) {
      await act(async () => root.render(createElement(MermaidDiagram, { key: source, source })));
      const deadline = Date.now() + 15000;
      while (!document.querySelector(".mermaid-diagram--ready, .mermaid-diagram--error") && Date.now() < deadline) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      }
      const diagram = document.querySelector(".mermaid-diagram--ready");
      assert.ok(diagram, document.getElementById("root").textContent);
      assert.ok(diagram.querySelector(".katex-html"), "formulas retain their typeset output");
      assert.equal(diagram.querySelector("math msup")?.textContent, "c2", "the exponent remains accessible MathML");
      assert.doesNotMatch(diagram.textContent, /\$\$/u, "formula delimiters are not visible labels");
      if (source.includes("第一行")) {
        const labels = [...diagram.querySelectorAll("foreignObject")];
        const multiline = labels.find((label) => label.textContent.includes("第一行"));
        assert.ok(multiline?.querySelector("p br"), "ordinary text retains its line break beside a formula");
        assert.equal(multiline.textContent, "第一行第二行");
        const markdown = labels.find((label) => label.textContent.includes("粗体"));
        assert.equal(markdown?.querySelector("p strong")?.textContent, "粗体", "Markdown retains bold emphasis");
        assert.equal(markdown?.querySelector("p em")?.textContent, "斜体", "Markdown retains italic emphasis");
        assert.ok(markdown.querySelector("br"), "Markdown retains its explicit line break");
      }
    }
    const plainSource = "flowchart LR\nA[开始] --> B[完成]";
    await act(async () => root.render(createElement(MermaidDiagram, { key: plainSource, source: plainSource })));
    const plainDeadline = Date.now() + 15000;
    while (!document.querySelector(".mermaid-diagram--ready, .mermaid-diagram--error") && Date.now() < plainDeadline) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
    const plainDiagram = document.querySelector(".mermaid-diagram--ready");
    assert.ok(plainDiagram, document.getElementById("root").textContent);
    assert.equal(plainDiagram.querySelectorAll("g.edgeLabel").length, 0, "empty edge labels are removed from plain flowcharts");
    assert.equal(plainDiagram.querySelector("g.node rect")?.getAttribute("rx"), "12");

    const { mermaidNeedsThemeRerender } = await server.ssrLoadModule("/src/components/ArticleBodyFeatures.tsx");
    assert.equal(mermaidNeedsThemeRerender("flowchart LR\nA-->B"), false);
    assert.equal(mermaidNeedsThemeRerender("%% comment\ngraph TB\nA-->B"), false);
    assert.equal(mermaidNeedsThemeRerender("sequenceDiagram\nA->>B: hi"), false);
    assert.equal(mermaidNeedsThemeRerender("pie\n\"A\": 10"), true);
    assert.equal(mermaidNeedsThemeRerender("gitGraph\ncommit"), true);

    const mermaidMod = (await import("mermaid")).default;
    const origRender = mermaidMod.render.bind(mermaidMod);
    let renderCalls = 0;
    mermaidMod.render = async (...args) => { renderCalls += 1; return origRender(...args); };
    try {
      const themedSource = String.raw`flowchart LR
A["` + "`**标题**\n描述`" + String.raw`"] -->|"$$\sqrt{x}$$"| B[终点]`;
      await act(async () => root.render(createElement(MermaidDiagram, { key: themedSource, source: themedSource })));
      const themedDeadline = Date.now() + 15000;
      while (!document.querySelector(".mermaid-diagram--ready, .mermaid-diagram--error") && Date.now() < themedDeadline) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      }
      assert.ok(document.querySelector(".mermaid-diagram--ready"), document.getElementById("root").textContent);
      assert.equal(document.querySelector(".fonscape-rich-label, .fonscape-katex-edge"), null, "Mermaid layout must not depend on post-render class tagging");
      const themedStyle = document.querySelector(".mermaid-diagram--ready svg style")?.textContent || "";
      assert.match(themedStyle, /\.node\.default \.label:not\(\[style\*="color"\]\) \.nodeLabel:has\(strong\)/u, "rich node labels must be styled at Mermaid measurement time");
      assert.match(themedStyle, /\.node\.default \.label:not\(\[style\*="color"\]\) \.nodeLabel strong/u, "bold headings inside rich node labels must be styled at Mermaid measurement time");
      assert.match(themedStyle, /\.edgeLabel:not\(:has\(\.katex\)\) \.labelBkg/u, "ordinary edge label pills must match at Mermaid measurement time");
      assert.match(themedStyle, /\.edgeLabel,\s*#[^\s]+\s+\.edgeLabel p,\s*#[^\s]+\s+\.labelBkg\s*\{\s*background-color:\s*transparent;\s*\}/u, "edgeLabel and edgeLabel p must override Mermaid's opaque #fffafd background inside #id scope");
      assert.match(themedStyle, /\.node \.katex path,\s*#[^\s]+\s+\.edgeLabel \.katex path\s*\{\s*fill:\s*currentColor;\s*stroke:\s*currentColor;\s*\}/iu, "KaTeX SVG paths must inherit currentColor inside #id scope");
      assert.match(themedStyle, /\.node\.default\s+\.label-container\s+path/u, "compound node shapes (such as stadium nodes) must inherit theme CSS variables inside #id scope");
      assert.equal(renderCalls, 1);
      await act(async () => {
        document.documentElement.dataset.theme = "dark";
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      assert.equal(renderCalls, 1, "flowchart must switch via CSS variables without re-rendering Mermaid");
      await act(async () => root.render(createElement("div", { key: "duplicate-themed" },
        createElement(MermaidDiagram, { key: "dup-1", source: themedSource }),
        createElement(MermaidDiagram, { key: "dup-2", source: themedSource }),
      )));
      const dupDeadline = Date.now() + 15000;
      while (
        document.querySelectorAll(".mermaid-diagram--ready").length < 2
        && !document.querySelector(".mermaid-diagram--error")
        && Date.now() < dupDeadline
      ) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      }
      assert.equal(document.querySelectorAll(".mermaid-diagram--ready").length, 2, document.getElementById("root").textContent);
      const duplicateSvgs = [...document.querySelectorAll(".mermaid-diagram--ready > svg")];
      assert.equal(duplicateSvgs.length, 2, "duplicate diagrams must render two root SVGs");
      assert.ok(duplicateSvgs[0].id && duplicateSvgs[1].id && duplicateSvgs[0].id !== duplicateSvgs[1].id, "duplicate diagrams must have distinct root SVG IDs");
      const markerIds = duplicateSvgs.map((svg) => [...svg.querySelectorAll("marker[id]")].map((node) => node.id));
      assert.ok(markerIds[0].length > 0 && markerIds[1].length > 0, "duplicate flowcharts must emit marker definitions");
      assert.deepEqual(markerIds[0].filter((id) => markerIds[1].includes(id)), [], "duplicate flowcharts must not share marker IDs");
      const svgIds = duplicateSvgs.map((svg) => new Set([svg.id, ...[...svg.querySelectorAll("[id]")].map((node) => node.id)]));
      for (const [index, svg] of duplicateSvgs.entries()) {
        const refs = [...svg.querySelectorAll("*")].flatMap((el) =>
          [...el.attributes].flatMap((attr) => [...attr.value.matchAll(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/gu)].map((match) => match[1])),
        );
        assert.ok(refs.length > 0, "duplicate flowcharts must retain internal url(#id) references");
        for (const ref of refs) {
          assert.ok(svgIds[index].has(ref), `url(#${ref}) must resolve inside its own SVG`);
          assert.equal(svgIds[1 - index].has(ref), false, `url(#${ref}) must not collide with sibling SVG`);
        }
      }
    } finally {
      mermaidMod.render = origRender;
    }
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("Mermaid SVG strips executable markup and disguised link protocols", async () => {
  const { JSDOM } = await import("jsdom");
  const { sanitizeMermaidSvg } = await import("../src/content/mermaidSvg.ts");
  const dom = new JSDOM("");
  const previous = globalThis.window;
  globalThis.window = dom.window;
  try {
    const svg = sanitizeMermaidSvg(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
      <script>alert(1)</script><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">
        <span ONCLICK="alert(1)">label</span><img src="x" ONERROR="alert(1)"/>
        <p ONCLICK="alert(1)"><strong ONMOUSEOVER="alert(1)">bold</strong><br ONCLICK="alert(1)"/><em ONCLICK="alert(1)">italic</em></p>
        <iframe src="javascript:alert(1)"></iframe><input autofocus=""/>
      </div></foreignObject>
      <rect ONLOAD="alert(1)"/><a href="java&#x9;script:alert(1)"><text>one</text></a>
      <a xlink:href="java&#xA;script:alert(1)"><text>two</text></a>
      <a href="data:text/html,test"><text>three</text></a>
      <a href="#node"><text>safe</text></a>
    </svg>`);
    const container = dom.window.document.createElement("div");
    container.innerHTML = svg;
    assert.equal(container.querySelector("script, iframe, img, input, [onclick], [onerror], [onmouseover]"), null);
    assert.equal(container.querySelector("rect").hasAttribute("onload"), false);
    const links = [...container.querySelectorAll("a")];
    assert.deepEqual(links.map((link) => link.getAttribute("href")), [null, null, null, "#node"]);
    assert.equal(links[1].getAttribute("xlink:href"), null);
    assert.equal(container.textContent.includes("safe"), true);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
    dom.window.close();
  }
});

test("Mermaid SVG retains diagram styling, geometry and safe references", async () => {
  const { JSDOM } = await import("jsdom");
  const { sanitizeMermaidSvg } = await import("../src/content/mermaidSvg.ts");
  const dom = new JSDOM("");
  const previous = globalThis.window;
  globalThis.window = dom.window;
  try {
    const svg = sanitizeMermaidSvg(`<svg xmlns="http://www.w3.org/2000/svg" class="flowchart" viewBox="0 0 320 180">
      <style>.node { fill: #ad467c; }</style><defs><marker id="arrow"><path d="M0 0L1 1"/></marker></defs>
      <g class="cluster cluster-wide"><rect x="10" y="10" width="240" height="120"/><g class="cluster-label" transform="translate(80, 20)"><foreignObject width="120" height="20"><div xmlns="http://www.w3.org/1999/xhtml">宽分组</div></foreignObject></g></g>
      <g class="cluster cluster-narrow"><rect x="10" y="140" width="120" height="40"/><g class="cluster-label" transform="translate(40, 144)"><foreignObject width="110" height="20"><div xmlns="http://www.w3.org/1999/xhtml">很长的窄分组标题</div></foreignObject></g></g>
      <g class="edgeLabel"><rect x="10" y="20" width="60" height="24"/><text>软链</text></g>
      <g class="edgeLabel empty-label"><g class="label"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml" class="labelBkg"><span class="edgeLabel"></span></div></foreignObject></g></g>
      <g class="node"><rect class="basic label-container" width="80" height="40"/><text>中文标签</text></g>
      <rect class="actor actor-top actor-default" rx="3" ry="3"/><rect class="actor actor-top actor-custom" rx="12" ry="12"/><path marker-end="url(#arrow)" d="M0 0L30 30"/>
    </svg>`);
    const container = dom.window.document.createElement("div");
    container.innerHTML = svg;
    const root = container.querySelector("svg");
    assert.equal(root.getAttribute("width"), "341");
    assert.equal(root.getAttribute("height"), "188");
    assert.equal(root.style.width, "341px");
    assert.equal(root.style.maxWidth, "none");
    assert.equal(root.style.height, "auto");
    assert.equal(root.querySelector("g.cluster-wide rect").getAttribute("rx"), "16");
    assert.equal(root.querySelector("g.cluster-wide rect").getAttribute("ry"), "16");
    assert.equal(root.querySelector("g.cluster-wide .cluster-label").getAttribute("transform"), "translate(30, 20)");
    assert.equal(root.querySelector("g.cluster-narrow rect").getAttribute("x"), "-13");
    assert.equal(root.querySelector("g.cluster-narrow rect").getAttribute("width"), "166");
    assert.equal(root.querySelector("g.cluster-narrow rect").getAttribute("y"), "134");
    assert.equal(root.querySelector("g.cluster-narrow rect").getAttribute("height"), "46");
    assert.equal(root.querySelector("g.cluster-narrow .cluster-label").getAttribute("transform"), "translate(15, 144)");
    assert.equal(root.querySelectorAll("g.edgeLabel").length, 1);
    assert.equal(root.querySelector("g.edgeLabel.empty-label"), null);
    const edgeRect = root.querySelector("g.edgeLabel rect");
    assert.equal(edgeRect.getAttribute("rx"), "10");
    assert.equal(edgeRect.getAttribute("ry"), "10");
    assert.equal(edgeRect.getAttribute("x"), "0");
    assert.equal(edgeRect.getAttribute("y"), "16");
    assert.equal(edgeRect.getAttribute("width"), "80");
    assert.equal(edgeRect.getAttribute("height"), "32");
    assert.equal(root.querySelector("g.node rect").getAttribute("rx"), "12");
    assert.equal(root.querySelector("g.node rect").getAttribute("ry"), "12");
    assert.equal(root.querySelector("rect.actor-default").getAttribute("rx"), "10");
    assert.equal(root.querySelector("rect.actor-custom").getAttribute("rx"), "12");
    assert.equal(root.querySelector("style").textContent, ".node { fill: #ad467c; }");
    assert.equal(root.querySelector("path[marker-end]").getAttribute("marker-end"), "url(#arrow)");
    assert.equal(root.querySelector("g.node text").textContent, "中文标签");
    for (const invalid of [undefined, 123, "<svg>", "<div/>", '<svg xmlns="http://www.w3.org/1999/xhtml"/>']) {
      assert.equal(sanitizeMermaidSvg(invalid), "");
    }
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
    dom.window.close();
  }
});

test("ZoomableImage reserves dimensions only for known local images and keeps lightbox on original src", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
  const originals = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const server = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" }, server: { middlewareMode: true, ws: false, watch: null },
  });
  let root;
  try {
    const { registerResponsiveImages } = await server.ssrLoadModule("/src/responsiveImages.ts");
    const { ZoomableImage } = await server.ssrLoadModule("/src/ZoomableImage.tsx");
    registerResponsiveImages({
      "/assets/reserved-demo.jpg": {
        width: 1200,
        height: 800,
        candidates: [
          { src: "/fonscape/generated-images/reserved-demo-w640.webp", width: 640 },
          { src: "/assets/reserved-demo.jpg", width: 1200 },
        ],
      },
    });
    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement("div", null,
      createElement(ZoomableImage, { src: "/assets/reserved-demo.jpg", alt: "local", triggerClassName: "article-inline-image" }),
      createElement(ZoomableImage, { src: "https://example.com/ext.jpg", alt: "remote", triggerClassName: "article-inline-image" }),
    )));
    const imgs = [...document.querySelectorAll("img")];
    assert.equal(imgs[0].getAttribute("width"), "1200");
    assert.equal(imgs[0].getAttribute("height"), "800");
    assert.equal(imgs[0].style.getPropertyValue("--image-width"), "1200px");
    assert.equal(imgs[0].style.getPropertyValue("--image-ratio"), "1.5");
    assert.equal(imgs[0].style.aspectRatio, "1200 / 800");
    assert.equal(imgs[0].getAttribute("loading"), "lazy");
    assert.equal(imgs[1].hasAttribute("width"), false);
    assert.equal(imgs[1].hasAttribute("height"), false);
    await act(async () => document.querySelector("button.zoomable-image-trigger").click());
    assert.equal(document.querySelector(".image-lightbox img").getAttribute("src"), "/assets/reserved-demo.jpg");
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("article heading scroller corrects layout shifts and stops on user scroll intent", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<!doctype html><div class="article-prose"><h2 id="end">End</h2></div>', { pretendToBeVisual: true });
  const originals = new Map();
  let resizeCallback = null;
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document,
    getComputedStyle: () => ({ scrollMarginTop: "90px" }),
    ResizeObserver: class { constructor(cb) { resizeCallback = cb; } observe() {} disconnect() {} },
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  let targetDocTop = 500;
  const scrollCalls = [];
  const heading = dom.window.document.getElementById("end");
  heading.scrollIntoView = () => { dom.window.scrollY = targetDocTop - 90; };
  heading.getBoundingClientRect = () => ({ top: targetDocTop - dom.window.scrollY });
  dom.window.scrollTo = ({ top, behavior }) => { scrollCalls.push({ top, behavior }); dom.window.scrollY = top; };
  dom.window.matchMedia = () => ({ matches: true });
  Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 800 });
  Object.defineProperty(dom.window.document.documentElement, "scrollHeight", { configurable: true, value: 5000 });
  dom.window.requestAnimationFrame = (cb) => { cb(); return 1; };
  dom.window.cancelAnimationFrame = () => {};
  try {
    const { createArticleHeadingScroller } = await import("../src/articleOutlineScroll.ts");
    const scroller = createArticleHeadingScroller();
    // Case 1: no shift -> zero corrective scrolls.
    scroller.scrollToHeading("end");
    assert.equal(scrollCalls.length, 0);
    scroller.cancel();
    // Case 2: layout shifts after jump -> adjusts once to keep heading at 90px.
    targetDocTop = 500;
    scroller.scrollToHeading("end");
    targetDocTop = 900;
    resizeCallback?.();
    assert.deepEqual(scrollCalls, [{ top: 810, behavior: "instant" }]);
    // Case 3: user wheel cancels any further correction.
    dom.window.dispatchEvent(new dom.window.Event("wheel"));
    targetDocTop = 1400;
    resizeCallback?.();
    assert.equal(scrollCalls.length, 1);
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});


test("nested article navigation targets body headings with optional automatic numbers", async () => {
  const { JSDOM } = await import("jsdom");
  const server = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" }, server: { middlewareMode: true, ws: false, watch: null },
  });
  try {
    const { RichArticleContent } = await server.ssrLoadModule("/src/RichArticleContent.tsx");
    const { ArticleOutlinePopover } = await server.ssrLoadModule("/src/components/Header.tsx");
    for (const numbered of [undefined, false, true]) {
      const post = parsePost("outline.md", `---
title: "目录示例"
category: "笔记"
date: "2026-10-11"
${numbered === undefined ? "" : `outlineNumbering: ${numbered}\n`}---
引言。

## 第一章
### 子节
#### 细节
## 第二章
### 子节
`);
      const activeItem = post.outline.find((item) => item.number === "1.1" || item.title === "子节");
      const dom = new JSDOM(renderToStaticMarkup(createElement("div", null,
        createElement(ArticleOutlinePopover, { items: post.outline, open: true, activeId: activeItem.id, onSelect() {} }),
        createElement(RichArticleContent, { post }),
      )));
      try {
        const document = dom.window.document;
        const headings = [...document.querySelectorAll(".article-prose :is(h2,h3,h4)")];
        assert.deepEqual(headings.map((heading) => heading.id), post.outline.filter((item) => !item.prologue).map((item) => item.id), "every nested heading has its navigation target");
        assert.equal(new Set(headings.map((heading) => heading.id)).size, headings.length, "repeated titles retain unique targets");
        assert.equal(document.querySelector('nav[aria-label="文章章节导览"] ol ol ol button b').textContent, "细节", "the navigation exposes nested lists");
        assert.equal(document.querySelector('button[aria-current="location"] b').textContent, "子节");
        assert.match(document.querySelector(".article-outline header small").textContent, /01 \/ 02/u, "the counter tracks chapters rather than nested rows");
        assert.equal(document.querySelectorAll(".article-section-number").length, numbered ? 5 : 0);
        const navNumbers = [...document.querySelectorAll(".article-outline nav button>span")].map((node) => node.textContent);
        assert.deepEqual(navNumbers, numbered ? ["00", "01", "1.1", "1.1.1", "02", "2.1"] : []);
      } finally {
        dom.window.close();
      }
    }
  } finally {
    await server.close();
  }
});
