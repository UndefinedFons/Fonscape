import assert from "node:assert/strict";
import test from "node:test";
import { commentCapacityFailure, insertCommentWithRateLimitsAtomically, reconcileRuntimeCounters } from "../functions/_lib/abuse.ts";
import { onRequest } from "../functions/api/[[path]].ts";
import { ApiError, hashPassword, sha256 } from "../functions/_lib/community.ts";
import { migratedDatabase, requestContext, seedUser } from "./helpers/runtime-database.mjs";

async function insertCommentAtomically(db, input, env) {
  try {
    await insertCommentWithRateLimitsAtomically(db, {
      ...input,
      requestHash: input.id,
      env,
    }, []);
  } catch (error) {
    if (error instanceof ApiError && error.code === "comment_mutation_not_created") {
      const capacity = await commentCapacityFailure(db, { userId: input.userId, target: input.target, env });
      if (capacity) throw new ApiError(capacity.status, capacity.message, capacity.code);
    }
    throw error;
  }
}

function withD1TriggerChangeCount(db) {
  const commentStatements = new WeakSet();
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!String(sql).trimStart().startsWith("INSERT INTO comments")) return statement;
      return {
        bind(...values) {
          const bound = statement.bind(...values);
          commentStatements.add(bound);
          return bound;
        },
      };
    },
    async batch(statements) {
      const results = await db.batch(statements);
      return results.map((result, index) => commentStatements.has(statements[index])
        ? { ...result, meta: { ...result.meta, changes: 4, rows_written: 4 } }
        : result);
    },
  };
}

test("comment consistency migration backfills generic target usage and removes dead session state", async () => {
  const { client } = await migratedDatabase();
  try {
    const sessionColumns = (await client.execute("PRAGMA table_info(sessions)")).rows.map((row) => row.name);
    assert.equal(sessionColumns.includes("last_seen_at"), false);
    const targetColumns = (await client.execute("PRAGMA table_info(comment_target_usage)")).rows.map((row) => row.name);
    assert.deepEqual(targetColumns, ["content_type", "content_slug", "active_comments", "published_comments", "updated_at"]);
    const schema = String((await client.execute("SELECT sql FROM sqlite_schema WHERE name = 'comment_target_usage'")).rows[0].sql);
    assert.doesNotMatch(schema, /post|poem|music/iu);
    const retiredDuplicateIndex = (await client.execute("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'comments_duplicate_idx'")).rows;
    assert.deepEqual(retiredDuplicateIndex, []);
    const triggers = (await client.execute("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'comments_usage_%' ORDER BY name")).rows;
    assert.deepEqual(triggers.map((row) => row.name), [
      "comments_usage_after_delete",
      "comments_usage_after_insert",
      "comments_usage_after_status_change",
    ]);
  } finally {
    await client.close();
  }
});

test("concurrent comment writes enforce capacity limits exactly once", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { now });
    const target = { type: "post", slug: "site-friends" };
    const env = { MAX_COMMENTS_PER_USER: "4", MAX_COMMENTS_PER_TARGET: "6", MAX_TOTAL_COMMENTS: "8" };
    const results = await Promise.all(Array.from({ length: 20 }, (_, index) => insertCommentAtomically(db, {
      id: `comment-${index}`,
      userId: "member-1",
      role: "member",
      target,
      body: `body-${index}`,
      now: now + index,
    }, env).then(() => "created").catch((error) => error.code)));
    assert.equal(results.filter((value) => value === "created").length, 4);
    assert.equal(results.filter((value) => value === "comment_storage_limit").length, 16);

    const sameBodyResults = await Promise.all(["a", "b"].map((suffix) => insertCommentAtomically(db, {
      id: `same-body-${suffix}`,
      userId: "member-1",
      role: "member",
      target: { type: "post", slug: "site-about" },
      body: "same body",
      now: now + 100,
    }, { ...env, MAX_COMMENTS_PER_USER: "100" }).then(() => "created").catch((error) => error.code)));
    assert.deepEqual(sameBodyResults.sort(), ["created", "created"]);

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

test("comment creation accepts D1 change counts that include trigger writes", async () => {
  const { client, db: baseDb } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { now });
    const id = "d1-trigger-count";
    await insertCommentAtomically(withD1TriggerChangeCount(baseDb), {
      id,
      userId: "member-1",
      role: "member",
      target: { type: "post", slug: "site-about" },
      body: "written once",
      now,
    }, { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" });
    assert.equal((await client.execute({ sql: "SELECT COUNT(*) AS count FROM comments WHERE id = ?", args: [id] })).rows[0].count, 1);
  } finally {
    await client.close();
  }
});

test("comment mutation ids replay one completed write without consuming another rate window", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const user = await seedUser(client, { now });
    const mutationId = "7d7e8b6d-34f1-4f49-9471-77d2a6070f73";
    const request = () => requestContext({
      path: ["comments"], method: "POST", db, currentUser: user,
      body: { type: "post", slug: "site-about", body: "只写入一次", clientMutationId: mutationId },
    });
    const first = request();
    const firstResponse = await onRequest(first);
    await first.settle();
    assert.equal(firstResponse.status, 201);
    const consumedAfterFirst = (await client.execute("SELECT COALESCE(SUM(count), 0) AS count FROM rate_limits")).rows[0].count;

    const replay = request();
    const replayResponse = await onRequest(replay);
    await replay.settle();
    assert.equal(replayResponse.status, 200);
    assert.equal((await replayResponse.json()).replayed, true);
    assert.equal((await client.execute({ sql: "SELECT COUNT(*) AS count FROM comments WHERE id = ?", args: [mutationId] })).rows[0].count, 1);
    assert.equal((await client.execute("SELECT COALESCE(SUM(count), 0) AS count FROM rate_limits")).rows[0].count, consumedAfterFirst);

    const conflict = requestContext({
      path: ["comments"], method: "POST", db, currentUser: user,
      body: { type: "post", slug: "site-about", body: "不同内容", clientMutationId: mutationId },
    });
    const conflictResponse = await onRequest(conflict);
    assert.equal(conflictResponse.status, 409);
    assert.equal((await conflictResponse.json()).code, "comment_mutation_conflict");
  } finally {
    await client.close();
  }
});

test("overlapping retries charge one mutation only once", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const user = await seedUser(client, { now });
    const body = { type: "post", slug: "site-about", body: "并发重试只写一次", clientMutationId: "f4c0e348-0b79-4f52-8db3-d2c81ae4f8b2" };
    const contexts = [1, 2].map(() => requestContext({ path: ["comments"], method: "POST", db, currentUser: user, body }));
    const responses = await Promise.all(contexts.map(onRequest));
    await Promise.all(contexts.map((context) => context.settle()));
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 201]);
    assert.equal((await client.execute({ sql: "SELECT COUNT(*) AS count FROM comments WHERE id = ?", args: [body.clientMutationId] })).rows[0].count, 1);
    const secret = (await client.execute("SELECT rate_limit_secret FROM site_runtime WHERE id = 1")).rows[0].rate_limit_secret;
    const policyKeys = await Promise.all([
      ["user-10m", user.id, 10 * 60 * 1000],
      ["user-day", user.id, 24 * 60 * 60 * 1000],
      ["ip-10m", "local", 10 * 60 * 1000],
      ["global-hour", "global", 60 * 60 * 1000],
      ["global-day", "global", 24 * 60 * 60 * 1000],
    ].map(([scope, subject, windowMs]) => sha256(`${secret}:comment:${scope}:${windowMs}:${subject}`)));
    assert.equal((await client.execute({
      sql: `SELECT COALESCE(SUM(count), 0) AS count FROM rate_limits WHERE key IN (${policyKeys.map(() => "?").join(", ")})`,
      args: policyKeys,
    })).rows[0].count, 5);
  } finally {
    await client.close();
  }
});

test("a rejected comment mutation rolls back every partial rate-window charge", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const user = await seedUser(client, { now });
    const environment = { COMMENT_USER_10M: "1" };
    const create = (id, body) => requestContext({
      path: ["comments"], method: "POST", db, currentUser: user, env: environment,
      body: { type: "post", slug: "site-about", body, clientMutationId: id },
    });
    const first = create("0f5d9be1-5d2b-48da-8ee3-2fb94c0a7e01", "先占用一个名额");
    assert.equal((await onRequest(first)).status, 201);
    await first.settle();
    const second = create("3f34dc4a-8e53-4d1c-9f16-f3e8169bf6f7", "应该被拒绝");
    const response = await onRequest(second);
    assert.equal(response.status, 429);
    assert.equal((await response.json()).code, "rate_limited");
    await second.settle();
    assert.equal((await client.execute({ sql: "SELECT COUNT(*) AS count FROM comments WHERE user_id = ?", args: [user.id] })).rows[0].count, 1);
    assert.equal((await client.execute("SELECT COUNT(*) AS count FROM comment_mutations")).rows[0].count, 1);
  } finally {
    await client.close();
  }
});

test("comment page pagination exposes every thread beyond the former 200 item boundary", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { now });
    await Promise.all(Array.from({ length: 201 }, (_, index) => insertCommentAtomically(db, {
      id: `page-${String(index).padStart(3, "0")}`,
      userId: "member-1",
      role: "member",
      target: { type: "post", slug: "site-about" },
      body: `comment-${index}`,
      now: now + index,
    }, { MAX_COMMENTS_PER_USER: "300", MAX_COMMENTS_PER_TARGET: "300", MAX_TOTAL_COMMENTS: "300" })));

    const ids = new Set();
    let totalPages = 0;
    for (let page = 1; page <= (totalPages || 1); page += 1) {
      const query = `?type=post&slug=site-about&page=${page}`;
      const context = requestContext({ path: ["comments"], db, currentUser: undefined, query });
      const response = await onRequest(context);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.total, 201);
      assert.equal(body.page, page);
      assert.equal(body.pageSize, 20);
      totalPages = body.totalPages;
      assert.ok(body.comments.length <= body.pageSize);
      if (page === 1) assert.equal(body.comments[0].id, "page-200");
      if (page === 2) assert.equal(body.comments[0].id, "page-180");
      body.comments.forEach((comment) => ids.add(comment.id));
    }
    assert.equal(totalPages, 11);
    assert.equal(ids.size, 201);
    assert.equal(ids.has("page-000"), true);
  } finally {
    await client.close();
  }
});

test("comment aggregates distinguish hidden capacity from published statistics", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { now });
    await insertCommentAtomically(db, {
      id: "visibility-comment",
      userId: "member-1",
      role: "member",
      target: { type: "post", slug: "site-about" },
      body: "visible",
      now,
    }, { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" });
    await client.execute({ sql: "UPDATE comments SET status = 'hidden', updated_at = ? WHERE id = 'visibility-comment'", args: [now + 1] });
    assert.deepEqual((await client.execute("SELECT active_comments, published_comments FROM comment_target_usage WHERE content_type = 'post' AND content_slug = 'site-about'")).rows, [{ active_comments: 1, published_comments: 0 }]);
    await client.execute({ sql: "UPDATE comments SET status = 'deleted', updated_at = ? WHERE id = 'visibility-comment'", args: [now + 2] });
    assert.deepEqual((await client.execute("SELECT active_comments, published_comments FROM comment_target_usage WHERE content_type = 'post' AND content_slug = 'site-about'")).rows, [{ active_comments: 0, published_comments: 0 }]);
  } finally {
    await client.close();
  }
});

test("published comment totals exclude replies whose parent is deleted", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { now });
    await insertCommentAtomically(db, {
      id: "deleted-parent", userId: "member-1", role: "member",
      target: { type: "post", slug: "site-about" }, body: "父评论", now,
    }, { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" });
    await insertCommentAtomically(db, {
      id: "orphaned-reply", userId: "member-1", role: "member",
      target: { type: "post", slug: "site-about" }, body: "回复", parentId: "deleted-parent",
      replyToUserId: "member-1", replyToCommentId: "deleted-parent", now: now + 1,
    }, { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" });
    assert.equal((await client.execute("SELECT published_comments FROM comment_target_usage WHERE content_type = 'post' AND content_slug = 'site-about'")).rows[0].published_comments, 2);
    await client.execute({ sql: "UPDATE comments SET status = 'deleted', updated_at = ? WHERE id = 'deleted-parent'", args: [now + 2] });
    assert.equal((await client.execute("SELECT published_comments FROM comment_target_usage WHERE content_type = 'post' AND content_slug = 'site-about'")).rows[0].published_comments, 0);
  } finally {
    await client.close();
  }
});

test("reply creation requires a published thread root and still allows replies to replies", async (t) => {
  for (const rootStatus of ["deleted", "hidden"]) {
    await t.test(`rejects a ${rootStatus} thread`, async () => {
      const { client, db } = await migratedDatabase();
      try {
        const now = Date.now();
        const owner = await seedUser(client, { now });
        const firstReplier = await seedUser(client, { id: "member-2", username: "writer02", nickname: "写作者", now });
        const nextReplier = await seedUser(client, { id: "member-3", username: "writer03", nickname: "新读者", now });
        const limits = { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" };
        const target = { type: "post", slug: "site-about" };
        await insertCommentAtomically(db, {
          id: "reply-root", userId: owner.id, role: "member", target, body: "主题评论", now,
        }, limits);
        await insertCommentAtomically(db, {
          id: "reply-child", userId: firstReplier.id, role: "member", target, body: "第一条回复",
          parentId: "reply-root", replyToUserId: owner.id, replyToCommentId: "reply-root", now: now + 1,
        }, limits);

        const validNested = requestContext({
          path: ["comments"], method: "POST", db, currentUser: nextReplier,
          body: { ...target, body: "回复回复", parentId: "reply-child", clientMutationId: "52077f51-0ea2-4d77-b107-70af56a21d2c" },
        });
        const validResponse = await onRequest(validNested);
        await validNested.settle();
        assert.equal(validResponse.status, 201);
        const validPayload = await validResponse.json();
        assert.equal(validPayload.comment.parentId, "reply-root");
        assert.equal(validPayload.comment.replyTo, firstReplier.nickname);

        await client.execute({
          sql: "UPDATE comments SET body = CASE WHEN ? = 'deleted' THEN '[已删除]' ELSE body END, status = ?, updated_at = ? WHERE id = 'reply-root'",
          args: [rootStatus, rootStatus, now + 2],
        });
        const chargedWindows = (await client.execute("SELECT COALESCE(SUM(count), 0) AS count FROM rate_limits")).rows[0].count;
        const rejected = requestContext({
          path: ["comments"], method: "POST", db, currentUser: nextReplier,
          body: { ...target, body: `不能回复${rootStatus}主题`, parentId: "reply-child", clientMutationId: "eaa3f067-1598-4d52-8d0b-af67729d521f" },
        });
        const rejectedResponse = await onRequest(rejected);
        await rejected.settle();
        assert.equal(rejectedResponse.status, 400);
        assert.equal((await rejectedResponse.json()).code, "invalid_parent");
        assert.equal((await client.execute({ sql: "SELECT COUNT(*) AS count FROM comments WHERE id = ?", args: ["eaa3f067-1598-4d52-8d0b-af67729d521f"] })).rows[0].count, 0);
        assert.equal((await client.execute("SELECT COALESCE(SUM(count), 0) AS count FROM rate_limits")).rows[0].count, chargedWindows);

        const replay = requestContext({
          path: ["comments"], method: "POST", db, currentUser: nextReplier,
          body: { ...target, body: "回复回复", parentId: "reply-child", clientMutationId: "52077f51-0ea2-4d77-b107-70af56a21d2c" },
        });
        const replayResponse = await onRequest(replay);
        await replay.settle();
        assert.equal(replayResponse.status, 200);
        assert.equal((await replayResponse.json()).replayed, true);
      } finally {
        await client.close();
      }
    });
  }
});

test("reply insertion rechecks the visible thread root inside the atomic write", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const owner = await seedUser(client, { now });
    const replier = await seedUser(client, { id: "member-2", username: "writer02", nickname: "写作者", now });
    const target = { type: "post", slug: "site-about" };
    const limits = { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" };
    await insertCommentAtomically(db, {
      id: "racing-root", userId: owner.id, role: "member", target, body: "主题评论", now,
    }, limits);
    await insertCommentAtomically(db, {
      id: "racing-child", userId: owner.id, role: "member", target, body: "已有回复",
      parentId: "racing-root", replyToUserId: owner.id, replyToCommentId: "racing-root", now: now + 1,
    }, limits);

    let deletedBetweenReadAndWrite = false;
    const racingDb = {
      prepare: (...args) => db.prepare(...args),
      async batch(statements) {
        if (!deletedBetweenReadAndWrite) {
          deletedBetweenReadAndWrite = true;
          await client.execute({
            sql: "UPDATE comments SET body = '[已删除]', status = 'deleted', updated_at = ? WHERE id = 'racing-root'",
            args: [now + 2],
          });
        }
        return db.batch(statements);
      },
    };
    const mutationId = "8493b823-1686-4fa4-aee2-daf66a0c33f6";
    const context = requestContext({
      path: ["comments"], method: "POST", db: racingDb, currentUser: replier,
      body: { ...target, body: "并发删除后不应写入", parentId: "racing-child", clientMutationId: mutationId },
    });
    const response = await onRequest(context);
    await context.settle();
    assert.equal(deletedBetweenReadAndWrite, true);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "invalid_parent");
    assert.equal((await client.execute({ sql: "SELECT COUNT(*) AS count FROM comments WHERE id = ?", args: [mutationId] })).rows[0].count, 0);
    assert.equal((await client.execute("SELECT COUNT(*) AS count FROM rate_limits")).rows[0].count, 0);
    assert.equal((await client.execute({ sql: "SELECT COUNT(*) AS count FROM comment_mutations WHERE id = ?", args: [mutationId] })).rows[0].count, 0);
  } finally {
    await client.close();
  }
});

test("maintenance reconciliation remains consistent with concurrent writes", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { now });
    const writes = Array.from({ length: 24 }, (_, index) => insertCommentAtomically(db, {
      id: `maintenance-${index}`,
      userId: "member-1",
      role: "member",
      target: { type: "post", slug: "site-friends" },
      body: `maintenance-${index}`,
      now: now + index,
    }, { MAX_COMMENTS_PER_USER: "100", MAX_COMMENTS_PER_TARGET: "100", MAX_TOTAL_COMMENTS: "100" }));
    await Promise.all([...writes, reconcileRuntimeCounters(db, now + 1000)]);
    const counts = (await client.execute(`SELECT
      (SELECT COUNT(*) FROM comments WHERE status != 'deleted') AS comments,
      (SELECT value FROM storage_counters WHERE metric = 'comments_created') AS stored_comments,
      (SELECT comments_created FROM account_usage WHERE user_id = 'member-1') AS account_comments,
      (SELECT active_comments FROM comment_target_usage WHERE content_type = 'post' AND content_slug = 'site-friends') AS target_comments`)).rows[0];
    assert.deepEqual(counts, { comments: 24, stored_comments: 24, account_comments: 24, target_comments: 24 });
  } finally {
    await client.close();
  }
});

test("reply notification receipts mark only the clicked message", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const recipient = await seedUser(client, { id: "member-1", now });
    await seedUser(client, { id: "member-2", username: "writer02", nickname: "写作者", now });
    await insertCommentAtomically(db, {
      id: "reply-before-snapshot", userId: "member-2", role: "member",
      target: { type: "post", slug: "site-about" }, body: "第一条回复",
      replyToUserId: recipient.id, now: now + 1,
    }, { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" });
    await insertCommentAtomically(db, {
      id: "reply-after-snapshot", userId: "member-2", role: "member",
      target: { type: "post", slug: "site-about" }, body: "稍后到达的回复",
      replyToUserId: recipient.id, now: now + 2,
    }, { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" });
    const initialFeed = await onRequest(requestContext({ path: ["me", "replies"], db, currentUser: recipient }));
    const initial = await initialFeed.json();
    assert.deepEqual(initial.replies.map((item) => [item.id, item.unread]), [
      ["reply-after-snapshot", true],
      ["reply-before-snapshot", true],
    ]);
    assert.equal(Object.hasOwn(initial, "readThrough"), false);

    const receipt = requestContext({ path: ["me", "notifications", "reply-before-snapshot"], method: "PATCH", db, currentUser: recipient });
    assert.equal((await onRequest(receipt)).status, 200);
    await receipt.settle();
    const afterOne = await (await onRequest(requestContext({ path: ["me", "replies"], db, currentUser: recipient }))).json();
    assert.deepEqual(afterOne.replies.map((item) => [item.id, item.unread]), [
      ["reply-after-snapshot", true],
      ["reply-before-snapshot", false],
    ]);
    const sessionAfterOne = await (await onRequest(requestContext({ path: ["auth", "session"], db, currentUser: recipient }))).json();
    assert.equal(sessionAfterOne.user.unreadReplies, 1);

    const secondReceipt = requestContext({ path: ["me", "notifications", "reply-after-snapshot"], method: "PATCH", db, currentUser: recipient });
    assert.equal((await onRequest(secondReceipt)).status, 200);
    await secondReceipt.settle();
    const sessionAfterTwo = await (await onRequest(requestContext({ path: ["auth", "session"], db, currentUser: recipient }))).json();
    assert.equal(sessionAfterTwo.user.unreadReplies, 0);
    assert.deepEqual((await client.execute("SELECT user_id, comment_id FROM comment_notification_reads ORDER BY comment_id")).rows, [
      { user_id: recipient.id, comment_id: "reply-after-snapshot" },
      { user_id: recipient.id, comment_id: "reply-before-snapshot" },
    ]);
  } finally {
    await client.close();
  }
});

test("replies under deleted comments do not appear in the inbox or unread count", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const recipient = await seedUser(client, { id: "member-1", now });
    await seedUser(client, { id: "member-2", username: "writer02", nickname: "写作者", now });
    const limits = { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" };
    for (const [id, offset] of [["deleted-root", 1], ["visible-root", 3]]) {
      await insertCommentAtomically(db, {
        id, userId: recipient.id, role: "member", target: { type: "post", slug: "site-about" },
        body: id, now: now + offset,
      }, limits);
    }
    for (const [id, parentId, offset] of [["hidden-reply", "deleted-root", 2], ["visible-reply", "visible-root", 4]]) {
      await insertCommentAtomically(db, {
        id, userId: "member-2", role: "member", target: { type: "post", slug: "site-about" },
        body: id, parentId, replyToUserId: recipient.id, replyToCommentId: parentId, now: now + offset,
      }, limits);
    }
    await client.execute({ sql: "UPDATE comments SET status = 'deleted', updated_at = ? WHERE id = 'deleted-root'", args: [now + 5] });

    const inbox = await (await onRequest(requestContext({ path: ["me", "replies"], db, currentUser: recipient }))).json();
    assert.deepEqual(inbox.replies.map(({ id }) => id), ["visible-reply"]);
    const session = await (await onRequest(requestContext({ path: ["auth", "session"], db, currentUser: recipient }))).json();
    assert.equal(session.user.unreadReplies, 1);
  } finally {
    await client.close();
  }
});

test("admin comment notification receipts are also per message", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const admin = await seedUser(client, { id: "admin-1", username: "admin01", nickname: "管理员", role: "admin", now });
    await seedUser(client, { id: "member-1", now });
    for (const [id, body, offset] of [["admin-comment-old", "较早留言", 1], ["admin-comment-new", "较新留言", 2]]) {
      await insertCommentAtomically(db, {
        id, userId: "member-1", role: "member", target: { type: "post", slug: "site-friends" }, body, now: now + offset,
      }, { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" });
    }

    const initial = await (await onRequest(requestContext({ path: ["me", "admin-comments"], db, currentUser: admin }))).json();
    assert.deepEqual(initial.comments.map((item) => [item.id, item.unread]), [
      ["admin-comment-new", true],
      ["admin-comment-old", true],
    ]);
    const receipt = requestContext({ path: ["me", "admin-comments", "admin-comment-old"], method: "PATCH", db, currentUser: admin });
    assert.equal((await onRequest(receipt)).status, 200);
    await receipt.settle();
    const afterOne = await (await onRequest(requestContext({ path: ["me", "admin-comments"], db, currentUser: admin }))).json();
    assert.deepEqual(afterOne.comments.map((item) => [item.id, item.unread]), [
      ["admin-comment-new", true],
      ["admin-comment-old", false],
    ]);
    const session = await (await onRequest(requestContext({ path: ["auth", "session"], db, currentUser: admin }))).json();
    assert.equal(session.user.unreadAdminComments, 1);
  } finally {
    await client.close();
  }
});

test("profile, avatar and login responses preserve the session's unread counts", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now() - 10000;
    const admin = await seedUser(client, { id: "admin-1", username: "admin01", nickname: "管理员", role: "admin", now });
    const writer = await seedUser(client, { id: "member-1", now });
    const credentials = await hashPassword("Admin123");
    await client.execute({ sql: "UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?", args: [credentials.hash, credentials.salt, admin.id] });
    const limits = { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" };
    const target = { type: "post", slug: "site-about" };
    await insertCommentAtomically(db, { id: "admin-root", userId: admin.id, role: "admin", target, body: "主题", now: now + 1 }, limits);
    await insertCommentAtomically(db, { id: "unread-reply", userId: writer.id, role: "member", target, body: "回复",
      parentId: "admin-root", replyToUserId: admin.id, replyToCommentId: "admin-root", now: now + 2 }, limits);
    await insertCommentAtomically(db, { id: "unread-comment", userId: writer.id, role: "member", target, body: "新评论", now: now + 3 }, limits);
    const getUser = async (context) => {
      const response = await onRequest(context);
      await context.settle();
      assert.equal(response.status, 200);
      return (await response.json()).user;
    };
    const counts = (user) => [user.unreadReplies, user.unreadAdminComments];
    assert.deepEqual(counts(await getUser(requestContext({ path: ["auth", "session"], db, currentUser: admin }))), [1, 1]);
    const updated = await getUser(requestContext({ path: ["me"], method: "PATCH", db, currentUser: admin, body: { nickname: "新昵称" } }));
    assert.equal(updated.nickname, "新昵称");
    assert.deepEqual(counts(updated), [1, 1]);
    const avatar = requestContext({ path: ["me", "avatar"], method: "POST", db, currentUser: admin });
    avatar.request = new Request("https://example.test/api/me/avatar", {
      method: "POST", headers: { "Content-Type": "image/png" }, body: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
    });
    const withAvatar = await getUser(avatar);
    assert.ok(withAvatar.avatarUrl);
    assert.deepEqual(counts(withAvatar), [1, 1]);
    const loggedIn = await getUser(requestContext({ path: ["auth", "login"], method: "POST", db, body: { username: admin.username, password: "Admin123" } }));
    assert.deepEqual(counts(loggedIn), [1, 1]);
    assert.deepEqual(counts(await getUser(requestContext({ path: ["auth", "session"], db, currentUser: admin }))), [1, 1]);
    assert.equal((await client.execute("SELECT COUNT(*) AS count FROM comment_notification_reads")).rows[0].count, 0);
  } finally {
    await client.close();
  }
});

test("concurrent registrations map the unique username race to 409", async () => {
  const { client, db } = await migratedDatabase();
  const environment = { ADMIN_BOOTSTRAP_TOKEN: "test-bootstrap-token" };
  try {
    const setupContext = requestContext({
      path: ["admin", "setup"], method: "POST", db, currentUser: undefined, env: environment,
      body: { token: environment.ADMIN_BOOTSTRAP_TOKEN, username: "admin01", nickname: "管理员", password: "Admin123" },
    });
    assert.equal((await onRequest(setupContext)).status, 201);
    await setupContext.settle();
    const registrationContexts = Array.from({ length: 2 }, () => requestContext({
      path: ["auth", "register"], method: "POST", db, currentUser: undefined,
      body: { username: "racer01", nickname: "竞速用户", password: "Reader123" },
    }));
    const attempts = await Promise.all(registrationContexts.map((context) => onRequest(context)));
    await Promise.all(registrationContexts.map((context) => context.settle()));
    assert.deepEqual(attempts.map((response) => response.status).sort(), [201, 409]);
    assert.equal((await attempts.find((response) => response.status === 409).json()).code, "username_exists");
  } finally {
    await client.close();
  }
});

test("setup and registration reject non-string passwords while login keeps its credential error", async () => {
  const { client, db } = await migratedDatabase();
  const environment = { ADMIN_BOOTSTRAP_TOKEN: "test-bootstrap-token" };
  try {
    const invalidSetup = requestContext({
      path: ["admin", "setup"], method: "POST", db, currentUser: undefined, env: environment,
      body: { token: environment.ADMIN_BOOTSTRAP_TOKEN, username: "admin01", nickname: "管理员", password: 123456 },
    });
    const invalidSetupResponse = await onRequest(invalidSetup);
    assert.equal(invalidSetupResponse.status, 400);
    assert.equal((await invalidSetupResponse.json()).code, "invalid_password");

    const setup = requestContext({
      path: ["admin", "setup"], method: "POST", db, currentUser: undefined, env: environment,
      body: { token: environment.ADMIN_BOOTSTRAP_TOKEN, username: "admin01", nickname: "管理员", password: "123456" },
    });
    const setupResponse = await onRequest(setup);
    await setup.settle();
    assert.equal(setupResponse.status, 201);

    const invalidRegistration = requestContext({
      path: ["auth", "register"], method: "POST", db, currentUser: undefined,
      body: { username: "reader02", nickname: "读者", password: 123456 },
    });
    const invalidRegistrationResponse = await onRequest(invalidRegistration);
    assert.equal(invalidRegistrationResponse.status, 400);
    assert.equal((await invalidRegistrationResponse.json()).code, "invalid_password");

    const invalidLogin = requestContext({
      path: ["auth", "login"], method: "POST", db, currentUser: undefined,
      body: { username: "admin01", password: 123456 },
    });
    const invalidLoginResponse = await onRequest(invalidLogin);
    assert.equal(invalidLoginResponse.status, 401);
    const invalidLoginBody = await invalidLoginResponse.json();
    assert.deepEqual(invalidLoginBody, { error: "账户名或密码不正确。", code: "invalid_credentials" });

    const validLogin = requestContext({
      path: ["auth", "login"], method: "POST", db, currentUser: undefined,
      body: { username: "admin01", password: "123456" },
    });
    const validLoginResponse = await onRequest(validLogin);
    await validLogin.settle();
    assert.equal(validLoginResponse.status, 200);
  } finally {
    await client.close();
  }
});

test("content stats query explicit generic targets without scanning comments", async () => {
  const { client, db: baseDb } = await migratedDatabase();
  const queries = [];
  const db = {
    prepare(sql) { queries.push(String(sql)); return baseDb.prepare(sql); },
    batch(statements) { return baseDb.batch(statements); },
  };
  try {
    const now = Date.now();
    await client.batch([
      { sql: "INSERT INTO content_metrics (content_type, content_slug, views, updated_at) VALUES ('essay', 'future-entry', 8, ?)", args: [now] },
      { sql: "INSERT INTO comment_target_usage (content_type, content_slug, active_comments, published_comments, updated_at) VALUES ('essay', 'future-entry', 4, 3, ?)", args: [now] },
    ], "write");
    const context = requestContext({ path: ["content", "stats"], db, currentUser: undefined, query: "?target=essay:future-entry" });
    const response = await onRequest(context);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).stats.essay["future-entry"], { views: 8, comments: 3 });
    assert.equal(queries.length, 1);
    assert.doesNotMatch(queries[0], /COUNT\(\*\).*comments/iu);
    assert.match(queries[0], /comment_target_usage/iu);
  } finally {
    await client.close();
  }
});

test("content stats respect the D1 bind limit and return every target across batches", async () => {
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
    await client.execute("INSERT INTO content_metrics (content_type, content_slug, views, updated_at) VALUES ('post', 'item-99', 17, 1)");
    const targets = Array.from({ length: 100 }, (_, index) => "target=post:item-" + index);
    const response = await onRequest(requestContext({ path: ["content", "stats"], db, query: "?" + targets.join("&") }));
    assert.equal(response.status, 200);
    const { stats } = await response.json();
    assert.equal(Object.keys(stats.post).length, 100);
    assert.deepEqual(stats.post["item-0"], { views: 0, comments: 0 });
    assert.deepEqual(stats.post["item-99"], { views: 17, comments: 0 });
  } finally {
    await client.close();
  }
});

test("administrator comments work with an empty rate-limit policy set", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const userId = "admin-1";
    const commentId = "admin-comment-1";
    await seedUser(client, { id: userId, username: "siteadmin", nickname: "管理员", role: "admin", now });

    const result = await insertCommentWithRateLimitsAtomically(db, {
      id: commentId,
      userId,
      role: "admin",
      target: { type: "post", slug: "site-about" },
      body: "管理员评论",
      requestHash: "admin-comment-request-hash",
      now,
      env: {},
    }, []);

    assert.equal(result.created, 1);
    assert.equal(result.rateLimit, null);
    assert.equal((await client.execute({
      sql: "SELECT COUNT(*) AS count FROM comments WHERE id = ? AND user_id = ?",
      args: [commentId, userId],
    })).rows[0].count, 1);
    assert.equal((await client.execute("SELECT COUNT(*) AS count FROM rate_limits")).rows[0].count, 0);
    assert.equal((await client.execute({
      sql: "SELECT status FROM comment_mutations WHERE id = ?",
      args: [commentId],
    })).rows[0].status, "completed");
  } finally {
    await client.close();
  }
});

test("administrator comments remain subject to per-user storage capacity", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const admin = await seedUser(client, { id: "admin-cap", username: "admincap", nickname: "管理员", role: "admin", now });
    const env = { MAX_COMMENTS_PER_USER: "1", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" };
    const first = requestContext({
      path: ["comments"], method: "POST", db, currentUser: admin,
      env,
      body: { type: "post", slug: "site-about", body: "第一条", clientMutationId: "11111111-1111-4111-8111-111111111111" },
    });
    assert.equal((await onRequest(first)).status, 201);
    const second = requestContext({
      path: ["comments"], method: "POST", db, currentUser: admin,
      env,
      body: { type: "post", slug: "site-about", body: "第二条", clientMutationId: "22222222-2222-4222-8222-222222222222" },
    });
    const blocked = await onRequest(second);
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).code, "comment_storage_limit");
  } finally {
    await client.close();
  }
});

test("registration enforces member capacity atomically with storage_counters", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { id: "admin-reg", username: "adminreg", nickname: "管理员", role: "admin", now });
    const env = { MAX_MEMBER_ACCOUNTS: "1" };
    const first = await onRequest(requestContext({
      path: ["auth", "register"], method: "POST", db, env, currentUser: undefined,
      body: { username: "readerOne", nickname: "读者一", password: "Password1" },
    }));
    assert.equal(first.status, 201);
    const second = await onRequest(requestContext({
      path: ["auth", "register"], method: "POST", db, env, currentUser: undefined,
      body: { username: "readerTwo", nickname: "读者二", password: "Password2" },
    }));
    assert.equal(second.status, 503);
    assert.equal((await second.json()).code, "registration_capacity_reached");
    const state = (await client.execute(`SELECT
      (SELECT COUNT(*) FROM users WHERE role = 'member') AS members,
      (SELECT value FROM storage_counters WHERE metric = 'member_accounts') AS counter`)).rows[0];
    assert.deepEqual(state, { members: 1, counter: 1 });
  } finally {
    await client.close();
  }
});

test("notification feeds paginate beyond 100 unread items and reject malformed cursors", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now() - 10_000;
    const admin = await seedUser(client, { id: "admin-inbox", username: "admininbox", nickname: "管理员", role: "admin", now });
    const member = await seedUser(client, { id: "member-inbox", username: "memberinbox", nickname: "读者", role: "member", now });
    const limits = { MAX_COMMENTS_PER_USER: "500", MAX_COMMENTS_PER_TARGET: "500", MAX_TOTAL_COMMENTS: "500" };
    const target = { type: "post", slug: "site-about" };
    await insertCommentAtomically(db, { id: "inbox-root", userId: admin.id, role: "admin", target, body: "主题", now: now + 1 }, limits);
    const statements = [];
    for (let index = 0; index < 101; index += 1) {
      const ts = now + 10 + index;
      statements.push({
        sql: `INSERT INTO comments (id, content_type, content_slug, parent_id, reply_to_user_id, reply_to_comment_id, user_id, body, status, created_at, updated_at)
          VALUES (?, 'post', 'site-about', NULL, NULL, NULL, ?, ?, 'published', ?, ?)`,
        args: [`c-${String(index).padStart(3, "0")}`, member.id, `comment-${index}`, ts, ts],
      });
      statements.push({
        sql: `INSERT INTO comments (id, content_type, content_slug, parent_id, reply_to_user_id, reply_to_comment_id, user_id, body, status, created_at, updated_at)
          VALUES (?, 'post', 'site-about', 'inbox-root', ?, 'inbox-root', ?, ?, 'published', ?, ?)`,
        args: [`r-${String(index).padStart(3, "0")}`, admin.id, member.id, `reply-${index}`, ts, ts],
      });
    }
    await client.batch(statements, "write");

    const invalidCursor = await onRequest(requestContext({
      path: ["me", "replies"], query: "?beforeCreatedAt=1000", db, currentUser: admin,
    }));
    assert.equal(invalidCursor.status, 400);
    assert.equal((await invalidCursor.json()).code, "invalid_notification_cursor");

    const repliesPage1 = await (await onRequest(requestContext({ path: ["me", "replies"], db, currentUser: admin }))).json();
    assert.equal(repliesPage1.replies.length, 100);
    assert.equal(repliesPage1.hasMore, true);
    assert.ok(repliesPage1.nextCursor);
    const repliesPage2 = await (await onRequest(requestContext({
      path: ["me", "replies"],
      query: `?beforeCreatedAt=${repliesPage1.nextCursor.createdAt}&beforeId=${encodeURIComponent(repliesPage1.nextCursor.id)}`,
      db,
      currentUser: admin,
    }))).json();
    assert.equal(repliesPage2.replies.length, 1);
    assert.equal(repliesPage2.hasMore, false);
    assert.equal(repliesPage2.nextCursor, null);
    assert.equal(repliesPage2.replies[0].id, "r-000");

    const receivedPage1 = await (await onRequest(requestContext({ path: ["me", "admin-comments"], db, currentUser: admin }))).json();
    assert.equal(receivedPage1.comments.length, 100);
    assert.equal(receivedPage1.hasMore, true);
    const receivedPage2 = await (await onRequest(requestContext({
      path: ["me", "admin-comments"],
      query: `?beforeCreatedAt=${receivedPage1.nextCursor.createdAt}&beforeId=${encodeURIComponent(receivedPage1.nextCursor.id)}`,
      db,
      currentUser: admin,
    }))).json();
    assert.equal(receivedPage2.comments.length, 1);
    assert.equal(receivedPage2.hasMore, false);
    assert.equal(receivedPage2.comments[0].id, "c-000");
  } finally {
    await client.close();
  }
});

test("listComments reads counts, page resolution, roots, and replies in one batch snapshot", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    await seedUser(client, { now });
    await insertCommentAtomically(db, {
      id: "snap-root", userId: "member-1", role: "member",
      target: { type: "post", slug: "site-about" }, body: "已有评论", now,
    }, { MAX_COMMENTS_PER_USER: "10", MAX_COMMENTS_PER_TARGET: "10", MAX_TOTAL_COMMENTS: "10" });
    let batchCalls = 0;
    const observedDb = {
      prepare: (...args) => db.prepare(...args),
      async batch(statements) {
        batchCalls += 1;
        return db.batch(statements);
      },
    };
    const response = await onRequest(requestContext({
      path: ["comments"], query: "?type=post&slug=site-about&comment=snap-root", db: observedDb, currentUser: undefined,
    }));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(batchCalls, 1);
    assert.equal(body.total, 1);
    assert.equal(body.comments.length, 1);
    assert.equal(body.comments[0].id, "snap-root");
  } finally {
    await client.close();
  }
});
