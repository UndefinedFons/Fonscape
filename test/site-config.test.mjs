import assert from "node:assert/strict";
import test from "node:test";
import { resolveGlassBackground } from "../src/heroImages.ts";
import { isSiteRouteEnabled } from "../src/sectionAvailability.ts";
import { DEFAULT_POST_CATEGORIES, getNavItems, getPostCategories, normalizePostCategories } from "../src/siteConfig.ts";
import { formatCopyrightYears } from "../src/siteUtils.ts";

test("post categories normalize safely while preserving an explicit empty list", () => {
  assert.deepEqual(DEFAULT_POST_CATEGORIES, ["随笔", "评谈", "记录", "笔记", "指南"]);
  assert.deepEqual(normalizePostCategories(), [...DEFAULT_POST_CATEGORIES]);
  assert.deepEqual(getPostCategories({}), ["全部", ...DEFAULT_POST_CATEGORIES]);
  assert.deepEqual(getPostCategories({ postCategories: [] }), ["全部"]);
  assert.deepEqual(normalizePostCategories(["  书写  ", "书写", "全部", "", "  ", "影像", null, 42]), ["书写", "影像"]);
  assert.deepEqual(getPostCategories({ postCategories: ["自由分类"] }), ["全部", "自由分类"]);
});

test("poem and music navigation visibility is independently configurable", () => {
  const paths = (config) => getNavItems(config).map(([path]) => path);
  assert.deepEqual(paths({}), ["/", "/posts", "/friends", "/about"]);
  assert.deepEqual(paths({ showPoems: false, showMusic: false }), ["/", "/posts", "/friends", "/about"]);
  assert.deepEqual(paths({ showPoems: true, showMusic: false }), ["/", "/posts", "/poems", "/friends", "/about"]);
  assert.deepEqual(paths({ showPoems: false, showMusic: true }), ["/", "/posts", "/music", "/friends", "/about"]);
  assert.deepEqual(paths({ showPoems: true, showMusic: true }), ["/", "/posts", "/poems", "/music", "/friends", "/about"]);
});

test("glass backgrounds soften ordinary hero images without double-blurring prepared assets", () => {
  assert.deepEqual(resolveGlassBackground({ image: "/assets/plain.webp" }), {
    image: "/assets/plain.webp",
    lqip: "",
    needsSoftening: true,
  });
  assert.deepEqual(resolveGlassBackground({ image: "/assets/plain.webp", glassImage: "/assets/soft.webp" }), {
    image: "/assets/soft.webp",
    lqip: "",
    needsSoftening: false,
  });
});

test("copyright year grows from the current installation launch year", () => {
  const launchedAt = Date.UTC(2026, 7, 16);
  assert.equal(formatCopyrightYears(Date.UTC(2026, 7, 16), launchedAt), "2026");
  assert.equal(formatCopyrightYears(Date.UTC(2027, 7, 16), launchedAt), "2026-2027");
  assert.equal(formatCopyrightYears(Date.UTC(2028, 7, 16), launchedAt), "2026-2028");
});

test("community defaults to enabled and controls friends and setup routes together", () => {
  for (const config of [{}, { showCommunity: true }, { showCommunity: false }]) {
    const enabled = config.showCommunity !== false;
    assert.equal(getNavItems(config).some(([path]) => path === "/friends"), enabled);
    for (const path of ["/friends", "/friends/", "/friends?from=home", "/admin", "/admin/setup"]) {
      assert.equal(isSiteRouteEnabled(path, config), enabled, path);
    }
    assert.equal(isSiteRouteEnabled("/posts", config), true);
    assert.equal(isSiteRouteEnabled("/about", config), true);
    assert.equal(isSiteRouteEnabled("/poems", { ...config, showPoems: true }), true);
    assert.equal(isSiteRouteEnabled("/music", { ...config, showMusic: true }), true);
  }
});
