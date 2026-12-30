import Meting from "@meting/core";
import { ApiError } from "../community.ts";
import type {
  MusicLibraryResult,
  MusicLibrarySource,
  MusicLibraryTarget,
  MusicLibraryTrack,
} from "../../../src/musicTypes.ts";

export const LIBRARY_REQUEST_TIMEOUT_MS = 5000;
const LIBRARY_RESOLUTION_BUDGET_MS = 16_000;
const METADATA_RESOLUTION_BUDGET_MS = 6000;
const METADATA_ATTEMPT_TIMEOUT_MS = 2800;
const LIBRARY_TIMEOUT_ERROR = "music_provider_timeout";
const MAX_LIBRARY_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_PROVIDER_REDIRECTS = 3;
const NETEASE_DETAIL_BATCH_SIZE = 500;
const NETEASE_DETAIL_CONCURRENCY = 3;
const NETEASE_RETRY_DELAY_MS = 150;
const COVER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_COVER_CACHE_ENTRIES = 512;
const COVER_LOOKUP_CONCURRENCY = 4;
const COVER_LOOKUP_BUDGET_MS = 1500;

const TRANSIENT_PROVIDER_CODES = new Set([
  "music_provider_failed",
  "music_provider_invalid",
  "music_provider_incomplete",
  LIBRARY_TIMEOUT_ERROR,
]);

export type MusicLibraryMetadata = {
  sourceTitle: string;
  sourceMeta: string;
  image: string;
};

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
    playlist?: (id: string) => MetingRequest;
  };
  _exec?: (request: MetingRequest) => Promise<string>;
};

type MetingRequest = { body?: unknown; [key: string]: unknown };

export type ResolutionBudget = {
  deadlineAt: number;
  attemptTimeoutMs: number;
  signal: AbortSignal;
  abort: () => void;
};

export type ResolvedMetingLibrary = {
  result: MusicLibraryResult;
  lyricIds: Map<string, string>;
  metadata?: MusicLibraryMetadata;
};

export type CachedValue<T> = { expiresAt: number; value: T };

class ProviderApiError extends ApiError {
  readonly retryable: boolean;
  readonly upstreamStatus?: number;

  constructor(
    status: number,
    message: string,
    code: string,
    retryable: boolean,
    upstreamStatus?: number,
  ) {
    super(status, message, code);
    this.retryable = retryable;
    this.upstreamStatus = upstreamStatus;
  }
}

const coverCache = new Map<string, CachedValue<string>>();

export function createResolutionBudget(
  timeoutMs: number,
  attemptTimeoutMs = LIBRARY_REQUEST_TIMEOUT_MS,
): ResolutionBudget {
  const controller = new AbortController();
  return {
    deadlineAt: Date.now() + timeoutMs,
    attemptTimeoutMs,
    signal: controller.signal,
    abort: () => controller.abort(),
  };
}

export function remainingBudgetMs(budget?: ResolutionBudget): number {
  if (!budget) return LIBRARY_REQUEST_TIMEOUT_MS;
  return Math.max(0, budget.deadlineAt - Date.now());
}

export function attachBudget(client: unknown, budget?: ResolutionBudget): void {
  if (budget && client instanceof BoundedMeting) {
    client.budget = budget;
  }
}

function linkAbortSignal(parent?: AbortSignal): { controller: AbortController; detach: () => void } {
  const controller = new AbortController();
  if (!parent) return { controller, detach: () => {} };
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, detach: () => {} };
  }
  const onAbort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  return { controller, detach: () => parent.removeEventListener("abort", onAbort) };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR, false));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ProviderApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR, false));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableProviderError(error: unknown): boolean {
  if (error instanceof ProviderApiError) return error.retryable;
  return error instanceof ApiError && error.status === 502 && TRANSIENT_PROVIDER_CODES.has(error.code);
}

function isRetryableNeteaseCode(code: number): boolean {
  return code >= 500 || code === -460 || code === -462;
}

function asProviderApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  return new ProviderApiError(502, "音乐平台暂时无法响应。", "music_provider_failed", true);
}

function alternateNeteaseUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === "music.163.com") {
      parsed.protocol = "https:";
      parsed.hostname = "interface3.music.163.com";
      return parsed.href;
    }
    if (parsed.hostname === "interface3.music.163.com") {
      parsed.protocol = "https:";
      parsed.hostname = "music.163.com";
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function shouldRetryNeteaseStatus(status: number): boolean {
  return status === 403 || status === 429 || status >= 500;
}

function isAllowedProviderRedirectHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "music.163.com"
    || host.endsWith(".music.163.com")
    || host.endsWith(".music.126.net")
    || host === "y.qq.com"
    || host.endsWith(".y.qq.com")
    || host.endsWith(".gtimg.cn");
}

function safeHttpsRedirect(location: string, baseUrl: string): URL {
  let target: URL;
  try {
    target = new URL(location, baseUrl);
  } catch {
    throw new ProviderApiError(502, "音乐平台返回了无效重定向地址。", "music_provider_invalid", false);
  }
  if (
    target.protocol !== "https:"
    || target.username
    || target.password
    || !isAllowedProviderRedirectHost(target.hostname)
  ) {
    throw new ProviderApiError(502, "音乐平台返回了不安全的重定向地址。", "music_provider_invalid", false);
  }
  return target;
}

export function parseMetingJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new ProviderApiError(502, "音乐平台返回了无效数据。", "music_provider_invalid", true);
  }
}

async function fetchWithValidatedRedirects(
  initialUrl: string,
  method: "GET" | "POST",
  baseHeaders: Headers,
  body: string | undefined,
  signal: AbortSignal,
): Promise<Response> {
  let currentUrl = new URL(initialUrl);
  let currentMethod = method;
  let currentBody = body;
  const headers = new Headers(baseHeaders);
  for (let hops = 0; hops <= MAX_PROVIDER_REDIRECTS; hops += 1) {
    const response = await fetch(currentUrl.href, {
      method: currentMethod,
      headers,
      redirect: "manual",
      ...(currentBody !== undefined ? { body: currentBody } : {}),
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("Location");
      await response.body?.cancel().catch(() => {});
      if (!location || hops === MAX_PROVIDER_REDIRECTS) {
        throw new ProviderApiError(502, "音乐平台重定向次数过多。", "music_provider_failed", false, response.status);
      }
      const nextUrl = safeHttpsRedirect(location, currentUrl.href);
      const crossOrigin = nextUrl.origin !== currentUrl.origin;
      if (crossOrigin) {
        headers.delete("Cookie");
        headers.delete("Authorization");
      }
      if (response.status === 301 || response.status === 302 || response.status === 303) {
        currentMethod = "GET";
        currentBody = undefined;
      } else if (crossOrigin && currentBody !== undefined) {
        throw new ProviderApiError(502, "音乐平台重定向被拒绝。", "music_provider_invalid", false, response.status);
      }
      currentUrl = nextUrl;
      continue;
    }
    return response;
  }
  throw new ProviderApiError(502, "音乐平台暂时无法响应。", "music_provider_failed", false);
}

export class BoundedMeting extends Meting {
  budget?: ResolutionBudget;

  async _curl(requestUrl: string, body: unknown = null): Promise<this> {
    const state = this as unknown as MetingInternals;
    const primaryUrl = requestUrl.replace(/^http:\/\//u, "https://");
    const fallbackUrl = alternateNeteaseUrl(primaryUrl);
    const urls = fallbackUrl ? [primaryUrl, fallbackUrl] : [primaryUrl];
    const headers = new Headers(state.header as HeadersInit | undefined);
    const requestBody = body
      ? typeof body === "string"
        ? body
        : body instanceof URLSearchParams
          ? body.toString()
          : typeof body === "object"
            ? (() => {
              headers.set("Content-Type", "application/x-www-form-urlencoded");
              return new URLSearchParams(body as Record<string, string>).toString();
            })()
            : undefined
      : undefined;
    const maxAttemptMs = this.budget?.attemptTimeoutMs ?? LIBRARY_REQUEST_TIMEOUT_MS;

    for (let attempt = 0; attempt < urls.length; attempt += 1) {
      const remaining = remainingBudgetMs(this.budget);
      if (remaining <= 0) {
        throw new ProviderApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR, false);
      }
      if (attempt > 0) {
        await delay(Math.min(NETEASE_RETRY_DELAY_MS, remaining), this.budget?.signal);
      }
      const attemptBudget = Math.min(maxAttemptMs, remainingBudgetMs(this.budget));
      if (attemptBudget <= 0) {
        throw new ProviderApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR, false);
      }
      const { controller, detach } = linkAbortSignal(this.budget?.signal);
      const timer = setTimeout(() => controller.abort(), attemptBudget);
      try {
        const response = await fetchWithValidatedRedirects(
          urls[attempt],
          requestBody !== undefined ? "POST" : "GET",
          headers,
          requestBody,
          controller.signal,
        );
        state.info = { statusCode: response.status, headers: Object.fromEntries(response.headers.entries()) };
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          const retryable = shouldRetryNeteaseStatus(response.status);
          const error = new ProviderApiError(502, "音乐平台暂时无法响应。", "music_provider_failed", retryable, response.status);
          if (attempt < urls.length - 1 && retryable && remainingBudgetMs(this.budget) > NETEASE_RETRY_DELAY_MS) {
            continue;
          }
          state.error = error.code;
          state.status = error.message;
          throw error;
        }
        const raw = await readBoundedResponseText(response);
        state.raw = raw;
        state.error = null;
        state.status = "";
        return this;
      } catch (error) {
        const apiError = error instanceof ProviderApiError
          ? error
          : error instanceof ApiError
            ? new ProviderApiError(error.status, error.message, error.code, error.code !== "music_provider_response_too_large")
            : controller.signal.aborted
              ? new ProviderApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR, !this.budget?.signal.aborted)
              : new ProviderApiError(502, "音乐平台暂时无法响应。", "music_provider_failed", true);
        if (attempt < urls.length - 1 && apiError.retryable && remainingBudgetMs(this.budget) > NETEASE_RETRY_DELAY_MS) {
          continue;
        }
        state.error = error instanceof Error ? error.name : apiError.code;
        state.status = error instanceof Error ? error.message : apiError.message;
        throw apiError;
      } finally {
        clearTimeout(timer);
        detach();
      }
    }
    throw new ProviderApiError(502, "音乐平台暂时无法响应。", "music_provider_failed", false);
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
  if (timeoutMs <= 0) {
    throw new ProviderApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR, false);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ProviderApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR, false)), timeoutMs);
      }),
    ]);
  } catch (error) {
    throw asProviderApiError(error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readBoundedResponseText(response: Response): Promise<string> {
  const contentLength = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_LIBRARY_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderApiError(502, "音乐平台返回的数据过大。", "music_provider_response_too_large", false);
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
        throw new ProviderApiError(502, "音乐平台返回的数据过大。", "music_provider_response_too_large", false);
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

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function firstObject(value: unknown): Record<string, unknown> {
  return asObject(Array.isArray(value) ? value[0] : value);
}

function safeText(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 500) : "";
}

function joinNames(value: unknown): string {
  return Array.isArray(value)
    ? value.map((item) => safeText(asObject(item).name)).filter(Boolean).join(" / ").slice(0, 500)
    : safeText(value);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRawProviderTracks(
  target: MusicLibraryTarget,
  value: string,
  provider?: MetingInternals["provider"],
): { songs: MetingLibrarySong[]; rawCount: number } {
  const parsed = parseMetingJson(value);
  if (!isObjectRecord(parsed)) {
    throw new ProviderApiError(502, "音乐平台返回了无效曲目列表。", "music_provider_invalid", true);
  }
  if (target.source === "netease") {
    if (Object.hasOwn(parsed, "code")) {
      const code = Number(parsed.code);
      if (code !== 200) {
        throw new ProviderApiError(502, "音乐平台返回了异常状态。", "music_provider_invalid", isRetryableNeteaseCode(code));
      }
    }
    const candidate = target.type === "playlist"
      ? isObjectRecord(parsed.playlist)
        ? parsed.playlist.tracks
        : undefined
      : parsed.songs;
    if (!Array.isArray(candidate)) {
      throw new ProviderApiError(502, "音乐平台返回了无效曲目列表。", "music_provider_invalid", true);
    }
    return {
      songs: candidate.filter(isObjectRecord).map((song) => normalizeTrack(target.source, song, provider)),
      rawCount: candidate.length,
    };
  }

  // Tencent raw envelope check: reject non-zero error codes and missing list envelopes
  // instead of letting @meting/core collapse failures into "[]".
  if (Object.hasOwn(parsed, "code") && Number(parsed.code) !== 0) {
    throw new ProviderApiError(502, "音乐平台返回了异常状态。", "music_provider_invalid", false);
  }
  const data = isObjectRecord(parsed.data) ? parsed.data : undefined;
  let candidate: unknown;
  if (target.type === "song") {
    candidate = parsed.data;
  } else if (target.type === "album") {
    candidate = data?.getSongInfo ?? data?.list ?? data?.songs ?? data?.tracks ?? parsed.songs ?? parsed.tracks;
  } else {
    const cdlist = Array.isArray(data?.cdlist) ? data.cdlist : Array.isArray(parsed.cdlist) ? parsed.cdlist : undefined;
    const firstPlaylist = cdlist && isObjectRecord(cdlist[0]) ? cdlist[0] : undefined;
    candidate = firstPlaylist?.songlist ?? parsed.songlist ?? data?.songlist;
    if (
      firstPlaylist
      && Array.isArray(candidate)
      && candidate.length === 0
      && (Number(firstPlaylist.cur_song_num) > 0 || Number(firstPlaylist.total_song_num) > 0)
    ) {
      throw new ProviderApiError(502, "音乐平台未返回完整曲目列表。", "music_provider_incomplete", true);
    }
  }
  if (!Array.isArray(candidate)) {
    throw new ProviderApiError(502, "音乐平台返回了无效曲目列表。", "music_provider_invalid", true);
  }
  return {
    songs: candidate.filter(isObjectRecord).map((song) => normalizeTrack(target.source, song, provider)),
    rawCount: candidate.length,
  };
}

function safeProviderImage(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) return "";
  try {
    const image = new URL(value);
    if ((image.protocol !== "https:" && image.protocol !== "http:") || image.username || image.password) return "";
    if (image.protocol === "http:") image.protocol = "https:";
    return image.href;
  } catch {
    return "";
  }
}

function neteaseCoverUrlFromRaw(song: unknown): string {
  const rawPicUrl = asObject(asObject(song).al).picUrl;
  const normalized = safeProviderImage(rawPicUrl);
  if (!normalized) return "";
  try {
    const parsed = new URL(normalized);
    if (!parsed.search) parsed.search = "?param=300y300";
    return parsed.href;
  } catch {
    return normalized;
  }
}

function normalizeTrack(
  source: MusicLibrarySource,
  song: unknown,
  provider?: MetingInternals["provider"],
): MetingLibrarySong {
  if (!isObjectRecord(song)) return {};
  const rawSong = source === "tencent" && isObjectRecord(song.musicData) ? song.musicData : song;
  const nativeCover = source === "netease" ? neteaseCoverUrlFromRaw(rawSong) : "";
  let normalized: MetingLibrarySong | null = null;
  if (provider?.format) {
    try {
      const formatted = provider.format(song);
      if (isObjectRecord(formatted)) normalized = formatted as MetingLibrarySong;
    } catch {
      // Fall back to raw fields below if optional metadata is absent.
    }
  }
  if (!normalized) {
    if (source === "tencent") {
      const mid = rawSong.mid ?? rawSong.songmid ?? rawSong.id;
      const album = asObject(rawSong.album);
      normalized = {
        id: typeof mid === "string" || typeof mid === "number" ? mid : undefined,
        url_id: typeof mid === "string" || typeof mid === "number" ? mid : undefined,
        lyric_id: typeof mid === "string" || typeof mid === "number" ? mid : undefined,
        pic_id: typeof album.mid === "string" || typeof rawSong.albummid === "string" ? String(album.mid ?? rawSong.albummid) : undefined,
        name: safeText(rawSong.name ?? rawSong.songname),
        artist: joinNames(rawSong.singer),
      };
    } else {
      normalized = rawSong as MetingLibrarySong;
    }
  }
  if (nativeCover && !normalized.cover_url && !normalized.pic_url && !normalized.cover && !normalized.pic) {
    return { ...normalized, cover_url: nativeCover };
  }
  return normalized;
}

function extractNeteasePlaylistMetadata(playlist: Record<string, unknown>): MusicLibraryMetadata | undefined {
  const sourceTitle = safeText(playlist.name);
  if (!sourceTitle) return undefined;
  return {
    sourceTitle,
    sourceMeta: safeText(asObject(playlist.creator).nickname),
    image: safeProviderImage(playlist.coverImgUrl),
  };
}

function providerTrackId(song: MetingLibrarySong): string {
  return String(song.url_id ?? song.id ?? "");
}

function detailWorkerClient(
  useFreshClient: boolean,
  fallbackClient: MetingLibraryClient,
  fallbackInternals: MetingInternals,
  MetingClient: typeof Meting,
  budget: ResolutionBudget,
): { client: MetingLibraryClient; internals: MetingInternals } {
  if (useFreshClient) {
    const candidate = new MetingClient("netease").format(false) as unknown as MetingLibraryClient;
    attachBudget(candidate, budget);
    const internals = candidate as unknown as MetingInternals;
    if (internals.provider?.song && internals._exec) {
      return { client: candidate, internals };
    }
    throw new ProviderApiError(502, "音乐平台无法并发拉取曲目详情。", "music_provider_incomplete", false);
  }
  attachBudget(fallbackClient, budget);
  return { client: fallbackClient, internals: fallbackInternals };
}

async function fetchNeteaseTrackDetails(
  client: MetingLibraryClient,
  ids: string[],
  internals: MetingInternals,
  MetingClient: typeof Meting,
  budget: ResolutionBudget,
): Promise<MetingLibrarySong[]> {
  const provider = internals.provider;
  if (!provider?.song || !internals._exec) {
    throw new ProviderApiError(502, "音乐平台未返回完整曲目列表。", "music_provider_incomplete", false);
  }
  const requestChunks = async (requestedIds: string[]): Promise<MetingLibrarySong[]> => {
    const chunks: string[][] = [];
    for (let index = 0; index < requestedIds.length; index += NETEASE_DETAIL_BATCH_SIZE) {
      chunks.push(requestedIds.slice(index, index + NETEASE_DETAIL_BATCH_SIZE));
    }
    const useFreshClient = chunks.length > 1;
    const siblingBudget = createResolutionBudget(remainingBudgetMs(budget), budget.attemptTimeoutMs);
    const abortParent = () => siblingBudget.abort();
    budget.signal.addEventListener("abort", abortParent, { once: true });
    try {
      const batches = await mapWithConcurrency(chunks, NETEASE_DETAIL_CONCURRENCY, async (chunk) => {
        if (siblingBudget.signal.aborted) {
          throw new ProviderApiError(502, "音乐平台暂时无法响应。", "music_provider_failed", false);
        }
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const remainingMs = remainingBudgetMs(siblingBudget);
          if (remainingMs <= 0) {
            throw new ProviderApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR, false);
          }
          if (attempt > 0) await delay(Math.min(NETEASE_RETRY_DELAY_MS, remainingMs), siblingBudget.signal);
          const worker = detailWorkerClient(useFreshClient || attempt > 0, client, internals, MetingClient, siblingBudget);
          const request = worker.internals.provider!.song!(chunk[0]);
          if (!request.body || typeof request.body !== "object" || request.body instanceof URLSearchParams) {
            throw new ProviderApiError(502, "音乐平台未返回完整曲目列表。", "music_provider_incomplete", false);
          }
          request.body = {
            ...(request.body as Record<string, unknown>),
            c: JSON.stringify(chunk.map((id) => ({ id, v: 0 }))),
          };
          try {
            const raw = await providerCall(
              () => worker.internals._exec!.call(worker.client, request),
              remainingBudgetMs(siblingBudget),
            );
            const parsed = parseMetingJson(raw);
            if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as Record<string, unknown>).songs)) {
              throw new ProviderApiError(502, "音乐平台返回了无效曲目列表。", "music_provider_invalid", true);
            }
            return ((parsed as { songs: unknown[] }).songs)
              .filter(isObjectRecord)
              .map((song) => normalizeTrack("netease", song, worker.internals.provider));
          } catch (error) {
            if (attempt === 0 && isRetryableProviderError(error) && remainingBudgetMs(siblingBudget) > NETEASE_RETRY_DELAY_MS) {
              continue;
            }
            siblingBudget.abort();
            throw error;
          }
        }
        throw new ProviderApiError(502, "音乐平台暂时无法响应。", "music_provider_failed", false);
      });
      return batches.flat();
    } finally {
      budget.signal.removeEventListener("abort", abortParent);
    }
  };

  const firstPass = await requestChunks(ids);
  const foundIds = new Set(firstPass.map(providerTrackId).filter((id) => isProviderTrackId("netease", id)));
  const missingIds = ids.filter((id) => !foundIds.has(id));
  if (!missingIds.length) return firstPass;
  if (remainingBudgetMs(budget) <= 0) {
    throw new ProviderApiError(502, "音乐平台响应超时。", LIBRARY_TIMEOUT_ERROR, false);
  }

  // Some provider responses omit a subset of requested songs transiently.
  // Retry only those IDs once, within the same overall detail budget.
  return [...firstPass, ...await requestChunks(missingIds)];
}

async function parseNeteasePlaylistTracks(
  client: MetingLibraryClient,
  response: string,
  MetingClient: typeof Meting,
  budget: ResolutionBudget,
): Promise<{ songs: MetingLibrarySong[]; rawCount: number; metadata?: MusicLibraryMetadata }> {
  const parsed = parseMetingJson(response);
  if (!isObjectRecord(parsed)) {
    throw new ProviderApiError(502, "音乐平台返回了无效曲目列表。", "music_provider_invalid", true);
  }
  if (Object.hasOwn(parsed, "code")) {
    const code = Number(parsed.code);
    if (code !== 200) {
      throw new ProviderApiError(502, "音乐平台返回了异常状态。", "music_provider_invalid", isRetryableNeteaseCode(code));
    }
  }
  const playlist = isObjectRecord(parsed.playlist) ? parsed.playlist : null;
  if (!playlist || !Array.isArray(playlist.tracks) || !Array.isArray(playlist.trackIds)) {
    throw new ProviderApiError(502, "音乐平台返回了无效曲目列表。", "music_provider_invalid", true);
  }

  const internals = client as unknown as MetingInternals;
  const metadata = extractNeteasePlaylistMetadata(playlist);
  const tracks = playlist.tracks.filter(isObjectRecord).map((song) => normalizeTrack("netease", song, internals.provider));
  const tracksById = new Map<string, MetingLibrarySong>();
  for (const song of tracks) {
    const id = providerTrackId(song);
    if (isProviderTrackId("netease", id)) tracksById.set(id, song);
  }

  const trackIds = playlist.trackIds
    .map((item) => item && typeof item === "object" ? String((item as Record<string, unknown>).id ?? "") : "");
  if (trackIds.some((id) => !isProviderTrackId("netease", id)) || (!trackIds.length && (Number(playlist.trackCount) > 0 || playlist.tracks.length > 0))) {
    throw new ProviderApiError(502, "音乐平台未返回完整曲目列表。", "music_provider_incomplete", true);
  }

  const requested = new Set<string>();
  const missingIds = trackIds.filter((id) => !tracksById.has(id) && !requested.has(id) && requested.add(id));
  if (missingIds.length) {
    const details = await fetchNeteaseTrackDetails(client, missingIds, internals, MetingClient, budget);
    for (const song of details) {
      const id = providerTrackId(song);
      if (isProviderTrackId("netease", id)) tracksById.set(id, song);
    }
  }

  if (trackIds.some((id) => !tracksById.has(id))) {
    throw new ProviderApiError(502, "音乐平台未返回完整曲目列表。", "music_provider_incomplete", true);
  }

  return { songs: trackIds.map((id) => tracksById.get(id)!), rawCount: trackIds.length, metadata };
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
  coverRequests: Map<string, Promise<string>>,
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

async function fetchLibraryOnce(
  target: MusicLibraryTarget,
  MetingClient: typeof Meting,
  budget: ResolutionBudget,
): Promise<{ songs: MetingLibrarySong[]; rawCount: number; metadata?: MusicLibraryMetadata }> {
  const client = new MetingClient(target.source).format(false) as unknown as MetingLibraryClient;
  attachBudget(client, budget);
  const internals = client as unknown as MetingInternals;
  const isNeteasePlaylist = target.source === "netease" && target.type === "playlist";
  const response = target.type === "song"
    ? await providerCall(() => client.song(target.id), remainingBudgetMs(budget))
    : target.type === "album"
      ? await providerCall(() => client.album(target.id), remainingBudgetMs(budget))
      : await providerCall(() => client.playlist(target.id), remainingBudgetMs(budget));
  if (isNeteasePlaylist) return parseNeteasePlaylistTracks(client, response, MetingClient, budget);
  return parseRawProviderTracks(target, response, internals.provider);
}

export async function resolveMetingLibrary(
  target: MusicLibraryTarget,
  MetingClient: typeof Meting = BoundedMeting,
  externalBudget?: ResolutionBudget,
): Promise<ResolvedMetingLibrary> {
  const ownsBudget = !externalBudget;
  const budget = externalBudget || createResolutionBudget(LIBRARY_RESOLUTION_BUDGET_MS, LIBRARY_REQUEST_TIMEOUT_MS);
  try {
    let fetched: { songs: MetingLibrarySong[]; rawCount: number; metadata?: MusicLibraryMetadata };
    try {
      fetched = await fetchLibraryOnce(target, MetingClient, budget);
    } catch (error) {
      if (!isRetryableProviderError(error) || remainingBudgetMs(budget) <= NETEASE_RETRY_DELAY_MS) throw error;
      await delay(NETEASE_RETRY_DELAY_MS, budget.signal);
      fetched = await fetchLibraryOnce(target, MetingClient, budget);
    }
    const { songs, rawCount, metadata } = fetched;
    const lyricIds = new Map<string, string>();
    const coverRequests = new Map<string, Promise<string>>();
    const coverClients = Array.from({ length: COVER_LOOKUP_CONCURRENCY }, () => {
      const coverClient = new MetingClient(target.source).format(true) as unknown as MetingLibraryClient;
      attachBudget(coverClient, budget);
      return coverClient;
    });
    const coverDeadlineAt = Math.min(Date.now() + COVER_LOOKUP_BUDGET_MS, budget.deadlineAt);
    const tracks = await mapWithConcurrency(songs, COVER_LOOKUP_CONCURRENCY, async (song, workerIndex): Promise<MusicLibraryTrack | null> => {
      if (!isObjectRecord(song)) return null;
      const id = String(song.url_id ?? song.id ?? "");
      if (!isProviderTrackId(target.source, id)) return null;
      const rawLyricId = String(song.lyric_id ?? id);
      lyricIds.set(id, isProviderTrackId(target.source, rawLyricId) ? rawLyricId : id);
      return {
        id,
        source: target.source,
        title: String(song.name || "未知曲目").trim().slice(0, 300),
        artist: normalizeArtist(song.artist),
        cover: await coverUrl(target.source, song, coverClients[workerIndex], coverDeadlineAt, coverRequests),
        src: libraryTrackEndpoint("audio", target, id),
        lyricUrl: libraryTrackEndpoint("lyrics", target, id),
      };
    });
    const normalized = tracks.filter((track): track is MusicLibraryTrack => track !== null);
    if (rawCount > 0 && normalized.length === 0) {
      throw new ProviderApiError(502, "音乐平台返回了无效曲目列表。", "music_provider_invalid", true);
    }
    return { result: { tracks: normalized, truncated: false }, lyricIds, ...(metadata ? { metadata } : {}) };
  } catch (error) {
    if (ownsBudget) budget.abort();
    throw asProviderApiError(error);
  }
}

type ParsedLibraryMetadata = MusicLibraryMetadata & { complete: boolean };

async function parseLibraryMetadata(
  target: MusicLibraryTarget,
  responseText: string,
  client: MetingLibraryClient,
  budget: ResolutionBudget,
): Promise<ParsedLibraryMetadata> {
  const response = asObject(parseMetingJson(responseText));
  let sourceTitle = "";
  let sourceMeta = "";
  let image = "";
  let complete = true;
  if (target.source === "netease") {
    if (Object.hasOwn(response, "code")) {
      const code = Number(response.code);
      if (code !== 200) {
        throw new ProviderApiError(502, "音乐平台返回了异常状态。", "music_provider_invalid", isRetryableNeteaseCode(code), code);
      }
    }
    const item = target.type === "song" ? firstObject(response.songs) : asObject(response[target.type]);
    const album = asObject(item.al);
    sourceTitle = safeText(item.name);
    if (target.type === "playlist") {
      const hasCreator = isObjectRecord(item.creator) && typeof item.creator.nickname === "string";
      const hasImage = typeof item.coverImgUrl === "string";
      complete = hasCreator && hasImage;
      sourceMeta = safeText(asObject(item.creator).nickname);
      image = safeProviderImage(item.coverImgUrl);
    } else {
      sourceMeta = joinNames(item.ar || item.artists || [item.artist]);
      image = safeProviderImage(item.coverImgUrl || item.picUrl || album.picUrl);
    }
    const pictureId = album.pic_str || album.pic;
    if (!image && pictureId && remainingBudgetMs(budget) > 0) {
      try {
        image = safeProviderImage(asObject(parseMetingJson(
          await providerCall(() => client.pic(String(pictureId), 600), remainingBudgetMs(budget)),
        )).url);
      } catch {
        image = "";
      }
    }
  } else {
    if (Object.hasOwn(response, "code") && Number(response.code) !== 0) {
      throw new ProviderApiError(502, "音乐平台返回了异常状态。", "music_provider_invalid", false);
    }
    const data = asObject(response.data);
    const item = target.type === "song"
      ? firstObject(response.data)
      : target.type === "album"
        ? asObject(data.getAlbumInfo || data.albumInfo || data)
        : firstObject(data.cdlist || response.cdlist);
    const album = asObject(item.album);
    sourceTitle = safeText(item.name || item.title || item.Falbum_name || item.dissname);
    sourceMeta = target.type === "playlist"
      ? safeText(item.nickname || asObject(item.creator).name)
      : joinNames(item.singer || item.singerInfo || data.singerInfo || item.singername)
        || safeText(asObject(data.getSingerInfo).Fsinger_name);
    image = safeProviderImage(item.logo || item.picUrl);
    const pictureId = target.type === "song" ? album.mid : target.type === "album" ? target.id : "";
    if (!image && pictureId && remainingBudgetMs(budget) > 0) {
      try {
        image = safeProviderImage(asObject(parseMetingJson(
          await providerCall(() => client.pic(String(pictureId), 600), remainingBudgetMs(budget)),
        )).url);
      } catch {
        image = "";
      }
    }
  }
  if (!sourceTitle) {
    throw new ProviderApiError(502, "音乐平台未返回音乐名称。", "music_provider_invalid", true);
  }
  return { sourceTitle, sourceMeta, image, complete };
}

function mergeMetadata(preferred: MusicLibraryMetadata, fallback: MusicLibraryMetadata): MusicLibraryMetadata {
  return {
    sourceTitle: preferred.sourceTitle || fallback.sourceTitle,
    sourceMeta: preferred.sourceMeta || fallback.sourceMeta,
    image: preferred.image || fallback.image,
  };
}

async function fetchLibraryMetadataOnce(
  target: MusicLibraryTarget,
  MetingClient: typeof Meting,
  budget: ResolutionBudget,
): Promise<MusicLibraryMetadata> {
  if (target.source === "netease" && target.type === "playlist") {
    const lightClient = new MetingClient(target.source).format(false) as unknown as MetingLibraryClient;
    attachBudget(lightClient, budget);
    const internals = lightClient as unknown as MetingInternals;
    if (internals.provider?.playlist && internals._exec) {
      const request = internals.provider.playlist(target.id);
      if (request.body && typeof request.body === "object" && !(request.body instanceof URLSearchParams)) {
        request.body = { ...(request.body as Record<string, unknown>), n: "0" };
        let lightResult: ParsedLibraryMetadata | null = null;
        try {
          const raw = await providerCall(() => internals._exec!.call(lightClient, request), remainingBudgetMs(budget));
          lightResult = await parseLibraryMetadata(target, raw, lightClient, budget);
          if (lightResult.complete) {
            return { sourceTitle: lightResult.sourceTitle, sourceMeta: lightResult.sourceMeta, image: lightResult.image };
          }
        } catch (error) {
          const rejectedNParam = error instanceof ProviderApiError && error.upstreamStatus === 400;
          if ((!isRetryableProviderError(error) && !rejectedNParam) || remainingBudgetMs(budget) <= 0) throw error;
        }
        // Always use a fresh client for the full playlist fallback so an unfinished
        // lightweight request can never share or overwrite client state.
        if (remainingBudgetMs(budget) > 0) {
          const fullClient = new MetingClient(target.source).format(false) as unknown as MetingLibraryClient;
          attachBudget(fullClient, budget);
          const fullRaw = await providerCall(() => fullClient.playlist(target.id), remainingBudgetMs(budget));
          const fullResult = await parseLibraryMetadata(target, fullRaw, fullClient, budget);
          const cleanFull = { sourceTitle: fullResult.sourceTitle, sourceMeta: fullResult.sourceMeta, image: fullResult.image };
          return lightResult ? mergeMetadata(cleanFull, lightResult) : cleanFull;
        }
        if (lightResult) {
          return { sourceTitle: lightResult.sourceTitle, sourceMeta: lightResult.sourceMeta, image: lightResult.image };
        }
      }
    }
  }
  const client = new MetingClient(target.source).format(false) as unknown as MetingLibraryClient;
  attachBudget(client, budget);
  const response = target.type === "song"
    ? await providerCall(() => client.song(target.id), remainingBudgetMs(budget))
    : target.type === "album"
      ? await providerCall(() => client.album(target.id), remainingBudgetMs(budget))
      : await providerCall(() => client.playlist(target.id), remainingBudgetMs(budget));
  const result = await parseLibraryMetadata(target, response, client, budget);
  return { sourceTitle: result.sourceTitle, sourceMeta: result.sourceMeta, image: result.image };
}

export async function resolveMetingLibraryMetadata(
  target: MusicLibraryTarget,
  MetingClient: typeof Meting = BoundedMeting,
): Promise<MusicLibraryMetadata> {
  const budget = createResolutionBudget(METADATA_RESOLUTION_BUDGET_MS, METADATA_ATTEMPT_TIMEOUT_MS);
  try {
    try {
      return await fetchLibraryMetadataOnce(target, MetingClient, budget);
    } catch (error) {
      if (!isRetryableProviderError(error) || remainingBudgetMs(budget) <= NETEASE_RETRY_DELAY_MS) throw error;
      await delay(NETEASE_RETRY_DELAY_MS, budget.signal);
      return await fetchLibraryMetadataOnce(target, MetingClient, budget);
    }
  } catch (error) {
    budget.abort();
    throw asProviderApiError(error);
  }
}
