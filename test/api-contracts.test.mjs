import assert from "node:assert/strict";
import test from "node:test";
import { onRequest } from "../functions/api/[[path]].ts";
import { migratedDatabase, requestContext, seedUser } from "./helpers/runtime-database.mjs";
import { api, ApiClientError } from "../src/community/api.ts";

async function requestJson({ path, query = "", method = "GET", db, currentUser, body, headers = {} }) {
  const context = requestContext({ path, query, method, db, currentUser, body, headers });
  const response = await onRequest(context);
  const payload = await response.json();
  await context.settle();
  if (response.ok) {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json(payload, { status: response.status });
    try {
      assert.deepEqual(await api("/" + path.join("/") + query, { method }), payload, "the frontend must accept the actual backend response");
    } finally { globalThis.fetch = previousFetch; }
  }
  return { response, payload };
}

test("session, comments, replies, deletion, and errors keep their response contracts", async (t) => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const member = await seedUser(client, { now });
    const other = await seedUser(client, { now, id: "other-member", username: "othermember", nickname: "另一位读者" });
    await client.execute({
      sql: `INSERT INTO comments (id, user_id, body, status, content_type, content_slug, parent_id, reply_to_comment_id, reply_to_user_id, created_at, updated_at)
        VALUES ('comment-1', ?, '已发布', 'published', 'post', 'site-friends', NULL, NULL, NULL, ?, ?)`,
      args: [member.id, now, now],
    });

    const session = await requestJson({ path: ["auth", "session"], db, currentUser: member });
    assert.deepEqual(Object.keys(session.payload.user).sort(), [
      "avatarUpdatedAt", "avatarUrl", "createdAt", "id", "nickname", "role", "status", "unreadAdminComments", "unreadReplies", "username",
    ]);

    const listed = await requestJson({ path: ["comments"], query: "?type=post&slug=site-friends", db, currentUser: member });
    assert.equal(listed.response.status, 200);
    assert.deepEqual(listed.payload.comments.map((comment) => ({
      id: comment.id,
      parentId: comment.parentId,
      replyTo: comment.replyTo,
      replyToUser: comment.replyToUser,
      authorId: comment.author.id,
      editedAt: comment.editedAt,
    })), [{
      id: "comment-1",
      parentId: null,
      replyTo: null,
      replyToUser: null,
      authorId: member.id,
      editedAt: null,
    }]);

    const created = await requestJson({
      path: ["comments"], method: "POST", db, currentUser: member,
      body: { type: "post", slug: "site-friends", body: "契约测试" },
    });
    assert.equal(created.response.status, 201);
    assert.deepEqual(Object.keys(created.payload.comment.author).sort(), ["avatarUpdatedAt", "avatarUrl", "id", "nickname", "role"]);
    assert.equal(typeof created.payload.comment.createdAt, "number");
    assert.equal(created.payload.comment.updatedAt, created.payload.comment.createdAt);

    const reply = await requestJson({
      path: ["comments"], method: "POST", db, currentUser: other,
      body: { type: "post", slug: "site-friends", body: "契约回复", parentId: created.payload.comment.id },
    });
    assert.equal(reply.response.status, 201);
    assert.deepEqual(Object.keys(reply.payload.comment.replyToUser).sort(), ["avatarUpdatedAt", "avatarUrl", "id", "nickname"]);
    assert.equal(reply.payload.comment.parentId, created.payload.comment.id);
    assert.equal(reply.payload.comment.replyToUser.id, member.id);

    const messages = await requestJson({ path: ["me", "comments"], db, currentUser: member });
    assert.equal(messages.payload.comments.length, 2);
    const replies = await requestJson({ path: ["me", "replies"], db, currentUser: member });
    assert.equal(replies.payload.replies.length, 1);
    const admin = await seedUser(client, { now, id: "admin-contract", username: "admincontract", role: "admin" });
    const received = await requestJson({ path: ["me", "admin-comments"], db, currentUser: admin });
    assert.equal(received.payload.comments.length, 2);

    let malformed;
    t.mock.method(globalThis, "fetch", async () => Response.json(malformed));
    for (const [path, value] of [
      ["/auth/session", { user: { ...session.payload.user, role: "owner" } }],
      ["/comments", { comment: { ...created.payload.comment, status: "draft" } }],
      ["/comments?type=post&slug=site-friends", { ...listed.payload, page: "1" }],
      ["/me/comments", { comments: [{ ...messages.payload.comments[0], contentType: "page" }] }],
      ["/me/replies", { replies: [{ ...replies.payload.replies[0], unread: "yes" }] }],
    ]) {
      malformed = value;
      await assert.rejects(api(path), (error) => error instanceof ApiClientError && error.code === "invalid_response", path + " must reject a malformed success response");
    }
    t.mock.restoreAll();

    const deleted = await requestJson({
      path: ["comments", created.payload.comment.id], method: "DELETE", db, currentUser: member,
    });
    assert.equal(deleted.response.status, 200);
    assert.deepEqual(deleted.payload, { ok: true });

    const invalid = await requestJson({
      path: ["comments"], method: "POST", db, currentUser: member,
      body: { type: "post", slug: "site-friends", body: "" },
    });
    assert.equal(invalid.response.status, 400);
    assert.deepEqual(Object.keys(invalid.payload).sort(), ["code", "error"]);
  } finally {
    await client.close();
  }
});

test("my-comments paginates across 101 items with stable cursor ordering", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const now = Date.now();
    const member = await seedUser(client, { now, id: "pager-member", username: "pagermember" });
    await client.batch(
      Array.from({ length: 101 }, (_, index) => ({
        sql: `INSERT INTO comments (id, user_id, body, status, content_type, content_slug, created_at, updated_at)
          VALUES (?, ?, ?, 'published', 'post', 'site-about', ?, ?)`,
        args: [`mc-${String(index).padStart(3, "0")}`, member.id, `msg-${index}`, now + Math.floor(index / 2), now + Math.floor(index / 2)],
      })),
      "write",
    );
    const page1 = await requestJson({ path: ["me", "comments"], db, currentUser: member });
    assert.equal(page1.response.status, 200);
    assert.equal(page1.payload.comments.length, 100);
    assert.equal(page1.payload.hasMore, true);
    assert.ok(page1.payload.nextCursor);
    const cursorQuery = `?beforeCreatedAt=${page1.payload.nextCursor.createdAt}&beforeId=${encodeURIComponent(page1.payload.nextCursor.id)}`;
    const page2 = await requestJson({ path: ["me", "comments"], query: cursorQuery, db, currentUser: member });
    assert.equal(page2.response.status, 200);
    assert.equal(page2.payload.comments.length, 1);
    assert.equal(page2.payload.hasMore, false);
    assert.equal(page2.payload.nextCursor, null);
    const allIds = new Set([...page1.payload.comments, ...page2.payload.comments].map((item) => item.id));
    assert.equal(allIds.size, 101);
  } finally {
    await client.close();
  }
});

test("register and admin setup validate MAX_ACTIVE_SESSIONS before mutating users", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const setupCtx = requestContext({
      path: ["admin", "setup"],
      method: "POST",
      db,
      body: { token: "boot-token", username: "admin1", nickname: "Admin", password: "StrongPassword123" },
    });
    setupCtx.env.ADMIN_BOOTSTRAP_TOKEN = "boot-token";
    setupCtx.env.MAX_ACTIVE_SESSIONS = "0";
    const setupRes = await onRequest(setupCtx);
    assert.equal(setupRes.status, 503);
    assert.equal((await setupRes.json()).code, "rate_limit_invalid");
    assert.equal(Number((await client.execute("SELECT COUNT(*) AS count FROM users")).rows[0].count), 0);
    assert.equal((await client.execute("SELECT admin_initialized_at FROM site_runtime WHERE id = 1")).rows[0].admin_initialized_at, null);

    // Valid setup succeeds atomically with session created in the same batch.
    const validSetupCtx = requestContext({
      path: ["admin", "setup"],
      method: "POST",
      db,
      body: { token: "boot-token", username: "admin1", nickname: "Admin", password: "StrongPassword123" },
    });
    validSetupCtx.env.ADMIN_BOOTSTRAP_TOKEN = "boot-token";
    const validSetupRes = await onRequest(validSetupCtx);
    assert.equal(validSetupRes.status, 201);
    assert.equal(Number((await client.execute("SELECT COUNT(*) AS count FROM sessions")).rows[0].count), 1);

    const regCtx = requestContext({
      path: ["auth", "register"],
      method: "POST",
      db,
      body: { username: "member1", nickname: "Member", password: "StrongPassword123" },
    });
    regCtx.env.MAX_ACTIVE_SESSIONS = "invalid";
    const regRes = await onRequest(regCtx);
    assert.equal(regRes.status, 503);
    assert.equal((await regRes.json()).code, "rate_limit_invalid");
    assert.equal(Number((await client.execute("SELECT COUNT(*) AS count FROM users WHERE username = 'member1'")).rows[0].count), 0);
  } finally {
    await client.close();
  }
});
