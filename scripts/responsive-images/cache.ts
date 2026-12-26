import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import {
  hasErrorCode,
  isLocalRasterSource,
  isSupportedImageExtension,
  projectRoot,
} from "./discovery.ts";
import type { SupportedImageExtension } from "./discovery.ts";

interface ResponsiveImageCacheEntryBase {
  source: string;
  sourceHash: string;
  sourceBytes: number;
  width: number;
  extension: SupportedImageExtension;
  fileName: string;
  variantBytes: number;
}

export type ResponsiveImageCacheEntry = ResponsiveImageCacheEntryBase & (
  | { outcome: "accepted"; variantHash: string }
  | { outcome: "rejected"; variantHash?: null }
);

export interface ResponsiveImageCacheManifest {
  version: number;
  encoderFingerprint: string;
  entries: ResponsiveImageCacheEntry[];
}

export interface ResponsiveImageCache {
  available: boolean;
  cacheDirectory: string | null;
  encoderFingerprint: string | undefined;
  entries: Map<string, ResponsiveImageCacheEntry>;
}

export const RESPONSIVE_IMAGE_CACHE_VERSION = 2;
export const RESPONSIVE_IMAGE_CACHE_ROOT = join(projectRoot, ".fonscape-cache", "responsive-images");
const responsiveImageCacheManifestName = "manifest.json";
const responsiveImageCacheFilePattern = /^[a-z0-9_-]+-[0-9a-f]{12}-w\d+\.(?:avif|jpe?g|png|webp)$/iu;
const responsiveImageCacheDigestPattern = /^[0-9a-f]{64}$/u;

export function shouldKeepResponsiveVariant(originalBytes: number, variantBytes: number): boolean {
  return Number.isFinite(originalBytes) && Number.isFinite(variantBytes) && variantBytes <= originalBytes * 0.9;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeResponsiveCacheFileName(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= 255
    && basename(value) === value
    && responsiveImageCacheFilePattern.test(value);
}

type ResponsiveImageCacheKeyFields = Pick<ResponsiveImageCacheEntryBase, "source" | "sourceHash" | "width" | "extension" | "fileName">;

export function responsiveImageCacheEntryKey({ source, sourceHash, width, extension, fileName }: ResponsiveImageCacheKeyFields): string {
  return JSON.stringify([source, sourceHash, width, extension, fileName]);
}

export function responsiveImageCacheEntryMatches({
  entry,
  source,
  sourceHash,
  sourceBytes,
  width,
  extension,
  fileName,
}: {
  entry: ResponsiveImageCacheEntry | undefined;
  source: string;
  sourceHash: string;
  sourceBytes: number;
  width: number;
  extension: SupportedImageExtension;
  fileName: string;
}): boolean {
  return entry?.source === source
    && entry.sourceHash === sourceHash
    && entry.sourceBytes === sourceBytes
    && entry.width === width
    && entry.extension === extension
    && entry.fileName === fileName;
}

function emptyResponsiveImageCache(cacheDirectory: string | null, encoderFingerprint: string | undefined): ResponsiveImageCache {
  return {
    available: false,
    cacheDirectory,
    encoderFingerprint,
    entries: new Map<string, ResponsiveImageCacheEntry>(),
  };
}

function resolveResponsiveImageCacheDirectory(cacheDirectory: unknown): string | null {
  if (typeof cacheDirectory !== "string" || !cacheDirectory) return null;
  const path = resolve(cacheDirectory);
  const relativePath = relative(projectRoot, path);
  if (path === projectRoot || relativePath === ".." || relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) return null;
  return path;
}

/**
 * Check/create a cache directory without following symlinks. The cache is a
 * disposable acceleration aid, so an unsafe or malformed cache is ignored.
 */
async function ensureSafeResponsiveCacheDirectory(cacheDirectory: string, { create = false }: { create?: boolean } = {}): Promise<boolean> {
  const path = resolveResponsiveImageCacheDirectory(cacheDirectory);
  if (!path) return false;
  const pathParts = relative(projectRoot, path).split(/[\\/]/u).filter(Boolean);
  let currentPath = projectRoot;
  for (const part of pathParts) {
    currentPath = join(currentPath, part);
    let info = await lstat(currentPath).catch(() => null);
    if (!info) {
      if (!create) return false;
      try {
        await mkdir(currentPath);
      } catch (error) {
        if (!hasErrorCode(error, "EEXIST")) return false;
      }
      info = await lstat(currentPath).catch(() => null);
    }
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  }
  return true;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function responsiveImageCacheEntryIsValid(entry: unknown, encoderFingerprint: string | undefined): entry is ResponsiveImageCacheEntry {
  if (!isPlainObject(entry)) return false;
  const source = entry.source;
  const sourceHash = entry.sourceHash;
  const sourceBytes = entry.sourceBytes;
  const width = entry.width;
  const extension = entry.extension;
  const fileName = entry.fileName;
  const outcome = entry.outcome;
  const variantBytes = entry.variantBytes;
  const variantHash = entry.variantHash;
  if (!isLocalRasterSource(source)
    || typeof sourceHash !== "string"
    || !responsiveImageCacheDigestPattern.test(sourceHash)
    || !isPositiveSafeInteger(sourceBytes)
    || !isPositiveSafeInteger(width)
    || width > 100_000
    || !isSupportedImageExtension(extension)
    || !isSafeResponsiveCacheFileName(fileName)
    || extname(fileName).toLowerCase() !== extension
    || (outcome !== "accepted" && outcome !== "rejected")
    || !isPositiveSafeInteger(variantBytes)
    || typeof encoderFingerprint !== "string") return false;
  if (outcome === "accepted") {
    return shouldKeepResponsiveVariant(sourceBytes, variantBytes)
      && typeof variantHash === "string"
      && responsiveImageCacheDigestPattern.test(variantHash);
  }
  return !shouldKeepResponsiveVariant(sourceBytes, variantBytes)
    && (variantHash === undefined || variantHash === null);
}

/**
 * Read the versioned responsive-image cache. Invalid, stale, or unsafe cache
 * data is treated as a miss so a disposable cache can never change output.
 */
export async function loadResponsiveImageCache({
  cacheDirectory = RESPONSIVE_IMAGE_CACHE_ROOT,
  encoderFingerprint,
}: { cacheDirectory?: string; encoderFingerprint?: string } = {}): Promise<ResponsiveImageCache> {
  const path = resolveResponsiveImageCacheDirectory(cacheDirectory);
  const empty = emptyResponsiveImageCache(path || cacheDirectory, encoderFingerprint);
  if (!path || !(await ensureSafeResponsiveCacheDirectory(path))) return empty;
  const manifestPath = join(path, responsiveImageCacheManifestName);
  const manifestInfo = await lstat(manifestPath).catch(() => null);
  if (!manifestInfo || manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) return empty;
  const manifest: unknown = await readFile(manifestPath, "utf8").then((source): unknown => {
    try {
      const parsed: unknown = JSON.parse(source);
      return parsed;
    } catch {
      return null;
    }
  }).catch(() => null);
  if (!isPlainObject(manifest)
    || manifest.version !== RESPONSIVE_IMAGE_CACHE_VERSION
    || manifest.encoderFingerprint !== encoderFingerprint
    || !Array.isArray(manifest.entries)) return empty;

  const entries = new Map<string, ResponsiveImageCacheEntry>();
  const rawEntries: unknown[] = manifest.entries;
  for (const entry of rawEntries) {
    if (!responsiveImageCacheEntryIsValid(entry, encoderFingerprint)) return empty;
    const key = responsiveImageCacheEntryKey(entry);
    if (entries.has(key)) return empty;
    entries.set(key, entry);
  }
  return {
    available: true,
    cacheDirectory: path,
    encoderFingerprint,
    entries,
  };
}

export function makeResponsiveImageCacheEntry(entry: ResponsiveImageCacheEntry): ResponsiveImageCacheEntry {
  const base = {
    source: entry.source,
    sourceHash: entry.sourceHash,
    sourceBytes: entry.sourceBytes,
    width: entry.width,
    extension: entry.extension,
    fileName: entry.fileName,
    variantBytes: entry.variantBytes,
  };
  if (entry.outcome === "accepted") {
    return { ...base, outcome: "accepted", variantHash: entry.variantHash };
  }
  return { ...base, outcome: "rejected" };
}

export async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function writeResponsiveImageCacheManifest(
  cacheDirectory: string,
  manifest: { version: number; encoderFingerprint: string | undefined; entries: ResponsiveImageCacheEntry[] },
): Promise<void> {
  const manifestPath = join(cacheDirectory, responsiveImageCacheManifestName);
  const temporaryPath = join(cacheDirectory, `.${responsiveImageCacheManifestName}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`);
    await rename(temporaryPath, manifestPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

/**
 * Persist generation outcomes and accepted-output metadata for the next run.
 * Cache failures are intentionally swallowed: generated output remains the
 * source of truth and the cache is never required for a successful build.
 */
export async function saveResponsiveImageCache({
  cacheDirectory = RESPONSIVE_IMAGE_CACHE_ROOT,
  encoderFingerprint,
  entries,
}: {
  cacheDirectory?: string;
  encoderFingerprint?: string;
  entries?: Map<string, ResponsiveImageCacheEntry>;
} = {}): Promise<boolean> {
  try {
    const path = resolveResponsiveImageCacheDirectory(cacheDirectory);
    if (!path || !(await ensureSafeResponsiveCacheDirectory(path, { create: true }))) return false;
    const serializableEntries = [];
    const sortedEntries = [...(entries instanceof Map ? entries.values() : [])]
      .sort((left, right) => responsiveImageCacheEntryKey(left).localeCompare(responsiveImageCacheEntryKey(right)));
    for (const entry of sortedEntries) {
      if (!responsiveImageCacheEntryIsValid(entry, encoderFingerprint)) continue;
      serializableEntries.push(entry);
    }
    await writeResponsiveImageCacheManifest(path, {
      version: RESPONSIVE_IMAGE_CACHE_VERSION,
      encoderFingerprint,
      entries: serializableEntries,
    });
    return true;
  } catch {
    return false;
  }
}
