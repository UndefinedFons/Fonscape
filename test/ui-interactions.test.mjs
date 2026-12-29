import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { lockPageScroll } from "../src/lockPageScroll.ts";
import { FULL_PAGINATION_THRESHOLD, getVisiblePaginationPages } from "../src/pagination.ts";
import { containModalFocus } from "../src/useModalFocus.ts";
import { createTestViteServer, installJsdom, patchGlobals } from "./helpers/vite-dom.mjs";

let server;

test.before(async () => {
  server = await createTestViteServer();
});

test.after(async () => {
  await server?.close();
});

test("page scroll lock preserves position and releases only after the final owner", () => {
  let scrollY = 240;
  const listeners = new Map();
  const style = { scrollBehavior: "smooth" };
  const restore = patchGlobals({
    window: {
      get scrollY() { return scrollY; },
      addEventListener(type, listener) { listeners.set(type, listener); },
      removeEventListener(type, listener) {
        if (listeners.get(type) === listener) listeners.delete(type);
      },
      scrollTo(options) { scrollY = options.top; },
    },
    document: { documentElement: { style } },
  });

  try {
    const releaseOuter = lockPageScroll();
    const releaseInner = lockPageScroll();
    assert.equal(style.scrollBehavior, "auto");
    assert.equal(listeners.has("scroll"), true);

    scrollY = 410;
    listeners.get("scroll")();
    assert.equal(scrollY, 240);

    releaseInner();
    assert.equal(style.scrollBehavior, "auto");
    assert.equal(listeners.has("scroll"), true);

    releaseOuter();
    assert.equal(style.scrollBehavior, "smooth");
    assert.equal(listeners.has("scroll"), false);

    releaseOuter();
    assert.equal(style.scrollBehavior, "smooth");
  } finally {
    restore();
  }
});

test("modal focus stays inside and returns to the opener after close", () => {
  const { restore } = installJsdom(`<!doctype html><body><div id="app">
    <header><button id="opener">Open</button></header>
    <main><a id="background" href="/posts">Posts</a><div id="host">
      <section id="dialog" role="dialog" tabindex="-1"><button id="first">First</button><button id="last">Last</button></section>
    </div></main>
  </div></body>`);

  try {
    const opener = document.getElementById("opener");
    const background = document.getElementById("background");
    const first = document.getElementById("first");
    const last = document.getElementById("last");
    const tracks = document.createElement("div");
    tracks.innerHTML = Array.from({ length: 1427 }, (_, index) => `<button>Track ${index + 1}</button>`).join("");
    first.after(tracks);
    const getStyle = window.getComputedStyle.bind(window);
    let styleReads = 0;
    window.getComputedStyle = (...args) => { styleReads += 1; return getStyle(...args); };
    opener.focus();
    const release = containModalFocus(document.getElementById("dialog"));
    assert.equal(document.activeElement, first);
    assert.ok(styleReads < 10, "opening a large queue must not inspect every track before focusing the close control");
    window.getComputedStyle = getStyle;
    tracks.remove();
    assert.equal(opener.parentElement.inert, true);
    assert.equal(background.inert, true);

    last.focus();
    const tabForward = new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    document.dispatchEvent(tabForward);
    assert.equal(tabForward.defaultPrevented, true);
    assert.equal(document.activeElement, first);
    const tabBackward = new window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(tabBackward);
    assert.equal(document.activeElement, last);
    background.focus();
    assert.equal(document.activeElement, first);

    release();
    assert.equal(opener.parentElement.inert, false);
    assert.equal(background.inert, false);
    assert.equal(document.activeElement, opener);
  } finally {
    restore();
  }
});

test("pagination shows every page through threshold and compacts larger lists", () => {
  assert.equal(FULL_PAGINATION_THRESHOLD, 5);
  for (const [current, total, expected] of [
    [3, 5, [1, 2, 3, 4, 5]],
    [2, 6, [1, 2, 3, 6]],
    [5, 10, [1, 4, 5, 6, 10]],
    [9, 10, [1, 8, 9, 10]],
  ]) {
    assert.deepEqual(getVisiblePaginationPages(current, total), expected);
  }
});

test("pagination scroll follows the reduced-motion preference", async () => {
  const { dom, restore } = installJsdom('<div id="root"></div>', { url: "http://localhost/" });
  const scrollIntoViewCalls = [];
  dom.window.matchMedia = (query) => ({
    matches: query.includes("prefers-reduced-motion: reduce"),
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return false; },
  });
  dom.window.setTimeout = (callback) => {
    callback();
    return 0;
  };
  dom.window.requestAnimationFrame = (callback) => {
    callback();
    return 0;
  };
  let root;
  try {
    const { usePagination } = await server.ssrLoadModule("/src/hooks.ts");
    function PaginationProbe() {
      const pagination = usePagination([1, 2, 3], 1, "test", "pagination");
      pagination.topRef.current = { scrollIntoView(options) { scrollIntoViewCalls.push(options); } };
      return createElement("button", { onClick: () => pagination.changePage(2) }, "下一页");
    }
    root = createRoot(dom.window.document.getElementById("root"));
    await act(async () => root.render(createElement(PaginationProbe)));
    const button = dom.window.document.querySelector("button");
    await act(async () => button.click());
    assert.deepEqual(scrollIntoViewCalls.at(-1), { behavior: "auto", block: "start" });
  } finally {
    if (root) await act(async () => root.unmount());
    restore();
  }
});

test("reading progress updates with scroll and clears on unmount", async () => {
  const { dom, restore } = installJsdom(
    '<div class="route-view"><main class="article-page"><div class="article-body"></div></main></div><div id="root"></div>',
    { url: "http://localhost/post/example" },
    { ResizeObserver: class { observe() {} disconnect() {} } },
  );
  const frames = new Map();
  let nextFrame = 0;
  const restoreExtra = patchGlobals({
    navigator: dom.window.navigator,
    MutationObserver: dom.window.MutationObserver,
  });
  dom.window.requestAnimationFrame = (callback) => { frames.set(++nextFrame, callback); return nextFrame; };
  dom.window.cancelAnimationFrame = (id) => frames.delete(id);
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 800 });
  dom.window.document.querySelector(".article-body").getBoundingClientRect = () => ({ top: 1000 - dom.window.scrollY, bottom: 3000 - dom.window.scrollY });
  const flushFrames = () => act(() => {
    for (const [id, callback] of [...frames]) { frames.delete(id); callback(performance.now()); }
  });
  const scrollTo = async (y) => {
    dom.window.scrollY = y;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await flushFrames();
  };
  let root;
  try {
    const { Header } = await server.ssrLoadModule("/src/components/Header.tsx");
    const noop = () => {};
    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement(Header, {
        route: "/post/example", theme: "light", menuOpen: false, viewer: null, hasArticleOutline: false, articleOutlineOpen: false,
        onMenu: noop, onTheme: noop, onSearch: noop, onSearchIntent: noop, onSettings: noop, onSettingsIntent: noop,
        onAccount: noop, onAccountIntent: noop, onArticleOutline: noop, onCloseArticleOutline: noop,
      }));
    });
    await flushFrames();
    const capsule = document.querySelector(".header-center");
    const progress = () => capsule.style.getPropertyValue("--article-reading-progress");
    assert.equal(progress(), "0%");
    await scrollTo(904 + (2200 - 904) / 2);
    assert.equal(progress(), "50%");
    await scrollTo(5000);
    assert.equal(progress(), "100%");
    await act(async () => root.unmount());
    root = null;
    assert.equal(progress(), "");
  } finally {
    if (root) await act(async () => root.unmount());
    restoreExtra();
    restore();
  }
});

test("channels resolve accessible links from configured addresses", async () => {
  const { resolveChannels } = await server.ssrLoadModule("/src/pages/AboutPage.tsx");
  const [email] = resolveChannels({ channels: { email: { address: " hello@example.com " } } });
  assert.equal(email.ariaLabel, "发送邮件至 hello@example.com");
  assert.equal(email.href, "mailto:hello@example.com");
  for (const emptyEmail of [undefined, {}, { address: " " }]) {
    assert.deepEqual(resolveChannels({ channels: { email: emptyEmail } }), []);
  }
  const [github] = resolveChannels({ name: "Fons", channels: { github: { url: "https://github.com/name" } } });
  assert.equal(github.ariaLabel, "访问 Fons 的 GITHUB 主页");
  assert.equal(github.href, "https://github.com/name");
});
