import { useCallback, useRef, useState } from "react";
import type { ContentStat, ContentType } from "./types.ts";

type ContentStats = Record<ContentType, Record<string, ContentStat>>;
type StatsTarget = { type: ContentType; slug: string };

export function useContentStats() {
  const [contentStats, setContentStats] = useState<ContentStats>({ post: {}, poem: {}, music: {} });
  const requestedStatsRef = useRef(new Set<string>());

  const requestContentStats = useCallback(async (targets: StatsTarget[]) => {
    const pending = [...new Map((targets || []).map((target) => [`${target.type}:${target.slug}`, target])).entries()]
      .filter(([key]) => !requestedStatsRef.current.has(key));
    pending.forEach(([key]) => requestedStatsRef.current.add(key));
    for (let index = 0; index < pending.length; index += 100) {
      const batch = pending.slice(index, index + 100);
      const parameters = new URLSearchParams();
      batch.forEach(([key]) => parameters.append("target", key));
      try {
        const response = await fetch(`/api/content/stats?${parameters}`, { headers: { Accept: "application/json" } });
        if (!response.ok) throw new Error("stats failed");
        const result = await response.json() as { stats?: Partial<ContentStats> };
        setContentStats((current) => {
          const next = { ...current };
          for (const [type, entries] of Object.entries(result.stats || {}) as [ContentType, Record<string, ContentStat>][]) next[type] = { ...(next[type] || {}), ...entries };
          return next;
        });
      } catch {
        batch.forEach(([key]) => requestedStatsRef.current.delete(key));
      }
    }
  }, []);

  const updateCommentStats = useCallback((type: ContentType, slug: string, comments?: number) => {
    const key = `${type}:${slug}`;
    if (!Number.isFinite(comments)) {
      requestedStatsRef.current.delete(key);
      return;
    }
    requestedStatsRef.current.add(key);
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
    if (sessionStorage.getItem(storageKey)) return;
    sessionStorage.setItem(storageKey, "1");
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
          [slug]: { ...(current[type]?.[slug] || {}), views: result.views },
        },
      }));
    } catch {
      sessionStorage.removeItem(storageKey);
    }
  }, []);

  return { contentStats, requestContentStats, updateCommentStats, recordContentView };
}
