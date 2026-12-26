import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createServer } from "vite";

const sourceRoot = new URL("../../", import.meta.url);

export function createTestViteServer({ plugins = [] } = {}) {
  return createServer({
    root: fileURLToPath(sourceRoot),
    configFile: false,
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
    plugins,
    server: { middlewareMode: true, ws: false, watch: null },
  });
}

export function patchGlobals(overrides) {
  const originals = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  return () => {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  };
}

export function installJsdom(html = '<div id="root"></div>', options = {}, extraGlobals = {}) {
  const dom = new JSDOM(html, options);
  const restoreGlobals = patchGlobals({
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    ...extraGlobals,
  });
  return {
    dom,
    restore() {
      dom.window.close();
      restoreGlobals();
    },
  };
}

export async function waitFor(assertion, timeout = 10000) {
  const startedAt = Date.now();
  let lastError;
  while (Date.now() - startedAt < timeout) {
    try {
      return assertion();
    } catch (error) {
      lastError = error;
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw lastError || new Error("Timed out while waiting for the expected DOM state.");
}
