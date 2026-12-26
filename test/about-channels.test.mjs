import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
const siteConfigPath = fileURLToPath(new URL("../fonscape.config.js", import.meta.url));

function configFixturePlugin(overrides = {}) {
  return {
    name: "profile-about-config-fixture",
    transform(code, id) {
      if (id !== siteConfigPath) return null;
      const exportStatement = "export default siteConfig;";
      if (!code.includes(exportStatement)) throw new Error("Unable to apply the config test fixture.");
      const patch = JSON.stringify({ showCommunity: false, ...overrides });
      return code.replace(
        exportStatement,
        `const __fixture = ${patch};\nexport default { ...siteConfig, ...__fixture, author: { ...siteConfig.author, ...__fixture.author }, about: { ...siteConfig.about, ...__fixture.about } };`,
      );
    },
  };
}

async function renderWithConfig(modulePath, exportName, props, overrides) {
  const server = await createServer({
    root: sourceRoot,
    configFile: false,
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
    plugins: [configFixturePlugin(overrides)],
    server: { middlewareMode: true, ws: false, watch: null },
  });
  try {
    const mod = await server.ssrLoadModule(modulePath);
    const markup = renderToStaticMarkup(createElement(mod[exportName], props));
    return new JSDOM(markup).window.document;
  } finally {
    await server.close();
  }
}

test("channels resolve accessible links from configured addresses", async () => {
  const server = await createServer({
    configFile: false,
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
    server: { middlewareMode: true, ws: false, watch: null },
  });
  try {
    const { resolveChannels } = await server.ssrLoadModule("/src/pages/AboutPage.tsx");
    const [email] = resolveChannels({ channels: { email: { address: " hello@example.com " } } });
    assert.equal(email.ariaLabel, "发送邮件至 hello@example.com");
    assert.equal(email.href, "mailto:hello@example.com");
    for (const email of [undefined, {}, { address: " " }]) {
      assert.deepEqual(resolveChannels({ channels: { email } }), []);
    }
    const [github] = resolveChannels({ name: "Fons", channels: { github: { url: "https://github.com/name" } } });
    assert.equal(github.ariaLabel, "访问 Fons 的 GITHUB 主页");
    assert.equal(github.href, "https://github.com/name");
  } finally {
    await server.close();
  }
});

test("profile layout keeps a generous comparable-height range before becoming sticky", async () => {
  const server = await createServer({
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true },
  });
  try {
    const { shouldUseStickyProfileLayout } = await server.ssrLoadModule("/src/pages/AboutPage.tsx");
    assert.equal(shouldUseStickyProfileLayout(539, 640), false);
    assert.equal(shouldUseStickyProfileLayout(500, 680), false);
    assert.equal(shouldUseStickyProfileLayout(500, 681), true);
    assert.equal(shouldUseStickyProfileLayout(800, 1024), false);
    assert.equal(shouldUseStickyProfileLayout(800, 1025), true);
  } finally {
    await server.close();
  }
});

test("about page omits empty optional copy and adapts eyebrow-only header class", async () => {
  const cases = [
    {
      name: "all empty or whitespace",
      overrides: {
        author: { tagline: "  ", interests: ["", "  "] },
        about: { eyebrow: " ", greeting: "", summary: "" },
      },
      expectHeader: false,
      expectEyebrowOnly: false,
      expectTagline: null,
      expectInterests: [],
      expectEyebrow: null,
      expectGreeting: null,
      expectSummary: null,
    },
    {
      name: "eyebrow only",
      overrides: {
        author: { tagline: "", interests: [] },
        about: { eyebrow: "HELLO, THIS IS ME", greeting: "", summary: "" },
      },
      expectHeader: true,
      expectEyebrowOnly: true,
      expectTagline: null,
      expectInterests: [],
      expectEyebrow: "HELLO, THIS IS ME",
      expectGreeting: null,
      expectSummary: null,
    },
    {
      name: "greeting only",
      overrides: {
        author: { tagline: "", interests: [] },
        about: { eyebrow: "", greeting: "你好，我是作者。", summary: "" },
      },
      expectHeader: true,
      expectEyebrowOnly: false,
      expectTagline: null,
      expectInterests: [],
      expectEyebrow: null,
      expectGreeting: "你好，我是作者。",
      expectSummary: null,
    },
    {
      name: "full copy with trimmed interests",
      overrides: {
        author: { tagline: "Still becoming.", interests: [" 文学 ", " ", "音乐"] },
        about: { eyebrow: "HELLO", greeting: "你好", summary: "一段摘要" },
      },
      expectHeader: true,
      expectEyebrowOnly: false,
      expectTagline: "Still becoming.",
      expectInterests: ["文学", "音乐"],
      expectEyebrow: "HELLO",
      expectGreeting: "你好",
      expectSummary: "一段摘要",
    },
  ];

  for (const item of cases) {
    const doc = await renderWithConfig("/src/pages/AboutPage.tsx", "AboutPage", {}, item.overrides);
    const profileCopy = doc.querySelector(".about-profile-copy");
    assert.ok(profileCopy, item.name);
    assert.equal(profileCopy.querySelector(":scope > p")?.textContent ?? null, item.expectTagline, `${item.name}: tagline`);
    const interestItems = [...profileCopy.querySelectorAll(".about-interest-list > span")].map((node) => node.textContent);
    assert.deepEqual(interestItems, item.expectInterests, `${item.name}: interests`);
    if (item.expectInterests.length === 0) {
      assert.equal(profileCopy.querySelector(".about-interest-list"), null, `${item.name}: empty interest wrapper`);
    }

    const header = doc.querySelector(".about-story > header");
    assert.equal(Boolean(header), item.expectHeader, `${item.name}: header presence`);
    if (!item.expectHeader) continue;
    assert.equal(header.classList.contains("about-story-header--eyebrow-only"), item.expectEyebrowOnly, `${item.name}: eyebrow-only class`);
    assert.equal(header.querySelector(".eyebrow")?.textContent ?? null, item.expectEyebrow, `${item.name}: eyebrow`);
    assert.equal(header.querySelector("h2")?.textContent ?? null, item.expectGreeting, `${item.name}: greeting`);
    assert.equal(header.querySelector("p")?.textContent ?? null, item.expectSummary, `${item.name}: summary`);
  }
});

test("home page omits empty author tagline and introduction", async () => {
  const cases = [
    {
      name: "empty or whitespace",
      overrides: { author: { tagline: "  ", introduction: " " } },
      expectTagline: null,
      expectIntro: null,
    },
    {
      name: "populated",
      overrides: { author: { tagline: "Still becoming.", introduction: "一段简介" } },
      expectTagline: "Still becoming.",
      expectIntro: "一段简介",
    },
  ];

  for (const item of cases) {
    const doc = await renderWithConfig(
      "/src/pages/HomePage.tsx",
      "HomePage",
      { stats: {}, onStatsTargets: () => {} },
      item.overrides,
    );
    const heading = doc.querySelector(".home-refresh-profile-heading");
    const profile = doc.querySelector(".home-refresh-profile");
    assert.ok(heading && profile, item.name);
    assert.equal(heading.querySelector("em")?.textContent ?? null, item.expectTagline, `${item.name}: tagline`);
    assert.equal(profile.querySelector(":scope > p")?.textContent ?? null, item.expectIntro, `${item.name}: introduction`);
  }
});
