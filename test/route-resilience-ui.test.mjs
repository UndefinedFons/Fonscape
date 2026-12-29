import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, Suspense, use } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { communityOnConfig, configFixturePlugin, createAppTestHarness, installFetch } from "./helpers/app-ui-harness.mjs";
import { createTestViteServer, installJsdom, patchGlobals, waitFor } from "./helpers/vite-dom.mjs";

let server;

test.before(async () => {
  server = await createTestViteServer();
});

test.after(async () => {
  await server?.close();
});

test("the application error fallback renders a recoverable interface", async () => {
  const { AppErrorFallback } = await server.ssrLoadModule("/src/components/AppErrorBoundary.tsx");
  const html = renderToStaticMarkup(createElement(AppErrorFallback));
  assert.match(html, /role="alert"/u);
  assert.match(html, /页面暂时无法显示/u);
  assert.match(html, /重新加载/u);
});

test("poem detail frame keeps its container and cleans up height transitions on reduced motion or unmount", async () => {
  const frames = new Map();
  let nextFrame = 0;
  const { dom, restore } = installJsdom('<div id="root"></div>', { url: "http://localhost/" }, {
    requestAnimationFrame: (callback) => { frames.set(++nextFrame, callback); return nextFrame; },
    cancelAnimationFrame: (id) => frames.delete(id),
  });
  let reducedMotion = false;
  dom.window.matchMedia = () => ({ matches: reducedMotion });
  let animateCalls = 0;
  dom.window.HTMLElement.prototype.animate = () => {
    animateCalls += 1;
    return { cancel() {} };
  };
  let root;
  try {
    const { DetailPageFrame } = await server.ssrLoadModule("/src/components/RoutePageFrame.tsx");
    for (const reduce of [true, false]) {
      reducedMotion = reduce;
      animateCalls = 0;
      let resolve;
      const content = new Promise((done) => { resolve = done; });
      function Body() { return createElement("p", null, use(content)); }
      let returned = 0;
      root = createRoot(document.getElementById("root"));
      await act(async () => {
        root.render(createElement(DetailPageFrame, { kind: "poem", onReturn: () => { returned += 1; } }, createElement(Body)));
      });
      const frame = document.querySelector("main.poem-page");
      const surface = frame.querySelector("article");
      const back = frame.querySelector("button");
      assert.ok(surface.querySelector('[role="status"]'));
      await act(async () => { back.click(); });
      assert.equal(returned, 1);
      await act(async () => { resolve("正文已到达"); });
      assert.equal(document.querySelector("main.poem-page"), frame);
      assert.equal(frame.querySelector("button"), back);
      assert.equal(surface.textContent, "正文已到达");
      assert.equal(surface.querySelector('[role="status"]'), null);
      assert.equal(animateCalls, reduce ? 0 : 1);
      await act(async () => { root.unmount(); });
      root = null;
      assert.equal(frames.size, 0, "unmount cancels pending transition frames");
      assert.equal(surface.style.height, "");
    }
  } finally {
    if (root) await act(async () => root.unmount());
    restore();
  }
});

test("a failed later collection chunk preserves loaded items and retries the same chunk", async () => {
  const { dom, restore } = installJsdom('<div id="root"></div>', { url: "https://fonscape.test/posts", pretendToBeVisual: true });
  dom.window.requestIdleCallback = (callback) => dom.window.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 50 }), 0);
  dom.window.cancelIdleCallback = (id) => dom.window.clearTimeout(id);
  const restoreFetch = patchGlobals({ fetch: undefined });
  let root;
  let originalChunkCount;
  try {
    const { contentManifest } = await server.ssrLoadModule("/functions/_generated/content-metadata.js");
    const postDescriptor = contentManifest.collections.post;
    originalChunkCount = postDescriptor.pageChunkCount;
    postDescriptor.pageChunkCount = 3;
    const { useProgressiveCollection } = await server.ssrLoadModule("/src/useProgressiveCollection.ts");
    const calls = [];
    let retryChunkAttempts = 0;
    globalThis.fetch = async (input) => {
      const path = String(input);
      calls.push(path);
      if (path.endsWith("/pages/post/0.json")) return Response.json([{ slug: "first" }]);
      if (path.endsWith("/pages/post/1.json")) {
        retryChunkAttempts += 1;
        if (retryChunkAttempts === 1) return new Response("temporary failure", { status: 503 });
        return Response.json([{ slug: "second" }]);
      }
      if (path.endsWith("/pages/post/2.json")) return Response.json([{ slug: "third" }]);
      return new Response("not found", { status: 404 });
    };

    function Probe() {
      const { items, error, retry } = useProgressiveCollection("post");
      return createElement("section", null,
        createElement("ul", null, items.map((item) => createElement("li", { key: item.slug }, item.slug))),
        error && createElement("div", { role: "alert" },
          createElement("span", null, "部分内容暂时无法加载"),
          createElement("button", { type: "button", onClick: retry }, "重试加载")));
    }

    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement(Suspense, { fallback: createElement("p", null, "正在加载") }, createElement(Probe)));
    });
    await waitFor(() => assert.ok(document.querySelector('[role="alert"]')));
    assert.deepEqual([...document.querySelectorAll("li")].map((item) => item.textContent), ["first"]);
    await act(async () => document.querySelector('[role="alert"] button').click());
    await waitFor(() => assert.deepEqual([...document.querySelectorAll("li")].map((item) => item.textContent), ["first", "second", "third"]));
    assert.equal(retryChunkAttempts, 2);
    assert.deepEqual(calls.map((path) => Number(path.match(/pages\/post\/(\d+)\.json/u)?.[1])), [0, 1, 1, 2]);
  } finally {
    if (root) await act(async () => root.unmount());
    if (originalChunkCount !== undefined) {
      const { contentManifest } = await server.ssrLoadModule("/functions/_generated/content-metadata.js");
      contentManifest.collections.post.pageChunkCount = originalChunkCount;
    }
    restoreFetch();
    restore();
  }
});

test("dialog retries a failed module inside the original dialog", async (t) => {
  const harness = createAppTestHarness();
  harness.installDom("/");
  installFetch();
  let offline = true;
  const fixture = await createTestViteServer({ plugins: [configFixturePlugin(communityOnConfig), {
    name: "temporary-dialog-failure",
    enforce: "pre",
    load(id) {
      if (offline && id.endsWith("/components/Dialogs.tsx")) throw new Error("temporary module failure");
      return null;
    },
  }] });
  t.mock.method(console, "error", () => {});
  try {
    await harness.mountApp(fixture);
    const page = document.querySelector("main");
    await act(async () => document.querySelector('[aria-label="打开显示设置"]').click());
    const dialog = document.querySelector('[role="dialog"]');
    await waitFor(() => assert.equal(dialog?.querySelector('[role="alert"] button')?.textContent, "重试"));
    offline = false;
    await act(async () => dialog.querySelector('[role="alert"] button').click());
    await waitFor(() => assert.ok(dialog.querySelector('[aria-label="关闭设置"]')));
    assert.equal(document.querySelector('[role="dialog"]'), dialog);
    assert.equal(document.querySelector("main"), page);
  } finally {
    await harness.cleanupAfterEach();
    await fixture.close();
  }
});

test("retry loads a failed route module again without reloading the application", async (t) => {
  let attempts = 0;
  const fixture = await createTestViteServer({ plugins: [{
    name: "transient-about-module",
    enforce: "pre",
    load(id) {
      if (!id.endsWith("/pages/AboutPage.tsx")) return null;
      if (++attempts === 1) throw new Error("temporary module failure");
      return 'export function AboutPage() { return "关于页面已恢复"; }';
    },
  }] });
  const { restore } = installJsdom();
  const root = createRoot(document.getElementById("root"), { onCaughtError() {} });
  t.mock.method(console, "error", () => {});
  try {
    const { RouteErrorBoundary } = await fixture.ssrLoadModule("/src/components/AppErrorBoundary.tsx");
    const { AboutPage } = await fixture.ssrLoadModule("/src/appRoutes.tsx");
    await act(async () => root.render(createElement(RouteErrorBoundary, null,
      createElement(Suspense, { fallback: "加载中" }, createElement(AboutPage)))));
    await waitFor(() => assert.equal(document.querySelector("button")?.textContent, "重试"));
    assert.equal(attempts, 1);
    await act(async () => document.querySelector("button").click());
    await waitFor(() => assert.equal(document.body.textContent, "关于页面已恢复"));
    assert.equal(attempts, 2);
  } finally {
    await act(async () => root.unmount());
    restore();
    await fixture.close();
  }
});
