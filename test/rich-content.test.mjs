import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parsePost } from "../src/content/frontmatter.ts";
import { createTestViteServer, installJsdom, waitFor } from "./helpers/vite-dom.mjs";

let server;

test.before(async () => {
  server = await createTestViteServer();
});

test.after(async () => {
  await server?.close();
});

test("Mermaid renders accessible math, multiline Markdown, and isolates duplicate diagram IDs", async () => {
  const { dom, restore } = installJsdom('<div id="root"></div>', { pretendToBeVisual: true }, {});
  const restoreExtras = (() => {
    const saved = new Map();
    for (const [key, value] of Object.entries({
      SVGElement: dom.window.SVGElement,
      CSSStyleSheet: dom.window.CSSStyleSheet,
      MutationObserver: dom.window.MutationObserver,
      getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    })) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    return () => {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    };
  })();
  // JSDOM has no SVG layout; this test verifies sanitized content and ID isolation.
  dom.window.SVGElement.prototype.getBBox = () => ({ x: 0, y: 0, width: 100, height: 40 });
  dom.window.SVGElement.prototype.getComputedTextLength = () => 100;
  let root;
  try {
    const { MermaidDiagram } = await server.ssrLoadModule("/src/components/ArticleBodyFeatures.tsx");
    const source = [
      "flowchart LR",
      'A["$$E=mc^2$$"] -->|"第一行<br/>第二行"| B["`**粗体**\n*斜体*`"]',
    ].join("\n");
    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement("div", null,
      createElement(MermaidDiagram, { key: "dup-1", source }),
      createElement(MermaidDiagram, { key: "dup-2", source }),
    )));
    await waitFor(() => {
      if (document.querySelector(".mermaid-diagram--error")) throw new Error(document.getElementById("root").textContent);
      assert.equal(document.querySelectorAll(".mermaid-diagram--ready").length, 2);
    }, 15000);

    const diagrams = [...document.querySelectorAll(".mermaid-diagram--ready")];
    assert.ok(diagrams[0].querySelector(".katex-html"));
    assert.equal(diagrams[0].querySelector("math msup")?.textContent, "c2");
    assert.doesNotMatch(diagrams[0].textContent, /\$\$/u);
    assert.ok(diagrams[0].querySelector("foreignObject p br"));
    assert.equal(diagrams[0].querySelector("foreignObject p strong")?.textContent, "粗体");
    assert.equal(diagrams[0].querySelector("foreignObject p em")?.textContent, "斜体");

    const svgs = diagrams.map((node) => node.querySelector(":scope > svg"));
    assert.ok(svgs[0]?.id && svgs[1]?.id && svgs[0].id !== svgs[1].id, "duplicate diagrams must have distinct root SVG IDs");
    const idSets = svgs.map((svg) => new Set([svg.id, ...[...svg.querySelectorAll("[id]")].map((node) => node.id)]));
    for (const [index, svg] of svgs.entries()) {
      const refs = [...svg.querySelectorAll("*")].flatMap((el) =>
        [...el.attributes].flatMap((attr) => [...attr.value.matchAll(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/gu)].map((match) => match[1])),
      );
      assert.ok(refs.length > 0, "duplicate flowcharts must retain internal url(#id) references");
      for (const ref of refs) {
        assert.ok(idSets[index].has(ref), `url(#${ref}) must resolve inside its own SVG`);
        assert.equal(idSets[1 - index].has(ref), false, `url(#${ref}) must not collide with sibling SVG`);
      }
    }
  } finally {
    if (root) await act(async () => root.unmount());
    restoreExtras();
    restore();
  }
});

test("Mermaid SVG sanitizer strips executable markup and disguised link protocols", async () => {
  const { dom, restore } = installJsdom("");
  const { sanitizeMermaidSvg } = await import("../src/content/mermaidSvg.ts");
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
    assert.ok(container.textContent.includes("safe"));
  } finally {
    restore();
  }
});

test("Mermaid SVG sanitizer preserves safe styles, removes empty edge labels, and rejects non-SVG input", async () => {
  const { dom, restore } = installJsdom("");
  const { sanitizeMermaidSvg } = await import("../src/content/mermaidSvg.ts");
  try {
    const svg = sanitizeMermaidSvg(`<svg xmlns="http://www.w3.org/2000/svg" class="flowchart" viewBox="0 0 320 180">
      <style>.node { fill: #ad467c; }</style><defs><marker id="arrow"><path d="M0 0L1 1"/></marker></defs>
      <g class="edgeLabel"><rect x="10" y="20" width="60" height="24"/><text>软链</text></g>
      <g class="edgeLabel empty-label"><g class="label"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml" class="labelBkg"><span class="edgeLabel"></span></div></foreignObject></g></g>
      <g class="node"><rect class="basic label-container" width="80" height="40"/><text>中文标签</text></g>
      <path marker-end="url(#arrow)" d="M0 0L30 30"/>
    </svg>`);
    const container = dom.window.document.createElement("div");
    container.innerHTML = svg;
    assert.equal(container.querySelectorAll("g.edgeLabel").length, 1);
    assert.equal(container.querySelector("g.edgeLabel.empty-label"), null);
    assert.equal(container.querySelector("style").textContent, ".node { fill: #ad467c; }");
    assert.equal(container.querySelector("path[marker-end]").getAttribute("marker-end"), "url(#arrow)");
    assert.equal(container.querySelector("g.node text").textContent, "中文标签");
    for (const invalid of [undefined, 123, "<svg>", "<div/>", '<svg xmlns="http://www.w3.org/1999/xhtml"/>']) {
      assert.equal(sanitizeMermaidSvg(invalid), "");
    }
  } finally {
    restore();
  }
});

test("ZoomableImage reserves dimensions only for known local images and keeps lightbox on original src", async () => {
  const { restore } = installJsdom('<div id="root"></div>', { pretendToBeVisual: true });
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
    assert.equal(imgs[0].style.aspectRatio, "1200 / 800");
    assert.equal(imgs[1].hasAttribute("width"), false);
    assert.equal(imgs[1].hasAttribute("height"), false);
    await act(async () => document.querySelector("button.zoomable-image-trigger").click());
    assert.equal(document.querySelector(".image-lightbox img").getAttribute("src"), "/assets/reserved-demo.jpg");
  } finally {
    if (root) await act(async () => root.unmount());
    restore();
  }
});

test("article heading scroller corrects layout shifts and stops on user scroll intent", async () => {
  let resizeCallback = null;
  const { dom, restore } = installJsdom('<div class="article-prose"><h2 id="end">End</h2></div>', { pretendToBeVisual: true }, {
    ResizeObserver: class { constructor(cb) { resizeCallback = cb; } observe() {} disconnect() {} },
  });
  const savedStyle = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
  Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, writable: true, value: () => ({ scrollMarginTop: "90px" }) });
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
    scroller.scrollToHeading("end");
    assert.equal(scrollCalls.length, 0);
    scroller.cancel();

    targetDocTop = 500;
    scroller.scrollToHeading("end");
    targetDocTop = 900;
    resizeCallback?.();
    assert.deepEqual(scrollCalls, [{ top: 810, behavior: "instant" }]);

    dom.window.dispatchEvent(new dom.window.Event("wheel"));
    targetDocTop = 1400;
    resizeCallback?.();
    assert.equal(scrollCalls.length, 1);
  } finally {
    if (savedStyle) Object.defineProperty(globalThis, "getComputedStyle", savedStyle);
    else delete globalThis.getComputedStyle;
    restore();
  }
});

test("nested article navigation targets body headings with optional automatic numbers", async () => {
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
    const { dom, restore } = installJsdom(renderToStaticMarkup(createElement("div", null,
      createElement(ArticleOutlinePopover, { items: post.outline, open: true, activeId: activeItem.id, onSelect() {} }),
      createElement(RichArticleContent, { post }),
    )));
    try {
      const headings = [...dom.window.document.querySelectorAll(".article-prose :is(h2,h3,h4)")];
      assert.deepEqual(headings.map((heading) => heading.id), post.outline.filter((item) => !item.prologue).map((item) => item.id));
      assert.equal(new Set(headings.map((heading) => heading.id)).size, headings.length);
      assert.equal(dom.window.document.querySelector('nav[aria-label="文章章节导览"] ol ol ol button b').textContent, "细节");
      assert.equal(dom.window.document.querySelector('button[aria-current="location"] b').textContent, "子节");
      assert.match(dom.window.document.querySelector(".article-outline header small").textContent, /01 \/ 02/u);
      assert.equal(dom.window.document.querySelectorAll(".article-section-number").length, numbered ? 5 : 0);
      const navNumbers = [...dom.window.document.querySelectorAll(".article-outline nav button>span")].map((node) => node.textContent);
      assert.deepEqual(navNumbers, numbered ? ["00", "01", "1.1", "1.1.1", "02", "2.1"] : []);
    } finally {
      restore();
    }
  }
});
