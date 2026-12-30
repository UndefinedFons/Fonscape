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

const securityContext = (db, ip, env = {}) => ({
  request: new Request("https://example.com/api/test", { headers: { "CF-Connecting-IP": ip } }),
  env: { DB: db, ...env },
  data: {},
});

const assertRateLimited = (action) => assert.rejects(action, (error) => error instanceof ApiError && error.status === 429 && error.code === "rate_limited");

test("network scopes, client identifiers, and strict limit bounds behave safely", () => {
  assert.equal(networkPrefix("203.0.113.42"), "203.0.113.0/24");
  assert.equal(networkPrefix("2001:db8:abcd:12::99"), "2001:db8:abcd:12::/64");
  assert.equal(networkPrefix("not-an-address"), "unknown");
  assert.deepEqual(clientSubjects(new Request("https://example.com/api/auth/register", { headers: { "CF-Connecting-IP": "203.0.113.9" } })), {
    address: "203.0.113.9",
    network: "203.0.113.0/24",
  });
  assert.equal(limitFromEnv({ LIMIT: "12" }, "LIMIT", 5), 12);
  assert.equal(limitFromEnv({}, "LIMIT", 5), 5);
  for (const bad of ["0", "2.5", "1001"]) {
    assert.throws(() => limitFromEnv({ LIMIT: bad }, "LIMIT", 5), (e) => e instanceof ApiError && e.code === "rate_limit_invalid");
  }
});

test("scoped abuse limits isolate subjects before global capacity and admins bypass member throttles", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const admin = { id: "admin-1", role: "admin" };
    const member = { id: "member-1", role: "member" };
    const adminEnv = { COMMENT_USER_10M: "1", AVATAR_USER_DAILY: "1", PROFILE_USER_HOURLY: "1" };
    for (const fn of [protectComment, protectAvatar, protectProfileUpdate]) {
      await fn(securityContext(db, "203.0.113.9", adminEnv), admin);
      await fn(securityContext(db, "203.0.113.9", adminEnv), admin);
      await fn(securityContext(db, "203.0.113.9", adminEnv), member);
      await assertRateLimited(() => fn(securityContext(db, "203.0.113.9", adminEnv), member));
    }

    const regEnv = { REGISTER_IP_DAILY: "1", REGISTER_NETWORK_DAILY: "2", REGISTER_GLOBAL_DAILY: "2" };
    await protectRegistration(securityContext(db, "203.0.113.10", regEnv));
    await assertRateLimited(() => protectRegistration(securityContext(db, "203.0.113.10", regEnv)));
    await protectRegistration(securityContext(db, "198.51.100.10", regEnv));

    const loginEnv = { LOGIN_ACCOUNT_15M: "1", LOGIN_IP_15M: "2", LOGIN_GLOBAL_15M: "2", LOGIN_GLOBAL_DAILY: "2" };
    await protectLogin(securityContext(db, "203.0.113.11", loginEnv), "reader");
    await assertRateLimited(() => protectLogin(securityContext(db, "203.0.113.11", loginEnv), "reader"));
    await protectLogin(securityContext(db, "203.0.113.11", loginEnv), "other");

    for (let i = 0; i < 5; i += 1) await protectAdminBootstrap(securityContext(db, "203.0.113.12"));
    await assertRateLimited(() => protectAdminBootstrap(securityContext(db, "203.0.113.12")));
    await protectAdminBootstrap(securityContext(db, "198.51.100.12"));

    await protectContentView(securityContext(db, "203.0.113.13", { VIEW_GLOBAL_HOURLY: "1" }));
    await assertRateLimited(() => protectContentView(securityContext(db, "198.51.100.13", { VIEW_GLOBAL_HOURLY: "1" })));
  } finally {
    await client.close();
  }
});

test("rate-limit secret generates once and fixed windows block concurrent excess and reopen", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const secrets = await Promise.all(Array.from({ length: 6 }, () => rateLimitSecret({ env: { DB: db }, data: {} })));
    assert.equal(new Set(secrets).size, 1);
    assert.match(secrets[0], /^[a-f0-9]{64}$/u);

    const attempts = await Promise.all(Array.from({ length: 8 }, () => consumeFixedWindow(db, "comment:u:1", 3, 60_000, 1_000_000)));
    assert.equal(attempts.filter(Boolean).length, 3);
    assert.equal(await consumeFixedWindow(db, "comment:u:1", 3, 60_000, 1_060_001), true);

    assert.deepEqual(await consumeFixedWindowDecision(db, "reg:ip", 1, 10_000, 12_000), { allowed: true, limit: 1, remaining: 0, resetAt: 22_000, retryAfterSeconds: null });
    assert.deepEqual(await consumeFixedWindowDecision(db, "reg:ip", 1, 10_000, 19_250), { allowed: false, limit: 1, remaining: 0, resetAt: 22_000, retryAfterSeconds: 3 });
  } finally {
    await client.close();
  }
});

test("runtime maintenance keeps request cleanup separate from counter reconciliation", async () => {
  const { client, db } = await migratedDatabase();
  try {
    await seedUser(client, { id: "member-1", now: 1_000 });
    await client.batch([
      { sql: "INSERT INTO sessions (id_hash, user_id, expires_at, created_at) VALUES ('expired', 'member-1', 999, 0), ('active', 'member-1', 1001, 0)", args: [] },
      { sql: "INSERT INTO rate_limits (key, window_started_at, count, updated_at) VALUES ('stale', 0, 1, ?), ('fresh', 0, 1, 1000)", args: [1_000 - 9 * 86_400_000] },
      { sql: "INSERT INTO comment_mutations (id, user_id, claim_token, request_hash, status, created_at, updated_at) VALUES ('old', 'member-1', 'c1', 'h1', 'completed', 0, ?), ('pending', 'member-1', 'c2', 'h2', 'pending', 0, ?)", args: [1_000 - 31 * 86_400_000, 1_000 - 31 * 86_400_000] },
      { sql: "INSERT INTO comments (id, content_type, content_slug, user_id, body, status, created_at, updated_at) VALUES ('p1', 'post', 'ex', 'member-1', 'hi', 'published', 1, 1)", args: [] },
      { sql: "UPDATE account_usage SET comments_created = 99, updated_at = 0 WHERE user_id = 'member-1'", args: [] },
    ], "write");
    assert.deepEqual(await cleanupRuntimeData(db, 1_000), { expiredSessions: 1, staleRateLimits: 1, staleCommentMutations: 1 });
    assert.equal((await client.execute("SELECT comments_created FROM account_usage")).rows[0].comments_created, 99);
    assert.deepEqual(await reconcileRuntimeCounters(db, 1_000), { reconciledAccounts: 1 });
    assert.equal((await client.execute("SELECT comments_created FROM account_usage")).rows[0].comments_created, 1);
    await client.execute("DELETE FROM account_usage WHERE user_id = 'member-1'");
    assert.deepEqual(await reconcileRuntimeCounters(db, 2_000), { reconciledAccounts: 1 });
    assert.equal((await client.execute("SELECT comments_created FROM account_usage WHERE user_id = 'member-1'")).rows[0].comments_created, 1);
  } finally {
    await client.close();
  }
});

test("bounded JSON parsing, malformed cookies, and constant-time equality behave safely", async () => {
  assert.deepEqual(await readJson(new Request("https://example.com/api/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ok: true }) }), 64), { ok: true });
  await assert.rejects(readLimitedBody(new Request("https://example.com/api/test", { method: "POST", body: "x".repeat(65) }), 64), (e) => e instanceof ApiError && e.status === 413);
  for (const body of ["null", "[]", "true", "42", '"text"']) {
    await assert.rejects(readJson(new Request("https://example.com/api/test", { method: "POST", headers: { "Content-Type": "application/json" }, body })), (e) => e instanceof ApiError && e.status === 400 && e.code === "invalid_json_object");
  }
  const cookies = parseCookies(new Request("https://example.com/api/auth/session", { headers: { Cookie: "fonscape_session=%; theme=night%20mode" } }));
  assert.equal(cookies.fonscape_session, undefined);
  assert.equal(cookies.theme, "night mode");
  assert.equal(await constantTimeEqual("same", "same"), true);
  assert.equal(await constantTimeEqual("same", "diff"), false);
});

test("avatar URLs are emitted only when the avatar row belongs to that user", () => {
  const user = { id: "user-a", username: "a", nickname: "A", role: "member", status: "active", created_at: 1, avatar_updated_at: 123 };
  assert.equal(publicUser({ ...user, avatar_user_id: "user-b" }).avatarUrl, null);
  assert.equal(publicUser({ ...user, avatar_user_id: "user-a" }).avatarUrl, "/api/avatar/user-a?v=123");
  assert.equal(commentRow({
    id: "c", user_id: "user-a", nickname: "A", user_role: "member", avatar_user_id: "user-b",
    avatar_updated_at: 123, body: "hi", status: "published", created_at: 1, updated_at: 1,
  }).author.avatarUrl, null);
});
