import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, Suspense } from "react";
import {
  button,
  createAppTestHarness,
  installFetch,
  makeResponse,
  setInputValue,
  traverse,
  waitFor,
} from "./helpers/app-ui-harness.mjs";

const harness = createAppTestHarness();

test.before(async () => {
  await harness.ensureServer();
});

test.after(async () => {
  await harness.closeServer();
});

test.afterEach(async () => {
  await harness.cleanupAfterEach();
});

test("extended route intent loads the full font stylesheet on demand", async () => {
  const { document } = harness.installDom("/", { includeFullFontStylesheet: false });
  const { preloadRouteModule } = await harness.viteServer.ssrLoadModule("/src/appRoutes.tsx");

  assert.equal(document.querySelector('link[href="/fonscape/google-fonts-full.css"]'), null);
  await preloadRouteModule("/admin/setup");

  const stylesheet = document.querySelector('link[rel="stylesheet"][href="/fonscape/google-fonts-full.css"]');
  assert.ok(stylesheet, "loading a route that needs extended glyphs requests the full local font catalog");
  await act(async () => stylesheet.dispatchEvent(new Event("load")));
  assert.equal(stylesheet.media, "all", "the stylesheet becomes active after it finishes loading");
});

test("recent route intent postpones idle prefetch and upgrades its hero priority", async () => {
  harness.installDom("/");
  const originalImage = globalThis.Image;
  const originalSetTimeout = window.setTimeout;
  const originalClearTimeout = window.clearTimeout;
  const originalRequestIdle = window.requestIdleCallback;
  const originalCancelIdle = window.cancelIdleCallback;
  const originalPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance");
  const images = [];
  const idleCallbacks = new Map();
  const timers = new Map();
  let nextHandle = 1;
  let now = 1000;
  globalThis.Image = class {
    constructor() { this.listeners = []; }
    addEventListener(type, callback) { if (type === "load") this.listeners.push(callback); }
    completeLoad() { this.listeners.splice(0).forEach((callback) => callback()); }
    set src(value) { this.source = value; images.push(this); }
  };
  Object.defineProperty(globalThis, "performance", { configurable: true, value: { now: () => now } });
  window.requestIdleCallback = (callback) => {
    const id = nextHandle++;
    idleCallbacks.set(id, callback);
    return id;
  };
  window.cancelIdleCallback = (id) => {
    idleCallbacks.delete(id);
  };
  window.setTimeout = (callback, delay = 0, ...args) => {
    const id = nextHandle++;
    timers.set(id, { runAt: now + Number(delay), callback: () => callback(...args) });
    return id;
  };
  window.clearTimeout = (id) => {
    timers.delete(id);
  };
  const flushIdle = async () => {
    const entry = idleCallbacks.entries().next().value;
    if (entry) {
      const [id, callback] = entry;
      idleCallbacks.delete(id);
      callback({ didTimeout: false, timeRemaining: () => 50 });
    }
    await Promise.resolve();
    await Promise.resolve();
  };
  const advance = async (ms) => {
    now += ms;
    const due = [...timers.entries()]
      .filter(([, timer]) => timer.runAt <= now)
      .sort((left, right) => left[1].runAt - right[1].runAt);
    for (const [id, timer] of due) {
      if (!timers.has(id)) continue;
      timers.delete(id);
      timer.callback();
    }
    await flushIdle();
  };
  try {
    await harness.mountFixture({ distinctHeroes: true });
    const link = await waitFor(() => {
      const item = document.querySelector('a[href="/post/first"]');
      assert.ok(item);
      return item;
    });
    assert.ok(idleCallbacks.size > 0, "unrelated routes should wait for an idle turn");
    await act(async () => link.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    const postImage = await waitFor(() => {
      const item = images.find((image) => image.source === "/fonscape/test-posts.svg" && image.fetchPriority === "low");
      assert.ok(item);
      return item;
    });
    assert.equal(postImage.fetchPriority, "low");

    while (idleCallbacks.size) await flushIdle();
    assert.equal(images.some((image) => image.source === "/fonscape/test-music.svg"), false, "recent intent postpones the unrelated idle queue");
    await advance(1000);
    while (idleCallbacks.size) await flushIdle();
    assert.equal(images.find((image) => image.source === "/fonscape/test-music.svg")?.fetchPriority, "low");

    await act(async () => link.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    assert.equal(postImage.fetchPriority, "high");
  } finally {
    globalThis.Image = originalImage;
    window.setTimeout = originalSetTimeout;
    window.clearTimeout = originalClearTimeout;
    if (originalRequestIdle) window.requestIdleCallback = originalRequestIdle;
    else delete window.requestIdleCallback;
    if (originalCancelIdle) window.cancelIdleCallback = originalCancelIdle;
    else delete window.cancelIdleCallback;
    if (originalPerformance) Object.defineProperty(globalThis, "performance", originalPerformance);
    else delete globalThis.performance;
  }
});

test("music playback persists across shelf, detail, and unrelated routes until explicitly stopped", async () => {
  harness.installDom("/music");
  const oldAudioDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Audio");
  const audios = [];
  class AudioFixture {
    constructor(src) { this.src = src; this.paused = true; this.currentTime = 0; this.duration = 90; this.listeners = new Map(); audios.push(this); }
    load() {}
    removeAttribute(name) { if (name === "src") this.src = ""; }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    removeEventListener(name) { this.listeners.delete(name); }
    async play() { this.paused = false; this.listeners.get("play")?.(); }
    pause() { this.paused = true; this.listeners.get("pause")?.(); }
  }
  let fixtureFetch;
  let musicSession;
  try {
    const fixtureServer = await harness.mountFixture();
    fixtureFetch = globalThis.fetch;
    ({ musicSession } = await fixtureServer.ssrLoadModule("/src/musicSession.ts"));
    await act(async () => musicSession.stop());
    globalThis.Audio = AudioFixture;
    let libraryRequests = 0;
    globalThis.fetch = async (input, options) => {
      const requestUrl = String(input);
      if (requestUrl.includes("/api/music/library?")) {
        libraryRequests += 1;
        return makeResponse({ truncated: false, tracks: [1, 2, 3].map((id) => ({ id: String(id), source: "netease", title: `Track ${id}`, artist: `Artist ${id}`, cover: "", src: `/audio/${id}`, lyricUrl: `/lyrics/${id}` })) });
      }
      if (requestUrl.includes("/lyrics/")) return makeResponse({ lyric: "", translation: "" });
      return fixtureFetch(input, options);
    };

    const playButton = await waitFor(() => {
      const control = document.querySelector('button[aria-label="播放 album"]');
      assert.ok(control);
      return control;
    });
    assert.equal(document.querySelector("a.music-record-art")?.getAttribute("href"), "/music/albums/album");
    await act(async () => playButton.click());
    await waitFor(() => assert.equal(document.querySelector('button[aria-label="暂停 album"]')?.getAttribute("aria-pressed"), "true"));
    assert.equal(location.pathname, "/music", "playing from the shelf does not navigate");

    await act(async () => document.querySelector('a[aria-label="聆听 album"]').click());
    await waitFor(() => assert.equal(document.querySelector(".article-intro-copy h1")?.textContent, "album note"));
    const previousScrollIntoView = window.HTMLElement.prototype.scrollIntoView;
    window.HTMLElement.prototype.scrollIntoView = () => {};
    try {
      await act(async () => document.querySelector(".music-queue-toggle").click());
      const thirdTrack = await waitFor(() => [...document.querySelectorAll("#music-stage-queue button")].find((button) => button.textContent?.includes("Track 3")));
      assert.ok(thirdTrack, "queue dialog must expose track selection buttons");
      await act(async () => thirdTrack.click());
      await waitFor(() => assert.equal(audios.at(-1)?.src, "/audio/3"));
    } finally {
      if (previousScrollIntoView === undefined) delete window.HTMLElement.prototype.scrollIntoView;
      else window.HTMLElement.prototype.scrollIntoView = previousScrollIntoView;
    }
    assert.equal(libraryRequests, 1);

    await act(async () => document.querySelector('nav[aria-label="主导航"] a[href="/posts"]').click());
    await waitFor(() => assert.equal(location.pathname, "/posts"));
    assert.equal(audios.at(-1).paused, false, "leaving the music section keeps playback active");
    assert.equal(musicSession.getSnapshot().playing, true);

    await act(async () => document.querySelector('nav[aria-label="主导航"] a[href="/music"]').click());
    await waitFor(() => assert.ok(document.querySelector('button[aria-label="暂停 album"]')));
    assert.equal(audios.at(-1).src, "/audio/3");
    assert.equal(audios.at(-1).paused, false);
    assert.equal(libraryRequests, 1);

    const countBeforeStop = audios.length;
    await act(async () => musicSession.stop());
    assert.equal(audios.length, countBeforeStop, "stopping must not allocate another audio element");
    assert.equal(audios.at(-1).paused, true);
    assert.equal(audios.at(-1).src, "");
    assert.equal(musicSession.getSnapshot().playing, false);
  } finally {
    await act(async () => musicSession?.stop());
    if (fixtureFetch) globalThis.fetch = fixtureFetch;
    if (oldAudioDescriptor) Object.defineProperty(globalThis, "Audio", oldAudioDescriptor);
    else delete globalThis.Audio;
  }
});

test("global music mini player exposes accessible seek, pause, volume, and track-link controls", async () => {
  harness.installDom("/music");
  const oldAudioDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Audio");
  const oldFetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const audios = [];
  class AudioFixture {
    constructor(src) { this.src = src; this.paused = true; this.currentTime = 0; this.duration = 90; this.listeners = new Map(); audios.push(this); }
    load() {}
    removeAttribute(name) { if (name === "src") this.src = ""; }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    removeEventListener(name) { this.listeners.delete(name); }
    async play() { this.paused = false; this.listeners.get("play")?.(); }
    pause() { this.paused = true; this.listeners.get("pause")?.(); }
    emit(name) { this.listeners.get(name)?.(); }
  }
  globalThis.Audio = AudioFixture;
  globalThis.fetch = async (url) => makeResponse(String(url).includes("lyrics")
    ? { lyric: "", translation: "" }
    : { truncated: false, tracks: [1, 2, 3].map((id) => ({ id: String(id), source: "netease", title: `Track ${id}`, artist: "Artist", cover: "", src: `/audio/${id}`, lyricUrl: `/lyrics/${id}` })) });
  const [{ MusicMiniPlayer }, { musicSession }] = await Promise.all([
    harness.viteServer.ssrLoadModule("/src/components/MusicMiniPlayer.tsx"),
    harness.viteServer.ssrLoadModule("/src/musicSession.ts"),
  ]);
  await act(async () => musicSession.stop());
  try {
    await harness.mountComponent(createElement("div", { className: "main-nav-music" }, createElement("a", { href: "/music" }, "音乐"), createElement(MusicMiniPlayer)));
    const entry = { title: "Album note", sourceTitle: "Album", sourceMeta: "Artist", kind: "专辑", section: "albums", slug: "test-album", date: "2026-10-02", wordCount: 0, firstParagraph: "", image: "https://fonscape.test/cover.jpg", url: "https://music.163.com/album?id=123" };
    await act(async () => musicSession.load(entry));
    const audio = audios.at(-1);
    await act(async () => audio.emit("loadedmetadata"));

    const timeline = document.querySelector('input[aria-label="全局音乐播放进度"]');
    await setInputValue(timeline, "27");
    assert.equal(audio.currentTime, 27);
    await act(async () => document.querySelector('button[aria-label="暂停全局音乐"]').click());
    assert.equal(audio.paused, true);
    assert.equal(musicSession.getSnapshot().time, 27);
    await act(async () => document.querySelector('button[aria-label="播放全局音乐"]').click());
    assert.equal(audio.paused, false);
    assert.equal(audios.length, 1, "resume uses the existing audio and position");

    const volumeToggle = document.querySelector('.music-mini-player__volume button');
    await act(async () => volumeToggle.click());
    assert.equal(volumeToggle.getAttribute("aria-expanded"), "true");
    assert.equal(document.querySelector(".music-mini-player__transport").hasAttribute("inert"), true);
    await setInputValue(document.querySelector('input[aria-label="音乐音量"]'), ".37");
    assert.equal(audio.volume, .37);
    await act(async () => volumeToggle.click());
    assert.equal(document.querySelector(".music-mini-player__transport").hasAttribute("inert"), false);
    assert.equal(audio.volume, .37);

    const cover = document.querySelector('a[aria-label="查看正在播放的音乐详情"]');
    assert.equal(cover?.getAttribute("href"), "/music/albums/test-album");
    cover.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await act(async () => cover.click());
    assert.equal(document.querySelector(".music-mini-player__desktop").getAttribute("aria-hidden"), "true");
    await act(async () => document.querySelector(".main-nav-music").dispatchEvent(new Event("pointerleave")));
    assert.equal(document.querySelector(".music-mini-player__desktop").getAttribute("aria-hidden"), "true");
    await act(async () => document.querySelector(".main-nav-music>a").dispatchEvent(new Event("pointerenter")));
    assert.equal(document.querySelector(".music-mini-player__desktop").getAttribute("aria-hidden"), null);
  } finally {
    await act(async () => musicSession.stop());
    if (oldAudioDescriptor) Object.defineProperty(globalThis, "Audio", oldAudioDescriptor);
    else delete globalThis.Audio;
    if (oldFetchDescriptor) Object.defineProperty(globalThis, "fetch", oldFetchDescriptor);
    else delete globalThis.fetch;
  }
});

test("post URL filters clear on navigation and detail return preserves category and reading position", async () => {
  harness.installDom("/posts?tag=alpha");
  const fixtureServer = await harness.mountFixture();
  const { go, routeScrollPositions } = await fixtureServer.ssrLoadModule("/src/routeState.ts");
  const titles = () => [...document.querySelectorAll(".article-grid .article-card h2")].map((heading) => heading.textContent);
  await waitFor(() => assert.equal(titles().length, 3));
  for (const query of ["tag=alpha", "series=" + encodeURIComponent("示例系列")]) {
    await act(async () => go("/posts?" + query));
    await waitFor(() => assert.equal(titles().length, 3));
    await act(async () => document.querySelector('nav[aria-label="主导航"] a[href="/posts"]').click());
    await waitFor(() => assert.equal(titles().length, 4));
    assert.equal(document.querySelector(".active-filter-summary"), null);
    assert.equal(location.search, "");
  }
  await traverse("back");
  await waitFor(() => assert.equal(titles().length, 3));
  await act(async () => document.querySelector('.article-type-tabs button[title="记录"]').click());
  await waitFor(() => assert.deepEqual(titles(), ["first", "middle"]));
  let scroll = 360;
  Object.defineProperty(window, "scrollY", { configurable: true, get: () => scroll });
  Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: 2000 });
  window.scrollTo = (options) => { scroll = options.top; };
  const source = location.pathname + location.search;
  await act(async () => document.querySelector('.article-grid a[href="/post/middle"]').click());
  await waitFor(() => assert.equal(document.querySelector(".article-intro-copy h1")?.textContent, "middle"));
  assert.equal(routeScrollPositions.get(source), 360);
  await act(async () => button("返回").click());
  await waitFor(() => assert.deepEqual(titles(), ["first", "middle"]));
  await waitFor(() => assert.equal(scroll, 360));
  assert.equal(location.pathname + location.search, source);
  assert.equal(document.querySelector('.article-type-tabs [aria-selected="true"]')?.textContent, "记录");
  await act(async () => button("文章归档").click());
  await waitFor(() => assert.ok(document.querySelector(".article-index--archive")));
  assert.equal(location.search, "?view=archive");
  await act(async () => document.querySelector('nav[aria-label="主导航"] a[href="/posts"]').click());
  await waitFor(() => assert.ok(document.querySelector(".article-grid")));
  assert.equal(location.search, "");
});

async function mountPostIndex(query, chunks) {
  harness.installDom("/posts" + (query ? "?" + query : ""));
  let idle;
  window.requestIdleCallback = (callback) => { idle = callback; return 1; };
  const server = await harness.createCustomServer({});
  const { contentManifest } = await server.ssrLoadModule("/functions/_generated/content-metadata.js");
  contentManifest.collections.post.pageChunkCount = chunks.length;
  contentManifest.collections.post.count = chunks.flat().length;
  globalThis.fetch = async (input) => {
    const match = String(input).match(/\/pages\/post\/(\d+)\.json$/u);
    if (!match) throw new Error("Unexpected request: " + input);
    return Response.json(chunks[Number(match[1])]);
  };
  const { PostsPage } = await server.ssrLoadModule("/src/pages/PostsPage.tsx");
  await harness.mountComponent(createElement(Suspense, { fallback: null },
    createElement(PostsPage, { query, stats: {}, onStatsTargets() {} })));
  await waitFor(() => assert.ok(document.querySelector(".article-grid")));
  return () => {
    assert.ok(idle, "the next chunk is scheduled");
    return idle();
  };
}

function indexPost(slug, category = "记录", extra = {}) {
  return { slug, title: slug, category, date: "2026-09-29", tags: [], series: null,
    featured: false, firstParagraph: "", wordCount: 0, outline: [], ...extra };
}

function indexTitles() {
  return [...document.querySelectorAll(".article-grid .article-card h2")].map((heading) => heading.textContent);
}

test("URL filters remain active across late chunks and invalid filters clear after load", async (t) => {
  for (const [name, query, chunks, switchCategory, expectedTitles, expectedParam] of [
    ["tag", "tag=rare", [Array.from({ length: 50 }, (_, index) => indexPost("post-" + index)), [indexPost("last", "记录", { tags: ["rare"] })]], true, ["last"], ["tag", "rare"]],
    ["series", "series=rare-series", [Array.from({ length: 50 }, (_, index) => indexPost("post-" + index)), [indexPost("last", "记录", { series: "rare-series" })]], true, ["last"], ["series", "rare-series"]],
    ["invalid", "tag=missing&series=missing", [[indexPost("first")], [indexPost("last")]], false, ["first", "last"], null],
  ]) {
    await t.test(name, async () => {
      try {
        const loadNext = await mountPostIndex(query, chunks);
        if (switchCategory) await act(async () => document.querySelector('.article-type-tabs button[title="记录"]').click());
        assert.equal(document.querySelector('.article-grid [role="status"]')?.textContent, "正在加载文章…");
        await act(async () => { await loadNext(); });
        assert.deepEqual(indexTitles(), expectedTitles);
        if (expectedParam) assert.equal(new URLSearchParams(location.search).get(expectedParam[0]), expectedParam[1]);
        else assert.equal(document.querySelector(".active-filter-summary"), null);
      } finally {
        await harness.cleanupAfterEach();
      }
    });
  }
});

test("changing category cancels a pending page change from the previous category", async (t) => {
  await mountPostIndex("", [Array.from({ length: 12 }, (_, index) => indexPost("post-" + index))]);
  const pending = new Map();
  let sequence = 0;
  t.mock.method(window, "setTimeout", (callback) => {
    const id = ++sequence;
    pending.set(id, callback);
    return id;
  });
  t.mock.method(window, "clearTimeout", (id) => pending.delete(id));
  t.mock.method(window, "requestAnimationFrame", () => 0);
  const advance = () => act(async () => {
    for (const [id, callback] of [...pending]) if (pending.delete(id)) callback();
  });
  const secondPage = () => document.querySelector('button[aria-label="第 2 页"]').click();
  await act(async () => secondPage());
  await act(async () => document.querySelector('.article-type-tabs button[title="记录"]').click());
  await advance();
  assert.equal(indexTitles()[0], "post-0");
  await act(async () => secondPage());
  await advance();
  assert.equal(indexTitles()[0], "post-6");
});

test("series navigation uses generated facets for the current chapter and both boundaries", async () => {
  harness.installDom("/post/middle");
  await harness.mountFixture();
  await waitFor(() => assert.equal(document.querySelector(".series-navigation em")?.textContent, "2 / 3"));
  assert.equal(document.querySelector(".series-navigation a:first-child")?.getAttribute("href"), "/post/first");
  assert.equal(document.querySelector(".series-navigation a:last-child")?.getAttribute("href"), "/post/last");
  await act(async () => document.querySelector('.series-navigation a[href="/post/first"]').click());
  await waitFor(() => assert.equal(document.querySelector(".series-navigation em")?.textContent, "1 / 3"));
  assert.match(document.querySelector(".series-navigation .is-disabled")?.textContent, /这是第一章/u);
  await act(async () => document.querySelector('.series-navigation a[href="/post/middle"]').click());
  await waitFor(() => assert.equal(document.querySelector(".series-navigation em")?.textContent, "2 / 3"));
  await act(async () => document.querySelector('.series-navigation a[href="/post/last"]').click());
  await waitFor(() => assert.equal(document.querySelector(".series-navigation em")?.textContent, "3 / 3"));
  assert.match(document.querySelector(".series-navigation .is-disabled")?.textContent, /已经读到最后/u);
});

test("navigation loads content on press and commits the target hero while content is pending", async () => {
  const { contentManifest } = await harness.viteServer.ssrLoadModule("/functions/_generated/content-metadata.js");
  const descriptor = contentManifest.collections.post;
  const previous = descriptor.pageChunkCount;
  descriptor.pageChunkCount = 1;
  const { document } = harness.installDom("/");
  const requests = installFetch({ posts: "stall" });
  try {
    await harness.mountApp();
    const link = await waitFor(() => document.querySelector('nav[aria-label="主导航"] a[href="/posts"]'));
    await act(async () => link.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    assert.equal(requests.filter((path) => path.includes("/content/pages/post/")).length, 0, "hover must not start a collection content request");
    await act(async () => link.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    await waitFor(() => assert.equal(requests.filter((path) => path.includes("/content/pages/post/")).length, 1));
    await act(async () => link.click());
    assert.equal(window.location.pathname, "/posts");
    assert.equal(document.querySelector(".inner-hero h1")?.textContent, "文章");
    assert.ok(link.classList.contains("active"));
    assert.equal(document.querySelector(".app-error-boundary"), null);
  } finally {
    descriptor.pageChunkCount = previous;
  }
});

for (const failure of ["read", "write"]) {
  test(`theme and glass controls remain usable when storage ${failure} fails`, async () => {
    const { document } = harness.installDom("/");
    installFetch();
    if (failure === "read") {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() { throw new DOMException("Storage blocked", "SecurityError"); },
      });
    } else {
      globalThis.localStorage = {
        getItem: () => null,
        setItem() { throw new DOMException("Storage full", "QuotaExceededError"); },
      };
    }

    await harness.mountApp();
    const { dataset } = document.documentElement;
    assert.equal(dataset.theme, "light");
    assert.equal(dataset.glass, "on");
    await act(async () => document.querySelector('[aria-label="切换主题"]').click());
    await waitFor(() => assert.equal(dataset.theme, "dark"));
    await act(async () => document.querySelector('[aria-label="打开显示设置"]').click());
    await waitFor(() => assert.ok(document.querySelector('[aria-label="显示设置"] [aria-pressed]')));
    await act(async () => document.querySelector('[aria-label="显示设置"] [aria-pressed]').click());
    assert.equal(dataset.glass, "off");
  });
}

test("music cards omit play buttons for non-Meting URLs and MusicStage handles trailing slashes", async () => {
  harness.installDom("/music/songs/example/");
  const [{ MusicRecord }, { MusicStage }, { musicSession }] = await Promise.all([
    harness.viteServer.ssrLoadModule("/src/components/MusicRecord.tsx"),
    harness.viteServer.ssrLoadModule("/src/components/MusicStage.tsx"),
    harness.viteServer.ssrLoadModule("/src/musicSession.ts"),
  ]);
  const externalEntry = {
    slug: "external",
    section: "songs",
    sourceTitle: "外部曲目",
    title: "",
    date: "2026-01-01",
    url: "https://example.com/listen/external",
    featured: false,
    firstParagraph: "",
    wordCount: 0,
  };
  await harness.mountComponent(createElement(MusicRecord, { entry: externalEntry }));
  assert.equal(document.querySelector(".music-record > button"), null, "external links must not render an inert play button");

  const loaded = [];
  const originalLoad = musicSession.load;
  musicSession.load = async (entry) => { loaded.push(entry.slug); };
  try {
    const playableEntry = {
      ...externalEntry,
      slug: "example",
      url: "https://music.163.com/song?id=27557102",
    };
    await act(async () => harness.mountedRoot.render(createElement(MusicStage, { seed: playableEntry })));
    assert.deepEqual(loaded, ["example"]);
  } finally {
    musicSession.load = originalLoad;
    musicSession.stop();
  }
});
