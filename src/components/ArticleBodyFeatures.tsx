import { Children, cloneElement, isValidElement, useEffect, useId, useRef, useState } from "react";
import { Info } from "@phosphor-icons/react/Info";
import { Lightbulb } from "@phosphor-icons/react/Lightbulb";
import { Quotes } from "@phosphor-icons/react/Quotes";
import { ShieldWarning } from "@phosphor-icons/react/ShieldWarning";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { WarningOctagon } from "@phosphor-icons/react/WarningOctagon";
import type { ReactNode } from "react";
import type { Icon as PhosphorIcon } from "@phosphor-icons/react";
import type { Mermaid, RenderResult } from "mermaid";
import { parseAlertMarker, stripAlertMarker } from "../content/richFeatures.ts";
import { sanitizeMermaidSvg } from "../content/mermaidSvg.ts";
import { getMermaidBaseThemeCSS, getMermaidThemeVariables } from "./mermaidTheme.ts";

type AlertType = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";

const ALERT_ICONS: Record<AlertType, PhosphorIcon> = {
  NOTE: Info,
  TIP: Lightbulb,
  IMPORTANT: ShieldWarning,
  WARNING: WarningOctagon,
  CAUTION: WarningCircle,
};
const MAX_MERMAID_SOURCE_LENGTH = 12000;
const MAX_MERMAID_SVG_CACHE = 32;
const CSS_THEMED_MERMAID_TYPES = /^\s*(?:flowchart|graph|sequenceDiagram)\b/mu;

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
  const nextFirst = cloneElement<{ children?: ReactNode }>(first, {}, nextChildren);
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

  if (state.status === "ready") {
    return <div className="mermaid-diagram mermaid-diagram--ready" role="img" aria-label="Mermaid 图表" tabIndex={0} dangerouslySetInnerHTML={{ __html: state.svg }} />;
  }
  return <figure className={`mermaid-diagram mermaid-diagram--${state.status}`}>
    <pre className="mermaid-source"><code>{source}</code></pre>
    <figcaption>{state.status === "loading" ? "正在绘制图表…" : "图表渲染失败，已显示源代码。"}</figcaption>
  </figure>;
}
