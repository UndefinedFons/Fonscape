import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { getEnabledCollectionTypes } from "../src/sectionAvailability.ts";
import {
  button,
  commentFixture,
  communityOnConfig,
  createAppTestHarness,
  installFetch,
  makeResponse,
  member,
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

test("session refreshes cannot overwrite newer authentication or session results", async () => {
  const { document } = harness.installDom("/");
  const { CommunityProvider, useCommunity } = await harness.viteServer.ssrLoadModule("/src/community/CommunityProvider.tsx");
  const pending = [];
  globalThis.fetch = async (input) => {
    if (input === "/api/auth/session") return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    if (input === "/api/auth/logout") return makeResponse({ ok: true });
    return makeResponse({ user: member });
  };
  let community;
  function Viewer() {
    community = useCommunity();
    return createElement("p", null, `${community.viewer?.id || "guest"}:${community.loading ? "loading" : "ready"}`);
  }
  await harness.mountComponent(createElement(CommunityProvider, null, createElement(Viewer)));
  assert.equal(pending.length, 1);
  await act(async () => community.login({ username: member.username, password: "password" }));
  assert.equal(document.querySelector("p").textContent, "member-1:ready");
  await act(async () => pending[0].resolve(makeResponse({ user: null, accountNotice: "stale" })));
  assert.equal(document.querySelector("p").textContent, "member-1:ready");
  assert.equal(community.accountNotice, "");

  let older;
  let newer;
  await act(async () => { older = community.refresh(); newer = community.refresh(); });
  await act(async () => { pending[2].resolve(makeResponse({ user: member, accountNotice: "current" })); await newer; });
  await act(async () => { pending[1].resolve(makeResponse({ user: null, accountNotice: "stale" })); await older; });
  assert.equal(document.querySelector("p").textContent, "member-1:ready");
  assert.equal(community.accountNotice, "current");

  let beforeLogout;
  await act(async () => { beforeLogout = community.refresh(); });
  await act(async () => community.logout());
  await act(async () => { pending[3].resolve(makeResponse({ user: member })); await beforeLogout; });
  assert.equal(document.querySelector("p").textContent, "guest:ready");

  let beforeRegister;
  await act(async () => { beforeRegister = community.refresh(); });
  await act(async () => community.register({ username: member.username, password: "password" }));
  await act(async () => { pending[4].reject(new Error("stale network failure")); await beforeRegister; });
  assert.equal(document.querySelector("p").textContent, "member-1:ready");
});

test("a temporary session failure preserves a reply draft and identity changes discard it", async () => {
  harness.installDom("/friends");
  let session = member;
  let unavailable = false;
  const comments = [commentFixture("thread")];
  await harness.mountFixture({ handleApi: (url) => {
    if (url.pathname === "/api/auth/session") {
      return unavailable
        ? Response.json({ error: "temporary failure", code: "temporary_failure" }, { status: 503 })
        : Response.json({ user: session });
    }
    if (url.pathname === "/api/comments") return Response.json({ comments, total: 1, page: 1, pageSize: 20, totalPages: 1 });
    return undefined;
  } });
  const replyButton = () => document.querySelector("#comment-thread .comment-actions button");
  const replyField = () => document.querySelector(".comment-composer--reply textarea");
  await waitFor(() => assert.ok(replyButton()));
  await act(async () => replyButton().click());
  const field = await waitFor(() => { assert.ok(replyField()); return replyField(); });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "尚未发送");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  unavailable = true;
  await act(async () => window.dispatchEvent(new Event("focus")));
  assert.equal(replyField(), field, "a temporary failure keeps the mounted editor");
  assert.equal(replyField().value, "尚未发送");
  unavailable = false;
  await act(async () => window.dispatchEvent(new Event("focus")));
  assert.equal(replyField().value, "尚未发送", "refreshing the same identity keeps the draft");
  session = { ...member, id: "member-2", username: "other" };
  await act(async () => window.dispatchEvent(new Event("focus")));
  await waitFor(() => assert.ok(replyButton()));
  assert.equal(replyField(), null, "switching identities closes the previous editor");
  await act(async () => replyButton().click());
  assert.equal(replyField()?.value, "", "the new identity cannot see the previous draft");
  session = null;
  await act(async () => window.dispatchEvent(new Event("focus")));
  await waitFor(() => assert.equal(replyField(), null));
  session = member;
  await act(async () => window.dispatchEvent(new Event("focus")));
  await waitFor(() => assert.ok(replyButton()));
  await act(async () => replyButton().click());
  assert.equal(replyField()?.value, "", "a confirmed sign-out also discards the draft");
});

test("a published comment updates the article card count after returning to the list", async () => {
  harness.installDom("/posts");
  let comments = [];
  await harness.mountFixture({ handleApi: (url, options) => {
    if (url.pathname !== "/api/comments") return undefined;
    if (options.method === "POST") {
      const created = commentFixture("new-comment", { body: JSON.parse(options.body).body });
      comments = [created];
      return Response.json({ comment: created }, { status: 201 });
    }
    return Response.json({ comments, total: comments.length, page: 1, pageSize: 20, totalPages: 1 });
  } });
  const card = () => document.querySelector('.article-grid a[href="/post/first"]');
  const cardComments = () => [...(card()?.querySelectorAll(".post-meta > span") || [])].at(3)?.textContent?.trim();
  await waitFor(() => assert.equal(cardComments(), "0"));
  await act(async () => card().click());
  await waitFor(() => assert.equal(document.querySelector(".article-intro-copy h1")?.textContent, "first"));
  const field = await waitFor(() => {
    const item = document.querySelector(".comment-composer textarea");
    assert.ok(item);
    return item;
  });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "新的评论");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => document.querySelector(".comment-composer").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await waitFor(() => assert.match(document.querySelector(".comments-heading")?.textContent || "", /1 条评论/u));
  await act(async () => button("返回").click());
  await waitFor(() => assert.equal(cardComments(), "1"));
});

test("collapsed replies toggle the inert boundary along with their expansion state", async () => {
  harness.installDom("/friends");
  const comments = [commentFixture("parent"), commentFixture("reply-1", { parentId: "parent" }), commentFixture("reply-2", { parentId: "parent" })];
  await harness.mountFixture({ handleApi: (url) => url.pathname === "/api/comments" ? Response.json({ comments, total: 3, page: 1, pageSize: 20, totalPages: 1 }) : undefined });
  await waitFor(() => assert.ok(document.querySelector(".comment-replies-extra")));
  const replies = document.querySelector(".comment-replies-extra");
  assert.equal(replies.hasAttribute("inert"), true, "hidden reply controls must be excluded from keyboard focus");
  assert.equal(replies.getAttribute("aria-hidden"), "true");
  await act(async () => document.querySelector(".comment-replies-toggle").click());
  assert.equal(replies.hasAttribute("inert"), false);
  assert.equal(replies.getAttribute("aria-hidden"), "false");
  await act(async () => document.querySelector(".comment-replies-toggle").click());
  assert.equal(replies.hasAttribute("inert"), true);
});

test("account messages refresh on reopening and invalidate after writes without accepting late stale responses", async () => {
  harness.installDom("/friends");
  let comments = [commentFixture("cached", { contentType: "post", contentSlug: "site-friends" })];
  let deferComments = false;
  let failComments = false;
  let finishComments;
  let finishFailedComments;
  let commentRequests = 0;
  const fixtureServer = await harness.mountFixture({ handleApi: (url, options) => {
    if (url.pathname === "/api/me/comments") {
      commentRequests += 1;
      if (failComments) {
        return new Promise((resolve) => { finishFailedComments = resolve; });
      }
      if (deferComments) return new Promise((resolve) => { finishComments = resolve; });
      return Response.json({ comments });
    }
    if (url.pathname === "/api/auth/logout") return Response.json({ ok: true });
    if (url.pathname.startsWith("/api/comments/") && options.method === "DELETE") {
      comments = comments.map((item) => item.id === url.pathname.split("/").at(-1) ? { ...item, status: "deleted" } : item);
      return Response.json({ ok: true });
    }
    if (url.pathname !== "/api/comments") return undefined;
    if (options.method === "POST") {
      const created = commentFixture("created", { body: JSON.parse(options.body).body, contentType: "post", contentSlug: "site-friends" });
      comments = [created, ...comments];
      return Response.json({ comment: created }, { status: 201 });
    }
    const published = comments.filter((item) => item.status === "published");
    return Response.json({ comments: published, total: published.length, page: 1, pageSize: 20, totalPages: 1 });
  } });
  const data = await fixtureServer.ssrLoadModule("/src/community/accountData.ts");
  const openMessages = async () => {
    await act(async () => document.querySelector(".account-nav-button").click());
    await waitFor(() => assert.ok(document.querySelector(".account-profile-form")));
    await act(async () => button("我的消息").click());
    await waitFor(() => assert.ok(document.querySelector(".account-comment-list")));
  };
  const close = async () => {
    const callbacks = [];
    const originalSetTimeout = window.setTimeout;
    const originalClearTimeout = window.clearTimeout;
    window.setTimeout = (callback, delay, ...args) => delay === 240 ? (callbacks.push(callback), -1) : originalSetTimeout(callback, delay, ...args);
    window.clearTimeout = (id) => { if (id !== -1) originalClearTimeout(id); };
    try {
      await act(async () => document.querySelector('.account-dialog [aria-label="关闭"]').click());
      assert.equal(callbacks.length, 1);
      await act(async () => callbacks[0]());
      assert.equal(document.querySelector(".account-dialog"), null);
    } finally {
      window.setTimeout = originalSetTimeout;
      window.clearTimeout = originalClearTimeout;
    }
  };
  await waitFor(() => assert.ok(document.querySelector(".comment-composer textarea")));
  await openMessages();
  await close();
  const field = document.querySelector(".comment-composer textarea");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "new message");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => document.querySelector(".comment-composer").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await waitFor(() => assert.equal(comments.length, 2));
  assert.equal(data.cachedMyComments(member.id), undefined, "a successful POST must invalidate account messages");
  await openMessages();
  await waitFor(() => assert.match(document.querySelector(".account-comment-list").textContent, /new message/u));
  await close();
  const remove = [...document.querySelectorAll("#comment-created button")].find((item) => item.textContent === "删除");
  assert.ok(remove);
  await act(async () => remove.click());
  await act(async () => remove.click());
  await waitFor(() => assert.equal(comments[0].status, "deleted"));
  assert.equal(data.cachedMyComments(member.id), undefined, "a successful DELETE must invalidate account messages");
  await openMessages();
  await waitFor(() => assert.ok(document.querySelector(".account-comment-list .comment-state--deleted")));
  await close();

  comments = [commentFixture("remote", { contentType: "post", contentSlug: "site-friends" }), ...comments];
  deferComments = true;
  const beforeRefresh = commentRequests;
  await openMessages();
  assert.doesNotMatch(document.querySelector(".account-comment-list").textContent, /remote/u, "cached messages remain usable while the refresh is pending");
  assert.equal(commentRequests, beforeRefresh + 1, "prefetch and message tab must share the pending refresh");
  deferComments = false;
  await act(async () => finishComments(Response.json({ comments })));
  await waitFor(() => assert.match(document.querySelector(".account-comment-list").textContent, /remote/u));
  await close();

  deferComments = true;
  const stale = data.loadMyComments(member.id, true);
  data.invalidateAccountData();
  deferComments = false;
  const fresh = await data.loadMyComments(member.id, true);
  finishComments(Response.json({ comments: [comments.at(-1)] }));
  await stale;
  assert.equal(data.cachedMyComments(member.id), fresh, "an invalidated request cannot overwrite the newer cache");
  await openMessages();
  await close();

  failComments = true;
  const beforeFailedRefresh = commentRequests;
  await openMessages();
  await waitFor(() => assert.ok(commentRequests > beforeFailedRefresh));
  await waitFor(() => assert.equal(typeof finishFailedComments, "function"));
  const failedRefresh = data.loadMyComments(member.id, true);
  await act(async () => {
    finishFailedComments(Response.json({ error: "temporary failure", code: "temporary_failure" }, { status: 503 }));
    await failedRefresh.then(() => assert.fail("the injected refresh must reject"), () => undefined);
  });
  const retainedMessages = document.querySelector(".account-comment-list");
  assert.ok(retainedMessages, "a failed refresh must leave the previously loaded message list visible");
  assert.match(retainedMessages.textContent, /remote/u);
  assert.equal(document.querySelector(".account-tab-panel .community-inline-error"), null, "a failed refresh must not replace messages that were loaded successfully");

  await act(async () => button("退出登录").click());
  assert.equal(data.cachedMyComments(member.id), undefined, "logout clears account data");
});

test("anonymous account access remains available while content search is stalled", async () => {
  const restoreSearchChunks = await harness.enableSearchChunks();
  const { document } = harness.installDom("/");
  const requests = installFetch({ search: "stall" });
  try {
    await harness.mountApp();
    const accountButton = await waitFor(() => document.querySelector(".account-nav-button"));
    await act(async () => accountButton.click());
    await waitFor(() => assert.equal(document.querySelector(".account-auth-head h2")?.textContent, "欢迎回来"));
    assert.deepEqual(requests.filter((path) => path.includes("/fonscape/content/search/")), [], "anonymous login must not request collection titles");
    const dialog = document.querySelector('[role="dialog"]');
    const closeCallbacks = [];
    const originalSetTimeout = window.setTimeout;
    const originalClearTimeout = window.clearTimeout;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 240) { closeCallbacks.push(callback); return -1; }
      return originalSetTimeout(callback, delay, ...args);
    };
    window.clearTimeout = (id) => { if (id !== -1) originalClearTimeout(id); };
    try {
      await act(async () => dialog.querySelector('button[aria-label="关闭"]').click());
      assert.equal(document.querySelector('[role="dialog"]'), dialog, "close retains the same dialog container during its animation");
      assert.ok(dialog.parentElement.classList.contains("is-closing"));
      assert.equal(closeCallbacks.length, 1, "the existing 240 ms close timer must own removal");
      await act(async () => closeCallbacks[0]());
      assert.equal(document.querySelector('[role="dialog"]'), null);
    } finally {
      window.setTimeout = originalSetTimeout;
      window.clearTimeout = originalClearTimeout;
    }
  } finally {
    restoreSearchChunks();
  }
});

test("search index errors stay in the dialog and retry with a fresh request", async () => {
  const restoreSearchChunks = await harness.enableSearchChunks();
  const enabledTypeCount = getEnabledCollectionTypes(communityOnConfig).length;
  const { document } = harness.installDom("/");
  const requests = installFetch({ search: "fail-once" });
  try {
    await harness.mountApp();
    await waitFor(() => document.querySelector('button[aria-label="打开搜索"]'));
    await act(async () => document.querySelector('button[aria-label="打开搜索"]').click());
    await waitFor(() => assert.ok(document.querySelector(".search-load-error")));
    assert.ok(document.querySelector(".search-dialog"), "the dialog remains mounted around its content error");
    assert.equal(document.querySelector(".app-error-boundary"), null, "search failure does not replace the application");
    assert.equal(requests.filter((path) => path.includes("/fonscape/content/search/")).length, enabledTypeCount);

    await act(async () => document.querySelector(".search-load-error button").click());
    await waitFor(() => assert.equal(document.querySelector(".no-results")?.textContent, "没有找到相关内容，换个词试试。"));
    assert.equal(requests.filter((path) => path.includes("/fonscape/content/search/")).length, enabledTypeCount + 1, "retry starts a fresh request for the failed collection index");
  } finally {
    restoreSearchChunks();
  }
});

test("signed-in profile opens without title requests and message tab remains available", async () => {
  const restoreSearchChunks = await harness.enableSearchChunks();
  const { document } = harness.installDom("/");
  const requests = installFetch({ session: { user: member } });
  try {
    await harness.mountApp();
    const accountButton = await waitFor(() => document.querySelector(".account-nav-button"));
    await act(async () => accountButton.click());
    await waitFor(() => assert.ok(document.querySelector(".account-profile-form")));
    assert.deepEqual(requests.filter((path) => path.includes("/fonscape/content/search/")), [], "profile fields do not need article titles");

    const messagesTab = [...document.querySelectorAll('.account-mode-tabs [role="tab"]')].find((item) => item.textContent === "我的消息");
    await act(async () => messagesTab.click());
    await waitFor(() => assert.ok(document.querySelector('.account-tab-panel .community-inline-error, .account-tab-panel .account-empty')));
    assert.equal(messagesTab.getAttribute("aria-selected"), "true");
    const enabledTypes = getEnabledCollectionTypes(communityOnConfig);
    assert.ok(requests.filter((path) => path.includes("/fonscape/content/search/")).every((path) => enabledTypes.some((type) => path.includes(`/search/${type}/`))), "hidden collection indexes remain unused");
  } finally {
    restoreSearchChunks();
  }
});

async function mountStats() {
  harness.installDom("/");
  const { useContentStats } = await harness.viteServer.ssrLoadModule("/src/useContentStats.ts");
  let stats;
  function Probe() {
    stats = useContentStats();
    return null;
  }
  await harness.mountComponent(createElement(Probe));
  return () => stats;
}

test("late statistics preserve newer views and comment deletions while filling untouched fields", async () => {
  const stats = await mountStats();
  const snapshot = Promise.withResolvers();
  globalThis.fetch = async (url) => url === "/api/content/view" ? makeResponse({ views: 11 }) : snapshot.promise;
  const pending = stats().requestContentStats(["first", "second", "third"].map((slug) => ({ type: "post", slug })));
  await act(async () => {
    await stats().recordContentView("post", "first");
    stats().updateCommentStats("post", "first", 3);
    stats().updateCommentStats("post", "second", 0);
  });
  await act(async () => {
    snapshot.resolve(makeResponse({ stats: { post: {
      first: { views: 10, comments: 2 },
      second: { views: 8, comments: 1 },
      third: { views: 7, comments: 6 },
    } } }));
    await pending;
  });
  assert.deepEqual(stats().contentStats.post, {
    first: { views: 11, comments: 3 },
    second: { views: 8, comments: 0 },
    third: { views: 7, comments: 6 },
  });
});

test("view recording retries failures and deduplicates successes without session storage", async () => {
  const stats = await mountStats();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get() { throw new DOMException("Storage blocked", "SecurityError"); },
  });
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1 ? makeResponse({}, 503) : makeResponse({ views: 4 });
  await act(async () => {
    for (let i = 0; i < 3; i++) await stats().recordContentView("post", "first");
  });
  assert.equal(calls, 2);
  assert.equal(stats().contentStats.post.first.views, 4);
});

test("AccountDialog resets local profile state when viewer switches directly between accounts", async () => {
  harness.installDom("/friends");
  let session = { ...member, id: "member-a", username: "usera", nickname: "账户甲" };
  await harness.mountFixture({ handleApi: (url) => {
    if (url.pathname === "/api/auth/session") return Response.json({ user: session });
    if (url.pathname === "/api/comments") return Response.json({ comments: [], total: 0, page: 1, pageSize: 20, totalPages: 1 });
    return undefined;
  } });
  await waitFor(() => assert.ok(document.querySelector(".account-nav-button")));
  await act(async () => document.querySelector(".account-nav-button").click());
  const input = await waitFor(() => {
    const field = document.querySelector(".account-profile-form input");
    assert.ok(field);
    return field;
  });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "未保存昵称");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(document.querySelector(".account-profile-form input").value, "未保存昵称");

  session = { ...member, id: "member-b", username: "userb", nickname: "账户乙" };
  await act(async () => window.dispatchEvent(new Event("focus")));
  await waitFor(() => assert.equal(document.querySelector(".account-profile-form input")?.value, "账户乙"));
});

test("CommentComposer preserves new text entered while an earlier submission is in flight", async () => {
  harness.installDom("/friends");
  const pendingPost = Promise.withResolvers();
  await harness.mountFixture({ handleApi: (url, options) => {
    if (url.pathname !== "/api/comments") return undefined;
    if (options.method === "POST") return pendingPost.promise;
    return Response.json({ comments: [], total: 0, page: 1, pageSize: 20, totalPages: 1 });
  } });
  const field = await waitFor(() => {
    const item = document.querySelector(".comment-composer textarea");
    assert.ok(item);
    return item;
  });
  const setText = async (value) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  await setText("第一条评论");
  await act(async () => document.querySelector(".comment-composer").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await setText("发送途中补充的草稿");
  await act(async () => {
    pendingPost.resolve(Response.json({ comment: commentFixture("sent", { body: "第一条评论" }) }, { status: 201 }));
  });
  assert.equal(field.value, "发送途中补充的草稿");
});

test("groupCommentThreads groups thousands of replies in chronological order", async () => {
  const { groupCommentThreads } = await harness.viteServer.ssrLoadModule("/src/community/commentUtils.ts");
  const root = commentFixture("root", { createdAt: 100 });
  const replies = Array.from({ length: 3000 }, (_, index) => commentFixture(`reply-${index}`, {
    parentId: "root",
    createdAt: 3100 - index,
  }));
  const threads = groupCommentThreads([root, ...replies]);
  assert.equal(threads.length, 1);
  assert.equal(threads[0].replies.length, 3000);
  assert.equal(threads[0].replies[0].id, "reply-2999");
  assert.equal(threads[0].replies.at(-1).id, "reply-0");
});

test("notification feeds retain cached items on refresh failure and offer retry when empty", async () => {
  harness.installDom("/friends");
  let failReplies = false;
  await harness.mountFixture({ handleApi: (url) => {
    if (url.pathname === "/api/me/replies") {
      return failReplies
        ? Response.json({ error: "暂不可用", code: "temporary_failure" }, { status: 503 })
        : Response.json({
          replies: [{
            id: "reply-cached",
            body: "已缓存回复",
            createdAt: Date.now(),
            contentType: "post",
            contentSlug: "site-friends",
            repliedToBody: "原文",
            repliedToCommentId: "parent-1",
            unread: true,
            author: { id: "member-2", nickname: "朋友", role: "member", avatarUrl: null, avatarUpdatedAt: null },
          }],
          hasMore: false,
          nextCursor: null,
        });
    }
    if (url.pathname === "/api/comments") return Response.json({ comments: [], total: 0, page: 1, pageSize: 20, totalPages: 1 });
    return undefined;
  } });
  const closeAccountDialog = async () => {
    const callbacks = [];
    const originalSetTimeout = window.setTimeout;
    const originalClearTimeout = window.clearTimeout;
    window.setTimeout = (callback, delay, ...args) => delay === 240 ? (callbacks.push(callback), -1) : originalSetTimeout(callback, delay, ...args);
    window.clearTimeout = (id) => { if (id !== -1) originalClearTimeout(id); };
    try {
      await act(async () => document.querySelector('.account-dialog [aria-label="关闭"]').click());
      assert.equal(callbacks.length, 1);
      await act(async () => callbacks[0]());
      assert.equal(document.querySelector(".account-dialog"), null);
    } finally {
      window.setTimeout = originalSetTimeout;
      window.clearTimeout = originalClearTimeout;
    }
  };
  await waitFor(() => assert.ok(document.querySelector(".account-nav-button")));
  await act(async () => document.querySelector(".account-nav-button").click());
  await waitFor(() => assert.ok(document.querySelector(".account-profile-form")));
  await act(async () => button("收到回复").click());
  await waitFor(() => assert.match(document.querySelector(".account-reply-list")?.textContent || "", /已缓存回复/u));
  await closeAccountDialog();

  failReplies = true;
  await act(async () => document.querySelector(".account-nav-button").click());
  await waitFor(() => assert.ok(document.querySelector(".account-profile-form")));
  await act(async () => button("收到回复").click());
  await waitFor(() => assert.match(document.querySelector(".account-reply-list")?.textContent || "", /已缓存回复/u));
  assert.equal(document.querySelector(".account-tab-panel .community-inline-error"), null);
});

test("notification tabs revalidate after initial prefetch while the account dialog remains open", async () => {
  harness.installDom("/friends");
  let adminSession = { ...member, id: "admin-1", username: "admin", nickname: "站长", role: "admin", unreadReplies: 0, unreadAdminComments: 0 };
  let replyRequests = 0;
  let adminCommentRequests = 0;
  let hasNewNotifications = false;
  await harness.mountFixture({ handleApi: (url) => {
    if (url.pathname === "/api/auth/session") return Response.json({ user: adminSession });
    if (url.pathname === "/api/me/comments") return Response.json({ comments: [] });
    if (url.pathname === "/api/me/replies") {
      replyRequests += 1;
      const body = hasNewNotifications ? "新回复" : "旧回复";
      return Response.json({
        replies: [{
          id: hasNewNotifications ? "reply-new" : "reply-old",
          body,
          createdAt: Date.now(),
          contentType: "post",
          contentSlug: "site-friends",
          repliedToBody: "原文",
          repliedToCommentId: "parent-1",
          unread: hasNewNotifications,
          author: { id: "member-2", nickname: "朋友", role: "member", avatarUrl: null, avatarUpdatedAt: null },
        }],
        hasMore: false,
        nextCursor: null,
      });
    }
    if (url.pathname === "/api/me/admin-comments") {
      adminCommentRequests += 1;
      const body = hasNewNotifications ? "新评论" : "旧评论";
      return Response.json({
        comments: [commentFixture(hasNewNotifications ? "comment-new" : "comment-old", {
          body,
          createdAt: Date.now(),
          contentType: "post",
          contentSlug: "site-friends",
          unread: hasNewNotifications,
          author: { id: "member-2", nickname: "朋友", role: "member", avatarUrl: null, avatarUpdatedAt: null },
        })],
        hasMore: false,
        nextCursor: null,
      });
    }
    if (url.pathname === "/api/comments") return Response.json({ comments: [], total: 0, page: 1, pageSize: 20, totalPages: 1 });
    return undefined;
  } });
  await waitFor(() => assert.ok(document.querySelector(".account-nav-button")));
  await act(async () => document.querySelector(".account-nav-button").click());
  await waitFor(() => assert.ok(document.querySelector(".account-profile-form")));
  await waitFor(() => assert.equal(replyRequests, 1));
  await waitFor(() => assert.equal(adminCommentRequests, 1));
  // Let initial prefetch promise resolutions settle into cache before activating tabs.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  hasNewNotifications = true;
  adminSession = { ...adminSession, unreadReplies: 1, unreadAdminComments: 1 };
  const tabButton = (label) => [...document.querySelectorAll('.account-mode-tabs [role="tab"]')].find((item) => item.textContent?.includes(label));
  await act(async () => window.dispatchEvent(new Event("focus")));
  await waitFor(() => assert.ok(tabButton("收到回复")?.textContent?.includes("1")));

  await act(async () => tabButton("收到回复").click());
  await waitFor(() => assert.match(document.querySelector(".account-reply-list")?.textContent || "", /新回复/u));
  assert.ok(replyRequests >= 2, "activating 收到回复 must revalidate after prefetch completes");

  await act(async () => tabButton("收到评论").click());
  await waitFor(() => assert.match(document.querySelector(".account-received-list")?.textContent || "", /新评论/u));
  assert.ok(adminCommentRequests >= 2, "activating 收到评论 must revalidate after prefetch completes");
});
