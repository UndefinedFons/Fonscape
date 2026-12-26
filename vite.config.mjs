import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parsePost } from "./src/content/frontmatter.ts";
import { contentDateTimestamp } from "./src/content/date.ts";
import siteConfig from "./fonscape.config.js";
import { generateContentArtifacts } from "./scripts/generate-content-targets.ts";
import { generateFontStylesheets } from "./scripts/generate-font-css.ts";
import { generateResponsiveImages } from "./scripts/generate-responsive-images.ts";
import { responsiveImageCandidates, responsiveImageUrl } from "./src/responsiveImages.ts";
import { generateRssFeed } from "./scripts/generate-rss.ts";
import { generateSitemap } from "./scripts/generate-sitemap.ts";
import { isKnownMermaidCircularChunkWarning, MERMAID_CHUNK_WARNING_LIMIT_KB, mermaidChunkWarningPlugin } from "./scripts/chunk-size-warning.ts";
import { normalizeSiteUrl, siteUrlForPath } from "./src/siteUrl.ts";

function escapeAttribute(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

function escapeHtmlText(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function applySiteMetadata(html, config = siteConfig) {
  return html
    .replace(/(<html\b[^>]*\blang=")[^"]*(")/iu, (_match, before, after) => `${before}${escapeAttribute(config.language)}${after}`)
    .replace(/(<meta\s+name="description"\s+content=")[^"]*("\s*\/?>)/iu, (_match, before, after) => `${before}${escapeAttribute(config.description)}${after}`)
    .replace(/<title>[\s\S]*?<\/title>/iu, () => `<title>${escapeHtmlText(config.title)}</title>`);
}

export function localizeGoogleFontStylesheet(html) {
  const criticalFontCss = readFileSync(resolve(process.cwd(), "public/fonscape/google-fonts.css"), "utf8");
  return html
    .replace(/\s*<link\s+rel="preconnect"\s+href="https:\/\/fonts\.googleapis\.com"\s*\/?>/u, "")
    .replace(/([ \t]*)<link\s+rel="stylesheet"\s+href="https:\/\/fonts\.googleapis\.com\/css2\?[^"]+"\s*\/?>/u, (_match, indent) => `${indent}<style data-fonscape-critical-fonts>${criticalFontCss}</style>`);
}

export function applyRssMetadata(html, config = siteConfig) {
  const siteUrl = normalizeSiteUrl(config.siteUrl);
  if (!siteUrl || /rel="alternate"[^>]+type="application\/rss\+xml"/iu.test(html)) return html;
  const link = `<link rel="alternate" type="application/rss+xml" title="${escapeAttribute(`${config.title || "博客"} RSS`)}" href="${escapeAttribute(siteUrlForPath(siteUrl, "/feed.xml"))}" />`;
  return html.replace("</head>", `    ${link}\n  </head>`);
}

function markdownFiles(directory) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name)).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
  });
}

function homeFeaturedImage() {
  const posts = markdownFiles(resolve(process.cwd(), "src/content/posts"))
    .map((path) => parsePost(path, readFileSync(path, "utf8")))
    .filter((post) => post.featured)
    .sort((left, right) => (left.featuredOrder ?? Number.MAX_SAFE_INTEGER) - (right.featuredOrder ?? Number.MAX_SAFE_INTEGER)
      || contentDateTimestamp(left.date) - contentDateTimestamp(right.date));
  const post = posts[0];
  return post?.image || "";
}

function preloadDescriptor(source, { media = "", sizes = "", intendedWidth = 0, includeCandidates = true } = {}) {
  if (!source) return null;
  const candidates = includeCandidates ? responsiveImageCandidates(source) : [];
  const href = intendedWidth ? responsiveImageUrl(source, intendedWidth) : source;
  return {
    href,
    ...(media ? { media } : {}),
    ...(candidates.length > 1 ? { srcset: candidates.map(({ src, width }) => `${src} ${width}w`).join(", ") } : {}),
    ...(candidates.length > 1 && sizes ? { sizes } : {}),
  };
}

export function buildRoutePreloadConfig(config = siteConfig, featuredImage = homeFeaturedImage()) {
  const showPoems = Boolean(config.showPoems);
  const showMusic = Boolean(config.showMusic);
  const showCommunity = config.showCommunity !== false;
  const routes = {};
  const addHero = (variant, hero, extra = []) => {
    const items = [];
    const desktopImage = hero?.image;
    const mobileImage = hero?.mobileImage || desktopImage;
    if (desktopImage && mobileImage) {
      items.push(preloadDescriptor(mobileImage, { media: "(max-width: 760px)", sizes: "100vw", intendedWidth: 960 }));
      items.push(preloadDescriptor(desktopImage, { media: "(min-width: 761px)", sizes: "100vw", intendedWidth: 1600 }));
    } else if (desktopImage) {
      items.push(preloadDescriptor(desktopImage, { sizes: "100vw", intendedWidth: 1600 }));
    }
    if (hero?.glassImage) {
      items.push(preloadDescriptor(hero.glassImage, { sizes: "100vw", intendedWidth: 1280 }));
    }
    for (const item of extra) {
      if (item && !items.some((existing) => existing?.href === item.href)) items.push(item);
    }
    routes[variant] = items.filter(Boolean);
  };
  const homeHero = config.heroes?.home || {};
  const featured = featuredImage ? preloadDescriptor(featuredImage, { sizes: "(max-width: 760px) calc(100vw - 24px), min(62vw, 760px)", intendedWidth: 768 }) : null;
  addHero("home", homeHero, featured ? [featured] : []);
  addHero("posts", config.heroes?.posts || homeHero);
  if (showPoems) addHero("poems", config.heroes?.poems || homeHero);
  if (showMusic) addHero("music", config.heroes?.music || homeHero);
  if (showCommunity) addHero("friends", config.heroes?.friends || homeHero);
  addHero("about", config.heroes?.about || homeHero);
  return {
    basePath: "/fonscape/content/",
    showPoems,
    showMusic,
    showCommunity,
    routes,
  };
}

export function extractRoutePreloadConfig(html) {
  const match = String(html || "").match(/<script\b[^>]*\bdata-fonscape-route-preload[^>]*>([\s\S]*?)<\/script>/iu);
  if (!match) return null;
  const jsonMatch = match[1].match(/var cfg=(\{[\s\S]*?\});/u);
  if (!jsonMatch) return null;
  return JSON.parse(jsonMatch[1]);
}

function buildRoutePreloadScript(config) {
  const serialized = JSON.stringify(config).replaceAll("<", "\\u003c");
  return `<script data-fonscape-route-preload>(function(){var cfg=${serialized};var p=location.pathname||"/";if(location.hash&&location.hash.indexOf("#/")===0){p=location.hash.slice(1).split("?")[0]||"/";}p=p.replace(/\\/+$/,"")||"/";if(p==="/admin"||p.indexOf("/admin/")===0)return;var v="home";if(p==="/posts"||p.indexOf("/post/")===0)v="posts";else if(cfg.showPoems&&(p==="/poems"||p.indexOf("/poem/")===0))v="poems";else if(cfg.showMusic&&(p==="/music"||p.indexOf("/music/")===0))v="music";else if(cfg.showCommunity&&p==="/friends")v="friends";else if(p==="/about")v="about";var list=cfg.routes[v]||[];for(var i=0;i<list.length;i++){var item=list[i];if(item.media&&window.matchMedia&&!window.matchMedia(item.media).matches)continue;var link=document.createElement("link");link.rel="preload";link.as="image";link.href=item.href;link.setAttribute("fetchpriority","high");if(item.media)link.media=item.media;if(item.srcset)link.setAttribute("imagesrcset",item.srcset);if(item.sizes)link.setAttribute("imagesizes",item.sizes);document.head.appendChild(link);}var t="",k="";if(p.indexOf("/post/")===0){t="post";k=p.slice(6);}else if(cfg.showPoems&&p.indexOf("/poem/")===0){t="poem";k=p.slice(6);}else if(cfg.showMusic&&p.indexOf("/music/")===0){t="music";k=p.slice(7);var slash=k.indexOf("/");if(slash<=0||slash===k.length-1)t="";}if(t&&k){var enc=k.split("/").map(function(s){try{return encodeURIComponent(decodeURIComponent(s));}catch(e){return encodeURIComponent(s);}}).join("/");var url=cfg.basePath+"entries/"+t+"/"+enc+".json";var req=fetch(url,{headers:{Accept:"application/json"}});req.catch(function(){});window.__fonscapeEntryPreload={path:url,promise:req};}})();</script>`;
}

export function heroPreloadPlugin(config = siteConfig) {
  return {
    name: "fonscape-hero-preload",
    transformIndexHtml(html) {
      const optimizedHtml = applyRssMetadata(applySiteMetadata(localizeGoogleFontStylesheet(html), config), config);
      const withoutStaticHeroPreloads = optimizedHtml.replace(/\s*<link\s+rel="preload"\s+href="[^"]+"\s+as="image"[^>]*fetchpriority="high"\s*\/?>/gu, "");
      const script = buildRoutePreloadScript(buildRoutePreloadConfig(config));
      return withoutStaticHeroPreloads.replace("</head>", `    ${script}\n  </head>`);
    },
  };
}

export function createContentGenerationQueue(runGeneration) {
  let generation = Promise.resolve();
  return () => {
    const currentGeneration = generation.then(runGeneration);
    generation = currentGeneration.catch(() => undefined);
    return currentGeneration;
  };
}

function contentMetadataPlugin() {
  const contentRoot = resolve(process.cwd(), "src/content");
  const imageRoot = resolve(process.cwd(), "public/assets");
  const metadataPath = resolve(process.cwd(), "functions/_generated/content-metadata.js");
  const regenerate = createContentGenerationQueue(async () => {
    await generateResponsiveImages();
    await generateContentArtifacts();
    await Promise.all([generateFontStylesheets(), generateRssFeed(), generateSitemap()]);
  });
  return {
    name: "fonscape-content-metadata",
    async handleHotUpdate({ file, modules, server }) {
      if (file.startsWith(`${imageRoot}/`) && /\.(?:avif|jpe?g|png|webp)$/iu.test(file)) {
        await generateResponsiveImages();
        await generateContentArtifacts();
        server.ws.send({ type: "full-reload" });
        return [];
      }
      if (!file.startsWith(`${contentRoot}/`) || !file.endsWith(".md")) return undefined;
      await regenerate();
      const metadataModule = server.moduleGraph.getModuleById(metadataPath);
      if (metadataModule) server.moduleGraph.invalidateModule(metadataModule);
      return [...modules, ...(metadataModule ? [metadataModule] : [])];
    },
  };
}

export default defineConfig({
  optimizeDeps: {
    include: ["react", "react-dom/client"],
  },
  server: {
    host: "0.0.0.0",
    allowedHosts: ["terminal.local"],
    warmup: {
      clientFiles: ["./src/main.tsx"],
    },
  },
  plugins: [contentMetadataPlugin(), mermaidChunkWarningPlugin(), react(), heroPreloadPlugin()],
  build: {
    // Keep the browser floor of Vite 6's former "modules" default.
    target: ["es2020", "edge88", "firefox78", "chrome87", "safari14"],
    chunkSizeWarningLimit: MERMAID_CHUNK_WARNING_LIMIT_KB,
    manifest: true,
    rollupOptions: {
      onwarn(warning, warn) {
        if (!isKnownMermaidCircularChunkWarning(warning)) warn(warning);
      },
      input: {
        main: resolve(process.cwd(), "index.html"),
      },
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          const path = id.replaceAll("\\", "/");
          const shared = path.match(/\/mermaid\/dist\/chunks\/mermaid\.core\/(chunk-[^/]+)\.mjs$/u);
          if (shared) return `mermaid-${shared[1]}`;
          if (path.includes("/@mermaid-js/parser/dist/")) return `mermaid-parser-${path.split("/").at(-1).replace(/\.mjs$/u, "")}`;
          if (path.endsWith("/cytoscape/dist/cytoscape.esm.mjs")) return "mermaid-cytoscape";
        },
      },
    },
  },
});
