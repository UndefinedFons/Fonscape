import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@libsql/client";
import { migrateTurso, readMigrations } from "../scripts/migrate-turso.ts";

async function tableNames(client) {
  const result = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
  return result.rows.map((row) => String(row.name));
}

async function seedLegacyUser(client, id, username, nickname, role, now, email = `${id}@example.invalid`) {
  await client.execute({
    sql: `INSERT INTO users
      (id, email, username, password_hash, password_salt, nickname, role, status, created_at, updated_at)
      VALUES (?, ?, ?, 'hash', 'salt', ?, ?, 'active', ?, ?)`,
    args: [id, email, username, nickname, role, now, now],
  });
}

test("populated legacy database upgrades cleanly across retired storage migrations", async (t) => {
  await t.test("preserves active runtime records, removes retired tables, and keeps foreign keys valid", async () => {
    const client = createClient({ url: ":memory:" });
    const migrations = await readMigrations();
    const hygieneIndex = migrations.findIndex((m) => m.name.endsWith("_backend_schema_hygiene.sql"));
    assert.notEqual(hygieneIndex, -1);

    try {
      await migrateTurso({ client, apply: true, migrations: migrations.slice(0, hygieneIndex) });
      const now = Date.now();
      await seedLegacyUser(client, "admin-1", "siteadmin", "管理员", "admin", now);
      await seedLegacyUser(client, "member-1", "reader01", "读者", "member", now + 1);
      await client.batch([
        {
          sql: "INSERT INTO sessions (id_hash, user_id, expires_at, created_at, last_seen_at) VALUES ('session-1', 'admin-1', ?, ?, ?)",
          args: [now + 60_000, now, now],
        },
        {
          sql: `INSERT INTO comments
            (id, content_type, content_slug, user_id, body, status, created_at, updated_at)
            VALUES ('comment-1', 'post', 'site-friends', 'member-1', '保留的评论', 'published', ?, ?)`,
          args: [now, now],
        },
        {
          sql: `INSERT INTO friend_applications
            (id, comment_id, site, url, owner, description, color, message, status, created_at, updated_at)
            VALUES ('application-1', 'comment-1', 'Example', 'https://example.com', 'Reader', 'Legacy', '#123456', '', 'pending', ?, ?)`,
          args: [now, now],
        },
        {
          sql: "INSERT INTO comment_reports (id, comment_id, reporter_id, reason, status, created_at) VALUES ('report-1', 'comment-1', 'admin-1', 'retired', 'open', ?)",
          args: [now],
        },
        {
          sql: "INSERT INTO admin_audit (id, admin_user_id, action, target_type, target_id, created_at) VALUES ('audit-1', 'admin-1', 'retired', 'comment', 'comment-1', ?)",
          args: [now],
        },
        {
          sql: "INSERT INTO account_usage (user_id, comments_created, updated_at) VALUES ('admin-1', 0, ?), ('member-1', 1, ?)",
          args: [now, now],
        },
        {
          sql: "INSERT INTO article_metrics (slug, views, updated_at) VALUES ('example', 7, ?)",
          args: [now - 1],
        },
        {
          sql: "INSERT INTO content_metrics (content_type, content_slug, views, updated_at) VALUES ('post', 'example', 9, ?)",
          args: [now],
        },
        {
          sql: "INSERT INTO user_avatars (user_id, image_data, mime_type, byte_size, updated_at) VALUES ('member-1', ?, 'image/webp', 102400, ?)",
          args: [new Uint8Array(102400), now],
        },
      ], "write");

      await migrateTurso({ client, apply: true, migrations: migrations.slice(hygieneIndex) });

      const tables = await tableNames(client);
      for (const retired of ["content_entries", "article_metrics", "friend_applications", "legacy_friend_applications_v1", "comment_reports", "admin_audit"]) {
        assert.equal(tables.includes(retired), false, `${retired} should be removed`);
      }
      const userColumns = (await client.execute("PRAGMA table_info(users)")).rows.map((row) => row.name);
      assert.equal(userColumns.includes("email"), false);
      assert.equal(userColumns.includes("avatar"), false);
      const sessionColumns = (await client.execute("PRAGMA table_info(sessions)")).rows.map((row) => row.name);
      assert.equal(sessionColumns.includes("last_seen_at"), false);

      assert.deepEqual((await client.execute("SELECT id, username, role FROM users ORDER BY id")).rows, [
        { id: "admin-1", username: "siteadmin", role: "admin" },
        { id: "member-1", username: "reader01", role: "member" },
      ]);
      assert.deepEqual((await client.execute("SELECT id_hash, user_id FROM sessions")).rows, [{ id_hash: "session-1", user_id: "admin-1" }]);
      assert.deepEqual((await client.execute("SELECT id, body, status FROM comments")).rows, [{ id: "comment-1", body: "保留的评论", status: "published" }]);
      assert.deepEqual((await client.execute("SELECT user_id, comments_created FROM account_usage ORDER BY user_id")).rows, [
        { user_id: "admin-1", comments_created: 0 },
        { user_id: "member-1", comments_created: 1 },
      ]);
      assert.deepEqual((await client.execute("SELECT views FROM content_metrics WHERE content_type = 'post' AND content_slug = 'example'")).rows, [{ views: 9 }]);
      assert.deepEqual((await client.execute("SELECT byte_size, length(image_data) AS stored_bytes FROM user_avatars WHERE user_id = 'member-1'")).rows, [
        { byte_size: 102400, stored_bytes: 102400 },
      ]);
      assert.equal((await client.execute("SELECT value FROM storage_counters WHERE metric = 'avatar_bytes'")).rows[0].value, 102400);
      assert.equal((await client.execute("SELECT admin_initialized_at FROM site_runtime WHERE id = 1")).rows[0].admin_initialized_at, now);
      assert.deepEqual((await client.execute("PRAGMA foreign_key_check")).rows, []);
    } finally {
      await client.close();
    }
  });

  await t.test("bootstraps site_runtime for a fork missing its public migration", async () => {
    const client = createClient({ url: ":memory:" });
    const migrations = await readMigrations();
    const securityIndex = migrations.findIndex((m) => m.name.endsWith("_runtime_security.sql"));
    assert.notEqual(securityIndex, -1);

    try {
      const forkedHistory = migrations.slice(0, securityIndex).filter((m) => !m.name.endsWith("_site_runtime.sql"));
      await migrateTurso({ client, apply: true, migrations: forkedHistory });
      assert.deepEqual((await client.execute("SELECT name FROM sqlite_master WHERE name = 'site_runtime'")).rows, []);

      await migrateTurso({ client, apply: true, migrations: [migrations[securityIndex]] });
      const runtime = (await client.execute("SELECT id, launched_at, admin_initialized_at, admin_bootstrap_claim, rate_limit_secret FROM site_runtime WHERE id = 1")).rows;
      assert.equal(runtime.length, 1);
      assert.equal(Number(runtime[0].launched_at) > 0, true);
      assert.equal(runtime[0].admin_initialized_at, null);
      assert.equal(runtime[0].admin_bootstrap_claim, null);
      assert.equal(runtime[0].rate_limit_secret, null);
    } finally {
      await client.close();
    }
  });
});

test("backend hygiene refuses to discard repository-era content_entries", async () => {
  const client = createClient({ url: ":memory:" });
  const migrations = await readMigrations();
  const cleanupIndex = migrations.findIndex((m) => m.name.endsWith("_backend_schema_hygiene.sql"));

  try {
    await migrateTurso({ client, apply: true, migrations: migrations.slice(0, cleanupIndex) });
    const now = Date.now();
    await seedLegacyUser(client, "user-1", "reader01", "读者", "member", now);
    await client.execute({
      sql: `INSERT INTO content_entries
        (id, type, slug, title, status, data, created_at, updated_at, author_id)
        VALUES ('entry-1', 'post', 'legacy-entry', 'Legacy', 'draft', '{}', ?, ?, 'user-1')`,
      args: [now, now],
    });

    await assert.rejects(migrateTurso({ client, apply: true, migrations: [migrations[cleanupIndex]] }), /CHECK constraint failed/u);
    assert.equal((await client.execute("SELECT COUNT(*) AS count FROM content_entries")).rows[0].count, 1);
  } finally {
    await client.close();
  }
});

test("runtime security migration aborts before dropping parents with unknown foreign keys", async () => {
  const client = createClient({ url: ":memory:" });
  const migrations = await readMigrations();
  const securityIndex = migrations.findIndex((m) => m.name.endsWith("_runtime_security.sql"));
  assert.notEqual(securityIndex, -1);

  try {
    await migrateTurso({ client, apply: true, migrations: migrations.slice(0, securityIndex) });
    const now = Date.now();
    await seedLegacyUser(client, "member-1", "reader01", "读者", "member", now);
    await client.execute(`CREATE TABLE extension_rows (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE
    )`);
    await client.execute({ sql: "INSERT INTO extension_rows (id, user_id) VALUES ('extension-1', 'member-1')", args: [] });

    await assert.rejects(migrateTurso({ client, apply: true, migrations: [migrations[securityIndex]] }), /CHECK constraint failed/u);
    assert.deepEqual((await client.execute("SELECT id, user_id FROM extension_rows")).rows, [{ id: "extension-1", user_id: "member-1" }]);
    assert.equal((await client.execute("SELECT name FROM sqlite_master WHERE name = 'users_next'")).rows.length, 0);
    assert.equal((await client.execute("SELECT name FROM sqlite_master WHERE name = 'friend_applications'")).rows.length, 1);
    assert.equal((await client.execute({
      sql: "SELECT name FROM fonscape_schema_migrations WHERE name = ?",
      args: [migrations[securityIndex].name],
    })).rows.length, 0);
  } finally {
    await client.close();
  }
});

test("avatar storage constraints enforce per-file and total capacity across updates and deletes", async () => {
  const client = createClient({ url: ":memory:" });
  try {
    await migrateTurso({ client, apply: true });
    const now = Date.now();
    await client.execute({
      sql: `INSERT INTO users (id, username, password_hash, password_salt, nickname, role, status, created_at, updated_at)
        VALUES ('member-1', 'reader01', 'hash', 'salt', '读者', 'member', 'active', ?, ?)`,
      args: [now, now],
    });
    await assert.rejects(client.execute({
      sql: "INSERT INTO user_avatars (user_id, image_data, mime_type, byte_size, updated_at) VALUES ('member-1', ?, 'image/webp', 102401, ?)",
      args: [new Uint8Array(102401), now],
    }), /CHECK constraint failed/u);

    await client.execute({
      sql: "INSERT INTO user_avatars (user_id, image_data, mime_type, byte_size, updated_at) VALUES ('member-1', ?, 'image/webp', 12, ?)",
      args: [new Uint8Array(12), now],
    });
    await client.execute("UPDATE storage_counters SET value = 104857550 WHERE metric = 'avatar_bytes'");
    await assert.rejects(client.execute({
      sql: "UPDATE user_avatars SET image_data = ?, byte_size = 100, updated_at = ? WHERE user_id = 'member-1'",
      args: [new Uint8Array(100), now],
    }), /avatar_capacity_reached/u);

    await client.execute("UPDATE storage_counters SET value = 104857600 WHERE metric = 'avatar_bytes'");
    await client.execute({
      sql: `INSERT INTO user_avatars (user_id, image_data, mime_type, byte_size, updated_at)
        VALUES ('member-1', ?, 'image/webp', 8, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          image_data = excluded.image_data,
          mime_type = excluded.mime_type,
          byte_size = excluded.byte_size,
          updated_at = excluded.updated_at`,
      args: [new Uint8Array(8), now + 1],
    });
    assert.equal((await client.execute("SELECT value FROM storage_counters WHERE metric = 'avatar_bytes'")).rows[0].value, 104857596);
    await client.execute("UPDATE storage_counters SET value = 8 WHERE metric = 'avatar_bytes'");
    await client.execute({
      sql: "UPDATE user_avatars SET image_data = ?, byte_size = 20, updated_at = ? WHERE user_id = 'member-1'",
      args: [new Uint8Array(20), now + 2],
    });
    assert.equal((await client.execute("SELECT value FROM storage_counters WHERE metric = 'avatar_bytes'")).rows[0].value, 20);
    await client.execute("DELETE FROM user_avatars WHERE user_id = 'member-1'");
    assert.equal((await client.execute("SELECT value FROM storage_counters WHERE metric = 'avatar_bytes'")).rows[0].value, 0);
  } finally {
    await client.close();
  }
});

test("migrations do not introduce new duplicate numeric prefixes", async () => {
  const migrations = await readMigrations();
  const byPrefix = new Map();
  for (const { name } of migrations) {
    const prefix = name.slice(0, 4);
    const list = byPrefix.get(prefix) || [];
    list.push(name);
    byPrefix.set(prefix, list);
  }
  const duplicates = [...byPrefix.entries()].filter(([prefix, names]) => names.length > 1 && Number(prefix) > 23);
  assert.deepEqual(duplicates, []);
});
