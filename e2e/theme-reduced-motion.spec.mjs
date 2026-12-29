import { expect, test } from "@playwright/test";

const PROBE_ID = "theme-reduced-motion-probe";

async function mountThemeProbe(page) {
  await page.evaluate((probeId) => {
    document.getElementById(probeId)?.remove();
    const shell = document.querySelector(".app-shell");
    if (!shell) throw new Error("Missing .app-shell");
    const probe = document.createElement("div");
    probe.id = probeId;
    probe.style.cssText = "position:fixed;top:0;left:0;width:160px;height:40px;opacity:0;pointer-events:none;z-index:-1;";
    probe.innerHTML = `
      <div class="rich-article">
        <div class="article-prose">
          <h2>Probe Heading</h2>
        </div>
      </div>
      <div class="comment-list">
        <div class="comment-thread"></div>
      </div>
    `;
    shell.appendChild(probe);
  }, PROBE_ID);
}

async function sampleThemeTransitions(page) {
  return page.evaluate((probeId) => {
    const read = (selector) => {
      const node = document.querySelector(selector);
      if (!node) throw new Error(`Missing target: ${selector}`);
      const style = window.getComputedStyle(node);
      return {
        selector,
        transitionDuration: style.transitionDuration,
        transitionProperty: style.transitionProperty,
        transitionTimingFunction: style.transitionTimingFunction,
      };
    };
    const root = `#${probeId}`;
    return {
      appShell: read(".app-shell"),
      headerCenter: read(".header-center"),
      navLink: read(".main-nav a"),
      articleHeading: read(`${root} .article-prose > h2[data-theme-visible]`),
      commentThread: read(`${root} .comment-thread[data-theme-visible]`),
      glassBackdrop: read(".global-glass-backdrop"),
    };
  }, PROBE_ID);
}

test("theme switching disables transitions under prefers-reduced-motion: reduce and preserves them normally", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await expect(page.locator(".header-center")).toBeVisible();
  await mountThemeProbe(page);

  const themeButton = page.getByRole("button", { name: "切换主题" });
  await themeButton.click();
  await expect(page.locator(".app-shell")).toHaveClass(/\btheme-changing\b/u);

  const reduced = await sampleThemeTransitions(page);
  for (const sample of Object.values(reduced)) {
    expect(sample.transitionDuration, `${sample.selector} must not transition under reduced motion`).toBe("0s");
    expect(sample.transitionProperty, `${sample.selector} must clear transition-property under reduced motion`).toBe("none");
  }

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await themeButton.click();
  await expect(page.locator(".app-shell")).toHaveClass(/\btheme-changing\b/u);

  const normal = await sampleThemeTransitions(page);
  for (const key of [
    "appShell",
    "headerCenter",
    "navLink",
    "articleHeading",
    "commentThread",
  ]) {
    expect(Number.parseFloat(normal[key].transitionDuration), `${normal[key].selector} must keep a positive theme transition duration`).toBeGreaterThan(0);
    expect(normal[key].transitionProperty, `${normal[key].selector} must keep transition-property enabled`).not.toBe("none");
    expect(normal[key].transitionTimingFunction, `${normal[key].selector} must keep a timing function`).not.toBe("");
  }
  expect(normal.glassBackdrop.transitionProperty).toBe("opacity");
});
