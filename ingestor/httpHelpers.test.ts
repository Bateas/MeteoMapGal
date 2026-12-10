/**
 * What every answer tells the caches in front of us. Anything cacheable is
 * served by Cloudflare and by our own proxy to EVERY visitor for that long,
 * so a failure answered as cacheable would be handed out for a minute.
 */
import { describe, it, expect } from 'vitest';
import type http from 'node:http';
import { json, error, allowedOrigins, parseLimit, readCapped, BodyTooLarge } from './httpHelpers';

describe('allowedOrigins', () => {
  it('production accepts only the addresses that serve the site, and no local one', () => {
    expect([...allowedOrigins('production')]).toEqual(['https://meteomapgal.navia3d.com', 'https://meteomapgal.com']);
  });

  it('development also accepts the local Vite server', () => {
    const dev = allowedOrigins(undefined);
    expect(dev.has('https://meteomapgal.navia3d.com')).toBe(true);
    expect(dev.has('http://localhost:5173')).toBe(true);
  });
});

/** The two things these helpers do to a response: status and headers. */
function fakeRes() {
  const set: Record<string, string> = {};
  const seen: { status?: number; headers?: Record<string, string>; body?: string } = {};
  const res = {
    setHeader(name: string, value: string) { set[name] = value; },
    getHeader(name: string) { return set[name]; },
    writeHead(status: number, headers: Record<string, string>) {
      seen.status = status;
      seen.headers = headers;
    },
    end(body: string) { seen.body = body; },
  } as unknown as http.ServerResponse;
  return { res, seen };
}

const cacheOf = (seen: { headers?: Record<string, string> }) => seen.headers?.['Cache-Control'];

describe('json / error cache headers', () => {
  it('a plain answer is fresh for a minute', () => {
    const { res, seen } = fakeRes();
    json(res, { ok: true });
    expect(seen.status).toBe(200);
    expect(cacheOf(seen)).toBe('public, max-age=60');
    expect(seen.body).toBe('{"ok":true}');
  });

  it('respects what the route asked for instead of overriding it', () => {
    const { res, seen } = fakeRes();
    res.setHeader('Cache-Control', 'public, max-age=3600');
    json(res, { ok: true });
    expect(cacheOf(seen)).toBe('public, max-age=3600');
  });

  it('an explicit value wins over both', () => {
    const { res, seen } = fakeRes();
    res.setHeader('Cache-Control', 'public, max-age=3600');
    json(res, { ok: true }, 200, undefined, 'no-store');
    expect(cacheOf(seen)).toBe('no-store');
  });

  it('a failure is never cacheable, whatever the route had set', () => {
    for (const status of [400, 404, 500, 503]) {
      const { res, seen } = fakeRes();
      res.setHeader('Cache-Control', 'public, max-age=300');
      error(res, 'nope', status);
      expect(seen.status).toBe(status);
      expect(cacheOf(seen)).toBe('no-store');
      expect(seen.body).toBe('{"error":"nope"}');
    }
  });
});

describe('parseLimit', () => {
  it('uses the default when absent and caps at the maximum', () => {
    expect(parseLimit(undefined, 2000, 10000)).toBe(2000);
    expect(parseLimit('', 2000, 10000)).toBe(2000);
    expect(parseLimit('50', 2000, 10000)).toBe(50);
    expect(parseLimit('999999', 2000, 10000)).toBe(10000);
  });

  it('refuses what used to reach the SQL as a 500', () => {
    for (const bad of ['abc', '-5', '0', '1.5', '1e3', ' 7', '12abc', '9999999999']) {
      expect(parseLimit(bad, 2000, 10000)).toBeNull();
    }
  });
});

describe('readCapped', () => {
  const streamOf = (chunks: number[]) => new ReadableStream<Uint8Array>({
    start(c) { for (const n of chunks) c.enqueue(new Uint8Array(n)); c.close(); },
  });

  it('returns the whole body under the cap', async () => {
    const buf = await readCapped(new Response('{"ok":true}'), 1024);
    expect(buf.toString('utf8')).toBe('{"ok":true}');
  });

  it('stops reading once the body passes the cap', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { pulled += 1; c.enqueue(new Uint8Array(400)); },  // never ends on its own
    });
    await expect(readCapped(new Response(body), 1000)).rejects.toBeInstanceOf(BodyTooLarge);
    expect(pulled).toBeLessThan(10);
  });

  it('refuses a declared size over the cap without reading it', async () => {
    const r = new Response(streamOf([10]), { headers: { 'content-length': '5000000' } });
    await expect(readCapped(r, 1000)).rejects.toBeInstanceOf(BodyTooLarge);
  });

  it('accepts a body exactly at the cap', async () => {
    expect((await readCapped(new Response(streamOf([600, 400])), 1000)).length).toBe(1000);
  });
});
