import { Children, cloneElement, isValidElement, useEffect, useId, useState } from "react";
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
const mermaidSvgCache = new Map<string, string>();
const CSS_THEMED_MERMAID_TYPES = /^\s*(?:flowchart|graph|sequenceDiagram)\b/mu;

export function mermaidNeedsThemeRerender(source: string): boolean {
  const firstLine = source.split(/\r?\n/u).find((line) => {
    const trimmed = line.trim();
    return trimmed && !trimmed.startsWith("%%");
  }) || "";
  return !CSS_THEMED_MERMAID_TYPES.test(firstLine);
}

function readCachedMermaidSvg(key: string): string | undefined {
  const cached = mermaidSvgCache.get(key);
  if (cached !== undefined) {
    mermaidSvgCache.delete(key);
    mermaidSvgCache.set(key, cached);
  }
  return cached;
}

function writeCachedMermaidSvg(key: string, svg: string): void {
  if (mermaidSvgCache.has(key)) mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, svg);
  if (mermaidSvgCache.size > MAX_MERMAID_SVG_CACHE) {
    const oldestKey = mermaidSvgCache.keys().next().value;
    if (oldestKey !== undefined) mermaidSvgCache.delete(oldestKey);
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

function readThemeColor(name: string, fallback: string): string {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function getMermaidThemeVariables(theme: "dark" | "light") {
  const accent = readThemeColor("--accent", "#ad467c");
  const surface = readThemeColor("--surface", "#fffafd");
  const surfaceSoft = readThemeColor("--surface-soft", "#f7eaf4");
  const text = readThemeColor("--text", "#50335f");
  const muted = readThemeColor("--muted", "#745f80");
  const line = readThemeColor("--line", "#dfc9dd");
  const cardSurface = theme === "dark" ? surfaceSoft : surface;
  const palette = theme === "dark"
    ? ["#d97eab", "#a289d6", "#6caac2", "#de9970", "#75b397", "#ba8cd4", "#cf8c9a", "#85a8d4", "#c4a476", "#8bb8a9", "#c789b8", "#959cd4"]
    : ["#c96b97", "#8f74c4", "#5d9db5", "#d48c62", "#66a388", "#a97ac2", "#c27d8b", "#7599c4", "#b59668", "#7ea89a", "#b879a8", "#848bc2"];
  return {
    background: surfaceSoft,
    primaryColor: cardSurface,
    primaryTextColor: text,
    primaryBorderColor: line,
    secondaryColor: surfaceSoft,
    secondaryTextColor: text,
    secondaryBorderColor: line,
    tertiaryColor: surfaceSoft,
    tertiaryTextColor: muted,
    tertiaryBorderColor: line,
    lineColor: muted,
    arrowheadColor: muted,
    textColor: text,
    nodeBkg: cardSurface,
    mainBkg: cardSurface,
    nodeBorder: line,
    clusterBkg: surfaceSoft,
    clusterBorder: line,
    defaultLinkColor: muted,
    titleColor: muted,
    edgeLabelBackground: cardSurface,
    nodeTextColor: text,
    noteBkgColor: cardSurface,
    noteTextColor: text,
    noteBorderColor: line,
    actorBorder: line,
    actorBkg: cardSurface,
    actorTextColor: text,
    actorLineColor: line,
    signalColor: muted,
    signalTextColor: text,
    labelBoxBkgColor: cardSurface,
    labelBoxBorderColor: line,
    labelTextColor: text,
    loopTextColor: text,
    activationBorderColor: line,
    activationBkgColor: surfaceSoft,
    sequenceNumberColor: accent,
    rectBkgColor: surfaceSoft,
    sectionBkgColor: surfaceSoft,
    altSectionBkgColor: surfaceSoft,
    gridColor: line,
    pie1: palette[0],
    pie2: palette[1],
    pie3: palette[2],
    pie4: palette[3],
    pie5: palette[4],
    pie6: palette[5],
    pie7: palette[6],
    pie8: palette[7],
    pie9: palette[8],
    pie10: palette[9],
    pie11: palette[10],
    pie12: palette[11],
    pieTitleTextColor: text,
    pieLegendTextColor: text,
    pieSectionTextColor: theme === "dark" ? "#fffafd" : "#ffffff",
    pieStrokeColor: surface,
    pieOuterStrokeColor: line,
    pieStrokeWidth: "1.5px",
    pieOuterStrokeWidth: "1px",
    pieOpacity: theme === "dark" ? "0.9" : "0.92",
    git0: palette[0],
    git1: palette[1],
    git2: palette[2],
    git3: palette[3],
    git4: palette[4],
    git5: palette[5],
    git6: palette[6],
    git7: palette[7],
    cScale0: palette[0],
    cScale1: palette[1],
    cScale2: palette[2],
    cScale3: palette[3],
    cScale4: palette[4],
    cScale5: palette[5],
    cScale6: palette[6],
    cScale7: palette[7],
    fontFamily: '"Noto Sans SC", sans-serif',
    fontSize: "12px",
    radius: 12,
    strokeWidth: 1.25,
  };
}

function getMermaidBaseThemeCSS(): string {
  return `
    text {
      fill: var(--text);
    }
    .label:not([style*="color"]),
    .label:not([style*="color"]) text:not([fill]),
    span:not([style*="color"]) {
      color: var(--text);
      fill: var(--text);
    }
    .cluster > rect, .cluster rect {
      fill: var(--mermaid-cluster-fill);
      stroke: color-mix(in srgb, var(--line) 76%, transparent);
      stroke-width: 1px;
    }
    .cluster-label foreignObject, .cluster-label foreignObject > div {
      overflow: visible;
    }
    .cluster text, .cluster span,
    .cluster-label text, .cluster-label span, .cluster-label p {
      fill: var(--muted);
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .node.default rect.basic.label-container,
    .node.default .label-container path,
    .node.default .label-container rect,
    .node.default .label-container circle,
    .node.default .label-container ellipse,
    .node.default .label-container polygon,
    .node.default > circle,
    .node.default > ellipse,
    .node.default > polygon,
    .node.default > path,
    .actor,
    rect.actor {
      fill: var(--mermaid-node-fill);
      stroke: color-mix(in srgb, var(--line) 84%, transparent);
      stroke-width: 1px;
    }
    .node .collapsed-indicator {
      fill: var(--line);
    }
    .node .collapsed-separator {
      stroke: var(--line);
    }
    g rect.rect {
      stroke: var(--line);
    }
    .node.default, g.actor {
      filter: drop-shadow(0 4px 12px color-mix(in srgb, var(--shadow-color) 50%, transparent));
    }
    .nodeLabel, .node text, .node p, .node span {
      font-size: 13px;
      font-weight: 500;
      line-height: 1.5;
    }
    .node.default .label:not([style*="color"]) .nodeLabel,
    .node.default .label:not([style*="color"]) text:not([fill]) {
      color: var(--text);
      fill: var(--text);
    }
    .node.default .label:not([style*="color"]) .nodeLabel:has(strong),
    .node.default .label:not([style*="color"]) .nodeLabel:has(b) {
      color: var(--muted);
      font-size: 11.5px;
      font-weight: 400;
      line-height: 1.55;
    }
    .node.default .label:not([style*="color"]) .nodeLabel strong,
    .node.default .label:not([style*="color"]) .nodeLabel b {
      color: var(--text);
      font-size: 13.5px;
      font-weight: 700;
      display: inline-block;
      margin-bottom: 2px;
    }
    .flowchart-link, .edgePath .path, .edgePaths .path, .messageLine0, .messageLine1 {
      stroke: var(--mermaid-connector);
      stroke-width: 1.35px;
      stroke-linecap: round;
    }
    .edge-pattern-dotted, .flowchart-link.edge-pattern-dotted {
      stroke-dasharray: 5 4;
    }
    .marker, .marker.cross, [id$="-crosshead"] path {
      fill: var(--mermaid-connector);
      stroke: var(--mermaid-connector);
    }
    #filled-head path, #arrowhead path, [id$="-arrowhead"] path, .flowchart .marker, .flowchart .marker path, .flowchart .arrowheadPath {
      fill: var(--mermaid-connector);
      stroke: none;
    }
    .root .anchor path {
      fill: var(--mermaid-connector) !important;
      stroke: var(--mermaid-connector);
    }
    .edgeLabel, .edgeLabel p, .labelBkg {
      background-color: transparent;
    }
    .edgeLabel .labelBkg:empty, .edgeLabel .labelBkg:has(> .edgeLabel:empty) {
      display: none;
    }
    .edgeLabel:not(:has(.katex)) .labelBkg {
      display: inline-block;
      background-color: var(--mermaid-edge-label-fill);
      border: 1px solid color-mix(in srgb, var(--line) 80%, transparent);
      border-radius: 999px;
      padding: 4px 14px;
      box-shadow: 0 2px 8px color-mix(in srgb, var(--shadow-color) 36%, transparent);
    }
    .edgeLabel:not(:has(.katex)) rect.background, .edgeLabel:not(:has(.katex)) rect {
      fill: var(--mermaid-edge-label-fill);
      stroke: color-mix(in srgb, var(--line) 80%, transparent);
      stroke-width: 1px;
      opacity: 0.98;
    }
    .edgeLabel foreignObject {
      overflow: visible;
    }
    .edgeLabel:not(:has(.katex)) text, .edgeLabel:not(:has(.katex)) span, .edgeLabel:not(:has(.katex)) p {
      fill: var(--muted);
      color: var(--muted);
      font-size: 11.5px;
      line-height: 1.35;
    }
    .node .katex path, .edgeLabel .katex path {
      fill: currentColor;
      stroke: currentColor;
    }
    .flowchartTitleText, .sectionTitle, .sectionTitle > tspan {
      fill: var(--text);
    }
    .icon-shape, .image-shape, .icon-shape p, .image-shape p {
      background-color: var(--mermaid-node-fill);
    }
    .actor-man circle, .actor-man line {
      fill: var(--mermaid-node-fill);
      stroke: var(--line);
    }
    [id$="-sequencenumber"] {
      fill: var(--muted);
    }
    text.actor, text.actor > tspan, .messageText, .noteText, .noteText > tspan, .labelText, .labelText > tspan, .loopText, .loopText > tspan {
      fill: var(--text);
      color: var(--text);
    }
    .actor-line, .loopLine {
      stroke: var(--line);
      fill: var(--line);
    }
    .note, rect.note, .labelBox, rect.activation0, rect.activation1, rect.activation2, .activation0, .activation1, .activation2 {
      fill: var(--mermaid-card-surface);
      stroke: var(--line);
    }
    div.mermaidTooltip {
      background: var(--surface-soft);
      border: 1px solid var(--line);
      color: var(--text);
    }
    .sequenceNumber {
      fill: var(--accent);
    }
  `;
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
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; svg: string }>(() => {
    const cached = readCachedMermaidSvg(`${source}\0${effectiveTheme}`);
    return cached ? { status: "ready", svg: cached } : { status: "loading", svg: "" };
  });
  useEffect(() => {
    let active = true;
    const cacheKey = `${source}\0${effectiveTheme}`;
    const render = async () => {
      if (source.length > MAX_MERMAID_SOURCE_LENGTH) {
        if (active) setState({ status: "error", svg: "" });
        return;
      }
      const cached = readCachedMermaidSvg(cacheKey);
      if (cached) {
        if (active) setState({ status: "ready", svg: cached });
        return;
      }
      try {
        const mermaid = await loadMermaid();
        const result = await renderMermaid(mermaid, `fonscape-mermaid-${generatedId}`, source, effectiveTheme);
        const svg = sanitizeMermaidSvg(result?.svg);
        if (!svg) throw new Error("Mermaid SVG 无效。");
        writeCachedMermaidSvg(cacheKey, svg);
        if (active) setState({ status: "ready", svg });
      } catch {
        if (active) setState({ status: "error", svg: "" });
      }
    };
    const cached = readCachedMermaidSvg(cacheKey);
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
