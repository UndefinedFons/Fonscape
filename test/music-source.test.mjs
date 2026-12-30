import assert from "node:assert/strict";
import test from "node:test";
import { isMetingLibraryTarget, isMetingSongTarget } from "../functions/_generated/content-targets.js";
import { ApiError } from "../functions/_lib/community.ts";
import {
  musicAudio,
  musicLibrary,
  musicLibraryAudio,
  musicLibraryLyrics,
  musicLibraryMetadata,
  musicMetadata,
  resolveMetingAudioUrl,
  resolveMetingLibrary,
  resolveMetingLibraryMetadata,
  resolveMetingSong,
} from "../functions/_lib/music.ts";
import { parseMetingLibraryUrl, parseMetingSongUrl } from "../src/musicSources.ts";

class FakeMeting {
  constructor(source) { this.source = source; }
  format() { return this; }
  async song(id) {
    return JSON.stringify([{ name: "测试歌曲", artist: ["歌手甲", "歌手乙"], pic_id: "cover-id", url_id: id, source: this.source }]);
  }
  async pic() { return JSON.stringify({ url: "https://images.example.test/cover.jpg" }); }
  async url(id) {
    const url = id === "unavailable" ? "" : id === "unsafe" ? "javascript:alert(1)" : "http://audio.example.test/song.mp3";
    return JSON.stringify({ url });
  }
  async album() {
    return JSON.stringify({
      code: 200,
      songs: [
        { name: "专辑曲目甲", artist: ["歌手甲"], pic_id: "album-cover", url_id: "27557102", lyric_id: "27557103" },
        { name: "专辑曲目乙", artist: ["歌手乙"], pic_id: "album-cover", url_id: "27557104", lyric_id: "27557104" },
      ],
    });
  }
  async lyric(id) { return JSON.stringify({ lyric: `[00:01.00]歌词 ${id}`, tlyric: `[00:01.00]译文 ${id}` }); }
}

function neteasePlaylistEnvelope(tracks, extra = {}) {
  return JSON.stringify({
    code: 200,
    playlist: {
      name: "测试歌单",
      creator: { nickname: "作者" },
      coverImgUrl: "https://p1.music.126.net/cover.jpg",
      trackCount: tracks.length,
      trackIds: tracks.map((song) => ({ id: song.id ?? song.url_id })),
      tracks,
      ...extra,
    },
  });
}

test("Meting URL parsers accept direct NetEase/QQ targets and reject artists, external URLs, and credentials", () => {
  assert.deepEqual(parseMetingSongUrl("https://music.163.com/#/song?id=123456"), { source: "netease", id: "123456" });
  assert.deepEqual(parseMetingSongUrl("https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV"), { source: "tencent", id: "0039MnYb0qxYhV" });
  assert.equal(parseMetingSongUrl("https://music.163.com/album?id=34720827"), null);
  assert.deepEqual(parseMetingLibraryUrl("http://music.163.com/album/372627075/?userid=1"), { source: "netease", type: "album", id: "372627075" });
  assert.deepEqual(parseMetingLibraryUrl("https://y.qq.com/n/ryqq/playlistDetail/1234567"), { source: "tencent", type: "playlist", id: "1234567" });
  assert.equal(parseMetingLibraryUrl("https://music.163.com/artist?id=34720827"), null);
  assert.equal(parseMetingLibraryUrl("https://user@music.163.com/playlist?id=34720827"), null);
});

test("song normalization maps errors and falls back to NetEase outer URL when provider fails", async () => {
  assert.deepEqual(await resolveMetingSong({ source: "netease", id: "27557102" }, FakeMeting), {
    source: "netease",
    id: "27557102",
    title: "测试歌曲",
    artist: "歌手甲 / 歌手乙",
    cover: "https://images.example.test/cover.jpg",
    src: "/api/music/audio?source=netease&id=27557102",
  });
  assert.equal(await resolveMetingAudioUrl("netease", "27557102", FakeMeting), "https://audio.example.test/song.mp3");
  await assert.rejects(resolveMetingAudioUrl("tencent", "unavailable", FakeMeting), (e) => e instanceof ApiError && e.status === 404);
  await assert.rejects(resolveMetingAudioUrl("tencent", "unsafe", FakeMeting), (e) => e instanceof ApiError && e.status === 502);

  class FailingMeting extends FakeMeting { async url() { throw new Error("blocked"); } }
  const outer = await resolveMetingAudioUrl("netease", "unavailable", FailingMeting, async () => new Response(null, {
    status: 302,
    headers: { Location: "http://m801.music.126.net/example.mp3" },
  }));
  assert.equal(outer, "https://m801.music.126.net/example.mp3");
});

test("music endpoints enforce content allowlists and serve listed album tracks and lyrics", async () => {
  let missingSong = "1";
  while (isMetingSongTarget("netease", missingSong)) missingSong = String(Number(missingSong) + 1);
  await assert.rejects(musicMetadata({}, new URL(`https://example.test/api/music/resolve?source=netease&id=${missingSong}`)), (e) => e.status === 404);
  await assert.rejects(musicAudio({}, new URL("https://example.test/api/music/audio?source=netease&id=27557102&extra=1")), (e) => e.status === 400);

  let missingLib = "900000002";
  while (isMetingLibraryTarget("netease", "album", missingLib)) missingLib = String(Number(missingLib) + 10);
  await assert.rejects(musicLibrary({}, new URL(`https://example.test/api/music/library?source=netease&type=album&id=${missingLib}`)), (e) => e.status === 404);

  const deps = { MetingClient: FakeMeting, isLibraryTarget: () => true };
  const query = "source=netease&type=album&id=34720828";
  await assert.rejects(musicLibraryAudio({}, new URL(`https://example.test/api/music/library/audio?${query}&track=999`), deps), (e) => e.status === 404);
  await assert.rejects(musicLibraryLyrics({}, new URL(`https://example.test/api/music/library/lyrics?${query}&track=999`), deps), (e) => e.status === 404);

  const audio = await musicLibraryAudio({}, new URL(`https://example.test/api/music/library/audio?${query}&track=27557102`), deps);
  assert.equal(audio.status, 302);
  assert.equal(audio.headers.get("Location"), "https://audio.example.test/song.mp3");
  const lyrics = await musicLibraryLyrics({}, new URL(`https://example.test/api/music/library/lyrics?${query}&track=27557102`), deps);
  assert.deepEqual(await lyrics.json(), { lyric: "[00:01.00]歌词 27557103", translation: "[00:01.00]译文 27557103" });
});

test("large NetEase playlists reorder out-of-order details, retry omitted IDs once, and fail if still missing", async () => {
  class LargeMeting extends FakeMeting {
    constructor(source) {
      super(source);
      this.isFormatted = true;
      this.provider = {
        format: (song) => ({ id: song.id, url_id: song.id, lyric_id: song.id, pic_id: "c", name: song.name, artist: ["歌手"] }),
        song: (id) => ({ body: { c: JSON.stringify([{ id, v: 0 }]) } }),
      };
    }
    format(enabled = true) { this.isFormatted = enabled; return this; }
    async playlist() {
      if (this.isFormatted) return JSON.stringify([]);
      return JSON.stringify({
        code: 200,
        playlist: {
          trackCount: 1430,
          trackIds: Array.from({ length: 1427 }, (_, index) => ({ id: 800000000 + index })),
          tracks: Array.from({ length: 1000 }, (_, index) => ({ id: 800000000 + index, name: `曲目 ${index}` })),
        },
      });
    }
    async _exec(request) {
      const ids = JSON.parse(request.body.c).map(({ id }) => String(id));
      return JSON.stringify({ code: 200, songs: [...ids].reverse().map((id) => ({ id: Number(id), name: `曲目 ${Number(id) - 800000000}` })) });
    }
  }
  const big = await (await musicLibrary({}, new URL("https://example.test/api/music/library?source=netease&type=playlist&id=34720902"), {
    MetingClient: LargeMeting, isLibraryTarget: () => true,
  })).json();
  assert.equal(big.tracks.length, 1427);
  assert.equal(big.tracks[1000].title, "曲目 1000");
  assert.equal(big.tracks.at(-1).title, "曲目 1426");

  class MissingMeting extends LargeMeting {
    async playlist() {
      if (this.isFormatted) return JSON.stringify([]);
      return JSON.stringify({ code: 200, playlist: { trackCount: 2, trackIds: [{ id: 701 }, { id: 702 }], tracks: [{ id: 701, name: "701" }] } });
    }
    async _exec() { return JSON.stringify({ code: 200, songs: [] }); }
  }
  await assert.rejects(
    resolveMetingLibrary({ source: "netease", type: "playlist", id: "34720904" }, MissingMeting),
    (e) => e instanceof ApiError && e.code === "music_provider_incomplete",
  );
});

test("oversized provider response bodies abort and cancel the upstream stream", async () => {
  const originalFetch = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1)); },
    cancel() { cancelled = true; },
  }), { status: 200 });
  try {
    await assert.rejects(
      resolveMetingLibrary({ source: "netease", type: "playlist", id: "34720901" }),
      (e) => e instanceof ApiError && e.code === "music_provider_response_too_large",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(cancelled, true);
});

test("slow cover lookups expire within the artwork budget while valid tracks still return", { timeout: 4000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  class SlowCoverMeting extends FakeMeting {
    async playlist() {
      return neteasePlaylistEnvelope([{ name: "曲目甲", artist: ["歌手甲"], pic_id: "slow", id: "27557102", url_id: "27557102", lyric_id: "27557102" }]);
    }
    async pic() { return new Promise(() => {}); }
  }
  const pending = resolveMetingLibrary({ source: "netease", type: "playlist", id: "987654321" }, SlowCoverMeting);
  for (let step = 0; step < 5; step += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(500);
  }
  const library = await pending;
  assert.deepEqual(library.result.tracks.map(({ title, cover }) => [title, cover]), [["曲目甲", ""]]);
});

test("playlist responses emit remaining freshness, isolate concurrent detail batches, reuse native covers, and serve stale cache on 502", async (t) => {
  const albumRes = await musicLibrary({}, new URL("https://example.test/api/music/library?source=netease&type=album&id=777001"), {
    MetingClient: FakeMeting, isLibraryTarget: () => true,
  });
  const albumCc = albumRes.headers.get("Cache-Control") || "";
  const maxAge = Number(albumCc.match(/\bmax-age=(\d+)\b/u)?.[1]);
  const sMaxAge = Number(albumCc.match(/\bs-maxage=(\d+)\b/u)?.[1]);
  assert.equal(maxAge, sMaxAge);
  assert.ok(maxAge >= 290 && maxAge <= 300, `expected album max-age/s-maxage in 290..300, got ${albumCc}`);

  let picCalls = 0;
  let shouldFail = false;
  const violations = [];
  class IsolatedBatchMeting extends FakeMeting {
    constructor(source) {
      super(source);
      this.isFormatted = true;
      this.raw = "";
      this.inFlight = 0;
      this.provider = {
        format: (song) => ({ id: song.id, url_id: song.id, lyric_id: song.id, pic_id: "c", name: song.name, artist: ["歌手"] }),
        song: (id) => ({ body: { c: JSON.stringify([{ id, v: 0 }]) } }),
      };
    }
    format(enabled = true) { this.isFormatted = enabled; return this; }
    async playlist() {
      if (shouldFail) throw new ApiError(502, "down", "music_provider_failed");
      return JSON.stringify({
        code: 200,
        playlist: {
          name: "红心歌单",
          creator: { nickname: "Fons" },
          coverImgUrl: "http://p1.music.126.net/playlist.jpg",
          trackCount: 1100,
          trackIds: Array.from({ length: 1100 }, (_, index) => ({ id: 910000000 + index })),
          tracks: [],
        },
      });
    }
    async pic() { picCalls += 1; return JSON.stringify({ url: "https://images.example.test/pic.jpg" }); }
    async _exec(request) {
      if (shouldFail) throw new ApiError(502, "down", "music_provider_failed");
      this.inFlight += 1;
      if (this.inFlight !== 1) violations.push(`expected isolated client inFlight=1, got ${this.inFlight}`);
      const ids = JSON.parse(request.body.c).map(({ id }) => Number(id));
      const payload = JSON.stringify({
        code: 200,
        songs: ids.map((id) => ({ id, name: `Song ${id}`, al: { picUrl: `http://p1.music.126.net/${id}.jpg` } })),
      });
      this.raw = payload;
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (this.raw !== payload) violations.push("this.raw was clobbered by another concurrent batch");
      this.inFlight -= 1;
      return this.raw;
    }
  }

  const playlistUrl = new URL("https://example.test/api/music/library?source=netease&type=playlist&id=910000099");
  const playlistRes = await musicLibrary({}, playlistUrl, { MetingClient: IsolatedBatchMeting, isLibraryTarget: () => true });
  assert.deepEqual(violations, []);
  assert.match(playlistRes.headers.get("Cache-Control") || "", /^public, max-age=0, s-maxage=\d+, must-revalidate$/u);
  const playlistPayload = await playlistRes.json();
  assert.equal(playlistPayload.tracks.length, 1100);
  assert.equal(picCalls, 0, "native al.picUrl must skip extra pic() lookups");
  assert.equal(playlistPayload.tracks[0].cover, "https://p1.music.126.net/910000000.jpg?param=300y300");

  const realNow = Date.now;
  shouldFail = true;
  t.mock.method(Date, "now", () => realNow() + 65_000);
  const staleRes = await musicLibrary({}, playlistUrl, { MetingClient: IsolatedBatchMeting, isLibraryTarget: () => true });
  assert.equal(staleRes.status, 200);
  assert.equal(staleRes.headers.get("Cache-Control"), "no-store");
  assert.equal((await staleRes.json()).tracks.length, 1100);
});

test("musicLibraryMetadata enforces allowlist, emits X-Fonscape-Fresh-Seconds, supports Tencent, and falls back to 128k/outer audio URL", async () => {
  await assert.rejects(
    musicLibraryMetadata({}, new URL("https://example.test/api/music/library/metadata?source=netease&type=playlist&id=999999999999")),
    (e) => e.status === 404,
  );

  let capturedBody = null;
  class MetaNetease extends FakeMeting {
    constructor(source) {
      super(source);
      this.provider = { playlist: (id) => ({ body: { id, n: "1000" } }) };
    }
    async _exec(request) {
      capturedBody = request.body;
      return JSON.stringify({
        code: 200,
        playlist: { name: "实时歌单", creator: { nickname: "作者" }, coverImgUrl: "http://p1.music.126.net/live.jpg" },
      });
    }
  }
  const metaRes = await musicLibraryMetadata({}, new URL("https://example.test/api/music/library/metadata?source=netease&type=playlist&id=7254881499"), {
    MetingClient: MetaNetease, isLibraryTarget: () => true,
  });
  assert.match(metaRes.headers.get("Cache-Control") || "", /^public, max-age=0, s-maxage=\d+, must-revalidate$/u);
  assert.match(metaRes.headers.get("X-Fonscape-Fresh-Seconds") || "", /^\d+$/u);
  assert.equal(capturedBody.n, "0");
  assert.deepEqual(await metaRes.json(), {
    sourceTitle: "实时歌单",
    sourceMeta: "作者",
    image: "https://p1.music.126.net/live.jpg",
  });

  class MetaTencent extends FakeMeting {
    async playlist() {
      return JSON.stringify({ data: { cdlist: [{ dissname: "QQ歌单", nickname: "QQ作者", logo: "http://q.example.test/c.jpg" }] } });
    }
  }
  assert.deepEqual(await resolveMetingLibraryMetadata({ source: "tencent", type: "playlist", id: "1234567" }, MetaTencent), {
    sourceTitle: "QQ歌单",
    sourceMeta: "QQ作者",
    image: "https://q.example.test/c.jpg",
  });

  const bitrates = [];
  class FallbackAudioMeting extends FakeMeting {
    async url(_id, br) {
      bitrates.push(br);
      return JSON.stringify({ url: br === 128 ? "http://audio.example.test/128.mp3" : "" });
    }
  }
  assert.equal(await resolveMetingAudioUrl("netease", "27557102", FallbackAudioMeting), "https://audio.example.test/128.mp3");
  assert.deepEqual(bitrates, [320, 128]);

  class EmptyAudioMeting extends FakeMeting {
    async url() { return JSON.stringify({ url: "" }); }
  }
  assert.equal(
    await resolveMetingAudioUrl("netease", "27557102", EmptyAudioMeting, async () => { throw new Error("network down"); }),
    "https://music.163.com/song/media/outer/url?id=27557102.mp3",
  );
});

test("malformed Tencent and NetEase payloads preserve stale cache instead of poisoning it with empty tracks", async (t) => {
  const originalFetch = globalThis.fetch;
  const realNow = Date.now;
  let step = "ok";
  globalThis.fetch = async () => {
    if (step === "html") return new Response("<html>outage</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    if (step === "emptyObj") {
      return new Response(JSON.stringify({ code: 0, data: { cdlist: [{ songlist: [{}] }] } }), { status: 200 });
    }
    if (step === "nullItem") {
      return new Response(JSON.stringify({ code: 0, data: { cdlist: [{ songlist: [null] }] } }), { status: 200 });
    }
    if (step === "rawArray") return new Response("[]", { status: 200 });
    if (step === "noAlbum") {
      return new Response(JSON.stringify({ code: 0, data: { cdlist: [{ songlist: [{ mid: "NOALBUM123", name: "No Album" }] }] } }), { status: 200 });
    }
    return new Response(JSON.stringify({
      code: 0,
      data: {
        cdlist: [{
          dissname: "QQ歌单",
          nickname: "QQ作者",
          logo: "https://q.example.test/cover.jpg",
          songlist: [{ mid: "ABCDEFGH1", name: "First Song", singer: [{ name: "Singer" }], album: { mid: "ALBUM1234", title: "Album" } }],
        }],
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const qqUrl = new URL("https://example.test/api/music/library?source=tencent&type=playlist&id=99887766");
    assert.equal((await (await musicLibrary({}, qqUrl, { isLibraryTarget: () => true })).json()).tracks.length, 1);

    t.mock.method(Date, "now", () => realNow() + 65_000);
    for (const badStep of ["html", "emptyObj", "nullItem", "rawArray"]) {
      step = badStep;
      const fallback = await musicLibrary({}, qqUrl, { isLibraryTarget: () => true });
      assert.equal(fallback.status, 200, badStep);
      assert.equal(fallback.headers.get("Cache-Control"), "no-store", badStep);
      assert.equal((await fallback.json()).tracks.length, 1, badStep);
    }

    // Track with valid mid but missing album must recover gracefully instead of disappearing.
    step = "noAlbum";
    const recovered = await musicLibrary({}, qqUrl, { isLibraryTarget: () => true });
    assert.equal(recovered.status, 200);
    const recoveredBody = await recovered.json();
    assert.equal(recoveredBody.tracks[0].id, "NOALBUM123");
    assert.equal(recoveredBody.tracks[0].title, "No Album");

    // Raw array on NetEase must be rejected.
    step = "rawArray";
    await assert.rejects(
      resolveMetingLibrary({ source: "netease", type: "playlist", id: "12345" }),
      (e) => e instanceof ApiError && e.code === "music_provider_invalid",
    );
  } finally {
    globalThis.fetch = originalFetch;
    t.mock.restoreAll();
  }
});

test("metadata validates provider status codes, stops on 404, and falls back to full playlist on HTTP 400 or partial n=0", async () => {
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  let mode = "http404";
  globalThis.fetch = async () => {
    upstreamCalls += 1;
    if (mode === "http404") return new Response("missing", { status: 404 });
    if (mode === "code404") return new Response(JSON.stringify({ code: 404, message: "not found" }), { status: 200 });
    return new Response(JSON.stringify({ code: 500, playlist: { name: "bad", creator: { nickname: "x" }, coverImgUrl: "https://p1.music.126.net/x.jpg" } }), { status: 200 });
  };
  try {
    for (const current of ["http404", "code404"]) {
      mode = current;
      upstreamCalls = 0;
      await assert.rejects(
        resolveMetingLibraryMetadata({ source: "netease", type: "playlist", id: "404404404" }),
        (e) => e instanceof ApiError && e.status === 502,
      );
      assert.equal(upstreamCalls, 1, `${current} must stop after a single upstream request`);
    }
    mode = "code500";
    await assert.rejects(
      resolveMetingLibraryMetadata({ source: "netease", type: "playlist", id: "500500500" }),
      (e) => e instanceof ApiError && e.code === "music_provider_invalid",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  const clientsSeen = [];
  class PartialLightMeting extends FakeMeting {
    constructor(source) {
      super(source);
      this.provider = { playlist: (id) => ({ body: { id, n: "1000" } }) };
    }
    async _exec() {
      clientsSeen.push(this);
      return JSON.stringify({ code: 200, playlist: { name: "partial" } });
    }
    async playlist() {
      clientsSeen.push(this);
      return JSON.stringify({
        code: 200,
        playlist: { name: "完整歌单", creator: { nickname: "作者" }, coverImgUrl: "https://p1.music.126.net/full.jpg" },
      });
    }
  }
  const fullMeta = await resolveMetingLibraryMetadata({ source: "netease", type: "playlist", id: "555555" }, PartialLightMeting);
  assert.deepEqual(fullMeta, { sourceTitle: "完整歌单", sourceMeta: "作者", image: "https://p1.music.126.net/full.jpg" });
  assert.notEqual(clientsSeen[0], clientsSeen[1], "full fallback must use a fresh client instance");

  // HTTP 400 and application-level code 400 rejecting n=0 fall back once to full playlist.
  for (const rejectMode of ["http400", "code400"]) {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        if (rejectMode === "http400") return new Response("bad param", { status: 400 });
        return new Response(JSON.stringify({ code: 400, message: "bad param" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        code: 200,
        playlist: { name: "Fallback OK", creator: { nickname: "Fons" }, coverImgUrl: "https://p1.music.126.net/ok.jpg" },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    try {
      const recovered = await resolveMetingLibraryMetadata({ source: "netease", type: "playlist", id: rejectMode === "http400" ? "666666" : "666667" });
      assert.equal(attempts, 2, rejectMode);
      assert.equal(recovered.sourceTitle, "Fallback OK", rejectMode);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test("out-of-order concurrent refreshes keep the newer revision and partial metadata stops carrying stale fields after 30 minutes", async (t) => {
  let callIndex = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  class RaceMeting extends FakeMeting {
    async playlist() {
      callIndex += 1;
      const myIndex = callIndex;
      if (myIndex === 1) {
        await firstGate;
        return neteasePlaylistEnvelope([{ name: "Old Track", artist: ["A"], id: "111", url_id: "111", lyric_id: "111" }]);
      }
      return neteasePlaylistEnvelope([{ name: "New Track", artist: ["B"], id: "222", url_id: "222", lyric_id: "222" }]);
    }
  }
  const raceUrl = new URL("https://example.test/api/music/library?source=netease&type=playlist&id=888777666");
  const reqA = musicLibrary({}, raceUrl, { MetingClient: RaceMeting, isLibraryTarget: () => true });
  const reqB = musicLibrary({}, raceUrl, { MetingClient: RaceMeting, isLibraryTarget: () => true });
  const resB = await (await reqB).json();
  assert.equal(resB.tracks[0].title, "New Track");
  releaseFirst();
  const resA = await (await reqA).json();
  assert.equal(resA.tracks[0].title, "New Track", "older refresh must not overwrite newer cached revision");

  // Partial metadata merge must stop carrying forward old creator/cover past 30 minutes.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let partial = false;
  class PartialMetaMeting extends FakeMeting {
    async playlist() {
      if (!partial) {
        return JSON.stringify({ data: { cdlist: [{ dissname: "Full", nickname: "Creator", logo: "https://q.example.test/old.jpg" }] } });
      }
      return JSON.stringify({ data: { cdlist: [{ dissname: "Title Only" }] } });
    }
  }
  const metaUrl = new URL("https://example.test/api/music/library/metadata?source=tencent&type=playlist&id=33445566");
  assert.equal((await (await musicLibraryMetadata({}, metaUrl, { MetingClient: PartialMetaMeting, isLibraryTarget: () => true })).json()).image, "https://q.example.test/old.jpg");
  partial = true;
  now += 29 * 60_000 + 50_000;
  const nearExpiry = await musicLibraryMetadata({}, metaUrl, { MetingClient: PartialMetaMeting, isLibraryTarget: () => true });
  assert.equal(Number(nearExpiry.headers.get("X-Fonscape-Fresh-Seconds")), 10);
  assert.equal((await nearExpiry.json()).image, "https://q.example.test/old.jpg");
  now += 20_000;
  const expired = await (await musicLibraryMetadata({}, metaUrl, { MetingClient: PartialMetaMeting, isLibraryTarget: () => true })).json();
  assert.equal(expired.sourceTitle, "Title Only");
  assert.equal(expired.image, "");
});
