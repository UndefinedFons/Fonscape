import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import test from "node:test";
import worker, { audioAssetSizes, canonicalAudioPathname } from "../worker/index.ts";
import { migratedDatabase, seedUser } from "./helpers/runtime-database.mjs";

const executionContext = () => ({ waitUntil() {} });

async function repositoryAudioPaths(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) paths.push(...await repositoryAudioPaths(new URL(`${encodeURIComponent(entry.name)}/`, directory), relativePath));
    else if (entry.isFile()) paths.push(`/audio/${relativePath.split("/").map(encodeURIComponent).join("/")}`);
  }
  return paths;
}

test("Worker routes API requests, audio ranges, and canonicalizes escaped audio paths", async () => {
  const apiRes = await worker.fetch(
    new Request("https://example.com/api/not-a-real-route"),
    { ASSETS: { fetch: () => Promise.reject(new Error("API must not hit assets")) } },
    executionContext(),
  );
  assert.equal(apiRes.status, 404);

  const bytes = new TextEncoder().encode("0123456789");
  const audioRes = await worker.fetch(
    new Request("https://example.com/audio/example.mp3", { headers: { Range: "bytes=2-5" } }),
    { ASSETS: { fetch: async (req) => { assert.equal(req.headers.get("Range"), "bytes=2-5"); return new Response(bytes, { headers: { "Content-Length": "10", "Content-Type": "audio/mpeg" } }); } } },
    executionContext(),
  );
  assert.equal(audioRes.status, 206);
  assert.equal(await audioRes.text(), "2345");
  assert.equal(canonicalAudioPathname("/audio/%e9%9f%b3%e4%b9%90.mp3"), "/audio/%E9%9F%B3%E4%B9%90.mp3");
});

test("Worker delegates static assets, serves /admin/setup, and redirects retired /admin", async () => {
  const assetPaths = [];
  const env = { ASSETS: { fetch: async (req) => { assetPaths.push(new URL(req.url).pathname); return new Response("spa"); } } };
  assert.equal((await worker.fetch(new Request("https://example.com/posts"), env, executionContext())).status, 200);
  assert.equal((await worker.fetch(new Request("https://example.com/admin/setup"), env, executionContext())).status, 200);
  const retired = await worker.fetch(new Request("https://example.com/admin"), env, executionContext());
  assert.equal(retired.status, 302);
  assert.equal(retired.headers.get("Location"), "https://example.com/");
  assert.deepEqual(assetPaths, ["/posts", "/admin/setup"]);
});

test("Worker converts HTML SPA fallback for missing /fonscape/content/* assets to 404", async () => {
  let cancelled = false;
  const htmlFallbackEnv = {
    ASSETS: {
      fetch: async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode("<!doctype html>")); controller.close(); },
        cancel() { cancelled = true; },
      }), { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }),
    },
  };
  const missing = await worker.fetch(
    new Request("https://example.com/fonscape/content/entries/post/missing.json"),
    htmlFallbackEnv,
    executionContext(),
  );
  assert.equal(missing.status, 404);
  assert.equal(cancelled, true);

  const jsonEnv = {
    ASSETS: {
      fetch: async () => Response.json({ key: "ok" }),
    },
  };
  const found = await worker.fetch(
    new Request("https://example.com/fonscape/content/entries/post/ok.json"),
    jsonEnv,
    executionContext(),
  );
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), { key: "ok" });
});

test("Worker audio size metadata matches repository public/audio assets", async () => {
  const paths = (await repositoryAudioPaths(new URL("../public/audio/", import.meta.url))).sort();
  assert.deepEqual(paths, Object.keys(audioAssetSizes).sort());
  for (const [pathname, expected] of Object.entries(audioAssetSizes)) {
    assert.equal((await stat(new URL(`../public${pathname}`, import.meta.url))).size, expected, pathname);
  }
});

test("Worker scheduled handler runs DB hygiene and Wrangler schedules weekly cron", async () => {
  const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  assert.deepEqual(config.triggers?.crons, ["17 3 * * SUN"]);
  const { client, db } = await migratedDatabase();
  const now = 40 * 86_400_000;
  try {
    await seedUser(client, { id: "member-1", now });
    await client.batch([
      { sql: "INSERT INTO sessions (id_hash, user_id, expires_at, created_at) VALUES ('expired', 'member-1', ?, 0), ('active', 'member-1', ?, 0)", args: [now - 1, now + 60_000] },
      { sql: "INSERT INTO comments (id, content_type, content_slug, user_id, body, status, created_at, updated_at) VALUES ('c1', 'post', 'ex', 'member-1', 'hi', 'published', 1, 1)", args: [] },
      { sql: "UPDATE account_usage SET comments_created = 99, updated_at = 0 WHERE user_id = 'member-1'", args: [] },
    ], "write");
    await worker.scheduled({ scheduledTime: now }, { DB: db }, executionContext());
    assert.deepEqual((await client.execute("SELECT id_hash FROM sessions")).rows, [{ id_hash: "active" }]);
    assert.equal(Number((await client.execute("SELECT comments_created FROM account_usage")).rows[0].comments_created), 1);
  } finally {
    await client.close();
  }
});
