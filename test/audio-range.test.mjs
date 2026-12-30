import assert from "node:assert/strict";
import test from "node:test";
import { onRequest, parseRange } from "../functions/audio/[[path]].ts";

const encoder = new TextEncoder();

test("audio range parsing covers bounded, open, suffix, and invalid requests", () => {
  assert.deepEqual(parseRange("bytes=2-5", 10), { start: 2, end: 5 });
  assert.deepEqual(parseRange("bytes=7-", 10), { start: 7, end: 9 });
  assert.deepEqual(parseRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.equal(parseRange("bytes=10-11", 10), null);
  assert.equal(parseRange("bytes=1-2,4-5", 10), null);
  assert.equal(parseRange("bytes=2", 10), null);
});

test("audio handler streams fallback byte slices (cancelling upstream) and passes through native 206", async () => {
  let cancelled = false;
  const fallback = await onRequest({
    request: new Request("https://example.test/audio/example.mp3", { headers: { Range: "bytes=2-5" } }),
    env: {
      ASSETS: {
        async fetch() {
          const chunks = [encoder.encode("012"), encoder.encode("3456789")];
          let index = 0;
          return new Response(new ReadableStream({
            pull(controller) { if (index < chunks.length) controller.enqueue(chunks[index++]); else controller.close(); },
            cancel() { cancelled = true; },
          }, { highWaterMark: 0 }), { headers: { "Content-Length": "10", "Content-Type": "audio/mpeg" } });
        },
      },
    },
  });
  assert.equal(fallback.status, 206);
  assert.equal(fallback.headers.get("Content-Range"), "bytes 2-5/10");
  assert.equal(await fallback.text(), "2345");
  assert.equal(cancelled, true);

  const native = await onRequest({
    request: new Request("https://example.test/audio/example.mp3", { headers: { Range: "bytes=2-3" } }),
    env: { ASSETS: { async fetch() { return new Response("23", { status: 206, headers: { "Content-Length": "2", "Content-Range": "bytes 2-3/10" } }); } } },
  });
  assert.equal(native.status, 206);
  assert.equal(await native.text(), "23");
});

test("invalid range returns 416 cancelling stream and missing Content-Length returns 200", async () => {
  let cancelled = false;
  const bad = await onRequest({
    request: new Request("https://example.test/audio/example.mp3", { headers: { Range: "bytes=99-100" } }),
    env: { ASSETS: { async fetch() { return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { "Content-Length": "10" } }); } } },
  });
  assert.equal(bad.status, 416);
  assert.equal(cancelled, true);

  const full = await onRequest({
    request: new Request("https://example.test/audio/example.mp3", { headers: { Range: "bytes=0-3" } }),
    env: { ASSETS: { async fetch() { return new Response("0123456789", { headers: { "Content-Type": "audio/mpeg" } }); } } },
  });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("Accept-Ranges"), null);

  let htmlCancelled = false;
  const htmlFallback = await onRequest({
    request: new Request("https://example.test/audio/missing.mp3", { headers: { Range: "bytes=0-3" } }),
    env: {
      ASSETS: {
        async fetch() {
          return new Response(new ReadableStream({
            start(controller) { controller.enqueue(encoder.encode("<!doctype html>")); controller.close(); },
            cancel() { htmlCancelled = true; },
          }), { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Content-Length": "15" } });
        },
      },
    },
  });
  assert.equal(htmlFallback.status, 404);
  assert.equal(htmlFallback.headers.get("Cache-Control"), "no-store");
  assert.equal(htmlCancelled, true);
});
