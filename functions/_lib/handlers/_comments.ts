import {
  ApiError,
  commentRow,
  currentUser,
  json,
  normalizeComment,
  publicUser,
  readJson,
  requireDatabase,
  requireAdmin,
  requireUser,
  runReadBatch,
  sha256,
  validateTarget,
  versionedAvatarUrl,
} from "../community.ts";
import {
  assertTargetExists,
  commentCapacityFailure,
  commentRateLimitFailure,
  insertCommentWithRateLimitsAtomically,
  prepareCommentRatePolicies,
} from "../abuse.ts";

import type { CommentRow, Database, DatabaseRow, RequestContext } from "../../types.ts";

const commentSelect = `SELECT c.*, u.nickname, u.role AS user_role,
  ua.user_id AS avatar_user_id, ua.updated_at AS avatar_updated_at,
  reply.nickname AS reply_to_nickname,
  reply_avatar.user_id AS reply_to_avatar_user_id, reply_avatar.updated_at AS reply_to_avatar_updated_at
  FROM comments c JOIN users u ON u.id = c.user_id
  LEFT JOIN user_avatars ua ON ua.user_id = u.id
  LEFT JOIN users reply ON reply.id = c.reply_to_user_id
  LEFT JOIN user_avatars reply_avatar ON reply_avatar.user_id = reply.id`;

const COMMENT_PAGE_SIZE = 20;
const COMMENT_PAGE_MAX = 100000;
const NOTIFICATION_PAGE_SIZE = 100;

type CountRow = DatabaseRow & { count: number };
type PageRow = DatabaseRow & { page: number };
type NotificationCursor = { createdAt: number; id: string };
type ParentCommentRow = DatabaseRow & {
  id: string;
  parent_id?: string | null;
  user_id: string;
  content_type: string;
  content_slug: string;
  status: string;
  thread_root_id: string | null;
  thread_root_parent_id: string | null;
  thread_root_content_type: string | null;
  thread_root_content_slug: string | null;
  thread_root_status: string | null;
};
type ReplyRow = CommentRow & {
  content_type: string;
  content_slug: string;
  nickname?: string;
  user_role?: CommentRow["user_role"];
  replied_to_body?: string | null;
  replied_to_comment_id?: string | null;
  notification_read_id?: string | null;
};

function parseCommentPage(value: string | null): number {
  const normalized = String(value || "1").trim();
  if (!/^\d+$/u.test(normalized)) throw new ApiError(400, "评论页码无效。", "invalid_comment_page");
  const page = Number(normalized);
  if (!Number.isSafeInteger(page) || page < 1 || page > COMMENT_PAGE_MAX) {
    throw new ApiError(400, "评论页码无效。", "invalid_comment_page");
  }
  return page;
}

function normalizeCommentMutationId(value: unknown): string {
  if (value === undefined || value === null || value === "") return crypto.randomUUID();
  const id = String(value).trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)) {
    throw new ApiError(400, "评论提交标识无效。", "invalid_comment_mutation_id");
  }
  return id;
}

function normalizeNotificationId(value: unknown): string {
  const id = String(value || "").trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id)) throw new ApiError(400, "通知标识无效。", "invalid_notification_id");
  return id;
}

function parseNotificationCursor(url?: URL): NotificationCursor | null {
  if (!url) return null;
  const rawCreatedAt = url.searchParams.get("beforeCreatedAt");
  const rawId = url.searchParams.get("beforeId");
  if (rawCreatedAt === null && rawId === null) return null;
  if (rawCreatedAt === null || rawId === null) {
    throw new ApiError(400, "通知分页参数无效。", "invalid_notification_cursor");
  }
  const normalizedCreatedAt = rawCreatedAt.trim();
  const normalizedId = rawId.trim();
  if (!/^\d+$/u.test(normalizedCreatedAt) || !/^[A-Za-z0-9_-]{1,64}$/u.test(normalizedId)) {
    throw new ApiError(400, "通知分页参数无效。", "invalid_notification_cursor");
  }
  const createdAt = Number(normalizedCreatedAt);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new ApiError(400, "通知分页参数无效。", "invalid_notification_cursor");
  }
  return { createdAt, id: normalizedId };
}

function commentMutationMatches(
  row: CommentRow | null,
  { userId, target, body, requestedParentId }: {
    userId: string;
    target: { type: string; slug: string };
    body: string;
    requestedParentId: string | null;
  },
): boolean | null {
  return row
    && row.status === "published"
    && row.user_id === userId
    && row.content_type === target.type
    && row.content_slug === target.slug
    && row.body === body
    && (row.reply_to_comment_id || null) === requestedParentId;
}

async function commentById(db: Database, id: string): Promise<CommentRow | null> {
  return db.prepare(`${commentSelect} WHERE c.id = ? LIMIT 1`).bind(id).first<CommentRow>();
}

async function commentReplyParent(db: Database, id: string): Promise<ParentCommentRow | null> {
  return db.prepare(`SELECT parent.id, parent.parent_id, parent.user_id, parent.content_type, parent.content_slug, parent.status,
    thread_root.id AS thread_root_id, thread_root.parent_id AS thread_root_parent_id,
    thread_root.content_type AS thread_root_content_type, thread_root.content_slug AS thread_root_content_slug,
    thread_root.status AS thread_root_status
    FROM comments parent
    LEFT JOIN comments thread_root ON thread_root.id = COALESCE(parent.parent_id, parent.id)
    WHERE parent.id = ? LIMIT 1`).bind(id).first<ParentCommentRow>();
}

function isVisibleReplyParent(parent: ParentCommentRow | null, target: { type: string; slug: string }): parent is ParentCommentRow {
  if (!parent || parent.status !== "published" || parent.content_type !== target.type || parent.content_slug !== target.slug) return false;
  const rootId = parent.parent_id || parent.id;
  return parent.thread_root_id === rootId
    && parent.thread_root_parent_id === null
    && parent.thread_root_status === "published"
    && parent.thread_root_content_type === target.type
    && parent.thread_root_content_slug === target.slug;
}

export async function listComments(context: RequestContext, url: URL): Promise<Response> {
  const db = requireDatabase(context.env);
  const target = validateTarget(url.searchParams.get("type"), url.searchParams.get("slug"));
  await assertTargetExists(db, target);
  const viewer = await currentUser(context);
  const viewerRole = viewer ? publicUser(viewer).role : null;
  const rawLocatedId = String(url.searchParams.get("comment") || "").trim();
  const locatedId = rawLocatedId && /^[A-Za-z0-9-]{1,64}$/u.test(rawLocatedId) ? rawLocatedId : "";
  const requestedPage = parseCommentPage(url.searchParams.get("page"));

  const pageScopeCte = `WITH
    stats AS (
      SELECT COUNT(*) AS thread_total,
        CASE WHEN COUNT(*) <= 0 THEN 1 ELSE ((COUNT(*) - 1) / ?) + 1 END AS total_pages
      FROM comments c
      WHERE c.content_type = ? AND c.content_slug = ? AND c.status = 'published' AND c.parent_id IS NULL
    ),
    located_root AS (
      SELECT root.id, root.created_at
      FROM comments loc
      JOIN comments root ON root.id = COALESCE(loc.parent_id, loc.id)
      WHERE ? != ''
        AND loc.id = ?
        AND loc.content_type = ? AND loc.content_slug = ? AND loc.status = 'published'
        AND root.content_type = ? AND root.content_slug = ? AND root.status = 'published'
        AND root.parent_id IS NULL
      LIMIT 1
    ),
    located_page AS (
      SELECT ((
        SELECT COUNT(*) FROM comments newer
        WHERE newer.content_type = ? AND newer.content_slug = ?
          AND newer.status = 'published' AND newer.parent_id IS NULL
          AND (newer.created_at > lr.created_at OR (newer.created_at = lr.created_at AND newer.id > lr.id))
      ) / ?) + 1 AS page
      FROM located_root lr
    ),
    target_page AS (
      SELECT MIN(stats.total_pages, COALESCE((SELECT page FROM located_page LIMIT 1), ?)) AS page
      FROM stats
    ),
    paged_roots AS (
      SELECT c.id
      FROM comments c
      WHERE c.content_type = ? AND c.content_slug = ? AND c.status = 'published' AND c.parent_id IS NULL
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT ? OFFSET (SELECT (page - 1) * ? FROM target_page)
    )`;
  const scopeBindings = [
    COMMENT_PAGE_SIZE,
    target.type, target.slug,
    locatedId, locatedId, target.type, target.slug, target.type, target.slug,
    target.type, target.slug, COMMENT_PAGE_SIZE,
    requestedPage,
    target.type, target.slug, COMMENT_PAGE_SIZE, COMMENT_PAGE_SIZE,
  ];

  // Execute counts, target page resolution, root page, and replies in one
  // batch so concurrent writes cannot mix snapshots across the response.
  const [totalResult, threadResult, pageResult, rootResult, replyResult] = await runReadBatch(db, [
    db.prepare(`SELECT COUNT(*) AS count FROM comments c
      WHERE c.content_type = ? AND c.content_slug = ? AND c.status = 'published'
        AND (c.parent_id IS NULL OR EXISTS (
          SELECT 1 FROM comments parent WHERE parent.id = c.parent_id AND parent.status = 'published'
        ))`).bind(target.type, target.slug),
    db.prepare(`SELECT COUNT(*) AS count FROM comments c
      WHERE c.content_type = ? AND c.content_slug = ? AND c.status = 'published' AND c.parent_id IS NULL`)
      .bind(target.type, target.slug),
    db.prepare(`${pageScopeCte} SELECT page FROM target_page`).bind(...scopeBindings),
    db.prepare(`${pageScopeCte} ${commentSelect}
      WHERE c.id IN (SELECT id FROM paged_roots)
      ORDER BY c.created_at DESC, c.id DESC`).bind(...scopeBindings),
    db.prepare(`${pageScopeCte} ${commentSelect}
      WHERE c.content_type = ? AND c.content_slug = ?
        AND c.status = 'published' AND c.parent_id IN (SELECT id FROM paged_roots)
      ORDER BY c.created_at ASC, c.id ASC`).bind(...scopeBindings, target.type, target.slug),
  ]);
  const total = Number((totalResult?.results?.[0] as CountRow | undefined)?.count || 0);
  const threadTotal = Number((threadResult?.results?.[0] as CountRow | undefined)?.count || 0);
  const totalPages = Math.max(1, Math.ceil(threadTotal / COMMENT_PAGE_SIZE));
  const resolvedPage = Number((pageResult?.results?.[0] as PageRow | undefined)?.page || Math.min(requestedPage, totalPages));
  const page = Math.max(1, Math.min(totalPages, resolvedPage));
  const rootRows = (rootResult?.results || []) as CommentRow[];
  const replyRows = (replyResult?.results || []) as CommentRow[];
  return json({
    comments: [...rootRows, ...replyRows].map((row) => commentRow(row, viewer?.id || null, viewerRole)),
    total,
    page,
    pageSize: COMMENT_PAGE_SIZE,
    totalPages,
  });
}

export async function createComment(context: RequestContext): Promise<Response> {
  const user = await requireUser(context);
  const db = requireDatabase(context.env);
  const input = await readJson(context.request);
  const target = validateTarget(input.type, input.slug);
  const body = normalizeComment(input.body);
  const requestedParentId = input.parentId ? String(input.parentId) : null;
  const id = normalizeCommentMutationId(input.clientMutationId);
  await assertTargetExists(db, target);
  const existing = await commentById(db, id);
  if (existing) {
    if (!commentMutationMatches(existing, { userId: user.id, target, body, requestedParentId })) {
      throw new ApiError(409, "评论提交标识已被其他内容使用。", "comment_mutation_conflict");
    }
    return json({ comment: commentRow(existing, user.id, publicUser(user).role), replayed: true });
  }
  let parentId = null;
  let replyToUserId = null;
  let replyToCommentId = null;
  if (requestedParentId) {
    const parent = await commentReplyParent(db, requestedParentId);
    if (!isVisibleReplyParent(parent, target)) throw new ApiError(400, "回复的评论不存在。", "invalid_parent");
    parentId = parent.parent_id || parent.id;
    replyToUserId = parent.user_id;
    replyToCommentId = parent.id;
  }
  const now = Date.now();
  const requestHash = await sha256(JSON.stringify([user.id, target.type, target.slug, body, requestedParentId]));
  const policies = await prepareCommentRatePolicies(context, user);
  try {
    const result = await insertCommentWithRateLimitsAtomically(db, {
      id,
      userId: user.id,
      role: user.role,
      target,
      body,
      parentId,
      replyToUserId,
      replyToCommentId,
      requestHash,
      now,
      env: context.env,
    }, policies);
    if (result.rateLimit) {
      context.data ||= {};
      context.data.rateLimit = result.rateLimit;
    }
    const row = await commentById(db, id);
    if (!row) throw new ApiError(503, "评论区暂时无法接收更多内容。", "comment_mutation_in_progress");
    if (!commentMutationMatches(row, { userId: user.id, target, body, requestedParentId })) {
      throw new ApiError(409, "评论提交标识已被其他内容使用。", "comment_mutation_conflict");
    }
    const created = Number(result.created || 0) > 0;
    return json({ comment: commentRow(row, user.id, publicUser(user).role), ...(created ? {} : { replayed: true }) }, created ? 201 : 200);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "comment_mutation_not_created") throw error;
    if (requestedParentId && !isVisibleReplyParent(await commentReplyParent(db, requestedParentId), target)) {
      throw new ApiError(400, "回复的评论不存在。", "invalid_parent");
    }
    const capacity = await commentCapacityFailure(db, { role: user.role, userId: user.id, target, env: context.env });
    if (capacity) throw new ApiError(capacity.status, capacity.message, capacity.code);
    const rateLimit = await commentRateLimitFailure(db, policies, now);
    if (rateLimit) throw new ApiError(429, "操作太频繁，请稍后再试。", "rate_limited", {
      "RateLimit-Limit": String(rateLimit.limit),
      "RateLimit-Remaining": String(rateLimit.remaining),
      "RateLimit-Reset": String(Math.ceil(rateLimit.resetAt / 1000)),
      "Retry-After": String(rateLimit.retryAfterSeconds),
    });
    throw new ApiError(503, "评论区暂时无法接收更多内容。", "comment_capacity_reached");
  }
}

export async function deleteComment(context: RequestContext, commentId: string): Promise<Response> {
  const user = await requireUser(context);
  const db = requireDatabase(context.env);
  const existing = await db.prepare("SELECT user_id, status FROM comments WHERE id = ? LIMIT 1").bind(commentId).first<DatabaseRow & { user_id: string; status: string }>();
  if (!existing) throw new ApiError(404, "评论不存在。", "comment_not_found");
  const viewer = publicUser(user);
  if (existing.user_id !== user.id && viewer.role !== "admin") throw new ApiError(403, "不能删除其他人的评论。", "not_comment_owner");
  if (existing.status === "deleted") return json({ ok: true });
  const now = Date.now();
  await db.prepare("UPDATE comments SET body = '[已删除]', status = 'deleted', updated_at = ?, moderated_at = ?, moderated_by = ? WHERE id = ? AND status != 'deleted'")
    .bind(now, viewer.role === "admin" ? now : null, viewer.role === "admin" ? user.id : null, commentId).run();
  return json({ ok: true });
}

export async function myComments(context: RequestContext, url?: URL): Promise<Response> {
  const user = await requireUser(context);
  const db = requireDatabase(context.env);
  const cursor = parseNotificationCursor(url);
  const cursorClause = cursor ? "AND (c.created_at < ? OR (c.created_at = ? AND c.id < ?))" : "";
  const bindings = cursor ? [user.id, cursor.createdAt, cursor.createdAt, cursor.id] : [user.id];
  const result = await db.prepare(`${commentSelect} WHERE c.user_id = ? ${cursorClause}
    ORDER BY c.created_at DESC, c.id DESC LIMIT ${NOTIFICATION_PAGE_SIZE + 1}`).bind(...bindings).all<CommentRow>();
  const allRows = result.results || [];
  const hasMore = allRows.length > NOTIFICATION_PAGE_SIZE;
  const rows = hasMore ? allRows.slice(0, NOTIFICATION_PAGE_SIZE) : allRows;
  const lastRow = rows.at(-1);
  const nextCursor = hasMore && lastRow ? { createdAt: Number(lastRow.created_at), id: String(lastRow.id) } : null;
  return json({
    comments: rows.map((row) => ({ ...commentRow(row, user.id), contentType: row.content_type, contentSlug: row.content_slug })),
    hasMore,
    nextCursor,
  });
}

export async function myReplies(context: RequestContext, url?: URL): Promise<Response> {
  const user = await requireUser(context);
  const db = requireDatabase(context.env);
  const cursor = parseNotificationCursor(url);
  const seenAt = Number(user.notifications_seen_at || user.created_at || 0);
  const cursorClause = cursor ? "AND (c.created_at < ? OR (c.created_at = ? AND c.id < ?))" : "";
  const bindings = cursor
    ? [user.id, user.id, user.id, cursor.createdAt, cursor.createdAt, cursor.id]
    : [user.id, user.id, user.id];
  const result = await db.prepare(`SELECT c.*, u.nickname, u.role AS user_role,
    ua.user_id AS avatar_user_id, ua.updated_at AS avatar_updated_at,
    target.body AS replied_to_body, target.id AS replied_to_comment_id,
    notification_read.comment_id AS notification_read_id
    FROM comments c
    JOIN users u ON u.id = c.user_id
    LEFT JOIN user_avatars ua ON ua.user_id = u.id
    LEFT JOIN comments target ON target.id = COALESCE(c.reply_to_comment_id, c.parent_id)
    LEFT JOIN comment_notification_reads notification_read ON notification_read.user_id = ? AND notification_read.comment_id = c.id
    WHERE c.reply_to_user_id = ? AND c.user_id != ? AND c.status = 'published'
      AND (c.parent_id IS NULL OR EXISTS (
        SELECT 1 FROM comments parent WHERE parent.id = c.parent_id AND parent.status = 'published'
      ))
      ${cursorClause}
    ORDER BY c.created_at DESC, c.id DESC LIMIT ${NOTIFICATION_PAGE_SIZE + 1}`).bind(...bindings).all<ReplyRow>();
  const allRows = result.results || [];
  const hasMore = allRows.length > NOTIFICATION_PAGE_SIZE;
  const rows = hasMore ? allRows.slice(0, NOTIFICATION_PAGE_SIZE) : allRows;
  const lastRow = rows.at(-1);
  const nextCursor = hasMore && lastRow ? { createdAt: Number(lastRow.created_at), id: String(lastRow.id) } : null;
  return json({
    replies: rows.map((row) => ({
      id: row.id,
      body: row.body,
      createdAt: row.created_at,
      contentType: row.content_type,
      contentSlug: row.content_slug,
      repliedToBody: row.replied_to_body || "",
      repliedToCommentId: row.replied_to_comment_id || row.parent_id,
      unread: Number(row.created_at) > seenAt && !row.notification_read_id,
      author: {
        id: row.user_id,
        nickname: row.nickname,
        role: row.user_role,
        avatarUrl: versionedAvatarUrl(row.user_id, row.avatar_user_id, row.avatar_updated_at),
        avatarUpdatedAt: row.avatar_user_id === row.user_id && row.avatar_updated_at ? Number(row.avatar_updated_at) : null,
      },
    })),
    hasMore,
    nextCursor,
  });
}

export async function markReplyNotificationRead(context: RequestContext, commentId: string): Promise<Response> {
  const user = await requireUser(context);
  const db = requireDatabase(context.env);
  const normalizedCommentId = normalizeNotificationId(commentId);
  await db.prepare(`INSERT INTO comment_notification_reads (user_id, comment_id, created_at)
    SELECT ?, c.id, ? FROM comments c
    WHERE c.id = ? AND c.reply_to_user_id = ? AND c.user_id != ? AND c.status = 'published'
      AND (c.parent_id IS NULL OR EXISTS (
        SELECT 1 FROM comments parent WHERE parent.id = c.parent_id AND parent.status = 'published'
      ))
    ON CONFLICT(user_id, comment_id) DO NOTHING`).bind(user.id, Date.now(), normalizedCommentId, user.id, user.id).run();
  return json({ ok: true });
}

export async function adminReceivedComments(context: RequestContext, url?: URL): Promise<Response> {
  const admin = await requireAdmin(context);
  const db = requireDatabase(context.env);
  const cursor = parseNotificationCursor(url);
  const seenAt = Number(admin.admin_comments_seen_at || admin.created_at || 0);
  const cursorClause = cursor ? "AND (c.created_at < ? OR (c.created_at = ? AND c.id < ?))" : "";
  const bindings = cursor
    ? [admin.id, admin.id, cursor.createdAt, cursor.createdAt, cursor.id]
    : [admin.id, admin.id];
  const result = await db.prepare(`SELECT c.*, u.nickname, u.role AS user_role,
    ua.user_id AS avatar_user_id, ua.updated_at AS avatar_updated_at,
    reply.nickname AS reply_to_nickname,
    notification_read.comment_id AS notification_read_id
    FROM comments c
    JOIN users u ON u.id = c.user_id
    LEFT JOIN user_avatars ua ON ua.user_id = u.id
    LEFT JOIN users reply ON reply.id = c.reply_to_user_id
    LEFT JOIN comment_notification_reads notification_read ON notification_read.user_id = ? AND notification_read.comment_id = c.id
    WHERE c.user_id != ? AND c.parent_id IS NULL AND c.status = 'published'
      ${cursorClause}
    ORDER BY c.created_at DESC, c.id DESC LIMIT ${NOTIFICATION_PAGE_SIZE + 1}`).bind(...bindings).all<CommentRow>();
  const allRows = result.results || [];
  const hasMore = allRows.length > NOTIFICATION_PAGE_SIZE;
  const rows = hasMore ? allRows.slice(0, NOTIFICATION_PAGE_SIZE) : allRows;
  const lastRow = rows.at(-1);
  const nextCursor = hasMore && lastRow ? { createdAt: Number(lastRow.created_at), id: String(lastRow.id) } : null;
  return json({
    comments: rows.map((row) => ({
      ...commentRow(row, admin.id, "admin"),
      contentType: row.content_type,
      contentSlug: row.content_slug,
      contentTitle: "",
      unread: Number(row.created_at) > seenAt && !row.notification_read_id,
    })),
    hasMore,
    nextCursor,
  });
}

export async function markAdminCommentRead(context: RequestContext, commentId: string): Promise<Response> {
  const admin = await requireAdmin(context);
  const db = requireDatabase(context.env);
  const normalizedCommentId = normalizeNotificationId(commentId);
  await db.prepare(`INSERT INTO comment_notification_reads (user_id, comment_id, created_at)
    SELECT ?, c.id, ? FROM comments c
    WHERE c.id = ? AND c.user_id != ? AND c.parent_id IS NULL AND c.status = 'published'
    ON CONFLICT(user_id, comment_id) DO NOTHING`).bind(admin.id, Date.now(), normalizedCommentId, admin.id).run();
  return json({ ok: true });
}
