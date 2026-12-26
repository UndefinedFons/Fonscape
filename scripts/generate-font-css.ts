import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { MusicReviewMetadata, MusicSection, PoemMetadata, PostMetadata } from "../src/types.ts";
import {
  parseMusicReviewMetadata,
  parsePoemMetadata,
  parsePostMetadata,
} from "../src/content/frontmatter.ts";
import { getHomeContent } from "../src/pages/homeContent.ts";
import { authorProfile, navItems, siteConfig } from "../src/siteConfig.ts";
import { getSectionAvailability } from "../src/sectionAvailability.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const catalogPath = join(root, "scripts", "vendor", "google-fonts.css");
const outputDirectory = join(root, "public", "fonscape");
const criticalOutputPath = join(outputDirectory, "google-fonts.css");
const fullOutputPath = join(outputDirectory, "google-fonts-full.css");
const scannedExtensions = new Set([".html", ".js", ".jsx", ".ts", ".tsx", ".json", ".md"]);

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith(".") || ["dist", "node_modules"].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`字体子集扫描不接受符号链接：${relative(root, path)}`);
    if (entry.isDirectory()) files.push(...await sourceFiles(path));
    else if (entry.isFile() && scannedExtensions.has(extname(entry.name))) files.push(path);
  }
  return files;
}

function codePoints(value: string): Set<number | undefined> {
  return new Set([...value].map((character) => character.codePointAt(0)));
}

async function criticalContentSources(files: string[]): Promise<{ noto: string; zen: string }> {
  const sections = getSectionAvailability(siteConfig);
  const posts: PostMetadata[] = [];
  const poems: PoemMetadata[] = [];
  const music: MusicReviewMetadata[] = [];
  for (const path of files.filter((file) => extname(file) === ".md")) {
    const source = await readFile(path, "utf8");
    const sourcePath = relative(root, path).replaceAll("\\", "/");
    if (sourcePath.startsWith("src/content/posts/")) posts.push(parsePostMetadata(sourcePath, source));
    else if (sections.poems && sourcePath.startsWith("src/content/poems/")) poems.push(parsePoemMetadata(sourcePath, source));
    else if (sections.music && sourcePath.startsWith("src/content/music/")) music.push(parseMusicReviewMetadata(sourcePath, source));
  }
  const resolvedMusic: MusicReviewMetadata[] = sections.music
    ? await readFile(join(root, "public/fonscape/content/pages/music/0.json"), "utf8").then(JSON.parse).catch((error) => {
      if (error.code === "ENOENT") return music;
      throw error;
    })
    : [];
  const musicReviews = Object.fromEntries((["songs", "albums", "playlists"] as const).map((section: MusicSection) => [
    section,
    resolvedMusic.filter((entry) => entry.section === section),
  ]));
  const { featuredPosts, recentPosts, latestPoems, latestMusic } = getHomeContent(posts, poems, musicReviews);
  const homePosts = [...new Set([...featuredPosts, ...recentPosts])];
  return {
    noto: [
      ...homePosts.flatMap(({ title, category, excerpt, firstParagraph }) => [title, category, excerpt || "", firstParagraph || ""]),
      ...(sections.poems ? latestPoems.flatMap(({ title, previewLines }) => [title, ...previewLines.slice(0, 2)]) : []),
      ...(sections.music ? latestMusic.flatMap(({ sourceTitle, sourceMeta }) => [sourceTitle, sourceMeta || ""]) : []),
    ].join(""),
    zen: [
      ...homePosts.map(({ title }) => title),
      ...(sections.poems ? latestPoems.map(({ title }) => title) : []),
      ...(sections.music ? latestMusic.map(({ sourceTitle }) => sourceTitle) : []),
    ].join(""),
  };
}

function rangeContainsCodePoint(range: string, points: Set<number | undefined>): boolean {
  const normalized = range.trim().replace(/^U\+/iu, "");
  let lower: number;
  let upper: number;
  if (normalized.includes("?")) {
    lower = Number.parseInt(normalized.replaceAll("?", "0"), 16);
    upper = Number.parseInt(normalized.replaceAll("?", "F"), 16);
  } else {
    const [start, end = start] = normalized.split("-");
    lower = Number.parseInt(start, 16);
    upper = Number.parseInt(end, 16);
  }
  for (const point of points) {
    if (point !== undefined && point >= lower && point <= upper) return true;
  }
  return false;
}

function blockMatches(block: string, points: Set<number | undefined>): boolean {
  const ranges = block.match(/unicode-range:\s*([^;]+);/iu)?.[1];
  return !ranges || ranges.split(",").some((range) => rangeContainsCodePoint(range, points));
}

interface ParsedFontFace {
  family: string;
  style: string;
  weight: string;
  display: string;
  src: string;
  unicodeRange: string;
}

function parseFontFace(block: string): ParsedFontFace | null {
  const family = block.match(/font-family:\s*([^;]+);/iu)?.[1]?.trim();
  const style = block.match(/font-style:\s*([^;]+);/iu)?.[1]?.trim() || "normal";
  const weight = block.match(/font-weight:\s*([^;]+);/iu)?.[1]?.trim();
  const display = block.match(/font-display:\s*([^;]+);/iu)?.[1]?.trim() || "swap";
  const src = block.match(/src:\s*([^;]+);/iu)?.[1]?.trim();
  const unicodeRange = block.match(/unicode-range:\s*([^;]+);/iu)?.[1]?.trim() || "";
  if (!family || !weight || !src) return null;
  return { family, style, weight, display, src, unicodeRange };
}

function formatMinifiedFontFace(face: ParsedFontFace): string {
  return `@font-face{font-family:${face.family};font-style:${face.style};font-weight:${face.weight};font-display:${face.display};src:${face.src};${face.unicodeRange ? `unicode-range:${face.unicodeRange};` : ""}}`;
}

export function coalesceVariableFontBlocks(blocks: readonly string[]): string[] {
  const groups = new Map<string, { face: ParsedFontFace; weights: number[] }>();
  const output: string[] = [];
  for (const block of blocks) {
    const face = parseFontFace(block);
    if (!face || !/^\d+$/u.test(face.weight)) {
      output.push(block);
      continue;
    }
    const key = [face.family, face.style, face.display, face.src, face.unicodeRange].join("\0");
    const numericWeight = Number.parseInt(face.weight, 10);
    const existing = groups.get(key);
    if (existing) {
      if (!existing.weights.includes(numericWeight)) existing.weights.push(numericWeight);
    } else {
      groups.set(key, { face, weights: [numericWeight] });
    }
  }
  for (const group of groups.values()) {
    const sorted = [...group.weights].sort((left, right) => left - right);
    const weight = sorted.length > 1 ? `${sorted[0]} ${sorted.at(-1)}` : String(sorted[0]);
    output.push(formatMinifiedFontFace({ ...group.face, weight }));
  }
  return output;
}

const HOME_ZEN_UI_TEXT = "近期文章三行风与梦耳边正在发生暂无置顶文章暂无文章暂无小诗暂无音乐ARTICLE0123456789";
const HOME_NOTO_UI_TEXT = "置顶阅读阅读全文置顶文章字文章小诗音乐浏览文章走进诗页走进音乐ABOUT ME LATEST ARTICLES SMALL POEMS MUSIC ROOM 本站已运行天小时分秒由驱动©·/-";

async function renderFontStylesheets(): Promise<{ critical: string; full: string }> {
  const [catalog, srcFiles] = await Promise.all([
    readFile(catalogPath, "utf8"),
    sourceFiles(join(root, "src")),
  ]);
  const contentSources = await criticalContentSources(srcFiles);
  const zenSource = [
    siteConfig.home?.eyebrow || "",
    siteConfig.home?.title || "",
    siteConfig.home?.description || "",
    authorProfile.name || "",
    HOME_ZEN_UI_TEXT,
    contentSources.zen,
  ].join("");
  const notoSource = [
    siteConfig.title || "",
    zenSource,
    navItems.map(([, label]) => label).join(""),
    authorProfile.tagline || "",
    authorProfile.introduction || "",
    siteConfig.footer?.owner || "",
    siteConfig.footer?.themeName || "",
    HOME_NOTO_UI_TEXT,
    contentSources.noto,
  ].join("");
  const notoPoints = codePoints(notoSource);
  const zenPoints = codePoints(zenSource);
  const blocks = [...catalog.matchAll(/@font-face\s*\{[\s\S]*?\}/gu)].map((match) => match[0]);
  if (!blocks.length) throw new Error("字体目录中没有 @font-face 声明。");
  const criticalBlocks = blocks.filter((block) => {
    if (block.includes("font-family: 'Noto Sans SC'")) return blockMatches(block, notoPoints);
    if (block.includes("font-family: 'Zen Maru Gothic'") && block.includes("font-weight: 700;")) return blockMatches(block, zenPoints);
    return false;
  });
  const coalescedCritical = coalesceVariableFontBlocks(criticalBlocks);
  const coalescedFull = coalesceVariableFontBlocks(blocks);
  if (!coalescedCritical.some((block) => block.includes("Noto Sans SC"))) {
    throw new Error("字体目录未覆盖站点使用的 Noto Sans SC 字符。");
  }
  if (!coalescedCritical.some((block) => block.includes("Zen Maru Gothic"))) {
    throw new Error("字体目录未覆盖首页使用的 Zen Maru Gothic 字符。");
  }
  return {
    critical: `${coalescedCritical.join("\n")}\n`,
    full: `${coalescedFull.join("\n")}\n`,
  };
}

export async function generateFontStylesheets({ check = false }: { check?: boolean } = {}): Promise<void> {
  const rendered = await renderFontStylesheets();
  if (check) {
    const [critical, full] = await Promise.all([
      readFile(criticalOutputPath, "utf8").catch(() => ""),
      readFile(fullOutputPath, "utf8").catch(() => ""),
    ]);
    if (critical !== rendered.critical || full !== rendered.full) {
      throw new Error("本地字体样式不存在或已过期；pnpm dev/build/test/check 会自动重建。");
    }
    return;
  }
  const directoryState = await lstat(outputDirectory).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (directoryState?.isSymbolicLink()) throw new Error("字体输出目录不能是符号链接：public/fonscape");
  await mkdir(outputDirectory, { recursive: true });
  await Promise.all([
    writeFile(criticalOutputPath, rendered.critical),
    writeFile(fullOutputPath, rendered.full),
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await generateFontStylesheets({ check: process.argv.includes("--check") });
}
