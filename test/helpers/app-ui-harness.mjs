import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { buildContentDistribution } from "../../scripts/generate-content-targets.ts";
import { parseMusicReview, parsePost } from "../../src/content/frontmatter.ts";
import { createTestViteServer, patchGlobals, waitFor } from "./vite-dom.mjs";

const siteConfigPath = fileURLToPath(new URL("../../fonscape.config.js", import.meta.url));

export const communityOnConfig = Object.freeze({ showCommunity: true, showPoems: false, showMusic: false });
export const communityOffConfig = Object.freeze({ showCommunity: false, showPoems: false, showMusic: false });

export const member = {
  id: "member-1",
  username: "member",
  nickname: "读者",
  role: "member",
  status: "active",
  unreadReplies: 0,
  unreadAdminComments: 0,
  avatarUrl: null,
  avatarUpdatedAt: null,
  createdAt: 1,
};

export function commentFixture(id, extra = {}) {
  return {
    id,
    parentId: null,
    replyTo: null,
    replyToUser: null,
    body: id,
    status: "published",
    createdAt: 100,
    updatedAt: 100,
    editedAt: null,
    canDelete: true,
    author: { id: member.id, nickname: member.nickname, role: member.role, avatarUrl: null, avatarUpdatedAt: null },
    ...extra,
  };
}

export function themeDistribution() {
  const posts = [["last", 3, "笔记"], ["first", 1, "记录"], ["middle", 2, "记录"], ["other", 0, "记录"]].map(([slug, order, category]) => {
    const name = slug + ".md";
    const raw = [
      "---",
      'title: "' + slug + '"',
      'category: "' + category + '"',
      'date: "2026-09-29"',
      'tags: ["' + (order ? "alpha" : "beta") + '"]',
      ...(order ? ['series: "示例系列"', "seriesOrder: " + order] : []),
      "---",
      "测试正文。",
    ].join("\n");
    const path = "src/content/posts/" + name;
    return { name, source: path, raw, entry: parsePost(path, raw) };
  });
  const musicRaw = ["---", 'title: "album note"', 'sourceTitle: "album"', 'section: "albums"', 'url: "https://music.163.com/album?id=123"', 'date: "2026-09-29"', "---", "音乐笔记。"].join("\n");
  return buildContentDistribution([
    ["post", posts],
    ["poem", []],
    ["music", [{ name: "album.md", source: "src/content/music/album.md", raw: musicRaw, entry: parseMusicReview("src/content/music/album.md", musicRaw) }]],
  ]);
}

export function configFixturePlugin(overrides, beforeExport = "") {
  return {
    name: "fixed-site-config-test-fixture",
    transform(code, id) {
      if (id !== siteConfigPath) return null;
      const exportStatement = "export default siteConfig;";
      if (!code.includes(exportStatement)) throw new Error("Unable to apply the fixed site config test fixture.");
      return code.replace(exportStatement, `${beforeExport}export default { ...siteConfig, ...${JSON.stringify(overrides)} };`);
    },
  };
}

export function makeResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return String(name).toLowerCase() === "content-type" ? "application/json" : null;
      },
    },
    json: async () => payload,
  };
}

export function installFetch({ setup = { initialized: false }, session = { user: null }, search = "empty", posts = "empty" } = {}) {
  const requests = [];
  let searchAttempts = 0;
  globalThis.fetch = async (input, options = {}) => {
    const requestUrl = new URL(typeof input === "string" ? input : input.url, "https://fonscape.test");
    requests.push(requestUrl.pathname);
    if (requestUrl.pathname === "/api/auth/session") return makeResponse(session);
    if (requestUrl.pathname === "/api/admin/setup") {
      if (typeof setup === "function") return setup(options);
      return setup instanceof Error ? Promise.reject(setup) : makeResponse(setup.payload ?? setup, setup.status ?? 200);
    }
    if (requestUrl.pathname === "/api/site/runtime") return makeResponse({ launchedAt: Date.now() });
    if (requestUrl.pathname.includes("/fonscape/content/pages/post/")) return posts === "stall" ? new Promise(() => {}) : makeResponse([]);
    if (requestUrl.pathname.includes("/fonscape/content/search/")) {
      searchAttempts += 1;
      if (search === "stall") return new Promise(() => {});
      if (search === "fail-once" && searchAttempts === 1) return makeResponse({ error: "索引暂时不可用" }, 503);
      return makeResponse([]);
    }
    return makeResponse({ error: "not found" }, 404);
  };
  return requests;
}

export async function setInputValue(input, value) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function button(text) {
  const item = [...document.querySelectorAll("button")].find((element) => element.textContent === text);
  assert.ok(item, "missing button: " + text);
  return item;
}

export async function traverse(direction) {
  await act(async () => history[direction]());
}

export { waitFor };

export async function closeAccountDialog() {
  const closeButton = document.querySelector('.account-dialog [aria-label="关闭"]');
  assert.ok(closeButton, "missing account dialog close button");
  await act(async () => closeButton.click());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => assert.equal(document.querySelector(".account-dialog"), null));
}

export function createAppTestHarness() {
  let viteServer;
  let createRoot;
  let mountedRoot;
  let restoreDom;
  let fixtureServer;

  async function ensureServer() {
    if (!viteServer) {
      viteServer = await createTestViteServer({ plugins: [configFixturePlugin(communityOnConfig)] });
    }
    return viteServer;
  }

  async function loadApplication() {
    if (!createRoot) ({ createRoot } = await import("react-dom/client"));
    return createRoot;
  }

  function installDom(path = "/admin/setup", { includeFullFontStylesheet = true, reducedMotion = false } = {}) {
    const jsdom = new JSDOM(
      '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
      { url: `https://fonscape.test${path}`, pretendToBeVisual: true },
    );
    const replaceCalls = [];

    jsdom.window.matchMedia = (query) => ({
      matches: reducedMotion && query.includes("prefers-reduced-motion: reduce"),
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return false; },
    });
    jsdom.window.scrollTo = () => {};

    if (includeFullFontStylesheet) {
      const stylesheet = jsdom.window.document.createElement("link");
      stylesheet.rel = "stylesheet";
      stylesheet.href = "/fonscape/google-fonts-full.css";
      Object.defineProperty(stylesheet, "sheet", { configurable: true, value: {} });
      jsdom.window.document.head.append(stylesheet);
    }

    const location = {
      get href() { return jsdom.window.location.href; },
      get origin() { return jsdom.window.location.origin; },
      get pathname() { return jsdom.window.location.pathname; },
      get search() { return jsdom.window.location.search; },
      get hash() { return jsdom.window.location.hash; },
      replace(value) { replaceCalls.push(String(value)); },
      assign(value) { replaceCalls.push(String(value)); },
      toString() { return jsdom.window.location.href; },
    };
    const window = new Proxy(jsdom.window, {
      get(target, property) {
        if (property === "location") return location;
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
      set(target, property, value) {
        if (property === "location") return true;
        return Reflect.set(target, property, value, target);
      },
    });

    const resizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    const restoreGlobals = patchGlobals({
      window,
      self: window,
      document: jsdom.window.document,
      navigator: jsdom.window.navigator,
      history: jsdom.window.history,
      location,
      HTMLElement: jsdom.window.HTMLElement,
      HTMLInputElement: jsdom.window.HTMLInputElement,
      HTMLTextAreaElement: jsdom.window.HTMLTextAreaElement,
      Node: jsdom.window.Node,
      Event: jsdom.window.Event,
      MouseEvent: jsdom.window.MouseEvent,
      CustomEvent: jsdom.window.CustomEvent,
      KeyboardEvent: jsdom.window.KeyboardEvent,
      MutationObserver: jsdom.window.MutationObserver,
      ResizeObserver: resizeObserver,
      Image: jsdom.window.Image,
      requestAnimationFrame: window.requestAnimationFrame,
      cancelAnimationFrame: window.cancelAnimationFrame,
      localStorage: jsdom.window.localStorage,
      sessionStorage: jsdom.window.sessionStorage,
      getComputedStyle: jsdom.window.getComputedStyle.bind(jsdom.window),
      IS_REACT_ACT_ENVIRONMENT: true,
      fetch: undefined,
    });

    restoreDom = () => {
      mountedRoot = null;
      jsdom.window.close();
      restoreGlobals();
    };

    return { document: jsdom.window.document, replaceCalls };
  }

  async function enableSearchChunks() {
    const server = await ensureServer();
    const { contentManifest } = await server.ssrLoadModule("/functions/_generated/content-metadata.js");
    const previous = Object.fromEntries(Object.entries(contentManifest.collections).map(([type, descriptor]) => [type, descriptor.searchChunkCount]));
    Object.values(contentManifest.collections).forEach((descriptor) => { descriptor.searchChunkCount = 1; });
    return () => Object.entries(previous).forEach(([type, count]) => { contentManifest.collections[type].searchChunkCount = count; });
  }

  async function mountApp(server = viteServer) {
    const rootFactory = await loadApplication();
    const targetServer = server || await ensureServer();
    const [{ App }, { CommunityProvider }] = await Promise.all([
      targetServer.ssrLoadModule("/src/App.tsx"),
      targetServer.ssrLoadModule("/src/community/CommunityProvider.tsx"),
    ]);
    mountedRoot = rootFactory(document.getElementById("root"));
    await act(async () => {
      mountedRoot.render(createElement(CommunityProvider, null, createElement(App)));
    });
  }

  async function mountFixture({ handleApi = () => undefined, distinctHeroes = false } = {}) {
    const distribution = themeDistribution();
    fixtureServer = await createTestViteServer({
      plugins: [configFixturePlugin(
        { ...communityOnConfig, showMusic: true },
        distinctHeroes ? 'siteConfig.heroes.posts.image = "/fonscape/test-posts.svg"; siteConfig.heroes.music.image = "/fonscape/test-music.svg"; ' : "",
      )],
    });
    const { contentManifest } = await fixtureServer.ssrLoadModule("/functions/_generated/content-metadata.js");
    Object.assign(contentManifest.collections, distribution.manifest.collections);
    globalThis.fetch = async (input, options = {}) => {
      const url = new URL(String(input), "https://fonscape.test");
      const handled = handleApi(url, options);
      if (handled !== undefined) return handled;
      if (url.pathname === "/api/auth/session") return Response.json({ user: member });
      if (url.pathname === "/api/site/runtime") return Response.json({ launchedAt: 1 });
      if (url.pathname === "/api/content/stats") return Response.json({ stats: {} });
      if (url.pathname === "/api/comments") return Response.json({ comments: [], total: 0, page: 1, pageSize: 20, totalPages: 1 });
      if (url.pathname === "/api/me/comments") return Response.json({ comments: [] });
      if (url.pathname === "/api/me/replies") return Response.json({ replies: [] });
      const file = distribution.files.get(url.pathname.replace(/^\/fonscape\/content\//u, ""));
      return file === undefined ? new Response("not found", { status: 404 }) : new Response(file);
    };
    const rootFactory = await loadApplication();
    const { App: FixtureApp } = await fixtureServer.ssrLoadModule("/src/App.tsx");
    const { CommunityProvider: FixtureCommunity } = await fixtureServer.ssrLoadModule("/src/community/CommunityProvider.tsx");
    mountedRoot = rootFactory(document.getElementById("root"));
    await act(async () => mountedRoot.render(createElement(FixtureCommunity, null, createElement(FixtureApp))));
    return fixtureServer;
  }

  async function mountComponent(element) {
    const rootFactory = await loadApplication();
    mountedRoot = rootFactory(document.getElementById("root"));
    await act(async () => mountedRoot.render(element));
    return mountedRoot;
  }

  async function createCustomServer(overrides) {
    fixtureServer = await createTestViteServer({ plugins: [configFixturePlugin(overrides)] });
    return fixtureServer;
  }

  async function cleanupAfterEach() {
    if (mountedRoot) {
      await act(async () => mountedRoot.unmount());
      mountedRoot = null;
    }
    await fixtureServer?.close();
    fixtureServer = null;
    restoreDom?.();
    restoreDom = null;
  }

  async function closeServer() {
    await viteServer?.close();
    viteServer = null;
  }

  return {
    get viteServer() { return viteServer; },
    get fixtureServer() { return fixtureServer; },
    get mountedRoot() { return mountedRoot; },
    set mountedRoot(value) { mountedRoot = value; },
    ensureServer,
    loadApplication,
    installDom,
    enableSearchChunks,
    mountApp,
    mountFixture,
    mountComponent,
    createCustomServer,
    cleanupAfterEach,
    closeServer,
  };
}
