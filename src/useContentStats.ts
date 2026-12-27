import { useCallback, useRef, useState } from "react";
import { readStorage, writeStorage } from "./browserStorage.ts";
import type { ContentStat, ContentType } from "./types.ts";

type ContentStats = Record<ContentType, Record<string, ContentStat>>;
type StatsTarget = { type: ContentType; slug: string };

export function useContentStats() {
  const [contentStats, setContentStats] = useState<ContentStats>({ post: {}, poem: {}, music: {} });
  const requestedStatsRef = useRef(new Map<string, symbol>());
  const viewedRef = useRef(new Set<string>());

  const requestContentStats = useCallback(async (targets: StatsTarget[]) => {
    const pending = [...new Map((targets || []).map((target) => [`${target.type}:${target.slug}`, target])).entries()]
      .filter(([key]) => !requestedStatsRef.current.has(key));
    const request = Symbol("stats");
    pending.forEach(([key]) => requestedStatsRef.current.set(key, request));
    for (let index = 0; index < pending.length; index += 100) {
      const batch = pending.slice(index, index + 100);
      const parameters = new URLSearchParams();
      batch.forEach(([key]) => parameters.append("target", key));
      try {
        const response = await fetch(`/api/content/stats?${parameters}`, { headers: { Accept: "application/json" } });
        if (!response.ok) throw new Error("stats failed");
        const result = await response.json() as { stats?: Partial<ContentStats> };
        // Views only increase. A newer comment total can also be lower after a deletion.
        const updates = batch.map(([key, { type, slug }]) => ({
          type, slug, entry: result.stats?.[type]?.[slug],
          acceptComments: requestedStatsRef.current.get(key) === request,
        }));
        setContentStats((current) => {
          const next = { ...current };
          for (const { type, slug, entry, acceptComments } of updates) {
            if (!entry) continue;
            if (next[type] === current[type]) next[type] = { ...current[type] };
            const previous = current[type][slug];
            next[type][slug] = {
              views: Math.max(previous?.views ?? 0, entry.views ?? 0),
              comments: acceptComments ? entry.comments : previous?.comments,
            };
          }
          return next;
        });
      } catch {
        for (const [key] of batch) {
          if (requestedStatsRef.current.get(key) === request) requestedStatsRef.current.delete(key);
        }
      }
    }
  }, []);

  const updateCommentStats = useCallback((type: ContentType, slug: string, comments?: number) => {
    const key = `${type}:${slug}`;
    if (!Number.isFinite(comments)) {
      requestedStatsRef.current.delete(key);
      return;
    }
    requestedStatsRef.current.set(key, Symbol("comments"));
    setContentStats((current) => ({
      ...current,
      [type]: {
        ...(current[type] || {}),
        [slug]: { ...(current[type]?.[slug] || {}), comments: Number(comments) },
      },
    }));
  }, []);

  const recordContentView = useCallback(async (type: ContentType, slug: string) => {
    const storageKey = `fonscape:view:${type}:${slug}`;
    if (viewedRef.current.has(storageKey) || readStorage("sessionStorage", storageKey)) return;
    viewedRef.current.add(storageKey);
    writeStorage("sessionStorage", storageKey, "1");
    try {
      const response = await fetch("/api/content/view", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ type, slug }),
      });
      if (!response.ok) throw new Error("view failed");
      const result = await response.json() as { views: number };
      setContentStats((current) => ({
        ...current,
        [type]: {
          ...(current[type] || {}),
          [slug]: { ...current[type][slug], views: Math.max(current[type][slug]?.views ?? 0, result.views) },
        },
      }));
    } catch {
      viewedRef.current.delete(storageKey);
      writeStorage("sessionStorage", storageKey, null);
    }
  }, []);

  return { contentStats, requestContentStats, updateCommentStats, recordContentView };
}
