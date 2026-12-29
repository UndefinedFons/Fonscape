import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  dynamicJavaScriptLimit,
  MAX_DYNAMIC_JAVASCRIPT_GZIP_LIMIT,
  MERMAID_ENGINE_GZIP_LIMIT,
  summarizeJavaScriptAssets,
} from "../scripts/check-performance-budget.ts";
import {
  isKnownMermaidCircularChunkWarning,
  isMermaidEngineChunkName,
  mermaidChunkWarningPlugin,
  ordinaryChunkSizeWarning,
} from "../scripts/chunk-size-warning.ts";

test("cold detail loading uses two requests normally and consumes head preload in one request", async () => {
  const { loadContentEntry } = await import("../src/content/index.ts");
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const requests = [];
  globalThis.fetch = async (input) => {
    requests.push(String(input));
    if (String(input).endsWith(".json")) {
      return Response.json({ key: "two", source: "src/content/posts/two.md", body: "/fonscape/content/bodies/post/two.md", responsiveImages: {} });
    }
    return new Response("---\ntitle: 两段\ndate: 2026-09-06\ncategory: 记录\n---\n\n正文。");
  };
  try {
    assert.equal((await loadContentEntry("post", "two")).title, "两段");
    assert.deepEqual(requests, ["/fonscape/content/entries/post/two.json", "/fonscape/content/bodies/post/two.md"]);

    requests.length = 0;
    const preloadPath = "/fonscape/content/entries/post/one.json";
    globalThis.window = {
      __fonscapeEntryPreload: {
        path: preloadPath,
        promise: Promise.resolve(Response.json({
          key: "one", source: "src/content/posts/one.md", body: "/fonscape/content/bodies/post/one.md",
          raw: "---\ntitle: 单段\ndate: 2026-09-06\ncategory: 记录\n---\n\n正文。", responsiveImages: {},
        })),
      },
    };
    const entry = await loadContentEntry("post", "one");
    assert.equal(entry.title, "单段");
    assert.deepEqual(requests, []);
    assert.equal(globalThis.window.__fonscapeEntryPreload, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});

test("later featured chunks register responsive image candidates and LQIP before rendering", async () => {
  const { contentManifest } = await import("../functions/_generated/content-metadata.js");
  const { loadFeaturedChunk } = await import("../src/content/index.ts");
  const { responsiveImageProps, responsiveImageLqip } = await import("../src/responsiveImages.ts");
  const descriptor = contentManifest.collections.post;
  const previousCount = descriptor.featuredChunkCount;
  const originalFetch = globalThis.fetch;
  const source = "/assets/later-featured-regression.webp";
  const candidates = [{ src: "/small-featured.webp", width: 640 }, { src: "/large-featured.webp", width: 1600 }];
  try {
    descriptor.featuredChunkCount = 2;
    globalThis.fetch = async () => Response.json([{
      slug: "ninth", image: source,
      responsiveImages: { [source]: { width: 2400, height: 1600, candidates, lqip: "data:image/webp;base64,placeholder" } },
    }]);
    await loadFeaturedChunk("post", 1);
    assert.deepEqual(responsiveImageProps(source, "100vw"), {
      src: candidates[0].src, srcSet: "/small-featured.webp 640w, /large-featured.webp 1600w", sizes: "100vw",
    });
    assert.equal(responsiveImageLqip(source), "data:image/webp;base64,placeholder");
  } finally {
    descriptor.featuredChunkCount = previousCount;
    globalThis.fetch = originalFetch;
  }
});

test("JS budget summary and warning filters stay scoped to Mermaid engine chunks", () => {
  const entry = { path: "/dist/assets/main.js", gzip: 100 };
  const article = { path: "/dist/assets/RichArticleContent.js", gzip: 75 };
  assert.equal(summarizeJavaScriptAssets([entry, article], entry.path).largestDynamic, article);
  assert.equal(isMermaidEngineChunkName("mermaid-parser-chunk-FOHPRMQF"), true);
  assert.equal(isMermaidEngineChunkName("mermaid-chunk-SHT3W25Y"), false);
  assert.equal(isKnownMermaidCircularChunkWarning({ message: "Circular chunk: flowDiagram-HODETNUW -> mermaid-chunk-SHT3W25Y -> flowDiagram-HODETNUW. Please consider disabling the output.onlyExplicitManualChunks option." }), true);
  assert.equal(isKnownMermaidCircularChunkWarning({ message: "Circular dependency: src/a.js -> src/b.js -> src/a.js" }), false);

  const mermaid = { type: "chunk", name: "mermaid-parser-chunk-FOHPRMQF", fileName: "mermaid-parser-chunk-FOHPRMQF.js", code: "x".repeat(600_000) };
  const ordinary = { type: "chunk", name: "article", fileName: "article.js", code: "x".repeat(600_000) };
  const warnings = [];
  mermaidChunkWarningPlugin().generateBundle.call({ warn: (w) => warnings.push(w) }, {}, { mermaid, ordinary });
  assert.equal(warnings.length, 1);
  assert.ok(ordinaryChunkSizeWarning(ordinary)?.includes("article.js"));
  assert.equal(dynamicJavaScriptLimit("/dist/assets/mermaid-cytoscape-Bch-eiPH.js"), MERMAID_ENGINE_GZIP_LIMIT);
  assert.equal(dynamicJavaScriptLimit("/dist/assets/article.js"), MAX_DYNAMIC_JAVASCRIPT_GZIP_LIMIT);
});

test("route preload script requires two-segment music slugs and guards rejected preload fetches", async () => {
  const { heroPreloadPlugin } = await import("../vite.config.mjs");
  const html = heroPreloadPlugin({
    showPoems: true, showMusic: true, showCommunity: true,
    heroes: { home: { image: "/assets/home.webp" }, music: { image: "/assets/music.webp" } },
  }).transformIndexHtml("<!doctype html><html><head></head><body></body></html>");
  const script = html.match(/<script\b[^>]*\bdata-fonscape-route-preload[^>]*>([\s\S]*?)<\/script>/iu)?.[1];
  assert.ok(script);

  const run = async (pathname, shouldReject = false) => {
    const fetched = [];
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    const context = {
      location: { pathname, hash: "" },
      window: { matchMedia: () => ({ matches: true }) },
      document: { head: { appendChild() {} }, createElement: () => ({ setAttribute() {} }) },
      fetch: (url) => { fetched.push(url); return shouldReject ? Promise.reject(new Error("offline")) : Promise.resolve({ ok: true }); },
      encodeURIComponent, decodeURIComponent,
    };
    try {
      vm.runInNewContext(script, context);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { fetched, preload: context.window.__fonscapeEntryPreload, unhandled };
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  };
  assert.deepEqual((await run("/music/songs")).fetched, []);
  const valid = await run("/music/songs/demo", true);
  assert.deepEqual(valid.fetched, ["/fonscape/content/entries/music/songs/demo.json"]);
  assert.deepEqual(valid.unhandled, []);
});

test("failed content entry requests stay cached until explicit reset and distinguish 404, 503, and HTML fallback", async () => {
  const { clearFailedContentRequests, ContentLoadError, loadCollectionPageChunk, loadContentEntry } = await import("../src/content/index.ts");
  const { contentManifest } = await import("../functions/_generated/content-metadata.js");
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let mode = "503";
  globalThis.fetch = async () => {
    calls += 1;
    if (mode === "404") return new Response("Not Found", { status: 404 });
    if (mode === "html") return new Response("<!doctype html>", { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
    if (mode === "503") return new Response("Unavailable", { status: 503 });
    if (mode === "malformed-poem") return Response.json([{ slug: "bad", title: "坏", previewLines: [{ text: "obj" }] }]);
    if (mode === "valid-poem") return Response.json([{ slug: "spring", title: "春", date: "2026-09-06", previewLines: ["一行"], lineCount: 1 }]);
    return Response.json({
      key: "transient-503",
      source: "src/content/posts/transient-503.md",
      body: "/fonscape/content/bodies/post/transient-503.md",
      raw: "---\ntitle: 恢复\ndate: 2026-09-06\ncategory: 记录\n---\n\n正文。",
      responsiveImages: {},
    });
  };
  const previousPoemDescriptor = contentManifest.collections.poem;
  try {
    clearFailedContentRequests();
    mode = "404";
    assert.equal(await loadContentEntry("post", "missing-404"), null);

    mode = "503";
    const first = loadContentEntry("post", "transient-503");
    const second = loadContentEntry("post", "transient-503");
    assert.equal(first, second);
    const err503 = await first.catch((error) => error);
    assert.ok(err503 instanceof ContentLoadError);
    assert.equal(err503.kind, "http");
    assert.equal(err503.status, 503);
    assert.equal(typeof err503.reset, "function");
    assert.equal(loadContentEntry("post", "transient-503"), first, "rejected promise must stay cached for React use()");
    assert.equal(calls, 2);

    err503.reset();
    mode = "html";
    const errHtml = await loadContentEntry("post", "transient-503").catch((error) => error);
    assert.ok(errHtml instanceof ContentLoadError);
    assert.equal(errHtml.kind, "invalid");

    // Retry the exact same slug after clearing failed requests.
    clearFailedContentRequests();
    mode = "ok";
    const recovered = await loadContentEntry("post", "transient-503");
    assert.equal(recovered.title, "恢复");

    // Malformed collection items (including nested non-string previewLines) must reject rather than poison cache.
    contentManifest.collections.poem = { ...previousPoemDescriptor, pageChunkCount: 1 };
    mode = "malformed-poem";
    const badPoem = await loadCollectionPageChunk("poem", 0).catch((error) => error);
    assert.ok(badPoem instanceof ContentLoadError);
    assert.equal(badPoem.kind, "invalid");
    clearFailedContentRequests();
    mode = "valid-poem";
    const poems = await loadCollectionPageChunk("poem", 0);
    assert.equal(poems[0].slug, "spring");
  } finally {
    if (previousPoemDescriptor === undefined) delete contentManifest.collections.poem;
    else contentManifest.collections.poem = previousPoemDescriptor;
    clearFailedContentRequests();
    globalThis.fetch = originalFetch;
  }
});
