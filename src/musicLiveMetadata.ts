import { useCallback, useEffect, useSyncExternalStore } from "react";
import { createTimeoutSignal } from "./abortSignal.ts";
import { parseMetingLibraryUrl } from "./musicSources.ts";
import type { MusicLibraryTarget } from "./musicTypes.ts";
import type { MusicLiveMetadataField } from "./types.ts";

export interface LiveMusicMetadataPayload {
  sourceTitle: string;
  sourceMeta: string;
  image: string;
}

type LiveMetadataEntry = {
  url?: string;
  sourceTitle: string;
  sourceMeta?: string;
  image?: string;
  liveMetadata?: readonly MusicLiveMetadataField[];
};

const LIVE_METADATA_TTL_MS = 60 * 1000;
const LIVE_METADATA_TIMEOUT_MS = 8000;
const MAX_CONCURRENT_METADATA_FETCHES = 4;
const ADMISSION_RETRY_DELAY_MS = 350;

const metadataCache = new Map<string, { expiresAt: number; value: LiveMusicMetadataPayload }>();
const storeValues = new Map<string, LiveMusicMetadataPayload>();
const listenersByKey = new Map<string, Set<() => void>>();
const inFlightRequests = new Map<string, Promise<LiveMusicMetadataPayload | null>>();
const queue: Array<() => void> = [];
let activeFetches = 0;
let cacheGeneration = 0;

function targetKey(target: MusicLibraryTarget): string {
  return `${target.source}:${target.type}:${target.id}`;
}

function readCachedMetadata(key: string): LiveMusicMetadataPayload | null {
  const cached = metadataCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    metadataCache.delete(key);
    return null;
  }
  return cached.value;
}

function notifyKey(key: string): void {
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  listeners.forEach((listener) => listener());
}

function subscribeKey(key: string, listener: () => void): () => void {
  if (!key) return () => {};
  let listeners = listenersByKey.get(key);
  if (!listeners) {
    listeners = new Set();
    listenersByKey.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) {
      listenersByKey.delete(key);
      if (!readCachedMetadata(key)) storeValues.delete(key);
    }
  };
}

function runWithConcurrency<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      activeFetches += 1;
      void task().then(resolve, reject).finally(() => {
        activeFetches -= 1;
        const next = queue.shift();
        if (next) next();
      });
    };
    if (activeFetches < MAX_CONCURRENT_METADATA_FETCHES) start();
    else queue.push(start);
  });
}

function parseFreshTtlMs(headers: Headers): number {
  const cacheControl = (headers.get("Cache-Control") || "").toLowerCase();
  if (cacheControl.includes("no-store")) return 0;
  const ageRaw = Number(headers.get("Age") || "0");
  const ageSec = Number.isFinite(ageRaw) && ageRaw > 0 ? ageRaw : 0;

  const explicitFreshHeader = headers.get("X-Fonscape-Fresh-Seconds");
  let baseSec: number | null = null;
  if (explicitFreshHeader !== null && explicitFreshHeader.trim() !== "") {
    const parsed = Number(explicitFreshHeader);
    if (Number.isFinite(parsed) && parsed >= 0) baseSec = parsed;
  }
  if (baseSec === null) {
    const sMaxAge = cacheControl.match(/\bs-maxage=(\d+)\b/u);
    if (sMaxAge) baseSec = Number(sMaxAge[1]);
    else {
      const maxAge = cacheControl.match(/\bmax-age=(\d+)\b/u);
      if (maxAge) baseSec = Number(maxAge[1]);
    }
  }
  if (baseSec === null) return LIVE_METADATA_TTL_MS;
  return Math.min(LIVE_METADATA_TTL_MS, Math.max(0, (baseSec - ageSec) * 1000));
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function fetchLiveMusicMetadata(target: MusicLibraryTarget): Promise<LiveMusicMetadataPayload | null> {
  const key = targetKey(target);
  const cached = readCachedMetadata(key);
  if (cached) return Promise.resolve(cached);
  const pending = inFlightRequests.get(key);
  if (pending) return pending;

  const generation = cacheGeneration;
  const query = new URLSearchParams({ source: target.source, type: target.type, id: target.id });
  const request = runWithConcurrency(async () => {
    if (generation !== cacheGeneration) return null;
    try {
      let data: Partial<LiveMusicMetadataPayload> | null = null;
      let headers: Headers | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) await wait(ADMISSION_RETRY_DELAY_MS);
        const timeout = createTimeoutSignal(LIVE_METADATA_TIMEOUT_MS);
        try {
          const response = await fetch(`/api/music/library/metadata?${query}`, {
            signal: timeout.signal,
          });
          if (attempt === 0 && (response.status === 503 || response.status === 429)) {
            await response.body?.cancel?.().catch(() => {});
            continue;
          }
          if (!response.ok) {
            await response.body?.cancel?.().catch(() => {});
            return null;
          }
          headers = response.headers;
          data = await response.json() as Partial<LiveMusicMetadataPayload> | null;
          break;
        } finally {
          timeout.cleanup();
        }
      }
      if (!data || typeof data !== "object" || !headers) return null;
      const value: LiveMusicMetadataPayload = {
        sourceTitle: typeof data.sourceTitle === "string" ? data.sourceTitle.trim() : "",
        sourceMeta: typeof data.sourceMeta === "string" ? data.sourceMeta.trim() : "",
        image: typeof data.image === "string" ? data.image.trim() : "",
      };
      if (!value.sourceTitle && !value.sourceMeta && !value.image) return null;
      if (generation === cacheGeneration) {
        storeValues.set(key, value);
        const ttlMs = parseFreshTtlMs(headers);
        if (ttlMs > 0) {
          metadataCache.set(key, { expiresAt: Date.now() + ttlMs, value });
        } else {
          metadataCache.delete(key);
        }
        notifyKey(key);
      }
      return value;
    } catch {
      return null;
    } finally {
      if (generation === cacheGeneration) inFlightRequests.delete(key);
    }
  });

  inFlightRequests.set(key, request);
  return request;
}

export function mergeLiveMusicMetadata(
  entry: LiveMetadataEntry,
  live: LiveMusicMetadataPayload | null,
  fields: readonly MusicLiveMetadataField[] | undefined,
): { sourceTitle: string; sourceMeta?: string; image?: string } {
  const base = {
    sourceTitle: entry.sourceTitle,
    sourceMeta: entry.sourceMeta,
    image: entry.image,
  };
  if (!live || !fields?.length) return base;
  return {
    sourceTitle: fields.includes("sourceTitle") && live.sourceTitle ? live.sourceTitle : entry.sourceTitle,
    sourceMeta: fields.includes("sourceMeta") && live.sourceMeta ? live.sourceMeta : entry.sourceMeta,
    image: fields.includes("image") && live.image ? live.image : entry.image,
  };
}

export function resetMusicLiveMetadataCache(): void {
  cacheGeneration += 1;
  metadataCache.clear();
  storeValues.clear();
  inFlightRequests.clear();
  const pending = queue.splice(0);
  pending.forEach((run) => run());
  listenersByKey.forEach((listeners) => listeners.forEach((notify) => notify()));
}

const getServerSnapshot = () => null;

export function useMusicLiveMetadata(entry: LiveMetadataEntry): { sourceTitle: string; sourceMeta?: string; image?: string } {
  const fields = entry.liveMetadata;
  const target = fields?.length ? parseMetingLibraryUrl(entry.url) : null;
  const playlistTarget = target?.type === "playlist" ? target : null;
  const key = playlistTarget ? targetKey(playlistTarget) : "";
  const playlistSource = playlistTarget?.source;
  const playlistType = playlistTarget?.type;
  const playlistId = playlistTarget?.id;

  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeKey(key, onStoreChange),
    [key],
  );
  const getSnapshot = useCallback(() => {
    if (!key) return null;
    const cached = readCachedMetadata(key);
    if (cached) return cached;
    return listenersByKey.has(key) ? (storeValues.get(key) || null) : null;
  }, [key]);

  const activeLive = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    if (!playlistSource || !playlistType || !playlistId || !key) return undefined;
    const refresh = () => {
      void fetchLiveMusicMetadata({ source: playlistSource, type: playlistType, id: playlistId });
    };
    refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible" && !readCachedMetadata(key)) refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [key, playlistSource, playlistType, playlistId]);

  return mergeLiveMusicMetadata(entry, activeLive, fields);
}
