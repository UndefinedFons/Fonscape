import { expect, test } from "@playwright/test";

const TARGETS = [
  ".app-shell",
  ".header-center",
  ".main-nav a",
  ".global-glass-backdrop",
];

async function sampleTransitions(page) {
  return page.evaluate((selectors) => selectors.map((selector) => {
    const node = document.querySelector(selector);
    if (!node) throw new Error(`Missing target: ${selector}`);
    const style = window.getComputedStyle(node);
    return {
      selector,
      duration: Number.parseFloat(style.transitionDuration),
      property: style.transitionProperty,
    };
  }), TARGETS);
}

test("theme switching disables transitions under prefers-reduced-motion: reduce and preserves them normally", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await expect(page.locator(".header-center")).toBeVisible();

  const themeButton = page.getByRole("button", { name: "切换主题" });
  await themeButton.click();
  await expect(page.locator(".app-shell")).toHaveClass(/\btheme-changing\b/u);

  for (const sample of await sampleTransitions(page)) {
    expect(sample.duration, `${sample.selector} must not transition under reduced motion`).toBe(0);
    expect(sample.property, `${sample.selector} must clear transition-property under reduced motion`).toBe("none");
  }

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await themeButton.click();
  await expect(page.locator(".app-shell")).toHaveClass(/\btheme-changing\b/u);

  for (const sample of await sampleTransitions(page)) {
    expect(sample.duration, `${sample.selector} must keep a positive transition duration`).toBeGreaterThan(0);
    expect(sample.property, `${sample.selector} must keep transition-property enabled`).not.toBe("none");
  }
});
