import assert from "node:assert/strict";
import test from "node:test";
import {
  getDetailFallbackRoute,
  composeDocumentTitle,
  getRouteDocumentTitle,
  getScrollBehavior,
} from "../src/navigation.ts";
import { FULL_PAGINATION_THRESHOLD, getVisiblePaginationPages } from "../src/pagination.ts";
import {
  getEnabledCollectionTypes,
  getSectionAvailability,
  isSiteRouteEnabled,
  normalizeRouteLocation,
} from "../src/sectionAvailability.ts";
import { contentRoute, legacyHashRoute, parseMusicContentKey } from "../src/routes.ts";
import {
  consumeDetailSource,
  consumeKnownPopNavigation,
  consumeNavigationType,
  getDetailReturnRoute,
  go,
  markPopNavigation,
  markPushNavigation,
  rememberDetailSource,
  readNavigationType,
  returnFromDetail,
} from "../src/routeState.ts";

function createBrowser(initial = "/") {
  const origin = "https://example.com";
  const entries = [{ state: null, url: new URL(initial, origin) }];
  let index = 0;
  const location = {};
  const syncLocation = (value) => {
    const url = new URL(value, origin);
    Object.assign(location, { href: url.href, origin: url.origin, pathname: url.pathname, search: url.search, hash: url.hash });
  };
  syncLocation(entries[0].url.href);
  return {
    scrollY: 240,
    location,
    history: {
      get state() { return entries[index].state; },
      replaceState(state, _title, url) {
        entries[index].state = state;
        if (url !== undefined) syncLocation(url);
      },
      pushState(state, _title, url) {
        const next = new URL(url, origin);
        entries.splice(index + 1);
        entries.push({ state, url: next });
        index += 1;
        syncLocation(next.href);
      },
    },
    dispatchEvent() {},
  };
}

test("section availability, legacy hashes, and nested music keys drive route entry points", () => {
  assert.deepEqual(getSectionAvailability({}), { poems: false, music: false });
  assert.deepEqual(getSectionAvailability({ showPoems: true, showMusic: false }), { poems: true, music: false });
  assert.deepEqual(getEnabledCollectionTypes({ showPoems: true, showMusic: true }), ["post", "poem", "music"]);
  assert.equal(isSiteRouteEnabled("/poem/quiet", { showPoems: false }), false);
  assert.equal(isSiteRouteEnabled("/music?section=albums", { showMusic: true }), true);
  assert.equal(normalizeRouteLocation("#/posts?tag=reading"), "/posts?tag=reading");
  assert.equal(legacyHashRoute("#/posts?tag=reading"), "/posts?tag=reading");
  assert.equal(legacyHashRoute("#comments"), null);
  assert.deepEqual(parseMusicContentKey("albums/indigo/night-fishing"), { section: "albums", slug: "indigo/night-fishing" });
  assert.equal(contentRoute("music", { section: "albums", slug: "indigo/night-fishing" }), "/music/albums/indigo/night-fishing");
});

test("detail fallbacks, titles, scroll behavior, and pagination thresholds stay consistent", () => {
  assert.equal(getDetailFallbackRoute("/post/a-note"), "/posts");
  assert.equal(getDetailFallbackRoute("/poem/a-poem"), "/poems");
  assert.equal(getDetailFallbackRoute("/music/albums/a-name"), "/music?section=albums");
  assert.equal(getDetailFallbackRoute("/music/playlists/a-list"), "/music?section=playlists");
  assert.equal(getDetailFallbackRoute("/music/songs/a-song"), "/music");
  assert.equal(getRouteDocumentTitle("/", "风栖"), "风栖");
  assert.equal(getRouteDocumentTitle("/friends", "风栖"), "友链 · 风栖");
  assert.equal(getRouteDocumentTitle("/post/a-note", "风栖"), "文章 · 风栖");
  assert.equal(composeDocumentTitle("一篇文章", "风栖"), "一篇文章 · 风栖");
  assert.equal(getScrollBehavior(true), "auto");
  assert.equal(getScrollBehavior(false), "smooth");
  assert.equal(FULL_PAGINATION_THRESHOLD, 5);
  assert.deepEqual(getVisiblePaginationPages(3, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(getVisiblePaginationPages(2, 6), [1, 2, 3, 6]);
  assert.deepEqual(getVisiblePaginationPages(5, 10), [1, 4, 5, 6, 10]);
  assert.deepEqual(getVisiblePaginationPages(9, 10), [1, 8, 9, 10]);
});

test("remembered detail sources preserve filters while direct opens fall back", () => {
  const previousWindow = globalThis.window;
  const browser = createBrowser("/");
  globalThis.window = browser;
  try {
    rememberDetailSource("/post/source-note", "/posts?tag=reading");
    assert.equal(getDetailReturnRoute("/post/source-note"), "/posts?tag=reading");
    assert.equal(consumeDetailSource("/post/source-note"), true);
    assert.equal(returnFromDetail("/post/source-note"), "/posts?tag=reading");
    assert.equal(browser.location.pathname, "/posts");
    assert.equal(browser.location.search, "?tag=reading");
    assert.equal(consumeDetailSource("/post/direct-note"), false);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("history navigation tracks push/restore markers and clears stale detail sources", () => {
  markPushNavigation();
  assert.equal(readNavigationType(), "push");
  assert.equal(consumeNavigationType(), "push");
  markPopNavigation({ state: null });
  assert.equal(readNavigationType(), "pop");

  const previousWindow = globalThis.window;
  const browser = createBrowser("/posts?tag=reading");
  browser.scrollY = 100;
  globalThis.window = browser;
  try {
    go("/post/restore-note", { restoreScroll: true, trackSource: false });
    assert.equal(readNavigationType(), "restore");
    assert.equal(consumeNavigationType(), "restore");
    assert.equal(browser.location.pathname, "/post/restore-note");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }

  rememberDetailSource("/post/revisited", "/posts?tag=reading");
  consumeDetailSource("/post/revisited");
  markPopNavigation({ state: { fonscapeRouteEntry: "older-entry" } });
  assert.equal(consumeNavigationType(), "pop");
  markPopNavigation(/** @type {PopStateEvent} */ ({ state: null }));
  const navigationType = consumeNavigationType();
  consumeDetailSource("/post/revisited", { preserveExisting: navigationType === "pop" && consumeKnownPopNavigation() });
  assert.equal(getDetailReturnRoute("/post/revisited"), null);
});
