import assert from "node:assert/strict";
import test from "node:test";
import { resolveGlassBackground } from "../src/heroImages.ts";
import { isSiteRouteEnabled } from "../src/sectionAvailability.ts";
import { DEFAULT_POST_CATEGORIES, getNavItems, getPostCategories, normalizePostCategories } from "../src/siteConfig.ts";
import { formatCopyrightYears } from "../src/siteUtils.ts";

test("categories, navigation visibility, and community route gating honor configuration", () => {
  assert.deepEqual(DEFAULT_POST_CATEGORIES, ["随笔", "评谈", "记录", "笔记", "指南"]);
  assert.deepEqual(getPostCategories({ postCategories: [] }), ["全部"]);
  assert.deepEqual(normalizePostCategories(["  书写  ", "书写", "全部", "", "影像", null]), ["书写", "影像"]);
  assert.deepEqual(getNavItems({}).map(([p]) => p), ["/", "/posts", "/friends", "/about"]);
  assert.deepEqual(getNavItems({ showPoems: true, showMusic: true, showCommunity: false }).map(([p]) => p), ["/", "/posts", "/poems", "/music", "/about"]);
  assert.equal(isSiteRouteEnabled("/friends", { showCommunity: false }), false);
  assert.equal(isSiteRouteEnabled("/admin/setup", { showCommunity: false }), false);
  assert.equal(isSiteRouteEnabled("/posts", { showCommunity: false }), true);
});

test("glass background softening and copyright year range stay deterministic", () => {
  assert.deepEqual(resolveGlassBackground({ image: "/assets/plain.webp" }), { image: "/assets/plain.webp", lqip: "", needsSoftening: true });
  assert.deepEqual(resolveGlassBackground({ image: "/assets/plain.webp", glassImage: "/assets/soft.webp" }), { image: "/assets/soft.webp", lqip: "", needsSoftening: false });
  const launchedAt = Date.UTC(2026, 7, 16);
  assert.equal(formatCopyrightYears(Date.UTC(2026, 7, 16), launchedAt), "2026");
  assert.equal(formatCopyrightYears(Date.UTC(2028, 7, 16), launchedAt), "2026-2028");
});
