import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient } from "@libsql/client";
import { migrateTurso, splitSqlStatements } from "../scripts/migrate-turso.ts";
import { createTursoD1Database } from "../server/turso-d1.ts";

test("Turso SQL splitter preserves quoted/commented semicolons and nested CASE trigger bodies", () => {
  assert.deepEqual(splitSqlStatements(`-- ignored ; comment
CREATE TABLE test (value TEXT DEFAULT 'a; b');
INSERT INTO test VALUES ("quoted; value");
-- trailing comment`), [
    "-- ignored ; comment\nCREATE TABLE test (value TEXT DEFAULT 'a; b')",
    'INSERT INTO test VALUES ("quoted; value")',
  ]);
  const trigger = `CREATE TRIGGER example_after_insert
AFTER INSERT ON example
BEGIN
  UPDATE counters SET value = CASE WHEN NEW.kind = 'a; b' THEN 1 ELSE 0 END;
  -- END in comment
  INSERT INTO audit (message) VALUES ('created; safely');
END /* trailing */;`;
  assert.deepEqual(splitSqlStatements(`${trigger}\nCREATE INDEX idx ON example(value);`), [trigger.slice(0, -1), "CREATE INDEX idx ON example(value)"]);
});

test("Turso migration writes only with apply and records checksums", async () => {
  const client = createClient({ url: ":memory:" });
  const migrations = [{ name: "0001_example.sql", checksum: "sum", statements: ["CREATE TABLE example (id TEXT PRIMARY KEY)"] }];
  try {
    assert.deepEqual(await migrateTurso({ client, migrations }), { applied: [], pending: ["0001_example.sql"] });
    assert.deepEqual((await client.execute("SELECT name FROM sqlite_master WHERE name = 'example'")).rows, []);
    assert.deepEqual(await migrateTurso({ client, migrations, apply: true }), { applied: ["0001_example.sql"], pending: [] });
    assert.deepEqual((await client.execute("SELECT name, checksum FROM fonscape_schema_migrations")).rows, [{ name: "0001_example.sql", checksum: "sum" }]);
  } finally {
    await client.close();
  }
});

test("concurrent Turso migration runners apply each migration once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fonscape-migration-"));
  const url = `file:${join(dir, "runtime.db")}`;
  const first = createClient({ url });
  const second = createClient({ url });
  const migrations = [{ name: "0001_concurrent.sql", checksum: "sum", statements: ["CREATE TABLE c (id TEXT PRIMARY KEY)"] }];
  try {
    const results = await Promise.all([migrateTurso({ client: first, migrations, apply: true }), migrateTurso({ client: second, migrations, apply: true })]);
    assert.equal(results.flatMap((r) => r.applied).length, 1);
  } finally {
    await first.close();
    await second.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Turso D1 adapter exposes expected result shapes and rejects non-prepared statements", async () => {
  const calls = [];
  const db = createTursoD1Database({
    client: {
      async execute(stmt) {
        calls.push(stmt);
        return { rows: [{ id: 7n, avatar: new Uint8Array([1, 2]) }], rowsAffected: 2, lastInsertRowid: 9n };
      },
      async batch(stmts, mode) {
        calls.push({ stmts, mode });
        return stmts.map(() => ({ rows: [], rowsAffected: 1, lastInsertRowid: 1n }));
      },
    },
  });
  const stmt = db.prepare("SELECT id, avatar FROM users WHERE username = ?").bind("reader");
  assert.deepEqual(await stmt.first(), { id: 7, avatar: new Uint8Array([1, 2]).buffer });
  assert.equal((await stmt.all()).meta.changes, 2);
  await db.batch([db.prepare("INSERT INTO t VALUES (?)").bind("one")]);
  assert.equal(calls.at(-1).mode, "write");
  await db.readBatch([db.prepare("SELECT * FROM t")]);
  assert.equal(calls.at(-1).mode, "read");
  await assert.rejects(db.batch([{}]), /prepared statements/u);
  await assert.rejects(db.readBatch([{}]), /prepared statements/u);
});
