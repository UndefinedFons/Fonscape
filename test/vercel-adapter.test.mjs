import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  createVercelApiContext,
  handleVercelApiRequest,
  requestWithVercelClientAddress,
  requestWithoutVercelRouteParameter,
  vercelApiPath,
  vercelClientAddress,
} from "../api/fonscape.ts";

test("Vercel adapter forwards trusted IP, translates catch-all paths, and strips only its internal param", async () => {
  const raw = new Request("https://example.test/api/fonscape?__fonscape_path=music%2Fresolve&source=netease&id=27557102&path=visitor", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "spoofed", "x-vercel-forwarded-for": " 2001:db8::1 , 10.0.0.1 " },
    body: JSON.stringify({ username: "member", password: "secret1" }),
  });
  assert.equal(vercelClientAddress(raw), "2001:db8::1");
  assert.equal(requestWithVercelClientAddress(raw.clone(), { VERCEL: "1" }).headers.get("CF-Connecting-IP"), "2001:db8::1");
  assert.equal(requestWithVercelClientAddress(raw.clone(), {}).headers.get("CF-Connecting-IP"), "spoofed");
  assert.deepEqual(vercelApiPath(new Request("https://example.test/api/auth/session")), ["auth", "session"]);
  assert.deepEqual(vercelApiPath(new Request("https://example.test/api")), []);

  const ctx = createVercelApiContext(raw.clone(), { VERCEL: "1" });
  assert.deepEqual(ctx.params.path, ["music", "resolve"]);
  assert.equal(new URL(ctx.request.url).searchParams.get("path"), "visitor");
  const adapted = requestWithoutVercelRouteParameter(raw);
  assert.equal(new URL(adapted.url).searchParams.has("__fonscape_path"), false);
  assert.deepEqual(await adapted.json(), { username: "member", password: "secret1" });
});

test("Vercel adapter delegates missing-DB 503 responses and registers waitUntil", async () => {
  const res = await handleVercelApiRequest(new Request("https://example.test/api/auth/session"), { VERCEL: "1" });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, "database_unavailable");

  const invalidDbRes = await handleVercelApiRequest(
    new Request("https://example.test/api/auth/session"),
    { VERCEL: "1", TURSO_DATABASE_URL: "not-a-valid-url", TURSO_AUTH_TOKEN: "token" },
  );
  assert.equal(invalidDbRes.status, 503);
  assert.equal((await invalidDbRes.json()).code, "database_unavailable");

  const key = Symbol.for("@vercel/request-context");
  const prev = globalThis[key];
  const pending = [];
  globalThis[key] = { get: () => ({ waitUntil: (task) => pending.push(task) }) };
  try {
    createVercelApiContext(new Request("https://example.test/api/auth/session"), { VERCEL: "1" }).waitUntil(Promise.resolve());
    assert.equal(pending.length, 1);
  } finally {
    if (prev === undefined) delete globalThis[key];
    else globalThis[key] = prev;
  }
});

test("Vercel and Cloudflare Pages redirect retired /admin paths while keeping SPA setup available", async () => {
  const vercel = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.deepEqual(vercel.redirects, [
    { source: "/admin", destination: "/", statusCode: 302 },
    { source: "/admin/", destination: "/", statusCode: 302 },
  ]);
  assert.deepEqual(vercel.rewrites.slice(0, 2), [
    { source: "/api", destination: "/api/fonscape?__fonscape_path=" },
    { source: "/api/:path*", destination: "/api/fonscape?__fonscape_path=:path*" },
  ]);
  assert.equal(vercel.rewrites.length, 3);
  assert.equal(vercel.rewrites.at(-1).destination, "/index.html");
  assert.match(vercel.rewrites.at(-1).source, /api/u);
  const redirects = await readFile(new URL("../public/_redirects", import.meta.url), "utf8");
  assert.deepEqual(redirects.trim().split(/\r?\n/u), ["/admin / 302", "/admin/ / 302"]);
});
