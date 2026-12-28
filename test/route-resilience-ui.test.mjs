import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, Suspense, use, useEffect, useState } from "react";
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
  const { AppErrorBoundary, AppErrorFallback } = await server.ssrLoadModule("/src/components/AppErrorBoundary.tsx");
  const html = renderToStaticMarkup(createElement(AppErrorFallback));
  assert.match(html, /role="alert"/u);
  assert.match(html, /页面暂时无法显示/u);
  assert.match(html, /重新加载/u);
  assert.deepEqual(AppErrorBoundary.getDerivedStateFromError(new Error("render failed")), { failed: true });
});

test("a route content request failure stays inside the route and can be retried", async () => {
  const { restore } = installJsdom('<div id="root"></div>', { url: "https://fonscape.test/posts" });
  const previousConsoleError = console.error;
  console.error = () => {};
  let root;
  try {
    const { RouteErrorBoundary } = await server.ssrLoadModule("/src/components/AppErrorBoundary.tsx");
    let attempts = 0;
    function TransientContent() {
      const [state, setState] = useState({ value: "", error: null });
      useEffect(() => {
        attempts += 1;
        const request = attempts === 1
          ? Promise.reject(new Error("temporary network failure"))
          : Promise.resolve("恢复后的文章内容");
        request.then((value) => setState({ value, error: null })).catch((error) => setState({ value: "", error }));
      }, []);
      if (state.error) throw state.error;
      return createElement("p", null, state.value || "正在加载内容");
    }

    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement("main", { className: "route-shell" },
        createElement(RouteErrorBoundary, null, createElement(TransientContent))));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    const routeShell = document.querySelector(".route-shell");
    const retryPanel = routeShell.querySelector(".route-load-error[role=alert]");
    assert.ok(retryPanel, "the route displays its own retry state");
    assert.equal(document.querySelector(".app-error-boundary"), null, "a route request does not replace the application");
    assert.equal(routeShell.querySelector("button")?.textContent, "重试");

    await act(async () => {
      routeShell.querySelector("button").click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.equal(routeShell.textContent, "恢复后的文章内容");
    assert.equal(attempts, 2, "retry performs a fresh content request");
  } finally {
    if (root) await act(async () => root.unmount());
    console.error = previousConsoleError;
    restore();
  }
});

test("detail pages retain their final container and usable return control through suspension", async () => {
  const frames = new Map();
  let nextFrame = 0;
  let naturalHeight = 700;
  const { dom, restore } = installJsdom('<div id="root"></div>', { url: "http://localhost/" }, {
    requestAnimationFrame: (callback) => { frames.set(++nextFrame, callback); return nextFrame; },
    cancelAnimationFrame: (id) => frames.delete(id),
  });
  let reducedMotion = false;
  dom.window.matchMedia = () => ({ matches: reducedMotion });
  const animations = [];
  dom.window.HTMLElement.prototype.animate = function (keyframes, options) {
    const record = { element: this, frames: keyframes, options, cancelled: false };
    animations.push(record);
    return { cancel() { record.cancelled = true; } };
  };
  Object.defineProperty(dom.window.HTMLElement.prototype, "offsetHeight", { get() {
    if (this.querySelector('[role="status"]')) return 400;
    return this.style.getPropertyValue("height") === "auto" ? naturalHeight : (Number.parseFloat(this.style.height) || naturalHeight);
  } });
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ height: 999 });
  let root;
  try {
    const { DetailPageFrame } = await server.ssrLoadModule("/src/components/RoutePageFrame.tsx");
    for (const [kind, reduce] of [["post", false], ["poem", false], ["music", false], ["poem", true]]) {
      reducedMotion = reduce;
      animations.length = 0;
      naturalHeight = 700;
      let resolve;
      const content = new Promise((done) => { resolve = done; });
      function Body() { return createElement(kind === "poem" ? "p" : "article", null, use(content)); }
      let returned = 0;
      root = createRoot(document.getElementById("root"));
      await act(async () => {
        root.render(createElement(DetailPageFrame, { kind, onReturn: () => { returned += 1; } }, createElement(Body)));
      });
      const frame = document.querySelector("main");
      const back = frame.querySelector("button");
      const surface = kind === "poem" ? frame.querySelector("article") : frame;
      assert.ok(surface.querySelector('[role="status"]'), "loading belongs inside the final content surface");
      assert.equal(document.querySelectorAll("main").length, 1);
      assert.ok(frame.classList.contains(kind === "poem" ? "poem-page" : "article-page"));
      assert.equal(frame.querySelector('[role="status"]').getAttribute("aria-label"), "正在加载内容");
      await act(async () => { back.click(); });
      assert.equal(returned, 1);
      await act(async () => { resolve("正文已到达"); });
      assert.equal(document.querySelector("main"), frame, "the final container must not be replaced");
      assert.equal(frame.querySelector("button"), back, "the return control must not be replaced");
      assert.equal(kind === "poem" ? frame.querySelector("article") : frame, surface, "the content surface must survive loading");
      assert.equal(frame.querySelector("article").textContent, "正文已到达");
      assert.equal(frame.querySelector('[role="status"]'), null);
      assert.equal(animations.length, reduce ? 0 : 1);
      if (!reduce) {
        assert.deepEqual(animations[0].frames, [{ opacity: 0 }, { opacity: 1 }]);
        assert.equal(surface.style.height, "400px", "height uses layout pixels, not transformed bounds");
        let time = performance.now();
        const step = () => {
          const [id, callback] = frames.entries().next().value;
          frames.delete(id);
          time += 16;
          callback(time);
        };
        step();
        const first = Number.parseFloat(surface.style.height);
        assert.ok(first > 400 && first < 700);
        naturalHeight = 450;
        step();
        assert.ok(Math.abs(Number.parseFloat(surface.style.height) - first) < 40, "a new target must not jump to its final size");
        if (kind !== "music") {
          for (let i = 0; i < 100 && frames.size; i++) step();
          assert.equal(frames.size, 0, "the spring settles instead of measuring indefinitely");
          assert.equal(surface.style.height, "", "settling restores intrinsic layout");
          assert.equal(surface.style.overflow, "");
        }
      }
      await act(async () => { root.unmount(); });
      root = null;
      assert.equal(frames.size, 0, "unmount cancels height tracking");
      assert.equal(surface.style.height, "", "unmount restores height even during a running transition");
      assert.equal(surface.style.overflow, "");
      assert.ok(animations.every(({ cancelled }) => cancelled), "unmount cancels transition resources");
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
    assert.equal(retryChunkAttempts, 1, "the injected 503 fails the first request for chunk one");

    await act(async () => document.querySelector('[role="alert"] button').click());
    await waitFor(() => assert.deepEqual([...document.querySelectorAll("li")].map((item) => item.textContent), ["first", "second", "third"]));
    assert.equal(retryChunkAttempts, 2, "the retry requests chunk one again before advancing");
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

for (const [opener, modulePath, ready] of [
  ["打开显示设置", "/components/Dialogs.tsx", '[aria-label="关闭设置"]'],
  ["登录或注册", "/community/AccountDialog.tsx", 'input[name="password"]'],
]) {
  test(`${opener} retries a failed module inside the original dialog`, async (t) => {
    const harness = createAppTestHarness();
    harness.installDom("/");
    installFetch();
    let offline = true;
    const fixture = await createTestViteServer({ plugins: [configFixturePlugin(communityOnConfig), {
      name: "temporary-dialog-failure",
      enforce: "pre",
      load(id) {
        if (offline && id.endsWith(modulePath)) throw new Error("temporary module failure");
        return null;
      },
    }] });
    t.mock.method(console, "error", () => {});
    try {
      await harness.mountApp(fixture);
      const page = document.querySelector("main");
      assert.ok(page);
      await act(async () => document.querySelector(`[aria-label="${opener}"]`).click());
      const dialog = document.querySelector('[role="dialog"]');
      await waitFor(() => assert.equal(dialog?.querySelector('[role="alert"] button')?.textContent, "重试"));
      offline = false;
      await act(async () => dialog.querySelector('[role="alert"] button').click());
      await waitFor(() => assert.ok(dialog.querySelector(ready)));
      assert.equal(document.querySelector('[role="dialog"]'), dialog);
      assert.equal(document.querySelector("main"), page);
    } finally {
      await harness.cleanupAfterEach();
      await fixture.close();
    }
  });
}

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
