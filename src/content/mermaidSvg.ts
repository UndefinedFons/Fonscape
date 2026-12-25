import createDOMPurify from "dompurify";

function enhanceMermaidSvg(root: SVGSVGElement): void {
  const isFlowchart = root.classList.contains("flowchart") || Boolean(root.querySelector("g.clusters, path.flowchart-link"));
  root.querySelectorAll("g.node rect.basic.label-container").forEach((node) => {
    if (!node.getAttribute("rx") || node.getAttribute("rx") === "0") node.setAttribute("rx", "12");
    if (!node.getAttribute("ry") || node.getAttribute("ry") === "0") node.setAttribute("ry", "12");
  });
  root.querySelectorAll("rect.actor.actor-top, rect.actor.actor-bottom").forEach((node) => {
    const rx = Number(node.getAttribute("rx"));
    const ry = Number(node.getAttribute("ry"));
    if (!node.getAttribute("rx") || !Number.isFinite(rx) || rx <= 4) node.setAttribute("rx", "10");
    if (!node.getAttribute("ry") || !Number.isFinite(ry) || ry <= 4) node.setAttribute("ry", "10");
  });
  root.querySelectorAll("rect.note").forEach((node) => {
    if (!node.getAttribute("rx") || node.getAttribute("rx") === "0") node.setAttribute("rx", "10");
    if (!node.getAttribute("ry") || node.getAttribute("ry") === "0") node.setAttribute("ry", "10");
  });
  root.querySelectorAll("g.legend rect").forEach((node) => {
    if (!node.getAttribute("rx") || node.getAttribute("rx") === "0") node.setAttribute("rx", "4");
    if (!node.getAttribute("ry") || node.getAttribute("ry") === "0") node.setAttribute("ry", "4");
  });
  const parsedViewBox = root.getAttribute("viewBox")?.trim().split(/[\s,]+/u).map(Number);
  const hasViewBox = Boolean(parsedViewBox && parsedViewBox.length === 4 && parsedViewBox.every(Number.isFinite) && parsedViewBox[2] > 0 && parsedViewBox[3] > 0);
  let minX = hasViewBox ? parsedViewBox![0] : Infinity;
  let minY = hasViewBox ? parsedViewBox![1] : Infinity;
  let maxX = hasViewBox ? parsedViewBox![0] + parsedViewBox![2] : -Infinity;
  let maxY = hasViewBox ? parsedViewBox![1] + parsedViewBox![3] : -Infinity;
  let viewBoxExpanded = false;
  root.querySelectorAll("g.cluster").forEach((cluster) => {
    const rect = cluster.querySelector(":scope > rect");
    if (rect) {
      if (!rect.getAttribute("rx") || rect.getAttribute("rx") === "0") rect.setAttribute("rx", "16");
      if (!rect.getAttribute("ry") || rect.getAttribute("ry") === "0") rect.setAttribute("ry", "16");
    }
    if (!isFlowchart || !rect) return;
    const label = cluster.querySelector(":scope > g.cluster-label");
    if (!label) return;
    let rectX = Number(rect.getAttribute("x"));
    let rectY = Number(rect.getAttribute("y"));
    let rectWidth = Number(rect.getAttribute("width"));
    let rectHeight = Number(rect.getAttribute("height"));
    const origWidth = rectWidth;
    const transform = label.getAttribute("transform") || "";
    const match = transform.match(/translate\(\s*([-\d.]+)\s*[, ]\s*([-\d.]+)\s*\)/u);
    const labelY = match ? Number(match[2]) : NaN;
    const foWidth = Number(label.querySelector("foreignObject")?.getAttribute("width"));
    let rectExpanded = false;
    if (Number.isFinite(rectX) && Number.isFinite(rectWidth) && Number.isFinite(foWidth) && foWidth > 0 && rectWidth < foWidth + 56) {
      const extraW = Math.ceil(foWidth + 56 - rectWidth);
      rectX -= extraW / 2;
      rectWidth += extraW;
      rect.setAttribute("x", String(rectX));
      rect.setAttribute("width", String(rectWidth));
      rectExpanded = true;
    }
    if (Number.isFinite(rectY) && Number.isFinite(rectHeight) && Number.isFinite(labelY) && labelY - rectY < 10) {
      const extraTop = Math.ceil(10 - (labelY - rectY));
      rectY -= extraTop;
      rectHeight += extraTop;
      rect.setAttribute("y", String(rectY));
      rect.setAttribute("height", String(rectHeight));
      rectExpanded = true;
    }
    if (rectExpanded && hasViewBox) {
      minX = Math.min(minX, rectX - 8);
      minY = Math.min(minY, rectY - 8);
      maxX = Math.max(maxX, rectX + rectWidth + 8);
      maxY = Math.max(maxY, rectY + rectHeight + 8);
      viewBoxExpanded = true;
    }
    if (Number.isFinite(rectX) && match) {
      const isWideCluster = !Number.isFinite(origWidth) || !Number.isFinite(foWidth) || origWidth >= foWidth + 68;
      if (isWideCluster) {
        label.setAttribute("transform", `translate(${rectX + 20}, ${match[2]})`);
        label.querySelectorAll("text").forEach((text) => text.setAttribute("text-anchor", "start"));
        const inner = label.querySelector("foreignObject > div, foreignObject > span, foreignObject > p");
        if (inner) {
          const existing = inner.getAttribute("style");
          inner.setAttribute("style", `${existing ? `${existing};` : ""}text-align:left;justify-content:flex-start;`);
        }
      } else if (Number.isFinite(rectWidth) && Number.isFinite(foWidth)) {
        label.setAttribute("transform", `translate(${rectX + (rectWidth - foWidth) / 2}, ${match[2]})`);
      }
    }
  });
  if (viewBoxExpanded) {
    root.setAttribute("viewBox", `${minX} ${minY} ${maxX - minX} ${maxY - minY}`);
  }
  root.querySelectorAll("g.edgeLabel").forEach((node) => {
    if (!(node.textContent || "").trim() && !node.querySelector("math, .katex, img")) {
      node.remove();
      return;
    }
    const rect = node.querySelector("rect");
    if (!rect) return;
    if (!rect.getAttribute("rx") || rect.getAttribute("rx") === "0") rect.setAttribute("rx", "10");
    if (!rect.getAttribute("ry") || rect.getAttribute("ry") === "0") rect.setAttribute("ry", "10");
    const x = Number(rect.getAttribute("x"));
    const y = Number(rect.getAttribute("y"));
    const width = Number(rect.getAttribute("width"));
    const height = Number(rect.getAttribute("height"));
    if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
      rect.setAttribute("x", String(x - 10));
      rect.setAttribute("y", String(y - 4));
      rect.setAttribute("width", String(width + 20));
      rect.setAttribute("height", String(height + 8));
    }
  });
}

export function sanitizeMermaidSvg(svg: unknown): string {
  if (typeof window === "undefined" || typeof svg !== "string") return "";
  // Mermaid serializes HTML line breaks as void tags; XML requires a closing slash.
  const parsed = new window.DOMParser().parseFromString(svg.replace(/<br\s*\/?>/giu, "<br/>"), "image/svg+xml");
  if (parsed.querySelector("parsererror") || parsed.documentElement.localName !== "svg"
    || parsed.documentElement.namespaceURI !== "http://www.w3.org/2000/svg") return "";
  const root = parsed.documentElement as unknown as SVGSVGElement;
  enhanceMermaidSvg(root);
  const viewBox = root.getAttribute("viewBox")?.trim().split(/[\s,]+/u).map(Number);
  if (viewBox?.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0) {
    root.setAttribute("width", String(viewBox[2]));
    root.setAttribute("height", String(viewBox[3]));
    root.style.width = `${viewBox[2]}px`;
    root.style.maxWidth = "none";
    root.style.height = "auto";
  }
  return createDOMPurify(window).sanitize(root, {
    USE_PROFILES: { svg: true, svgFilters: true, mathMl: true },
    // Math enables HTML labels for the whole diagram, including ordinary Markdown text.
    ADD_TAGS: ["foreignObject", "div", "span", "p", "br", "strong", "em"],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
  });
}
