import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResponsiveImageCandidate, ResponsiveImageMetadata } from "../src/types.ts";
import {
  chunkResponsiveEntries,
  renderManifest,
  responsiveImageChunkMap,
  writeBuildManifest,
} from "./responsive-images/manifests.ts";
import {
  extractLocalRasterSources,
  hasErrorCode,
  isLocalRasterSource,
  isSupportedImageExtension,
  MAX_RESPONSIVE_CANDIDATES_PER_SOURCE,
  projectRoot,
  publicRoot,
  referencedLocalImages,
  responsiveVariantExtension,
  roleWidths,
  safeLocalSourcePath,
  selectResponsiveWidths,
  sourceAssetPath,
} from "./responsive-images/discovery.ts";
import type { ResponsiveImageRole, ResponsiveImageTargets } from "./responsive-images/discovery.ts";
import {
  loadResponsiveImageCache,
  makeResponsiveImageCacheEntry,
  RESPONSIVE_IMAGE_CACHE_ROOT,
  RESPONSIVE_IMAGE_CACHE_VERSION,
  responsiveImageCacheEntryKey,
  responsiveImageCacheEntryMatches,
  saveResponsiveImageCache,
  sha256File,
  shouldKeepResponsiveVariant,
} from "./responsive-images/cache.ts";
import type {
  ResponsiveImageCache,
  ResponsiveImageCacheEntry,
  ResponsiveImageCacheManifest,
} from "./responsive-images/cache.ts";

type SharpFactory = typeof import("sharp").default;

export interface GenerateResponsiveImagesOptions {
  check?: boolean;
  manifestOnly?: boolean;
  cacheDirectory?: string;
  generatedDirectory?: string;
  manifestDirectory?: string;
  sourceTargets?: ResponsiveImageTargets | null;
  sharpLibrary?: SharpFactory | null;
}

const generatedRoot = join(publicRoot, "fonscape", "generated-images");
const manifestPath = join(projectRoot, "functions", "_generated", "responsive-images.js");
export const RESPONSIVE_VARIANT_TARGET_BYTES = 1024 * 1024;
export const MAX_RESPONSIVE_VARIANT_BYTES = 2 * 1024 * 1024;
const responsiveWebpQualities = [96, 94, 92, 90, 88, 86, 84];
const encoderVersion = "two-size-webp-v6";

async function ensureSafeGeneratedRoot(
  { create = true }: { create?: boolean } = {},
  outputDirectory = generatedRoot,
): Promise<boolean> {
  const path = resolve(outputDirectory);
  const relativeDirectory = relative(publicRoot, path);
  if (path === publicRoot || relativeDirectory === ".." || relativeDirectory.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
    throw new Error(`响应式图片生成目录必须位于 public 目录内：${relative(projectRoot, path)}`);
  }
  const pathParts = relativeDirectory.split(/[\\/]/u).filter(Boolean);
  let currentPath = publicRoot;
  for (const part of pathParts) {
    currentPath = join(currentPath, part);
    let info = await lstat(currentPath).catch((error) => {
      if (hasErrorCode(error, "ENOENT")) return null;
      throw error;
    });
    if (!info) {
      if (!create) return false;
      await mkdir(currentPath);
      info = await lstat(currentPath);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`响应式图片生成目录必须是普通目录：${relative(projectRoot, currentPath)}`);
    }
  }
  return true;
}

async function createResponsiveVariantPipeline(
  sourceBuffer: Buffer,
  outputPath: string,
  width: number,
  sharpLibrary: SharpFactory | null | undefined,
  webpQuality: number = responsiveWebpQualities[0],
): Promise<ReturnType<SharpFactory>> {
  const sharp = sharpLibrary || (await import("sharp")).default;
  const pipeline = sharp(sourceBuffer)
    .rotate()
    .resize({ width, withoutEnlargement: true, fit: "inside" })
    .keepIccProfile();
  const extension = extname(outputPath).toLowerCase();
  if (extension === ".png") pipeline.png({ compressionLevel: 9, adaptiveFiltering: true });
  else if (extension === ".jpg" || extension === ".jpeg") pipeline.jpeg({ quality: 92, chromaSubsampling: "4:4:4", mozjpeg: true });
  else if (extension === ".avif") pipeline.avif({ quality: 75, effort: 4, chromaSubsampling: "4:4:4" });
  else pipeline.webp({ quality: webpQuality, alphaQuality: 100, effort: 4, smartSubsample: true });
  return pipeline;
}

export async function renderResponsiveVariant(
  sourceBuffer: Buffer,
  outputPath: string,
  width: number,
  sharpLibrary?: SharpFactory | null,
): Promise<void> {
  await writeFile(outputPath, await renderResponsiveVariantBuffer(sourceBuffer, outputPath, width, sharpLibrary));
}

export async function renderResponsiveVariantBuffer(
  sourceBuffer: Buffer,
  outputPath: string,
  width: number,
  sharpLibrary?: SharpFactory | null,
): Promise<Buffer> {
  const extension = extname(outputPath).toLowerCase();
  if (extension !== ".webp") {
    const pipeline = await createResponsiveVariantPipeline(sourceBuffer, outputPath, width, sharpLibrary);
    return pipeline.toBuffer();
  }
  let output: Buffer | undefined;
  for (const quality of responsiveWebpQualities) {
    const pipeline = await createResponsiveVariantPipeline(sourceBuffer, outputPath, width, sharpLibrary, quality);
    output = await pipeline.toBuffer();
    if (output.byteLength <= RESPONSIVE_VARIANT_TARGET_BYTES) return output;
    if (quality <= 92 && output.byteLength <= MAX_RESPONSIVE_VARIANT_BYTES) return output;
  }
  if (!output) throw new Error("响应式图片编码没有生成候选。");
  if (output.byteLength > MAX_RESPONSIVE_VARIANT_BYTES) {
    throw new Error(`响应式图片候选超过 ${MAX_RESPONSIVE_VARIANT_BYTES / 1024 / 1024} MiB 上限：${outputPath}`);
  }
  return output;
}

async function renderInlineLqip(sourceBuffer: Buffer, sharpLibrary: SharpFactory | null | undefined): Promise<string> {
  const sharp = sharpLibrary || (await import("sharp")).default;
  const buffer = await sharp(sourceBuffer).rotate().resize({ width: 32, withoutEnlargement: true, fit: "inside" }).blur(.6).webp({ quality: 34, effort: 4 }).toBuffer();
  return `data:image/webp;base64,${buffer.toString("base64")}`;
}

export function orientedImageDimensions(metadata: { width?: number; height?: number; orientation?: number }): { width?: number; height?: number } {
  const { width, height, orientation } = metadata;
  if (width && height && (orientation === 5 || orientation === 6 || orientation === 7 || orientation === 8)) {
    return { width: height, height: width };
  }
  return { width, height };
}

/**
 * Generate responsive derivatives for every local raster image referenced
 * by site configuration or repository content. Site authors keep one original;
 * generated files are disposable build artifacts and never replace it.
 */
export async function generateResponsiveImages({
  check = false,
  manifestOnly = false,
  cacheDirectory = RESPONSIVE_IMAGE_CACHE_ROOT,
  generatedDirectory = generatedRoot,
  manifestDirectory = dirname(manifestPath),
  sourceTargets = null,
  sharpLibrary = null,
}: GenerateResponsiveImagesOptions = {}): Promise<{ sourceCount: number; variantCount: number }> {
  if (check && manifestOnly) throw new Error("响应式图片生成不能同时使用 --check 和 --manifest-only。");
  const outputManifestPath = join(manifestDirectory, "responsive-images.js");
  if (manifestOnly) {
    await mkdir(manifestDirectory, { recursive: true });
    await Promise.all([writeFile(outputManifestPath, renderManifest({})), writeBuildManifest({}, { manifestDirectory })]);
    return { sourceCount: 0, variantCount: 0 };
  }

  const sharp = sharpLibrary || (await import("sharp")).default;
  const encoderFingerprint = `${encoderVersion}-sharp-${sharp.versions.sharp}-vips-${sharp.versions.vips}`;
  const cache = await loadResponsiveImageCache({ cacheDirectory, encoderFingerprint });
  const { criticalSources, targets } = sourceTargets || await referencedLocalImages();
  const sources = [...targets.keys()].sort();
  const entries: Record<string, ResponsiveImageMetadata> = {};
  const expectedFiles = new Set<string>();
  const cacheEntries = new Map<string, ResponsiveImageCacheEntry>();
  let variantCount = 0;
  await ensureSafeGeneratedRoot({ create: !check }, generatedDirectory);

  for (const source of sources) {
    const sourcePath = await safeLocalSourcePath(source);
    const sourceExtension = extname(sourcePath).toLowerCase();
    if (!isSupportedImageExtension(sourceExtension)) continue;
    const extension = responsiveVariantExtension(sourcePath);
    if (!extension) continue;
    const sourceBuffer = await readFile(sourcePath);
    const metadata = await sharp(sourceBuffer).metadata();
    const { width: imageWidth, height: imageHeight } = orientedImageDimensions(metadata);
    if (!imageWidth || !imageHeight || (metadata.pages !== undefined && metadata.pages > 1)) continue;
    const sourceHash = createHash("sha256").update(sourceBuffer).digest("hex");
    const digest = createHash("sha256").update(encoderFingerprint).update(sourceBuffer).digest("hex").slice(0, 12);
    const stem = basename(sourcePath, sourceExtension).replaceAll(/[^a-z0-9_-]+/giu, "-").replaceAll(/^-|-$/gu, "") || "image";
    const roles = targets.get(source);
    if (!roles) continue;
    const roleTargets = [...roles].map((role) => roleWidths[role] || []).filter((widths) => widths.length);
    const widths = selectResponsiveWidths([
      Math.max(...roleTargets.map((widths) => widths[0])),
      Math.max(...roleTargets.map((widths) => widths[1])),
    ], {
      preferSmall: roles.has("avatar") || roles.has("thumbnail"),
      sourceWidth: imageWidth,
    });
    const candidates: ResponsiveImageCandidate[] = [];
    for (const width of widths) {
      const fileName = `${stem}-${digest}-w${width}${extension}`;
      const outputPath = join(generatedDirectory, fileName);
      const cacheKey = responsiveImageCacheEntryKey({ source, sourceHash, width, extension, fileName });
      const cached = cache.entries.get(cacheKey);
      const usableCache = cached && responsiveImageCacheEntryMatches({
        entry: cached,
        source,
        sourceHash,
        sourceBytes: sourceBuffer.byteLength,
        width,
        extension,
        fileName,
      }) ? cached : null;
      let outputInfo = await lstat(outputPath).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (outputInfo?.isSymbolicLink() || (outputInfo && !outputInfo.isFile())) {
        throw new Error(`响应式图片候选必须是普通文件：${relative(projectRoot, outputPath)}`);
      }
      if (!outputInfo && usableCache?.outcome === "rejected") {
        if (!check) cacheEntries.set(cacheKey, usableCache);
        continue;
      }
      let outputWasFreshlyRendered = false;
      if (!outputInfo) {
        if (check) {
          if (usableCache?.outcome === "accepted") {
            throw new Error(`缺少响应式图片候选：${relative(projectRoot, outputPath)}`);
          }
          const outputBuffer = await renderResponsiveVariantBuffer(sourceBuffer, outputPath, width, sharp);
          if (!shouldKeepResponsiveVariant(sourceBuffer.byteLength, outputBuffer.byteLength)) continue;
          throw new Error(`缺少响应式图片候选：${relative(projectRoot, outputPath)}`);
        }
        const temporaryPath = join(generatedDirectory, `.${fileName}.${process.pid}.${randomUUID()}.tmp${extension}`);
        try {
          await renderResponsiveVariant(sourceBuffer, temporaryPath, width, sharp);
          await rename(temporaryPath, outputPath);
        } catch (error) {
          await unlink(temporaryPath).catch(() => {});
          throw error;
        }
        outputInfo = await lstat(outputPath);
        outputWasFreshlyRendered = true;
      }
      let cachedOutputValid = false;
      if (usableCache?.outcome === "accepted" && !outputWasFreshlyRendered) {
        const outputHash = outputInfo.size === usableCache.variantBytes
          ? await sha256File(outputPath).catch(() => "")
          : "";
        cachedOutputValid = outputInfo.size === usableCache.variantBytes && outputHash === usableCache.variantHash;
        if (!cachedOutputValid) {
          if (check) throw new Error(`响应式图片候选已损坏：${relative(projectRoot, outputPath)}`);
          const temporaryPath = join(generatedDirectory, `.${fileName}.${process.pid}.${randomUUID()}.tmp${extension}`);
          try {
            await renderResponsiveVariant(sourceBuffer, temporaryPath, width, sharp);
            await rename(temporaryPath, outputPath);
          } catch (error) {
            await unlink(temporaryPath).catch(() => {});
            throw error;
          }
          outputInfo = await lstat(outputPath);
          outputWasFreshlyRendered = true;
        }
      }
      if (outputInfo && !outputWasFreshlyRendered && usableCache?.outcome !== "accepted") {
        if (check) {
          const expectedOutput = await renderResponsiveVariantBuffer(sourceBuffer, outputPath, width, sharp);
          if (!shouldKeepResponsiveVariant(sourceBuffer.byteLength, expectedOutput.byteLength)) continue;
          const actualOutput = await readFile(outputPath);
          if (!actualOutput.equals(expectedOutput)) {
            throw new Error(`响应式图片候选已损坏：${relative(projectRoot, outputPath)}`);
          }
        } else {
          const temporaryPath = join(generatedDirectory, `.${fileName}.${process.pid}.${randomUUID()}.tmp${extension}`);
          try {
            await renderResponsiveVariant(sourceBuffer, temporaryPath, width, sharp);
            await rename(temporaryPath, outputPath);
          } catch (error) {
            await unlink(temporaryPath).catch(() => {});
            throw error;
          }
          outputInfo = await lstat(outputPath);
        }
      }
      const outputBytes = outputInfo.size;
      if (!shouldKeepResponsiveVariant(sourceBuffer.byteLength, outputBytes)) {
        if (!check) await unlink(outputPath);
        if (!check) {
          cacheEntries.set(cacheKey, makeResponsiveImageCacheEntry({
            source,
            sourceHash,
            sourceBytes: sourceBuffer.byteLength,
            width,
            extension,
            fileName,
            outcome: "rejected",
            variantBytes: outputBytes,
          }));
        }
        continue;
      }
      expectedFiles.add(fileName);
      candidates.push({ src: `/fonscape/generated-images/${fileName}`, width });
      variantCount += 1;
      if (!check) {
        cacheEntries.set(cacheKey, makeResponsiveImageCacheEntry({
          source,
          sourceHash,
          sourceBytes: sourceBuffer.byteLength,
          width,
          extension,
          fileName,
          outcome: "accepted",
          variantBytes: outputBytes,
          variantHash: cachedOutputValid && usableCache?.outcome === "accepted"
            ? usableCache.variantHash
            : await sha256File(outputPath),
        }));
      }
    }
    if ((candidates.at(-1)?.width || 0) < imageWidth) {
      candidates.push({ src: source, width: imageWidth });
    }
    entries[source] = {
      width: imageWidth,
      height: imageHeight,
      candidates,
      ...(criticalSources.has(source) ? { lqip: await renderInlineLqip(sourceBuffer, sharp) } : {}),
    };
  }

  const staleFiles = await readdir(generatedDirectory).catch(() => []);
  const staleNames = staleFiles.filter((name) => !expectedFiles.has(name));
  if (check && staleNames.length > 0) throw new Error(`响应式图片生成目录包含 ${staleNames.length} 个过期文件。`);
  await Promise.all(staleNames.map(async (name) => {
    const path = join(generatedDirectory, name);
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`响应式图片生成目录包含异常条目：${relative(projectRoot, path)}`);
    await unlink(path);
  }));
  const criticalEntries = Object.fromEntries(Object.entries(entries).filter(([source]) => criticalSources.has(source)));
  const rendered = renderManifest(criticalEntries);
  if (check) {
    const [current, fullManifestMatches] = await Promise.all([
      readFile(outputManifestPath, "utf8").catch(() => ""),
      writeBuildManifest(entries, { check: true, manifestDirectory }),
    ]);
    if (current !== rendered || !fullManifestMatches) throw new Error("响应式图片清单不存在或已过期；pnpm dev/build/test/check 会自动重建。");
    return { sourceCount: Object.keys(entries).length, variantCount };
  }
  await mkdir(manifestDirectory, { recursive: true });
  await Promise.all([writeFile(outputManifestPath, rendered), writeBuildManifest(entries, { manifestDirectory })]);
  await saveResponsiveImageCache({ cacheDirectory, encoderFingerprint, entries: cacheEntries });
  return { sourceCount: Object.keys(entries).length, variantCount };
}

export {
  chunkResponsiveEntries,
  extractLocalRasterSources,
  isLocalRasterSource,
  loadResponsiveImageCache,
  MAX_RESPONSIVE_CANDIDATES_PER_SOURCE,
  RESPONSIVE_IMAGE_CACHE_ROOT,
  RESPONSIVE_IMAGE_CACHE_VERSION,
  responsiveImageChunkMap,
  responsiveVariantExtension,
  safeLocalSourcePath,
  saveResponsiveImageCache,
  selectResponsiveWidths,
  shouldKeepResponsiveVariant,
  sourceAssetPath,
};
export type {
  ResponsiveImageCache,
  ResponsiveImageCacheEntry,
  ResponsiveImageCacheManifest,
  ResponsiveImageRole,
  ResponsiveImageTargets,
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await generateResponsiveImages({
    check: process.argv.includes("--check"),
    manifestOnly: process.argv.includes("--manifest-only"),
  });
  if (!process.argv.includes("--check") && !process.argv.includes("--manifest-only")) {
    console.log(`响应式图片已生成：${result.sourceCount} 张原图，${result.variantCount} 个衍生尺寸。`);
  }
}
