import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  friendEntryFromApplication,
  friendEntryJson,
  parseFriendApplication,
} from "../src/community/friendApplication.ts";
import { createTestViteServer, installJsdom, patchGlobals, waitFor } from "./helpers/vite-dom.mjs";

const validBlock = [
  "先说一句普通留言。",
  "【友链申请】",
  'site: "风栖小站"',
  'url: "https://example.com/blog"',
  'desc: "记录生活与技术"',
  'color: "#AABBCC"',
  "也谢谢你维护这个页面。",
].join("\n");

test("friend applications require a standalone marker and accept surrounding prose", () => {
  assert.equal(parseFriendApplication("这里提到【友链申请】但不是申请块。"), null);
  const application = parseFriendApplication(validBlock);
  assert.equal(application.valid, true);
  assert.deepEqual(application.data, {
    site: "风栖小站",
    url: "https://example.com/blog",
    desc: "记录生活与技术",
    color: "#aabbcc",
  });
});

test("friend applications reject missing, duplicate, and unsafe values", () => {
  const application = parseFriendApplication([
    "【友链申请】",
    "site: first",
    "site: second",
    "url: javascript:alert(1)",
    "color: pink",
  ].join("\n"));
  assert.equal(application.valid, false);
  assert.ok(application.errors.some((error) => error.includes("site 字段不能重复")));
  assert.ok(application.errors.some((error) => error.includes("缺少 desc")));
  assert.ok(application.errors.some((error) => error.includes("HTTP 或 HTTPS")));
  assert.ok(application.errors.some((error) => error.includes("十六进制")));
});

test("repository friend entries use the comment author identity", () => {
  const application = parseFriendApplication(`${validBlock}\nowner: "申请者自己填写的旧值"`);
  const entry = friendEntryFromApplication(application, { id: "user-42", nickname: "小丰" });
  assert.deepEqual(entry, {
    name: "风栖小站",
    url: "https://example.com/blog",
    description: "记录生活与技术",
    owner: "小丰",
    userId: "user-42",
    color: "#aabbcc",
  });
  assert.deepEqual(JSON.parse(friendEntryJson(application, { id: "user-42", nickname: "小丰" })), entry);
});

test("friends UI omits owner from the template and restricts the copy action to admins on valid applications", async () => {
  const server = await createTestViteServer();
  const { restore } = installJsdom('<div id="root"></div>', { url: "https://fonscape.test/friends" });
  let currentViewer = null;
  const restoreFetch = patchGlobals({
    fetch: async (input) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) return Response.json({ user: currentViewer });
      return Response.json({});
    },
  });
  let root;
  try {
    const [{ FriendRequestGuide }, { CommentItem }, { CommunityProvider, useCommunity }] = await Promise.all([
      server.ssrLoadModule("/src/pages/FriendsPage.tsx"),
      server.ssrLoadModule("/src/community/CommentItem.tsx"),
      server.ssrLoadModule("/src/community/CommunityProvider.tsx"),
    ]);

    function ViewerProbe() {
      const { viewer, loading } = useCommunity();
      return createElement("span", {
        "data-viewer-ready": loading ? "0" : "1",
        "data-viewer-role": viewer?.role || "guest",
      });
    }

    const guideHtml = renderToStaticMarkup(createElement(FriendRequestGuide));
    assert.match(guideHtml, /site:/u);
    assert.match(guideHtml, /url:/u);
    assert.match(guideHtml, /desc:/u);
    assert.match(guideHtml, /color:/u);
    assert.doesNotMatch(guideHtml, /owner:/u);
    assert.match(guideHtml, /aria-live="polite"/u);

    const makeComment = (id, body, canDelete = true) => ({
      id,
      parentId: null,
      replyTo: null,
      replyToUser: null,
      body,
      status: "published",
      createdAt: 100,
      updatedAt: 100,
      editedAt: null,
      canDelete,
      author: { id: "user-42", nickname: "小丰", role: "member", avatarUrl: null, avatarUpdatedAt: null },
    });
    const baseProps = {
      replies: [],
      targetType: "post",
      slug: "site-friends",
      onRefresh() {},
      locatedCommentId: "",
      activeReplyId: "",
      closingReplyId: "",
      replySwitchInProgress: false,
      onReplyOpen() {},
      onReplyClose() {},
      onReplyClosed() {},
      friendApplicationEnabled: true,
    };

    const renderWithViewer = async (viewer, comment) => {
      if (root) {
        await act(async () => root.unmount());
        root = null;
      }
      currentViewer = viewer;
      root = createRoot(document.getElementById("root"));
      await act(async () => {
        root.render(createElement(
          CommunityProvider,
          null,
          createElement(ViewerProbe),
          createElement("ul", null, createElement(CommentItem, { ...baseProps, comment })),
        ));
      });
      await waitFor(() => {
        const probe = document.querySelector("[data-viewer-ready]");
        assert.equal(probe?.getAttribute("data-viewer-ready"), "1");
        assert.equal(probe?.getAttribute("data-viewer-role"), viewer?.role || "guest");
        const actions = [...document.querySelectorAll(".comment-actions button")];
        assert.ok(actions.length > 0);
      });
    };

    const actionLabels = () => [...document.querySelectorAll(".comment-actions button")].map((item) => item.textContent.trim());
    const admin = { id: "admin-1", username: "admin", nickname: "博主", role: "admin", status: "active", unreadReplies: 0, unreadAdminComments: 0, avatarUrl: null, avatarUpdatedAt: null, createdAt: 1 };
    const member = { id: "member-1", username: "member", nickname: "读者", role: "member", status: "active", unreadReplies: 0, unreadAdminComments: 0, avatarUrl: null, avatarUpdatedAt: null, createdAt: 1 };

    await renderWithViewer(admin, makeComment("c-valid", validBlock, true));
    await waitFor(() => {
      assert.deepEqual(actionLabels(), ["回复", "删除", "复制友链 JSON"]);
    });
    assert.equal(document.querySelector('.comment-actions button[aria-label="复制友链 JSON"]')?.getAttribute("aria-live"), "polite");

    await renderWithViewer(member, makeComment("c-valid", validBlock, true));
    assert.deepEqual(actionLabels(), ["回复", "删除"]);

    await renderWithViewer(admin, makeComment("c-plain", "普通评论", true));
    assert.deepEqual(actionLabels(), ["回复", "删除"]);
  } finally {
    if (root) await act(async () => root.unmount());
    restoreFetch();
    restore();
    await server.close();
  }
});
