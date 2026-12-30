import { useEffect, useState } from "react";
import type { RefObject } from "react";
import { preloadAccount, preloadDialogs, preloadRouteContent, preloadRouteModule } from "./appRoutes.tsx";
import { getGlassBackground, pathVariant, preloadHeroAssets, PRIMARY_HERO_PATHS } from "./heroImages.ts";
import { isApplicationRoute } from "./routes.ts";
import { isSiteRouteEnabled } from "./sectionAvailability.ts";
import { siteConfig } from "./siteConfig.ts";

declare global {
  interface Navigator {
    connection?: { saveData?: boolean; effectiveType?: string };
  }
}

export function useRoutePreloading(route: string, routeRef: RefObject<{ path: string; query: string }>) {
  const [glassBackground, setGlassBackground] = useState(() => getGlassBackground(route));

  useEffect(() => {
    let cancelled = false;
    let idleId: number | null = null;
    let timerId: number | null = null;
    const connection = navigator.connection;
    if (connection?.saveData || /^(?:slow-)?2g$/u.test(connection?.effectiveType || "")) return undefined;
    const warmFrequentSurfaces = () => {
      if (cancelled) return;
      preloadDialogs();
      if (!siteConfig.showCommunity) return;
      if ("requestIdleCallback" in (window as Partial<Window>)) idleId = window.requestIdleCallback(() => { if (!cancelled) void preloadAccount(); }, { timeout: 1800 });
      else timerId = window.setTimeout(() => { if (!cancelled) void preloadAccount(); }, 500);
    };
    const scheduleWarm = () => {
      if (cancelled) return;
      if ("requestIdleCallback" in (window as Partial<Window>)) idleId = window.requestIdleCallback(warmFrequentSurfaces, { timeout: 1600 });
      else timerId = window.setTimeout(warmFrequentSurfaces, 700);
    };
    if (document.readyState === "complete") {
      scheduleWarm();
    } else {
      window.addEventListener("load", scheduleWarm, { once: true });
    }
    return () => {
      cancelled = true;
      window.removeEventListener("load", scheduleWarm);
      if (idleId !== null) window.cancelIdleCallback?.(idleId);
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [routeRef]);

  useEffect(() => {
    const background = getGlassBackground(route);
    setGlassBackground(background);
    preloadHeroAssets(route, window.matchMedia("(max-width:760px)").matches, "high");
  }, [route]);

  useEffect(() => {
    let cancelled = false;
    let idleId: number | null = null;
    let timerId: number | null = null;
    let loaded = document.readyState === "complete";
    const isCompactViewport = () => window.matchMedia("(max-width:760px)").matches;
    const currentVariant = pathVariant(routeRef.current.path);
    const pendingPaths = PRIMARY_HERO_PATHS.filter((path) => isSiteRouteEnabled(path, siteConfig) && pathVariant(path) !== currentVariant);
    let lastIntentAt = 0;
    let warming = false;
    const preloadLinkedRoute = (event: Event) => {
      const anchor = (event.target as Element).closest?.("a[href]");
      if (!anchor) return;
      if (event.type === "pointerover" && (event as PointerEvent).relatedTarget && anchor.contains((event as PointerEvent).relatedTarget as Node)) return;
      const href = anchor.getAttribute("href");
      if (!href || href.startsWith("#")) return;
      let url;
      try { url = new URL(href, window.location.href); } catch { return; }
      if (url.origin !== window.location.origin || !isApplicationRoute(url.pathname)) return;
      const path = `${url.pathname}${url.search}`;
      if (!isSiteRouteEnabled(path, siteConfig)) return;
      lastIntentAt = performance.now();
      const strongIntent = event.type === "pointerdown" || event.type === "touchstart";
      void preloadHeroAssets(path, isCompactViewport(), strongIntent ? "high" : "low");
      void preloadRouteModule(path).catch(() => {});
      if (strongIntent) void preloadRouteContent(path);
    };
    const scheduleNext = () => {
      if (cancelled || !loaded || pendingPaths.length === 0 || warming) return;
      if ("requestIdleCallback" in (window as Partial<Window>)) {
        idleId = window.requestIdleCallback(loadNext, { timeout: 3000 });
      } else {
        timerId = window.setTimeout(loadNext, 900);
      }
    };
    const loadNext = () => {
      idleId = null;
      timerId = null;
      if (cancelled || warming) return;
      const remaining = 900 - (performance.now() - lastIntentAt);
      if (remaining > 0) {
        timerId = window.setTimeout(loadNext, Math.ceil(remaining));
        return;
      }
      const path = pendingPaths.shift();
      if (!path) return;
      if (pathVariant(path) === pathVariant(routeRef.current.path)) {
        scheduleNext();
        return;
      }
      warming = true;
      void preloadHeroAssets(path, isCompactViewport(), "low").finally(() => {
        warming = false;
        scheduleNext();
      });
    };
    const handleLoad = () => {
      loaded = true;
      scheduleNext();
    };
    const connection = navigator.connection;
    const shouldWarm = !connection?.saveData && !/^(?:slow-)?2g$/u.test(connection?.effectiveType || "");
    if (shouldWarm) {
      if (loaded) scheduleNext();
      else window.addEventListener("load", handleLoad, { once: true });
    }
    document.addEventListener("pointerover", preloadLinkedRoute, { passive: true });
    document.addEventListener("pointerdown", preloadLinkedRoute, { passive: true });
    document.addEventListener("focusin", preloadLinkedRoute);
    if (!("PointerEvent" in (window as Partial<Window>))) document.addEventListener("touchstart", preloadLinkedRoute, { passive: true });
    return () => {
      cancelled = true;
      window.removeEventListener("load", handleLoad);
      if (idleId !== null) window.cancelIdleCallback?.(idleId);
      if (timerId !== null) window.clearTimeout(timerId);
      document.removeEventListener("pointerover", preloadLinkedRoute);
      document.removeEventListener("pointerdown", preloadLinkedRoute);
      document.removeEventListener("focusin", preloadLinkedRoute);
      if (!("PointerEvent" in (window as Partial<Window>))) document.removeEventListener("touchstart", preloadLinkedRoute);
    };
  }, [routeRef]);

  return glassBackground;
}
