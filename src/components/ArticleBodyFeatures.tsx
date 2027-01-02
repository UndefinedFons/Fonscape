import { Children, cloneElement, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BookmarkSimple } from "@phosphor-icons/react/BookmarkSimple";
import { FrameCorners } from "@phosphor-icons/react/FrameCorners";
import { Info } from "@phosphor-icons/react/Info";
import { Lightbulb } from "@phosphor-icons/react/Lightbulb";
import { Minus } from "@phosphor-icons/react/Minus";
import { Plus } from "@phosphor-icons/react/Plus";
import { Prohibit } from "@phosphor-icons/react/Prohibit";
import { Quotes } from "@phosphor-icons/react/Quotes";
import { Warning } from "@phosphor-icons/react/Warning";
import { X } from "@phosphor-icons/react/X";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";
import type { Icon as PhosphorIcon } from "@phosphor-icons/react";
import type { Mermaid, RenderResult } from "mermaid";
import { parseAlertMarker, stripAlertMarker } from "../content/richFeatures.ts";
import { sanitizeMermaidSvg } from "../content/mermaidSvg.ts";
import { useModalFocus } from "../useModalFocus.ts";
import { getMermaidBaseThemeCSS, getMermaidThemeVariables } from "./mermaidTheme.ts";

type AlertType = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";

const ALERT_ICONS: Record<AlertType, PhosphorIcon> = {
  NOTE: Info,
  TIP: Lightbulb,
  IMPORTANT: BookmarkSimple,
  WARNING: Warning,
  CAUTION: Prohibit,
};
const MAX_MERMAID_SOURCE_LENGTH = 12000;
const MAX_MERMAID_SVG_CACHE = 32;
const MIN_LIGHTBOX_SCALE = 0.3;
const MAX_LIGHTBOX_SCALE = 4;
const WIDE_MERMAID_THRESHOLD = 750;
const INLINE_VIEWBOX_PADDING = 12;
const CSS_THEMED_MERMAID_TYPES = /^\s*(?:flowchart|graph|sequenceDiagram)\b/mu;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseSvgDimensions(svg: string): { width: number; height: number } {
  const viewBoxMatch = svg.match(/\bviewBox\s*=\s*["']([^"']+)["']/iu);
  if (viewBoxMatch) {
    const parts = viewBoxMatch[1].trim().split(/[\s,]+/u).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const widthMatch = svg.match(/\bwidth\s*=\s*["']([\d.]+)(?:px)?["']/iu);
  const heightMatch = svg.match(/\bheight\s*=\s*["']([\d.]+)(?:px)?["']/iu);
  const width = widthMatch ? Number(widthMatch[1]) : 800;
  const height = heightMatch ? Number(heightMatch[1]) : 500;
  return {
    width: Number.isFinite(width) && width > 0 ? width : 800,
    height: Number.isFinite(height) && height > 0 ? height : 500,
  };
}

function scopeModalMermaidSvg(svg: string, id: string): string {
  const baseId = `fonscape-mermaid-${id}`;
  return svg.replaceAll(baseId, `${baseId}-modal`);
}

export function mermaidNeedsThemeRerender(source: string): boolean {
  const firstLine = source.split(/\r?\n/u).find((line) => {
    const trimmed = line.trim();
    return trimmed && !trimmed.startsWith("%%");
  }) || "";
  return !CSS_THEMED_MERMAID_TYPES.test(firstLine);
}

function readCachedMermaidSvg(cache: Map<string, string>, key: string): string | undefined {
  const cached = cache.get(key);
  if (cached !== undefined) {
    cache.delete(key);
    cache.set(key, cached);
  }
  return cached;
}

function writeCachedMermaidSvg(cache: Map<string, string>, key: string, svg: string): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, svg);
  if (cache.size > MAX_MERMAID_SVG_CACHE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
}
interface MarkdownNode {
  type?: string;
  tagName?: string;
  value?: string;
  children?: MarkdownNode[];
}
let mermaidModulePromise: Promise<Mermaid> | undefined;
let mermaidRenderQueue: Promise<unknown> = Promise.resolve();

function getFirstBlockquoteText(node: MarkdownNode | null | undefined): string {
  const firstParagraph = node?.children?.find((child) => child?.type === "element" && child?.tagName === "p");
  if (!Array.isArray(firstParagraph?.children)) return "";
  return firstParagraph.children.map((child) => child?.type === "text" ? child.value : "").join("");
}

export function getArticleAlert(node: unknown) {
  return parseAlertMarker(getFirstBlockquoteText(node as MarkdownNode | null | undefined));
}

function removeAlertFromChildren(children: ReactNode): ReactNode[] {
  const items = Children.toArray(children);
  const firstIndex = items.findIndex((item) => isValidElement(item));
  const first = firstIndex >= 0 ? items[firstIndex] : null;
  if (!isValidElement<{ children?: ReactNode }>(first)) return items;
  const firstChildren = Children.toArray(first.props.children);
  let markerRemoved = false;
  const nextChildren = firstChildren.flatMap((child) => {
    if (typeof child !== "string" || markerRemoved) return [child];
    const next = stripAlertMarker(child);
    markerRemoved = next !== child;
    return next ? [next] : [];
  });
  if (!markerRemoved) return items;
  let trimmedChildren = nextChildren;
  while (trimmedChildren.length > 0 && (
    (typeof trimmedChildren[0] === "string" && !trimmedChildren[0].trim())
    || (isValidElement(trimmedChildren[0]) && trimmedChildren[0].type === "br")
  )) {
    trimmedChildren = trimmedChildren.slice(1);
  }
  if (trimmedChildren.length === 0) {
    return items.filter((_, index) => index !== firstIndex);
  }
  const nextFirst = cloneElement<{ children?: ReactNode }>(first, {}, trimmedChildren);
  return items.map((item, index) => index === firstIndex ? nextFirst : item);
}

export function ArticleBlockquote({ children, node }: { children?: ReactNode; node?: unknown }) {
  const alert = getArticleAlert(node);
  if (!alert) {
    return <blockquote className="article-callout article-quote"><header><Quotes size={20} weight="duotone" aria-hidden="true" /></header><div>{children}</div></blockquote>;
  }
  const Icon = ALERT_ICONS[alert.type] || Info;
  const body = removeAlertFromChildren(children);
  return <blockquote className={`article-callout article-callout--${alert.className}`} aria-label={alert.label}>
    <header><Icon size={20} weight="duotone" aria-hidden="true" /><strong>{alert.label}</strong></header>
    <div>{body}</div>
  </blockquote>;
}

function loadMermaid(): Promise<Mermaid> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import("mermaid").then((module) => module.default || module);
    mermaidModulePromise = mermaidModulePromise.catch((error) => {
      mermaidModulePromise = undefined;
      throw error;
    });
  }
  return mermaidModulePromise;
}

function currentDocumentTheme(): "dark" | "light" {
  return typeof document !== "undefined" && document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function useDocumentTheme(enabled: boolean): "dark" | "light" {
  const [theme, setTheme] = useState(currentDocumentTheme);
  useEffect(() => {
    if (!enabled) return undefined;
    const root = document.documentElement;
    const update = () => setTheme(currentDocumentTheme());
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, [enabled]);
  return theme;
}

async function loadMermaidMathStyles(source: string): Promise<void> {
  await import("katex/dist/katex.min.css");
  if (!document.fonts) return;
  const { default: katex } = await import("katex");
  const flowchart = /^\s*(?:flowchart|graph)\b/mu.test(source);
  const probe = document.createElement("div");
  probe.id = "katex-temp";
  probe.style.cssText = "position:fixed;inset:0;visibility:hidden;pointer-events:none;overflow:hidden;";
  probe.innerHTML = [...source.matchAll(/\$\$([\s\S]+?)\$\$/gu)].map((match) => katex.renderToString(
    flowchart ? match[1].replace(/\\\\/gu, "\\") : match[1],
    { displayMode: true, output: "html", throwOnError: false, trust: false },
  )).join("");
  document.body.appendChild(probe);
  try {
    // Trigger only the fonts used by these formulas before Mermaid measures them.
    probe.getBoundingClientRect();
    await document.fonts.ready;
  } finally {
    probe.remove();
  }
}

function renderMermaid(mermaid: Mermaid, id: string, source: string, theme: "dark" | "light"): Promise<RenderResult> {
  const task = mermaidRenderQueue.then(async () => {
    const themeVariables = getMermaidThemeVariables(theme);
    const mathLabels = /\$\$[\s\S]+?\$\$/u.test(source);
    const horizontalFlowchart = /^\s*(?:flowchart|graph)\s+(?:LR|RL)\b/mu.test(source);
    if (mathLabels) await loadMermaidMathStyles(source);
    const mathThemeCSS = !mathLabels ? "" : horizontalFlowchart ? `
        .edgeLabel:has(.katex) .label { transform-box: fill-box; translate: 0 calc(-50% - 4px); }
        .edgeLabel:has(.katex), .edgeLabel:has(.katex) .labelBkg, .edgeLabel:has(.katex) p { background: transparent; border: 0; box-shadow: none; padding: 0; }
      ` : `.edgeLabel:has(.katex) .labelBkg { background-color: var(--mermaid-edge-label-fill); }`;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      maxTextSize: MAX_MERMAID_SOURCE_LENGTH,
      maxEdges: 1000,
      htmlLabels: true,
      forceLegacyMathML: mathLabels,
      theme: "base",
      themeVariables,
      themeCSS: `${getMermaidBaseThemeCSS()}\n${mathThemeCSS}`,
      flowchart: {
        useMaxWidth: true,
        htmlLabels: true,
        curve: "basis",
        padding: 16,
        nodeSpacing: 22,
        rankSpacing: 52,
        subGraphTitleMargin: { top: 12, bottom: 12 },
      },
      sequence: { useMaxWidth: true },
    });
    return mermaid.render(id, source);
  });
  mermaidRenderQueue = task.catch(() => undefined);
  return task;
}

interface MermaidLightboxProps {
  svg: string;
  returnFocusRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
}

interface ContentMetrics {
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
}

const NON_VISUAL_SVG_TAGS = new Set(["defs", "style", "title", "desc", "metadata"]);

function measureSvgContentBounds(svgEl: SVGSVGElement): { minX: number; minY: number; width: number; height: number } | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let useScreenCtm = false;
  let rootInverse: DOMMatrix | null = null;
  try {
    const screenCtm = typeof svgEl.getScreenCTM === "function" ? svgEl.getScreenCTM() : null;
    if (screenCtm) {
      useScreenCtm = true;
      rootInverse = screenCtm.inverse();
    } else if (typeof svgEl.getCTM === "function") {
      const ctm = svgEl.getCTM();
      if (ctm) rootInverse = ctm.inverse();
    }
  } catch {
    rootInverse = null;
  }
  for (const child of svgEl.children) {
    if (NON_VISUAL_SVG_TAGS.has(child.localName.toLowerCase())) continue;
    if (typeof (child as SVGGraphicsElement).getBBox !== "function") continue;
    const graphicsChild = child as SVGGraphicsElement;
    try {
      const bbox = graphicsChild.getBBox();
      if (Number.isFinite(bbox.x) && Number.isFinite(bbox.y) && bbox.width > 0 && bbox.height > 0) {
        let rel: DOMMatrix | null = null;
        if (rootInverse) {
          try {
            const childCtm = useScreenCtm
              ? (typeof graphicsChild.getScreenCTM === "function" ? graphicsChild.getScreenCTM() : null)
              : (typeof graphicsChild.getCTM === "function" ? graphicsChild.getCTM() : null);
            if (childCtm) rel = rootInverse.multiply(childCtm);
          } catch {
            rel = null;
          }
        }
        const corners = [
          [bbox.x, bbox.y],
          [bbox.x + bbox.width, bbox.y],
          [bbox.x, bbox.y + bbox.height],
          [bbox.x + bbox.width, bbox.y + bbox.height],
        ];
        for (const [px, py] of corners) {
          const tx = rel ? rel.a * px + rel.c * py + rel.e : px;
          const ty = rel ? rel.b * px + rel.d * py + rel.f : py;
          if (Number.isFinite(tx) && Number.isFinite(ty)) {
            minX = Math.min(minX, tx);
            minY = Math.min(minY, ty);
            maxX = Math.max(maxX, tx);
            maxY = Math.max(maxY, ty);
          }
        }
      }
    } catch {
      // Ignore non-rendered SVG elements.
    }
  }
  if (!Number.isFinite(minX) && typeof svgEl.getBBox === "function") {
    try {
      const bbox = svgEl.getBBox();
      if (bbox.width > 0 && bbox.height > 0) {
        minX = bbox.x;
        minY = bbox.y;
        maxX = bbox.x + bbox.width;
        maxY = bbox.y + bbox.height;
      }
    } catch {
      // Fall back to viewBox dimensions.
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || maxX <= minX || maxY <= minY) return null;
  return { minX, minY, width: maxX - minX, height: maxY - minY };
}

function MermaidLightbox({ svg, returnFocusRef, onClose }: MermaidLightboxProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const animateTimerRef = useRef<number | null>(null);
  const closingRef = useRef(false);
  const isFittedRef = useRef(true);
  const metricsRef = useRef<ContentMetrics>({ ...parseSvgDimensions(svg), offsetX: 0, offsetY: 0 });
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const pinchRef = useRef<{ dist: number; scale: number; tx: number; ty: number; mx: number; my: number } | null>(null);
  const [closing, setClosing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [animating, setAnimating] = useState(false);
  const [fitView, setFitView] = useState<{ scale: number; x: number; y: number }>({ scale: 1, x: 0, y: 0 });
  const [view, setView] = useState<{ scale: number; x: number; y: number }>({ scale: 1, x: 0, y: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const minScale = Math.min(MIN_LIGHTBOX_SCALE, fitView.scale);
  const minScaleRef = useRef(minScale);
  minScaleRef.current = minScale;
  const modalHtml = useMemo(() => ({ __html: svg }), [svg]);

  useModalFocus(dialogRef, true, returnFocusRef);

  const cancelViewTransition = useCallback(() => {
    if (animateTimerRef.current !== null) {
      window.clearTimeout(animateTimerRef.current);
      animateTimerRef.current = null;
    }
    setAnimating(false);
  }, []);

  const triggerViewTransition = useCallback(() => {
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (reducedMotion) return;
    if (animateTimerRef.current !== null) window.clearTimeout(animateTimerRef.current);
    setAnimating(true);
    animateTimerRef.current = window.setTimeout(() => {
      setAnimating(false);
      animateTimerRef.current = null;
    }, 300);
  }, []);

  const measureContentMetrics = useCallback((): ContentMetrics => {
    const fallbackDims = parseSvgDimensions(svg);
    const svgEl = canvasRef.current?.querySelector("svg");
    if (!svgEl) {
      const next = { ...fallbackDims, offsetX: 0, offsetY: 0 };
      metricsRef.current = next;
      return next;
    }
    const vbAttr = svgEl.getAttribute("viewBox")?.trim().split(/[\s,]+/u).map(Number);
    const hasViewBox = Boolean(vbAttr && vbAttr.length === 4 && vbAttr.every(Number.isFinite) && vbAttr[2] > 0 && vbAttr[3] > 0);
    const vbX = hasViewBox ? vbAttr![0] : 0;
    const vbY = hasViewBox ? vbAttr![1] : 0;
    const vbW = hasViewBox ? vbAttr![2] : fallbackDims.width;
    const vbH = hasViewBox ? vbAttr![3] : fallbackDims.height;

    const bounds = measureSvgContentBounds(svgEl);
    if (!bounds) {
      const next = { width: vbW, height: vbH, offsetX: 0, offsetY: 0 };
      metricsRef.current = next;
      return next;
    }
    const next = {
      width: bounds.width,
      height: bounds.height,
      offsetX: (vbX + vbW / 2) - (bounds.minX + bounds.width / 2),
      offsetY: (vbY + vbH / 2) - (bounds.minY + bounds.height / 2),
    };
    metricsRef.current = next;
    return next;
  }, [svg]);

  const clampView = useCallback((next: { scale: number; x: number; y: number }) => {
    const viewport = viewportRef.current;
    if (!viewport) return next;
    const viewW = viewport.clientWidth;
    const viewH = viewport.clientHeight;
    if (!viewW || !viewH) return next;
    const metrics = metricsRef.current;
    const marginX = Math.min(120, Math.round(viewW * 0.14));
    const marginY = Math.min(100, Math.round(viewH * 0.14));
    const contentW = metrics.width * next.scale;
    const contentH = metrics.height * next.scale;
    const centerX = metrics.offsetX * next.scale;
    const centerY = metrics.offsetY * next.scale;
    const maxOffsetX = Math.max(Math.round(marginX * 0.5), (contentW - viewW) / 2 + marginX);
    const maxOffsetY = Math.max(Math.round(marginY * 0.5), (contentH - viewH) / 2 + marginY);
    return {
      scale: next.scale,
      x: clamp(next.x, centerX - maxOffsetX, centerX + maxOffsetX),
      y: clamp(next.y, centerY - maxOffsetY, centerY + maxOffsetY),
    };
  }, []);

  const computeFitView = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return { scale: 1, x: 0, y: 0 };
    const metrics = measureContentMetrics();
    const viewW = viewport.clientWidth;
    const viewH = viewport.clientHeight;
    if (!viewW || !viewH) return { scale: 1, x: 0, y: 0 };
    const padX = viewW < 640 ? 28 : 64;
    const padY = viewH < 540 ? 28 : 48;
    const rawScale = Math.min((viewW - padX) / metrics.width, (viewH - padY) / metrics.height);
    const scale = Number.isFinite(rawScale) && rawScale > 0 ? Math.min(rawScale, 1.35) : 1;
    return {
      scale,
      x: metrics.offsetX * scale,
      y: metrics.offsetY * scale,
    };
  }, [measureContentMetrics]);

  const resetToFit = useCallback((animate = false) => {
    const fit = computeFitView();
    isFittedRef.current = true;
    setFitView(fit);
    if (animate) triggerViewTransition();
    else cancelViewTransition();
    setView(clampView(fit));
  }, [cancelViewTransition, clampView, computeFitView, triggerViewTransition]);

  const zoomAt = useCallback((nextScaleRaw: number, clientX?: number, clientY?: number, animate = false) => {
    const nextScale = clamp(nextScaleRaw, minScaleRef.current, MAX_LIGHTBOX_SCALE);
    const viewport = viewportRef.current;
    const current = viewRef.current;
    let nextView: { scale: number; x: number; y: number };
    if (!viewport || clientX === undefined || clientY === undefined) {
      const ratio = current.scale > 0 ? nextScale / current.scale : 1;
      nextView = clampView({ scale: nextScale, x: current.x * ratio, y: current.y * ratio });
    } else {
      const rect = viewport.getBoundingClientRect();
      const ox = clientX - (rect.left + rect.width / 2);
      const oy = clientY - (rect.top + rect.height / 2);
      const ratio = current.scale > 0 ? nextScale / current.scale : 1;
      nextView = clampView({
        scale: nextScale,
        x: ox - (ox - current.x) * ratio,
        y: oy - (oy - current.y) * ratio,
      });
    }
    if (
      Math.abs(nextView.scale - current.scale) <= 1e-6
      && Math.abs(nextView.x - current.x) <= 0.5
      && Math.abs(nextView.y - current.y) <= 0.5
    ) {
      return;
    }
    isFittedRef.current = false;
    if (animate) triggerViewTransition();
    else cancelViewTransition();
    setView(nextView);
  }, [cancelViewTransition, clampView, triggerViewTransition]);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    closeTimerRef.current = window.setTimeout(() => {
      onClose();
    }, reducedMotion ? 0 : 260);
  }, [onClose]);

  useEffect(() => {
    resetToFit(false);
    const frame = window.requestAnimationFrame(() => resetToFit(false));
    const viewport = viewportRef.current;
    const handleResize = () => {
      const nextFit = computeFitView();
      setFitView(nextFit);
      if (isFittedRef.current) {
        setView(clampView(nextFit));
        return;
      }
      const nextMin = Math.min(MIN_LIGHTBOX_SCALE, nextFit.scale);
      setView((current) => clampView({
        ...current,
        scale: Math.max(current.scale, nextMin),
      }));
    };
    window.addEventListener("resize", handleResize);
    const observer = viewport && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(handleResize)
      : null;
    if (viewport && observer) observer.observe(viewport);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", handleResize);
      observer?.disconnect();
    };
  }, [clampView, computeFitView, resetToFit]);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        requestClose();
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomAt(viewRef.current.scale * 1.2, undefined, undefined, true);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomAt(viewRef.current.scale / 1.2, undefined, undefined, true);
      } else if (event.key === "0") {
        event.preventDefault();
        resetToFit(true);
      }
    };
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      if (animateTimerRef.current !== null) window.clearTimeout(animateTimerRef.current);
    };
  }, [requestClose, resetToFit, zoomAt]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return undefined;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.0018);
      zoomAt(viewRef.current.scale * factor, event.clientX, event.clientY, false);
    };
    viewport.addEventListener("wheel", handleWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", handleWheel);
  }, [zoomAt]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if ((event.target as HTMLElement | null)?.closest?.("a")) return;
    cancelViewTransition();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointersRef.current.size === 1) {
      dragRef.current = { x: event.clientX, y: event.clientY, tx: viewRef.current.x, ty: viewRef.current.y };
      pinchRef.current = null;
      setDragging(true);
    } else if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      pinchRef.current = {
        dist,
        scale: viewRef.current.scale,
        tx: viewRef.current.x,
        ty: viewRef.current.y,
        mx: (a.x + b.x) / 2,
        my: (a.y + b.y) / 2,
      };
      dragRef.current = null;
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointersRef.current.size === 2 && pinchRef.current) {
      const [a, b] = [...pointersRef.current.values()];
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const pinch = pinchRef.current;
      const nextScale = clamp(pinch.scale * (dist / pinch.dist), minScaleRef.current, MAX_LIGHTBOX_SCALE);
      const viewport = viewportRef.current;
      if (!viewport) return;
      const rect = viewport.getBoundingClientRect();
      const ox = pinch.mx - (rect.left + rect.width / 2);
      const oy = pinch.my - (rect.top + rect.height / 2);
      const ratio = pinch.scale > 0 ? nextScale / pinch.scale : 1;
      const clamped = clampView({
        scale: nextScale,
        x: ox - (ox - pinch.tx) * ratio + (mx - pinch.mx),
        y: oy - (oy - pinch.ty) * ratio + (my - pinch.my),
      });
      if (
        Math.abs(clamped.scale - viewRef.current.scale) > 1e-6
        || Math.abs(clamped.x - viewRef.current.x) > 0.5
        || Math.abs(clamped.y - viewRef.current.y) > 0.5
      ) {
        isFittedRef.current = false;
      }
      setView(clamped);
    } else if (pointersRef.current.size === 1 && dragRef.current) {
      const drag = dragRef.current;
      const rawX = drag.tx + (event.clientX - drag.x);
      const rawY = drag.ty + (event.clientY - drag.y);
      const clamped = clampView({ scale: viewRef.current.scale, x: rawX, y: rawY });
      if (clamped.x !== viewRef.current.x || clamped.y !== viewRef.current.y) {
        isFittedRef.current = false;
      }
      if (clamped.x !== rawX) {
        drag.tx = clamped.x;
        drag.x = event.clientX;
      }
      if (clamped.y !== rawY) {
        drag.ty = clamped.y;
        drag.y = event.clientY;
      }
      setView(clamped);
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size === 0) {
      dragRef.current = null;
      pinchRef.current = null;
      setDragging(false);
    } else if (pointersRef.current.size === 1) {
      const [remaining] = [...pointersRef.current.values()];
      pinchRef.current = null;
      dragRef.current = { x: remaining.x, y: remaining.y, tx: viewRef.current.x, ty: viewRef.current.y };
    }
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement | null)?.closest?.("a")) return;
    const isNearFit = Math.abs(viewRef.current.scale - fitView.scale) <= Math.max(0.01, fitView.scale * 0.15);
    if (isNearFit) {
      const targetScale = fitView.scale < 0.75 ? 1 : clamp(fitView.scale * 1.6, 1.25, 2.2);
      zoomAt(targetScale, event.clientX, event.clientY, true);
    } else {
      resetToFit(true);
    }
  };

  const zoomLabel = view.scale > 0 && view.scale < 0.005 ? "<1%" : `${Math.max(1, Math.round(view.scale * 100))}%`;

  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      className={`mermaid-lightbox${closing ? " is-closing" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label="Mermaid 图表全屏交互预览"
      onMouseDown={(event) => event.target === event.currentTarget && requestClose()}
    >
      <div className="mermaid-lightbox-panel">
        <header className="mermaid-lightbox-header">
          <span className="mermaid-lightbox-title">Mermaid 图表</span>
          <span className="mermaid-lightbox-hint">滚轮缩放 · 拖拽移动 · 双击切换</span>
          <button type="button" className="mermaid-lightbox-close" onClick={requestClose} aria-label="关闭图表预览">
            <X size={18} weight="bold" aria-hidden="true" />
          </button>
        </header>
        <div
          ref={viewportRef}
          className={`mermaid-lightbox-viewport${dragging ? " is-dragging" : ""}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onDoubleClick={handleDoubleClick}
        >
          <div
            ref={canvasRef}
            className={`mermaid-lightbox-canvas${animating ? " is-animating" : ""}`}
            style={{ transform: `translate3d(calc(-50% + ${view.x}px), calc(-50% + ${view.y}px), 0) scale(${view.scale})` }}
            dangerouslySetInnerHTML={modalHtml}
          />
        </div>
        <footer className="mermaid-lightbox-footer">
          <div className="mermaid-lightbox-toolbar" role="toolbar" aria-label="图表缩放控制">
            <button type="button" onClick={() => zoomAt(viewRef.current.scale / 1.25, undefined, undefined, true)} disabled={view.scale <= minScale + Math.min(0.01, minScale * 0.05)} aria-label="缩小">
              <Minus size={15} weight="bold" aria-hidden="true" />
            </button>
            <button
              type="button"
              className="mermaid-lightbox-scale"
              onClick={() => zoomAt(1, undefined, undefined, true)}
              aria-label="重置为 100%"
            >
              {zoomLabel}
            </button>
            <button type="button" onClick={() => zoomAt(viewRef.current.scale * 1.25, undefined, undefined, true)} disabled={view.scale >= MAX_LIGHTBOX_SCALE - 0.01} aria-label="放大">
              <Plus size={15} weight="bold" aria-hidden="true" />
            </button>
            <span className="mermaid-lightbox-divider" aria-hidden="true" />
            <button
              type="button"
              onClick={() => resetToFit(true)}
              aria-label="适应画布"
            >
              <FrameCorners size={16} aria-hidden="true" />
              <span>适应画布</span>
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Mermaid is intentionally loaded only from a real mermaid fenced block.
 * Mermaid's strict security mode and a final SVG scrub keep source labels from
 * becoming executable markup when repository content is changed.
 *
 */
export function MermaidDiagram({ source }: { source: string }) {
  const needsThemeRerender = mermaidNeedsThemeRerender(source);
  const theme = useDocumentTheme(needsThemeRerender);
  const effectiveTheme = needsThemeRerender ? theme : "light";
  const generatedId = useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const svgCacheRef = useRef<Map<string, string> | null>(null);
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; svg: string }>({ status: "loading", svg: "" });
  useEffect(() => {
    let active = true;
    const cache = svgCacheRef.current ?? (svgCacheRef.current = new Map());
    const cacheKey = `${generatedId}\0${source}\0${effectiveTheme}`;
    const render = async () => {
      if (source.length > MAX_MERMAID_SOURCE_LENGTH) {
        if (active) setState({ status: "error", svg: "" });
        return;
      }
      const cached = readCachedMermaidSvg(cache, cacheKey);
      if (cached) {
        if (active) setState({ status: "ready", svg: cached });
        return;
      }
      try {
        const mermaid = await loadMermaid();
        const result = await renderMermaid(mermaid, `fonscape-mermaid-${generatedId}`, source, effectiveTheme);
        const svg = sanitizeMermaidSvg(result?.svg);
        if (!svg) throw new Error("Mermaid SVG 无效。");
        writeCachedMermaidSvg(cache, cacheKey, svg);
        if (active) setState({ status: "ready", svg });
      } catch {
        if (active) setState({ status: "error", svg: "" });
      }
    };
    const cached = readCachedMermaidSvg(cache, cacheKey);
    if (cached) {
      setState({ status: "ready", svg: cached });
      return undefined;
    }
    setState((current) => current.status === "ready" ? current : { status: "loading", svg: "" });
    render();
    return () => { active = false; };
  }, [generatedId, source, effectiveTheme]);

  const inlineHtml = useMemo(() => ({ __html: state.svg }), [state.svg]);

  useLayoutEffect(() => {
    if (state.status !== "ready") return;
    const svgEl = triggerRef.current?.querySelector("svg");
    if (!svgEl) return;
    const bounds = measureSvgContentBounds(svgEl);
    if (!bounds) return;
    const nextX = Number((bounds.minX - INLINE_VIEWBOX_PADDING).toFixed(2));
    const nextY = Number((bounds.minY - INLINE_VIEWBOX_PADDING).toFixed(2));
    const nextW = Number((bounds.width + INLINE_VIEWBOX_PADDING * 2).toFixed(2));
    const nextH = Number((bounds.height + INLINE_VIEWBOX_PADDING * 2).toFixed(2));
    svgEl.setAttribute("viewBox", `${nextX} ${nextY} ${nextW} ${nextH}`);
    svgEl.setAttribute("width", String(nextW));
    svgEl.setAttribute("height", String(nextH));
    svgEl.style.width = `${nextW}px`;
    svgEl.style.maxWidth = "100%";
    svgEl.style.height = "auto";
  }, [state.status, state.svg]);

  const handleStageClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement | null)?.closest?.("a")) return;
    setLightboxOpen(true);
  };

  const handleStageKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement | null)?.closest?.("a")) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setLightboxOpen(true);
    }
  };

  if (state.status === "ready") {
    const isWide = parseSvgDimensions(state.svg).width > WIDE_MERMAID_THRESHOLD;
    return <>
      <div
        ref={triggerRef}
        className={`mermaid-diagram mermaid-diagram--ready${isWide ? " mermaid-diagram--wide" : ""}`}
        role="button"
        tabIndex={0}
        aria-label="放大查看 Mermaid 图表"
        onClick={handleStageClick}
        onKeyDown={handleStageKeyDown}
        dangerouslySetInnerHTML={inlineHtml}
      />
      {lightboxOpen && (
        <MermaidLightbox
          svg={scopeModalMermaidSvg(state.svg, generatedId)}
          returnFocusRef={triggerRef}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </>;
  }
  return <figure className={`mermaid-diagram mermaid-diagram--${state.status}`}>
    <pre className="mermaid-source"><code>{source}</code></pre>
    <figcaption>{state.status === "loading" ? "正在绘制图表…" : "图表渲染失败，已显示源代码。"}</figcaption>
  </figure>;
}
