import assert from "node:assert/strict";
import test from "node:test";
import { contentMeta } from "../src/community/accountData.ts";
import { buildSearchItems, enabledSearchTypes, filterSearchItems, searchScopeOptions, searchScopeStyle } from "../src/components/searchModel.ts";

test("the combined search feed applies newest-first ordering with stable ties", () => {
  const items = buildSearchItems([
    { type: "poem", key: "z-poem", title: "小诗", date: "2026-08-29" },
    { type: "post", key: "b-post", title: "文章 B", category: "评谈", date: "2026-08-29" },
    { type: "music", key: "songs/a-song", title: "音乐", section: "songs", date: "2026-08-27" },
    { type: "post", key: "a-post", title: "文章 A", category: "记录", date: "2026-08-29" },
  ]);
  assert.deepEqual(items.map((item) => item.id), ["post-a-post", "post-b-post", "poem-z-poem", "music-songs/a-song"]);
});

test("search scopes, filtering and indicator geometry follow optional sections", () => {
  assert.deepEqual(enabledSearchTypes({}), ["post"]);
  assert.deepEqual(enabledSearchTypes({ showPoems: true, showMusic: true }), ["post", "poem", "music"]);
  assert.deepEqual(searchScopeOptions({ showPoems: true }), [["all", "全部"], ["post", "文章"], ["poem", "小诗"]]);
  assert.deepEqual(searchScopeStyle(3, 2), { "--search-scope-count": 3, "--search-scope-offset": "200%" });

  const items = buildSearchItems([
    { type: "post", key: "wind", title: "风中的文章", category: "评谈", date: "2026-08-29" },
    { type: "poem", key: "rain", title: "雨", date: "2026-08-28" },
    { type: "music", key: "songs/wind", title: "风之歌", section: "songs", date: "2026-08-27" },
  ]);
  assert.deepEqual(filterSearchItems(items, "all", "风").map((item) => item.kind), ["post", "music"]);
  assert.deepEqual(filterSearchItems(items, "music", "").map((item) => item.title), ["风之歌"]);
});

test("music search emphasizes music names and keeps notes searchable as secondary text", () => {
  const items = buildSearchItems([
    { type: "music", key: "albums/example-album", title: "Example Album", sourceTitle: "Example Album", noteTitle: "雨夜听后感", section: "albums", date: "2026-05-01" },
    { type: "music", key: "songs/colors", title: "Colors", sourceTitle: "Colors", section: "songs", date: "2026-10-02" },
  ]);
  assert.equal(filterSearchItems(items, "music", "example album")[0].title, "Example Album");
  assert.equal(filterSearchItems(items, "music", "雨夜听后感")[0].note, "雨夜听后感");
  assert.equal(items.find((item) => item.title === "Colors").note, undefined);
});

test("music account messages resolve nested slugs and derive their type from collection metadata", () => {
  for (const [section, label] of [["songs", "歌曲"], ["albums", "专辑"], ["playlists", "歌单"]]) {
    const item = { contentType: "music", contentSlug: `${section}/classical/example` };
    const contentLookup = new Map([
      [`music:${item.contentSlug}`, { title: "音乐名称", section }],
    ]);
    assert.deepEqual(contentMeta(item, contentLookup), { title: "音乐名称", section: `音乐 · ${label}` });
    assert.deepEqual(contentMeta(item, new Map()), { title: "classical/example", section: "音乐 · 内容" });
  }
});

test("music messages use the music title independently of the note and stored message title", () => {
  const item = { contentType: "music", contentSlug: "albums/example", contentTitle: "旧听后感标题" };
  const lookup = new Map([["music:albums/example", { title: "听后感标题", sourceTitle: "专辑名称", section: "albums" }]]);
  assert.equal(contentMeta(item, lookup).title, "专辑名称");
});
