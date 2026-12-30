import { randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  CONFLICT_MARKER,
  UPDATE_DIRECTORY,
  VERSION_FILE,
} from "./constants.ts";
import {
  action,
  absoluteManagedPath,
  assertNoManagedSymlink,
  assertNoSymlink,
  ensureDirectory,
  exists,
  hash,
  isText,
  modeFor,
  readOptional,
  safeRelativePath,
  inside,
} from "./paths.ts";
import { normalizeVersion } from "./versions.ts";
import { errorCode, errorMessage, isRecord } from "./guards.ts";
import type { BackupEntry, BackupMetadata, InProgressUpgrade, UpdatePlan } from "./types.ts";

const IN_PROGRESS_FILE = "in-progress.json";
const LOCK_FILE = "update.lock";

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

async function readInProgress(project: string): Promise<InProgressUpgrade | null> {
  await assertNoSymlink(project, "项目根目录");
  await assertNoSymlink(join(project, UPDATE_DIRECTORY), "升级状态目录");
  const path = join(project, UPDATE_DIRECTORY, IN_PROGRESS_FILE);
  await assertNoManagedSymlink(project, `${UPDATE_DIRECTORY}/${IN_PROGRESS_FILE}`);
  const raw = await readOptional(path);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    throw new Error(`升级状态记录 ${UPDATE_DIRECTORY}/${IN_PROGRESS_FILE} 已损坏：${errorMessage(error)}`, { cause: error });
  }
  if (
    !isRecord(parsed)
    || parsed.schemaVersion !== 1
    || typeof parsed.backup !== "string"
    || typeof parsed.fromVersion !== "string"
    || typeof parsed.targetVersion !== "string"
    || typeof parsed.startedAt !== "string"
  ) {
    throw new Error(`升级状态记录 ${UPDATE_DIRECTORY}/${IN_PROGRESS_FILE} 格式无效。`);
  }
  return {
    schemaVersion: 1,
    backup: safeRelativePath(parsed.backup),
    fromVersion: normalizeVersion(parsed.fromVersion, "中断升级来源版本"),
    targetVersion: normalizeVersion(parsed.targetVersion, "中断升级目标版本"),
    startedAt: parsed.startedAt,
  };
}

async function clearInProgress(project: string): Promise<void> {
  await assertNoManagedSymlink(project, `${UPDATE_DIRECTORY}/${IN_PROGRESS_FILE}`);
  await rm(join(project, UPDATE_DIRECTORY, IN_PROGRESS_FILE), { force: true });
}

export async function assertNoInProgressUpgrade(project: string): Promise<void> {
  const pending = await readInProgress(project);
  if (!pending) return;
  throw new Error(
    `检测到上次升级（${pending.fromVersion} → ${pending.targetVersion}）未完成。`
    + `请先运行 pnpm fonscape update --rollback ${pending.backup} 恢复后再继续。`,
  );
}

export async function getInProgressUpgrade(project: string): Promise<InProgressUpgrade | null> {
  return readInProgress(project);
}

export async function atomicWrite(path: string, content: Buffer, mode = 0o644): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = join(dirname(path), `.${basename(path)}.fonscape-${randomBytes(6).toString("hex")}`);
  await writeFile(temporaryPath, content, { mode });
  await chmod(temporaryPath, mode);
  await rename(temporaryPath, path);
}

export async function copyOptional(source: string, destination: string): Promise<boolean> {
  const value = await readOptional(source);
  if (value === null) return false;
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(source, destination);
  return true;
}

export async function atomicCopy(source: string, destination: string, mode = 0o644): Promise<void> {
  await mkdir(dirname(destination), { recursive: true });
  const temporaryPath = join(dirname(destination), `.${basename(destination)}.fonscape-restore-${randomBytes(6).toString("hex")}`);
  try {
    await copyFile(source, temporaryPath);
    await chmod(temporaryPath, mode);
    await rename(temporaryPath, destination);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function ensureUpdateState(project: string): Promise<string> {
  await assertNoSymlink(project, "项目根目录");
  return ensureDirectory(join(project, UPDATE_DIRECTORY), "升级状态目录");
}

async function ensureStateSubdirectory(project: string, name: string): Promise<string> {
  const state = await ensureUpdateState(project);
  return ensureDirectory(join(state, name), `升级状态目录/${name}`);
}

export async function withUpdateLock<T>(
  project: string,
  operation: () => Promise<T>,
  options: { allowStaleRecovery?: boolean } = {},
): Promise<T> {
  const state = await ensureUpdateState(project);
  const lockPath = join(state, LOCK_FILE);
  const acquire = async () => open(lockPath, "wx");
  let lock;
  try {
    lock = await acquire();
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      if (options.allowStaleRecovery) {
        const raw = await readOptional(lockPath);
        let stale = false;
        if (raw !== null) {
          try {
            const parsed: unknown = JSON.parse(raw.toString("utf8"));
            if (isRecord(parsed) && typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
              stale = true;
            }
          } catch {
            // An unparseable lock file is not safe to remove automatically.
          }
        }
        if (stale) {
          await rm(lockPath, { force: true });
          lock = await acquire();
        } else {
          throw new Error("另一个 Fonscape 升级进程正在运行；请勿同时升级同一站点。");
        }
      } else {
        throw new Error("另一个 Fonscape 升级进程正在运行；请勿同时升级同一站点。");
      }
    } else {
      throw error;
    }
  }
  try {
    await lock.writeFile(`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
    return await operation();
  } finally {
    try {
      await lock.close();
    } finally {
      await rm(lockPath, { force: true });
    }
  }
}

async function assertConflictMaterials(root: string, plan: UpdatePlan, allowSubset = false): Promise<void> {
  const staleMessage = `冲突材料已变化，旧目录已保留：${root}。请先备份或移走旧目录，再重新运行预检。`;
  const manifest = {
    fromVersion: plan.fromVersion,
    targetVersion: plan.targetVersion,
    conflicts: plan.conflicts.map(({ path, reason }) => ({ path, reason })),
  };
  let existingManifest: unknown;
  try {
    existingManifest = JSON.parse((await readFile(join(root, "conflicts.json"))).toString("utf8"));
  } catch {
    throw new Error(staleMessage);
  }
  const storedConflicts = isRecord(existingManifest) && Array.isArray(existingManifest.conflicts)
    ? existingManifest.conflicts
    : null;
  const sameManifest = allowSubset
    ? isRecord(existingManifest)
      && storedConflicts !== null
      && existingManifest.fromVersion === manifest.fromVersion
      && existingManifest.targetVersion === manifest.targetVersion
      && manifest.conflicts.every(({ path, reason }) => storedConflicts.some((item: unknown) => (
        isRecord(item) && item.path === path && item.reason === reason
      )))
    : JSON.stringify(existingManifest) === JSON.stringify(manifest);
  if (!sameManifest) throw new Error(staleMessage);
  for (const conflict of plan.conflicts) {
    const materials: readonly (readonly ["base" | "current" | "incoming", Buffer | null])[] = [
      ["base", conflict.base],
      ["current", conflict.local],
      ["incoming", conflict.incoming],
    ];
    for (const [name, value] of materials) {
      const existing = await readOptional(join(root, name, conflict.path));
      if (value === null ? existing !== null : existing === null || !existing.equals(value)) {
        throw new Error(staleMessage);
      }
    }
  }
}

export async function writeConflictBundle(project: string, plan: UpdatePlan): Promise<string> {
  const conflictsDirectory = await ensureStateSubdirectory(project, "conflicts");
  const root = join(conflictsDirectory, `${plan.fromVersion}-to-${plan.targetVersion}`);
  await assertNoManagedSymlink(project, `${UPDATE_DIRECTORY}/conflicts/${basename(root)}`);
  if (await exists(root)) {
    const info = await lstat(root);
    if (!info.isDirectory()) throw new Error(`冲突材料目录不是目录：${root}`);
    await assertNoManagedSymlink(project, `${UPDATE_DIRECTORY}/conflicts/${basename(root)}/conflicts.json`);
    for (const conflict of plan.conflicts) {
      for (const name of ["base", "current", "incoming"]) {
        await assertNoManagedSymlink(project, `${UPDATE_DIRECTORY}/conflicts/${basename(root)}/${name}/${conflict.path}`);
      }
    }
    await assertConflictMaterials(root, plan);
    return root;
  }
  const manifest = {
    fromVersion: plan.fromVersion,
    targetVersion: plan.targetVersion,
    conflicts: plan.conflicts.map(({ path, reason }) => ({ path, reason })),
  };
  for (const conflict of plan.conflicts) {
    const materials: readonly (readonly ["base" | "current" | "incoming", Buffer | null])[] = [
      ["base", conflict.base],
      ["current", conflict.local],
      ["incoming", conflict.incoming],
    ];
    for (const [name, value] of materials) {
      if (value !== null) await atomicWrite(join(root, name, conflict.path), value);
    }
    if (conflict.merged !== null) await atomicWrite(join(root, "resolved", conflict.path), conflict.merged);
  }
  await atomicWrite(join(root, "conflicts.json"), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  return root;
}

export async function resolveConflicts(
  plan: UpdatePlan,
  resolutionDirectory: string | null,
  alreadySelected: ReadonlySet<string> = new Set<string>(),
): Promise<void> {
  if (!resolutionDirectory) return;
  const bundleRoot = dirname(resolutionDirectory);
  if (await exists(join(bundleRoot, "conflicts.json"))) await assertConflictMaterials(bundleRoot, plan, true);
  for (const path of alreadySelected) {
    const resolvedPath = join(resolutionDirectory, path);
    const content = await readOptional(resolvedPath);
    const hasUsableResolution = content !== null
      ? !(isText(content) && CONFLICT_MARKER.test(content.toString("utf8")))
      : await exists(`${resolvedPath}.fonscape-delete`);
    if (hasUsableResolution) {
      throw new Error(`--take-incoming 与 --resolutions 同时指定了冲突文件：${path}`);
    }
  }
  for (const conflict of plan.conflicts) {
    if (conflict.reason === "immutable-history-file-changed") {
      throw new Error(`历史迁移文件不可通过 --resolutions 覆盖或删除：${conflict.path}。请保留已有迁移，并通过新增追加迁移处理变更。`);
    }
    const resolvedPath = join(resolutionDirectory, conflict.path);
    const deleteMarker = `${resolvedPath}.fonscape-delete`;
    const content = await readOptional(resolvedPath);
    if (content !== null) {
      if (isText(content) && CONFLICT_MARKER.test(content.toString("utf8"))) throw new Error(`冲突标记尚未清理：${conflict.path}`);
      plan.actions.push(action(conflict.path, "write", content, "manual-conflict-resolution", await modeFor(resolutionDirectory, conflict.path), conflict.local));
    } else if (await exists(deleteMarker)) {
      plan.actions.push(action(conflict.path, "delete", null, "manual-conflict-resolution", null, conflict.local));
    } else {
      throw new Error(`缺少冲突解决结果：${conflict.path}`);
    }
  }
  plan.conflicts = [];
}

export async function takeIncomingFiles(plan: UpdatePlan, paths: readonly string[] = [], target: string): Promise<Set<string>> {
  const selected = new Set<string>();
  for (const path of new Set(paths)) {
    const conflictIndex = plan.conflicts.findIndex((item) => item.path === path);
    if (conflictIndex < 0) throw new Error(`--take-incoming 指定的文件不是当前未解决冲突：${path}`);
    if (plan.conflicts[conflictIndex].reason === "immutable-history-file-changed") {
      throw new Error(`历史迁移文件不可通过 --take-incoming 覆盖：${path}。请保留已有迁移，并通过新增追加迁移处理变更。`);
    }
    const [conflict] = plan.conflicts.splice(conflictIndex, 1);
    if (conflict.incoming === null) {
      plan.actions.push(action(path, "delete", null, "take-incoming", null, conflict.local));
    } else {
      plan.actions.push(action(
        path,
        "write",
        conflict.incoming,
        "take-incoming",
        await modeFor(target, path),
        conflict.local,
      ));
    }
    plan.warnings.push(`已按 --take-incoming 采用目标版本：${path}`);
    selected.add(path);
  }
  return selected;
}

export function keepCurrentFiles(plan: UpdatePlan, paths: readonly string[] = []): void {
  for (const path of new Set(paths)) {
    const actionIndex = plan.actions.findIndex((item) => item.path === path);
    const conflictIndex = plan.conflicts.findIndex((item) => item.path === path);
    if (actionIndex < 0 && conflictIndex < 0) throw new Error(`--keep 指定的文件不在升级计划中：${path}`);
    if (actionIndex >= 0) plan.actions.splice(actionIndex, 1);
    if (conflictIndex >= 0) plan.conflicts.splice(conflictIndex, 1);
    plan.warnings.push(`已按 --keep 保留站点当前文件：${path}`);
  }
}

export async function createBackup(project: string, plan: UpdatePlan): Promise<string> {
  const timestamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const backupsDirectory = await ensureStateSubdirectory(project, "backups");
  const root = join(backupsDirectory, `${timestamp}-${plan.fromVersion}-to-${plan.targetVersion}`);
  await assertNoManagedSymlink(project, `${UPDATE_DIRECTORY}/backups/${basename(root)}`);
  if (await exists(root)) throw new Error(`备份目录已存在，已停止以免覆盖旧备份：${root}`);
  await mkdir(root, { recursive: true });
  await assertNoManagedSymlink(project, VERSION_FILE);
  const previousVersion = await readOptional(join(project, VERSION_FILE));
  const entries: BackupEntry[] = [];
  for (const item of plan.actions) {
    await assertNoManagedSymlink(project, item.path);
    const source = absoluteManagedPath(project, item.path);
    const filesRoot = join(root, "files");
    await assertNoManagedSymlink(filesRoot, item.path);
    const destination = absoluteManagedPath(filesRoot, item.path);
    const afterHash = item.operation === "delete" ? null : hash(item.content);
    const afterMode = item.operation === "delete" ? null : item.mode;
    const present = await copyOptional(source, destination);
    if (present) entries.push({ path: item.path, present: true, mode: await modeFor(project, item.path), afterHash, afterMode });
    else entries.push({ path: item.path, present: false, mode: null, afterHash, afterMode });
  }
  await writeFile(join(root, "backup.json"), `${JSON.stringify({
    schemaVersion: 1,
    fromVersion: plan.fromVersion,
    targetVersion: plan.targetVersion,
    previousVersion: previousVersion?.toString("utf8") ?? null,
    entries,
  }, null, 2)}\n`);
  return root;
}

export async function applyPlan(project: string, plan: UpdatePlan): Promise<string> {
  return withUpdateLock(project, async () => {
    await assertNoInProgressUpgrade(project);
    let backup: string | undefined;
    let journalWritten = false;
    try {
      await assertNoManagedSymlink(project, VERSION_FILE);
      for (const item of plan.actions) {
        // Check before reading or backing up so a symlink can never leak an
        // external file into updater state before the write phase rejects it.
        await assertNoManagedSymlink(project, item.path);
        const current = await readOptional(absoluteManagedPath(project, item.path));
        if (hash(current) !== item.expectedLocalHash) throw new Error(`生成计划后文件发生变化，已停止：${item.path}`);
      }
      backup = await createBackup(project, plan);
      const journal: InProgressUpgrade = {
        schemaVersion: 1,
        backup: relative(project, backup).replaceAll("\\", "/"),
        fromVersion: plan.fromVersion,
        targetVersion: plan.targetVersion,
        startedAt: new Date().toISOString(),
      };
      await assertNoManagedSymlink(project, `${UPDATE_DIRECTORY}/${IN_PROGRESS_FILE}`);
      await atomicWrite(join(project, UPDATE_DIRECTORY, IN_PROGRESS_FILE), Buffer.from(`${JSON.stringify(journal, null, 2)}\n`));
      journalWritten = true;
      for (const item of plan.actions.sort((a, b) => a.path.localeCompare(b.path))) {
        const destination = absoluteManagedPath(project, item.path);
        await assertNoManagedSymlink(project, item.path);
        if (item.operation === "delete") await rm(destination, { force: true });
        else await atomicWrite(destination, item.content, item.mode);
      }
      await atomicWrite(join(project, VERSION_FILE), Buffer.from(`${plan.targetVersion}\n`));
      await clearInProgress(project);
    } catch (error) {
      if (backup) {
        try {
          await rollbackUnlocked(project, backup);
          if (journalWritten) await clearInProgress(project);
        } catch (rollbackError) {
          throw new Error(`升级写入失败，自动回滚也失败：${errorMessage(rollbackError)}`, { cause: error });
        }
        throw new Error(`升级写入失败，已自动回滚：${errorMessage(error)}`, { cause: error });
      }
      throw error;
    }
    return backup;
  });
}

interface ReadBackupResult {
  backup: string;
  metadata: BackupMetadata;
  filesRoot: string;
}

async function readBackup(project: string, backupArgument: string): Promise<ReadBackupResult> {
  const backupsRoot = await ensureStateSubdirectory(project, "backups");
  const backup = isAbsolute(backupArgument) ? resolve(backupArgument) : resolve(project, backupArgument);
  if (!inside(backupsRoot, backup) || backup === backupsRoot) throw new Error("回滚目录必须位于 .fonscape-update/backups 内。");
  const backupRelative = relative(backupsRoot, backup);
  await assertNoManagedSymlink(backupsRoot, backupRelative);
  const backupInfo = await assertNoSymlink(backup, "备份目录");
  if (!backupInfo?.isDirectory()) throw new Error(`备份目录无效：${backup}`);
  const metadataPath = join(backup, "backup.json");
  const metadataInfo = await assertNoSymlink(metadataPath, "备份信息");
  if (!metadataInfo?.isFile()) throw new Error(`缺少有效的备份信息：${metadataPath}`);
  let rawMetadata: unknown;
  try {
    rawMetadata = JSON.parse(await readFile(metadataPath, "utf8"));
  } catch (error) {
    throw new Error(`备份信息无效：${errorMessage(error)}`, { cause: error });
  }
  if (
    !isRecord(rawMetadata)
    || rawMetadata.schemaVersion !== 1
    || !Array.isArray(rawMetadata.entries)
    || typeof rawMetadata.fromVersion !== "string"
    || typeof rawMetadata.targetVersion !== "string"
    || !(rawMetadata.previousVersion === null || typeof rawMetadata.previousVersion === "string")
  ) throw new Error("备份信息无效。");
  const rawEntries: unknown[] = rawMetadata.entries;
  const fromVersion = rawMetadata.fromVersion;
  const targetVersion = rawMetadata.targetVersion;
  const previousVersion = rawMetadata.previousVersion;
  const metadata: BackupMetadata = {
    schemaVersion: 1,
    fromVersion,
    targetVersion,
    previousVersion,
    entries: [],
  };
  normalizeVersion(metadata.fromVersion, "备份来源版本");
  normalizeVersion(metadata.targetVersion, "备份目标版本");
  if (metadata.previousVersion !== null) normalizeVersion(metadata.previousVersion, "备份 previousVersion");
  const paths = new Set<string>();
  const entries: BackupEntry[] = [];
  const filesRoot = join(backup, "files");
  for (const rawEntry of rawEntries) {
    if (!isRecord(rawEntry) || typeof rawEntry.path !== "string") throw new Error("备份条目路径无效。");
    const safePath = safeRelativePath(rawEntry.path);
    if (safePath === VERSION_FILE || safePath === UPDATE_DIRECTORY || safePath.startsWith(`${UPDATE_DIRECTORY}/`)) {
      throw new Error(`备份条目不能操作升级器状态：${safePath}`);
    }
    if (paths.has(safePath)) throw new Error(`备份条目重复：${safePath}`);
    paths.add(safePath);
    if (typeof rawEntry.present !== "boolean") throw new Error(`备份条目 present 无效：${safePath}`);
    let mode: number | null = null;
    if (rawEntry.present) {
      if (typeof rawEntry.mode !== "number" || !Number.isInteger(rawEntry.mode) || rawEntry.mode < 0 || rawEntry.mode > 0o777) {
        throw new Error(`备份条目 mode 无效：${safePath}`);
      }
      mode = rawEntry.mode;
      await assertNoManagedSymlink(filesRoot, safePath);
      const sourceInfo = await lstat(absoluteManagedPath(filesRoot, safePath)).catch((error) => {
        if (errorCode(error) === "ENOENT") return null;
        throw error;
      });
      if (!sourceInfo?.isFile()) throw new Error(`备份文件缺失或不是普通文件：${safePath}`);
    } else if (rawEntry.mode !== null) {
      throw new Error(`缺失文件的备份 mode 必须为 null：${safePath}`);
    }
    await assertNoManagedSymlink(project, safePath);
    const destinationInfo = await lstat(absoluteManagedPath(project, safePath)).catch((error) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (destinationInfo?.isDirectory()) throw new Error(`回滚目标不能是目录：${safePath}`);
    let afterHash: string | null | undefined;
    if (Object.hasOwn(rawEntry, "afterHash") && rawEntry.afterHash !== undefined) {
      if (rawEntry.afterHash === null) {
        afterHash = null;
      } else if (typeof rawEntry.afterHash === "string" && /^[0-9a-f]{64}$/iu.test(rawEntry.afterHash)) {
        afterHash = rawEntry.afterHash.toLowerCase();
      } else {
        throw new Error(`备份条目 afterHash 无效：${safePath}`);
      }
    }
    let afterMode: number | null | undefined;
    if (Object.hasOwn(rawEntry, "afterMode") && rawEntry.afterMode !== undefined) {
      if (rawEntry.afterMode === null) {
        afterMode = null;
      } else if (typeof rawEntry.afterMode === "number" && Number.isInteger(rawEntry.afterMode) && rawEntry.afterMode >= 0 && rawEntry.afterMode <= 0o777) {
        afterMode = rawEntry.afterMode;
      } else {
        throw new Error(`备份条目 afterMode 无效：${safePath}`);
      }
    }
    const postUpgradeFields = {
      ...(afterHash === undefined ? {} : { afterHash }),
      ...(afterMode === undefined ? {} : { afterMode }),
    };
    if (rawEntry.present) {
      if (mode === null) throw new Error(`备份条目 mode 无效：${safePath}`);
      entries.push({ path: safePath, present: true, mode, ...postUpgradeFields });
    } else entries.push({ path: safePath, present: false, mode: null, ...postUpgradeFields });
  }
  metadata.entries = entries;
  await assertNoManagedSymlink(project, VERSION_FILE);
  return { backup, metadata, filesRoot };
}

async function rollbackUnlocked(project: string, backupArgument: string): Promise<void> {
  const { metadata, filesRoot } = await readBackup(project, backupArgument);
  for (const entry of metadata.entries.slice().reverse()) {
    const destination = absoluteManagedPath(project, entry.path);
    if (entry.present) {
      await atomicCopy(absoluteManagedPath(filesRoot, entry.path), destination, entry.mode);
    }
    else await rm(destination, { force: true });
  }
  if (metadata.previousVersion === null) await rm(join(project, VERSION_FILE), { force: true });
  else await atomicWrite(join(project, VERSION_FILE), Buffer.from(metadata.previousVersion));
}

async function findPostUpgradeModifications(
  project: string,
  metadata: BackupMetadata,
  filesRoot?: string,
  allowInterruptedState = false,
): Promise<{ modifiedPaths: string[]; unverifiablePaths: string[] }> {
  const modified: string[] = [];
  const unverifiable: string[] = [];
  for (const entry of metadata.entries) {
    await assertNoManagedSymlink(project, entry.path);
    if (entry.afterHash === undefined) {
      unverifiable.push(entry.path);
      continue;
    }
    const current = await readOptional(absoluteManagedPath(project, entry.path));
    const currentHash = hash(current);
    const matchesAfter = currentHash === entry.afterHash
      && (entry.afterMode === undefined || entry.afterMode === null || current === null || await modeFor(project, entry.path) === entry.afterMode);
    if (matchesAfter) continue;
    if (allowInterruptedState && filesRoot) {
      const before = entry.present ? await readOptional(absoluteManagedPath(filesRoot, entry.path)) : null;
      const matchesBefore = currentHash === hash(before)
        && (!entry.present || current === null || await modeFor(project, entry.path) === entry.mode);
      if (matchesBefore) continue;
    }
    modified.push(entry.path);
  }
  return {
    modifiedPaths: modified.sort((a, b) => a.localeCompare(b)),
    unverifiablePaths: unverifiable.sort((a, b) => a.localeCompare(b)),
  };
}

async function savePreRollbackSnapshot(project: string, backup: string, modifiedPaths: string[]): Promise<string> {
  const timestamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const snapshotDirectory = await ensureStateSubdirectory(project, "pre-rollback");
  const snapshotName = `${timestamp}-${basename(backup)}`;
  const root = join(snapshotDirectory, snapshotName);
  await assertNoManagedSymlink(project, `${UPDATE_DIRECTORY}/pre-rollback/${snapshotName}`);
  if (await exists(root)) throw new Error(`回滚前安全副本目录已存在，已停止以免覆盖：${root}`);
  await mkdir(root, { recursive: true });
  const filesRoot = join(root, "files");
  const entries: Array<{ path: string; present: boolean }> = [];
  for (const path of modifiedPaths) {
    await assertNoManagedSymlink(project, path);
    const source = absoluteManagedPath(project, path);
    await assertNoManagedSymlink(filesRoot, path);
    const destination = absoluteManagedPath(filesRoot, path);
    entries.push({ path, present: await copyOptional(source, destination) });
  }
  await writeFile(join(root, "pre-rollback.json"), `${JSON.stringify({
    schemaVersion: 1,
    backup: basename(backup),
    createdAt: timestamp,
    modifiedPaths,
    entries,
  }, null, 2)}\n`);
  return root;
}

export async function rollback(
  project: string,
  backupArgument: string,
  options: { force?: boolean } = {},
): Promise<{ safetyBackup: string | null }> {
  const pendingBeforeLock = await readInProgress(project).catch(() => null);
  return withUpdateLock(project, async () => {
    const { backup, metadata, filesRoot } = await readBackup(project, backupArgument);
    const pending = await readInProgress(project);
    const normalizedBackup = relative(project, backup).replaceAll("\\", "/");
    const recoveringInterrupted = pending !== null
      && pending.backup === normalizedBackup
      && pending.fromVersion === metadata.fromVersion
      && pending.targetVersion === metadata.targetVersion;
    const currentVersionRaw = await readOptional(join(project, VERSION_FILE));
    const currentVersion = currentVersionRaw === null ? null : normalizeVersion(currentVersionRaw.toString("utf8"), "当前站点版本");
    if (!recoveringInterrupted && currentVersion !== metadata.targetVersion) {
      throw new Error(`当前安装版本（${currentVersion ?? "未知"}）与备份目标版本（${metadata.targetVersion}）不一致，已阻止跨版本回滚。请先回滚最近的升级备份。`);
    }
    if (pending && !recoveringInterrupted) {
      throw new Error(
        `检测到未完成升级（${pending.fromVersion} → ${pending.targetVersion}），请先回滚其对应备份：${pending.backup}。`,
      );
    }
    const { modifiedPaths, unverifiablePaths } = await findPostUpgradeModifications(
      project,
      metadata,
      filesRoot,
      recoveringInterrupted,
    );
    const pathsToProtect = [...new Set([...modifiedPaths, ...unverifiablePaths])].sort((a, b) => a.localeCompare(b));
    let safetyBackup: string | null = null;
    if (pathsToProtect.length > 0) {
      if (!options.force) {
        const details: string[] = [];
        if (modifiedPaths.length > 0) {
          details.push(`以下文件在升级后被修改（含内容或权限变更）：${modifiedPaths.join("、")}`);
        }
        if (unverifiablePaths.length > 0) {
          details.push(`此备份缺少升级后校验哈希（afterHash），无法确认以下文件是否有升级后改动：${unverifiablePaths.join("、")}`);
        }
        throw new Error(
          `手动回滚已停止以避免覆盖升级后的改动：${details.join("；")}。`
          + "请先提交或备份相关文件；若确认覆盖，请增加 --force（回滚前会自动保存安全副本到 .fonscape-update/pre-rollback）。",
        );
      }
      safetyBackup = await savePreRollbackSnapshot(project, backup, pathsToProtect);
    }
    await rollbackUnlocked(project, backupArgument);
    if (recoveringInterrupted) await clearInProgress(project);
    return { safetyBackup };
  }, { allowStaleRecovery: pendingBeforeLock !== null });
}
