import assert from "node:assert/strict";
import test from "node:test";
import { onRequest } from "../functions/api/[[path]].ts";
import { migratedDatabase, requestContext, seedUser } from "./helpers/runtime-database.mjs";

const admin = Object.freeze({
  id: "admin-1",
  username: "admin",
  nickname: "管理员",
  role: "admin",
  status: "active",
  created_at: 1,
});

const member = Object.freeze({
  id: "member-1",
  username: "reader",
  nickname: "读者",
  role: "member",
  status: "active",
  created_at: 1,
});

const unexpectedDb = Object.freeze({
  prepare() {
    throw new Error("unexpected DB query");
  },
  batch() {
    throw new Error("unexpected DB batch");
  },
});

async function seedComment(client, {
  id = "comment-1",
  userId = member.id,
  contentType = "post",
  contentSlug = "site-about",
  body = "一条留言",
  status = "published",
  createdAt = Date.now(),
} = {}) {
  await client.execute({
    sql: `INSERT INTO comments
      (id, content_type, content_slug, user_id, parent_id, reply_to_user_id, body, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
    args: [id, contentType, contentSlug, userId, body, status, createdAt, createdAt],
  });
}

test("malformed session cookies produce an anonymous response", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const context = requestContext({
      path: ["auth", "session"],
      currentUser: undefined,
      db,
      headers: { Cookie: "fonscape_session=%" },
    });

    const response = await onRequest(context);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { user: null });
  } finally {
    await client.close();
  }
});

test("site runtime exposes this installation's persisted launch time", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const launchedAt = 1_787_246_400_000;
    await client.execute({
      sql: "UPDATE site_runtime SET launched_at = ? WHERE id = 1",
      args: [launchedAt],
    });
    const response = await onRequest(requestContext({
      path: ["site", "runtime"],
      currentUser: undefined,
      db,
    }));

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { launchedAt });
  } finally {
    await client.close();
  }
});

test("successful protected writes expose their remaining rate-limit quota", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const context = requestContext({
      path: ["content", "view"],
      method: "POST",
      db,
      body: { type: "post", slug: "site-about" },
    });

    const response = await onRequest(context);
    await context.settle();

    assert.equal(response.status, 200);
    assert.deepEqual(await response.clone().json(), { type: "post", slug: "site-about", views: 1 });
    assert.equal(response.headers.get("RateLimit-Limit"), "10000");
    assert.equal(response.headers.get("RateLimit-Remaining"), "9999");
    assert.match(response.headers.get("RateLimit-Reset"), /^\d+$/u);
  } finally {
    await client.close();
  }
});

test("blocked protected writes report their retry window", async () => {
  const { client, db } = await migratedDatabase();
  try {
    const env = { VIEW_GLOBAL_HOURLY: "1" };
    const firstContext = requestContext({
      path: ["content", "view"],
      method: "POST",
      db,
      env,
      body: { type: "post", slug: "site-about" },
    });
    const firstResponse = await onRequest(firstContext);
    await firstContext.settle();
    assert.equal(firstResponse.status, 200);
    assert.equal(firstResponse.headers.get("RateLimit-Remaining"), "0");

    const blockedContext = requestContext({
      path: ["content", "view"],
      method: "POST",
      db,
      env,
      body: { type: "post", slug: "site-about" },
    });
    const blockedResponse = await onRequest(blockedContext);
    await blockedContext.settle();

    assert.equal(blockedResponse.status, 429);
    assert.equal(blockedResponse.headers.get("RateLimit-Limit"), "1");
    assert.equal(blockedResponse.headers.get("RateLimit-Remaining"), "0");
    assert.match(blockedResponse.headers.get("RateLimit-Reset"), /^\d+$/u);
    assert.match(blockedResponse.headers.get("Retry-After"), /^\d+$/u);
  } finally {
    await client.close();
  }
});

test("public profile reads the current nickname and versioned avatar for a linked account", async () => {
  const { client, db } = await migratedDatabase();
  try {
    await seedUser(client, { id: member.id, username: member.username, nickname: "旧昵称", role: member.role });
    await client.execute({
      sql: "INSERT INTO user_avatars (user_id, mime_type, image_data, byte_size, updated_at) VALUES (?, 'image/png', ?, 4, 123)",
      args: [member.id, new Uint8Array([137, 80, 78, 71])],
    });
    const firstResponse = await onRequest(requestContext({
      path: ["profile", member.id],
      currentUser: undefined,
      db,
    }));
    assert.equal(firstResponse.status, 200);
    assert.deepEqual(await firstResponse.json(), {
      profile: {
        id: member.id,
        nickname: "旧昵称",
        avatarUrl: `/api/avatar/${member.id}?v=123`,
      },
    });

    await client.execute({
      sql: "UPDATE users SET nickname = '新昵称' WHERE id = ?",
      args: [member.id],
    });
    const updatedResponse = await onRequest(requestContext({
      path: ["profile", member.id],
      currentUser: undefined,
      db,
    }));
    assert.equal(updatedResponse.status, 200);
    assert.equal((await updatedResponse.json()).profile.nickname, "新昵称");
  } finally {
    await client.close();
  }
});

test("retired backend routes are unavailable even to an administrator", async () => {
  const routes = [
    { method: "GET", path: ["admin", "overview"] },
    { method: "GET", path: ["admin", "comments"] },
    { method: "DELETE", path: ["admin", "comments", "comment-1"] },
    { method: "GET", path: ["admin", "users"] },
    { method: "PATCH", path: ["admin", "users", "member-1"] },
    { method: "GET", path: ["admin", "friend-applications"] },
    { method: "PATCH", path: ["admin", "friend-applications", "application-1"] },
    { method: "DELETE", path: ["admin", "friend-links"] },
    { method: "GET", path: ["articles", "stats"] },
    { method: "POST", path: ["articles", "example", "view"] },
    { method: "PATCH", path: ["me", "notifications"] },
    { method: "PATCH", path: ["me", "admin-comments"] },
    { method: "DELETE", path: ["comments", "comment-1", "extra"] },
    { method: "GET", path: ["auth", "session", "extra"] },
    { method: "GET", path: ["me", "replies", "extra"] },
    { method: "GET", path: ["avatar", "member-1", "extra"] },
  ];

  for (const { method, path } of routes) {
    const response = await onRequest(requestContext({ path, method, currentUser: admin, db: unexpectedDb }));
    assert.equal(response.status, 404, path.join("/"));
    assert.equal((await response.json()).code, "not_found");
  }
});

test("a member cannot mark an administrator notification as read", async () => {
  const response = await onRequest(requestContext({
    path: ["me", "admin-comments", "comment-1"],
    method: "PATCH",
    currentUser: member,
    db: unexpectedDb,
  }));

  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, "admin_required");
});

test("a member cannot read the administrator received-comments feed", async () => {
  const response = await onRequest(requestContext({
    path: ["me", "admin-comments"],
    currentUser: member,
    db: unexpectedDb,
  }));

  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, "admin_required");
});

test("the administrator received-comments feed remains available", async () => {
  const { client, db } = await migratedDatabase();
  try {
    await seedUser(client, { id: admin.id, username: admin.username, nickname: admin.nickname, role: admin.role, now: 1 });
    await seedUser(client, { id: member.id, username: member.username, nickname: member.nickname, role: member.role, now: 1 });
    await seedComment(client, { id: "comment-1", userId: member.id, createdAt: 2 });

    const response = await onRequest(requestContext({
      path: ["me", "admin-comments"],
      currentUser: admin,
      db,
    }));

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.comments.length, 1);
    assert.equal(body.comments[0].id, "comment-1");
    assert.equal(body.comments[0].canDelete, true);
  } finally {
    await client.close();
  }
});

test("a member cannot delete another user's comment", async () => {
  const { client, db } = await migratedDatabase();
  try {
    await seedUser(client, { id: member.id, username: member.username, nickname: member.nickname, role: member.role });
    await seedUser(client, { id: "member-2", username: "other", nickname: "其他读者", role: "member" });
    await seedComment(client, { id: "comment-1", userId: "member-2" });

    const context = requestContext({
      path: ["comments", "comment-1"],
      method: "DELETE",
      currentUser: member,
      db,
    });
    const response = await onRequest(context);
    await context.settle();

    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "not_comment_owner");
    const row = (await client.execute({ sql: "SELECT status FROM comments WHERE id = ?", args: ["comment-1"] })).rows[0];
    assert.equal(row.status, "published");
    const rateLimits = (await client.execute("SELECT COUNT(*) AS count FROM rate_limits")).rows[0];
    assert.equal(Number(rateLimits.count), 0);
  } finally {
    await client.close();
  }
});

test("an administrator can delete any comment through the shared comment endpoint", async () => {
  const { client, db } = await migratedDatabase();
  try {
    await seedUser(client, { id: admin.id, username: admin.username, nickname: admin.nickname, role: admin.role });
    await seedUser(client, { id: member.id, username: member.username, nickname: member.nickname, role: member.role });
    await seedComment(client, { id: "comment-1", userId: member.id });

    const context = requestContext({
      path: ["comments", "comment-1"],
      method: "DELETE",
      currentUser: admin,
      db,
    });
    const response = await onRequest(context);
    await context.settle();

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    const row = (await client.execute({ sql: "SELECT status, body, moderated_by FROM comments WHERE id = ?", args: ["comment-1"] })).rows[0];
    assert.equal(row.status, "deleted");
    assert.equal(row.body, "[已删除]");
    assert.equal(row.moderated_by, admin.id);
  } finally {
    await client.close();
  }
});

test("deleting an already deleted comment is idempotent", async () => {
  const { client, db } = await migratedDatabase();
  try {
    await seedUser(client, { id: member.id, username: member.username, nickname: member.nickname, role: member.role });
    await seedComment(client, { id: "comment-1", userId: member.id });

    const first = requestContext({
      path: ["comments", "comment-1"],
      method: "DELETE",
      currentUser: member,
      db,
    });
    assert.equal((await onRequest(first)).status, 200);
    await first.settle();
    const countersAfterFirst = (await client.execute("SELECT metric, value FROM storage_counters ORDER BY metric")).rows;

    const second = requestContext({
      path: ["comments", "comment-1"],
      method: "DELETE",
      currentUser: member,
      db,
    });
    const response = await onRequest(second);
    await second.settle();

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    const countersAfterSecond = (await client.execute("SELECT metric, value FROM storage_counters ORDER BY metric")).rows;
    assert.deepEqual(countersAfterSecond, countersAfterFirst);
  } finally {
    await client.close();
  }
});
