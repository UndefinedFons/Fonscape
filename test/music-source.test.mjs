import assert from "node:assert/strict";
import test from "node:test";
import { isMetingLibraryTarget, isMetingSongTarget } from "../functions/_generated/content-targets.js";
import { ApiError } from "../functions/_lib/community.ts";
import {
  musicAudio,
  musicLibrary,
  musicLibraryAudio,
  musicLibraryLyrics,
  musicMetadata,
  resolveMetingAudioUrl,
  resolveMetingLibrary,
  resolveMetingSong,
} from "../functions/_lib/music.ts";
import { parseMetingLibraryUrl, parseMetingSongUrl } from "../src/musicSources.ts";

class FakeMeting {
  constructor(source) { this.source = source; }
  format() { return this; }
  async song(id) { return JSON.stringify([{ name: "测试歌曲", artist: ["歌手甲", "歌手乙"], pic_id: "cover-id", url_id: id, source: this.source }]); }
  async pic() { return JSON.stringify({ url: "https://images.example.test/cover.jpg" }); }
  async url(id) {
    const url = id === "unavailable" ? "" : id === "unsafe" ? "javascript:alert(1)" : "http://audio.example.test/song.mp3";
    return JSON.stringify({ url });
  }
  async album() {
    return JSON.stringify([
      { name: "专辑曲目甲", artist: ["歌手甲"], pic_id: "album-cover", url_id: "27557102", lyric_id: "27557103" },
      { name: "专辑曲目乙", artist: ["歌手乙"], pic_id: "album-cover", url_id: "27557104", lyric_id: "27557104" },
    ]);
  }
  async lyric(id) { return JSON.stringify({ lyric: `[00:01.00]歌词 ${id}`, tlyric: `[00:01.00]译文 ${id}` }); }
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
      return JSON.stringify([{ name: "曲目甲", artist: ["歌手甲"], pic_id: "slow", url_id: "27557102", lyric_id: "27557102" }]);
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
