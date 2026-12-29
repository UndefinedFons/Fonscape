import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMusicMetadataResolver, resolveMusicMetadata } from "../scripts/music-metadata.ts";
import { generateContentArtifacts } from "../scripts/generate-content-targets.ts";
import { parseMusicReview } from "../src/content/frontmatter.ts";

const metadata = { sourceTitle: "音乐名称", sourceMeta: "音乐人", image: "https://images.example.test/cover.jpg" };
const target = { source: "netease", type: "album", id: "123" };

async function workspace(context) {
  const root = await mkdtemp(join(tmpdir(), "fonscape-music-metadata-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src/content/music"), { recursive: true });
  return root;
}

test("provider metadata keeps song, album, and playlist identities separate on NetEase and QQ", async () => {
  const cases = [
    ["netease", "song", { songs: [{ name: "音乐名称", ar: [{ name: "音乐人" }], al: { picUrl: metadata.image } }] }],
    ["netease", "album", { album: { name: "音乐名称", artists: [{ name: "音乐人" }], picUrl: metadata.image }, songs: [{ name: "不是专辑" }] }],
    ["netease", "playlist", { playlist: { name: "音乐名称", creator: { nickname: "音乐人" }, coverImgUrl: metadata.image } }],
    ["tencent", "song", { data: [{ name: "音乐名称", singer: [{ name: "音乐人" }], album: { mid: "mid" } }] }],
    ["tencent", "album", { data: { getAlbumInfo: { Falbum_name: "音乐名称" }, getSingerInfo: { Fsinger_name: "音乐人" } } }],
    ["tencent", "playlist", { data: { cdlist: [{ dissname: "音乐名称", nickname: "音乐人", logo: metadata.image }] } }],
  ];
  for (const [source, type, response] of cases) {
    const client = { [type]: async () => JSON.stringify(response), pic: async () => JSON.stringify({ url: metadata.image }) };
    assert.deepEqual(await resolveMusicMetadata({ source, type, id: "123" }, client), metadata, `${source} ${type}`);
    await assert.rejects(resolveMusicMetadata({ source, type, id: "123" }, { ...client, [type]: async () => "{}" }), /未返回音乐名称/u);
  }
});

test("URL/date inference, manual overrides, and generated artifacts share metadata without editing Markdown", async (context) => {
  assert.throws(() => parseMusicReview("missing-date.md", "---\nurl: https://music.163.com/song?id=123\n---\n"), /date/u);
  assert.throws(() => parseMusicReview("external.md", "---\nurl: https://example.test/music\ndate: 2026-10-03\n---\n"), /section.*sourceTitle/u);

  const root = await workspace(context);
  const raw = "---\nurl: https://music.163.com/album?id=123\ndate: 2026-10-03\n---\n**正文。**\n";
  const override = "---\nurl: https://music.163.com/album?id=123\ndate: 2026-10-03\nsourceTitle: \"\"\nsourceMeta: \"手动音乐人\"\nimage: \"\"\n---\n正文\n";
  await writeFile(join(root, "src/content/music/note.md"), raw);
  await writeFile(join(root, "src/content/music/override.md"), override);
  let calls = 0;
  await generateContentArtifacts({ projectRoot: root, resolveMetadata: async () => { calls += 1; return metadata; } });
  assert.equal(calls, 1);
  assert.equal(await readFile(join(root, "src/content/music/note.md"), "utf8"), raw);
  const pages = JSON.parse(await readFile(join(root, "public/fonscape/content/pages/music/0.json"), "utf8"));
  assert.equal(pages.find((p) => p.slug === "note").sourceTitle, metadata.sourceTitle);
  assert.equal(pages.find((p) => p.slug === "override").sourceMeta, "手动音乐人");
  assert.equal(pages.find((p) => p.slug === "override").image, "");
});

test("failed metadata requests never poison the cache or overwrite prior generated content", async (context) => {
  const root = await workspace(context);
  let calls = 0;
  const resolve = createMusicMetadataResolver(root, async () => { calls += 1; if (calls <= 2) throw new Error("down"); return metadata; });
  await assert.rejects(resolve(target), /down/u);
  assert.deepEqual(await resolve(target), metadata);
  const cached = createMusicMetadataResolver(root, async () => { throw new Error("should use cache"); });
  assert.deepEqual(await cached(target), metadata);

  await writeFile(join(root, "src/content/music/broken.md"), "---\nurl: https://music.163.com/album?id=456\ndate: 2026-10-03\n---\n");
  await mkdir(join(root, "public/fonscape/content"), { recursive: true });
  await writeFile(join(root, "public/fonscape/content/previous.json"), "previous");
  await assert.rejects(generateContentArtifacts({ projectRoot: root, resolveMetadata: async () => { throw new Error("down"); } }), /broken\.md/u);
  assert.equal(await readFile(join(root, "public/fonscape/content/previous.json"), "utf8"), "previous");
});
