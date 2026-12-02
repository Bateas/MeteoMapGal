/**
 * Request guards — pure, no I/O, so the API's abuse rules can be tested
 * without a socket. Three questions the handlers kept answering wrongly:
 *
 *   1. Who is the client? Not `X-Forwarded-For[0]`: the reverse proxy and
 *      Cloudflare both APPEND to that header, so its first element is
 *      whatever the client wrote. Every per-IP bucket in the API was
 *      therefore not a safe key. The tunnel puts the
 *      real address in `CF-Connecting-IP`, which nothing can forge from
 *      outside because Cloudflare overwrites it.
 *   2. How big may a number be? A `days` the client sets to 100000 is a
 *      full-table scan; every such parameter is bounded so no query
 *      can grow without limit.
 *   3. Where may we send a push? `https://` alone let anyone register any
 *      URL as a "browser"; only the push services browsers really use
 *      are accepted (see isAllowedPushEndpoint).
 */

import type { IncomingHttpHeaders } from 'node:http';

/** Header value as a single trimmed string, or null. */
function headerOf(headers: IncomingHttpHeaders, name: string): string | null {
  const v = headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  const t = s?.trim();
  return t ? t : null;
}

/**
 * The client address the rate limiters should key on.
 *
 * Order matters: `CF-Connecting-IP` is set by the tunnel and cannot be
 * supplied by the client; `X-Real-IP` is set by the proxy from the socket;
 * `X-Forwarded-For` is only trusted for its LAST element (the one the proxy
 * appended); the socket address is the dev-server fallback.
 */
export function clientIpOf(headers: IncomingHttpHeaders, socketAddress: string | undefined): string {
  const cf = headerOf(headers, 'cf-connecting-ip');
  if (cf) return cf;
  const real = headerOf(headers, 'x-real-ip');
  if (real) return real;
  const xff = headerOf(headers, 'x-forwarded-for');
  if (xff) {
    const parts = xff.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return socketAddress || 'unknown';
}

/**
 * The bucket key for an address. IPv6 is keyed by its /64: one connection is handed a whole
 * /64, so a per-address key would give it as many buckets as it likes (security audit
 * 28-oct, item 13). IPv4 and an IPv4-mapped IPv6 stay per address; so do the loopback and
 * anything that does not parse, which never reach production through the tunnel.
 * nginx groups the same way (`map $remote_addr $rate_limit_key` in nginx.conf).
 */
export function rateKeyOf(ip: string): string {
  const addr = ip.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!addr.includes(':')) return addr;
  const mapped = addr.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  if (addr.startsWith('::')) return addr;
  const halves = addr.split('::');
  if (halves.length > 2) return addr;
  const head = halves[0].split(':');
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  // An embedded IPv4 at the end takes two groups.
  const tailGroups = tail.reduce((n, g) => n + (g.includes('.') ? 2 : 1), 0);
  const groups = halves.length === 2
    ? [...head, ...Array<string>(Math.max(0, 8 - head.length - tailGroups)).fill('0'), ...tail]
    : head;
  const prefix = groups.slice(0, 4);
  if (prefix.length < 4 || prefix.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return addr;
  return `${prefix.map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** What the API's per-client limits key on: the client address, grouped by rateKeyOf. */
export function clientKeyOf(headers: IncomingHttpHeaders, socketAddress: string | undefined): string {
  return rateKeyOf(clientIpOf(headers, socketAddress));
}

/** Longest API path we accept: ours are under 100 characters; the query string does not count. */
export const MAX_API_PATH = 512;

/**
 * The path without its trailing slashes, in one pass. `/\/+$/` was quadratic on a run of slashes
 * followed by something else (each start position re-scans the run): 16,000 slashes took 76 ms
 * per request on the API's only thread (S-02 of the 26-nov-2026 audit). Callers also reject paths
 * over MAX_API_PATH before this.
 */
export function stripTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end--; // '/'
  return path.slice(0, end);
}

/** A spot id as `src/config/spots.ts` writes them: a short lowercase slug. */
export function isSpotIdShape(raw: string): boolean {
  return /^[a-z0-9-]{1,64}$/.test(raw);
}

/** Integer from a query param, clamped to [min, max]; `fallback` when absent or not a number. */
export function clampInt(raw: string | null | undefined, min: number, max: number, fallback: number): number {
  const n = raw == null || raw === '' ? NaN : Number.parseInt(raw, 10);
  const v = Number.isFinite(n) ? n : fallback;
  return Math.min(max, Math.max(min, v));
}

/**
 * Push services browsers actually use. Anything else is not a browser
 * subscription, whatever the payload says.
 *   Chrome / Edge-Chromium / Brave / Opera / Samsung  -> fcm.googleapis.com
 *   Firefox                                           -> updates.push.services.mozilla.com
 *   Legacy Edge (WNS)                                 -> *.notify.windows.com
 *   Safari (macOS 13+, iOS 16.4+)                     -> web.push.apple.com
 */
const PUSH_HOSTS_EXACT = new Set([
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
]);
const PUSH_HOST_SUFFIXES = ['.notify.windows.com', '.push.apple.com'];

/**
 * A subscription must opt into 1..20 curated spots. An empty list is never
 * selected by the dispatcher, so such a row is never contacted and never
 * pruned: it would only fill the store. The real client never sends one
 * (removing the last spot calls /push/unsubscribe).
 */
export function isValidPushSpotList(spotIds: unknown, valid: ReadonlySet<string>): spotIds is string[] {
  return Array.isArray(spotIds) && spotIds.length >= 1 && spotIds.length <= 20
    && spotIds.every((id: unknown) => typeof id === 'string' && valid.has(id));
}

/** The host as written: plain labels of letters, digits and hyphens, then the path, query or end. */
const RAW_PUSH_HOST = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?:[/?#]|$)/i;

/**
 * True only for an https URL on a known browser push service.
 *
 * The sender (web-push) reads the endpoint with Node's legacy `url.parse`, not with `new URL`,
 * and the two disagree on odd hosts: `url.parse` ends the host at `;`, quotes or braces that
 * WHATWG keeps, and stops at tabs and newlines that WHATWG silently drops. With
 * `https://other.example;.push.apple.com/x` this check saw an Apple host and the send went to
 * `other.example`. So the host is read from the raw text, must be plain ASCII labels, and must
 * be the host WHATWG sees as well: then both parsers name the same machine.
 */
export function isAllowedPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 1000) return false;
  if (/[^\x21-\x7e]/.test(endpoint)) return false; // spaces, control characters, non-ASCII
  const raw = RAW_PUSH_HOST.exec(endpoint);
  if (!raw) return false;
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  if (host !== raw[1].toLowerCase()) return false;
  if (PUSH_HOSTS_EXACT.has(host)) return true;
  return PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length);
}

/**
 * Keep a TTL cache bounded. The proxy caches used to prune only EXPIRED
 * entries once they grew past N, so a client that varied the query string
 * could park thousands of unexpired responses in memory inside one TTL.
 * Drops expired entries first, then the OLDEST until `max` remain (a Map
 * iterates in insertion order).
 */
export function pruneCache<K>(cache: Map<K, { ts: number }>, ttlMs: number, max: number, now = Date.now()): void {
  for (const [k, v] of cache) {
    if (now - v.ts > ttlMs) cache.delete(k);
  }
  if (cache.size <= max) return;
  for (const k of cache.keys()) {
    cache.delete(k);
    if (cache.size <= max) break;
  }
}

/**
 * Memoise an async producer for `ttlMs`, and share ONE in-flight call among
 * concurrent callers. This is the whole defence for the two public routes
 * that aggregate the readings hypertable: whatever the request rate, the
 * database sees at most one query per TTL.
 */
export function memoAsync<T>(ttlMs: number, produce: () => Promise<T>, clock: () => number = Date.now): () => Promise<T> {
  let value: T | undefined;
  let storedAt = -Infinity;
  let inflight: Promise<T> | null = null;
  return () => {
    if (value !== undefined && clock() - storedAt < ttlMs) return Promise.resolve(value);
    if (inflight) return inflight;
    inflight = produce()
      .then((v) => {
        value = v;
        storedAt = clock();
        return v;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
}

/**
 * One fixed-window rate-limit hit. Returns false when the key is over `max`
 * inside its window. A new window moves the key to the end of the Map, and
 * the oldest keys go once there are more than `cap`, so the Map cannot grow
 * with every client that ever posted (the storm and push buckets used to).
 */
export function hitBucket(
  buckets: Map<string, { count: number; resetAt: number }>,
  key: string,
  now: number,
  max: number,
  windowMs: number,
  cap = 5000,
): boolean {
  const b = buckets.get(key);
  if (b && now < b.resetAt) {
    if (b.count >= max) return false;
    b.count++;
    return true;
  }
  buckets.delete(key);
  buckets.set(key, { count: 1, resetAt: now + windowMs });
  trimOldest(buckets, cap);
  return true;
}

/**
 * Keeps a Map at most `cap` entries by dropping the oldest ones (a Map keeps insertion order).
 * Never clear(): wiping a limiter lets whoever fills it reset everybody's count.
 */
export function trimOldest<K, V>(map: Map<K, V>, cap: number): void {
  for (const k of map.keys()) {
    if (map.size <= cap) break;
    map.delete(k);
  }
}

/**
 * from/to of the historical routes: last 24 h by default; otherwise both must
 * be dates, to >= from, and the span at most `maxDays`. The strings go to SQL
 * unchanged (parameterised), so a valid request means exactly what it meant.
 */
export function parseTimeRange(
  fromParam: string | undefined,
  toParam: string | undefined,
  maxDays: number,
  now: number = Date.now(),
): { from: string; to: string } | { error: string } {
  const to = toParam || new Date(now).toISOString();
  const from = fromParam || new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const tf = Date.parse(from);
  const tt = Date.parse(to);
  if (!Number.isFinite(tf) || !Number.isFinite(tt)) return { error: 'Invalid from/to' };
  if (tt < tf) return { error: 'to must not be before from' };
  if (tt - tf > maxDays * 24 * 60 * 60 * 1000) return { error: `Range too wide (max ${maxDays} days)` };
  return { from, to };
}
