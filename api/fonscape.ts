import { onRequest as onPagesApiRequest } from "../functions/api/[[path]].ts";
import { waitUntil as vercelWaitUntil } from "@vercel/functions";
import { createTursoD1Database } from "../server/turso-d1.ts";
import type { AppEnv, Database, RequestContext } from "../functions/types.ts";

let cachedDatabase: Database | null = null;
let cachedDatabaseKey: string | null = null;
const VERCEL_ROUTE_PARAMETER = "__fonscape_path";

function tursoConfiguration(environment: AppEnv) {
  const url = String(environment?.TURSO_DATABASE_URL || "").trim();
  const authToken = String(environment?.TURSO_AUTH_TOKEN || "").trim();
  if (!url) return null;
  // Local file URLs are useful for the migration tool and local API checks.
  if (!authToken && !url.startsWith("file:") && url !== ":memory:") return null;
  return { url, authToken };
}

function databaseFor(environment: AppEnv): Database | null {
  const config = tursoConfiguration(environment);
  if (!config) return null;
  const key = `${config.url}\u0000${config.authToken}`;
  if (!cachedDatabase || cachedDatabaseKey !== key) {
    cachedDatabase = createTursoD1Database(config);
    cachedDatabaseKey = key;
  }
  return cachedDatabase;
}

export function vercelClientAddress(request: Request): string {
  const forwarded = request.headers.get("x-vercel-forwarded-for") || request.headers.get("x-forwarded-for") || "";
  const address = forwarded.split(",")[0].trim();
  if (!address || address.length > 96 || !/^[0-9a-f:.]+$/iu.test(address)) return "";
  return address;
}

export function requestWithVercelClientAddress(request: Request, environment: AppEnv = process.env): Request {
  if (environment?.VERCEL !== "1") return request;
  const headers = new Headers(request.headers);
  // Do not allow a visitor to supply a Cloudflare-specific header on Vercel.
  headers.delete("CF-Connecting-IP");
  const address = vercelClientAddress(request);
  if (address) headers.set("CF-Connecting-IP", address);
  return new Request(request, { headers });
}

export function vercelApiPath(request: Request): string[] {
  const url = new URL(request.url);
  const rewrittenPath = url.searchParams.get(VERCEL_ROUTE_PARAMETER);
  if (rewrittenPath !== null) return rewrittenPath.split("/").filter(Boolean);
  const pathname = url.pathname;
  const suffix = pathname === "/api" ? "" : pathname.replace(/^\/api\/?/u, "");
  return suffix.split("/").filter(Boolean);
}

export function requestWithoutVercelRouteParameter(request: Request): Request {
  const url = new URL(request.url);
  if (!url.searchParams.has(VERCEL_ROUTE_PARAMETER)) return request;
  url.searchParams.delete(VERCEL_ROUTE_PARAMETER);
  return new Request(url, request);
}

export function createVercelApiContext(request: Request, environment: AppEnv = process.env): RequestContext {
  const env: AppEnv = { ...environment };
  const database = databaseFor(environment);
  if (database) env.DB = database;
  const path = vercelApiPath(request);
  const adaptedRequest = requestWithVercelClientAddress(requestWithoutVercelRouteParameter(request), environment);
  return {
    request: adaptedRequest,
    env,
    params: { path },
    data: {},
    // Keep non-critical maintenance inside Vercel's function lifetime instead
    // of leaving it as an unmanaged Promise after the response is sent.
    waitUntil(promise: Promise<unknown>) {
      vercelWaitUntil(Promise.resolve(promise));
    },
  };
}

export async function handleVercelApiRequest(request: Request, environment: AppEnv = process.env): Promise<Response> {
  try {
    return await onPagesApiRequest(createVercelApiContext(request, environment));
  } catch (error) {
    console.error(JSON.stringify({
      event: "vercel_api_init_failed",
      error: error instanceof Error ? error.message : String(error),
    }));
    return new Response(JSON.stringify({
      error: "数据库配置无效或暂时不可用。",
      code: "database_unavailable",
    }), {
      status: 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
}

export default {
  async fetch(request: Request) {
    return handleVercelApiRequest(request);
  },
};
