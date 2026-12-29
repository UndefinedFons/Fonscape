import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import test from "node:test";
import worker, { audioAssetSizes, canonicalAudioPathname } from "../worker/index.ts";
import { migratedDatabase, seedUser } from "./helpers/runtime-database.mjs";

function executionContext() {
  return { waitUntil() {} };
}

async function repositoryAudioPaths(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      paths.push(...await repositoryAudioPaths(new URL(`${encodeURIComponent(entry.name)}/`, directory), relativePath));
    } else if (entry.isFile()) {
      paths.push(`/audio/${relativePath.split("/").map(encodeURIComponent).join("/")}`);
    }
  }
  return paths;
}

test("Worker routes API requests through the shared Cloudflare handler", async () => {
  const response = await worker.fetch(
    new Request("https://example.com/api/not-a-real-route"),
    { ASSETS: { fetch: () => Promise.reject(new Error("API requests must not reach assets")) } },
    executionContext(),
  );

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "接口不存在。", code: "not_found" });
});

test("Worker routes audio requests through the existing range handler", async () => {
  const bytes = new TextEncoder().encode("0123456789");
  let assetRequests = 0;
  const response = await worker.fetch(
    new Request("https://example.com/audio/example.mp3", { headers: { Range: "bytes=2-5" } }),
    {
      ASSETS: {
        fetch: async (request) => {
          assetRequests += 1;
          assert.equal(request.headers.has("Range"), false);
          return new Response(bytes, {
            headers: { "Content-Length": String(bytes.byteLength), "Content-Type": "audio/mpeg" },
          });
        },
      },
    },
    executionContext(),
  );

  assert.equal(response.status, 206);
  assert.equal(assetRequests, 1);
  assert.equal(response.headers.get("Content-Range"), "bytes 2-5/10");
  assert.equal(await response.text(), "2345");
});

test("Worker audio size metadata matches every repository audio asset", async () => {
  const audioDirectory = new URL("../public/audio/", import.meta.url);
  const audioPaths = (await repositoryAudioPaths(audioDirectory)).sort();

  assert.deepEqual(audioPaths, Object.keys(audioAssetSizes).sort());
  for (const [pathname, expectedSize] of Object.entries(audioAssetSizes)) {
    const metadata = await stat(new URL(`../public${pathname}`, import.meta.url));
    assert.equal(metadata.size, expectedSize, `${pathname} size metadata is stale`);
  }
});

test("Worker canonicalizes equivalent audio pathname escapes", () => {
  assert.equal(canonicalAudioPathname("/audio/%e9%9f%b3%e4%b9%90.mp3"), "/audio/%E9%9F%B3%E4%B9%90.mp3");
  assert.equal(canonicalAudioPathname("/audio/mix%20one.mp3"), "/audio/mix%20one.mp3");
});

test("Worker delegates non-dynamic paths to Static Assets unchanged", async () => {
  let receivedRequest;
  const response = await worker.fetch(
    new Request("https://example.com/posts?tag=开发", { headers: { Accept: "text/html" } }),
    {
      ASSETS: {
        fetch: async (request) => {
          receivedRequest = request;
          return new Response("spa-shell", { headers: { "Content-Type": "text/html" } });
        },
      },
    },
    executionContext(),
  );

  assert.equal(receivedRequest.url, "https://example.com/posts?tag=%E5%BC%80%E5%8F%91");
  assert.equal(receivedRequest.headers.get("Accept"), "text/html");
  assert.equal(await response.text(), "spa-shell");
});

test("Worker serves the setup pathname while redirecting the retired admin route", async () => {
  const assetRequests = [];
  const environment = {
    ASSETS: {
      fetch: async (request) => {
        assetRequests.push(request);
        return new Response("spa-shell", { headers: { "Content-Type": "text/html" } });
      },
    },
  };
  const setup = await worker.fetch(new Request("https://example.com/admin/setup"), environment, executionContext());
  const setupSlash = await worker.fetch(new Request("https://example.com/admin/setup/"), environment, executionContext());
  const retired = await worker.fetch(new Request("https://example.com/admin"), { ASSETS: { fetch: () => Promise.reject(new Error("retired admin must redirect")) } }, executionContext());
  const retiredChild = await worker.fetch(new Request("https://example.com/admin/comments"), environment, executionContext());

  assert.equal(setup.status, 200);
  assert.equal(await setup.text(), "spa-shell");
  assert.equal(setupSlash.status, 200);
  assert.equal(await setupSlash.text(), "spa-shell");
  assert.equal(retired.status, 302);
  assert.equal(retired.headers.get("Location"), "https://example.com/");
  assert.equal(retiredChild.status, 200);
  assert.equal(assetRequests.length, 3);
  assert.deepEqual(assetRequests.map((request) => new URL(request.url).pathname), ["/admin/setup", "/admin/setup/", "/admin/comments"]);
});

test("Worker runs database hygiene through its scheduled handler", async () => {
  const { client, db } = await migratedDatabase();
  const now = 40 * 86_400_000;
  try {
    await seedUser(client, { id: "member-1", username: "reader01", nickname: "读者", role: "member", now });
    await client.batch([
      { sql: "INSERT INTO sessions (id_hash, user_id, expires_at, created_at) VALUES (?, 'member-1', ?, 0)", args: ["expired", now - 1] },
      { sql: "INSERT INTO sessions (id_hash, user_id, expires_at, created_at) VALUES (?, 'member-1', ?, 0)", args: ["active", now + 60_000] },
      { sql: "INSERT INTO rate_limits (key, window_started_at, count, updated_at) VALUES (?, 0, 1, ?)", args: ["stale", now - 9 * 86_400_000] },
      { sql: "INSERT INTO rate_limits (key, window_started_at, count, updated_at) VALUES (?, 0, 1, ?)", args: ["fresh", now] },
      { sql: "INSERT INTO comment_mutations (id, user_id, claim_token, request_hash, status, created_at, updated_at) VALUES (?, 'member-1', 'c1', 'h1', 'completed', 0, ?)", args: ["old-completed", now - 31 * 86_400_000] },
      { sql: "INSERT INTO comment_mutations (id, user_id, claim_token, request_hash, status, created_at, updated_at) VALUES (?, 'member-1', 'c2', 'h2', 'completed', 0, ?)", args: ["recent-completed", now - 29 * 86_400_000] },
      { sql: "INSERT INTO comments (id, content_type, content_slug, user_id, parent_id, reply_to_user_id, body, status, created_at, updated_at) VALUES ('comment-1', 'post', 'example', 'member-1', NULL, NULL, 'hi', 'published', 1, 1)", args: [] },
      { sql: "UPDATE account_usage SET comments_created = 99, updated_at = 0 WHERE user_id = 'member-1'", args: [] },
    ], "write");

    await worker.scheduled({ scheduledTime: now }, { DB: db }, executionContext());

    assert.deepEqual((await client.execute("SELECT id_hash FROM sessions ORDER BY id_hash")).rows, [{ id_hash: "active" }]);
    assert.deepEqual((await client.execute("SELECT key FROM rate_limits ORDER BY key")).rows, [{ key: "fresh" }]);
    assert.deepEqual((await client.execute("SELECT id FROM comment_mutations ORDER BY id")).rows, [{ id: "recent-completed" }]);
    assert.equal(Number((await client.execute("SELECT comments_created FROM account_usage WHERE user_id = 'member-1'")).rows[0].comments_created), 1);
    assert.deepEqual((await client.execute("SELECT content_type, content_slug, active_comments, published_comments FROM comment_target_usage")).rows, [{
      content_type: "post",
      content_slug: "example",
      active_comments: 1,
      published_comments: 1,
    }]);
    assert.deepEqual((await client.execute("SELECT metric, value FROM storage_counters ORDER BY metric")).rows, [
      { metric: "avatar_bytes", value: 0 },
      { metric: "comments_created", value: 1 },
      { metric: "member_accounts", value: 1 },
    ]);
  } finally {
    await client.close();
  }
});

test("Wrangler config schedules weekly runtime reconciliation", async () => {
  const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  assert.deepEqual(config.triggers?.crons, ["17 3 * * SUN"]);
});
