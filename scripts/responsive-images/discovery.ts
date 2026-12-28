import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PostMetadata } from "../../src/types.ts";
import { parseMarkdownSource, parseMusicReviewMetadata, parsePostMetadata } from "../../src/content/frontmatter.ts";
import { getHomeContent, HOME_FEATURED_CHUNK_SIZE } from "../../src/pages/homeContent.ts";
import { siteConfig } from "../../src/siteConfig.ts";

export type SupportedImageExtension = ".avif" | ".jpeg" | ".jpg" | ".png" | ".webp";
export type ResponsiveImageRole = "avatar" | "card" | "detail" | "hero" | "thumbnail";

export interface ResponsiveImageTargets {
  criticalSources: Set<string>;
  targets: Map<string, Set<ResponsiveImageRole>>;
}

export const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const publicRoot = join(projectRoot, "public");
export const MAX_RESPONSIVE_CANDIDATES_PER_SOURCE = 2;
export const supportedExtensions: ReadonlySet<string> = new Set([".avif", ".jpeg", ".jpg", ".png", ".webp"]);
export const roleWidths: Record<ResponsiveImageRole, readonly [small: number, large: number]> = {
  avatar: [128, 384],
  card: [640, 1280],
  detail: [640, 1600],
  hero: [960, 1600],
  thumbnail: [128, 384],
};

export function hasErrorCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === code;
}

export function isSupportedImageExtension(value: unknown): value is SupportedImageExtension {
  return typeof value === "string" && supportedExtensions.has(value);
}

async function sourceFiles(path: string): Promise<string[]> {
  const info = await stat(path).catch((error) => {
    if (hasErrorCode(error, "ENOENT")) return null;
    throw error;
  });
  if (!info) return [];
  if (info.isFile()) return [path];
  if (!info.isDirectory()) return [];
  const entries = await readdir(path, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith(".")) continue;
    const child = join(path, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`图片引用扫描目录不能包含符号链接：${relative(projectRoot, child)}`);
    if (entry.isDirectory()) files.push(...await sourceFiles(child));
    else if (entry.isFile() && [".js", ".json", ".md"].includes(extname(entry.name).toLowerCase())) files.push(child);
  }
  return files;
}

export function isLocalRasterSource(value: unknown): value is string {
  return typeof value === "string"
    && /^\/(?:assets|fonscape)\/[^?#]+\.(?:avif|jpe?g|png|webp)(?:[?#].*)?$/iu.test(value);
}

export function responsiveVariantExtension(sourcePath: string): ".webp" | null {
  return isSupportedImageExtension(extname(sourcePath).toLowerCase()) ? ".webp" : null;
}

function addTarget(targets: Map<string, Set<ResponsiveImageRole>>, source: unknown, role: ResponsiveImageRole): void {
  if (!isLocalRasterSource(source)) return;
  const roles = targets.get(source) ?? new Set<ResponsiveImageRole>();
  roles.add(role);
  targets.set(source, roles);
}

export function selectResponsiveWidths(
  widths: readonly number[],
  { preferSmall = false, limit = MAX_RESPONSIVE_CANDIDATES_PER_SOURCE, sourceWidth = Infinity }: {
    preferSmall?: boolean;
    limit?: number;
    sourceWidth?: number;
  } = {},
): number[] {
  const available = [...new Set(widths
    .filter(Number.isFinite)
    .map((width) => Math.min(width, sourceWidth)))]
    .filter((width) => width > 0)
    .sort((left, right) => left - right);
  if (available.length <= limit) return available;
  const firstWidth = available.at(0);
  const lastWidth = available.at(-1);
  if (firstWidth === undefined || lastWidth === undefined) return available;
  const selected = new Set([firstWidth, lastWidth]);
  const priorities = preferSmall
    ? [384, 640, 960, 256, 1280, 768, 1600, 128]
    : [640, 960, 1280, 768, 384, 1600, 256, 128];
  for (const width of priorities) {
    if (selected.size >= limit) break;
    if (available.includes(width)) selected.add(width);
  }
  for (const width of available) {
    if (selected.size >= limit) break;
    selected.add(width);
  }
  return [...selected].sort((left, right) => left - right);
}

function stripMarkdownCode(markdown: string): string {
  const lines = String(markdown || "").split(/\r?\n/u);
  let fence: { marker: string; length: number } | null = null;
  return lines.map((line) => {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/u)?.[1];
    if (fence) {
      if (marker && marker[0] === fence.marker && marker.length >= fence.length) fence = null;
      return "";
    }
    if (marker) {
      fence = { marker: marker[0], length: marker.length };
      return "";
    }
    if (/^(?: {4}|\t)/u.test(line)) return "";
    return line.replace(/`+[^`\r\n]*`+/gu, "");
  }).join("\n");
}

/**
 * Find local raster sources that ReactMarkdown can render from a Markdown
 * body. Code blocks and inline code are ignored so examples do not create
 * build artifacts. The returned order follows the source and is deduplicated.
 */
export function extractLocalRasterSources(markdown: string): string[] {
  const body = stripMarkdownCode(markdown);
  const sources = new Set<string>();
  const references = new Map<string, string>();
  for (const match of body.matchAll(/^\s{0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))/gmu)) {
    const target = match[2] ?? match[3];
    if (target !== undefined) references.set(match[1].trim().toLowerCase(), target);
  }
  const add = (source: string | undefined): void => {
    const value = source?.trim();
    if (isLocalRasterSource(value)) sources.add(value);
  };
  for (const match of body.matchAll(/!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))/gu)) add(match[1] || match[2]);
  for (const match of body.matchAll(/!\[([^\]]*)\]\[([^\]]*)\]/gu)) {
    const reference = (match[2].trim() || match[1].trim()).toLowerCase();
    add(references.get(reference));
  }
  for (const match of body.matchAll(/!\[([^\]]+)\](?!\s*(?:\(|\[))/gu)) {
    add(references.get(match[1].trim().toLowerCase()));
  }
  return [...sources];
}

function addMarkdownTargets(targets: Map<string, Set<ResponsiveImageRole>>, markdown: string): void {
  for (const source of extractLocalRasterSources(markdown)) addTarget(targets, source, "detail");
}

export async function referencedLocalImages(): Promise<ResponsiveImageTargets> {
  const targets = new Map<string, Set<ResponsiveImageRole>>();
  const criticalSources = new Set<string>();
  const addCriticalTarget = (source: unknown, role: ResponsiveImageRole): void => {
    addTarget(targets, source, role);
    if (isLocalRasterSource(source)) criticalSources.add(source);
  };
  addCriticalTarget(siteConfig.author?.avatar, "avatar");
  addCriticalTarget(siteConfig.author?.avatarSmall, "avatar");
  for (const hero of Object.values(siteConfig.heroes || {})) {
    addCriticalTarget(hero?.image, "hero");
    addCriticalTarget(hero?.mobileImage, "hero");
    addCriticalTarget(hero?.glassImage, "hero");
  }

  const contentRoot = join(projectRoot, "src", "content");
  const files = (await sourceFiles(contentRoot)).filter((path) => extname(path).toLowerCase() === ".md");
  const posts: PostMetadata[] = [];
  for (const path of files) {
    const source = await readFile(path, "utf8");
    const sourcePath = relative(projectRoot, path).replaceAll("\\", "/");
    if (sourcePath.startsWith("src/content/posts/")) {
      const post = parsePostMetadata(sourcePath, source);
      const { content } = parseMarkdownSource(sourcePath, source);
      posts.push(post);
      addTarget(targets, post.image, "card");
      if (post.coverMode !== "none") addTarget(targets, post.image, "detail");
      if (post.music && "cover" in post.music) addTarget(targets, post.music.cover, "thumbnail");
      for (const track of Array.isArray(post.musicBlocks) ? post.musicBlocks : []) {
        if (track && "cover" in track) addTarget(targets, track.cover, "thumbnail");
      }
      addMarkdownTargets(targets, content);
    } else if (sourcePath.startsWith("src/content/music/")) {
      const entry = parseMusicReviewMetadata(sourcePath, source);
      addTarget(targets, entry.image, "card");
      addTarget(targets, entry.image, "detail");
      addMarkdownTargets(targets, parseMarkdownSource(sourcePath, source).content);
    }
  }
  const { featuredPosts, recentPosts } = getHomeContent(posts, [], {});
  for (const post of new Set([...featuredPosts.slice(0, HOME_FEATURED_CHUNK_SIZE), ...recentPosts])) {
    const source = post.image;
    if (isLocalRasterSource(source)) criticalSources.add(source);
  }
  return { criticalSources, targets };
}

export function sourceAssetPath(source: string): string {
  const pathname = decodeURIComponent(source.split(/[?#]/u)[0]);
  const path = resolve(publicRoot, pathname.slice(1));
  const relativePath = relative(publicRoot, path);
  if (relativePath === ".." || relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) throw new Error(`图片路径越出 public 目录：${source}`);
  return path;
}

export async function safeLocalSourcePath(source: string): Promise<string> {
  const sourcePath = sourceAssetPath(source);
  const pathParts = relative(publicRoot, sourcePath).split(/[\\/]/u);
  let currentPath = publicRoot;
  for (const part of pathParts) {
    currentPath = join(currentPath, part);
    const info = await lstat(currentPath).catch((error) => {
      if (hasErrorCode(error, "ENOENT")) throw new Error(`找不到本地图片：${source}`);
      throw error;
    });
    if (info.isSymbolicLink()) throw new Error(`本地图片路径不能包含符号链接：${source}`);
  }
  const [resolvedPublicRoot, resolvedSourcePath] = await Promise.all([realpath(publicRoot), realpath(sourcePath)]);
  const relativePath = relative(resolvedPublicRoot, resolvedSourcePath);
  if (relativePath === ".." || relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
    throw new Error(`图片真实路径越出 public 目录：${source}`);
  }
  return sourcePath;
}
