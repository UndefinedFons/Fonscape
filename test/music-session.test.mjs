import assert from "node:assert/strict";
import test from "node:test";
import { acquireAudio, activateAudio, releaseAudio, primeArticleAudio, stopArticleAudio } from "../src/articleAudio.ts";
import { createMusicSession } from "../src/musicSession.ts";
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
