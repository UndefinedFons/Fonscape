import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { act, createElement, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { getDetailReadingTarget } from "../src/detailReading.ts";
import { lockPageScroll } from "../src/lockPageScroll.ts";
import { FULL_PAGINATION_THRESHOLD, getVisiblePaginationPages } from "../src/pagination.ts";
import { containModalFocus } from "../src/useModalFocus.ts";
import { createTestViteServer, installJsdom, patchGlobals } from "./helpers/vite-dom.mjs";

let server;
let configServer;
let activeConfigOverrides = {};

test.before(async () => {
  server = await createTestViteServer();
  configServer = await createTestViteServer({ plugins: [profileCopyFixturePlugin()] });
});

test.after(async () => {
  await Promise.all([server?.close(), configServer?.close()]);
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

test("pagination shows every page through the five-page threshold", () => {
  assert.equal(FULL_PAGINATION_THRESHOLD, 5);
  assert.deepEqual(getVisiblePaginationPages(3, 5), [1, 2, 3, 4, 5]);
});

test("pagination compacts page lists once they exceed five pages", () => {
  assert.deepEqual(getVisiblePaginationPages(2, 6), [1, 2, 3, 6]);
  assert.deepEqual(getVisiblePaginationPages(5, 10), [1, 4, 5, 6, 10]);
  assert.deepEqual(getVisiblePaginationPages(9, 10), [1, 8, 9, 10]);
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

test("detail routes expose the content region used by the shared reading progress", () => {
  assert.equal(getDetailReadingTarget("/post/example"), ".article-page .article-body");
  assert.equal(getDetailReadingTarget("/poem/example"), ".poem-page article");
  assert.equal(getDetailReadingTarget("/music/albums/example"), ".music-detail-page .article-detail");
  assert.equal(getDetailReadingTarget("/posts"), "");
  assert.equal(getDetailReadingTarget("/music"), "");
});

test("reading progress follows scrolling without re-rendering the header", async () => {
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
    let commits = 0;
    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement(Profiler, { id: "header", onRender: () => { commits += 1; } }, createElement(Header, {
        route: "/post/example", theme: "light", menuOpen: false, viewer: null, hasArticleOutline: false, articleOutlineOpen: false,
        onMenu: noop, onTheme: noop, onSearch: noop, onSearchIntent: noop, onSettings: noop, onSettingsIntent: noop,
        onAccount: noop, onAccountIntent: noop, onArticleOutline: noop, onCloseArticleOutline: noop,
      })));
    });
    await flushFrames();
    const capsule = document.querySelector(".header-center");
    const progress = () => [capsule.style.getPropertyValue("--article-reading-progress"), capsule.style.getPropertyValue("--article-reading-progress-opacity")];
    assert.deepEqual(progress(), ["0%", "0"]);
    const settledCommits = commits;

    await scrollTo(904 + (2200 - 904) / 2);
    assert.deepEqual(progress(), ["50%", "1"]);
    await scrollTo(5000);
    assert.deepEqual(progress(), ["100%", "1"]);
    await scrollTo(0);
    assert.deepEqual(progress(), ["0%", "0"]);
    assert.equal(commits, settledCommits, "scrolling must not commit header renders");

    await act(async () => root.unmount());
    root = null;
    assert.deepEqual(progress(), ["", ""], "leaving the detail route clears the progress border");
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

test("profile layout keeps a generous comparable-height range before becoming sticky", async () => {
  const { shouldUseStickyProfileLayout } = await server.ssrLoadModule("/src/pages/AboutPage.tsx");
  assert.equal(shouldUseStickyProfileLayout(539, 640), false);
  assert.equal(shouldUseStickyProfileLayout(500, 680), false);
  assert.equal(shouldUseStickyProfileLayout(500, 681), true);
  assert.equal(shouldUseStickyProfileLayout(800, 1024), false);
  assert.equal(shouldUseStickyProfileLayout(800, 1025), true);
});

const siteConfigPath = fileURLToPath(new URL("../fonscape.config.js", import.meta.url));

function profileCopyFixturePlugin() {
  return {
    name: "profile-about-config-fixture",
    transform(code, id) {
      if (id !== siteConfigPath) return null;
      const exportStatement = "export default siteConfig;";
      if (!code.includes(exportStatement)) throw new Error("Unable to apply the config test fixture.");
      const patch = JSON.stringify({ showCommunity: false, ...activeConfigOverrides });
      return code.replace(
        exportStatement,
        `const __fixture = ${patch};\nexport default { ...siteConfig, ...__fixture, author: { ...siteConfig.author, ...__fixture.author }, about: { ...siteConfig.about, ...__fixture.about } };`,
      );
    },
  };
}

async function renderWithConfig(modulePath, exportName, props, overrides) {
  activeConfigOverrides = overrides;
  configServer.moduleGraph.invalidateAll();
  const mod = await configServer.ssrLoadModule(modulePath);
  const markup = renderToStaticMarkup(createElement(mod[exportName], props));
  return new JSDOM(markup).window.document;
}

test("about page omits empty optional copy and adapts eyebrow-only header class", async () => {
  const cases = [
    {
      name: "all empty or whitespace",
      overrides: {
        author: { tagline: "  ", interests: ["", "  "] },
        about: { eyebrow: " ", greeting: "", summary: "" },
      },
      expectHeader: false,
      expectEyebrowOnly: false,
      expectTagline: null,
      expectInterests: [],
      expectEyebrow: null,
      expectGreeting: null,
      expectSummary: null,
    },
    {
      name: "eyebrow only",
      overrides: {
        author: { tagline: "", interests: [] },
        about: { eyebrow: "HELLO, THIS IS ME", greeting: "", summary: "" },
      },
      expectHeader: true,
      expectEyebrowOnly: true,
      expectTagline: null,
      expectInterests: [],
      expectEyebrow: "HELLO, THIS IS ME",
      expectGreeting: null,
      expectSummary: null,
    },
    {
      name: "greeting only",
      overrides: {
        author: { tagline: "", interests: [] },
        about: { eyebrow: "", greeting: "你好，我是作者。", summary: "" },
      },
      expectHeader: true,
      expectEyebrowOnly: false,
      expectTagline: null,
      expectInterests: [],
      expectEyebrow: null,
      expectGreeting: "你好，我是作者。",
      expectSummary: null,
    },
    {
      name: "full copy with trimmed interests",
      overrides: {
        author: { tagline: "Still becoming.", interests: [" 文学 ", " ", "音乐"] },
        about: { eyebrow: "HELLO", greeting: "你好", summary: "一段摘要" },
      },
      expectHeader: true,
      expectEyebrowOnly: false,
      expectTagline: "Still becoming.",
      expectInterests: ["文学", "音乐"],
      expectEyebrow: "HELLO",
      expectGreeting: "你好",
      expectSummary: "一段摘要",
    },
  ];

  for (const item of cases) {
    const doc = await renderWithConfig("/src/pages/AboutPage.tsx", "AboutPage", {}, item.overrides);
    const profileCopy = doc.querySelector(".about-profile-copy");
    assert.ok(profileCopy, item.name);
    assert.equal(profileCopy.querySelector(":scope > p")?.textContent ?? null, item.expectTagline, `${item.name}: tagline`);
    const interestItems = [...profileCopy.querySelectorAll(".about-interest-list > span")].map((node) => node.textContent);
    assert.deepEqual(interestItems, item.expectInterests, `${item.name}: interests`);
    if (item.expectInterests.length === 0) {
      assert.equal(profileCopy.querySelector(".about-interest-list"), null, `${item.name}: empty interest wrapper`);
    }

    const header = doc.querySelector(".about-story > header");
    assert.equal(Boolean(header), item.expectHeader, `${item.name}: header presence`);
    if (!item.expectHeader) continue;
    assert.equal(header.classList.contains("about-story-header--eyebrow-only"), item.expectEyebrowOnly, `${item.name}: eyebrow-only class`);
    assert.equal(header.querySelector(".eyebrow")?.textContent ?? null, item.expectEyebrow, `${item.name}: eyebrow`);
    assert.equal(header.querySelector("h2")?.textContent ?? null, item.expectGreeting, `${item.name}: greeting`);
    assert.equal(header.querySelector("p")?.textContent ?? null, item.expectSummary, `${item.name}: summary`);
  }
});

test("home page omits empty author tagline and introduction", async () => {
  const cases = [
    {
      name: "empty or whitespace",
      overrides: { author: { tagline: "  ", introduction: " " } },
      expectTagline: null,
      expectIntro: null,
    },
    {
      name: "populated",
      overrides: { author: { tagline: "Still becoming.", introduction: "一段简介" } },
      expectTagline: "Still becoming.",
      expectIntro: "一段简介",
    },
  ];

  for (const item of cases) {
    const doc = await renderWithConfig(
      "/src/pages/HomePage.tsx",
      "HomePage",
      { stats: {}, onStatsTargets: () => {} },
      item.overrides,
    );
    const heading = doc.querySelector(".home-refresh-profile-heading");
    const profile = doc.querySelector(".home-refresh-profile");
    assert.ok(heading && profile, item.name);
    assert.equal(heading.querySelector("em")?.textContent ?? null, item.expectTagline, `${item.name}: tagline`);
    assert.equal(profile.querySelector(":scope > p")?.textContent ?? null, item.expectIntro, `${item.name}: introduction`);
  }
});
