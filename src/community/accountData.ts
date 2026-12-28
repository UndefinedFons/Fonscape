import type { MouseEvent } from "react";
import type { AccountComment, AccountCommentFeed, ContentLookup } from "../types.ts";
import type { AccountReply, NotificationCursor } from "../../functions/public-api.ts";
import { api, contentHref, formatCommunityTime } from "./api.ts";
import { go, parseRoutePath, replaceRoute } from "../routeState.ts";
import { routeHref } from "../routes.ts";
import { getMusicSectionLabel } from "../musicSections.ts";

interface PagedFeedEntry<Item> {
  cache?: AccountCommentFeed<Item>;
  refreshRequest?: Promise<AccountCommentFeed<Item>>;
  moreRequest?: Promise<AccountCommentFeed<Item>>;
  moreCursor?: NotificationCursor;
  version: number;
}

const commentsCache = new Map<string, AccountComment[]>();
const commentsRequests = new Map<string, Promise<AccountComment[]>>();

function sameCursor(a: NotificationCursor | null | undefined, b: NotificationCursor | null | undefined): boolean {
  return Boolean(a && b && a.createdAt === b.createdAt && a.id === b.id);
}

function normalizeFeed<Item>(
  items: Item[],
  hasMoreRaw: boolean | undefined,
  nextCursorRaw: NotificationCursor | null | undefined,
): AccountCommentFeed<Item> {
  const hasMore = Boolean(hasMoreRaw && nextCursorRaw);
  return {
    items,
    hasMore,
    nextCursor: hasMore ? nextCursorRaw ?? null : null,
  };
}

function createPagedFeedStore<Item extends { id: string }>(
  fetchPage: (cursor?: NotificationCursor) => Promise<{
    items: Item[];
    hasMore?: boolean;
    nextCursor?: NotificationCursor | null;
  }>,
) {
  const entries = new Map<string, PagedFeedEntry<Item>>();

  const load = (viewerId: string, refresh = false): Promise<AccountCommentFeed<Item>> => {
    const existing = entries.get(viewerId);
    if (existing?.refreshRequest) return existing.refreshRequest;
    if (!refresh && existing?.cache) return Promise.resolve(existing.cache);
    const entry: PagedFeedEntry<Item> = existing || { version: 0 };
    entries.set(viewerId, entry);
    const version = ++entry.version;
    entry.moreRequest = undefined;
    entry.moreCursor = undefined;
    const request = fetchPage().then((result) => {
      const feed = normalizeFeed(result.items, result.hasMore, result.nextCursor);
      const current = entries.get(viewerId);
      if (current === entry && entry.version === version) {
        entry.cache = feed;
        entry.refreshRequest = undefined;
        return feed;
      }
      if (current === entry && entry.refreshRequest === request) entry.refreshRequest = undefined;
      return current?.cache ?? feed;
    }).catch((error) => {
      if (entries.get(viewerId) === entry && entry.refreshRequest === request) entry.refreshRequest = undefined;
      throw error;
    });
    entry.refreshRequest = request;
    return request;
  };

  const loadMore = (viewerId: string, cursor: NotificationCursor): Promise<AccountCommentFeed<Item>> => {
    const entry = entries.get(viewerId);
    if (!entry?.cache) return load(viewerId, true);
    if (entry.moreRequest && sameCursor(entry.moreCursor, cursor)) return entry.moreRequest;
    if (!entry.cache.hasMore || !sameCursor(entry.cache.nextCursor, cursor)) return Promise.resolve(entry.cache);
    const version = ++entry.version;
    entry.refreshRequest = undefined;
    entry.moreCursor = cursor;
    const baseline = entry.cache;
    const request = fetchPage(cursor).then((result) => {
      const current = entries.get(viewerId);
      if (current === entry && entry.version === version) {
        const feed = normalizeFeed(
          mergeFeedItems((entry.cache ?? baseline).items, result.items),
          result.hasMore,
          result.nextCursor,
        );
        entry.cache = feed;
        entry.moreRequest = undefined;
        entry.moreCursor = undefined;
        return feed;
      }
      if (current === entry && entry.moreRequest === request) {
        entry.moreRequest = undefined;
        entry.moreCursor = undefined;
      }
      return current?.cache ?? baseline;
    }).catch((error) => {
      if (entries.get(viewerId) === entry && entry.moreRequest === request) {
        entry.moreRequest = undefined;
        entry.moreCursor = undefined;
      }
      throw error;
    });
    entry.moreRequest = request;
    return request;
  };

  return {
    get: (viewerId: string) => entries.get(viewerId)?.cache,
    load,
    loadMore,
    clear: () => entries.clear(),
  };
}

const repliesStore = createPagedFeedStore<AccountReply>(async (cursor) => {
  const result = cursor
    ? await api(`/me/replies${cursorQuery(cursor)}` as `/me/replies?${string}`)
    : await api("/me/replies");
  return {
    items: result.replies || [],
    hasMore: result.hasMore,
    nextCursor: result.nextCursor,
  };
});

const receivedCommentsStore = createPagedFeedStore<AccountComment>(async (cursor) => {
  const result = cursor
    ? await api(`/me/admin-comments${cursorQuery(cursor)}` as `/me/admin-comments?${string}`)
    : await api("/me/admin-comments");
  return {
    items: result.comments || [],
    hasMore: result.hasMore,
    nextCursor: result.nextCursor,
  };
});

export function invalidateAccountData(): void {
  commentsCache.clear();
  commentsRequests.clear();
  repliesStore.clear();
  receivedCommentsStore.clear();
}

function mergeFeedItems<T extends { id: string }>(existing: readonly T[], incoming: readonly T[]): T[] {
  const seen = new Set(existing.map((item) => item.id));
  return [...existing, ...incoming.filter((item) => !seen.has(item.id))];
}

function cursorQuery(cursor: NotificationCursor): string {
  const params = new URLSearchParams({
    beforeCreatedAt: String(cursor.createdAt),
    beforeId: cursor.id,
  });
  return `?${params.toString()}`;
}

export function cachedMyComments(viewerId: string) {
  return commentsCache.get(viewerId);
}

export function cachedMyReplies(viewerId: string) {
  return repliesStore.get(viewerId);
}

export function cachedReceivedComments(viewerId: string) {
  return receivedCommentsStore.get(viewerId);
}

export function contentMeta(item: Pick<AccountComment, "contentType" | "contentSlug" | "contentTitle">, contentLookup: ContentLookup) {
  if (item.contentType === "post") {
    if (item.contentSlug === "site-friends") return { title: "友链", section: "页面 · 友链" };
    if (item.contentSlug === "site-about") return { title: "关于我", section: "页面 · 关于" };
    const post = contentLookup.get(`post:${item.contentSlug}`);
    return { title: post?.title || item.contentSlug, section: `文章${post?.category ? ` · ${post.category}` : ""}` };
  }
  if (item.contentType === "poem") {
    const poem = contentLookup.get(`poem:${item.contentSlug}`);
    return { title: poem?.title || item.contentSlug, section: "小诗" };
  }
  const contentSlug = String(item.contentSlug || "");
  const slug = contentSlug.split("/").slice(1).join("/");
  const review = contentLookup.get(`music:${contentSlug}`);
  return { title: review?.sourceTitle || review?.title || item.contentTitle || slug || contentSlug, section: `音乐 · ${review?.section ? getMusicSectionLabel(review.section) : "内容"}` };
}

export function loadMyReplies(viewerId: string, refresh = false): Promise<AccountCommentFeed<AccountReply>> {
  return repliesStore.load(viewerId, refresh);
}

export function loadMoreMyReplies(viewerId: string, cursor: NotificationCursor): Promise<AccountCommentFeed<AccountReply>> {
  return repliesStore.loadMore(viewerId, cursor);
}

export function loadMyComments(viewerId: string, refresh = false): Promise<AccountComment[]> {
  if (commentsRequests.has(viewerId)) return commentsRequests.get(viewerId)!;
  if (!refresh && commentsCache.has(viewerId)) return Promise.resolve(commentsCache.get(viewerId)!);
  const request = api("/me/comments").then((result) => {
    if (commentsRequests.get(viewerId) === request) {
      commentsCache.set(viewerId, result.comments);
      commentsRequests.delete(viewerId);
    }
    return result.comments;
  }).catch((error) => {
    if (commentsRequests.get(viewerId) === request) commentsRequests.delete(viewerId);
    throw error;
  });
  commentsRequests.set(viewerId, request);
  return request;
}

export function loadReceivedComments(viewerId: string, refresh = false): Promise<AccountCommentFeed> {
  return receivedCommentsStore.load(viewerId, refresh);
}

export function loadMoreReceivedComments(viewerId: string, cursor: NotificationCursor): Promise<AccountCommentFeed> {
  return receivedCommentsStore.loadMore(viewerId, cursor);
}

export function commentLinkProps(item: Pick<AccountComment, "id" | "contentType" | "contentSlug" | "unread">, closeAccount: () => void, markRead?: (id: string) => Promise<void>) {
  const href = routeHref(contentHref(item.contentType, item.contentSlug), { comment: item.id });
  return {
    href,
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      if (item.unread && markRead) Promise.resolve(markRead(item.id)).catch(() => {});
      closeAccount();
      const currentPath = parseRoutePath();
      const nextPath = new URL(href, window.location.href).pathname;
      if (currentPath === nextPath) {
        replaceRoute(href);
        window.setTimeout(() => window.dispatchEvent(new CustomEvent("fonscape:locate-comment", { detail: { id: item.id } })), 320);
      } else {
        go(href);
      }
    },
  };
}

export { formatCommunityTime };
