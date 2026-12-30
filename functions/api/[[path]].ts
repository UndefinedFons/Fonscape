import { ApiError, assertSameOrigin, errorResponse } from "../_lib/community.ts";
import { scheduleMaintenance } from "../_lib/abuse.ts";
import {
  adminSetupStatus,
  login,
  logout,
  register,
  session,
  setupAdmin,
} from "../_lib/handlers/_auth.ts";
import {
  avatar,
  AVATAR_MAX_BYTES,
  AVATAR_TOTAL_MAX_BYTES,
  profile,
  updateMe,
  uploadAvatar,
} from "../_lib/handlers/_accounts.ts";
import {
  adminReceivedComments,
  createComment,
  deleteComment,
  listComments,
  markAdminCommentRead,
  markReplyNotificationRead,
  myComments,
  myReplies,
} from "../_lib/handlers/_comments.ts";
import { contentStats, recordContentView, siteRuntime } from "../_lib/handlers/_stats.ts";
import { routeParts } from "../_lib/handlers/_shared.ts";
import { musicAudio, musicLibrary, musicLibraryAudio, musicLibraryLyrics, musicLibraryMetadata, musicMetadata } from "../_lib/music.ts";

import type { RequestContext } from "../types.ts";

export { AVATAR_MAX_BYTES, AVATAR_TOTAL_MAX_BYTES };

async function handle(context: RequestContext): Promise<Response> {
  assertSameOrigin(context.request);
  const parts = routeParts(context);
  const method = context.request.method;
  const url = new URL(context.request.url);
  if (method === "OPTIONS") return new Response(null, { status: 204 });
  if (method === "GET" && parts[0] === "admin" && parts[1] === "setup" && parts.length === 2) return adminSetupStatus(context);
  if (method === "POST" && parts[0] === "admin" && parts[1] === "setup" && parts.length === 2) return setupAdmin(context);
  if (method === "GET" && parts[0] === "auth" && parts[1] === "session" && parts.length === 2) return session(context);
  if (method === "POST" && parts[0] === "auth" && parts[1] === "register" && parts.length === 2) return register(context);
  if (method === "POST" && parts[0] === "auth" && parts[1] === "login" && parts.length === 2) return login(context);
  if (method === "POST" && parts[0] === "auth" && parts[1] === "logout" && parts.length === 2) return logout(context);
  if (method === "PATCH" && parts[0] === "me" && parts.length === 1) return updateMe(context);
  if (method === "POST" && parts[0] === "me" && parts[1] === "avatar" && parts.length === 2) return uploadAvatar(context);
  if (method === "GET" && parts[0] === "me" && parts[1] === "comments" && parts.length === 2) return myComments(context, url);
  if (method === "GET" && parts[0] === "me" && parts[1] === "replies" && parts.length === 2) return myReplies(context, url);
  if (method === "PATCH" && parts[0] === "me" && parts[1] === "notifications" && parts.length === 3) return markReplyNotificationRead(context, parts[2]);
  if (method === "GET" && parts[0] === "me" && parts[1] === "admin-comments" && parts.length === 2) return adminReceivedComments(context, url);
  if (method === "PATCH" && parts[0] === "me" && parts[1] === "admin-comments" && parts.length === 3) return markAdminCommentRead(context, parts[2]);
  if (method === "GET" && parts[0] === "profile" && parts[1] && parts.length === 2) return profile(context, parts[1]);
  if ((method === "GET" || method === "HEAD") && parts[0] === "avatar" && parts[1] && parts.length === 2) return avatar(context, parts[1]);
  if (method === "GET" && parts[0] === "content" && parts[1] === "stats" && parts.length === 2) return contentStats(context, url);
  if (method === "POST" && parts[0] === "content" && parts[1] === "view" && parts.length === 2) return recordContentView(context);
  if (method === "GET" && parts[0] === "site" && parts[1] === "runtime" && parts.length === 2) return siteRuntime(context);
  if (method === "GET" && parts[0] === "music" && parts[1] === "library" && parts.length === 2) return musicLibrary(context, url);
  if (method === "GET" && parts[0] === "music" && parts[1] === "library" && parts[2] === "metadata" && parts.length === 3) return musicLibraryMetadata(context, url);
  if ((method === "GET" || method === "HEAD") && parts[0] === "music" && parts[1] === "library" && parts[2] === "audio" && parts.length === 3) return musicLibraryAudio(context, url);
  if (method === "GET" && parts[0] === "music" && parts[1] === "library" && parts[2] === "lyrics" && parts.length === 3) return musicLibraryLyrics(context, url);
  if (method === "GET" && parts[0] === "music" && parts[1] === "resolve" && parts.length === 2) return musicMetadata(context, url);
  if ((method === "GET" || method === "HEAD") && parts[0] === "music" && parts[1] === "audio" && parts.length === 2) return musicAudio(context, url);
  if (method === "GET" && parts[0] === "comments" && parts.length === 1) return listComments(context, url);
  if (method === "POST" && parts[0] === "comments" && parts.length === 1) return createComment(context);
  if (method === "DELETE" && parts[0] === "comments" && parts[1] && parts.length === 2) return deleteComment(context, parts[1]);
  throw new ApiError(404, "接口不存在。", "not_found");
}

export async function onRequest(context: RequestContext): Promise<Response> {
  try {
    const response = await handle(context);
    const rateLimit = context.data.rateLimit;
    if (rateLimit) {
      response.headers.set("RateLimit-Limit", String(rateLimit.limit));
      response.headers.set("RateLimit-Remaining", String(rateLimit.remaining));
      response.headers.set("RateLimit-Reset", String(Math.ceil(rateLimit.resetAt / 1000)));
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(context.request.method)) scheduleMaintenance(context);
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
