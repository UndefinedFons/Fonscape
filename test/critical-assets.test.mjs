import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { applySiteMetadata, buildRoutePreloadConfig, extractRoutePreloadConfig, heroPreloadPlugin, localizeGoogleFontStylesheet } from "../vite.config.mjs";
import { coalesceVariableFontBlocks } from "../scripts/generate-font-css.ts";

test("homepage embeds critical local fonts without requesting the remote or full catalog", async () => {
  const index = await readFile("index.html", "utf8");
  const criticalFontCss = await readFile("public/fonscape/google-fonts.css", "utf8");
  const document = new JSDOM(localizeGoogleFontStylesheet(index)).window.document;

  const inlineStyles = document.querySelectorAll("style[data-fonscape-critical-fonts]");
  assert.equal(inlineStyles.length, 1);
  assert.equal(inlineStyles[0].textContent, criticalFontCss);
  assert.equal(document.querySelector('link[href*="fonts.googleapis.com"]'), null);
  assert.equal(document.querySelector('link[href*="google-fonts-full.css"]'), null);
});

test("site metadata is escaped and applied as document values", async () => {
  const description = 'A $& $1 <small> site "description"';
  const html = await readFile("index.html", "utf8");
  const document = new JSDOM(applySiteMetadata(html, {
    language: "en",
    title: "Notes $& $1 & ideas",
    description,
  })).window.document;

  assert.equal(document.documentElement.lang, "en");
  assert.equal(document.title, "Notes $& $1 & ideas");
  assert.equal(document.querySelector('meta[name="description"]').content, description);
  assert.equal(document.querySelector("small"), null, "metadata stays text instead of becoming markup");
});

test("variable font blocks coalesce identical URLs while static weights remain separate", () => {
  const blocks = [
    "@font-face {\n  font-family: 'Noto Sans SC';\n  font-style: normal;\n  font-weight: 400;\n  font-display: swap;\n  src: url(https://fonts.gstatic.com/noto.woff2) format('woff2');\n  unicode-range: U+0020-007E;\n}",
    "@font-face {\n  font-family: 'Noto Sans SC';\n  font-style: normal;\n  font-weight: 500;\n  font-display: swap;\n  src: url(https://fonts.gstatic.com/noto.woff2) format('woff2');\n  unicode-range: U+0020-007E;\n}",
    "@font-face {\n  font-family: 'Noto Sans SC';\n  font-style: normal;\n  font-weight: 600;\n  font-display: swap;\n  src: url(https://fonts.gstatic.com/noto.woff2) format('woff2');\n  unicode-range: U+0020-007E;\n}",
    "@font-face {\n  font-family: 'Zen Maru Gothic';\n  font-style: normal;\n  font-weight: 400;\n  font-display: swap;\n  src: url(https://fonts.gstatic.com/zen-400.woff2) format('woff2');\n  unicode-range: U+0020-007E;\n}",
    "@font-face {\n  font-family: 'Zen Maru Gothic';\n  font-style: normal;\n  font-weight: 700;\n  font-display: swap;\n  src: url(https://fonts.gstatic.com/zen-700.woff2) format('woff2');\n  unicode-range: U+0020-007E;\n}",
  ];
  const merged = coalesceVariableFontBlocks(blocks);
  assert.equal(merged.length, 3);
  assert.match(merged[0], /font-weight:400 600;/u);
  assert.match(merged[1], /font-weight:400;/u);
  assert.match(merged[2], /font-weight:700;/u);
});

test("heroPreloadPlugin emits route-aware preload script without static home hero links", async () => {
  const index = await readFile("index.html", "utf8");
  const config = {
    language: "zh-CN",
    title: "Test",
    description: "Desc",
    showPoems: false,
    showMusic: false,
    showCommunity: true,
    heroes: {
      home: { image: "/assets/home.webp" },
      posts: { image: "/assets/posts.webp" },
      friends: { image: "/assets/friends.webp" },
      about: { image: "/assets/about.webp" },
    },
  };
  const transformed = heroPreloadPlugin(config).transformIndexHtml(index);
  assert.equal(/<link\b[^>]*\brel="preload"[^>]*\bas="image"/iu.test(transformed), false);
  const preloadConfig = extractRoutePreloadConfig(transformed);
  assert.deepEqual(preloadConfig.routes.posts, [
    { href: "/assets/posts.webp", media: "(max-width: 760px)" },
    { href: "/assets/posts.webp", media: "(min-width: 761px)" },
  ]);
  assert.equal(Object.hasOwn(buildRoutePreloadConfig(config, "").routes, "poems"), false);
});
