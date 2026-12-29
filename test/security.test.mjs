import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanupRuntimeData,
  clientSubjects,
  consumeFixedWindow,
  consumeFixedWindowDecision,
  limitFromEnv,
  networkPrefix,
  protectAdminBootstrap,
  protectAvatar,
  protectComment,
  protectContentView,
  protectLogin,
  protectProfileUpdate,
  protectRegistration,
  rateLimitSecret,
  reconcileRuntimeCounters,
} from "../functions/_lib/abuse.ts";
import {
  ApiError,
  commentRow,
  constantTimeEqual,
  parseCookies,
  publicUser,
  readJson,
  readLimitedBody,
} from "../functions/_lib/community.ts";
import { migratedDatabase, seedUser } from "./helpers/runtime-database.mjs";

function securityContext(db, ip, env = {}) {
  return {
    request: new Request("https://example.com/api/test", {
      headers: { "CF-Connecting-IP": ip },
    }),
    env: { DB: db, ...env },
    data: {},
  };
}

async function assertRateLimited(action) {
  await assert.rejects(action, (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 429);
    assert.equal(error.code, "rate_limited");
    return true;
  });
}

test("network scopes group IPv4 by /24 and IPv6 by /64", () => {
  assert.equal(networkPrefix("203.0.113.42"), "203.0.113.0/24");
  assert.equal(networkPrefix("2001:db8:abcd:12::99"), "2001:db8:abcd:12::/64");
  assert.equal(networkPrefix("not-an-address"), "unknown");
});

test("client identifiers prefer Cloudflare's connecting address", () => {
  const request = new Request("https://example.com/api/auth/register", {
    headers: { "CF-Connecting-IP": "203.0.113.9" },
  });
  assert.deepEqual(clientSubjects(request), {
    address: "203.0.113.9",
    network: "203.0.113.0/24",
  });
});

test("limit configuration rejects configured values outside its strict bounds", () => {
  assert.equal(limitFromEnv({ LIMIT: "12" }, "LIMIT", 5), 12);
  assert.equal(limitFromEnv({}, "LIMIT", 5), 5);
  assert.throws(() => limitFromEnv({ LIMIT: "0" }, "LIMIT", 5), (error) => error instanceof ApiError && error.code === "rate_limit_invalid");
  assert.throws(() => limitFromEnv({ LIMIT: "2.5" }, "LIMIT", 5), (error) => error instanceof ApiError && error.code === "rate_limit_invalid");
  assert.throws(() => limitFromEnv({ LIMIT: "1001" }, "LIMIT", 5), (error) => error instanceof ApiError && error.code === "rate_limit_invalid");
});

test("scoped abuse limits isolate subjects before global capacity and admins bypass member throttles", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const admin = { id: "admin-1", role: "admin" };
    const member = { id: "member-1", role: "member" };
    const adminEnv = { COMMENT_USER_10M: "1", AVATAR_USER_DAILY: "1", PROFILE_USER_HOURLY: "1" };

    await protectComment(securityContext(db, "203.0.113.9", adminEnv), admin);
    await protectComment(securityContext(db, "203.0.113.9", adminEnv), admin);
    await protectAvatar(securityContext(db, "203.0.113.9", adminEnv), admin);
    await protectAvatar(securityContext(db, "203.0.113.9", adminEnv), admin);
    await protectProfileUpdate(securityContext(db, "203.0.113.9", adminEnv), admin);
    await protectProfileUpdate(securityContext(db, "203.0.113.9", adminEnv), admin);
    assert.equal(Number((await client.execute("SELECT COUNT(*) AS count FROM rate_limits")).rows[0].count), 0);

    await protectComment(securityContext(db, "203.0.113.9", adminEnv), member);
    await assertRateLimited(() => protectComment(securityContext(db, "203.0.113.9", adminEnv), member));
    await protectAvatar(securityContext(db, "203.0.113.9", adminEnv), member);
    await assertRateLimited(() => protectAvatar(securityContext(db, "203.0.113.9", adminEnv), member));
    await protectProfileUpdate(securityContext(db, "203.0.113.9", adminEnv), member);
    await assertRateLimited(() => protectProfileUpdate(securityContext(db, "203.0.113.9", adminEnv), member));

    const registerEnv = { REGISTER_IP_DAILY: "1", REGISTER_NETWORK_DAILY: "2", REGISTER_GLOBAL_DAILY: "2" };
    await protectRegistration(securityContext(db, "203.0.113.10", registerEnv));
    await assertRateLimited(() => protectRegistration(securityContext(db, "203.0.113.10", registerEnv)));
    await protectRegistration(securityContext(db, "198.51.100.10", registerEnv));

    const loginEnv = { LOGIN_ACCOUNT_15M: "1", LOGIN_IP_15M: "2", LOGIN_GLOBAL_15M: "2", LOGIN_GLOBAL_DAILY: "2" };
    await protectLogin(securityContext(db, "203.0.113.11", loginEnv), "reader");
    await assertRateLimited(() => protectLogin(securityContext(db, "203.0.113.11", loginEnv), "reader"));
    await protectLogin(securityContext(db, "203.0.113.11", loginEnv), "other");

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await protectAdminBootstrap(securityContext(db, "203.0.113.12"));
    }
    await assertRateLimited(() => protectAdminBootstrap(securityContext(db, "203.0.113.12")));
    await protectAdminBootstrap(securityContext(db, "198.51.100.12"));

    const viewEnv = { VIEW_GLOBAL_HOURLY: "1" };
    await protectContentView(securityContext(db, "203.0.113.13", viewEnv));
    await assertRateLimited(() => protectContentView(securityContext(db, "198.51.100.13", viewEnv)));
  } finally {
    await client.close();
  }
});

test("rate-limit secret is generated once in the database without an environment variable", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const contexts = Array.from({ length: 8 }, () => ({ env: { DB: db }, data: {} }));
    const secrets = await Promise.all(contexts.map((context) => rateLimitSecret(context)));
    assert.equal(new Set(secrets).size, 1);
    assert.match(secrets[0], /^[a-f0-9]{64}$/u);
    assert.equal((await client.execute("SELECT rate_limit_secret FROM site_runtime WHERE id = 1")).rows[0].rate_limit_secret, secrets[0]);
  } finally {
    await client.close();
  }
});

test("fixed-window limits block concurrent excess and reopen after the window", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const attempts = await Promise.all(Array.from({ length: 8 }, () => (
      consumeFixedWindow(db, "comment:user:1", 3, 60_000, 1_000_000)
    )));
    assert.equal(attempts.filter(Boolean).length, 3);
    assert.equal(await consumeFixedWindow(db, "comment:user:1", 3, 60_000, 1_060_001), true);
  } finally {
    await client.close();
  }
});

test("fixed-window decisions expose remaining quota and the exact reset time", async () => {
  const { client, db } = await migratedDatabase();
  try {
    assert.deepEqual(await consumeFixedWindowDecision(db, "register:ip", 2, 10_000, 12_000), {
      allowed: true,
      limit: 2,
      remaining: 1,
      resetAt: 22_000,
      retryAfterSeconds: null,
    });
    assert.deepEqual(await consumeFixedWindowDecision(db, "register:ip", 2, 10_000, 15_250), {
      allowed: true,
      limit: 2,
      remaining: 0,
      resetAt: 22_000,
      retryAfterSeconds: null,
    });
    assert.deepEqual(await consumeFixedWindowDecision(db, "register:ip", 2, 10_000, 19_250), {
      allowed: false,
      limit: 2,
      remaining: 0,
      resetAt: 22_000,
      retryAfterSeconds: 3,
    });
  } finally {
    await client.close();
  }
});

test("runtime maintenance keeps request cleanup separate from counter reconciliation", async () => {
  const { client, db } = await migratedDatabase();
  try {
    await seedUser(client, { id: "member-1", username: "reader", nickname: "读者", role: "member", now: 1_000 });
    await client.batch([
      { sql: "INSERT INTO sessions (id_hash, user_id, expires_at, created_at) VALUES (?, 'member-1', ?, 0)", args: ["expired", 999] },
      { sql: "INSERT INTO sessions (id_hash, user_id, expires_at, created_at) VALUES (?, 'member-1', ?, 0)", args: ["active", 1_001] },
      { sql: "INSERT INTO rate_limits (key, window_started_at, count, updated_at) VALUES (?, 0, 1, ?)", args: ["stale", 1_000 - 9 * 86_400_000] },
      { sql: "INSERT INTO rate_limits (key, window_started_at, count, updated_at) VALUES (?, 0, 1, ?)", args: ["fresh", 1_000] },
      { sql: "INSERT INTO comment_mutations (id, user_id, claim_token, request_hash, status, created_at, updated_at) VALUES (?, 'member-1', 'c1', 'h1', 'completed', 0, ?)", args: ["old-completed", 1_000 - 31 * 86_400_000] },
      { sql: "INSERT INTO comment_mutations (id, user_id, claim_token, request_hash, status, created_at, updated_at) VALUES (?, 'member-1', 'c2', 'h2', 'completed', 0, ?)", args: ["recent-completed", 1_000 - 29 * 86_400_000] },
      { sql: "INSERT INTO comment_mutations (id, user_id, claim_token, request_hash, status, created_at, updated_at) VALUES (?, 'member-1', 'c3', 'h3', 'pending', 0, ?)", args: ["old-pending", 1_000 - 31 * 86_400_000] },
      { sql: "INSERT INTO comments (id, content_type, content_slug, user_id, parent_id, reply_to_user_id, body, status, created_at, updated_at) VALUES ('published', 'post', 'example', 'member-1', NULL, NULL, 'hi', 'published', 1, 1)", args: [] },
      { sql: "INSERT INTO comments (id, content_type, content_slug, user_id, parent_id, reply_to_user_id, body, status, created_at, updated_at) VALUES ('deleted', 'post', 'example', 'member-1', NULL, NULL, '[已删除]', 'deleted', 1, 1)", args: [] },
      { sql: "UPDATE account_usage SET comments_created = 99, updated_at = 0 WHERE user_id = 'member-1'", args: [] },
    ], "write");
    const cleanup = await cleanupRuntimeData(db, 1_000);
    assert.deepEqual(cleanup, { expiredSessions: 1, staleRateLimits: 1, staleCommentMutations: 1 });
    assert.deepEqual((await client.execute("SELECT id_hash FROM sessions ORDER BY id_hash")).rows, [{ id_hash: "active" }]);
    assert.deepEqual((await client.execute("SELECT key FROM rate_limits ORDER BY key")).rows, [{ key: "fresh" }]);
    assert.deepEqual((await client.execute("SELECT id FROM comment_mutations ORDER BY id")).rows, [
      { id: "old-pending" },
      { id: "recent-completed" },
    ]);
    assert.deepEqual((await client.execute("SELECT comments_created FROM account_usage")).rows, [{ comments_created: 99 }]);
    const reconciliation = await reconcileRuntimeCounters(db, 1_000);
    assert.deepEqual(reconciliation, { reconciledAccounts: 1 });
    assert.deepEqual((await client.execute("SELECT comments_created FROM account_usage")).rows, [{ comments_created: 1 }]);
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

test("bounded JSON parsing accepts small objects and rejects oversized bodies", async () => {
  const valid = new Request("https://example.com/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ok: true }),
  });
  assert.deepEqual(await readJson(valid, 64), { ok: true });

  const oversized = new Request("https://example.com/api/test", {
    method: "POST",
    body: "x".repeat(65),
  });
  await assert.rejects(readLimitedBody(oversized, 64), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 413);
    return true;
  });
});

test("JSON request bodies must be objects", async () => {
  for (const body of ["null", "[]", "true", "42", "\"text\""]) {
    const request = new Request("https://example.com/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    await assert.rejects(readJson(request), (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "invalid_json_object");
      return true;
    });
  }
});

test("malformed cookie encoding is ignored instead of throwing", () => {
  const cookies = parseCookies(new Request("https://example.com/api/auth/session", {
    headers: { Cookie: "fonscape_session=%; theme=night%20mode" },
  }));
  assert.equal(cookies.fonscape_session, undefined);
  assert.equal(cookies.theme, "night mode");
});

test("constant-time comparison has a portable Web Crypto fallback", async () => {
  assert.equal(await constantTimeEqual("same value", "same value"), true);
  assert.equal(await constantTimeEqual("same value", "different value"), false);
});

test("avatar URLs are emitted only when the avatar row belongs to that user", () => {
  const user = {
    id: "user-a",
    username: "a",
    nickname: "A",
    role: "member",
    status: "active",
    created_at: 1,
    avatar_updated_at: 123,
  };
  assert.equal(publicUser({ ...user, avatar_user_id: "user-b" }).avatarUrl, null);
  assert.equal(publicUser({ ...user, avatar_user_id: "user-a" }).avatarUrl, "/api/avatar/user-a?v=123");

  const comment = commentRow({
    id: "comment-a",
    user_id: "user-a",
    nickname: "A",
    user_role: "member",
    avatar_user_id: "user-b",
    avatar_updated_at: 123,
    body: "hello",
    status: "published",
    created_at: 1,
    updated_at: 1,
  });
  assert.equal(comment.author.avatarUrl, null);
});
