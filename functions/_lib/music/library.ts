import Meting from "@meting/core";
import { ApiError } from "../community.ts";
import type {
  MusicLibraryResult,
  MusicLibrarySource,
  MusicLibraryTarget,
  MusicLibraryTrack,
} from "../../../src/musicTypes.ts";

export const LIBRARY_REQUEST_TIMEOUT_MS = 7000;
const LIBRARY_TIMEOUT_ERROR = "music_provider_timeout";
const MAX_LIBRARY_RESPONSE_BYTES = 8 * 1024 * 1024;
const NETEASE_DETAIL_BATCH_SIZE = 500;
const NETEASE_DETAIL_CONCURRENCY = 3;
const NETEASE_DETAIL_BUDGET_MS = 20_000;
const COVER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_COVER_CACHE_ENTRIES = 512;
const COVER_LOOKUP_CONCURRENCY = 4;
const COVER_LOOKUP_BUDGET_MS = 1500;

export type MetingLibrarySong = {
  id?: string | number;
  url_id?: string | number;
  lyric_id?: string | number;
  pic_id?: string | number;
  name?: string;
  artist?: string | string[];
  cover?: string;
  pic?: string;
  pic_url?: string;
  cover_url?: string;
};

export type MetingLibraryClient = {
  format(enabled?: boolean): MetingLibraryClient;
  song(id: string): Promise<string>;
  album(id: string): Promise<string>;
  playlist(id: string): Promise<string>;
  pic(id: string, size?: number): Promise<string>;
  lyric(id: string): Promise<string>;
};

type MetingInternals = {
  header?: Record<string, string>;
  raw?: string | null;
  info?: unknown;
  error?: string | null;
  status?: string | null;
  provider?: {
    format?: (song: unknown) => unknown;
    song?: (id: string) => MetingRequest;
  };
  _exec?: (request: MetingRequest) => Promise<string>;
};

type MetingRequest = { body?: unknown; [key: string]: unknown };

export type ResolvedMetingLibrary = {
  result: MusicLibraryResult;
  lyricIds: Map<string, string>;
};

export type CachedValue<T> = { expiresAt: number; value: T };

const coverCache = new Map<string, CachedValue<string>>();
const coverRequests = new Map<string, Promise<string>>();

export function parseMetingJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new ApiError(502, "音乐平台返回了无效数据。", "music_provider_invalid");
  }
}

export class BoundedMeting extends Meting {
  async _curl(requestUrl: string, body: unknown = null): Promise<this> {
    const state = this as unknown as MetingInternals;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LIBRARY_REQUEST_TIMEOUT_MS);
    const headers = new Headers(state.header as HeadersInit | undefined);
    const init: RequestInit = {
      method: body ? "POST" : "GET",
      headers,
      signal: controller.signal,
    };
    if (body) {
      if (typeof body === "string") init.body = body;
      else if (body instanceof URLSearchParams) init.body = body.toString();
      else if (typeof body === "object") {
        init.body = new URLSearchParams(body as Record<string, string>).toString();
        headers.set("Content-Type", "application/x-www-form-urlencoded");
      }
    }
    try {
      const response = await fetch(requestUrl, init);
      state.info = { statusCode: response.status, headers: Object.fromEntries(response.headers.entries()) };
      const raw = await readBoundedResponseText(response);
      state.raw = raw;
      state.error = null;
      state.status = "";
      if (!response.ok) throw new ApiError(502, "音乐平台暂时无法响应。", "music_provider_failed");
      return this;
    } catch (error) {
      state.error = error instanceof Error ? error.name : "music_provider_failed";
      state.status = error instanceof Error ? error.message : "音乐平台暂时无法响应。";
      if (error instanceof ApiError) throw error;
      if (controller.signal.aborted) {
        throw new ApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR);
      }
      throw new ApiError(502, "音乐平台暂时无法响应。", "music_provider_failed");
    } finally {
      clearTimeout(timer);
    }
  }
}

export function isProviderTrackId(source: MusicLibrarySource, id: string): boolean {
  return source === "netease" ? /^\d{1,20}$/u.test(id) : /^[A-Za-z0-9]{8,32}$/u.test(id);
}

export function isProviderLibraryId(source: MusicLibrarySource, type: MusicLibraryTarget["type"], id: string): boolean {
  if (source === "netease") return /^\d{1,20}$/u.test(id);
  if (type === "playlist") return /^(?:\d{6,32}|[A-Za-z0-9]{8,32})$/u.test(id);
  return /^[A-Za-z0-9]{8,32}$/u.test(id);
}

export function libraryKey(target: MusicLibraryTarget): string {
  return `${target.source}:${target.type}:${target.id}`;
}

export function readCache<T>(cache: Map<string, CachedValue<T>>, key: string): T | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

export function writeCache<T>(cache: Map<string, CachedValue<T>>, key: string, value: T, ttl: number, limit: number): void {
  cache.delete(key);
  cache.set(key, { expiresAt: Date.now() + ttl, value });
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export async function providerCall<T>(operation: () => Promise<T>, timeoutMs = LIBRARY_REQUEST_TIMEOUT_MS + 250): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR)), timeoutMs);
      }),
    ]);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, "音乐平台暂时无法响应。", "music_provider_failed");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readBoundedResponseText(response: Response): Promise<string> {
  const contentLength = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_LIBRARY_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new ApiError(502, "音乐平台返回的数据过大。", "music_provider_response_too_large");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_LIBRARY_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new ApiError(502, "音乐平台返回的数据过大。", "music_provider_response_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function parseMetingTracks(value: string): MetingLibrarySong[] {
  const parsed = parseMetingJson(value);
  if (Array.isArray(parsed)) return parsed as MetingLibrarySong[];
  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    for (const key of ["songs", "tracks", "list", "songlist", "data"]) {
      if (Array.isArray(record[key])) return record[key] as MetingLibrarySong[];
      if (record[key] && typeof record[key] === "object") {
        const nested = record[key] as Record<string, unknown>;
        for (const nestedKey of ["songs", "tracks", "list", "songlist"]) {
          if (Array.isArray(nested[nestedKey])) return nested[nestedKey] as MetingLibrarySong[];
        }
      }
    }
  }
  throw new ApiError(502, "音乐平台返回了无效曲目列表。", "music_provider_invalid");
}

function normalizeNeteaseTrack(song: unknown, provider?: MetingInternals["provider"]): MetingLibrarySong {
  if (provider?.format) {
    try {
      return provider.format(song) as MetingLibrarySong;
    } catch {
      // Keep track identity and title if the provider omits an optional metadata field.
    }
  }
  return song && typeof song === "object" ? song as MetingLibrarySong : {};
}

function providerTrackId(song: MetingLibrarySong): string {
  return String(song.url_id ?? song.id ?? "");
}

async function fetchNeteaseTrackDetails(
  client: MetingLibraryClient,
  ids: string[],
  internals: MetingInternals,
): Promise<MetingLibrarySong[]> {
  const provider = internals.provider;
  if (!provider?.song || !internals._exec) {
    throw new ApiError(502, "音乐平台未返回完整曲目列表。", "music_provider_incomplete");
  }
  const deadlineAt = Date.now() + NETEASE_DETAIL_BUDGET_MS;
  const requestChunks = async (requestedIds: string[]): Promise<MetingLibrarySong[]> => {
    const chunks: string[][] = [];
    for (let index = 0; index < requestedIds.length; index += NETEASE_DETAIL_BATCH_SIZE) {
      chunks.push(requestedIds.slice(index, index + NETEASE_DETAIL_BATCH_SIZE));
    }
    const batches = await mapWithConcurrency(chunks, NETEASE_DETAIL_CONCURRENCY, async (chunk) => {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new ApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR);
      }
      const request = provider.song!(chunk[0]);
      if (!request.body || typeof request.body !== "object" || request.body instanceof URLSearchParams) {
        throw new ApiError(502, "音乐平台未返回完整曲目列表。", "music_provider_incomplete");
      }
      request.body = {
        ...(request.body as Record<string, unknown>),
        c: JSON.stringify(chunk.map((id) => ({ id, v: 0 }))),
      };
      const raw = await providerCall(
        () => internals._exec!.call(client, request),
        Math.min(LIBRARY_REQUEST_TIMEOUT_MS + 250, remainingMs),
      );
      const parsed = parseMetingJson(raw);
      if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as Record<string, unknown>).songs)) {
        throw new ApiError(502, "音乐平台返回了无效曲目列表。", "music_provider_invalid");
      }
      return ((parsed as { songs: unknown[] }).songs).map((song) => normalizeNeteaseTrack(song, provider));
    });
    return batches.flat();
  };

  const firstPass = await requestChunks(ids);
  const foundIds = new Set(firstPass.map(providerTrackId).filter((id) => isProviderTrackId("netease", id)));
  const missingIds = ids.filter((id) => !foundIds.has(id));
  if (!missingIds.length) return firstPass;
  if (deadlineAt <= Date.now()) throw new ApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR);

  // Some provider responses omit a subset of requested songs transiently.
  // Retry only those IDs once, within the same overall detail budget.
  return [...firstPass, ...await requestChunks(missingIds)];
}

async function parseNeteasePlaylistTracks(client: MetingLibraryClient, response: string): Promise<MetingLibrarySong[]> {
  const parsed = parseMetingJson(response);
  if (!parsed || typeof parsed !== "object") return parseMetingTracks(response);
  const payload = parsed as Record<string, unknown>;
  const playlist = payload.playlist && typeof payload.playlist === "object"
    ? payload.playlist as Record<string, unknown>
    : null;
  if (!playlist || !Array.isArray(playlist.tracks) || !Array.isArray(playlist.trackIds)) {
    return parseMetingTracks(response);
  }

  const internals = client as unknown as MetingInternals;
  const tracks = playlist.tracks.map((song) => normalizeNeteaseTrack(song, internals.provider));
  const tracksById = new Map<string, MetingLibrarySong>();
  for (const song of tracks) {
    const id = providerTrackId(song);
    if (isProviderTrackId("netease", id)) tracksById.set(id, song);
  }

  const trackIds = playlist.trackIds
    .map((item) => item && typeof item === "object" ? String((item as Record<string, unknown>).id ?? "") : "");
  if (trackIds.some((id) => !isProviderTrackId("netease", id)) || (!trackIds.length && Number(playlist.trackCount) > 0)) {
    throw new ApiError(502, "音乐平台未返回完整曲目列表。", "music_provider_incomplete");
  }

  const requested = new Set<string>();
  const missingIds = trackIds.filter((id) => !tracksById.has(id) && !requested.has(id) && requested.add(id));
  if (missingIds.length) {
    const details = await fetchNeteaseTrackDetails(client, missingIds, internals);
    for (const song of details) {
      const id = providerTrackId(song);
      if (isProviderTrackId("netease", id)) tracksById.set(id, song);
    }
  }

  if (trackIds.some((id) => !tracksById.has(id))) {
    throw new ApiError(502, "音乐平台未返回完整曲目列表。", "music_provider_incomplete");
  }

  return trackIds.map((id) => tracksById.get(id)!);
}

function safeProviderImage(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) return "";
  try {
    const image = new URL(value);
    if (image.protocol !== "https:" && image.protocol !== "http:") return "";
    if (image.protocol === "http:") image.protocol = "https:";
    return image.href;
  } catch {
    return "";
  }
}

function normalizeArtist(value: unknown): string {
  if (Array.isArray(value)) return value.map((artist) => typeof artist === "string" ? artist : "").filter(Boolean).join(" / ").slice(0, 500);
  return typeof value === "string" ? value.slice(0, 500) : "";
}

function libraryTrackEndpoint(endpoint: "audio" | "lyrics", target: MusicLibraryTarget, trackId: string): string {
  const query = new URLSearchParams({
    source: target.source,
    type: target.type,
    id: target.id,
    track: trackId,
  });
  return `/api/music/library/${endpoint}?${query.toString()}`;
}

async function coverUrl(
  source: MusicLibrarySource,
  song: MetingLibrarySong,
  client: MetingLibraryClient,
  deadlineAt: number,
): Promise<string> {
  const direct = safeProviderImage(song.cover_url || song.pic_url || song.cover || song.pic);
  if (direct) return direct;
  if (song.pic_id === undefined || song.pic_id === null || String(song.pic_id).length > 120) return "";
  const cacheKey = `${source}:${String(song.pic_id)}`;
  const cached = readCache(coverCache, cacheKey);
  if (cached !== null) return cached;
  const pending = coverRequests.get(cacheKey);
  if (pending) return pending;
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) return "";
  const request = (async () => {
    let image = "";
    try {
      const response = await providerCall(() => client.pic(String(song.pic_id), 300), remainingMs);
      const picture = parseMetingJson(response) as { url?: unknown } | null;
      image = safeProviderImage(picture?.url);
    } catch {
      image = "";
    }
    if (image) writeCache(coverCache, cacheKey, image, COVER_CACHE_TTL_MS, MAX_COVER_CACHE_ENTRIES);
    return image;
  })();
  coverRequests.set(cacheKey, request);
  try {
    return await request;
  } finally {
    if (coverRequests.get(cacheKey) === request) coverRequests.delete(cacheKey);
  }
}

async function mapWithConcurrency<T, Result>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T, workerIndex: number) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(values.length);
  let nextIndex = 0;
  const worker = async (workerIndex: number) => {
    while (nextIndex < values.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await operation(values[index], workerIndex);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, (_, workerIndex) => worker(workerIndex)));
  return results;
}

export async function resolveMetingLibrary(
  target: MusicLibraryTarget,
  MetingClient: typeof Meting = BoundedMeting,
): Promise<ResolvedMetingLibrary> {
  const isNeteasePlaylist = target.source === "netease" && target.type === "playlist";
  const client = new MetingClient(target.source).format(!isNeteasePlaylist) as unknown as MetingLibraryClient;
  let response: string;
  try {
    response = target.type === "song"
      ? await providerCall(() => client.song(target.id))
      : target.type === "album"
        ? await providerCall(() => client.album(target.id))
        : await providerCall(() => client.playlist(target.id));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, "音乐平台暂时无法响应。", "music_provider_failed");
  }
  const songs = isNeteasePlaylist
    ? await parseNeteasePlaylistTracks(client, response)
    : parseMetingTracks(response);
  const lyricIds = new Map<string, string>();
  const coverClients = Array.from({ length: COVER_LOOKUP_CONCURRENCY }, () => (
    new MetingClient(target.source).format(true) as unknown as MetingLibraryClient
  ));
  const coverDeadlineAt = Date.now() + COVER_LOOKUP_BUDGET_MS;
  const tracks = await mapWithConcurrency(songs, COVER_LOOKUP_CONCURRENCY, async (song, workerIndex): Promise<MusicLibraryTrack | null> => {
    const id = String(song.url_id ?? song.id ?? "");
    if (!isProviderTrackId(target.source, id)) return null;
    const rawLyricId = String(song.lyric_id ?? id);
    lyricIds.set(id, isProviderTrackId(target.source, rawLyricId) ? rawLyricId : id);
    return {
      id,
      source: target.source,
      title: String(song.name || "未知曲目").trim().slice(0, 300),
      artist: normalizeArtist(song.artist),
      cover: await coverUrl(target.source, song, coverClients[workerIndex], coverDeadlineAt),
      src: libraryTrackEndpoint("audio", target, id),
      lyricUrl: libraryTrackEndpoint("lyrics", target, id),
    };
  });
  const normalized = tracks.filter((track): track is MusicLibraryTrack => track !== null);
  return { result: { tracks: normalized, truncated: false }, lyricIds };
}
