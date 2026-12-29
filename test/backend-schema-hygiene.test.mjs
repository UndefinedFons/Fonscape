import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@libsql/client";
import { migrateTurso, readMigrations } from "../scripts/migrate-turso.ts";

test("fresh full migration keeps foreign keys valid and avoids new duplicate numeric prefixes", async () => {
  const migrations = await readMigrations();
  const byPrefix = new Map();
  for (const { name } of migrations) {
    const prefix = name.slice(0, 4);
    byPrefix.set(prefix, [...(byPrefix.get(prefix) || []), name]);
  }
  assert.deepEqual([...byPrefix.entries()].filter(([prefix, names]) => names.length > 1 && Number(prefix) > 23), []);

  const client = createClient({ url: ":memory:" });
  try {
    await migrateTurso({ client, apply: true, migrations });
    assert.deepEqual((await client.execute("PRAGMA foreign_key_check")).rows, []);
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
      sql: "INSERT INTO users (id, username, password_hash, password_salt, nickname, role, status, created_at, updated_at) VALUES ('member-1', 'reader01', 'hash', 'salt', '读者', 'member', 'active', ?, ?)",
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
    await client.execute("UPDATE storage_counters SET value = 12 WHERE metric = 'avatar_bytes'");
    await client.execute("DELETE FROM user_avatars WHERE user_id = 'member-1'");
    assert.equal((await client.execute("SELECT value FROM storage_counters WHERE metric = 'avatar_bytes'")).rows[0].value, 0);
  } finally {
    await client.close();
  }
});

test("runtime security migration aborts before dropping parents with unknown foreign keys", async () => {
  const client = createClient({ url: ":memory:" });
  const migrations = await readMigrations();
  const securityIndex = migrations.findIndex((m) => m.name.endsWith("_runtime_security.sql"));
  try {
    await migrateTurso({ client, apply: true, migrations: migrations.slice(0, securityIndex) });
    const now = Date.now();
    await client.execute({
      sql: "INSERT INTO users (id, email, username, password_hash, password_salt, nickname, role, status, created_at, updated_at) VALUES ('member-1', 'm@example.invalid', 'reader01', 'hash', 'salt', '读者', 'member', 'active', ?, ?)",
      args: [now, now],
    });
    await client.execute("CREATE TABLE extension_rows (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE)");
    await client.execute("INSERT INTO extension_rows (id, user_id) VALUES ('ext-1', 'member-1')");
    await assert.rejects(migrateTurso({ client, apply: true, migrations: [migrations[securityIndex]] }), /CHECK constraint failed/u);
    assert.deepEqual((await client.execute("SELECT id, user_id FROM extension_rows")).rows, [{ id: "ext-1", user_id: "member-1" }]);
  } finally {
    await client.close();
  }
});
