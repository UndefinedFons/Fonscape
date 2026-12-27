import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { readStorage, writeStorage } from "./browserStorage.ts";

export function useThemePreferences(appShellRef: RefObject<HTMLDivElement | null>) {
  const [theme, setTheme] = useState(() => readStorage("localStorage", "theme") || "light");
  const pendingThemeRef = useRef<string | null>(null);
  const themeFrameRef = useRef(0);
  const themeTimerRef = useRef(0);
  const themeVisibleNodesRef = useRef<Element[]>([]);
  const [glassEnabled, setGlassEnabled] = useState(() => readStorage("localStorage", "fonscape:glass") !== "false");
  const [glassTransition, setGlassTransition] = useState<"on" | "off" | null>(null);
  const glassTransitionTimerRef = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    writeStorage("localStorage", "theme", theme);
  }, [theme]);

  useLayoutEffect(() => {
    document.documentElement.dataset.glass = glassEnabled ? "on" : "off";
    if (glassTransition) document.documentElement.dataset.glassTransition = glassTransition;
    else delete document.documentElement.dataset.glassTransition;
    writeStorage("localStorage", "fonscape:glass", String(glassEnabled));
  }, [glassEnabled, glassTransition]);

  const handleGlassChange = useCallback((enabled: boolean) => {
    window.clearTimeout(glassTransitionTimerRef.current);
    setGlassTransition(enabled ? "on" : "off");
    setGlassEnabled(enabled);
    glassTransitionTimerRef.current = window.setTimeout(() => setGlassTransition(null), 600);
  }, []);

  useEffect(() => () => {
    window.clearTimeout(glassTransitionTimerRef.current);
    window.cancelAnimationFrame(themeFrameRef.current);
    window.clearTimeout(themeTimerRef.current);
    pendingThemeRef.current = null;
    for (const node of themeVisibleNodesRef.current) node.removeAttribute("data-theme-visible");
    themeVisibleNodesRef.current = [];
  }, []);

  const toggleTheme = useCallback(() => {
    const currentTheme = pendingThemeRef.current || theme;
    const nextTheme = currentTheme === "light" ? "dark" : "light";
    pendingThemeRef.current = nextTheme;
    window.cancelAnimationFrame(themeFrameRef.current);
    window.clearTimeout(themeTimerRef.current);
    const shell = appShellRef.current;
    const viewportHeight = window.innerHeight;
    const candidates = document.querySelectorAll(".article-prose > *, .comment-list > .comment-thread");
    const visibleNodes: Element[] = [];
    for (const node of candidates) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom >= -80 && rect.top <= viewportHeight + 80) visibleNodes.push(node);
    }
    for (const previous of themeVisibleNodesRef.current) previous.removeAttribute("data-theme-visible");
    for (const node of visibleNodes) node.setAttribute("data-theme-visible", "");
    themeVisibleNodesRef.current = visibleNodes;
    shell?.classList.add("theme-changing");
    themeFrameRef.current = window.requestAnimationFrame(() => {
      themeFrameRef.current = 0;
      pendingThemeRef.current = null;
      document.documentElement.dataset.theme = nextTheme;
      writeStorage("localStorage", "theme", nextTheme);
      setTheme(nextTheme);
      themeTimerRef.current = window.setTimeout(() => {
        themeTimerRef.current = 0;
        shell?.classList.remove("theme-changing");
        for (const node of themeVisibleNodesRef.current) node.removeAttribute("data-theme-visible");
        themeVisibleNodesRef.current = [];
      }, 560);
    });
  }, [appShellRef, theme]);

  return { theme, glassEnabled, glassTransition, handleGlassChange, toggleTheme };
}
