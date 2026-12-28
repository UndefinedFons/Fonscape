import Meting from "@meting/core";
import { ApiError, json } from "./community.ts";
import { isMetingLibraryTarget, isMetingSongTarget } from "../_generated/content-targets.js";
import {
  BoundedMeting,
  isProviderLibraryId,
  isProviderTrackId,
  LIBRARY_REQUEST_TIMEOUT_MS,
  libraryKey,
  parseMetingJson,
  providerCall,
  readCache,
  resolveMetingLibrary,
  writeCache,
} from "./music/library.ts";
import type { CachedValue, MetingLibraryClient, ResolvedMetingLibrary } from "./music/library.ts";

import type { RequestContext } from "../types.ts";
import type { MusicLibraryTarget } from "../../src/musicTypes.ts";

const METADATA_CACHE_CONTROL = "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400";
const AUDIO_CACHE_CONTROL = "private, no-store";
const LIBRARY_CACHE_TTL_MS = 5 * 60 * 1000;
const LYRIC_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_LIBRARY_CACHE_ENTRIES = 48;
const MAX_LYRIC_CACHE_ENTRIES = 256;
const MAX_IN_FLIGHT_LIBRARIES = 32;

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

const libraryCache = new Map<string, CachedValue<ResolvedMetingLibrary>>();
const libraryRequests = new Map<string, Promise<ResolvedMetingLibrary>>();
const lyricCache = new Map<string, CachedValue<{ lyric: string; translation: string }>>();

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
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

function safeCoverUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) return "";
  try {
    const cover = new URL(value);
    if (cover.protocol !== "https:" && cover.protocol !== "http:") return "";
    if (cover.protocol === "http:") cover.protocol = "https:";
    return cover.href;
  } catch {
    return "";
  }
}

export async function resolveMetingSong(target: MetingTarget, MetingClient: typeof Meting = BoundedMeting): Promise<ResolvedMetingSong> {
  const client = new MetingClient(target.source).format(true);
  const songs = parseMetingJson(await providerCall(() => client.song(target.id)));
  const song = Array.isArray(songs) ? songs[0] as MetingSong | undefined : null;
  if (!song?.url_id || !song?.name) {
    throw new ApiError(404, "没有找到这首歌。", "music_not_found");
  }
  const picture = parseMetingJson(await providerCall(() => client.pic(song.pic_id as string, 300))) as { url?: unknown } | null;
  return {
    source: target.source,
    id: String(song.url_id),
    title: String(song.name),
    artist: Array.isArray(song.artist) ? song.artist.map(String).filter(Boolean).join(" / ") : String(song.artist || ""),
    cover: safeCoverUrl(picture?.url),
    src: `/api/music/audio?source=${encodeURIComponent(target.source)}&id=${encodeURIComponent(String(song.url_id))}`,
  };
}

async function resolveNeteaseOuterAudioUrl(id: string, fetchImpl: typeof fetch): Promise<string> {
  const endpoint = new URL("https://music.163.com/song/media/outer/url");
  endpoint.searchParams.set("id", `${id}.mp3`);
  let response;
  try {
    response = await fetchImpl(endpoint, {
      redirect: "manual",
      headers: {
        Accept: "audio/mpeg,*/*;q=0.8",
        Referer: "https://music.163.com/",
        "User-Agent": "Mozilla/5.0 (compatible; Fonscape/1.0)",
      },
    });
  } catch {
    throw new ApiError(502, "音乐平台暂时无法提供播放地址。", "music_provider_failed");
  }
  const location = response.status >= 300 && response.status < 400
    ? response.headers.get("Location")
    : "";
  if (!location) return endpoint.href;
  const redirect = new URL(location, endpoint);
  return redirect.pathname === "/404" ? endpoint.href : redirect.href;
}

export async function resolveMetingAudioUrl(source: MetingSource, id: string, MetingClient: typeof Meting = BoundedMeting, fetchImpl: typeof fetch = boundedFetch): Promise<string> {
  const client = new MetingClient(source).format(true);
  let audio: MetingAudio;
  try {
    audio = parseMetingJson(await providerCall(() => client.url(id, 320))) as MetingAudio;
  } catch (error) {
    if (source !== "netease") throw error;
    audio = null;
  }
  if ((!audio?.url || typeof audio.url !== "string") && source === "netease") {
    audio = { url: await resolveNeteaseOuterAudioUrl(id, fetchImpl) };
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
  if (audioUrl.protocol !== "http:" && audioUrl.protocol !== "https:") {
    throw new ApiError(502, "音乐平台返回了无效播放地址。", "music_provider_invalid");
  }
  if (audioUrl.protocol === "http:") audioUrl.protocol = "https:";
  return audioUrl.href;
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
): Promise<ResolvedMetingLibrary> {
  const key = libraryKey(target);
  const cached = readCache(libraryCache, key);
  if (cached) return cached;
  const pending = libraryRequests.get(key);
  if (pending) return pending;
  if (libraryRequests.size >= MAX_IN_FLIGHT_LIBRARIES) {
    throw new ApiError(503, "音乐库请求较多，请稍后重试。", "music_provider_busy");
  }
  const request = resolveMetingLibrary(target, dependencies.MetingClient || BoundedMeting);
  libraryRequests.set(key, request);
  try {
    const value = await request;
    writeCache(libraryCache, key, value, LIBRARY_CACHE_TTL_MS, MAX_LIBRARY_CACHE_ENTRIES);
    return value;
  } finally {
    libraryRequests.delete(key);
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
): Promise<{ target: MusicLibraryTarget; trackId: string; lyricId: string }> {
  const { target, trackId } = configuredLibraryTarget(url, true, dependencies.isLibraryTarget || isMetingLibraryTarget);
  const library = await configuredLibrary(target, dependencies);
  return { target, trackId: trackId!, lyricId: configuredTrack(library, trackId!) };
}

export async function musicLibrary(
  _context: RequestContext,
  url: URL,
  dependencies: MusicApiDependencies = {},
): Promise<Response> {
  const { target } = configuredLibraryTarget(url, false, dependencies.isLibraryTarget || isMetingLibraryTarget);
  const library = await configuredLibrary(target, dependencies);
  return json(library.result, 200, { "Cache-Control": METADATA_CACHE_CONTROL });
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
  const { target, trackId, lyricId } = await configuredLibraryTrack(url, dependencies);
  const cacheKey = `${libraryKey(target)}:${trackId}`;
  let lyrics = readCache(lyricCache, cacheKey);
  if (!lyrics) {
    const client = new (dependencies.MetingClient || BoundedMeting)(target.source).format(true) as unknown as MetingLibraryClient;
    const response = await providerCall(() => client.lyric(lyricId));
    const parsed = parseMetingJson(response) as { lyric?: unknown; translation?: unknown; tlyric?: unknown } | null;
    lyrics = {
      lyric: typeof parsed?.lyric === "string" ? parsed.lyric : "",
      translation: typeof parsed?.translation === "string" ? parsed.translation : typeof parsed?.tlyric === "string" ? parsed.tlyric : "",
    };
    writeCache(lyricCache, cacheKey, lyrics, LYRIC_CACHE_TTL_MS, MAX_LYRIC_CACHE_ENTRIES);
  }
  return json(lyrics, 200, { "Cache-Control": METADATA_CACHE_CONTROL });
}

export { resolveMetingLibrary };
