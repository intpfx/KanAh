import { expect, test } from "bun:test";
import { readCacheResponse, retryAfterMs, retryHeader, withCacheBody } from "../shared/cache-response";

const signal = () => new AbortController().signal;
const tag = { ETag: '"file-v1"' };

function part(body: string, range: string, headers: Record<string, string> = {}, status = 206) {
  return new Response(body, { status, headers: { "Content-Range": "bytes " + range, ...headers } });
}

test("passes through complete files and permanent failures without touching their bodies", async () => {
  for (const status of [200, 400, 403, 404, 416, 429, 501]) {
    const response = new Response("payload", { status });
    let calls = 0;
    const result = await readCacheResponse(async () => { calls++; return response; }, signal());
    expect(result).toBe(response);
    expect(result.bodyUsed).toBe(false);
    expect(calls).toBe(1);
  }
});

test("preserves a structured upstream refusal relayed as HTTP 502 without retrying", async () => {
  const response = new Response('{"error":"provider denied access"}', {
    status: 502, headers: { "Content-Type": "application/json; charset=utf-8" },
  });
  let retries = 0;
  const result = await readCacheResponse(async () => response, signal(), () => retries++);
  expect(result).toBe(response);
  expect(retries).toBe(0);
  expect(await result.json()).toEqual({ error: "provider denied access" });
});

test("only a marked relay 502 retries, retaining the original error schema", async () => {
  let requests = 0;
  const result = await readCacheResponse(async () => ++requests === 1
    ? Response.json({ error: "temporary" }, { status: 502, headers: { [retryHeader]: "502" } })
    : new Response("ok"), signal());
  expect(requests).toBe(2);
  expect(await result.text()).toBe("ok");
});

test("honors bounded Retry-After delays for 429 and avoids early retries for long or malformed holds", async () => {
  expect(retryAfterMs("3")).toBe(3000);
  expect(retryAfterMs(new Date(Date.now() + 60_000).toUTCString())).toBeGreaterThan(58_000);
  for (const value of ["11", "invalid", new Date(Date.now() + 60_000).toUTCString()]) {
    let count = 0;
    const result = await readCacheResponse(async () => {
      count++;
      return new Response(null, { status: 429, headers: { "Retry-After": value } });
    }, signal());
    expect(result.status).toBe(429);
    expect(count).toBe(1);
  }
  let requests = 0;
  const start = performance.now();
  const result = await readCacheResponse(async () => ++requests === 1
    ? new Response(null, { status: 429, headers: { "Retry-After": "1" } })
    : new Response("ready"), signal());
  expect(performance.now() - start).toBeGreaterThanOrEqual(980);
  expect(await result.text()).toBe("ready");
  expect(requests).toBe(2);
});

test("body monitoring and byte-range assembly preserve the final URL and filtered response type", async () => {
  const url = "https://cdn.example.test/final/list.m3u8";
  const source = Object.defineProperties(part("abcd", "0-3/4"), {
    url: { value: url }, type: { value: "cors" }, redirected: { value: true },
  });
  const wrapped = withCacheBody(source, source.body!);
  const assembled = await readCacheResponse(async () => wrapped, signal());
  for (const result of [wrapped, assembled]) {
    expect(result.type).toBe("cors");
    expect(result.url).toBe(url);
    expect(result.redirected).toBe(true);
  }
  expect(await assembled.text()).toBe("abcd");
});

test("normalizes a full byte range without requiring validators", async () => {
  for (const status of [200, 206]) {
    const result = await readCacheResponse(async () => part("abcd", "0-3/4", { "Content-Type": "text/plain" }, status), signal());
    expect(result.status).toBe(200);
    expect(result.headers.get("Content-Range")).toBeNull();
    expect(result.headers.get("Content-Length")).toBe("4");
    expect(result.headers.get("Content-Type")).toBe("text/plain");
    expect(await result.text()).toBe("abcd");
  }
});

test("fetches ranges only as read, keeping one version through the last byte", async () => {
  for (const validator of [tag, { "Last-Modified": "Tue, 14 Nov 2023 22:13:20 GMT" }]) {
    const calls: Headers[] = [];
    const result = await readCacheResponse(async headers => {
      calls.push(headers);
      if (calls.length === 1) return part("ab", "0-1/7", validator);
      if (calls.length === 2) return part("cde", "2-4/7", validator);
      return part("fg", "5-6/7", validator);
    }, signal());
    expect(result.status).toBe(200);
    expect(result.headers.get("Content-Length")).toBe("7");
    const reader = result.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("ab");
    expect(calls.length).toBe(1);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("cde");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("fg");
    expect((await reader.read()).done).toBe(true);
    expect(calls.map(h => h.get("Range"))).toEqual([null, "bytes=2-", "bytes=5-"]);
    const expected = Object.values(validator)[0];
    expect(calls.map(h => h.get("If-Range"))).toEqual([null, expected, expected]);
  }
});

test("rejects missing, compressed, unsafe or contradictory range declarations", async () => {
  for (const bad of [
    new Response("x", { status: 206 }), part("x", "1-1/2"), part("x", "0-0/*"), part("x", "0-1/1"),
    part("x", "0-0/9007199254740992", tag), part("x", "0-0/2"), part("x", "0-0/2", { ETag: 'W/"v1"' }),
    part("x", "0-0/2", { "Last-Modified": "Invalid Date" }), part("x", "0-0/2", tag, 200),
    part("x", "0-0/1", { "Content-Length": "2" }), part("x", "0-0/1", { "Content-Encoding": "gzip" }),
  ]) {
    await expect(readCacheResponse(async () => bad, signal())).rejects.toThrow();
  }
});

test("enforces actual part lengths and rejects overlaps, gaps, replacements or ignored Range", async () => {
  for (const bad of [
    part("c", "2-3/4", tag), part("cde", "2-3/4", tag), part("ab", "0-1/4", tag), part("d", "3-3/4", tag),
    part("cd", "2-3/5", tag), part("cd", "2-3/4", { ETag: '"file-v2"' }), part("cd", "2-3/4"),
    new Response("abcd"), new Response("rejected", { status: 403 }),
  ]) {
    const result = await readCacheResponse(async headers => headers.has("Range") ? bad : part("ab", "0-1/4", tag), signal());
    await expect(result.text()).rejects.toThrow();
  }
});

test("bounds network and gateway retries, returning the final HTTP response intact", async () => {
  let retries = 0;
  let calls = 0;
  const last = new Response("gateway failed", { status: 504 });
  const result = await readCacheResponse(async () => {
    if (++calls === 1) throw new TypeError("network error");
    if (calls === 2) return new Response("bad gateway", { status: 502 });
    return last;
  }, signal(), () => retries++);
  expect(result).toBe(last);
  expect(await result.text()).toBe("gateway failed");
  expect(retries).toBe(2);
  expect(calls).toBe(3);
});

test("a temporary failure during continuation retries only the unread range", async () => {
  const ranges: (string | null)[] = [];
  const result = await readCacheResponse(async headers => {
    ranges.push(headers.get("Range"));
    if (ranges.length === 1) return part("ab", "0-1/4", tag);
    if (ranges.length === 2) return new Response(null, { status: 503 });
    return part("cd", "2-3/4", tag);
  }, signal());
  expect(await result.text()).toBe("abcd");
  expect(ranges).toEqual([null, "bytes=2-", "bytes=2-"]);
});

test("aborting cancels retry backoff and in-progress reads", async () => {
  const abort = new AbortController();
  let calls = 0;
  await expect(readCacheResponse(async () => {
    calls++;
    return new Response(null, { status: 503 });
  }, abort.signal, () => queueMicrotask(() => abort.abort()))).rejects.toThrow();
  expect(calls).toBe(1);

  const active = new AbortController();
  let cancelled = false;
  const result = await readCacheResponse(async () => new Response(new ReadableStream({
    cancel() { cancelled = true; },
  }), { status: 206, headers: { "Content-Range": "bytes 0-1/2" } }), active.signal);
  const pending = result.body!.getReader().read();
  active.abort();
  await expect(pending).rejects.toThrow();
  expect(cancelled).toBe(true);
});
