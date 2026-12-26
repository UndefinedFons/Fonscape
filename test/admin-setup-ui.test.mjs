import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import {
  communityOffConfig,
  createAppTestHarness,
  installFetch,
  setInputValue,
  waitFor,
} from "./helpers/app-ui-harness.mjs";

const harness = createAppTestHarness();

test.before(async () => {
  await harness.ensureServer();
});

test.after(async () => {
  await harness.closeServer();
});

test.afterEach(async () => {
  await harness.cleanupAfterEach();
});

test("the admin setup route renders its frame without the public shell", async () => {
  const { document } = harness.installDom();
  installFetch();
  await harness.mountApp();

  await waitFor(() => {
    assert.equal(document.querySelector("h1")?.textContent, "创建管理员");
  });

  assert.ok(document.querySelector("main.admin-setup-page > section.admin-setup-panel"));
  assert.equal(document.querySelector(".site-header"), null);
  assert.equal(document.querySelector("footer"), null);
  assert.equal(document.querySelector('nav[aria-label="主导航"]'), null);

  const token = document.querySelector("#admin-setup-token");
  assert.ok(token);
  assert.equal(token.type, "text");
  assert.equal(token.value, "");
  assert.equal(token.hasAttribute("hidden"), false);
});

test("the password control toggles visibility while retaining the entered value", async () => {
  const { document } = harness.installDom();
  installFetch();
  await harness.mountApp();
  await waitFor(() => assert.equal(document.querySelector("#admin-setup-password")?.type, "password"));

  const password = document.querySelector("#admin-setup-password");
  const visibilityButton = document.querySelector(".password-visibility-button");
  await setInputValue(password, "secret1");
  assert.equal(password.value, "secret1");
  assert.equal(visibilityButton.getAttribute("aria-label"), "显示密码");

  await act(async () => visibilityButton.click());
  assert.equal(password.type, "text");
  assert.equal(password.value, "secret1");
  assert.equal(visibilityButton.getAttribute("aria-label"), "隐藏密码");
  assert.equal(visibilityButton.getAttribute("aria-pressed"), "true");

  await act(async () => visibilityButton.click());
  assert.equal(password.type, "password");
  assert.equal(visibilityButton.getAttribute("aria-label"), "显示密码");
  assert.equal(visibilityButton.getAttribute("aria-pressed"), "false");
});

test("an asynchronous setup status failure is shown in the form", async () => {
  const { document } = harness.installDom();
  installFetch({ setup: { status: 503, payload: { error: "初始化服务暂时不可用" } } });
  await harness.mountApp();

  await waitFor(() => {
    const error = document.querySelector('[role="alert"]');
    assert.ok(error);
    assert.match(error.textContent, /初始化服务暂时不可用/u);
  });
  assert.ok(document.querySelector("#admin-setup-token"));
});

test("an already initialized site redirects away from setup", async () => {
  const { document, replaceCalls } = harness.installDom();
  installFetch({ setup: { initialized: true } });
  await harness.mountApp();

  await waitFor(() => {
    if (!replaceCalls.includes("/")) throw new Error(`redirect calls: ${JSON.stringify(replaceCalls)}; body: ${document.body.textContent}`);
  });
});

test("community-off configuration hides community entry points and retires setup", async () => {
  const customServer = await harness.createCustomServer(communityOffConfig);
  const { document } = harness.installDom("/admin/setup");
  const requests = installFetch();
  await harness.mountApp(customServer);

  await waitFor(() => {
    assert.equal(window.location.pathname, "/");
    assert.ok(document.querySelector("main.home-page"));
  });
  assert.equal(document.querySelector(".admin-setup-page"), null);
  assert.equal(document.querySelector(".account-nav-button"), null);
  assert.equal(document.querySelector('nav[aria-label="主导航"] a[href="/friends"]'), null);
  assert.equal(requests.includes("/api/auth/session"), false, "disabled community does not request an account session");
});
