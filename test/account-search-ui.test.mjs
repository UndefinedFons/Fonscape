import assert from "node:assert/strict";
import test from "node:test";
import { contentMeta } from "../src/community/accountData.ts";
import { buildSearchItems, enabledSearchTypes, filterSearchItems, searchScopeOptions } from "../src/components/searchModel.ts";

test("search feed orders newest-first, respects optional scopes, and keeps music notes searchable", () => {
  assert.deepEqual(enabledSearchTypes({}), ["post"]);
  assert.deepEqual(enabledSearchTypes({ showPoems: true, showMusic: true }), ["post", "poem", "music"]);
  assert.deepEqual(searchScopeOptions({ showPoems: true }), [["all", "全部"], ["post", "文章"], ["poem", "小诗"]]);

  const items = buildSearchItems([
    { type: "poem", key: "z-poem", title: "小诗", date: "2026-08-29" },
    { type: "post", key: "b-post", title: "文章 B", category: "评谈", date: "2026-08-29" },
    { type: "post", key: "a-post", title: "风中的文章 A", category: "记录", date: "2026-08-29" },
    { type: "music", key: "albums/example", title: "Example Album", sourceTitle: "Example Album", noteTitle: "雨夜听后感", section: "albums", date: "2026-05-01" },
  ]);
  assert.deepEqual(items.slice(0, 3).map((item) => item.id), ["post-a-post", "post-b-post", "poem-z-poem"]);
  assert.equal(filterSearchItems(items, "music", "雨夜听后感")[0].note, "雨夜听后感");
  assert.equal(filterSearchItems(items, "music", "example album")[0].title, "Example Album");
});

test("music account messages resolve nested slugs and prefer sourceTitle over stored titles", () => {
  for (const [section, label] of [["songs", "歌曲"], ["albums", "专辑"], ["playlists", "歌单"]]) {
    const item = { contentType: "music", contentSlug: `${section}/classical/example`, contentTitle: "旧听后感标题" };
    const lookup = new Map([[`music:${item.contentSlug}`, { title: "听后感标题", sourceTitle: "音乐名称", section }]]);
    assert.deepEqual(contentMeta(item, lookup), { title: "音乐名称", section: `音乐 · ${label}` });
    assert.deepEqual(contentMeta({ contentType: "music", contentSlug: item.contentSlug }, new Map()), { title: "classical/example", section: "音乐 · 内容" });
  }
});
