import assert from "node:assert/strict";
import test from "node:test";
import {
  cachedMyComments,
  cachedMyReplies,
  cachedReceivedComments,
  invalidateAccountData,
  loadMoreMyComments,
  loadMoreMyReplies,
  loadMoreReceivedComments,
  loadMyComments,
  loadMyReplies,
  loadReceivedComments,
} from "../src/community/accountData.ts";
import { groupCommentThreads } from "../src/community/commentUtils.ts";
import { patchGlobals } from "./helpers/vite-dom.mjs";

const feeds = [
  {
    name: "my-comments",
    path: "/api/me/comments",
    key: "comments",
    load: loadMyComments,
    loadMore: loadMoreMyComments,
    cached: cachedMyComments,
    makeItem: (id, createdAt) => ({
      id,
      parentId: null,
      replyTo: null,
      replyToUser: null,
      body: id,
      status: "published",
      createdAt,
      updatedAt: createdAt,
      editedAt: null,
      canDelete: true,
      contentType: "post",
      contentSlug: "site-friends",
      author: { id: "member-1", nickname: "我自己", role: "member", avatarUrl: null, avatarUpdatedAt: null },
    }),
  },
  {
    name: "replies",
    path: "/api/me/replies",
    key: "replies",
    load: loadMyReplies,
    loadMore: loadMoreMyReplies,
    cached: cachedMyReplies,
    makeItem: (id, createdAt) => ({
      id,
      body: id,
      createdAt,
      contentType: "post",
      contentSlug: "site-friends",
      repliedToBody: "原文",
      repliedToCommentId: "parent-1",
      unread: false,
      author: { id: "member-2", nickname: "朋友", role: "member", avatarUrl: null, avatarUpdatedAt: null },
    }),
  },
  {
    name: "admin-comments",
    path: "/api/me/admin-comments",
    key: "comments",
    load: loadReceivedComments,
    loadMore: loadMoreReceivedComments,
    cached: cachedReceivedComments,
    makeItem: (id, createdAt) => ({
      id,
      parentId: null,
      replyTo: null,
      replyToUser: null,
      body: id,
      status: "published",
      createdAt,
      updatedAt: createdAt,
      editedAt: null,
      canDelete: true,
      contentType: "post",
      contentSlug: "site-friends",
      unread: false,
      author: { id: "member-2", nickname: "朋友", role: "member", avatarUrl: null, avatarUpdatedAt: null },
    }),
  },
];

function cursorFor(item) {
  return { createdAt: item.createdAt, id: item.id };
}

function pageResponse(key, items, nextCursor) {
  return Response.json({ [key]: items, hasMore: Boolean(nextCursor), nextCursor });
}

test("paged notification feeds keep contiguous deduplicated state across refresh and load-more races", async (t) => {
  for (const feed of feeds) {
    for (const startOrder of ["refresh", "load-more"]) {
      for (const resolveOrder of ["refresh", "load-more"]) {
        await t.test(`${feed.name}: start=${startOrder}, resolve=${resolveOrder}`, async () => {
          invalidateAccountData();
          const byNum = (n) => feed.makeItem(`item-${n}`, n * 100);
          let phase = "seed";
          let pendingRefresh;
          let pendingMore;
          const restoreFetch = patchGlobals({
            fetch: async (input) => {
              const url = new URL(String(input), "https://fonscape.test");
              assert.equal(url.pathname, feed.path);
              const beforeId = url.searchParams.get("beforeId");
              if (phase === "seed") {
                if (!beforeId) return pageResponse(feed.key, [byNum(6), byNum(5)], cursorFor(byNum(5)));
                assert.equal(beforeId, "item-5");
                return pageResponse(feed.key, [byNum(5), byNum(4), byNum(3)], cursorFor(byNum(3)));
              }
              if (beforeId) {
                assert.equal(beforeId, "item-3");
                return pendingMore.promise;
              }
              return pendingRefresh.promise;
            },
          });
          try {
            const viewerId = "admin-1";
            await feed.load(viewerId, true);
            await feed.loadMore(viewerId, cursorFor(byNum(5)));
            assert.deepEqual(feed.cached(viewerId).items.map((item) => item.id), ["item-6", "item-5", "item-4", "item-3"]);

            phase = "race";
            pendingRefresh = Promise.withResolvers();
            pendingMore = Promise.withResolvers();
            const ops = {
              refresh: () => feed.load(viewerId, true),
              "load-more": () => feed.loadMore(viewerId, cursorFor(byNum(3))),
            };
            const other = (name) => name === "refresh" ? "load-more" : "refresh";
            const promises = {
              [startOrder]: ops[startOrder](),
              [other(startOrder)]: ops[other(startOrder)](),
            };
            const resolvers = {
              refresh: () => pendingRefresh.resolve(pageResponse(feed.key, [byNum(7), byNum(6)], cursorFor(byNum(6)))),
              "load-more": () => pendingMore.resolve(pageResponse(feed.key, [byNum(3), byNum(2), byNum(1)], null)),
            };
            resolvers[resolveOrder]();
            await promises[resolveOrder];
            resolvers[other(resolveOrder)]();
            await promises[other(resolveOrder)];

            const cached = feed.cached(viewerId);
            if (startOrder === "refresh") {
              assert.deepEqual(cached.items.map((item) => item.id), ["item-6", "item-5", "item-4", "item-3", "item-2", "item-1"]);
              assert.equal(cached.hasMore, false);
              assert.equal(cached.nextCursor, null);
            } else {
              assert.deepEqual(cached.items.map((item) => item.id), ["item-7", "item-6"]);
              assert.equal(cached.hasMore, true);
              assert.deepEqual(cached.nextCursor, cursorFor(byNum(6)));
            }
          } finally {
            invalidateAccountData();
            restoreFetch();
          }
        });
      }
    }
  }
});

test("invalidateAccountData prevents late my-comments responses from overwriting newer cache", async () => {
  invalidateAccountData();
  let pending;
  const makeComment = (id, createdAt) => ({
    ...feeds[2].makeItem(id, createdAt),
    unread: undefined,
  });
  const staleItem = makeComment("stale", 1);
  const freshItem = makeComment("fresh", 2);
  const restoreFetch = patchGlobals({
    fetch: async () => {
      if (pending) {
        const current = pending;
        pending = null;
        return current.promise;
      }
      return Response.json({ comments: [freshItem] });
    },
  });
  try {
    pending = Promise.withResolvers();
    const staleDeferred = pending;
    const stalePromise = loadMyComments("member-1", true);
    invalidateAccountData();
    const fresh = await loadMyComments("member-1", true);
    staleDeferred.resolve(Response.json({ comments: [staleItem] }));
    await stalePromise;
    const cached = cachedMyComments("member-1");
    assert.equal(cached, fresh);
    assert.deepEqual(cached.items.map((item) => item.id), ["fresh"]);
  } finally {
    invalidateAccountData();
    restoreFetch();
  }
});

test("groupCommentThreads groups thousands of replies in chronological order", () => {
  const root = { ...feeds[2].makeItem("root", 100), unread: undefined };
  const replies = Array.from({ length: 3000 }, (_, index) => ({
    ...feeds[2].makeItem(`reply-${index}`, 3100 - index),
    parentId: "root",
    unread: undefined,
  }));
  const threads = groupCommentThreads([root, ...replies]);
  assert.equal(threads.length, 1);
  assert.equal(threads[0].replies.length, 3000);
  assert.equal(threads[0].replies[0].id, "reply-2999");
  assert.equal(threads[0].replies.at(-1).id, "reply-0");
});
