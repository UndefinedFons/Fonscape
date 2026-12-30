import assert from "node:assert/strict";
import { access, chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { CANONICAL_REPOSITORY } from "../scripts/fonscape-update/constants.ts";
import { discoverLatest } from "../scripts/fonscape-update/versions.ts";
import {
  classifyPath,
  compareVersions,
  latestStableVersion,
  main,
  normalizeVersion,
} from "../scripts/fonscape-update.ts";

const ownership = {
  user: [".env", ".env.*", ".dev.vars", ".dev.vars.*", "fonscape.config.js", "src/content/friends.json", "src/content/posts/**", "src/content/poems/**", "src/content/music/**", "public/assets/**", "public/audio/**"],
  seed: ["src/content/friends.json"],
  history: ["migrations/**"],
  merge: [".env.example", "package.json"],
  theme: ["docs/**", "src/**", "scripts/**"],
};

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const writeJson = (path, value) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);

async function createUpdaterFixture(context) {
  const root = await mkdtemp(join(tmpdir(), "fonscape-updater-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const [source, target, project] = ["source", "target", "project"].map((name) => join(root, name));
  await Promise.all([mkdir(source), mkdir(target), mkdir(project)]);
  const sourcePkg = { name: "fonscape", version: "1.0.0", private: true, scripts: { check: "node --test" } };
  const targetPkg = { name: "fonscape", version: "1.1.0", private: true, scripts: { check: "pnpm generate && node --test", fonscape: "node scripts/fonscape-update.ts" } };
  const projectPkg = { ...sourcePkg, version: "0.1.0", scripts: { ...sourcePkg.scripts, custom: "node custom.mjs" } };
  await Promise.all([
    put(source, "package.json", `${JSON.stringify(sourcePkg, null, 2)}\n`),
    put(target, "package.json", `${JSON.stringify(targetPkg, null, 2)}\n`),
    put(project, "package.json", `${JSON.stringify(projectPkg, null, 2)}\n`),
    put(target, "fonscape.manifest.json", `${JSON.stringify({ schemaVersion: 1, version: "1.1.0", ownership }, null, 2)}\n`),
    put(target, "src/content/friends.json", "[]\n"),
    put(source, "src/App.jsx", "const version = 'old';\n"),
    put(target, "src/App.jsx", "const version = 'new';\n"),
    put(project, "src/App.jsx", "const version = 'old';\n"),
    put(source, "src/styles.css", "body { color: black; }\n/* unchanged one */\n/* unchanged two */\nmain { padding: 1rem; }\n"),
    put(target, "src/styles.css", "body { color: purple; }\n/* unchanged one */\n/* unchanged two */\nmain { padding: 1rem; }\n"),
    put(project, "src/styles.css", "body { color: black; }\n/* unchanged one */\n/* unchanged two */\nmain { padding: 2rem; }\n"),
    put(target, "scripts/new-feature.mjs", "export const enabled = true;\n"),
    put(project, ".fonscape-version", "1.0.0\n"),
  ]);
  const update = (extra = [], projectPath = project) => main(["update", "--project", projectPath, "--source-dir", source, "--target-dir", target, ...extra]);
  const latestBackup = async () => {
    const rootDir = join(project, ".fonscape-update", "backups");
    const [name] = await readdir(rootDir);
    return join(rootDir, name);
  };
  const rollback = (backupPath, extra = []) => main(["update", "--project", project, "--rollback", relative(project, backupPath), ...extra]);
  const resolutionsDir = join(project, ".fonscape-update", "conflicts", "1.0.0-to-1.1.0", "resolved");
  return { root, source, target, project, resolutionsDir, update, latestBackup, rollback };
}

test("semantic versions are strict and official updates require a stable GitHub release", async (t) => {
  assert.equal(normalizeVersion("v1.1.0"), "1.1.0");
  assert.equal(compareVersions("1.10.0", "1.9.9") > 0, true);
  assert.equal(latestStableVersion(["v1.9.0", "v1.10.0", "v2.0.0-beta.1"]), "1.10.0");
  assert.throws(() => normalizeVersion("1.1"), /X\.Y\.Z/u);

  const stable = { tag_name: "v1.2.3", draft: false, prerelease: false, published_at: "2026-01-02T00:00:00Z" };
  let response = Response.json(stable);
  t.mock.method(globalThis, "fetch", async () => response);
  assert.equal(await discoverLatest(CANONICAL_REPOSITORY), "1.2.3");
  for (const invalid of [{ draft: true }, { prerelease: true }, { tag_name: "v2.0.0-rc.1" }]) {
    response = Response.json({ ...stable, ...invalid });
    await assert.rejects(discoverLatest(CANONICAL_REPOSITORY), /稳定版/u);
  }
  response = new Response(null, { status: 503 });
  await assert.rejects(discoverLatest(CANONICAL_REPOSITORY), /503/u);
});

test("manifest ownership gives user files priority over broad theme paths", () => {
  const manifest = { ownership };
  assert.equal(classifyPath("src/content/site.js", manifest), "theme");
  assert.equal(classifyPath("public/assets/avatar.png", manifest), "user");
  assert.equal(classifyPath(".env", manifest), "user");
  assert.equal(classifyPath(".env.production", manifest), "user");
  assert.equal(classifyPath(".env.example", manifest), "merge");
  assert.equal(classifyPath("migrations/0001_setup.sql", manifest), "history");
  assert.equal(classifyPath("package.json", manifest), "merge");
  assert.equal(classifyPath("CNAME", manifest), "unmanaged");
});

test("dry-run is safe and apply preserves user files, merges package/env example, backs up, and rolls back", async (context) => {
  const site = await createUpdaterFixture(context);
  await rm(join(site.target, "src/App.jsx"));
  await Promise.all([
    put(site.target, "src/App.tsx", "export const version = 'new';\n"),
    put(site.project, "fonscape.config.js", "export default { title: 'My site' };\n"),
    put(site.project, "src/content/posts/personal.md", "# Personal\n"),
    put(site.source, ".env", "SECRET=base\n"),
    put(site.target, ".env", "SECRET=incoming\n"),
    put(site.project, ".env", "SECRET=site\n"),
    put(site.source, ".env.example", "PUBLIC_NAME=base\nPUBLIC_COLOR=blue\n"),
    put(site.target, ".env.example", "PUBLIC_NAME=incoming\nPUBLIC_COLOR=blue\n"),
    put(site.project, ".env.example", "PUBLIC_NAME=base\nPUBLIC_COLOR=blue\nSITE_ONLY=1\n"),
  ]);
  await site.update();
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), "const version = 'old';\n");
  await site.update(["--apply"]);

  await assert.rejects(access(join(site.project, "src/App.jsx")), { code: "ENOENT" });
  assert.equal(await readFile(join(site.project, "src/App.tsx"), "utf8"), "export const version = 'new';\n");
  assert.match(await readFile(join(site.project, "src/styles.css"), "utf8"), /color: purple[\s\S]*padding: 2rem/u);
  assert.equal(await readFile(join(site.project, ".env"), "utf8"), "SECRET=site\n");
  assert.equal(await readFile(join(site.project, ".env.example"), "utf8"), "PUBLIC_NAME=incoming\nPUBLIC_COLOR=blue\nSITE_ONLY=1\n");
  assert.equal(await readFile(join(site.project, "fonscape.config.js"), "utf8"), "export default { title: 'My site' };\n");
  assert.equal(await readFile(join(site.project, "src/content/posts/personal.md"), "utf8"), "# Personal\n");
  const pkg = await readJson(join(site.project, "package.json"));
  assert.equal(pkg.version, "0.1.0");
  assert.equal(pkg.scripts.custom, "node custom.mjs");
  assert.equal(await readFile(join(site.project, ".fonscape-version"), "utf8"), "1.1.0\n");

  const backup = await site.latestBackup();
  await site.rollback(backup);
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), "const version = 'old';\n");
  await assert.rejects(access(join(site.project, "src/App.tsx")), { code: "ENOENT" });
  assert.equal(await readFile(join(site.project, ".fonscape-version"), "utf8"), "1.0.0\n");
});

test("reconcile-theme restores release files without touching user content or assets", async (context) => {
  const site = await createUpdaterFixture(context);
  await Promise.all([
    put(site.source, "src/unchanged.jsx", "export const theme = 'release';\n"),
    put(site.target, "src/unchanged.jsx", "export const theme = 'release';\n"),
    put(site.project, "src/unchanged.jsx", "export const theme = 'site fork';\n"),
    put(site.project, "src/retired.jsx", "export const retired = true;\n"),
    put(site.project, "src/content/posts/site.md", "# My post\n"),
    put(site.project, "public/assets/site.png", "site asset\n"),
  ]);
  await site.update(["--reconcile-theme", "--apply"]);
  assert.equal(await readFile(join(site.project, "src/unchanged.jsx"), "utf8"), "export const theme = 'release';\n");
  await assert.rejects(access(join(site.project, "src/retired.jsx")), { code: "ENOENT" });
  assert.equal(await readFile(join(site.project, "src/content/posts/site.md"), "utf8"), "# My post\n");
  assert.equal(await readFile(join(site.project, "public/assets/site.png"), "utf8"), "site asset\n");
});

test("migration history stays additive, recognizes renamed records, and refuses checksum overwrites", async (context) => {
  const site = await createUpdaterFixture(context);
  await Promise.all([
    put(site.source, "migrations/0002_release_history.sql", "SELECT 1;\n"),
    put(site.target, "migrations/0002_release_history.sql", "SELECT 1;\n"),
    put(site.target, "migrations/0003_new_history.sql", "SELECT 2;\n"),
    put(site.project, "migrations/0001_installation_history.sql", "SELECT 1;\n"),
  ]);
  await site.update(["--apply"]);
  assert.equal(await readFile(join(site.project, "migrations/0001_installation_history.sql"), "utf8"), "SELECT 1;\n");
  await assert.rejects(access(join(site.project, "migrations/0002_release_history.sql")), { code: "ENOENT" });
  assert.equal(await readFile(join(site.project, "migrations/0003_new_history.sql"), "utf8"), "SELECT 2;\n");

  const checksum = await createUpdaterFixture(context);
  await Promise.all([
    put(checksum.source, "migrations/0001_setup.sql", "SELECT 'source';\n"),
    put(checksum.target, "migrations/0001_setup.sql", "SELECT 'target';\n"),
    put(checksum.project, "migrations/0001_setup.sql", "SELECT 'installed';\n"),
  ]);
  await assert.rejects(checksum.update(["--apply"]), /存在不能自动处理的冲突/u);
  await assert.rejects(checksum.update(["--take-incoming", "migrations/0001_setup.sql", "--apply"]), /历史迁移文件不可通过 --take-incoming 覆盖/u);
  await put(checksum.resolutionsDir, "migrations/0001_setup.sql", "SELECT 'target';\n");
  await assert.rejects(checksum.update(["--resolutions", checksum.resolutionsDir, "--apply"]), /历史迁移文件不可通过 --resolutions 覆盖或删除/u);
  assert.equal(await readFile(join(checksum.project, "migrations/0001_setup.sql"), "utf8"), "SELECT 'installed';\n");
});

test("conflicts abort safely and support reviewed resolutions, keep, and take-incoming choices", async (context) => {
  const site = await createUpdaterFixture(context);
  await put(site.project, "src/App.jsx", "const version = 'site-custom';\n");
  await assert.rejects(site.update(["--apply"]), /存在不能自动处理的冲突/u);
  await assert.rejects(site.update(["--keep", "../outside"]), /不安全的路径/u);
  await assert.rejects(site.update(["--take-incoming", "../outside"]), /不安全的路径/u);

  const reviewed = "const version = 'reviewed';\n";
  await put(site.resolutionsDir, "src/App.jsx", reviewed);
  await assert.rejects(site.update(["--resolutions", site.resolutionsDir, "--take-incoming", "src/App.jsx"]), /同时指定了冲突文件/u);
  await put(site.project, "src/App.jsx", "const version = 'edited-after-review';\n");
  await assert.rejects(site.update(["--resolutions", site.resolutionsDir, "--apply"]), /冲突材料.*已变化/u);
  await put(site.project, "src/App.jsx", "const version = 'site-custom';\n");
  await site.update(["--resolutions", site.resolutionsDir, "--apply"]);
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), reviewed);

  const incoming = await createUpdaterFixture(context);
  await put(incoming.project, "src/App.jsx", "const version = 'site-custom';\n");
  await rm(join(incoming.target, "src/App.jsx"));
  await incoming.update(["--take-incoming", "src/App.jsx", "--apply"]);
  await assert.rejects(access(join(incoming.project, "src/App.jsx")), { code: "ENOENT" });
});

test("symlinks at project, state, migration, and user-content boundaries are rejected before writing", async (context) => {
  const site = await createUpdaterFixture(context);
  const alias = join(site.root, "project-alias");
  await symlink(site.project, alias);
  await assert.rejects(site.update(["--apply"], alias), /项目根目录不能是符号链接/u);

  const stateSite = await createUpdaterFixture(context);
  const outsideState = join(stateSite.root, "outside-state");
  await mkdir(outsideState);
  await symlink(outsideState, join(stateSite.project, ".fonscape-update"));
  await assert.rejects(stateSite.update(["--apply"]), /升级状态目录不能是符号链接/u);
  assert.deepEqual(await readdir(outsideState), []);

  const migSite = await createUpdaterFixture(context);
  const outsideMig = join(migSite.root, "outside.sql");
  await writeFile(outsideMig, "SELECT 1;\n");
  await mkdir(join(migSite.project, "migrations"));
  await symlink(outsideMig, join(migSite.project, "migrations/0001_hist.sql"));
  await assert.rejects(migSite.update(), /源目录不能包含符号链接/u);

  const contentSite = await createUpdaterFixture(context);
  const outsideContent = join(contentSite.root, "outside-content");
  await mkdir(outsideContent);
  await rm(join(contentSite.project, "src/content"), { recursive: true, force: true });
  await symlink(outsideContent, join(contentSite.project, "src/content"));
  await assert.rejects(contentSite.update(["--apply"]), /受管理路径不能经过符号链接/u);
  assert.deepEqual(await readdir(outsideContent), []);
});

test("manifest ownership, version markers, and rollback guards abort before modifying files", async (context) => {
  const site = await createUpdaterFixture(context);
  const manifestPath = join(site.target, "fonscape.manifest.json");
  const manifest = await readJson(manifestPath);
  manifest.ownership.user = manifest.ownership.user.filter((entry) => entry !== "public/audio/**");
  await writeJson(manifestPath, manifest);
  await assert.rejects(site.update(), /ownership\.user 缺少受保护路径/u);

  const envSite = await createUpdaterFixture(context);
  const envManifestPath = join(envSite.target, "fonscape.manifest.json");
  const envManifest = await readJson(envManifestPath);
  envManifest.ownership.merge = [];
  await writeJson(envManifestPath, envManifest);
  await assert.rejects(envSite.update(), /必须将精确 \.env\.example 声明为 merge 或 theme/u);

  const markerSite = await createUpdaterFixture(context);
  await rm(join(markerSite.project, ".fonscape-version"));
  await assert.rejects(markerSite.update(["--from", "1.0.0"]), /未找到 \.fonscape-version/u);

  const rollbackSite = await createUpdaterFixture(context);
  await rollbackSite.update(["--apply"]);
  const backup = await rollbackSite.latestBackup();
  await writeFile(join(rollbackSite.project, ".fonscape-update", "update.lock"), "held\n");
  await assert.rejects(rollbackSite.rollback(backup), /另一个 Fonscape 升级进程正在运行/u);
  await rm(join(rollbackSite.project, ".fonscape-update", "update.lock"));
  await put(rollbackSite.project, ".fonscape-version", "1.2.0\n");
  await assert.rejects(rollbackSite.rollback(backup), /跨版本回滚/u);
  await put(rollbackSite.project, ".fonscape-version", "1.1.0\n");
  const metaPath = join(backup, "backup.json");
  const meta = await readJson(metaPath);
  const backedUp = meta.entries.find((entry) => entry.present);
  await rm(join(backup, "files", backedUp.path));
  await assert.rejects(rollbackSite.rollback(backup), /备份文件缺失或不是普通文件/u);
  await writeJson(metaPath, { ...meta, entries: [{ path: "../escape.txt", present: false, mode: null }] });
  await assert.rejects(rollbackSite.rollback(backup), /不安全的路径/u);
});

test("manual rollback refuses to overwrite post-upgrade edits unless forced with safety snapshot", async (context) => {
  const site = await createUpdaterFixture(context);
  await site.update(["--apply"]);
  const backup = await site.latestBackup();

  await put(site.project, "src/App.jsx", "const version = 'user-edit';\n");
  await put(site.project, "scripts/new-feature.mjs", "export const enabled = false;\n");
  await assert.rejects(site.rollback(backup), /升级后被修改[\s\S]*scripts\/new-feature\.mjs[\s\S]*src\/App\.jsx/u);
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), "const version = 'user-edit';\n");
  assert.equal(await readFile(join(site.project, "scripts/new-feature.mjs"), "utf8"), "export const enabled = false;\n");

  await site.rollback(backup, ["--force"]);
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), "const version = 'old';\n");
  await assert.rejects(access(join(site.project, "scripts/new-feature.mjs")), { code: "ENOENT" });

  const preRollbackRoot = join(site.project, ".fonscape-update", "pre-rollback");
  const [snapshotName] = await readdir(preRollbackRoot);
  assert.equal(await readFile(join(preRollbackRoot, snapshotName, "files", "src/App.jsx"), "utf8"), "const version = 'user-edit';\n");
  assert.equal(await readFile(join(preRollbackRoot, snapshotName, "files", "scripts/new-feature.mjs"), "utf8"), "export const enabled = false;\n");

  // Unmodified upgrade still rolls back without --force.
  const cleanSite = await createUpdaterFixture(context);
  await cleanSite.update(["--apply"]);
  const cleanBackup = await cleanSite.latestBackup();
  await cleanSite.rollback(cleanBackup);
  assert.equal(await readFile(join(cleanSite.project, "src/App.jsx"), "utf8"), "const version = 'old';\n");
  await assert.rejects(access(join(cleanSite.project, "scripts/new-feature.mjs")), { code: "ENOENT" });

  // Permission-only post-upgrade edit must also be protected and restored cleanly under --force.
  const modeSite = await createUpdaterFixture(context);
  const appPath = join(modeSite.project, "src/App.jsx");
  const originalMode = (await stat(appPath)).mode & 0o777;
  const editedMode = originalMode === 0o755 ? 0o644 : 0o755;
  await modeSite.update(["--apply"]);
  const modeBackup = await modeSite.latestBackup();
  await chmod(appPath, editedMode);
  await assert.rejects(modeSite.rollback(modeBackup), /权限变更[\s\S]*src\/App\.jsx/u);
  assert.equal((await stat(appPath)).mode & 0o777, editedMode);
  await modeSite.rollback(modeBackup, ["--force"]);
  assert.equal((await stat(appPath)).mode & 0o777, originalMode);

  // Legacy backup without afterHash/afterMode is unverifiable and requires --force + snapshot.
  const legacySite = await createUpdaterFixture(context);
  await legacySite.update(["--apply"]);
  const legacyBackup = await legacySite.latestBackup();
  const legacyMetaPath = join(legacyBackup, "backup.json");
  const legacyMeta = await readJson(legacyMetaPath);
  await writeJson(legacyMetaPath, {
    ...legacyMeta,
    entries: legacyMeta.entries.map(({ afterHash: _hash, afterMode: _mode, ...entry }) => entry),
  });
  await put(legacySite.project, "src/App.jsx", "const version = 'legacy-edit';\n");
  await assert.rejects(legacySite.rollback(legacyBackup), /缺少升级后校验哈希[\s\S]*src\/App\.jsx/u);
  assert.equal(await readFile(join(legacySite.project, "src/App.jsx"), "utf8"), "const version = 'legacy-edit';\n");
  await legacySite.rollback(legacyBackup, ["--force"]);
  assert.equal(await readFile(join(legacySite.project, "src/App.jsx"), "utf8"), "const version = 'old';\n");
  const legacyPreRollback = join(legacySite.project, ".fonscape-update", "pre-rollback");
  const [legacySnapshot] = await readdir(legacyPreRollback);
  assert.equal(await readFile(join(legacyPreRollback, legacySnapshot, "files", "src/App.jsx"), "utf8"), "const version = 'legacy-edit';\n");
});

test("manual rollback recovers an interrupted upgrade recorded by in-progress.json", async (context) => {
  const site = await createUpdaterFixture(context);
  await site.update(["--apply"]);
  const backup = await site.latestBackup();
  await put(site.project, ".fonscape-version", "1.0.0\n");
  await writeJson(join(site.project, ".fonscape-update", "in-progress.json"), {
    schemaVersion: 1,
    backup: `.fonscape-update/backups/${backup.split("/").pop()}`,
    fromVersion: "1.0.0",
    targetVersion: "1.1.0",
    startedAt: new Date().toISOString(),
  });
  await writeJson(join(site.project, ".fonscape-update", "update.lock"), { pid: 999999, startedAt: new Date().toISOString() });
  await assert.rejects(site.update(), /未完成/u);
  await site.rollback(backup);
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), "const version = 'old';\n");
  assert.equal(await readFile(join(site.project, ".fonscape-version"), "utf8"), "1.0.0\n");
  await assert.rejects(access(join(site.project, ".fonscape-update", "in-progress.json")), { code: "ENOENT" });
});
