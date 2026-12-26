import { getScrollBehavior, prefersReducedMotion } from "./navigation.ts";

const USER_SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
  "Spacebar",
]);

const SETTLE_IDLE_MS = 140;
const OBSERVE_WINDOW_MS = 2500;
const MAX_CORRECTIONS = 6;
const SHIFT_THRESHOLD_PX = 1.5;
const RESIZE_SHIFT_THRESHOLD_PX = 2;
const SCROLL_DIFF_THRESHOLD_PX = 2;

export interface HeadingScrollController {
  scrollToHeading: (id: string) => boolean;
  cancel: () => void;
}

export function createArticleHeadingScroller(): HeadingScrollController {
  let activeCleanup: (() => void) | null = null;

  const cancel = () => {
    const cleanup = activeCleanup;
    activeCleanup = null;
    cleanup?.();
  };

  const scrollToHeading = (id: string): boolean => {
    cancel();
    if (typeof document === "undefined" || typeof window === "undefined") return false;
    const target = document.getElementById(id);
    if (!target) return false;

    let cancelled = false;
    let settled = false;
    let corrections = 0;
    let settleTimer = 0;
    let windowTimer = 0;
    let settleFrame = 0;
    let resizeFrame = 0;
    let resizePending = false;
    let resizeObserver: ResizeObserver | null = null;

    const reducedMotion = prefersReducedMotion();
    const scrollMarginTop = Number.parseFloat(getComputedStyle(target).scrollMarginTop) || 90;
    const initialDocTop = target.getBoundingClientRect().top + window.scrollY;
    let lastCorrectedDocTop = initialDocTop;

    const handleUserKey = (event: KeyboardEvent) => {
      if (USER_SCROLL_KEYS.has(event.key)) cancel();
    };
    const handleScrollActivity = () => {
      if (settled) return;
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(onSettle, SETTLE_IDLE_MS);
    };
    const handleScrollEnd = () => {
      if (!settled) onSettle();
    };

    const listeners: Array<readonly [EventTarget, string, EventListener, AddEventListenerOptions?]> = [
      [window, "wheel", cancel, { passive: true }],
      [window, "touchstart", cancel, { passive: true }],
      [window, "touchmove", cancel, { passive: true }],
      [window, "pointerdown", cancel, { passive: true }],
      [window, "keydown", handleUserKey as EventListener],
      [window, "fonscape:navigate", cancel],
      [window, "popstate", cancel],
      [window, "scroll", handleScrollActivity, { passive: true }],
      [window, "scrollend", handleScrollEnd, { passive: true }],
    ];

    const cleanup = () => {
      if (cancelled) return;
      cancelled = true;
      window.clearTimeout(settleTimer);
      window.clearTimeout(windowTimer);
      window.cancelAnimationFrame(settleFrame);
      window.cancelAnimationFrame(resizeFrame);
      resizeObserver?.disconnect();
      resizeObserver = null;
      for (const [emitter, type, listener, options] of listeners) {
        emitter.removeEventListener(type, listener, options);
      }
      if (activeCleanup === cleanup) activeCleanup = null;
    };

    const applyCorrectionIfNeeded = (threshold: number) => {
      if (cancelled || corrections >= MAX_CORRECTIONS || !target.isConnected) return;
      const currentDocTop = target.getBoundingClientRect().top + window.scrollY;
      if (Math.abs(currentDocTop - lastCorrectedDocTop) <= threshold) return;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const desiredY = Math.max(0, Math.min(currentDocTop - scrollMarginTop, maxScroll));
      lastCorrectedDocTop = currentDocTop;
      if (Math.abs(window.scrollY - desiredY) <= SCROLL_DIFF_THRESHOLD_PX) return;
      corrections += 1;
      window.scrollTo({ top: desiredY, behavior: "instant" });
    };

    const onSettle = () => {
      if (cancelled || settled) return;
      settled = true;
      window.clearTimeout(settleTimer);
      window.removeEventListener("scroll", handleScrollActivity);
      window.removeEventListener("scrollend", handleScrollEnd);
      applyCorrectionIfNeeded(SHIFT_THRESHOLD_PX);
    };

    const scheduleResizeCheck = () => {
      if (cancelled || !settled || corrections >= MAX_CORRECTIONS || resizePending) return;
      resizePending = true;
      resizeFrame = window.requestAnimationFrame(() => {
        resizePending = false;
        resizeFrame = 0;
        applyCorrectionIfNeeded(RESIZE_SHIFT_THRESHOLD_PX);
      });
    };

    activeCleanup = cleanup;
    for (const [emitter, type, listener, options] of listeners) {
      emitter.addEventListener(type, listener, options);
    }

    target.scrollIntoView({ behavior: getScrollBehavior(reducedMotion), block: "start" });

    if (reducedMotion) {
      settleFrame = window.requestAnimationFrame(onSettle);
    } else {
      settleTimer = window.setTimeout(onSettle, SETTLE_IDLE_MS);
    }

    const prose = document.querySelector(".article-prose");
    if (prose && typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(scheduleResizeCheck);
      resizeObserver.observe(prose);
    }

    document.fonts?.ready?.then(() => {
      if (cancelled || !settled) return;
      applyCorrectionIfNeeded(RESIZE_SHIFT_THRESHOLD_PX);
    }).catch(() => {});

    windowTimer = window.setTimeout(cleanup, OBSERVE_WINDOW_MS);
    return true;
  };

  return { scrollToHeading, cancel };
}

const sharedHeadingScroller = createArticleHeadingScroller();

export function scrollToArticleHeading(id: string): boolean {
  return sharedHeadingScroller.scrollToHeading(id);
}

export function cancelArticleHeadingScroll(): void {
  sharedHeadingScroller.cancel();
}
