import {
  ApiError,
  clearSessionCookie,
  constantTimeEqual,
  createSession,
  currentUser,
  destroySession,
  hashPassword,
  json,
  normalizeNickname,
  normalizeUsername,
  prepareInitialSession,
  publicUser,
  readJson,
  requireDatabase,
  validatePassword,
} from "../community.ts";
import {
  limitFromEnv,
  protectAdminBootstrap,
  protectLogin,
  protectRegistration,
} from "../abuse.ts";
import { adminSetupState, isUsernameConflict, publicSessionUser, userById, USER_FIELDS } from "./_shared.ts";

import type { RequestContext, UserRow } from "../../types.ts";

type AuthUserRow = UserRow & { password_hash: string; password_salt: string };
const DUMMY_PASSWORD_SALT = "AAAAAAAAAAAAAAAAAAAAAA";

export async function session(context: RequestContext): Promise<Response> {
  const user = await currentUser(context);
  if (!user) return json({ user: null });
  if (user.status === "banned") {
    const db = requireDatabase(context.env);
    await destroySession(db, context.request);
    return json({ user: null, accountNotice: "该账户已被管理员停用，当前登录已退出。" }, 200, { "Set-Cookie": clearSessionCookie(context.request) });
  }
  const db = requireDatabase(context.env);
  return json({ user: await publicSessionUser(db, user) });
}

export async function register(context: RequestContext): Promise<Response> {
  const db = requireDatabase(context.env);
  if (!(await adminSetupState(db)).initialized) {
    throw new ApiError(403, "管理员完成站点初始化后才会开放注册。", "registration_closed");
  }
  await protectRegistration(context);
  const input = await readJson(context.request);
  const username = normalizeUsername(input.username);
  const nickname = normalizeNickname(input.nickname);
  const password = validatePassword(input.password);
  const existing = await db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE LIMIT 1").bind(username).first();
  if (existing) throw new ApiError(409, "这个账户名已经被使用。", "username_exists");
  const maximumAccounts = limitFromEnv(context.env, "MAX_MEMBER_ACCOUNTS");
  limitFromEnv(context.env, "MAX_ACTIVE_SESSIONS");
  const credentials = await hashPassword(password);
  const id = crypto.randomUUID();
  const now = Date.now();
  const auth = await prepareInitialSession(db, id, context.request, now);
  let results;
  try {
    results = await db.batch([
      db.prepare(`INSERT INTO users (id, username, password_hash, password_salt, nickname, role, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, 'member', ?, ?
        WHERE COALESCE((SELECT value FROM storage_counters WHERE metric = 'member_accounts'), 0) < ?`)
        .bind(id, username, credentials.hash, credentials.salt, nickname, now, now, maximumAccounts),
      db.prepare(`INSERT INTO account_usage (user_id, comments_created, updated_at)
        SELECT ?, 0, ?
        FROM users WHERE id = ?`).bind(id, now, id),
      db.prepare(`INSERT INTO storage_counters (metric, value, updated_at)
        SELECT 'member_accounts', 1, ?
        FROM users WHERE id = ?
        ON CONFLICT(metric) DO UPDATE SET
          value = storage_counters.value + 1,
          updated_at = excluded.updated_at`).bind(now, id),
      auth.statement,
    ]);
  } catch (error) {
    if (isUsernameConflict(error)) throw new ApiError(409, "这个账户名已经被使用。", "username_exists");
    throw error;
  }
  if (Number(results[0]?.meta?.changes || 0) === 0) {
    throw new ApiError(503, "注册名额暂时已满。", "registration_capacity_reached");
  }
  const user = await userById(db, id) as UserRow;
  return json({ user: publicUser(user) }, 201, { "Set-Cookie": auth.cookie });
}

export async function adminSetupStatus(context: RequestContext): Promise<Response> {
  return json(await adminSetupState(requireDatabase(context.env)));
}

export async function setupAdmin(context: RequestContext): Promise<Response> {
  const db = requireDatabase(context.env);
  if ((await adminSetupState(db)).initialized) {
    throw new ApiError(409, "管理员账户已经完成初始化。", "admin_already_initialized");
  }
  await protectAdminBootstrap(context);
  const input = await readJson(context.request);
  const suppliedToken = String(input.token || "");
  const expectedToken = String(context.env.ADMIN_BOOTSTRAP_TOKEN || "");
  if (!expectedToken || !await constantTimeEqual(suppliedToken, expectedToken)) throw new ApiError(403, "管理员初始化链接无效。", "invalid_bootstrap_token");
  const username = normalizeUsername(input.username);
  const existingUsername = await db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE LIMIT 1").bind(username).first();
  if (existingUsername) throw new ApiError(409, "这个账户名已经被使用。", "username_exists");
  const nickname = normalizeNickname(input.nickname === undefined ? username.slice(0, 10) : input.nickname);
  const password = validatePassword(input.password);
  limitFromEnv(context.env, "MAX_ACTIVE_SESSIONS");
  const credentials = await hashPassword(password);
  const id = crypto.randomUUID();
  const claim = crypto.randomUUID();
  const now = Date.now();
  const auth = await prepareInitialSession(db, id, context.request, now);
  let results;
  try {
    results = await db.batch([
      db.prepare(`UPDATE site_runtime
        SET admin_initialized_at = ?, admin_bootstrap_claim = ?
        WHERE id = 1 AND admin_initialized_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin')`)
        .bind(now, claim),
      db.prepare(`INSERT INTO users
        (id, username, password_hash, password_salt, nickname, role, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, 'admin', ?, ?
        FROM site_runtime
        WHERE id = 1 AND admin_bootstrap_claim = ?
          AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin')`)
        .bind(id, username, credentials.hash, credentials.salt, nickname, now, now, claim),
      db.prepare(`INSERT INTO account_usage (user_id, comments_created, updated_at)
        SELECT ?, 0, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'admin')`)
        .bind(id, now, id),
      auth.statement,
    ]);
  } catch (error) {
    if (isUsernameConflict(error)) throw new ApiError(409, "这个账户名已经被使用。", "username_exists");
    throw error;
  }
  if (Number(results[1]?.meta?.changes || 0) !== 1) {
    throw new ApiError(409, "管理员账户已经完成初始化。", "admin_already_initialized");
  }
  const user = await userById(db, id) as UserRow;
  return json({ user: publicUser(user) }, 201, { "Set-Cookie": auth.cookie });
}

export async function login(context: RequestContext): Promise<Response> {
  const db = requireDatabase(context.env);
  const input = await readJson(context.request);
  const username = String(input.username || "").trim();
  if (!username || username.length > 64) throw new ApiError(401, "账户名或密码不正确。", "invalid_credentials");
  await protectLogin(context, username);
  const passwordIsString = typeof input.password === "string";
  const password = typeof input.password === "string" ? input.password : "";
  const user = await db.prepare(`SELECT ${USER_FIELDS} FROM users u
    LEFT JOIN user_avatars ua ON ua.user_id = u.id
    WHERE u.username = ? COLLATE NOCASE LIMIT 1`).bind(username).first<AuthUserRow>();
  if (!user) {
    await hashPassword(password, DUMMY_PASSWORD_SALT);
    throw new ApiError(401, "账户名或密码不正确。", "invalid_credentials");
  }
  const credentials = await hashPassword(password, user.password_salt);
  const passwordMatches = await constantTimeEqual(credentials.hash, user.password_hash);
  if (!passwordIsString || !passwordMatches) {
    throw new ApiError(401, "账户名或密码不正确。", "invalid_credentials");
  }
  if (user.status !== "active") throw new ApiError(403, "该账户暂时无法登录。", "account_banned");
  const auth = await createSession(db, user.id, context.request, limitFromEnv(context.env, "MAX_ACTIVE_SESSIONS"));
  return json({ user: await publicSessionUser(db, user) }, 200, { "Set-Cookie": auth.cookie });
}

export async function logout(context: RequestContext): Promise<Response> {
  const db = requireDatabase(context.env);
  await destroySession(db, context.request);
  return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie(context.request) });
}
