import assert from "node:assert/strict";
import test from "node:test";
import { isCommentMutationRollback } from "../functions/_lib/abuse/comments.ts";
import { commentCapacityFailure, insertCommentWithRateLimitsAtomically } from "../functions/_lib/abuse.ts";
import { onRequest } from "../functions/api/[[path]].ts";
import { ApiError, hashPassword, sha256 } from "../functions/_lib/community.ts";
import { migratedDatabase, requestContext, seedUser } from "./helpers/runtime-database.mjs";

async function insertCommentAtomically(db, input, env = { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" }) {
  try {
    await insertCommentWithRateLimitsAtomically(db, { ...input, requestHash: input.id, env }, []);
  } catch (error) {
    if (error instanceof ApiError && error.code === "comment_mutation_not_created") {
      const capacity = await commentCapacityFailure(db, { userId: input.userId, target: input.target, env });
      if (capacity) throw new ApiError(capacity.status, capacity.message, capacity.code);
    }
    throw error;
  }
}

test("concurrent comment writes enforce capacity limits once and keep counters consistent", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { now });
    const target = { type: "post", slug: "site-friends" };
    const env = { MAX_COMMENTS_PER_USER: "4", MAX_COMMENTS_PER_TARGET: "6", MAX_TOTAL_COMMENTS: "8" };
    const results = await Promise.all(Array.from({ length: 20 }, (_, index) => insertCommentAtomically(db, {
      id: `comment-${index}`, userId: "member-1", role: "member", target, body: `body-${index}`, now: now + index,
    }, env).then(() => "created").catch((error) => error.code)));
    assert.equal(results.filter((v) => v === "created").length, 4);
    assert.equal(results.filter((v) => v === "comment_storage_limit").length, 16);

    const sameBody = await Promise.all(["a", "b"].map((suffix) => insertCommentAtomically(db, {
      id: `same-${suffix}`, userId: "member-1", role: "member", target: { type: "post", slug: "site-about" }, body: "same", now: now + 100,
    }, { ...env, MAX_COMMENTS_PER_USER: "100" }).then(() => "created").catch((error) => error.code)));
    assert.deepEqual(sameBody.sort(), ["created", "created"]);

    const counts = (await client.execute(`SELECT
      (SELECT COUNT(*) FROM comments WHERE status != 'deleted') AS comments,
      (SELECT value FROM storage_counters WHERE metric = 'comments_created') AS stored_comments,
      (SELECT comments_created FROM account_usage WHERE user_id = 'member-1') AS account_comments,
      (SELECT active_comments FROM comment_target_usage WHERE content_type = 'post' AND content_slug = 'site-friends') AS target_comments`)).rows[0];
    assert.deepEqual(counts, { comments: 6, stored_comments: 6, account_comments: 6, target_comments: 4 });
  } finally {
    await client.close();
  }
});

test("comment mutation ids replay idempotently, reject conflicts, and charge overlapping retries once", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const user = await seedUser(client, { now });
    const mutationId = "7d7e8b6d-34f1-4f49-9471-77d2a6070f73";
    const post = (id, body) => requestContext({
      path: ["comments"], method: "POST", db, currentUser: user,
      body: { type: "post", slug: "site-about", body, clientMutationId: id },
    });

    const first = post(mutationId, "只写入一次");
    assert.equal((await onRequest(first)).status, 201);
    await first.settle();
    const consumedAfterFirst = (await client.execute("SELECT COALESCE(SUM(count), 0) AS count FROM rate_limits")).rows[0].count;

    const replay = post(mutationId, "只写入一次");
    const replayRes = await onRequest(replay);
    await replay.settle();
    assert.equal(replayRes.status, 200);
    assert.equal((await replayRes.json()).replayed, true);
    assert.equal((await client.execute("SELECT COALESCE(SUM(count), 0) AS count FROM rate_limits")).rows[0].count, consumedAfterFirst);

    const conflict = await onRequest(post(mutationId, "不同内容"));
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, "comment_mutation_conflict");

    const raceId = "f4c0e348-0b79-4f52-8db3-d2c81ae4f8b2";
    const contexts = [1, 2].map(() => post(raceId, "并发重试只写一次"));
    const responses = await Promise.all(contexts.map(onRequest));
    await Promise.all(contexts.map((ctx) => ctx.settle()));
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 201]);
    assert.equal((await client.execute({ sql: "SELECT COUNT(*) AS count FROM comments WHERE id = ?", args: [raceId] })).rows[0].count, 1);

    const secret = (await client.execute("SELECT rate_limit_secret FROM site_runtime WHERE id = 1")).rows[0].rate_limit_secret;
    const keys = await Promise.all([
      ["user-10m", user.id, 10 * 60 * 1000],
      ["user-day", user.id, 24 * 60 * 60 * 1000],
      ["ip-10m", "local", 10 * 60 * 1000],
      ["global-hour", "global", 60 * 60 * 1000],
      ["global-day", "global", 24 * 60 * 60 * 1000],
    ].map(([scope, subject, windowMs]) => sha256(`${secret}:comment:${scope}:${windowMs}:${subject}`)));
    assert.equal((await client.execute({
      sql: `SELECT COALESCE(SUM(count), 0) AS count FROM rate_limits WHERE key IN (${keys.map(() => "?").join(", ")})`,
      args: keys,
    })).rows[0].count, 10);
  } finally {
    await client.close();
  }
});

test("rejected comment mutations roll back every partial rate-window charge", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const user = await seedUser(client, { now: Date.now() });
    const env = { COMMENT_USER_10M: "1" };
    const create = (id, body) => requestContext({
      path: ["comments"], method: "POST", db, currentUser: user, env,
      body: { type: "post", slug: "site-about", body, clientMutationId: id },
    });
    const first = create("0f5d9be1-5d2b-48da-8ee3-2fb94c0a7e01", "先占用");
    assert.equal((await onRequest(first)).status, 201);
    await first.settle();
    const before = (await client.execute("SELECT key, window_started_at, count FROM rate_limits ORDER BY key, window_started_at")).rows;

    const second = create("3f34dc4a-8e53-4d1c-9f16-f3e8169bf6f7", "应被拒绝");
    const response = await onRequest(second);
    await second.settle();
    assert.equal(response.status, 429);
    assert.equal((await response.json()).code, "rate_limited");
    assert.equal((await client.execute("SELECT COUNT(*) AS count FROM comment_mutations")).rows[0].count, 1);
    assert.deepEqual((await client.execute("SELECT key, window_started_at, count FROM rate_limits ORDER BY key, window_started_at")).rows, before);
  } finally {
    await client.close();
  }
});

test("D1-shaped CHECK constraint rollback errors classify accurately without masking real DB errors", async () => {
  assert.equal(isCommentMutationRollback(Object.assign(new Error("SQLITE_CONSTRAINT_CHECK: CHECK constraint failed: status IN ('pending', 'completed')"), { code: "SQLITE_CONSTRAINT_CHECK" })), true);
  assert.equal(isCommentMutationRollback(new Error("D1_ERROR: CHECK constraint failed: status IN ('pending', 'completed'): SQLITE_CONSTRAINT")), true);
  assert.equal(isCommentMutationRollback(new Error("D1_ERROR: batch failed", { cause: new Error("CHECK constraint failed: comment_mutations") })), true);
  assert.equal(isCommentMutationRollback(new Error("D1_ERROR: UNIQUE constraint failed: comment_mutations.claim_token: SQLITE_CONSTRAINT")), false);
  assert.equal(isCommentMutationRollback(new Error("D1_ERROR: CHECK constraint failed: role IN ('member', 'admin'): SQLITE_CONSTRAINT")), false);
  assert.equal(isCommentMutationRollback(new Error("D1_ERROR: CHECK constraint failed: status IN ('active', 'banned'): SQLITE_CONSTRAINT")), false);
  assert.equal(isCommentMutationRollback(new Error("D1_ERROR: failed to batch comment_mutations", { cause: new Error("CHECK constraint failed: comments_created >= 0") })), false);
  assert.equal(isCommentMutationRollback(new Error("D1_ERROR: no such table: comment_mutations")), false);

  const { client, db } = await migratedDatabase();
  try {
    const user = await seedUser(client, { now: Date.now() });
    const d1WrappedDb = {
      prepare: (...args) => db.prepare(...args),
      async batch(statements) {
        try {
          return await db.batch(statements);
        } catch (error) {
          throw new Error(`D1_ERROR: ${error instanceof Error ? error.message : String(error)}: SQLITE_CONSTRAINT`);
        }
      },
    };
    const rateEnv = { COMMENT_USER_10M: "1" };
    const first = requestContext({
      path: ["comments"], method: "POST", db: d1WrappedDb, currentUser: user, env: rateEnv,
      body: { type: "post", slug: "site-about", body: "首条", clientMutationId: "1f5d9be1-5d2b-48da-8ee3-2fb94c0a7e01" },
    });
    assert.equal((await onRequest(first)).status, 201);
    await first.settle();

    const limited = requestContext({
      path: ["comments"], method: "POST", db: d1WrappedDb, currentUser: user, env: rateEnv,
      body: { type: "post", slug: "site-about", body: "超限", clientMutationId: "2f5d9be1-5d2b-48da-8ee3-2fb94c0a7e02" },
    });
    const limitedRes = await onRequest(limited);
    await limited.settle();
    assert.equal(limitedRes.status, 429);
    assert.equal((await limitedRes.json()).code, "rate_limited");
    assert.ok(Number(limitedRes.headers.get("Retry-After")) > 0);

    const admin = await seedUser(client, { id: "admin-cap", username: "admincap", role: "admin", now: Date.now() });
    const full = requestContext({
      path: ["comments"], method: "POST", db: d1WrappedDb, currentUser: admin, env: { MAX_TOTAL_COMMENTS: "1" },
      body: { type: "post", slug: "site-about", body: "满容量", clientMutationId: "3f5d9be1-5d2b-48da-8ee3-2fb94c0a7e03" },
    });
    const fullRes = await onRequest(full);
    await full.settle();
    assert.equal(fullRes.status, 503);
    assert.equal((await fullRes.json()).code, "comment_capacity_reached");
  } finally {
    await client.close();
  }
});

test("comment pagination exceeds 200 items and listComments locates a cross-page reply in one batch", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { now });
    const limits = { MAX_COMMENTS_PER_USER: "300", MAX_COMMENTS_PER_TARGET: "300", MAX_TOTAL_COMMENTS: "300" };
    await Promise.all(Array.from({ length: 201 }, (_, index) => insertCommentAtomically(db, {
      id: `page-${String(index).padStart(3, "0")}`, userId: "member-1", role: "member",
      target: { type: "post", slug: "site-about" }, body: `comment-${index}`, now: now + index,
    }, limits)));
    await insertCommentAtomically(db, {
      id: "page-reply-000", userId: "member-1", role: "member",
      target: { type: "post", slug: "site-about" }, body: "深页回复", parentId: "page-000",
      replyToUserId: "member-1", replyToCommentId: "page-000", now: now + 500,
    }, limits);

    const page1 = await (await onRequest(requestContext({ path: ["comments"], db, query: "?type=post&slug=site-about&page=1" }))).json();
    assert.equal(page1.total, 202);
    assert.equal(page1.totalPages, 11);
    assert.equal(page1.comments[0].id, "page-200");

    let batchCalls = 0;
    const observedDb = { prepare: (...args) => db.prepare(...args), async batch(statements) { batchCalls += 1; return db.batch(statements); } };
    const located = await onRequest(requestContext({ path: ["comments"], db: observedDb, query: "?type=post&slug=site-about&comment=page-reply-000" }));
    assert.equal(located.status, 200);
    const body = await located.json();
    assert.equal(batchCalls, 1);
    assert.equal(body.page, 11);
    assert.deepEqual(body.comments.map((entry) => entry.id), ["page-000", "page-reply-000"]);
  } finally {
    await client.close();
  }
});

test("comment aggregates distinguish hidden capacity from published totals including deleted parents", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { now });
    const target = { type: "post", slug: "site-about" };
    await insertCommentAtomically(db, { id: "visible", userId: "member-1", role: "member", target, body: "visible", now });
    await insertCommentAtomically(db, { id: "parent", userId: "member-1", role: "member", target, body: "父评论", now: now + 1 });
    await insertCommentAtomically(db, {
      id: "reply", userId: "member-1", role: "member", target, body: "回复",
      parentId: "parent", replyToUserId: "member-1", replyToCommentId: "parent", now: now + 2,
    });
    assert.deepEqual((await client.execute("SELECT active_comments, published_comments FROM comment_target_usage")).rows, [{ active_comments: 3, published_comments: 3 }]);

    await client.execute({ sql: "UPDATE comments SET status = 'hidden', updated_at = ? WHERE id = 'visible'", args: [now + 3] });
    assert.deepEqual((await client.execute("SELECT active_comments, published_comments FROM comment_target_usage")).rows, [{ active_comments: 3, published_comments: 2 }]);

    await client.execute({ sql: "UPDATE comments SET status = 'deleted', updated_at = ? WHERE id = 'parent'", args: [now + 4] });
    assert.deepEqual((await client.execute("SELECT active_comments, published_comments FROM comment_target_usage")).rows, [{ active_comments: 2, published_comments: 0 }]);
  } finally {
    await client.close();
  }
});

test("replies require a published thread root (including atomic race) and stay hidden under deleted parents", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const owner = await seedUser(client, { id: "member-1", now });
    const replier = await seedUser(client, { id: "member-2", username: "writer02", nickname: "写作者", now });
    const target = { type: "post", slug: "site-about" };
    await insertCommentAtomically(db, { id: "root", userId: owner.id, role: "member", target, body: "主题", now });
    await insertCommentAtomically(db, {
      id: "child", userId: replier.id, role: "member", target, body: "子回复",
      parentId: "root", replyToUserId: owner.id, replyToCommentId: "root", now: now + 1,
    });

    let deletedMidflight = false;
    const racingDb = {
      prepare: (...args) => db.prepare(...args),
      async batch(statements) {
        if (!deletedMidflight) {
          deletedMidflight = true;
          await client.execute({ sql: "UPDATE comments SET body = '[已删除]', status = 'deleted', updated_at = ? WHERE id = 'root'", args: [now + 2] });
        }
        return db.batch(statements);
      },
    };
    const raceCtx = requestContext({
      path: ["comments"], method: "POST", db: racingDb, currentUser: replier,
      body: { ...target, body: "并发删除", parentId: "child", clientMutationId: "8493b823-1686-4fa4-aee2-daf66a0c33f6" },
    });
    const raceRes = await onRequest(raceCtx);
    await raceCtx.settle();
    assert.equal(raceRes.status, 400);
    assert.equal((await raceRes.json()).code, "invalid_parent");
    assert.equal((await client.execute("SELECT COUNT(*) AS count FROM rate_limits")).rows[0].count, 0);

    const inbox = await (await onRequest(requestContext({ path: ["me", "replies"], db, currentUser: owner }))).json();
    assert.deepEqual(inbox.replies, []);
    const session = await (await onRequest(requestContext({ path: ["auth", "session"], db, currentUser: owner }))).json();
    assert.equal(session.user.unreadReplies, 0);
  } finally {
    await client.close();
  }
});

test("notification receipts mark per message and profile/avatar/login preserve unread counts", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now() - 10_000;
    const admin = await seedUser(client, { id: "admin-1", username: "admin01", nickname: "管理员", role: "admin", now });
    const member = await seedUser(client, { id: "member-1", now });
    const creds = await hashPassword("Admin123");
    await client.execute({ sql: "UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?", args: [creds.hash, creds.salt, admin.id] });
    const target = { type: "post", slug: "site-about" };
    await insertCommentAtomically(db, { id: "root", userId: admin.id, role: "admin", target, body: "主题", now: now + 1 });
    await insertCommentAtomically(db, { id: "r1", userId: member.id, role: "member", target, body: "回复1", parentId: "root", replyToUserId: admin.id, replyToCommentId: "root", now: now + 2 });
    await insertCommentAtomically(db, { id: "r2", userId: member.id, role: "member", target, body: "回复2", parentId: "root", replyToUserId: admin.id, replyToCommentId: "root", now: now + 3 });
    await insertCommentAtomically(db, { id: "c1", userId: member.id, role: "member", target, body: "留言1", now: now + 4 });
    await insertCommentAtomically(db, { id: "c2", userId: member.id, role: "member", target, body: "留言2", now: now + 5 });

    const mark = requestContext({ path: ["me", "notifications", "r1"], method: "PATCH", db, currentUser: admin });
    assert.equal((await onRequest(mark)).status, 200);
    await mark.settle();
    const afterReply = await (await onRequest(requestContext({ path: ["me", "replies"], db, currentUser: admin }))).json();
    assert.deepEqual(afterReply.replies.map((item) => [item.id, item.unread]), [["r2", true], ["r1", false]]);

    const markAdmin = requestContext({ path: ["me", "admin-comments", "c1"], method: "PATCH", db, currentUser: admin });
    assert.equal((await onRequest(markAdmin)).status, 200);
    await markAdmin.settle();

    const getUser = async (ctx) => {
      const res = await onRequest(ctx);
      await ctx.settle();
      assert.equal(res.status, 200);
      return (await res.json()).user;
    };
    const updated = await getUser(requestContext({ path: ["me"], method: "PATCH", db, currentUser: admin, body: { nickname: "新昵称" } }));
    assert.deepEqual([updated.unreadReplies, updated.unreadAdminComments], [1, 1]);
    const avatar = requestContext({ path: ["me", "avatar"], method: "POST", db, currentUser: admin });
    avatar.request = new Request("https://example.test/api/me/avatar", {
      method: "POST", headers: { "Content-Type": "image/png" }, body: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
    });
    const withAvatar = await getUser(avatar);
    assert.deepEqual([withAvatar.unreadReplies, withAvatar.unreadAdminComments], [1, 1]);
    const loggedIn = await getUser(requestContext({ path: ["auth", "login"], method: "POST", db, body: { username: admin.username, password: "Admin123" } }));
    assert.deepEqual([loggedIn.unreadReplies, loggedIn.unreadAdminComments], [1, 1]);
  } finally {
    await client.close();
  }
});

test("registration enforces unique usernames, member capacity, and password type validation", async () => {
  const { client, db } = await migratedDatabase();
  const env = { ADMIN_BOOTSTRAP_TOKEN: "test-bootstrap-token", MAX_MEMBER_ACCOUNTS: "1" };
  try {
    assert.equal((await onRequest(requestContext({
      path: ["admin", "setup"], method: "POST", db, env,
      body: { token: env.ADMIN_BOOTSTRAP_TOKEN, username: "admin01", nickname: "管理员", password: 123456 },
    }))).status, 400);

    const setup = requestContext({
      path: ["admin", "setup"], method: "POST", db, env,
      body: { token: env.ADMIN_BOOTSTRAP_TOKEN, username: "admin01", nickname: "管理员", password: "Admin123" },
    });
    assert.equal((await onRequest(setup)).status, 201);
    await setup.settle();

    assert.equal((await onRequest(requestContext({
      path: ["auth", "register"], method: "POST", db, env,
      body: { username: "reader02", nickname: "读者", password: 123456 },
    }))).status, 400);
    assert.equal((await onRequest(requestContext({
      path: ["auth", "login"], method: "POST", db, env,
      body: { username: "admin01", password: 123456 },
    }))).status, 401);

    const race = [1, 2].map(() => requestContext({
      path: ["auth", "register"], method: "POST", db, env: { ...env, MAX_MEMBER_ACCOUNTS: "10" },
      body: { username: "racer01", nickname: "竞速用户", password: "Reader123" },
    }));
    const raceRes = await Promise.all(race.map(onRequest));
    await Promise.all(race.map((ctx) => ctx.settle()));
    assert.deepEqual(raceRes.map((r) => r.status).sort(), [201, 409]);

    const capped = await onRequest(requestContext({
      path: ["auth", "register"], method: "POST", db, env,
      headers: { "CF-Connecting-IP": "198.51.100.42" },
      body: { username: "reader03", nickname: "读者三", password: "Password3" },
    }));
    assert.equal(capped.status, 503);
    assert.equal((await capped.json()).code, "registration_capacity_reached");
  } finally {
    await client.close();
  }
});

test("content stats aggregate generic targets across D1 bind batches", async () => {
  const { client, db: baseDb } = await migratedDatabase();
  const db = {
    ...baseDb,
    prepare(sql) {
      const statement = baseDb.prepare(sql);
      return {
        bind(...values) {
          assert.ok(values.length <= 100, `D1 cannot bind ${values.length} parameters`);
          return statement.bind(...values);
        },
      };
    },
  };
  try {
    const now = Date.now();
    await client.batch([
      { sql: "INSERT INTO content_metrics (content_type, content_slug, views, updated_at) VALUES ('essay', 'future-entry', 8, ?)", args: [now] },
      { sql: "INSERT INTO comment_target_usage (content_type, content_slug, active_comments, published_comments, updated_at) VALUES ('essay', 'future-entry', 4, 3, ?)", args: [now] },
      { sql: "INSERT INTO content_metrics (content_type, content_slug, views, updated_at) VALUES ('post', 'item-98', 17, 1)", args: [] },
    ], "write");
    const targets = ["target=essay:future-entry", ...Array.from({ length: 99 }, (_, index) => "target=post:item-" + index)];
    const response = await onRequest(requestContext({ path: ["content", "stats"], db, query: "?" + targets.join("&") }));
    assert.equal(response.status, 200);
    const { stats } = await response.json();
    assert.deepEqual(stats.essay["future-entry"], { views: 8, comments: 3 });
    assert.equal(Object.keys(stats.post).length, 99);
    assert.deepEqual(stats.post["item-98"], { views: 17, comments: 0 });
  } finally {
    await client.close();
  }
});

test("administrator comments bypass rate-limit policies while remaining subject to per-user capacity", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const admin = await seedUser(client, { id: "admin-cap", username: "admincap", nickname: "管理员", role: "admin", now });
    const env = { MAX_COMMENTS_PER_USER: "1", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" };
    const result = await insertCommentWithRateLimitsAtomically(db, {
      id: "admin-1", userId: admin.id, role: "admin", target: { type: "post", slug: "site-about" },
      body: "管理员评论", requestHash: "hash", now, env,
    }, []);
    assert.equal(result.created, 1);
    assert.equal(result.rateLimit, null);
    assert.equal((await client.execute("SELECT COUNT(*) AS count FROM rate_limits")).rows[0].count, 0);

    const blocked = await onRequest(requestContext({
      path: ["comments"], method: "POST", db, currentUser: admin, env,
      body: { type: "post", slug: "site-about", body: "第二条", clientMutationId: "22222222-2222-4222-8222-222222222222" },
    }));
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).code, "comment_storage_limit");
  } finally {
    await client.close();
  }
});
