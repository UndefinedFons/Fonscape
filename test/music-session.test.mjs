import assert from "node:assert/strict";
import test from "node:test";
import { acquireAudio, activateAudio, releaseAudio, primeArticleAudio, stopArticleAudio } from "../src/articleAudio.ts";
import { createMusicSession } from "../src/musicSession.ts";
import { fetchLiveMusicMetadata, mergeLiveMusicMetadata, resetMusicLiveMetadataCache } from "../src/musicLiveMetadata.ts";
import { parseMusicLyrics, activeLyricIndex, centerLyricLine } from "../src/musicLyrics.ts";

class AudioFixture {
  static instances = [];
  constructor(src) {
    this.src = src;
    this.paused = true;
    this.ended = false;
    this.currentTime = 0;
    this.duration = 90;
    this.volume = 1;
    this.listeners = new Map();
    AudioFixture.instances.push(this);
  }
  load() {}
  removeAttribute(name) { if (name === "src") this.src = ""; }
  addEventListener(event, listener) { this.listeners.set(event, listener); }
  removeEventListener(event) { this.listeners.delete(event); }
  emit(event) { this.listeners.get(event)?.(); }
  async play() { this.paused = false; this.emit("play"); }
  pause() { this.paused = true; this.emit("pause"); }
}

const entry = (id) => ({ title: `Song ${id}`, slug: id, kind: "歌曲", section: "songs", date: "2026-10-02", url: `https://music.163.com/song?id=${id}` });
const tracks = (id, count = 3) => Array.from({ length: count }, (_, index) => ({
  id: `${id}-${index}`,
  source: "netease",
  title: `Track ${index}`,
  artist: "Artist",
  cover: "",
  src: `/audio/${id}-${index}`,
  lyricUrl: `/lyrics/${id}-${index}`,
}));

test("timed lyrics sort repeated timestamps, apply offset, pair translation, and center inside viewport", () => {
  const lines = parseMusicLyrics("[offset:-500]\n[00:20.00]Later\n[00:02.00][00:10.50]Early\n[ar:Artist]\n[00:30.00]", "[00:01.50]译文\n[00:19.50]稍后");
  assert.deepEqual(lines, [{ time: 1.5, text: "Early", translation: "译文" }, { time: 10, text: "Early" }, { time: 19.5, text: "Later", translation: "稍后" }]);
  assert.equal(activeLyricIndex(lines, 1), -1);
  assert.equal(activeLyricIndex(lines, 10.1), 1);
  assert.equal(activeLyricIndex(lines, 20), 2);
  assert.deepEqual(parseMusicLyrics("[ar:Artist]\n纯音乐"), []);

  const scrolls = [];
  const container = { scrollTop: 360, clientHeight: 250, getBoundingClientRect: () => ({ top: -120 }), scrollTo: (options) => scrolls.push(options) };
  const line = { clientHeight: 62, getBoundingClientRect: () => ({ top: 130 }) };
  centerLyricLine(container, line, false);
  container.getBoundingClientRect = () => ({ top: 500 });
  line.getBoundingClientRect = () => ({ top: 750 });
  centerLyricLine(container, line, true);
  assert.deepEqual(scrolls, [{ top: 516, behavior: "smooth" }, { top: 516, behavior: "instant" }]);
});

test("music queue advances, seeks, toggles repeat/shuffle exclusively, and cleans up on stop", async () => {
  const previousAudio = globalThis.Audio;
  const previousFetch = globalThis.fetch;
  const previousRandom = Math.random;
  globalThis.Audio = AudioFixture;
  globalThis.fetch = async (url) => new Response(JSON.stringify(
    String(url).startsWith("/lyrics/") ? { lyric: "", translation: "" } : { tracks: tracks("1", 3), truncated: false },
  ), { headers: { "Content-Type": "application/json" } });
  const session = createMusicSession();
  try {
    await session.load(entry("1"));
    assert.equal(session.getSnapshot().playing, true);
    const first = AudioFixture.instances.at(-1);
    first.emit("loadedmetadata");
    session.seek(120);
    assert.equal(first.currentTime, 90);
    session.setVolume(0.25);
    assert.equal(first.volume, 0.25);
    session.toggle();
    assert.equal(session.getSnapshot().playing, false);
    first.emit("ended");
    assert.equal(session.getSnapshot().index, 1);
    assert.equal(first.listeners.size, 0);
    assert.equal(first.src, "");

    const second = AudioFixture.instances.at(-1);
    assert.equal(second.volume, 0.25);
    session.toggleRepeat();
    assert.equal(session.getSnapshot().repeat, true);
    second.currentTime = 90;
    second.emit("ended");
    assert.equal(second.currentTime, 0);
    assert.equal(session.getSnapshot().index, 1);

    session.toggleShuffle();
    assert.equal(session.getSnapshot().repeat, false);
    assert.equal(session.getSnapshot().shuffle, true);
    Math.random = () => 0.999;
    session.nextTrack();
    assert.notEqual(session.getSnapshot().index, 1);

    session.stop();
    assert.equal(AudioFixture.instances.at(-1).paused, true);
    assert.equal(AudioFixture.instances.at(-1).src, "");
    assert.equal(AudioFixture.instances.at(-1).listeners.size, 0);
    assert.deepEqual(session.getSnapshot().tracks, []);
  } finally {
    session.stop();
    Math.random = previousRandom;
    globalThis.Audio = previousAudio;
    globalThis.fetch = previousFetch;
  }
});

test("abandoned library requests cannot replace newer selections and autoplay rejection stays silent", async () => {
  const previousAudio = globalThis.Audio;
  const previousFetch = globalThis.fetch;
  globalThis.Audio = AudioFixture;
  let finishFirst;
  let firstSignal;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("/lyrics/")) return new Response(null, { status: 502 });
    if (String(url).endsWith("id=1")) {
      firstSignal = init.signal;
      return new Promise((resolve) => { finishFirst = resolve; });
    }
    return new Response(JSON.stringify({ tracks: tracks("2", 1), truncated: false }));
  };
  const session = createMusicSession();
  try {
    const abandoned = session.load(entry("1"));
    await session.load(entry("2"));
    assert.equal(firstSignal.aborted, true);
    finishFirst(new Response(JSON.stringify({ tracks: tracks("1", 2), truncated: false })));
    await abandoned;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(session.getSnapshot().entry.slug, "2");
    assert.equal(session.getSnapshot().lyricStatus, "error");

    const audio = AudioFixture.instances.at(-1);
    session.toggleShuffle();
    assert.equal(session.getSnapshot().shuffle, false, "single-track queues cannot enable shuffle");
    audio.currentTime = 90;
    audio.emit("ended");
    assert.equal(audio.currentTime, 0);
    session.toggle();
    audio.play = async () => { throw new Error("NotAllowedError"); };
    session.toggle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(session.getSnapshot().error, "");
    assert.equal(session.getSnapshot().playing, false);
  } finally {
    session.stop();
    globalThis.Audio = previousAudio;
    globalThis.fetch = previousFetch;
  }
});

test("global music and article accompaniment stay mutually exclusive across switches", async () => {
  const previousAudio = globalThis.Audio;
  globalThis.Audio = AudioFixture;
  const music = acquireAudio({ src: "/global.mp3" }, "music");
  try {
    activateAudio(music);
    await music.play();
    music.currentTime = 35;
    primeArticleAudio({ src: "/article.mp3" });
    const article = AudioFixture.instances.at(-1);
    assert.equal(music.paused, true);
    assert.equal(music.currentTime, 35);
    assert.equal(article.paused, false);
    activateAudio(music);
    await music.play();
    assert.equal(article.paused, true);
    stopArticleAudio();
    assert.equal(music.paused, false);
  } finally {
    releaseAudio(music);
    stopArticleAudio();
    globalThis.Audio = previousAudio;
  }
});

test("source retry respects pause intent, avoids interrupting article audio, and calls play once when resuming", async () => {
  const previousAudio = globalThis.Audio;
  const previousFetch = globalThis.fetch;
  let playCalls = 0;
  class CountingAudio extends AudioFixture {
    async play() {
      playCalls += 1;
      return super.play();
    }
  }
  globalThis.Audio = CountingAudio;
  AudioFixture.instances.length = 0;
  globalThis.fetch = async (url) => new Response(JSON.stringify(
    String(url).startsWith("/lyrics/") ? { lyric: "", translation: "" } : { tracks: tracks("9", 1), truncated: false },
  ), { headers: { "Content-Type": "application/json" } });
  const session = createMusicSession();
  try {
    await session.load(entry("9"));
    const first = AudioFixture.instances.at(-1);
    session.toggle();
    assert.equal(session.getSnapshot().playing, false);
    playCalls = 0;

    first.emit("error");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(playCalls, 0, "paused track must not auto-play on source retry");
    assert.equal(session.getSnapshot().playing, false);

    // Paused global audio error while article accompaniment plays must not steal focus.
    session.selectTrack(0, true);
    await new Promise((resolve) => setImmediate(resolve));
    session.toggle();
    const pausedGlobal = AudioFixture.instances.at(-1);
    primeArticleAudio({ src: "/article-focus.mp3" });
    const focusedArticle = AudioFixture.instances.at(-1);
    playCalls = 0;
    pausedGlobal.emit("error");
    await new Promise((resolve) => setImmediate(resolve));
    assert.notEqual(AudioFixture.instances.at(-1), pausedGlobal, "paused global audio must still replace failed source");
    assert.equal(playCalls, 0);
    assert.equal(focusedArticle.paused, false);

    // Actively playing track retries with exactly one play() call.
    session.selectTrack(0, false);
    const active = AudioFixture.instances.at(-1);
    session.toggle();
    await new Promise((resolve) => setImmediate(resolve));
    playCalls = 0;
    active.emit("error");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(playCalls, 1, "active retry must invoke play() exactly once");
    assert.equal(session.getSnapshot().playing, true);
  } finally {
    session.stop();
    stopArticleAudio();
    globalThis.Audio = previousAudio;
    globalThis.fetch = previousFetch;
  }
});

test("deferred pause event after article audio preemption cannot let music retry steal focus", async () => {
  const previousAudio = globalThis.Audio;
  const previousFetch = globalThis.fetch;
  const pendingPauses = [];
  let deferPause = true;
  class DeferredPauseAudio extends AudioFixture {
    pause() {
      this.paused = true;
      if (deferPause) pendingPauses.push(() => this.emit("pause"));
      else this.emit("pause");
    }
  }
  globalThis.Audio = DeferredPauseAudio;
  globalThis.fetch = async (url) => new Response(JSON.stringify(
    String(url).startsWith("/lyrics/") ? { lyric: "", translation: "" } : { tracks: tracks("10", 1), truncated: false },
  ), { headers: { "Content-Type": "application/json" } });
  const session = createMusicSession();
  try {
    await session.load(entry("10"));
    const musicAudio = AudioFixture.instances.at(-1);
    primeArticleAudio({ src: "/article-deferred.mp3" });
    const articleAudio = AudioFixture.instances.at(-1);
    // Emit error synchronously before the browser's queued pause event fires.
    musicAudio.emit("error");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(articleAudio.paused, false, "article accompaniment must retain ownership");
    assert.equal(session.getSnapshot().playing, false);
    while (pendingPauses.length) pendingPauses.shift()();
    assert.equal(articleAudio.paused, false);
    assert.equal(session.getSnapshot().playing, false);
  } finally {
    deferPause = false;
    pendingPauses.length = 0;
    session.stop();
    stopArticleAudio();
    globalThis.Audio = previousAudio;
    globalThis.fetch = previousFetch;
  }
});

test("musicSession.load retries at most once across 502 then network failure, and does not retry 404", async () => {
  const previousAudio = globalThis.Audio;
  const previousFetch = globalThis.fetch;
  globalThis.Audio = AudioFixture;
  let calls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("/lyrics/")) return new Response(JSON.stringify({ lyric: "", translation: "" }), { headers: { "Content-Type": "application/json" } });
    calls += 1;
    if (calls === 1) return new Response(JSON.stringify({ error: "临时故障" }), { status: 502, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ tracks: tracks("42", 1), truncated: false }), { headers: { "Content-Type": "application/json" } });
  };
  const session = createMusicSession();
  try {
    await session.load(entry("42"));
    assert.equal(calls, 2);
    assert.equal(session.getSnapshot().status, "ready");

    calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify({ error: "临时故障" }), { status: 502, headers: { "Content-Type": "application/json" } });
      throw new TypeError("network reset");
    };
    await session.load(entry("44"));
    assert.equal(calls, 2, "502 followed by network failure must make exactly two attempts");
    assert.equal(session.getSnapshot().status, "error");

    calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: "未找到" }), { status: 404, headers: { "Content-Type": "application/json" } });
    };
    await session.load(entry("43"));
    assert.equal(calls, 1);
    assert.equal(session.getSnapshot().status, "error");
    assert.equal(session.getSnapshot().error, "未找到");
  } finally {
    session.stop();
    globalThis.Audio = previousAudio;
    globalThis.fetch = previousFetch;
  }
});

test("live music metadata honors X-Fonscape-Fresh-Seconds and Age, skips no-store, bounds cold concurrency to 4, retries 503, and preserves overrides", async () => {
  const previousFetch = globalThis.fetch;
  resetMusicLiveMetadataCache();
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      sourceTitle: "Live Title",
      sourceMeta: "Live Creator",
      image: "https://images.example.test/live.jpg",
    }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": calls === 1 ? "no-store" : "public, max-age=0, must-revalidate",
        "X-Fonscape-Fresh-Seconds": "60",
        Age: calls === 2 ? "59" : "0",
      },
    });
  };
  try {
    const target = { source: "netease", type: "playlist", id: "123456" };
    const first = await fetchLiveMusicMetadata(target);
    assert.equal(calls, 1);
    // no-store must NOT be cached.
    await fetchLiveMusicMetadata(target);
    assert.equal(calls, 2);
    // Age: 59 leaves ~1s TTL, so an immediate call hits cache.
    await fetchLiveMusicMetadata(target);
    assert.equal(calls, 2);
    assert.deepEqual(
      mergeLiveMusicMetadata({ sourceTitle: "Pinned", sourceMeta: "", image: "https://images.example.test/custom.jpg" }, first, ["sourceTitle"]),
      { sourceTitle: "Live Title", sourceMeta: "", image: "https://images.example.test/custom.jpg" },
    );

    // 16 concurrent cold playlist requests stay bounded to <=4 in-flight and recover from a single 503.
    resetMusicLiveMetadataCache();
    let inFlight = 0;
    let peak = 0;
    const seen = new Set();
    globalThis.fetch = async (url) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const id = new URL(String(url), "https://example.test").searchParams.get("id");
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      if (id === "200003" && !seen.has(id)) {
        seen.add(id);
        return new Response(JSON.stringify({ error: "busy" }), { status: 503 });
      }
      return new Response(JSON.stringify({ sourceTitle: `Playlist ${id}`, sourceMeta: "Fons", image: "https://images.example.test/a.jpg" }), {
        status: 200,
        headers: { "Content-Type": "application/json", "X-Fonscape-Fresh-Seconds": "60" },
      });
    };
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, index) => fetchLiveMusicMetadata({ source: "netease", type: "playlist", id: String(200000 + index) })),
    );
    assert.ok(peak <= 4, `expected <=4 concurrent metadata fetches, got ${peak}`);
    assert.equal(results.filter(Boolean).length, 16);
  } finally {
    resetMusicLiveMetadataCache();
    globalThis.fetch = previousFetch;
  }
});

test("musicSession.load retries mid-stream body read failures once", async () => {
  const previousAudio = globalThis.Audio;
  const previousFetch = globalThis.fetch;
  globalThis.Audio = AudioFixture;
  let calls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("/lyrics/")) return new Response(JSON.stringify({ lyric: "", translation: "" }), { headers: { "Content-Type": "application/json" } });
    calls += 1;
    if (calls === 1) {
      return new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError("socket closed")); },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ tracks: tracks("55", 1), truncated: false }), { headers: { "Content-Type": "application/json" } });
  };
  const session = createMusicSession();
  try {
    await session.load(entry("55"));
    assert.equal(calls, 2);
    assert.equal(session.getSnapshot().status, "ready");
  } finally {
    session.stop();
    globalThis.Audio = previousAudio;
    globalThis.fetch = previousFetch;
  }
});

test("MusicRecord keeps exactly one artwork img across play, next, pause, and resume with zero duplicate-key warnings", async () => {
  const { JSDOM } = await import("jsdom");
  const { createServer } = await import("vite");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1/" });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Audio: globalThis.Audio,
    fetch: globalThis.fetch,
    navigator: globalThis.navigator,
    consoleError: console.error,
  };
  const consoleErrors = [];
  const matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  dom.window.matchMedia = matchMedia;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Audio = AudioFixture;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("/lyrics/")) return new Response(JSON.stringify({ lyric: "", translation: "" }), { status: 200 });
    return new Response(JSON.stringify({
      tracks: [
        { id: "1", source: "netease", title: "Track 1", artist: "A", cover: "https://images.example.test/t1.jpg", src: "/audio/1", lyricUrl: "/lyrics/1" },
        { id: "2", source: "netease", title: "Track 2", artist: "B", cover: "https://images.example.test/t2.jpg", src: "/audio/2", lyricUrl: "/lyrics/2" },
        { id: "3", source: "netease", title: "Track 3", artist: "C", cover: "https://images.example.test/t3.jpg", src: "/audio/3", lyricUrl: "/lyrics/3" },
      ],
      truncated: false,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  console.error = (...args) => { consoleErrors.push(args.map(String).join(" ")); };

  const vite = await createServer({
    root: process.cwd(),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const React = await import("react");
    const { act } = React;
    const { createRoot } = await import("react-dom/client");
    const { MusicRecord } = await vite.ssrLoadModule("/src/components/MusicRecord.tsx");
    const { musicSession } = await vite.ssrLoadModule("/src/musicSession.ts");
    const container = dom.window.document.getElementById("root");
    const root = createRoot(container);
    const playlistEntry = {
      section: "playlists",
      slug: "reconcile-test",
      title: "",
      sourceTitle: "Test Playlist",
      sourceMeta: "Fons",
      image: "https://images.example.test/collection.jpg",
      date: "2026-12-30",
      url: "https://music.163.com/playlist?id=7254881471",
      featured: false,
      firstParagraph: "",
      wordCount: 0,
    };
    await act(async () => { root.render(React.createElement(MusicRecord, { entry: playlistEntry })); });
    assert.equal(container.querySelectorAll("img").length, 1);

    await act(async () => { await musicSession.load(playlistEntry); });
    assert.equal(container.querySelectorAll("img").length, 1);
    await act(async () => { musicSession.nextTrack(); });
    assert.equal(container.querySelectorAll("img").length, 1);
    await act(async () => { musicSession.nextTrack(); });
    assert.equal(container.querySelectorAll("img").length, 1);
    await act(async () => { musicSession.toggle(); });
    assert.equal(container.querySelectorAll("img").length, 1);
    await act(async () => { musicSession.toggle(); });
    assert.equal(container.querySelectorAll("img").length, 1);

    assert.equal(consoleErrors.filter((line) => /same key|duplicate key/iu.test(line)).length, 0, consoleErrors.join("\n"));
    await act(async () => { root.unmount(); });
    musicSession.stop();
  } finally {
    await vite.close();
    console.error = prev.consoleError;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.Audio = prev.Audio;
    globalThis.fetch = prev.fetch;
    dom.window.close();
  }
});

test("useMusicLiveMetadata keeps no-store snapshot across re-renders and clears on unmount", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1/" });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    actEnv: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  let fetchCalls = 0;
  let resolveDeferred = null;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return new Response(JSON.stringify({
        sourceTitle: "Live Title",
        sourceMeta: "Live Creator",
        image: "https://example.test/live.jpg",
      }), { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    return new Promise((resolve) => { resolveDeferred = resolve; });
  };

  try {
    const React = await import("react");
    const { act } = React;
    const { createRoot } = await import("react-dom/client");
    const { resetMusicLiveMetadataCache, useMusicLiveMetadata } = await import("../src/musicLiveMetadata.ts");
    resetMusicLiveMetadataCache();

    const entry = {
      url: "https://music.163.com/playlist?id=99887766",
      sourceTitle: "Build Title",
      sourceMeta: "Build Creator",
      image: "https://example.test/build.jpg",
      liveMetadata: ["sourceTitle", "sourceMeta", "image"],
    };
    const Probe = ({ tick }) => {
      const live = useMusicLiveMetadata(entry);
      return React.createElement("div", { "data-tick": tick, "data-image": live.image }, live.sourceTitle);
    };

    const container = dom.window.document.getElementById("root");
    let root = createRoot(container);
    await act(async () => { root.render(React.createElement(Probe, { tick: 0 })); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(container.textContent, "Live Title");
    assert.equal(container.firstElementChild?.getAttribute("data-image"), "https://example.test/live.jpg");
    assert.equal(fetchCalls, 1);

    // Ordinary parent re-render must not unsubscribe/clear storeValues or refetch.
    await act(async () => { root.render(React.createElement(Probe, { tick: 1 })); });
    assert.equal(container.textContent, "Live Title");
    assert.equal(container.firstElementChild?.getAttribute("data-image"), "https://example.test/live.jpg");
    assert.equal(fetchCalls, 1);

    // Real unmount still clears the expired/no-store snapshot before the next mount.
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    await act(async () => { root.render(React.createElement(Probe, { tick: 2 })); });
    assert.equal(container.textContent, "Build Title");
    assert.equal(container.firstElementChild?.getAttribute("data-image"), "https://example.test/build.jpg");
    assert.equal(fetchCalls, 2);

    resolveDeferred?.(new Response(null, { status: 204 }));
    await act(async () => { root.unmount(); });
    resetMusicLiveMetadataCache();
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.fetch = prev.fetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.actEnv;
    dom.window.close();
  }
});
