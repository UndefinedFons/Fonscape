import { ApiError, publicUser, runReadBatch } from "../community.ts";

import type { Database, DatabaseRow, RequestContext, UserRow } from "../../types.ts";

export const USER_FIELDS = `u.id, u.username, u.password_hash, u.password_salt, u.nickname, u.role, u.status,
  u.created_at, u.updated_at, u.notifications_seen_at, u.admin_comments_seen_at,
  ua.user_id AS avatar_user_id, ua.updated_at AS avatar_updated_at`;

export function isUsernameConflict(error: unknown): boolean {
  const code = String(error && typeof error === "object" && "code" in error ? error.code : "");
  const message = error instanceof Error ? error.message : String(error);
  return /SQLITE_CONSTRAINT(?:_UNIQUE)?/iu.test(code)
    || /UNIQUE constraint failed:\s*(?:main\.)?users\.username/iu.test(message)
    || /users_username_unique_idx/iu.test(message);
}

export async function userById(db: Database, userId: string): Promise<UserRow | null> {
  return db.prepare(`SELECT ${USER_FIELDS} FROM users u
    LEFT JOIN user_avatars ua ON ua.user_id = u.id
    WHERE u.id = ? LIMIT 1`).bind(userId).first<UserRow>();
}

export async function publicSessionUser(db: Database, user: UserRow) {
  const notificationsSeenAt = Number(user.notifications_seen_at || user.created_at || 0);
  const adminCommentsSeenAt = Number(user.admin_comments_seen_at || user.created_at || 0);
  const [unreadReplies, unreadAdminComments] = await runReadBatch<DatabaseRow & { count: number }>(db, [
    db.prepare(`SELECT COUNT(*) AS count FROM comments c
      WHERE c.reply_to_user_id = ? AND c.user_id != ? AND c.status = 'published' AND c.created_at > ?
        AND (c.parent_id IS NULL OR EXISTS (
          SELECT 1 FROM comments parent WHERE parent.id = c.parent_id AND parent.status = 'published'
        ))
        AND NOT EXISTS (SELECT 1 FROM comment_notification_reads notification_read
          WHERE notification_read.user_id = ? AND notification_read.comment_id = c.id)`)
      .bind(user.id, user.id, notificationsSeenAt, user.id),
    db.prepare(`SELECT COUNT(*) AS count FROM comments c
      WHERE ? = 'admin' AND c.user_id != ? AND c.parent_id IS NULL AND c.status = 'published' AND c.created_at > ?
        AND NOT EXISTS (SELECT 1 FROM comment_notification_reads notification_read
          WHERE notification_read.user_id = ? AND notification_read.comment_id = c.id)`)
      .bind(user.role, user.id, adminCommentsSeenAt, user.id),
  ]);
  return publicUser({
    ...user,
    unread_replies: unreadReplies.results?.[0]?.count || 0,
    unread_admin_comments: unreadAdminComments.results?.[0]?.count || 0,
  });
}

export function routeParts(context: RequestContext): string[] {
  const value = context.params.path;
  return (Array.isArray(value) ? value : String(value || "").split("/")).filter(Boolean);
}

export async function adminSetupState(db: Database): Promise<{ initialized: boolean }> {
  const row = await db.prepare(`SELECT
    admin_initialized_at,
    EXISTS (SELECT 1 FROM users WHERE role = 'admin') AS has_admin
    FROM site_runtime WHERE id = 1 LIMIT 1`).first<DatabaseRow & { admin_initialized_at?: number | null; has_admin: number }>();
  if (!row) throw new ApiError(503, "站点初始化数据不可用。", "setup_state_unavailable");
  return { initialized: Boolean(row.admin_initialized_at || Number(row.has_admin)) };
}
