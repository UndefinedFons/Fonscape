const AUDIO_CACHE_CONTROL = "public, max-age=86400";

import type { AppEnv, AssetsBinding, RequestContext } from "../types.ts";

interface AudioRequestContext extends RequestContext {
  env: AppEnv & { ASSETS: AssetsBinding };
}

export function parseRange(value: string | null, size: number): { start: number; end: number } | null {
  if (!value) return null;
  const match = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/u.exec(value);
  if (!match) return null;
  const [, startText, endText, suffixText] = match;

  let start: number;
  let end: number;
  if (suffixText !== undefined) {
    const suffixLength = Number(suffixText);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  }

  if (start < 0 || start >= size || end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}

function audioHeaders(source: HeadersInit, advertiseRanges = true): Headers {
  const headers = new Headers(source);
  if (advertiseRanges) headers.set("Accept-Ranges", "bytes");
  else headers.delete("Accept-Ranges");
  headers.set("Cache-Control", AUDIO_CACHE_CONTROL);
  headers.set("Access-Control-Allow-Origin", "*");
  return headers;
}

export function rangedStream(body: ReadableStream<Uint8Array>, start: number, end: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let offset = 0;
  let finished = false;
  return new ReadableStream({
    async pull(controller) {
      while (!finished) {
        const result = await reader.read();
        if (result.done) {
          finished = true;
          controller.close();
          return;
        }
        const value = result.value;
        const chunkStart = offset;
        offset += value.byteLength;
        if (offset <= start) continue;
        const from = Math.max(0, start - chunkStart);
        const to = Math.min(value.byteLength, end + 1 - chunkStart);
        if (from < to) controller.enqueue(value.slice(from, to));
        if (offset > end) {
          finished = true;
          await reader.cancel("requested audio range is complete").catch(() => {});
          controller.close();
        }
        return;
      }
    },
    cancel(reason) {
      finished = true;
      return reader.cancel(reason);
    },
  });
}

export async function onRequest(context: AudioRequestContext): Promise<Response> {
  if (context.request.method !== "GET" && context.request.method !== "HEAD") {
    return context.next!();
  }

  const requestedRange = context.request.headers.get("Range");
  const assetResponse = await context.env.ASSETS.fetch(context.request);
  if (!assetResponse.ok) return assetResponse;
  const contentType = assetResponse.headers.get("Content-Type") || "";
  if (/\b(?:text\/html|application\/xhtml\+xml)\b/iu.test(contentType)) {
    await assetResponse.body?.cancel?.();
    return new Response("Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  const headers = audioHeaders(assetResponse.headers);
  if (context.request.method === "HEAD" || !requestedRange) {
    return new Response(context.request.method === "HEAD" ? null : assetResponse.body, {
      status: assetResponse.status,
      headers,
    });
  }

  if (assetResponse.status === 206) {
    return new Response(assetResponse.body, { status: 206, headers });
  }

  const rawLength = headers.get("Content-Length")?.trim() ?? "";
  const size = /^\d+$/u.test(rawLength) ? Number(rawLength) : NaN;
  if (!Number.isSafeInteger(size) || size < 0 || !assetResponse.body) {
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      headers: audioHeaders(headers, false),
    });
  }
  const range = parseRange(requestedRange, size);
  if (!range) {
    headers.set("Content-Range", `bytes */${size}`);
    headers.set("Content-Length", "0");
    await assetResponse.body.cancel("invalid audio range");
    return new Response(null, { status: 416, headers });
  }

  headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  headers.set("Content-Length", String(range.end - range.start + 1));
  return new Response(rangedStream(assetResponse.body, range.start, range.end), {
    status: 206,
    headers,
  });
}
