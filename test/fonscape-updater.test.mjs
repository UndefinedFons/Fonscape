import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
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
  user: [
    ".env",
    ".env.*",
    ".dev.vars",
    ".dev.vars.*",
    "fonscape.config.js",
    "src/content/friends.json",
    "src/content/posts/**",
    "src/content/poems/**",
    "src/content/music/**",
    "public/assets/**",
    "public/audio/**",
  ],
  seed: ["src/content/friends.json"],
  history: ["migrations/**"],
  merge: [".env.example", "package.json"],
  theme: ["docs/**", "src/**", "scripts/**"],
};

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function createUpdaterFixture(context) {
  const root = await mkdtemp(join(tmpdir(), "fonscape-updater-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const target = join(root, "target");
  const project = join(root, "project");
  await Promise.all([mkdir(source), mkdir(target), mkdir(project)]);
  const sourcePackage = { name: "fonscape", version: "1.0.0", private: true, scripts: { check: "node --test" } };
  const targetPackage = {
    name: "fonscape",
    version: "1.1.0",
    private: true,
    scripts: { check: "pnpm generate && node --test", fonscape: "node scripts/fonscape-update.ts" },
  };
  const projectPackage = {
    ...sourcePackage,
    version: "0.1.0",
    scripts: { ...sourcePackage.scripts, custom: "node custom.mjs" },
  };
  await Promise.all([
    put(source, "package.json", `${JSON.stringify(sourcePackage, null, 2)}\n`),
    put(target, "package.json", `${JSON.stringify(targetPackage, null, 2)}\n`),
    put(project, "package.json", `${JSON.stringify(projectPackage, null, 2)}\n`),
    put(target, "fonscape.manifest.json", `${JSON.stringify({ schemaVersion: 1, version: "1.1.0", ownership }, null, 2)}\n`),
    put(target, "src/content/friends.json", "[]\n"),
    put(source, "src/App.jsx", "const version = 'old';\n"),
    put(target, "src/App.jsx", "const version = 'new';\n"),
    put(project, "src/App.jsx", "const version = 'old';\n"),
    put(source, "src/styles.css", "body { color: black; }\n/* unchanged one */\n/* unchanged two */\nmain { padding: 1rem; }\n"),
    put(target, "src/styles.css", "body { color: purple; }\n/* unchanged one */\n/* unchanged two */\nmain { padding: 1rem; }\n"),
    put(project, "src/styles.css", "body { color: black; }\n/* unchanged one */\n/* unchanged two */\nmain { padding: 2rem; }\n"),
    put(target, "scripts/new-feature.mjs", "export const enabled = true;\n"),
    put(source, "docs/optional.md", "Old optional documentation.\n"),
    put(target, "docs/optional.md", "New optional documentation.\n"),
    put(target, "public/assets/default.svg", "<svg />\n"),
    put(project, ".fonscape-version", "1.0.0\n"),
  ]);
  const update = (extra = [], projectPath = project) => main([
    "update",
    "--project", projectPath,
    "--source-dir", source,
    "--target-dir", target,
    ...extra,
  ]);
  const latestBackup = async () => {
    const backupsRoot = join(project, ".fonscape-update", "backups");
    const [backupName] = await readdir(backupsRoot);
    return join(backupsRoot, backupName);
  };
  const rollback = (backupPath) => main([
    "update",
    "--project", project,
    "--rollback", relative(project, backupPath),
  ]);
  const conflictRoot = join(project, ".fonscape-update", "conflicts", "1.0.0-to-1.1.0");
  const resolutionsDir = join(conflictRoot, "resolved");
  return { root, source, target, project, conflictRoot, resolutionsDir, update, latestBackup, rollback };
}

test("semantic versions are strict and stable tags sort numerically", () => {
  assert.equal(normalizeVersion("v1.1.0"), "1.1.0");
  assert.equal(compareVersions("1.10.0", "1.9.9") > 0, true);
  assert.equal(latestStableVersion(["v1.9.0", "v1.10.0", "v2.0.0-beta.1"]), "1.10.0");
  assert.throws(() => normalizeVersion("1.1"), /X\.Y\.Z/u);
});

test("official updates require a published stable GitHub release", async (t) => {
  const stable = { tag_name: "v1.2.3", draft: false, prerelease: false, published_at: "2026-01-02T00:00:00Z" };
  let response = Response.json(stable);
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, "https://api.github.com/repos/UndefinedFons/Fonscape/releases/latest");
    return response;
  });
  assert.equal(await discoverLatest(CANONICAL_REPOSITORY), "1.2.3");
  for (const invalid of [{ draft: true }, { prerelease: true }, { published_at: null }, { tag_name: "v2.0.0-rc.1" }]) {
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
  assert.equal(classifyPath("src/App.jsx", manifest), "theme");
  assert.equal(classifyPath("migrations/0001_setup.sql", manifest), "history");
  assert.equal(classifyPath("package.json", manifest), "merge");
  assert.equal(classifyPath("CNAME", manifest), "unmanaged");
});

test("theme reconciliation restores the release without touching user files", async (context) => {
  const site = await createUpdaterFixture(context);
  await Promise.all([
    put(site.source, "src/unchanged.jsx", "export const theme = 'release';\n"),
    put(site.target, "src/unchanged.jsx", "export const theme = 'release';\n"),
    put(site.project, "src/unchanged.jsx", "export const theme = 'site fork';\n"),
    put(site.project, "src/retired-theme-file.jsx", "export const retired = true;\n"),
    put(site.project, "src/content/posts/site.md", "# My post\n"),
    put(site.project, "public/assets/site.png", "site asset\n"),
  ]);
  await site.update(["--reconcile-theme", "--apply"]);
  assert.equal(await readFile(join(site.project, "src/unchanged.jsx"), "utf8"), "export const theme = 'release';\n");
  await assert.rejects(access(join(site.project, "src/retired-theme-file.jsx")), { code: "ENOENT" });
  assert.equal(await readFile(join(site.project, "src/content/posts/site.md"), "utf8"), "# My post\n");
  assert.equal(await readFile(join(site.project, "public/assets/site.png"), "utf8"), "site asset\n");
});

test("migration history stays additive and recognizes renamed records across updates", async (context) => {
  const site = await createUpdaterFixture(context);
  await Promise.all([
    put(site.source, "migrations/0001_setup.sql", "CREATE TABLE example (id TEXT);\n"),
    put(site.target, "migrations/0001_setup.sql", "CREATE TABLE example (id TEXT);\n"),
    put(site.target, "migrations/0002_renamed_history.sql", "SELECT 1;\n"),
    put(site.target, "migrations/0003_runtime.sql", "ALTER TABLE example ADD COLUMN created_at TEXT;\n"),
    put(site.project, "migrations/0001_setup.sql", "CREATE TABLE example (id TEXT);\n"),
    put(site.project, "migrations/0001_installation_history.sql", "SELECT 1;\n"),
  ]);
  await site.update(["--reconcile-theme", "--apply"]);
  assert.equal(await readFile(join(site.project, "migrations/0001_installation_history.sql"), "utf8"), "SELECT 1;\n");
  await assert.rejects(access(join(site.project, "migrations/0002_renamed_history.sql")), { code: "ENOENT" });
  assert.equal(await readFile(join(site.project, "migrations/0003_runtime.sql"), "utf8"), "ALTER TABLE example ADD COLUMN created_at TEXT;\n");

  const next = await createUpdaterFixture(context);
  await Promise.all([
    put(next.source, "migrations/0002_release_history.sql", "SELECT 1;\n"),
    put(next.target, "migrations/0002_release_history.sql", "SELECT 1;\n"),
    put(next.target, "migrations/0003_new_history.sql", "SELECT 2;\n"),
    put(next.project, "migrations/0001_installation_history.sql", "SELECT 1;\n"),
  ]);
  await next.update(["--apply"]);
  assert.equal(await readFile(join(next.project, "migrations/0001_installation_history.sql"), "utf8"), "SELECT 1;\n");
  await assert.rejects(access(join(next.project, "migrations/0002_release_history.sql")), { code: "ENOENT" });
  assert.equal(await readFile(join(next.project, "migrations/0003_new_history.sql"), "utf8"), "SELECT 2;\n");
});

test("migration history refuses to overwrite a changed checksum", async (context) => {
  const site = await createUpdaterFixture(context);
  await Promise.all([
    put(site.source, "migrations/0001_setup.sql", "SELECT 'source';\n"),
    put(site.target, "migrations/0001_setup.sql", "SELECT 'target';\n"),
    put(site.project, "migrations/0001_setup.sql", "SELECT 'installed';\n"),
  ]);
  await assert.rejects(site.update(["--reconcile-theme", "--apply"]), /存在不能自动处理的冲突/u);
  await assert.rejects(site.update(["--take-incoming", "migrations/0001_setup.sql", "--apply"]), /历史迁移文件不可通过 --take-incoming 覆盖/u);
  await put(site.resolutionsDir, "migrations/0001_setup.sql", "SELECT 'target';\n");
  await assert.rejects(site.update(["--resolutions", site.resolutionsDir, "--apply"]), /历史迁移文件不可通过 --resolutions 覆盖或删除/u);
  assert.equal(await readFile(join(site.project, "migrations/0001_setup.sql"), "utf8"), "SELECT 'installed';\n");
});

test("manual rollback rejects backups from a different installed version", async (context) => {
  const site = await createUpdaterFixture(context);
  await site.update(["--apply"]);
  const backup = await site.latestBackup();
  await put(site.project, ".fonscape-version", "1.2.0\n");
  await assert.rejects(site.rollback(backup), /跨版本回滚/u);
  assert.equal(await readFile(join(site.project, ".fonscape-version"), "utf8"), "1.2.0\n");
});

test("real env files stay user-owned while the public env example three-way merges", async (context) => {
  const site = await createUpdaterFixture(context);
  await Promise.all([
    put(site.source, ".env", "SECRET=base\n"),
    put(site.target, ".env", "SECRET=incoming\n"),
    put(site.project, ".env", "SECRET=site\n"),
    put(site.source, ".env.production", "PRODUCTION_SECRET=base\n"),
    put(site.target, ".env.production", "PRODUCTION_SECRET=incoming\n"),
    put(site.project, ".env.production", "PRODUCTION_SECRET=site\n"),
    put(site.source, ".env.example", "PUBLIC_NAME=base\nPUBLIC_COLOR=blue\n"),
    put(site.target, ".env.example", "PUBLIC_NAME=incoming\nPUBLIC_COLOR=blue\n"),
    put(site.project, ".env.example", "PUBLIC_NAME=base\nPUBLIC_COLOR=blue\nSITE_ONLY=1\n"),
  ]);
  await site.update(["--apply"]);
  assert.equal(await readFile(join(site.project, ".env"), "utf8"), "SECRET=site\n");
  assert.equal(await readFile(join(site.project, ".env.production"), "utf8"), "PRODUCTION_SECRET=site\n");
  assert.equal(await readFile(join(site.project, ".env.example"), "utf8"), "PUBLIC_NAME=incoming\nPUBLIC_COLOR=blue\nSITE_ONLY=1\n");
});

test("apply preserves user content, merges site package metadata, renames theme sources, backs up, and rolls back", async (context) => {
  const site = await createUpdaterFixture(context);
  await rm(join(site.target, "src/App.jsx"));
  await Promise.all([
    put(site.target, "src/App.tsx", "export const version: string = 'new';\n"),
    put(site.project, "fonscape.config.js", "export default { title: 'My site' };\n"),
    put(site.project, "src/content/posts/personal.md", "# Personal writing\n"),
    put(site.project, "src/content/friends.json", '[{"site":"Friend"}]\n'),
  ]);
  await site.update();
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), "const version = 'old';\n");
  await assert.rejects(access(join(site.project, "src/App.tsx")), { code: "ENOENT" });
  await site.update(["--apply"]);

  assert.equal(await readFile(join(site.project, "src/content/friends.json"), "utf8"), '[{"site":"Friend"}]\n');
  await assert.rejects(access(join(site.project, "src/App.jsx")), { code: "ENOENT" });
  assert.equal(await readFile(join(site.project, "src/App.tsx"), "utf8"), "export const version: string = 'new';\n");
  assert.match(await readFile(join(site.project, "src/styles.css"), "utf8"), /color: purple[\s\S]*padding: 2rem/u);
  assert.equal(await readFile(join(site.project, "scripts/new-feature.mjs"), "utf8"), "export const enabled = true;\n");
  await assert.rejects(access(join(site.project, "docs/optional.md")), { code: "ENOENT" });
  await assert.rejects(access(join(site.project, "public/assets/default.svg")), { code: "ENOENT" });
  const mergedPackage = await readJson(join(site.project, "package.json"));
  assert.equal(mergedPackage.version, "0.1.0");
  assert.equal(mergedPackage.scripts.custom, "node custom.mjs");
  assert.equal(mergedPackage.scripts.fonscape, "node scripts/fonscape-update.ts");
  assert.equal(await readFile(join(site.project, ".fonscape-version"), "utf8"), "1.1.0\n");

  const backup = await site.latestBackup();
  await site.rollback(backup);
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), "const version = 'old';\n");
  await assert.rejects(access(join(site.project, "src/App.tsx")), { code: "ENOENT" });
  assert.equal(await readFile(join(site.project, "fonscape.config.js"), "utf8"), "export default { title: 'My site' };\n");
  assert.equal(await readFile(join(site.project, "src/content/posts/personal.md"), "utf8"), "# Personal writing\n");
  assert.equal(await readFile(join(site.project, ".fonscape-version"), "utf8"), "1.0.0\n");
});

test("same-line conflicts abort, preserve reviewed resolutions, reject changed material, and apply reviewed choices", async (context) => {
  const site = await createUpdaterFixture(context);
  await put(site.project, "src/App.jsx", "const version = 'site-custom';\n");
  await assert.rejects(site.update(["--apply"]), /存在不能自动处理的冲突/u);
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), "const version = 'site-custom';\n");
  assert.equal(await readFile(join(site.project, ".fonscape-version"), "utf8"), "1.0.0\n");
  assert.equal((await readJson(join(site.conflictRoot, "conflicts.json"))).conflicts[0].path, "src/App.jsx");

  const reviewed = "const version = 'site-custom';\nexport const newApi = true;\n";
  await put(site.resolutionsDir, "src/App.jsx", reviewed);
  await assert.rejects(site.update(), /存在不能自动处理的冲突/u);
  assert.equal(await readFile(join(site.resolutionsDir, "src/App.jsx"), "utf8"), reviewed);

  await put(site.project, "src/App.jsx", "const version = 'different-custom';\n");
  await assert.rejects(site.update(), /冲突材料.*已变化/u);
  await assert.rejects(site.update(["--resolutions", site.resolutionsDir, "--apply"]), /冲突材料.*已变化/u);

  await put(site.project, "src/App.jsx", "const version = 'site-custom';\n");
  await site.update(["--resolutions", site.resolutionsDir, "--apply"]);
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), reviewed);
  assert.equal(await readFile(join(site.project, ".fonscape-version"), "utf8"), "1.1.0\n");
});

test("multiple conflicts in one file are reported as reviewable conflicts", async (context) => {
  const site = await createUpdaterFixture(context);
  await Promise.all([
    put(site.source, "src/App.jsx", "const first = 'base';\nconst gap = true;\nconst second = 'base';\n"),
    put(site.target, "src/App.jsx", "const first = 'target';\nconst gap = true;\nconst second = 'target';\n"),
    put(site.project, "src/App.jsx", "const first = 'site';\nconst gap = true;\nconst second = 'site';\n"),
  ]);
  await assert.rejects(site.update(), /存在不能自动处理的冲突/u);
  assert.deepEqual((await readJson(join(site.conflictRoot, "conflicts.json"))).conflicts, [
    { path: "src/App.jsx", reason: "three-way-merge-conflict" },
  ]);
});

test("keep rejects unsafe or unrelated paths, preserves auto-merges, and overrides matching resolutions", async (context) => {
  const site = await createUpdaterFixture(context);
  await assert.rejects(site.update(["--keep", "../outside"]), /不安全的路径/u);
  await assert.rejects(site.update(["--keep", "src/not-in-plan.js"]), /不在升级计划中/u);

  await put(site.project, "src/App.jsx", "const version = 'site-custom';\n");
  const currentStyles = await readFile(join(site.project, "src/styles.css"), "utf8");
  await assert.rejects(site.update(), /存在不能自动处理的冲突/u);
  await put(site.resolutionsDir, "src/App.jsx", "const version = 'resolved';\n");
  await site.update(["--keep", "src/App.jsx", "--keep", "src/styles.css", "--resolutions", site.resolutionsDir, "--apply"]);
  assert.equal(await readFile(join(site.project, "src/App.jsx"), "utf8"), "const version = 'site-custom';\n");
  assert.equal(await readFile(join(site.project, "src/styles.css"), "utf8"), currentStyles);
  assert.equal(await readFile(join(site.project, ".fonscape-version"), "utf8"), "1.1.0\n");
});

test("missing marker always rejects while an existing marker validates explicit --from", async (context) => {
  const site = await createUpdaterFixture(context);
  await rm(join(site.project, ".fonscape-version"));
  await assert.rejects(site.update(), /未找到 \.fonscape-version/u);
  await assert.rejects(site.update(["--from", "1.0.0"]), /无法安全确定当前主题版本/u);
  await writeFile(join(site.project, ".fonscape-version"), "1.0.0\n");
  await site.update(["--from", "1.0.0"]);
  await writeFile(join(site.project, ".fonscape-version"), "1.1.0\n");
  await assert.rejects(site.update(["--from", "1.0.0"]), /与已安装的 \.fonscape-version 版本 1\.1\.0 不一致/u);
});

test("symlinks at project, state, migration, and user-content boundaries are rejected before writing", async (context) => {
  await context.test("project root", async () => {
    const site = await createUpdaterFixture(context);
    const alias = join(site.root, "project-alias");
    await symlink(site.project, alias);
    await assert.rejects(site.update(["--apply"], alias), /项目根目录不能是符号链接/u);
  });

  await context.test("updater state directory", async () => {
    const site = await createUpdaterFixture(context);
    const outside = join(site.root, "outside-state");
    await mkdir(outside);
    await symlink(outside, join(site.project, ".fonscape-update"));
    await assert.rejects(site.update(["--apply"]), /升级状态目录不能是符号链接/u);
    assert.deepEqual(await readdir(outside), []);
  });

  await context.test("migration storage", async () => {
    const site = await createUpdaterFixture(context);
    const outside = join(site.root, "outside-migration.sql");
    await writeFile(outside, "SELECT 1;\n");
    await mkdir(join(site.project, "migrations"));
    await symlink(outside, join(site.project, "migrations/0001_installation_history.sql"));
    await assert.rejects(site.update(), /源目录不能包含符号链接：migrations\/0001_installation_history\.sql/u);
  });

  await context.test("user-content parent", async () => {
    const site = await createUpdaterFixture(context);
    const outside = join(site.root, "outside-content");
    await mkdir(outside);
    await rm(join(site.project, "src/content"), { recursive: true, force: true });
    await symlink(outside, join(site.project, "src/content"));
    await assert.rejects(site.update(["--apply"]), /受管理路径不能经过符号链接：src\/content\/friends\.json/u);
    assert.deepEqual(await readdir(outside), []);
    await assert.rejects(access(join(site.project, ".fonscape-update")), { code: "ENOENT" });
  });
});

test("target manifest enforces seed ownership, mandatory user paths, and managed .env.example", async (context) => {
  const cases = [
    {
      name: "seed rejects .env",
      mutate: async (site) => {
        const path = join(site.target, "fonscape.manifest.json");
        const manifest = await readJson(path);
        manifest.ownership.seed.push(".env");
        await writeJson(path, manifest);
        await put(site.target, ".env", "SHOULD_NOT_BE_SCAFFOLDED=1\n");
      },
      pattern: /ownership\.seed 只能包含/u,
    },
    {
      name: "mandatory user path public/audio/**",
      mutate: async (site) => {
        const path = join(site.target, "fonscape.manifest.json");
        const manifest = await readJson(path);
        manifest.ownership.user = manifest.ownership.user.filter((entry) => entry !== "public/audio/**");
        await writeJson(path, manifest);
      },
      pattern: /ownership\.user 缺少受保护路径：public\/audio\/\*\*/u,
    },
    {
      name: "exact .env.example must be merge or theme",
      mutate: async (site) => {
        const path = join(site.target, "fonscape.manifest.json");
        const manifest = await readJson(path);
        manifest.ownership.merge = manifest.ownership.merge.filter((entry) => entry !== ".env.example");
        await writeJson(path, manifest);
      },
      pattern: /必须将精确 \.env\.example 声明为 merge 或 theme/u,
    },
  ];
  for (const item of cases) {
    await context.test(item.name, async () => {
      const site = await createUpdaterFixture(context);
      await item.mutate(site);
      await assert.rejects(site.update(), item.pattern);
    });
  }
});

test("source and target package versions must match the requested versions", async (context) => {
  const cases = [
    {
      name: "source package.json",
      mutate: async (site) => {
        const path = join(site.source, "package.json");
        await writeJson(path, { ...await readJson(path), version: "9.9.9" });
      },
      extra: [],
      pattern: /来源目录 package\.json 版本 9\.9\.9 与来源版本 1\.0\.0 不一致/u,
    },
    {
      name: "source marker",
      mutate: (site) => writeFile(join(site.source, ".fonscape-version"), "0.9.0\n"),
      extra: [],
      pattern: /来源目录 marker 版本 0\.9\.0 与来源版本 1\.0\.0 不一致/u,
    },
    {
      name: "target package.json",
      mutate: async (site) => {
        const path = join(site.target, "package.json");
        await writeJson(path, { ...await readJson(path), version: "1.1.1" });
      },
      extra: ["--to", "1.1.0"],
      pattern: /目标目录 package\.json 版本 1\.1\.1 与目标版本 1\.1\.0 不一致/u,
    },
    {
      name: "target manifest",
      mutate: async (site) => {
        const path = join(site.target, "fonscape.manifest.json");
        await writeJson(path, { ...await readJson(path), version: "1.0.0" });
      },
      extra: ["--to", "1.1.0"],
      pattern: /manifest 版本 1\.0\.0 与目标版本 1\.1\.0 不一致/u,
    },
  ];
  for (const item of cases) {
    await context.test(item.name, async () => {
      const site = await createUpdaterFixture(context);
      await item.mutate(site);
      await assert.rejects(site.update(item.extra), item.pattern);
    });
  }
});

test("rollback is locked and validates missing or corrupt backup material before writing", async (context) => {
  const site = await createUpdaterFixture(context);
  await site.update(["--apply"]);
  const backup = await site.latestBackup();
  const metadata = await readJson(join(backup, "backup.json"));
  const backedUp = metadata.entries.find((entry) => entry.present);
  assert.ok(backedUp);
  const currentAfterApply = await readFile(join(site.project, backedUp.path), "utf8");
  const lockPath = join(site.project, ".fonscape-update", "update.lock");
  await writeFile(lockPath, "held\n");
  await assert.rejects(site.rollback(backup), /另一个 Fonscape 升级进程正在运行/u);
  assert.equal(await readFile(join(site.project, backedUp.path), "utf8"), currentAfterApply);
  await rm(lockPath);

  await rm(join(backup, "files", backedUp.path));
  await assert.rejects(site.rollback(backup), /备份文件缺失或不是普通文件/u);
  assert.equal(await readFile(join(site.project, backedUp.path), "utf8"), currentAfterApply);

  const corrupt = await createUpdaterFixture(context);
  await corrupt.update(["--apply"]);
  const corruptBackup = await corrupt.latestBackup();
  await writeJson(join(corruptBackup, "backup.json"), {
    schemaVersion: 1,
    fromVersion: "1.0.0",
    targetVersion: "1.1.0",
    previousVersion: "1.0.0\n",
    entries: [{ path: "../escape.txt", present: false, mode: null }],
  });
  await assert.rejects(corrupt.rollback(corruptBackup), /不安全的路径/u);
});

test("take-incoming writes or deletes resolved conflicts and supports mixed resolutions", async (context) => {
  const mixed = await createUpdaterFixture(context);
  await put(mixed.project, "src/App.jsx", "const version = 'site-custom';\n");
  await put(mixed.project, "src/styles.css", "body { color: green; }\n/* unchanged one */\n/* unchanged two */\nmain { padding: 3rem; }\n");
  await assert.rejects(mixed.update(), /存在不能自动处理的冲突/u);
  await put(mixed.resolutionsDir, "src/styles.css", "body { color: resolved; }\n/* unchanged one */\n/* unchanged two */\nmain { padding: 3rem; }\n");
  await mixed.update(["--take-incoming", "src/App.jsx", "--resolutions", mixed.resolutionsDir, "--apply"]);
  assert.equal(await readFile(join(mixed.project, "src/App.jsx"), "utf8"), "const version = 'new';\n");
  assert.equal(await readFile(join(mixed.project, "src/styles.css"), "utf8"), "body { color: resolved; }\n/* unchanged one */\n/* unchanged two */\nmain { padding: 3rem; }\n");

  const deleted = await createUpdaterFixture(context);
  await put(deleted.project, "src/App.jsx", "const version = 'site-custom';\n");
  await rm(join(deleted.target, "src/App.jsx"));
  await deleted.update(["--take-incoming", "src/App.jsx", "--apply"]);
  await assert.rejects(access(join(deleted.project, "src/App.jsx")), { code: "ENOENT" });
  assert.equal(await readFile(join(deleted.project, ".fonscape-version"), "utf8"), "1.1.0\n");
});

test("take-incoming rejects unsafe, stale, or already-selected conflicts", async (context) => {
  const site = await createUpdaterFixture(context);
  await assert.rejects(site.update(["--take-incoming", "../outside"]), /不安全的路径/u);
  await assert.rejects(site.update(["--take-incoming", "src/App.jsx"]), /不是当前未解决冲突/u);

  await put(site.project, "src/App.jsx", "const version = 'site-custom';\n");
  await assert.rejects(site.update(["--keep", "src/App.jsx", "--take-incoming", "src/App.jsx"]), /不是当前未解决冲突/u);
  await assert.rejects(site.update(), /存在不能自动处理的冲突/u);
  await put(site.resolutionsDir, "src/App.jsx", "const version = 'resolved';\n");
  await assert.rejects(
    site.update(["--resolutions", site.resolutionsDir, "--take-incoming", "src/App.jsx"]),
    /--take-incoming 与 --resolutions 同时指定了冲突文件/u,
  );
});
