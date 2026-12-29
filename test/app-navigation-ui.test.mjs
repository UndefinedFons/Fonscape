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

test("music shelf opens a detail and returns to the complete shelf", async () => {
  harness.installDom("/music");
  const oldAudioDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Audio");
  const metricsPrototype = HTMLElement.prototype;
  const metricNames = ["offsetLeft", "offsetTop", "offsetWidth", "offsetHeight", "animate"];
  const oldMetrics = new Map(metricNames.map((name) => [name, Object.getOwnPropertyDescriptor(metricsPrototype, name)]));
  const animations = [];
  Object.defineProperties(metricsPrototype, {
    offsetLeft: { configurable: true, get() { return 0; } },
    offsetTop: { configurable: true, get() { return 0; } },
    offsetWidth: { configurable: true, get() { return this.classList?.contains("music-record") ? this.classList.contains("is-playing") ? 140 : 100 : 0; } },
    offsetHeight: { configurable: true, get() { return this.classList?.contains("music-record") ? this.classList.contains("is-playing") ? 120 : 100 : 0; } },
    animate: {
      configurable: true,
      value(frames, options) {
        const animation = { element: this, frames, options, cancelCalls: 0, cancel() { this.cancelCalls += 1; } };
        animations.push(animation);
        return animation;
      },
    },
  });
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
  let fixtureFetch;
  let musicSession;
  try {
    const fixtureServer = await harness.mountFixture();
    fixtureFetch = globalThis.fetch;
    const module = await fixtureServer.ssrLoadModule("/src/musicSession.ts");
    musicSession = module.musicSession;
    await act(async () => musicSession.stop());
    globalThis.Audio = AudioFixture;
    globalThis.fetch = async (input, options) => {
      const requestUrl = String(input);
      if (requestUrl.includes("/api/music/library?")) return makeResponse({ truncated: false, tracks: [1, 2, 3].map((id) => ({ id: String(id), source: "netease", title: `Track ${id}`, artist: `Artist ${id}`, cover: "", src: `/audio/${id}`, lyricUrl: `/lyrics/${id}` })) });
      if (requestUrl.includes("/lyrics/")) return makeResponse({ lyric: "", translation: "" });
      return fixtureFetch(input, options);
    };

    await waitFor(() => assert.ok(document.querySelector('a[aria-label="聆听 album"]')));
    assert.equal(document.querySelector('[aria-label="音乐播放器"]'), null);
    assert.equal(document.querySelector('[role="tablist"][aria-label="音乐分类"]'), null);
    const seed = { title: "album", sourceTitle: "album", sourceMeta: "Artist", kind: "专辑", section: "albums", slug: "album", date: "2026-10-02", wordCount: 0, firstParagraph: "", image: "", url: "https://music.163.com/album?id=123" };
    await act(async () => musicSession.load(seed));
    await waitFor(() => assert.equal(document.querySelector('button[aria-label="暂停 album"]')?.getAttribute("aria-pressed"), "true"));
    const card = document.querySelector(".music-record");
    const playbackAnimation = animations.at(-1);
    assert.equal(animations.length, 1, "starting playback animates the changed card size");
    assert.equal(playbackAnimation.element, card);
    assert.equal(playbackAnimation.options.duration, 520);

    const audio = audios.at(-1);
    audio.currentTime = 12;
    await act(async () => audio.emit("timeupdate"));
    assert.equal(musicSession.getSnapshot().time, 12);
    assert.equal(playbackAnimation.cancelCalls, 0, "time updates must not cancel the active size animation");
    assert.equal(animations.length, 1);

    await act(async () => document.querySelector('button[aria-label="暂停 album"]').click());
    await waitFor(() => assert.equal(document.querySelector('button[aria-label="播放 album"]')?.getAttribute("aria-pressed"), "false"));
    assert.equal(playbackAnimation.cancelCalls, 1);
    assert.equal(animations.length, 2, "pausing starts a new animation for the shrinking card");
    assert.match(animations.at(-1).frames[0].transform, /scale\(1\.4,1\.2\)/u);

    await act(async () => document.querySelector('a[aria-label="聆听 album"]').click());
    await waitFor(() => assert.equal(document.querySelector(".article-intro-copy h1")?.textContent, "album note"));
    await act(async () => button("返回").click());
    await waitFor(() => assert.ok(document.querySelector('a[aria-label="聆听 album"]')));
    assert.equal(location.pathname, "/music");
  } finally {
    await act(async () => musicSession?.stop());
    if (fixtureFetch) globalThis.fetch = fixtureFetch;
    if (oldAudioDescriptor) Object.defineProperty(globalThis, "Audio", oldAudioDescriptor);
    else delete globalThis.Audio;
    for (const name of metricNames) {
      const descriptor = oldMetrics.get(name);
      if (descriptor) Object.defineProperty(metricsPrototype, name, descriptor);
      else delete metricsPrototype[name];
    }
  }
});

test("music playback continues outside the music section until explicitly stopped", async () => {
  harness.installDom("/music/albums/test-album");
  const matchMedia = window.matchMedia;
  window.matchMedia = (query) => query === "(prefers-reduced-motion: reduce)"
    ? { matches: true, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }
    : matchMedia(query);
  const oldAudio = globalThis.Audio;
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
  globalThis.Audio = AudioFixture;
  HTMLElement.prototype.scrollIntoView = () => {};
  const libraryRequests = [];
  globalThis.fetch = async (url) => {
    const requestUrl = String(url);
    if (requestUrl.includes("lyrics")) return makeResponse({ lyric: "", translation: "" });
    if (requestUrl.includes("/api/music/library?")) libraryRequests.push(requestUrl);
    return makeResponse({ truncated: false, tracks: [1, 2, 3].map((id) => ({ id: String(id), source: "netease", title: `Track ${id}`, artist: "Artist", cover: "", src: `/audio/${id}`, lyricUrl: `/lyrics/${id}` })) });
  };
  const [{ MusicStage }, { MusicRecord }, { musicSession }] = await Promise.all([
    harness.viteServer.ssrLoadModule("/src/components/MusicStage.tsx"),
    harness.viteServer.ssrLoadModule("/src/components/MusicRecord.tsx"),
    harness.viteServer.ssrLoadModule("/src/musicSession.ts"),
  ]);
  musicSession.stop();
  try {
    const seed = { title: "Album", sourceTitle: "Album", sourceMeta: "Artist", kind: "专辑", section: "albums", slug: "test-album", date: "2026-10-02", wordCount: 0, firstParagraph: "", image: "", url: "https://music.163.com/album?id=123" };
    const mountedRoot = await harness.mountComponent(createElement(MusicStage, { seed }));
    await waitFor(() => assert.equal(document.querySelector("h2")?.textContent, "Track 1"));
    assert.equal(audios.at(-1).paused, false, "entering the detail attempts playback directly");
    assert.equal(document.querySelector('a[aria-label="前往音乐平台收听"]'), null);
    assert.equal(document.body.textContent.includes("已暂停"), false);
    assert.equal(document.querySelector(".music-stage-story header button"), null);
    await act(async () => musicSession.setVolume(.4));
    await act(async () => document.querySelector('button[aria-label="静音"]').click());
    assert.equal(musicSession.getSnapshot().volume, 0);
    assert.equal(audios.at(-1).volume, 0);
    await act(async () => document.querySelector('button[aria-label="恢复满音量"]').click());
    assert.equal(musicSession.getSnapshot().volume, 1);
    assert.equal(audios.at(-1).volume, 1);
    await act(async () => document.querySelector('button[aria-label="顺序播放，切换播放模式"]').click());
    assert.equal(musicSession.getSnapshot().repeat, true);
    await act(async () => document.querySelector('button[aria-label="单曲循环，切换播放模式"]').click());
    assert.equal(musicSession.getSnapshot().shuffle, true);
    assert.equal(musicSession.getSnapshot().repeat, false);
    await act(async () => document.querySelector('button[aria-label="随机播放，切换播放模式"]').click());
    assert.equal(musicSession.getSnapshot().shuffle, false);
    await act(async () => document.querySelector('button[aria-label="选择曲目，当前第 1 首，共 3 首"]').click());
    assert.ok(document.querySelector('[role="dialog"][aria-modal="true"]'));
    const trackList = document.querySelector('[aria-label="播放队列"]');
    const scrollRail = document.querySelector('[role="scrollbar"][aria-label="播放队列滚动条"]');
    const scrollThumb = scrollRail.querySelector("span");
    Object.defineProperties(trackList, { clientHeight: { value: 136 }, scrollHeight: { value: 204 } });
    Object.defineProperty(scrollRail, "clientHeight", { value: 136 });
    scrollRail.getBoundingClientRect = () => ({ top: 10, height: 136 });
    scrollThumb.getBoundingClientRect = () => ({ top: 10 + trackList.scrollTop / 68 * 45, bottom: 101 + trackList.scrollTop / 68 * 45 });
    await act(async () => trackList.dispatchEvent(new Event("scroll")));
    await waitFor(() => assert.equal(scrollRail.getAttribute("aria-valuemax"), "68"));
    await act(async () => scrollRail.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    assert.equal(trackList.scrollTop, 68);
    await act(async () => scrollRail.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })));
    assert.equal(trackList.scrollTop, 0);
    const pointer = (type, clientY) => {
      const event = new MouseEvent(type, { clientY, button: 0, bubbles: true });
      Object.defineProperty(event, "pointerId", { value: 1 });
      return event;
    };
    await act(async () => {
      scrollRail.dispatchEvent(pointer("pointerdown", 30));
      scrollRail.dispatchEvent(pointer("pointermove", 75));
      scrollRail.dispatchEvent(pointer("pointerup", 75));
    });
    assert.equal(trackList.scrollTop, 68, "dragging the custom thumb reaches the bottom of the queue");
    await act(async () => [...document.querySelectorAll('[aria-label="播放队列"] button')].find((node) => node.textContent.includes("Track 3")).click());
    await waitFor(() => assert.equal(document.querySelector(".music-stage-record h2")?.textContent, "Track 3"));
    await waitFor(() => assert.equal(document.querySelector('[role="dialog"]'), null));
    await act(async () => {
      history.pushState({}, "", "/music");
      window.dispatchEvent(new Event("fonscape:navigate"));
      mountedRoot.render(createElement(MusicRecord, { entry: seed }));
    });
    await waitFor(() => assert.equal(document.querySelector(".music-record-copy h3")?.textContent, "Track 3"));
    assert.equal(audios.at(-1).paused, false, "returning to the music shelf keeps the selected track playing");
    assert.equal(audios.at(-1).src, "/audio/3");
    await act(async () => {
      history.pushState({}, "", "/music/albums/test-album");
      window.dispatchEvent(new Event("fonscape:navigate"));
      mountedRoot.render(createElement(MusicStage, { seed }));
    });
    await waitFor(() => assert.equal(document.querySelector(".music-stage-record h2")?.textContent, "Track 3"));
    assert.equal(libraryRequests.length, 1);
    const audioCountBeforeStop = audios.length;
    await act(async () => musicSession.stop());
    await waitFor(() => {
      assert.equal(musicSession.getSnapshot().entry, null);
      assert.equal(document.querySelector(".music-stage-record h2")?.textContent, "Album");
      assert.equal(audios.at(-1).src, "");
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(audios.length, audioCountBeforeStop, "stopping on the detail route must not allocate another audio element");
    assert.equal(libraryRequests.length, 1, "stopping on the detail route must not reload the library");
    await act(async () => {
      history.pushState({}, "", "/music");
      window.dispatchEvent(new Event("fonscape:navigate"));
      mountedRoot.render(createElement(MusicRecord, { entry: seed }));
    });
    await act(async () => document.querySelector('button[aria-label="播放 Album"]').click());
    await waitFor(() => assert.equal(document.querySelector('button[aria-label="暂停 Album"]')?.getAttribute("aria-pressed"), "true"));
    assert.equal(location.pathname, "/music");
    assert.equal(audios.at(-1).paused, false, "playing from the shelf starts audio after an explicit stop");
    assert.equal(audios.at(-1).src, "/audio/1");
    assert.equal(libraryRequests.length, 2);
    await act(async () => {
      history.pushState({}, "", "/posts");
      window.dispatchEvent(new Event("fonscape:navigate"));
    });
    assert.equal(location.pathname, "/posts");
    assert.equal(audios.at(-1).paused, false, "leaving the music section keeps global playback active");
    assert.equal(musicSession.getSnapshot().playing, true);
    assert.equal(document.querySelector('button[aria-label="暂停 Album"]')?.getAttribute("aria-pressed"), "true");
    await act(async () => musicSession.stop());
    assert.equal(audios.at(-1).paused, true);
    assert.equal(audios.at(-1).src, "");
    assert.equal(musicSession.getSnapshot().playing, false);
  } finally {
    if (harness.mountedRoot) {
      await act(async () => harness.mountedRoot.unmount());
      harness.mountedRoot = null;
    }
    musicSession.stop();
    globalThis.Audio = oldAudio;
  }
});

test("music shelf play control toggles playback without navigating and its cover keeps the detail link", async () => {
  harness.installDom("/music");
  const oldAudio = globalThis.Audio;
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
  globalThis.Audio = AudioFixture;
  globalThis.fetch = async (url) => makeResponse(String(url).includes("lyrics")
    ? { lyric: "", translation: "" }
    : { truncated: false, tracks: [1, 2, 3].map((id) => ({ id: String(id), source: "netease", title: `Track ${id}`, artist: `Artist ${id}`, cover: "", src: `/audio/${id}`, lyricUrl: `/lyrics/${id}` })) });
  const [{ MusicRecord }, { musicSession }] = await Promise.all([
    harness.viteServer.ssrLoadModule("/src/components/MusicRecord.tsx"),
    harness.viteServer.ssrLoadModule("/src/musicSession.ts"),
  ]);
  musicSession.stop();
  try {
    const entry = { title: "Album note", sourceTitle: "Album", sourceMeta: "Artist", kind: "专辑", section: "albums", slug: "test-album", date: "2026-10-02", wordCount: 0, firstParagraph: "", image: "/assets/cover.webp", url: "https://music.163.com/album?id=123" };
    await harness.mountComponent(createElement(MusicRecord, { entry }));
    const cover = document.querySelector("a.music-record-art");
    assert.equal(cover?.getAttribute("href"), "/music/albums/test-album");
    assert.equal(document.querySelector('button[aria-label="播放 Album"]')?.getAttribute("aria-pressed"), "false");

    await act(async () => document.querySelector('button[aria-label="播放 Album"]').click());
    await waitFor(() => assert.equal(document.querySelector('button[aria-label="暂停 Album"]')?.getAttribute("aria-pressed"), "true"));
    assert.equal(location.pathname, "/music", "playing from the shelf does not open the detail route");
    assert.equal(cover.getAttribute("href"), "/music/albums/test-album");
    await act(async () => musicSession.selectTrack(2));
    await waitFor(() => {
      assert.equal(document.querySelector(".music-record-copy h3")?.textContent, "Track 3");
      assert.equal(document.querySelector(".music-record-copy p")?.textContent, "Artist 3");
    });

    await act(async () => document.querySelector('button[aria-label="暂停 Album"]').click());
    await waitFor(() => {
      assert.equal(document.querySelector('button[aria-label="播放 Album"]')?.getAttribute("aria-pressed"), "false");
      assert.equal(document.querySelector(".music-record-copy h3")?.textContent, "Album");
      assert.equal(document.querySelector(".music-record-copy p")?.textContent, "Artist");
    });
    assert.equal(audios.at(-1).paused, true, "the pause control pauses the audio element");
    assert.equal(location.pathname, "/music");

    await act(async () => document.querySelector('button[aria-label="播放 Album"]').click());
    await waitFor(() => {
      assert.equal(document.querySelector('button[aria-label="暂停 Album"]')?.getAttribute("aria-pressed"), "true");
      assert.equal(document.querySelector(".music-record-copy h3")?.textContent, "Track 3");
      assert.equal(document.querySelector(".music-record-copy p")?.textContent, "Artist 3");
    });
    assert.equal(audios.at(-1).paused, false);
    assert.equal(location.pathname, "/music");
  } finally {
    if (harness.mountedRoot) {
      await act(async () => harness.mountedRoot.unmount());
      harness.mountedRoot = null;
    }
    musicSession.stop();
    globalThis.Audio = oldAudio;
  }
});

test("global music mini player seeks and pauses without discarding its queue", async () => {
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
  let trackCount = 1;
  globalThis.fetch = async (url) => makeResponse(String(url).includes("lyrics")
    ? { lyric: "", translation: "" }
    : { truncated: false, tracks: Array.from({ length: trackCount }, (_, index) => ({ id: String(index + 1), source: "netease", title: `Track ${index + 1}`, artist: "Artist", cover: "", src: `/audio/${index + 1}`, lyricUrl: `/lyrics/${index + 1}` })) });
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
    assert.ok(timeline);
    assert.equal(timeline.disabled, false);
    await setInputValue(timeline, "27");
    assert.equal(audio.currentTime, 27);
    assert.equal(musicSession.getSnapshot().time, 27);

    assert.equal(document.querySelector('button[aria-label="关闭全局音乐播放器"]'), null);
    await act(async () => document.querySelector('button[aria-label="暂停全局音乐"]').click());
    assert.equal(audio.paused, true);
    assert.equal(musicSession.getSnapshot().time, 27);
    assert.equal(musicSession.getSnapshot().entry.slug, "test-album");
    assert.ok(document.querySelector(".music-mini-player"));
    await act(async () => document.querySelector('button[aria-label="播放全局音乐"]').click());
    assert.equal(audio.paused, false);
    assert.equal(audios.length, 1, "resume uses the existing audio and position");
    assert.equal(document.querySelector('a[aria-label="查看正在播放的音乐详情"]')?.getAttribute("href"), "/music/albums/test-album");
    assert.equal(document.querySelector(".music-mini-player__mode"), null, "single tracks hide playback-mode selection");
    const volumeToggle = document.querySelector('.music-mini-player__volume button');
    assert.equal(volumeToggle.getAttribute("aria-expanded"), "false");
    await act(async () => volumeToggle.click());
    assert.equal(volumeToggle.getAttribute("aria-expanded"), "true");
    assert.equal(document.querySelector(".music-mini-player__transport").hasAttribute("inert"), true, "expanded volume takes the transport space without leaving hidden controls focusable");
    const volume = document.querySelector('input[aria-label="音乐音量"]');
    await setInputValue(volume, ".37");
    assert.equal(audio.volume, .37);
    await setInputValue(volume, "0");
    assert.equal(audio.volume, 0);
    await setInputValue(volume, "1");
    assert.equal(audio.volume, 1);
    await act(async () => volumeToggle.click());
    assert.equal(volumeToggle.getAttribute("aria-expanded"), "false");
    assert.equal(document.querySelector(".music-mini-player__transport").hasAttribute("inert"), false);
    assert.equal(audio.volume, 1, "collapsing the slider retains the selected volume");
    trackCount = 3;
    await act(async () => musicSession.load(entry));
    await act(async () => document.querySelector('button[aria-label="顺序播放，切换播放模式"]').click());
    assert.equal(musicSession.getSnapshot().repeat, true);
    await act(async () => document.querySelector('button[aria-label="单曲循环，切换播放模式"]').click());
    assert.equal(musicSession.getSnapshot().shuffle, true);
    assert.equal(musicSession.getSnapshot().repeat, false);
    await act(async () => document.querySelector('button[aria-label="随机播放，切换播放模式"]').click());
    assert.equal(musicSession.getSnapshot().shuffle, false);
    const cover = document.querySelector('a[aria-label="查看正在播放的音乐详情"]');
    cover.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await act(async () => cover.click());
    assert.equal(document.querySelector(".music-mini-player__desktop").getAttribute("aria-hidden"), "true", "cover navigation dismisses the mini player");
    await act(async () => document.querySelector(".main-nav-music").dispatchEvent(new Event("pointerleave")));
    assert.equal(document.querySelector(".music-mini-player__desktop").getAttribute("aria-hidden"), "true", "the close-induced pointerleave cannot reopen the player");
    await act(async () => document.querySelector(".main-nav-music>a").dispatchEvent(new Event("pointerenter")));
    assert.equal(document.querySelector(".music-mini-player__desktop").getAttribute("aria-hidden"), null, "a fresh pointer entry can reopen the player");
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

for (const [parameter, value, match] of [
  ["tag", "rare", { tags: ["rare"] }],
  ["series", "rare-series", { series: "rare-series" }],
]) {
  test(`a URL ${parameter} remains active when changing category before its chunk arrives`, async () => {
    const firstChunk = Array.from({ length: 50 }, (_, index) => indexPost("post-" + index));
    const secondChunk = [indexPost("last", "记录", match)];
    const loadNext = await mountPostIndex(new URLSearchParams({ [parameter]: value }).toString(), [firstChunk, secondChunk]);
    await act(async () => document.querySelector('.article-type-tabs button[title="记录"]').click());
    assert.equal(document.querySelector('.article-grid [role="status"]')?.textContent, "正在加载文章…");
    await act(async () => { await loadNext(); });
    assert.deepEqual(indexTitles(), ["last"]);
    assert.equal(new URLSearchParams(location.search).get(parameter), value);
  });
}

test("an invalid URL filter is ignored after the collection finishes loading", async () => {
  const loadNext = await mountPostIndex("tag=missing&series=missing", [[indexPost("first")], [indexPost("last")]]);
  assert.equal(document.querySelector('.article-grid [role="status"]')?.textContent, "正在加载文章…");
  await act(async () => { await loadNext(); });
  assert.deepEqual(indexTitles(), ["first", "last"]);
  assert.equal(document.querySelector(".active-filter-summary"), null);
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
