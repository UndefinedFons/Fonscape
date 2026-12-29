import assert from "node:assert/strict";
import test from "node:test";
import { onRequest } from "../functions/api/[[path]].ts";
import { migratedDatabase, requestContext, seedUser } from "./helpers/runtime-database.mjs";

const admin = Object.freeze({ id: "admin-1", username: "admin", nickname: "管理员", role: "admin", status: "active", created_at: 1 });
const member = Object.freeze({ id: "member-1", username: "reader", nickname: "读者", role: "member", status: "active", created_at: 1 });
const unexpectedDb = Object.freeze({
  prepare() { throw new Error("unexpected DB query"); },
  batch() { throw new Error("unexpected DB batch"); },
});

async function seedComment(client, { id = "comment-1", userId = member.id, body = "一条留言", createdAt = Date.now() } = {}) {
  await client.execute({
    sql: "INSERT INTO comments (id, content_type, content_slug, user_id, body, status, created_at, updated_at) VALUES (?, 'post', 'site-about', ?, ?, 'published', ?, ?)",
    args: [id, userId, body, createdAt, createdAt],
  });
}

test("protected writes report rate-limit quota and retry window when blocked", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const env = { VIEW_GLOBAL_HOURLY: "1" };
    const first = requestContext({ path: ["content", "view"], method: "POST", db, env, body: { type: "post", slug: "site-about" } });
    const firstRes = await onRequest(first);
    await first.settle();
    assert.equal(firstRes.status, 200);
    assert.equal(firstRes.headers.get("RateLimit-Remaining"), "0");

    const blocked = requestContext({ path: ["content", "view"], method: "POST", db, env, body: { type: "post", slug: "site-about" } });
    const blockedRes = await onRequest(blocked);
    await blocked.settle();
    assert.equal(blockedRes.status, 429);
    assert.equal(blockedRes.headers.get("RateLimit-Limit"), "1");
    assert.match(blockedRes.headers.get("Retry-After"), /^\d+$/u);
  } finally {
    await client.close();
  }
});

test("site runtime exposes launch time and public profile returns nickname with versioned avatar", async () => {
  const { client, db } = await migratedDatabase();
  try {
    await client.execute("UPDATE site_runtime SET launched_at = 1787246400000 WHERE id = 1");
    const runtime = await onRequest(requestContext({ path: ["site", "runtime"], db }));
    assert.deepEqual(await runtime.json(), { launchedAt: 1_787_246_400_000 });

    await seedUser(client, { id: member.id, username: member.username, nickname: "旧昵称" });
    await client.execute({ sql: "INSERT INTO user_avatars (user_id, mime_type, image_data, byte_size, updated_at) VALUES (?, 'image/png', ?, 4, 123)", args: [member.id, new Uint8Array([137, 80, 78, 71])] });
    const first = await onRequest(requestContext({ path: ["profile", member.id], db }));
    assert.deepEqual(await first.json(), { profile: { id: member.id, nickname: "旧昵称", avatarUrl: `/api/avatar/${member.id}?v=123` } });
    await client.execute({ sql: "UPDATE users SET nickname = '新昵称' WHERE id = ?", args: [member.id] });
    assert.equal((await (await onRequest(requestContext({ path: ["profile", member.id], db }))).json()).profile.nickname, "新昵称");
  } finally {
    await client.close();
  }
});

test("retired routes return 404 even to admins and members get 403 on admin feeds", async () => {
  for (const [method, path] of [
    ["GET", ["admin", "overview"]],
    ["GET", ["admin", "comments"]],
    ["GET", ["admin", "friend-applications"]],
    ["GET", ["articles", "stats"]],
    ["PATCH", ["me", "notifications"]],
    ["GET", ["auth", "session", "extra"]],
  ]) {
    const res = await onRequest(requestContext({ path, method, currentUser: admin, db: unexpectedDb }));
    assert.equal(res.status, 404, path.join("/"));
  }
  for (const [method, path] of [["GET", ["me", "admin-comments"]], ["PATCH", ["me", "admin-comments", "comment-1"]]]) {
    const res = await onRequest(requestContext({ path, method, currentUser: member, db: unexpectedDb }));
    assert.equal(res.status, 403, path.join("/"));
    assert.equal((await res.json()).code, "admin_required");
  }
});

test("admin feed stays readable and members cannot delete another user's comment", async () => {
  const { client, db } = await migratedDatabase();
  try {
    await seedUser(client, { id: admin.id, username: admin.username, nickname: admin.nickname, role: "admin", now: 1 });
    await seedUser(client, { id: member.id, username: member.username, nickname: member.nickname, role: "member", now: 1 });
    await seedUser(client, { id: "member-2", username: "other", nickname: "其他读者", role: "member", now: 1 });
    await seedComment(client, { id: "comment-1", userId: member.id, createdAt: 2 });
    await seedComment(client, { id: "comment-2", userId: "member-2", createdAt: 3 });

    const feed = await onRequest(requestContext({ path: ["me", "admin-comments"], currentUser: admin, db }));
    assert.equal(feed.status, 200);
    assert.equal((await feed.json()).comments.length, 2);

    const denied = requestContext({ path: ["comments", "comment-2"], method: "DELETE", currentUser: member, db });
    const deniedRes = await onRequest(denied);
    await denied.settle();
    assert.equal(deniedRes.status, 403);
    assert.equal((await deniedRes.json()).code, "not_comment_owner");
    assert.equal((await client.execute("SELECT status FROM comments WHERE id = 'comment-2'")).rows[0].status, "published");
    assert.equal(Number((await client.execute("SELECT COUNT(*) AS count FROM rate_limits")).rows[0].count), 0);
  } finally {
    await client.close();
  }
});

test("admins can delete any comment and repeated deletes are idempotent", async () => {
  const { client, db } = await migratedDatabase();
  try {
    await seedUser(client, { id: admin.id, username: admin.username, nickname: admin.nickname, role: "admin" });
    await seedUser(client, { id: member.id, username: member.username, nickname: member.nickname, role: "member" });
    await seedComment(client, { id: "comment-1", userId: member.id });

    const first = requestContext({ path: ["comments", "comment-1"], method: "DELETE", currentUser: admin, db });
    assert.equal((await onRequest(first)).status, 200);
    await first.settle();
    assert.deepEqual((await client.execute("SELECT status, body, moderated_by FROM comments WHERE id = 'comment-1'")).rows[0], {
      status: "deleted", body: "[已删除]", moderated_by: admin.id,
    });
    const counters = (await client.execute("SELECT metric, value FROM storage_counters ORDER BY metric")).rows;

    const second = requestContext({ path: ["comments", "comment-1"], method: "DELETE", currentUser: member, db });
    assert.equal((await onRequest(second)).status, 200);
    await second.settle();
    assert.deepEqual((await client.execute("SELECT metric, value FROM storage_counters ORDER BY metric")).rows, counters);
  } finally {
    await client.close();
  }
});
