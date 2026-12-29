import { isStaticContentTarget } from "../../_generated/content-targets.js";
import { ApiError, sha256 } from "../community.ts";
import {
  commentPolicyDefinitions,
  limitFromEnv,
  rateLimitDecision,
  rateLimitSecret,
} from "./limits.ts";

import type {
  AppEnv,
  ContentTarget,
  Database,
  DatabaseRow,
  RateLimitDecision,
  RateLimitFailure,
  RateLimitPolicyResult,
  RequestContext,
  UserRole,
  UserRow,
} from "../../types.ts";

type CommentInsertInput = {
  id: string;
  userId: string;
  role: UserRole;
  target: ContentTarget;
  body: string;
  parentId?: string | null;
  replyToUserId?: string | null;
  replyToCommentId?: string | null;
  now?: number;
};

interface CapacityRow extends DatabaseRow {
  user_full: number;
  target_full: number;
  total_full: number;
}

interface RateLimitRow extends DatabaseRow {
  window_started_at: number;
  count: number;
}

/**
 * Insert a comment, check capacities, validate reply target, and charge rate
 * limits in one D1/libSQL batch transaction. The CHECK constraint on
 * comment_mutations rolls back every write in the batch when the comment
 * cannot be created.
 */

export async function insertCommentWithRateLimitsAtomically(db: Database, {
  id,
  userId,
  role: _role,
  target,
  body,
  parentId = null,
  replyToUserId = null,
  replyToCommentId = null,
  requestHash,
  now = Date.now(),
  env,
}: CommentInsertInput & { env: AppEnv; requestHash: string }, policies: RateLimitPolicyResult[]): Promise<{ created: number; rateLimit: RateLimitDecision | null }> {
  const claimToken = crypto.randomUUID();
  const userMaximum = limitFromEnv(env, "MAX_COMMENTS_PER_USER");
  const targetMaximum = limitFromEnv(env, "MAX_COMMENTS_PER_TARGET");
  const totalMaximum = limitFromEnv(env, "MAX_TOTAL_COMMENTS");
  const rateReadyClause = policies.length
    ? `AND (SELECT COUNT(*) FROM rate_limits WHERE key IN (${policies.map(() => "?").join(", ")})
      AND comment_mutation_token = ?) = ?`
    : "";
  const rateReadyBindings = policies.length
    ? [...policies.map((policy) => policy.key), claimToken, policies.length]
    : [];
  const statements = [db.prepare(`INSERT INTO comment_mutations
    (id, user_id, request_hash, claim_token, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'pending', ?, ?)
    ON CONFLICT(id) DO NOTHING`).bind(id, userId, requestHash, claimToken, now, now)];

  for (const policy of policies) {
    const resetBefore = now - policy.windowMs;
    statements.push(db.prepare(`INSERT INTO rate_limits (key, window_started_at, count, updated_at, comment_mutation_token)
      SELECT ?, ?, 1, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM comment_mutations
        WHERE id = ? AND claim_token = ? AND status = 'pending'
      ) AND NOT EXISTS (SELECT 1 FROM comments WHERE id = ?)
      ON CONFLICT(key) DO UPDATE SET
        window_started_at = CASE WHEN rate_limits.window_started_at <= ? THEN excluded.window_started_at ELSE rate_limits.window_started_at END,
        count = CASE WHEN rate_limits.window_started_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
        updated_at = excluded.updated_at,
        comment_mutation_token = excluded.comment_mutation_token
      WHERE rate_limits.window_started_at <= ? OR rate_limits.count < ?
      RETURNING window_started_at, count`).bind(
      policy.key, now, now, claimToken, id, claimToken, id,
      resetBefore, resetBefore, resetBefore, policy.limit,
    ));
  }

  statements.push(db.prepare(`INSERT INTO comments
    (id, content_type, content_slug, parent_id, reply_to_user_id,
      reply_to_comment_id, user_id, body, status, created_at, updated_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?
    WHERE EXISTS (
      SELECT 1 FROM comment_mutations
      WHERE id = ? AND claim_token = ? AND status = 'pending'
    ) AND NOT EXISTS (SELECT 1 FROM comments WHERE id = ?)
      AND EXISTS (
        SELECT 1 FROM storage_counters
        WHERE metric = 'comments_created' AND value < ?
      )
      AND EXISTS (
        SELECT 1 FROM account_usage
        WHERE user_id = ? AND comments_created < ?
      )
      AND COALESCE((
        SELECT active_comments FROM comment_target_usage
        WHERE content_type = ? AND content_slug = ?
      ), 0) < ?
      AND (? IS NULL OR EXISTS (
        SELECT 1 FROM comments reply_parent
        JOIN comments thread_root ON thread_root.id = ?
        WHERE reply_parent.id = COALESCE(?, ?)
          AND reply_parent.status = 'published'
          AND reply_parent.content_type = ? AND reply_parent.content_slug = ?
          AND thread_root.parent_id IS NULL AND thread_root.status = 'published'
          AND thread_root.content_type = ? AND thread_root.content_slug = ?
          AND (reply_parent.id = thread_root.id AND reply_parent.parent_id IS NULL
            OR reply_parent.parent_id = thread_root.id)
      ))
      ${rateReadyClause}`).bind(
    id, target.type, target.slug, parentId, replyToUserId,
    replyToCommentId, userId, body, now, now,
    id, claimToken, id, totalMaximum, userId, userMaximum,
    target.type, target.slug, targetMaximum,
    parentId, parentId, replyToCommentId, parentId,
    target.type, target.slug, target.type, target.slug,
    ...rateReadyBindings,
  ));
  // The CHECK constraint deliberately aborts this batch when the claimed
  // mutation could not create its comment. That rolls back every rate-window
  // write in the same D1/libSQL transaction.
  statements.push(db.prepare(`UPDATE comment_mutations
    SET status = CASE WHEN EXISTS (SELECT 1 FROM comments WHERE id = ?) THEN 'completed' ELSE 'failed' END,
        updated_at = ?
    WHERE id = ? AND claim_token = ? AND status = 'pending'`).bind(id, now, id, claimToken));

  let results;
  try {
    results = await db.batch(statements);
  } catch (error) {
    if (isCommentMutationRollback(error)) throw new ApiError(503, "评论区暂时无法接收更多内容。", "comment_mutation_not_created");
    throw error;
  }
  const rateLimit = policies.reduce(
    (current: RateLimitDecision | null, policy: RateLimitPolicyResult, index: number) => {
    const row = results[index + 1]?.results?.[0];
    if (!row) return current;
    const decision = rateLimitDecision(true, policy.limit, Number(row.count), Number(row.window_started_at), policy.windowMs, now);
    if (!current || decision.remaining / decision.limit < current.remaining / current.limit
      || (decision.remaining / decision.limit === current.remaining / current.limit && decision.resetAt < current.resetAt)) return decision;
    return current;
    }, null);
  return {
    created: Number(results[policies.length + 1]?.meta?.changes || 0),
    rateLimit,
  };
}

export function isCommentMutationRollback(error: unknown): boolean {
  const codes: string[] = [];
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined && !seen.has(current); depth += 1) {
    seen.add(current);
    if (typeof current === "object") {
      if ("code" in current && current.code !== undefined && current.code !== null) {
        codes.push(String(current.code));
      }
      if (current instanceof Error) messages.push(current.message);
      else if ("message" in current && current.message !== undefined && current.message !== null) {
        messages.push(String(current.message));
      }
      current = "cause" in current ? current.cause : undefined;
    } else {
      messages.push(String(current));
      break;
    }
  }
  const combinedCodes = codes.join("\n");
  const combinedMessages = messages.join("\n");
  const isCheckConstraint = /SQLITE_CONSTRAINT_CHECK/iu.test(combinedCodes)
    || /CHECK\s+constraint\s+failed/iu.test(combinedMessages);
  const isCommentMutationStatus = /comment_mutations|status\s+IN\s*\(\s*'pending'\s*,\s*'completed'\s*\)|\bpending\b.*\bcompleted\b/iu.test(combinedMessages);
  return isCheckConstraint && isCommentMutationStatus;
}

export async function prepareCommentRatePolicies(context: RequestContext, user: UserRow): Promise<RateLimitPolicyResult[]> {
  const definitions = commentPolicyDefinitions(context, user);
  const secret = definitions.length ? await rateLimitSecret(context) : "";
  return Promise.all(definitions.map(async (policy) => ({
    ...policy,
    limit: limitFromEnv(context.env, policy.limitName, policy.limit),
    key: await sha256(`${secret}:comment:${policy.scope}:${policy.windowMs}:${policy.subject}`),
  })));
}

export async function commentCapacityFailure(
  db: Database,
  { userId, target, env }: { role?: UserRole; userId: string; target: ContentTarget; env: AppEnv },
): Promise<RateLimitFailure | null> {
  const userMaximum = limitFromEnv(env, "MAX_COMMENTS_PER_USER");
  const targetMaximum = limitFromEnv(env, "MAX_COMMENTS_PER_TARGET");
  const totalMaximum = limitFromEnv(env, "MAX_TOTAL_COMMENTS");
  const state = await db.prepare(`SELECT
    CASE WHEN NOT EXISTS (
      SELECT 1 FROM account_usage WHERE user_id = ? AND comments_created < ?
    ) THEN 1 ELSE 0 END AS user_full,
    CASE WHEN COALESCE((
      SELECT active_comments FROM comment_target_usage
      WHERE content_type = ? AND content_slug = ?
    ), 0) >= ? THEN 1 ELSE 0 END AS target_full,
    CASE WHEN COALESCE((
      SELECT value FROM storage_counters WHERE metric = 'comments_created'
    ), ?) >= ? THEN 1 ELSE 0 END AS total_full`)
    .bind(userId, userMaximum, target.type, target.slug, targetMaximum, totalMaximum, totalMaximum).first<CapacityRow>();
  if (Number(state?.user_full || 0)) return { status: 429, message: "该账户已达到评论存储上限。", code: "comment_storage_limit" };
  if (Number(state?.target_full || 0)) return { status: 429, message: "该页面的评论数量已达到上限。", code: "comment_target_full" };
  if (Number(state?.total_full || 0)) return { status: 503, message: "评论区暂时无法接收更多内容。", code: "comment_capacity_reached" };
  return null;
}

export async function commentRateLimitFailure(db: Database, policies: RateLimitPolicyResult[], now = Date.now()): Promise<RateLimitDecision | null> {
  for (const policy of policies) {
    const row = await db.prepare("SELECT window_started_at, count FROM rate_limits WHERE key = ? LIMIT 1").bind(policy.key).first<RateLimitRow>();
    const windowStartedAt = Number(row?.window_started_at);
    const count = Number(row?.count);
    if (!Number.isSafeInteger(windowStartedAt) || windowStartedAt <= now - policy.windowMs || count < policy.limit) continue;
    return rateLimitDecision(false, policy.limit, count, windowStartedAt, policy.windowMs, now);
  }
  return null;
}

export async function assertTargetExists(db: Database, target: ContentTarget): Promise<void> {
  if (isStaticContentTarget(target.type, target.slug)) return;
  throw new ApiError(404, "目标内容不存在。", "content_not_found");
}
