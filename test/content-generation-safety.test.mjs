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
