import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import {
  buildContentDistribution,
  generateContentArtifacts,
  writeGeneratedContentFiles,
} from "../scripts/generate-content-targets.ts";
import { createContentGenerationQueue } from "../vite.config.mjs";

test("content source and output path traversal are rejected while Unicode paths stay valid", { skip: sep === "\\" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "fonscape-content-safety-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = join(root, "src", "content", "posts");
  const outDir = join(root, "public", "fonscape", "content");
  const protectedFile = join(root, ".github", "workflows", "pwn.md");
  await Promise.all([mkdir(sourceDir, { recursive: true }), mkdir(outDir, { recursive: true }), mkdir(join(root, ".github", "workflows"), { recursive: true })]);
  await writeFile(protectedFile, "protected");
  await writeFile(join(outDir, "keep.json"), "previous");

  const traversalName = ["evil", ...Array(6).fill(".."), ".github", "workflows", "pwn.md"].join("\\");
  await writeFile(join(sourceDir, traversalName), "---\ntitle: Attack\ndate: 2026-01-01\ncategory: 记录\n---\n正文");
  await assert.rejects(generateContentArtifacts({ projectRoot: root }), /内容文件路径无效/u);
  await assert.rejects(writeGeneratedContentFiles(new Map([["bodies/post/../../../../../.github/workflows/pwn.md", "bad"]]), outDir), /生成内容路径无效/u);
  assert.equal(await readFile(protectedFile, "utf8"), "protected");
  assert.equal(await readFile(join(outDir, "keep.json"), "utf8"), "previous");

  const record = { name: "notes/风起.md", source: "./posts/notes/风起.md", raw: "正文", entry: { slug: "safe", title: "安全", date: "2026-01-01", category: "记录", featured: false, tags: [], wordCount: 1 } };
  assert.equal(buildContentDistribution([["post", [record]]]).files.get("bodies/post/notes/风起.md"), "正文");
  await writeGeneratedContentFiles(new Map([["bodies/post/notes/风起.md", "正文"]]), outDir);
  assert.equal(await readFile(join(outDir, "bodies", "post", "notes", "风起.md"), "utf8"), "正文");
});

test("content generation queue surfaces errors and keeps queued hot updates serialized", async () => {
  const err = new Error("invalid Markdown");
  let attempts = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const events = [];
  const run = createContentGenerationQueue(async () => {
    attempts += 1;
    events.push(`start ${attempts}`);
    if (attempts === 1) { await pending; events.push("finish 1"); throw err; }
    events.push(`finish ${attempts}`);
    return "recovered";
  });
  const first = run();
  const second = run();
  await Promise.resolve();
  assert.deepEqual(events, ["start 1"]);
  release();
  await assert.rejects(first, (e) => e === err);
  assert.equal(await second, "recovered");
  assert.deepEqual(events, ["start 1", "finish 1", "start 2", "finish 2"]);
});

test("listing chunks omit detail-only inline responsive images and bound homepage firstParagraph", () => {
  const imageCatalog = {
    "/assets/cover.png": { width: 1200, height: 630, candidates: [{ src: "/gen/cover-600.webp", width: 600 }] },
    "/assets/inline.png": { width: 800, height: 600, candidates: [{ src: "/gen/inline-400.webp", width: 400 }] },
  };
  const longParagraph = "a".repeat(500);
  const record = {
    name: "demo.md",
    source: "./posts/demo.md",
    raw: "![inline](/assets/inline.png)\n\n" + longParagraph,
    entry: {
      slug: "demo",
      title: "Demo",
      date: "2026-01-01",
      category: "记录",
      featured: false,
      tags: [],
      wordCount: 500,
      image: "/assets/cover.png",
      firstParagraph: longParagraph,
    },
  };
  const { manifest, files } = buildContentDistribution([["post", [record]]], imageCatalog);
  const page = JSON.parse(files.get("pages/post/0.json"));
  const detail = JSON.parse(files.get("entries/post/demo.json"));
  assert.deepEqual(Object.keys(page[0].responsiveImages), ["/assets/cover.png"]);
  assert.deepEqual(Object.keys(detail.responsiveImages), ["/assets/cover.png", "/assets/inline.png"]);
  assert.equal(Array.from(manifest.collections.post.home.latest[0].firstParagraph).length, 241);

  const excerptRecord = { ...record, entry: { ...record.entry, slug: "with-excerpt", excerpt: "短摘要" } };
  const withExcerpt = buildContentDistribution([["post", [excerptRecord]]], imageCatalog);
  assert.equal(withExcerpt.manifest.collections.post.home.latest[0].firstParagraph, undefined);
});
