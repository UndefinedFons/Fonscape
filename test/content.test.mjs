import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { staticContentTargets } from "../functions/_generated/content-targets.js";
import { collectMetingLibraryTargets, collectMetingSongTargets } from "../scripts/generate-content-targets.ts";
import {
  assertUniqueEntries,
  parseContentDate,
  parseMusicReview,
  parseMusicReviewMetadata,
  parsePoem,
  parsePoemMetadata,
  parsePost,
  parsePostMetadata,
  sortNewestFirst,
} from "../src/content/frontmatter.ts";
import { getArticleOutline } from "../src/content/markdown.ts";
import { getHomeContent } from "../src/pages/homeContent.ts";
import { sortMusicLibrary } from "../src/pages/musicContent.ts";

const definitions = [
  ["post", "posts", parsePost, (entry) => entry.slug],
  ["poem", "poems", parsePoem, (entry) => entry.slug],
  ["music", "music", parseMusicReview, (entry) => `${entry.section}/${entry.slug}`],
];

async function listMarkdownFiles(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
  const files = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith(".")) continue;
    const relativeName = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listMarkdownFiles(fullPath, relativeName));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(relativeName);
  }
  return files;
}

test("repo Markdown files match staticContentTargets and reserved/overlong slugs are rejected", async () => {
  for (const [type, directory, parser, target] of definitions) {
    const names = await listMarkdownFiles(join(process.cwd(), "src", "content", directory));
    const parsedTargets = [];
    for (const name of names) {
      const path = join(process.cwd(), "src", "content", directory, name);
      parsedTargets.push(target(parser(path, await readFile(path, "utf8"))));
    }
    const systemTargets = type === "post" ? ["site-about", "site-friends"] : [];
    assert.deepEqual([...parsedTargets, ...systemTargets].sort(), staticContentTargets[type]);
  }
  for (const reserved of ["site-about", "site-friends"]) {
    assert.throws(() => parsePost(`${reserved}.md`, `---\ntitle: "冲突"\ndate: "2026-01-01"\ncategory: "记录"\n---\n正文`), /系统保留地址/u);
  }
  const longSlug = "a".repeat(115);
  assert.throws(() => parseMusicReview(`${longSlug}.md`, `---\nslug: "${longSlug}"\ndate: "2026-01-01"\nsection: "songs"\nsourceTitle: "超长曲目"\n---\n正文`), /超过 120 个字符上限/u);
});

test("post, poem, and music parsers preserve custom categories and omit bodies in metadata mode", () => {
  const poem = parsePoem("example.md", "---\ntitle: 示例小诗\ndate: 2026-01-01\n---\n第一行\n第二行\n第三行\n第四行");
  assert.deepEqual(poem.lines, ["第一行", "第二行", "第三行", "第四行"]);
  const poemMeta = parsePoemMetadata("poem.md", "---\ntitle: 小诗\ndate: 2026-01-01\n---\n一\n二\n三\n四");
  assert.equal(Object.hasOwn(poemMeta, "lines"), false);
  assert.deepEqual(poemMeta.previewLines, ["一", "二", "三"]);

  const postSource = "---\ntitle: 文章\ndate: 2026-01-01\ncategory: 摄影\ncontent: 不应覆盖正文\n---\n首段摘要。\n\n## 第一节\n\n正文。";
  assert.equal(parsePost("post.md", postSource).category, "摄影");
  const postMeta = parsePostMetadata("post.md", postSource);
  assert.equal(Object.hasOwn(postMeta, "content"), false);
  assert.equal(postMeta.firstParagraph, "首段摘要。");
  assert.equal(postMeta.category, "摄影");

  const musicMeta = parseMusicReviewMetadata("music.md", '---\ntitle: 音乐\nurl: "https://music.163.com/song?id=123"\ndate: 2026-01-01\n---\n听见一首歌。');
  assert.equal(Object.hasOwn(musicMeta, "content"), false);
  assert.equal(musicMeta.firstParagraph, "听见一首歌。");
  assert.equal(musicMeta.featured, false);
});

test("invalid frontmatter, wrong field types, and bad pin configs are rejected", () => {
  assert.throws(() => parsePost("broken.md", "---\ntitle: A\ntitle: B\ndate: 2026-07-30\ncategory: 开发\n---\nBody"), /字段 title 重复/u);
  assert.throws(() => parsePost("broken.md", "---\ntitle: A\ndate: 2026-02-31T12:00\ncategory: 开发\n---\nBody"), /date 格式无效/u);
  assert.throws(() => parsePost("broken.md", "---\ntitle: A\nslug: notes//foo\ndate: 2026-07-30\ncategory: 开发\n---\nBody"), /slug 格式无效/u);
  assert.throws(() => parsePost("broken.md", "---\ntitle: A\ndate: 2026-07-30\ncategory: 开发\ncoverMode: side\n---\nBody"), /coverMode 必须是 wide 或 none/u);
  assert.throws(() => parsePost("broken.md", "---\ntitle: A\ndate: 2026-07-30\ncategory: 开发\nfeatured: false\nfeaturedOrder: 2\n---\nBody"), /未置顶，不能配置 featuredOrder/u);
  assert.throws(() => parsePost("broken.md", '---\ntitle: {"obj":1}\ndate: 2026-07-30\ncategory: 开发\n---\nBody'), /title 必须是非空字符串/u);
  assert.throws(() => parsePost("broken.md", '---\ntitle: A\ndate: 2026-07-30\ncategory: 开发\nfeatured: "false"\n---\nBody'), /featured 必须是布尔值/u);
  assert.throws(() => parsePost("broken.md", '---\ntitle: A\ndate: 2026-07-30\ncategory: 开发\nmusic: {"url":"https://music.163.com/album?id=1"}\n---\nBody'), /单曲链接/u);
  assert.throws(() => parseMusicReview("music.md", '---\ntitle: M\nurl: "https://music.163.com/song?id=123"\ndate: 2026-07-30\nfeatured: true\nfeaturedOrder: 1.5\n---\nBody'), /featuredOrder 必须是正整数/u);
  assert.throws(() => parseMusicReview("music.md", "---\ntitle: M\nsection: artists\ndate: 2026-01-01\n---\n"), /songs、albums 或 playlists/u);
});

test("article outlines preserve hierarchy, ignore code blocks, and keep numbering opt-in", () => {
  const markdown = "引言\n\n~~~md\n## 假标题\n~~~\n    ## 缩进假标题\n## 第一章\n### 子节\n#### 细节\n## 第二章";
  const plain = getArticleOutline(markdown);
  assert.deepEqual(plain.map((item) => item.title), ["序章", "第一章", "子节", "细节", "第二章"]);
  assert.deepEqual(plain.map((item) => item.number), ["", "", "", "", ""]);
  const numbered = getArticleOutline(markdown, true);
  assert.deepEqual(numbered.map(({ id, number, parentId }) => ({ id, number, parentId })), [
    { id: "article-prologue", number: "00", parentId: undefined },
    { id: "article-section-1", number: "01", parentId: undefined },
    { id: "article-section-1-1", number: "1.1", parentId: "article-section-1" },
    { id: "article-section-1-1-1", number: "1.1.1", parentId: "article-section-1-1" },
    { id: "article-section-2", number: "02", parentId: undefined },
  ]);
});

test("Meting target collectors deduplicate referenced songs and direct library URLs", () => {
  const collections = [
    ["post", [{
      entry: {
        url: "https://music.163.com/playlist?id=12345",
        music: { url: "https://music.163.com/song?id=27557102" },
        musicBlocks: [
          { url: "https://music.163.com/#/song?id=27557102" },
          { url: "https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV" },
          { src: "/audio/local.mp3", title: "Local", artist: "Artist" },
        ],
      },
    }]],
    ["music", [
      { entry: { section: "albums", url: "https://music.163.com/album?id=34720827" } },
      { entry: { section: "songs", url: "https://music.163.com/song?id=27557102" } },
      { entry: { section: "songs", url: "https://y.qq.com/n/ryqq/playlistDetail/0039MnYb0qxYhV" } },
      { entry: { section: "albums", url: "https://music.163.com/artist?id=12345" } },
    ]],
  ];
  assert.deepEqual(collectMetingSongTargets(collections), ["netease:27557102", "tencent:0039MnYb0qxYhV"]);
  assert.deepEqual(collectMetingLibraryTargets(collections), [
    "netease:album:34720827",
    "netease:song:27557102",
    "tencent:playlist:0039MnYb0qxYhV",
  ]);
});

test("mixed content sorts newest-first, enforces unique keys, and pins sort first in music library", () => {
  const items = [
    { slug: "post", kind: "post", date: "2026-01-01T12:00" },
    { slug: "poem", kind: "poem", date: "2025-07-07" },
    { slug: "music", kind: "music", date: "2026-01-01T05:00Z" },
  ];
  assert.equal(parseContentDate("2026-01-01T12:00")?.toISOString(), "2026-01-01T12:00:00.000Z");
  assert.deepEqual(items.sort(sortNewestFirst).map((item) => item.kind), ["post", "music", "poem"]);
  assert.doesNotThrow(() => assertUniqueEntries([
    { slug: "hello", section: "songs" },
    { slug: "hello", section: "albums" },
  ], "音乐", (entry) => `${entry.section}/${entry.slug}`));

  const music = [
    { slug: "newest", date: "2026-09-10", featured: false },
    { slug: "pin-later", date: "2025-01-01", featured: true, featuredOrder: 10 },
    { slug: "pin-first", date: "2025-03-01", featured: true, featuredOrder: 2 },
    { slug: "pin-unordered-old", date: "2025-01-01", featured: true },
    { slug: "ordinary", date: "2026-09-01", featured: false },
    { slug: "pin-unordered-new", date: "2026-01-01", featured: true },
  ];
  assert.deepEqual(sortMusicLibrary(music).map((entry) => entry.slug), [
    "pin-first",
    "pin-later",
    "pin-unordered-new",
    "pin-unordered-old",
    "newest",
    "ordinary",
  ]);
});

test("home content leaves unpinned sites empty, orders explicit pins, and limits each feed", () => {
  const empty = getHomeContent([
    { slug: "new", date: "2026-08-02", featured: false },
    { slug: "old", date: "2026-08-01", featured: false },
  ], [], {});
  assert.deepEqual(empty.featuredPosts, []);
  assert.deepEqual(empty.recentPosts.map((post) => post.slug), ["new", "old"]);
  assert.equal(empty.musicCount, 0);

  const posts = Array.from({ length: 7 }, (_, index) => ({
    slug: `post-${index}`,
    date: `2026-08-${String(index + 1).padStart(2, "0")}`,
    featured: index < 3,
    featuredOrder: index === 0 ? 20 : index === 1 ? 10 : undefined,
  }));
  const poems = Array.from({ length: 6 }, (_, index) => ({ slug: `poem-${index}`, date: `2026-07-${String(index + 1).padStart(2, "0")}` }));
  const music = { albums: Array.from({ length: 6 }, (_, index) => ({ slug: `music-${index}`, date: `2026-06-${String(index + 1).padStart(2, "0")}` })) };
  const result = getHomeContent(posts, poems, music);
  assert.deepEqual(result.featuredPosts.map((post) => post.slug), ["post-1", "post-0", "post-2"]);
  assert.equal(result.recentPosts.length, 5);
  assert.equal(result.latestPoems.length, 5);
  assert.equal(result.latestMusic.length, 5);
  assert.equal(result.musicCount, 6);
});
