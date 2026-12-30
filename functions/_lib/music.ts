import Meting from "@meting/core";
import { ApiError, json } from "./community.ts";
import { isMetingLibraryTarget, isMetingSongTarget } from "../_generated/content-targets.js";
import {
  attachBudget,
  BoundedMeting,
  createResolutionBudget,
  isProviderLibraryId,
  isProviderTrackId,
  LIBRARY_REQUEST_TIMEOUT_MS,
  libraryKey,
  parseMetingJson,
  providerCall,
  readCache,
  remainingBudgetMs,
  resolveMetingLibrary,
  resolveMetingLibraryMetadata,
  writeCache,
} from "./music/library.ts";
import type {
  CachedValue,
  MetingLibraryClient,
  MusicLibraryMetadata,
  ResolutionBudget,
  ResolvedMetingLibrary,
} from "./music/library.ts";

import type { RequestContext } from "../types.ts";
import type { MusicLibraryTarget } from "../../src/musicTypes.ts";

const PLAYLIST_FRESH_TTL_MS = 60 * 1000;
const LIBRARY_FRESH_TTL_MS = 5 * 60 * 1000;
const STALE_LIBRARY_MAX_AGE_MS = 30 * 60 * 1000;
const LYRIC_CACHE_TTL_MS = 30 * 60 * 1000;
const SONG_RESOLUTION_BUDGET_MS = 8000;
const SONG_ATTEMPT_TIMEOUT_MS = 3500;
const AUDIO_RESOLUTION_BUDGET_MS = 10_000;
const AUDIO_ATTEMPT_TIMEOUT_MS = 3500;
const LYRICS_RESOLUTION_BUDGET_MS = 12_000;
const LYRICS_ATTEMPT_TIMEOUT_MS = 4000;
const AUDIO_CACHE_CONTROL = "private, no-store";
const METADATA_CACHE_CONTROL = "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400";
const MAX_LIBRARY_CACHE_ENTRIES = 48;
const MAX_LYRIC_CACHE_ENTRIES = 256;
const MAX_IN_FLIGHT_LIBRARIES = 24;
const MAX_IN_FLIGHT_METADATA = 8;
const LIBRARY_RESERVATION_TTL_MS = 20_000;
const METADATA_RESERVATION_TTL_MS = 10_000;

type MetingSource = "netease" | "tencent";
type MetingTarget = { source: MetingSource; id: string };
type MetingSong = { url_id?: string | number; name?: string; pic_id?: string | number; artist?: string | string[] };
type MetingAudio = { url?: unknown } | null;
type ResolvedMetingSong = { source: MetingSource; id: string; title: string; artist: string; cover: string; src: string };
type MusicApiDependencies = {
  MetingClient?: typeof Meting;
  isLibraryTarget?: typeof isMetingLibraryTarget;
  fetchImpl?: typeof fetch;
};
type SwrCachedValue<T> = {
  revision: number;
  freshUntil: number;
  staleUntil: number;
  carriedExpiresAt?: number;
  value: T;
};

const libraryCache = new Map<string, SwrCachedValue<ResolvedMetingLibrary>>();
const libraryMetadataCache = new Map<string, SwrCachedValue<MusicLibraryMetadata>>();
const lyricCache = new Map<string, CachedValue<{ lyric: string; translation: string }>>();
const inFlightLibraryDeadlines = new Map<symbol, number>();
const inFlightMetadataDeadlines = new Map<symbol, number>();
let cacheRevision = 0;

function acquireSlot(slots: Map<symbol, number>, limit: number, ttlMs: number): symbol | null {
  const now = Date.now();
  for (const [token, expiresAt] of slots) {
    if (expiresAt <= now) slots.delete(token);
  }
  if (slots.size >= limit) return null;
  const token = Symbol("inflight");
  slots.set(token, now + ttlMs);
  return token;
}

function readSwrCache<T>(
  cache: Map<string, SwrCachedValue<T>>,
  key: string,
): { value: T; fresh: boolean; remainingSec: number; carriedExpiresAt?: number } | null {
  const entry = cache.get(key);
  if (!entry) return null;
  const now = Date.now();
  if (entry.staleUntil <= now) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, entry);
  const remainingSec = Math.max(0, Math.floor((entry.freshUntil - now) / 1000));
  return {
    value: entry.value,
    fresh: entry.freshUntil > now,
    remainingSec,
    ...(entry.carriedExpiresAt !== undefined ? { carriedExpiresAt: entry.carriedExpiresAt } : {}),
  };
}

function writeSwrCache<T>(
  cache: Map<string, SwrCachedValue<T>>,
  key: string,
  value: T,
  revision: number,
  freshTtlMs: number,
  staleTtlMs: number,
  limit: number,
  carriedExpiresAt?: number,
  capAtCarried = false,
): number {
  const existing = cache.get(key);
  if (existing && existing.revision > revision) {
    return Math.max(0, Math.floor((existing.freshUntil - Date.now()) / 1000));
  }
  const now = Date.now();
  const rawFreshUntil = now + freshTtlMs;
  const rawStaleUntil = now + staleTtlMs;
  const cap = capAtCarried && carriedExpiresAt !== undefined ? carriedExpiresAt : Infinity;
  const freshUntil = Math.min(rawFreshUntil, cap);
  const staleUntil = Math.min(rawStaleUntil, cap);
  cache.delete(key);
  cache.set(key, {
    revision,
    freshUntil,
    staleUntil,
    ...(carriedExpiresAt !== undefined ? { carriedExpiresAt } : {}),
    value,
  });
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return Math.max(0, Math.floor((freshUntil - now) / 1000));
}

function mergeMetadataWithExpiry(
  existing: { value: MusicLibraryMetadata; carriedExpiresAt?: number } | null,
  incoming: MusicLibraryMetadata,
  now: number,
): { value: MusicLibraryMetadata; carriedExpiresAt?: number; usedCarried: boolean } {
  const hasExisting = existing !== null && (existing.carriedExpiresAt === undefined || existing.carriedExpiresAt > now);
  if (!hasExisting) {
    const complete = Boolean(incoming.sourceMeta && incoming.image);
    return {
      value: incoming,
      ...(complete ? { carriedExpiresAt: now + STALE_LIBRARY_MAX_AGE_MS } : {}),
      usedCarried: false,
    };
  }
  const usedCarriedMeta = !incoming.sourceMeta && Boolean(existing.value.sourceMeta);
  const usedCarriedImage = !incoming.image && Boolean(existing.value.image);
  const merged: MusicLibraryMetadata = {
    sourceTitle: incoming.sourceTitle || existing.value.sourceTitle,
    sourceMeta: incoming.sourceMeta || existing.value.sourceMeta,
    image: incoming.image || existing.value.image,
  };
  if (usedCarriedMeta || usedCarriedImage) {
    return {
      value: merged,
      carriedExpiresAt: existing.carriedExpiresAt ?? now + STALE_LIBRARY_MAX_AGE_MS,
      usedCarried: true,
    };
  }
  return {
    value: merged,
    carriedExpiresAt: now + STALE_LIBRARY_MAX_AGE_MS,
    usedCarried: false,
  };
}

function libraryFreshTtl(target: MusicLibraryTarget): number {
  return target.type === "playlist" ? PLAYLIST_FRESH_TTL_MS : LIBRARY_FRESH_TTL_MS;
}

function libraryCacheControl(target: MusicLibraryTarget, stale: boolean, remainingSec: number): string {
  if (stale || remainingSec <= 0) return "no-store";
  if (target.type === "playlist") {
    return `public, max-age=0, s-maxage=${remainingSec}, must-revalidate`;
  }
  const maxAge = Math.min(300, remainingSec);
  return `public, max-age=${maxAge}, s-maxage=${remainingSec}, stale-while-revalidate=86400`;
}

function configuredTarget(url: URL): MetingTarget {
  const source = url.searchParams.get("source");
  const id = url.searchParams.get("id") || "";
  const exactParameters = url.searchParams.size === 2
    && url.searchParams.getAll("source").length === 1
    && url.searchParams.getAll("id").length === 1;
  const validId = source === "netease" ? /^\d{1,20}$/u.test(id) : /^[A-Za-z0-9]{8,32}$/u.test(id);
  if (!exactParameters || !validId || (source !== "netease" && source !== "tencent")) {
    throw new ApiError(400, "音乐来源参数无效。", "invalid_music_source");
  }
  const targetSource = source as MetingSource;
  if (!isMetingSongTarget(targetSource, id)) {
    throw new ApiError(404, "没有找到这首文章配乐。", "music_not_configured");
  }
  return { source: targetSource, id };
}

const boundedFetch: typeof fetch = async (input, init) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIBRARY_REQUEST_TIMEOUT_MS);
  const parent = init?.signal;
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (parent) parent.removeEventListener("abort", onAbort);
  }
};

function safeCoverUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) return "";
  try {
    const cover = new URL(value);
    if ((cover.protocol !== "https:" && cover.protocol !== "http:") || cover.username || cover.password) return "";
    if (cover.protocol === "http:") cover.protocol = "https:";
    return cover.href;
  } catch {
    return "";
  }
}

export async function resolveMetingSong(target: MetingTarget, MetingClient: typeof Meting = BoundedMeting): Promise<ResolvedMetingSong> {
  const budget = createResolutionBudget(SONG_RESOLUTION_BUDGET_MS, SONG_ATTEMPT_TIMEOUT_MS);
  try {
    const client = new MetingClient(target.source).format(true);
    attachBudget(client, budget);
    const songs = parseMetingJson(await providerCall(() => client.song(target.id), remainingBudgetMs(budget)));
    const song = Array.isArray(songs) ? songs[0] as MetingSong | undefined : null;
    if (!song?.url_id || !song?.name) {
      throw new ApiError(404, "没有找到这首歌。", "music_not_found");
    }
    const picture = remainingBudgetMs(budget) > 0
      ? parseMetingJson(await providerCall(() => client.pic(song.pic_id as string, 300), remainingBudgetMs(budget))) as { url?: unknown } | null
      : null;
    return {
      source: target.source,
      id: String(song.url_id),
      title: String(song.name),
      artist: Array.isArray(song.artist) ? song.artist.map(String).filter(Boolean).join(" / ") : String(song.artist || ""),
      cover: safeCoverUrl(picture?.url),
      src: `/api/music/audio?source=${encodeURIComponent(target.source)}&id=${encodeURIComponent(String(song.url_id))}`,
    };
  } catch (error) {
    budget.abort();
    throw error;
  }
}

async function resolveNeteaseOuterAudioUrl(
  id: string,
  fetchImpl: typeof fetch,
  budget: ResolutionBudget,
): Promise<string> {
  const endpoint = new URL("https://music.163.com/song/media/outer/url");
  endpoint.searchParams.set("id", `${id}.mp3`);
  const remaining = remainingBudgetMs(budget);
  if (remaining <= 0) return endpoint.href;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(budget.attemptTimeoutMs, remaining));
  const onParentAbort = () => controller.abort(budget.signal.reason);
  if (budget.signal.aborted) controller.abort(budget.signal.reason);
  else budget.signal.addEventListener("abort", onParentAbort, { once: true });
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      redirect: "manual",
      headers: {
        Accept: "audio/mpeg,*/*;q=0.8",
        Referer: "https://music.163.com/",
        "User-Agent": "Mozilla/5.0 (compatible; Fonscape/1.0)",
      },
      signal: controller.signal,
    });
  } catch {
    return endpoint.href;
  } finally {
    clearTimeout(timer);
    budget.signal.removeEventListener("abort", onParentAbort);
  }
  const location = response.status >= 300 && response.status < 400
    ? response.headers.get("Location")
    : "";
  if (!location) return endpoint.href;
  try {
    const redirect = new URL(location, endpoint);
    if ((redirect.protocol !== "https:" && redirect.protocol !== "http:") || redirect.username || redirect.password) {
      return endpoint.href;
    }
    return redirect.pathname === "/404" ? endpoint.href : redirect.href;
  } catch {
    return endpoint.href;
  }
}

export async function resolveMetingAudioUrl(
  source: MetingSource,
  id: string,
  MetingClient: typeof Meting = BoundedMeting,
  fetchImpl: typeof fetch = boundedFetch,
): Promise<string> {
  const budget = createResolutionBudget(AUDIO_RESOLUTION_BUDGET_MS, AUDIO_ATTEMPT_TIMEOUT_MS);
  try {
    const client = new MetingClient(source).format(true);
    attachBudget(client, budget);
    let audio: MetingAudio;
    try {
      audio = parseMetingJson(await providerCall(() => client.url(id, 320), remainingBudgetMs(budget))) as MetingAudio;
    } catch (error) {
      if (source !== "netease") throw error;
      audio = null;
    }
    if ((!audio?.url || typeof audio.url !== "string") && source === "netease" && remainingBudgetMs(budget) > 0) {
      try {
        const fallbackClient = new MetingClient(source).format(true);
        attachBudget(fallbackClient, budget);
        audio = parseMetingJson(await providerCall(() => fallbackClient.url(id, 128), remainingBudgetMs(budget))) as MetingAudio;
      } catch {
        audio = null;
      }
    }
    if ((!audio?.url || typeof audio.url !== "string") && source === "netease") {
      audio = { url: await resolveNeteaseOuterAudioUrl(id, fetchImpl, budget) };
    }
    if (!audio?.url || typeof audio.url !== "string") {
      throw new ApiError(404, "这首歌当前无法播放。", "music_unavailable");
    }
    let audioUrl;
    try {
      audioUrl = new URL(audio.url);
    } catch {
      throw new ApiError(502, "音乐平台返回了无效播放地址。", "music_provider_invalid");
    }
    if ((audioUrl.protocol !== "http:" && audioUrl.protocol !== "https:") || audioUrl.username || audioUrl.password) {
      throw new ApiError(502, "音乐平台返回了无效播放地址。", "music_provider_invalid");
    }
    if (audioUrl.protocol === "http:") audioUrl.protocol = "https:";
    return audioUrl.href;
  } catch (error) {
    budget.abort();
    throw error;
  }
}

export async function musicMetadata(_context: RequestContext, url: URL): Promise<Response> {
  const target = configuredTarget(url);
  return json(await resolveMetingSong(target), 200, { "Cache-Control": METADATA_CACHE_CONTROL });
}

export async function musicAudio(_context: RequestContext, url: URL): Promise<Response> {
  const { source, id } = configuredTarget(url);
  return new Response(null, {
    status: 302,
    headers: {
      "Cache-Control": AUDIO_CACHE_CONTROL,
      Location: await resolveMetingAudioUrl(source, id),
    },
  });
}

function configuredLibraryTarget(
  url: URL,
  withTrack: boolean,
  isConfigured: typeof isMetingLibraryTarget,
): { target: MusicLibraryTarget; trackId?: string } {
  const source = url.searchParams.get("source") || "";
  const type = url.searchParams.get("type") || "";
  const id = url.searchParams.get("id") || "";
  const trackId = url.searchParams.get("track") || "";
  const expectedSize = withTrack ? 4 : 3;
  const exactParameters = url.searchParams.size === expectedSize
    && ["source", "type", "id", ...(withTrack ? ["track"] : [])].every((name) => url.searchParams.getAll(name).length === 1);
  if (!exactParameters
    || (source !== "netease" && source !== "tencent")
    || (type !== "song" && type !== "album" && type !== "playlist")
    || !isProviderLibraryId(source, type as MusicLibraryTarget["type"], id)
    || (withTrack && !isProviderTrackId(source, trackId))) {
    throw new ApiError(400, "音乐库来源参数无效。", "invalid_music_library");
  }
  const target: MusicLibraryTarget = { source, type, id };
  if (!isConfigured(target.source, target.type, target.id)) {
    throw new ApiError(404, "没有找到这项音乐库内容。", "music_library_not_configured");
  }
  return { target, ...(withTrack ? { trackId } : {}) };
}

async function configuredLibrary(
  target: MusicLibraryTarget,
  dependencies: MusicApiDependencies,
  externalBudget?: ResolutionBudget,
): Promise<{ value: ResolvedMetingLibrary; stale: boolean; remainingSec: number }> {
  const key = libraryKey(target);
  const cached = readSwrCache(libraryCache, key);
  if (cached?.fresh) return { value: cached.value, stale: false, remainingSec: cached.remainingSec };
  const slot = acquireSlot(inFlightLibraryDeadlines, MAX_IN_FLIGHT_LIBRARIES, LIBRARY_RESERVATION_TTL_MS);
  if (!slot) {
    const latest = readSwrCache(libraryCache, key);
    if (latest) return { value: latest.value, stale: true, remainingSec: 0 };
    throw new ApiError(503, "音乐库请求较多，请稍后重试。", "music_provider_busy");
  }
  const revision = ++cacheRevision;
  try {
    const value = await resolveMetingLibrary(target, dependencies.MetingClient || BoundedMeting, externalBudget);
    const freshTtl = libraryFreshTtl(target);
    const remainingSec = writeSwrCache(libraryCache, key, value, revision, freshTtl, STALE_LIBRARY_MAX_AGE_MS, MAX_LIBRARY_CACHE_ENTRIES);
    if (value.metadata) {
      const existingMeta = readSwrCache(libraryMetadataCache, key);
      const merged = mergeMetadataWithExpiry(existingMeta, value.metadata, Date.now());
      writeSwrCache(libraryMetadataCache, key, merged.value, revision, freshTtl, STALE_LIBRARY_MAX_AGE_MS, MAX_LIBRARY_CACHE_ENTRIES, merged.carriedExpiresAt, merged.usedCarried);
    }
    const current = readSwrCache(libraryCache, key);
    return current
      ? { value: current.value, stale: false, remainingSec: current.remainingSec }
      : { value, stale: false, remainingSec };
  } catch (error) {
    if (error instanceof ApiError && error.status === 502) {
      const latest = readSwrCache(libraryCache, key);
      if (latest) return { value: latest.value, stale: true, remainingSec: 0 };
    }
    throw error;
  } finally {
    inFlightLibraryDeadlines.delete(slot);
  }
}

async function configuredLibraryMetadataValue(
  target: MusicLibraryTarget,
  dependencies: MusicApiDependencies,
): Promise<{ value: MusicLibraryMetadata; stale: boolean; remainingSec: number }> {
  const key = libraryKey(target);
  const cached = readSwrCache(libraryMetadataCache, key);
  if (cached?.fresh) return { value: cached.value, stale: false, remainingSec: cached.remainingSec };
  const slot = acquireSlot(inFlightMetadataDeadlines, MAX_IN_FLIGHT_METADATA, METADATA_RESERVATION_TTL_MS);
  if (!slot) {
    const latest = readSwrCache(libraryMetadataCache, key);
    if (latest) return { value: latest.value, stale: true, remainingSec: 0 };
    throw new ApiError(503, "音乐信息请求较多，请稍后重试。", "music_provider_busy");
  }
  const revision = ++cacheRevision;
  try {
    const value = await resolveMetingLibraryMetadata(target, dependencies.MetingClient || BoundedMeting);
    const existing = readSwrCache(libraryMetadataCache, key);
    const merged = mergeMetadataWithExpiry(existing, value, Date.now());
    const remainingSec = writeSwrCache(
      libraryMetadataCache,
      key,
      merged.value,
      revision,
      libraryFreshTtl(target),
      STALE_LIBRARY_MAX_AGE_MS,
      MAX_LIBRARY_CACHE_ENTRIES,
      merged.carriedExpiresAt,
      merged.usedCarried,
    );
    const current = readSwrCache(libraryMetadataCache, key);
    return current
      ? { value: current.value, stale: false, remainingSec: current.remainingSec }
      : { value: merged.value, stale: false, remainingSec };
  } catch (error) {
    if (error instanceof ApiError && error.status === 502) {
      const latest = readSwrCache(libraryMetadataCache, key);
      if (latest) return { value: latest.value, stale: true, remainingSec: 0 };
    }
    throw error;
  } finally {
    inFlightMetadataDeadlines.delete(slot);
  }
}

function configuredTrack(library: ResolvedMetingLibrary, trackId: string): string {
  const lyricId = library.lyricIds.get(trackId);
  if (!lyricId) throw new ApiError(404, "这首歌不属于当前音乐库。", "music_track_not_found");
  return lyricId;
}

async function configuredLibraryTrack(
  url: URL,
  dependencies: MusicApiDependencies,
  externalBudget?: ResolutionBudget,
): Promise<{ target: MusicLibraryTarget; trackId: string; lyricId: string }> {
  const { target, trackId } = configuredLibraryTarget(url, true, dependencies.isLibraryTarget || isMetingLibraryTarget);
  const { value: library } = await configuredLibrary(target, dependencies, externalBudget);
  return { target, trackId: trackId!, lyricId: configuredTrack(library, trackId!) };
}

export async function musicLibrary(
  _context: RequestContext,
  url: URL,
  dependencies: MusicApiDependencies = {},
): Promise<Response> {
  const { target } = configuredLibraryTarget(url, false, dependencies.isLibraryTarget || isMetingLibraryTarget);
  const { value: library, stale, remainingSec } = await configuredLibrary(target, dependencies);
  return json(library.result, 200, { "Cache-Control": libraryCacheControl(target, stale, remainingSec) });
}

export async function musicLibraryMetadata(
  _context: RequestContext,
  url: URL,
  dependencies: MusicApiDependencies = {},
): Promise<Response> {
  const { target } = configuredLibraryTarget(url, false, dependencies.isLibraryTarget || isMetingLibraryTarget);
  const { value: metadata, stale, remainingSec } = await configuredLibraryMetadataValue(target, dependencies);
  return json(metadata, 200, {
    "Cache-Control": libraryCacheControl(target, stale, remainingSec),
    "X-Fonscape-Fresh-Seconds": String(stale ? 0 : remainingSec),
  });
}

export async function musicLibraryAudio(
  _context: RequestContext,
  url: URL,
  dependencies: MusicApiDependencies = {},
): Promise<Response> {
  const { target, trackId } = await configuredLibraryTrack(url, dependencies);
  const fetchImpl = dependencies.fetchImpl || boundedFetch;
  return new Response(null, {
    status: 302,
    headers: {
      "Cache-Control": AUDIO_CACHE_CONTROL,
      Location: await resolveMetingAudioUrl(target.source, trackId!, dependencies.MetingClient || BoundedMeting, fetchImpl),
    },
  });
}

export async function musicLibraryLyrics(
  _context: RequestContext,
  url: URL,
  dependencies: MusicApiDependencies = {},
): Promise<Response> {
  const budget = createResolutionBudget(LYRICS_RESOLUTION_BUDGET_MS, LYRICS_ATTEMPT_TIMEOUT_MS);
  try {
    const { target, trackId, lyricId } = await configuredLibraryTrack(url, dependencies, budget);
    const cacheKey = `${libraryKey(target)}:${trackId}`;
    let lyrics = readCache(lyricCache, cacheKey);
    if (!lyrics) {
      const client = new (dependencies.MetingClient || BoundedMeting)(target.source).format(true) as unknown as MetingLibraryClient;
      attachBudget(client, budget);
      const response = await providerCall(() => client.lyric(lyricId), remainingBudgetMs(budget));
      const parsed = parseMetingJson(response) as { lyric?: unknown; translation?: unknown; tlyric?: unknown } | null;
      lyrics = {
        lyric: typeof parsed?.lyric === "string" ? parsed.lyric : "",
        translation: typeof parsed?.translation === "string" ? parsed.translation : typeof parsed?.tlyric === "string" ? parsed.tlyric : "",
      };
      writeCache(lyricCache, cacheKey, lyrics, LYRIC_CACHE_TTL_MS, MAX_LYRIC_CACHE_ENTRIES);
    }
    return json(lyrics, 200, { "Cache-Control": METADATA_CACHE_CONTROL });
  } catch (error) {
    budget.abort();
    throw error;
  }
}

export { resolveMetingLibrary, resolveMetingLibraryMetadata };
