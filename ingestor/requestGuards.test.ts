import { describe, it, expect } from 'vitest';
import { parse as legacyUrlParse } from 'node:url';
import { clientIpOf, clientKeyOf, rateKeyOf, clampInt, isSpotIdShape, hitBucket, trimOldest, isAllowedPushEndpoint, isValidPushSpotList, parseTimeRange, pruneCache, memoAsync, stripTrailingSlashes, MAX_API_PATH } from './requestGuards';

describe('clientIpOf — the bucket key must not be something the client wrote', () => {
  it('prefers the tunnel header, which the client cannot forge', () => {
    expect(clientIpOf({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '192.0.2.1, 203.0.113.9' }, '127.0.0.1'))
      .toBe('203.0.113.9');
  });

  it('ignores a spoofed first X-Forwarded-For hop and takes the one the proxy appended', () => {
    // A first hop the client wrote is never the key.
    expect(clientIpOf({ 'x-forwarded-for': '192.0.2.77, 198.51.100.4' }, '127.0.0.1')).toBe('198.51.100.4');
  });

  it('falls back to X-Real-IP before X-Forwarded-For', () => {
    expect(clientIpOf({ 'x-real-ip': '198.51.100.5', 'x-forwarded-for': '192.0.2.8' }, undefined)).toBe('198.51.100.5');
  });

  it('uses the socket on the dev server, where no proxy sets anything', () => {
    expect(clientIpOf({}, '::1')).toBe('::1');
    expect(clientIpOf({}, undefined)).toBe('unknown');
  });

  it('treats an empty header as absent', () => {
    expect(clientIpOf({ 'cf-connecting-ip': '  ' }, '192.0.2.1')).toBe('192.0.2.1');
  });
});

describe('clampInt', () => {
  it('bounds what the client asked for', () => {
    expect(clampInt('100000', 1, 30, 7)).toBe(30);
    expect(clampInt('-5', 1, 30, 7)).toBe(1);
    expect(clampInt('12', 1, 30, 7)).toBe(12);
  });

  it('uses the fallback for garbage or nothing', () => {
    expect(clampInt('abc', 1, 30, 7)).toBe(7);
    expect(clampInt(undefined, 1, 30, 7)).toBe(7);
    expect(clampInt('', 1, 30, 7)).toBe(7);
  });
});

describe('isValidPushSpotList — a subscription must opt into a curated spot', () => {
  const VALID = new Set(['cesantes', 'lourido']);
  it('accepts one or more curated ids', () => {
    expect(isValidPushSpotList(['cesantes'], VALID)).toBe(true);
    expect(isValidPushSpotList(['cesantes', 'lourido'], VALID)).toBe(true);
  });
  it('rejects an empty list: the dispatcher would never contact or prune that row', () => {
    expect(isValidPushSpotList([], VALID)).toBe(false);
  });
  it('rejects unknown ids, non-strings, non-arrays and more than 20 entries', () => {
    expect(isValidPushSpotList(['inventado'], VALID)).toBe(false);
    expect(isValidPushSpotList([1], VALID)).toBe(false);
    expect(isValidPushSpotList('cesantes', VALID)).toBe(false);
    expect(isValidPushSpotList(Array(21).fill('cesantes'), VALID)).toBe(false);
  });
});

describe('isAllowedPushEndpoint — only real browser push services', () => {
  it('accepts the four services browsers use', () => {
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc:def')).toBe(true);
    expect(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/xyz')).toBe(true);
    expect(isAllowedPushEndpoint('https://wns2-par02p.notify.windows.com/w/?token=abc')).toBe(true);
    expect(isAllowedPushEndpoint('https://web.push.apple.com/QWERTY')).toBe(true);
  });

  it('rejects an arbitrary https host — only the known push services', () => {
    expect(isAllowedPushEndpoint('https://evil.example.com/collect')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com.evil.example/x')).toBe(false);
  });

  it('rejects plain http, credentials in the URL, and a bare suffix', () => {
    expect(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://user:pw@fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://notify.windows.com/x')).toBe(false);
  });

  it('rejects non-strings, junk and oversize', () => {
    expect(isAllowedPushEndpoint(42)).toBe(false);
    expect(isAllowedPushEndpoint('not a url')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com/' + 'a'.repeat(1000))).toBe(false);
  });

  // The sender (web-push) reads the endpoint with the legacy url.parse, which ends the host at
  // characters the WHATWG parser keeps, and keeps going past tabs and newlines WHATWG drops.
  const ODD_HOST_CHARS = [';', "'", '"', '`', '{', '}', '\t', '\n', '\r', ' '];

  it('rejects a host the sender would read as another host', () => {
    for (const c of ODD_HOST_CHARS) {
      expect(isAllowedPushEndpoint(`https://other.example${c}.push.apple.com/x`)).toBe(false);
      expect(isAllowedPushEndpoint(`https://other.example${c}.notify.windows.com/w/?token=a`)).toBe(false);
    }
  });

  it('rejects a port, surrounding spaces and empty labels', () => {
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com:8443/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint(' https://fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc ')).toBe(false);
    expect(isAllowedPushEndpoint('https://..push.apple.com/x')).toBe(false);
  });

  it('whatever it accepts, the check and the sender see the same host', () => {
    const candidates = [
      'https://fcm.googleapis.com/fcm/send/abc:def',
      'https://updates.push.services.mozilla.com/wpush/v2/xyz',
      'https://wns2-par02p.notify.windows.com/w/?token=abc%2Bdef',
      'https://web.push.apple.com/QWERTY',
      ...ODD_HOST_CHARS.map((c) => `https://other.example${c}.push.apple.com/x`),
      'https://other.example\\.push.apple.com/x',
      'https://other.example%2f.push.apple.com/x',
    ];
    let accepted = 0;
    for (const e of candidates) {
      if (!isAllowedPushEndpoint(e)) continue;
      accepted++;
      expect(legacyUrlParse(e).hostname).toBe(new URL(e).hostname);
    }
    expect(accepted).toBe(4);
  });
});

describe('pruneCache — expired first, then a hard cap', () => {
  it('drops expired entries even when under the cap', () => {
    const c = new Map([['old', { ts: 0 }], ['new', { ts: 900 }]]);
    pruneCache(c, 500, 10, 1000);
    expect([...c.keys()]).toEqual(['new']);
  });

  it('never keeps more than max, evicting the oldest inserted', () => {
    // The bypass: thousands of distinct unexpired keys inside one TTL.
    const c = new Map<string, { ts: number }>();
    for (let i = 0; i < 500; i++) c.set(`k${i}`, { ts: 1000 });
    pruneCache(c, 60_000, 100, 1000);
    expect(c.size).toBe(100);
    expect(c.has('k0')).toBe(false);
    expect(c.has('k499')).toBe(true);
  });
});

describe('memoAsync — at most one query per TTL, whatever the request rate', () => {
  it('shares a single in-flight call among concurrent callers', async () => {
    let calls = 0;
    const t = 0;
    const get = memoAsync(60_000, async () => { calls++; return calls; }, () => t);
    const results = await Promise.all([get(), get(), get()]);
    expect(results).toEqual([1, 1, 1]);
    expect(calls).toBe(1);
  });

  it('serves the stored value inside the TTL and refreshes after it', async () => {
    let calls = 0;
    let t = 0;
    const get = memoAsync(1000, async () => { calls++; return calls; }, () => t);
    expect(await get()).toBe(1);
    t = 999;
    expect(await get()).toBe(1);
    t = 1001;
    expect(await get()).toBe(2);
    expect(calls).toBe(2);
  });

  it('does not cache a failure, so the next caller retries', async () => {
    let calls = 0;
    const get = memoAsync(1000, async () => { calls++; if (calls === 1) throw new Error('db down'); return 'ok'; }, () => 0);
    await expect(get()).rejects.toThrow('db down');
    expect(await get()).toBe('ok');
  });
});

describe('hitBucket — a fixed window per key that cannot grow without bound', () => {
  it('counts up to max inside the window, then refuses until it resets', () => {
    const m = new Map<string, { count: number; resetAt: number }>();
    expect(hitBucket(m, 'a', 0, 2, 1000)).toBe(true);
    expect(hitBucket(m, 'a', 10, 2, 1000)).toBe(true);
    expect(hitBucket(m, 'a', 20, 2, 1000)).toBe(false);
    expect(hitBucket(m, 'a', 1001, 2, 1000)).toBe(true);
  });
  it('keeps at most cap keys, dropping the oldest windows first', () => {
    const m = new Map<string, { count: number; resetAt: number }>();
    for (let i = 0; i < 10; i++) hitBucket(m, 'k' + i, i, 5, 1000, 4);
    expect(m.size).toBe(4);
    expect([...m.keys()]).toEqual(['k6', 'k7', 'k8', 'k9']);
  });
});

describe('parseTimeRange — bounded from/to for the historical routes', () => {
  const NOW = Date.parse('2026-10-28T12:00:00Z');
  it('defaults to the last 24 h', () => {
    expect(parseTimeRange(undefined, undefined, 365, NOW)).toEqual({ from: '2026-10-27T12:00:00.000Z', to: '2026-10-28T12:00:00.000Z' });
  });
  it('passes a valid range through unchanged', () => {
    expect(parseTimeRange('2026-10-01', '2026-10-28T10:00:00Z', 365, NOW)).toEqual({ from: '2026-10-01', to: '2026-10-28T10:00:00Z' });
  });
  it('rejects garbage, a reversed range and a span wider than the cap', () => {
    expect(parseTimeRange('ayer', undefined, 365, NOW)).toHaveProperty('error');
    expect(parseTimeRange('2026-10-28', '2026-10-01', 365, NOW)).toHaveProperty('error');
    expect(parseTimeRange('1970-01-01', undefined, 365, NOW)).toHaveProperty('error');
  });
});

describe('rateKeyOf — an IPv6 /64 is one client, here and in nginx', () => {
  it('puts every address of a /64 in one bucket, however it is written', () => {
    const k = rateKeyOf('2001:db8:1:2:aaaa::1');
    expect(k).toBe('2001:db8:1:2::/64');
    expect(rateKeyOf('2001:db8:1:2:bbbb:cccc:dddd:eeee')).toBe(k);
    expect(rateKeyOf('2001:DB8:0001:0002::ffff')).toBe(k);
    // A /64 with zeros in its 3rd and 4th groups comes written short.
    const z = rateKeyOf('2001:db8::1');
    expect(z).toBe('2001:db8:0:0::/64');
    expect(rateKeyOf('2001:db8:0:0:1:2:3:4')).toBe(z);
    expect(rateKeyOf('2001:db8::1:2:3:4')).toBe(z);
    expect(rateKeyOf('2001:db8:0:5::1')).not.toBe(z);
  });

  it('leaves IPv4, IPv4-mapped, loopback and junk per address', () => {
    expect(rateKeyOf('203.0.113.9')).toBe('203.0.113.9');
    expect(rateKeyOf('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(rateKeyOf('::1')).toBe('::1');
    expect(rateKeyOf('unknown')).toBe('unknown');
    expect(rateKeyOf('1:2::3::4')).toBe('1:2::3::4');
  });

  it('the API keys on it', () => {
    expect(clientKeyOf({ 'cf-connecting-ip': '2001:db8:1:2:aaaa::1' }, undefined)).toBe('2001:db8:1:2::/64');
    expect(clientKeyOf({ 'cf-connecting-ip': '203.0.113.9' }, undefined)).toBe('203.0.113.9');
  });

  it('nginx groups the same addresses together and never gives an empty key', async () => {
    const [fsModule, pathModule, urlModule] = ['node:fs', 'node:path', 'node:url'];
    const { readFileSync } = await import(fsModule);
    const path = await import(pathModule);
    const { fileURLToPath } = await import(urlModule);
    const conf: string = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'nginx.conf'), 'utf8');
    const map = conf.match(/map \$remote_addr \$rate_limit_key \{([\s\S]*?)\n\}/);
    expect(map).not.toBeNull();
    const rules = [...map![1].matchAll(/"~(\^[^"]+)" \$(\w+);/g)].map((m) => ({ re: new RegExp(m[1]), name: m[2] }));
    expect(rules).toHaveLength(2);
    const nginxKey = (addr: string) => {
      for (const r of rules) { const m = addr.match(r.re); if (m) return m.groups![r.name]; }
      return `bin:${addr}`;
    };
    // nginx writes $remote_addr short (RFC 5952), as these are.
    const sameSlash64 = ['2001:db8:1:2:aaaa::1', '2001:db8:1:2:bbbb:cccc:dddd:eeee'];
    expect(new Set(sameSlash64.map(nginxKey)).size).toBe(1);
    const zeros = ['2001:db8::1', '2001:db8::1:2:3:4', '2001:db8::abcd'];
    expect(new Set(zeros.map(nginxKey)).size).toBe(1);
    for (const a of [...sameSlash64, ...zeros, '2001:db8:0:5::1', '2a02:9130:abcd:1200::7']) {
      expect(nginxKey(a), a).not.toBe('');
    }
    expect(nginxKey('203.0.113.9')).toBe('bin:203.0.113.9');
  });
});

describe('isSpotIdShape: only spot slugs reach the spot scores query', () => {
  it('takes every spot of the map and refuses junk', async () => {
    const { ALL_SPOTS } = await import('../src/config/spots');
    expect(ALL_SPOTS.every((s) => isSpotIdShape(s.id))).toBe(true);
    for (const bad of ['', 'Castrelo', "x' OR 1=1", 'a'.repeat(65), 'castrelo/../x', 'castrelo%20']) expect(isSpotIdShape(bad)).toBe(false);
  });
});

describe('stripTrailingSlashes — S-02: a run of slashes must not stall the API', () => {
  it('strips only the trailing slashes, as the old trailing-slash regex did', () => {
    expect(stripTrailingSlashes('/api/v1/health/')).toBe('/api/v1/health');
    expect(stripTrailingSlashes('/api/v1/health///')).toBe('/api/v1/health');
    expect(stripTrailingSlashes('/api/v1/health')).toBe('/api/v1/health');
    expect(stripTrailingSlashes('//a//b')).toBe('//a//b');
    expect(stripTrailingSlashes('/')).toBe('');
    expect(stripTrailingSlashes('')).toBe('');
  });

  it('is linear: 200,000 slashes then a letter, and 200,000 trailing slashes, in a few ms', () => {
    const t0 = performance.now();
    expect(stripTrailingSlashes('/'.repeat(200_000) + 'x')).toHaveLength(200_001);
    expect(stripTrailingSlashes('/a' + '/'.repeat(200_000))).toBe('/a');
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it('every API path we serve fits under the length cap', () => {
    for (const p of ['/api/v1/aemet/api/observacion/convencional/todas', '/api/v1/meteosix/getNumericForecastInfo', '/api/v1/lightning/recent']) {
      expect(p.length).toBeLessThan(MAX_API_PATH);
    }
  });
});

describe('trimOldest — a limiter is bounded by dropping the oldest, never by wiping it (WB-02)', () => {
  it('drops only the oldest entries down to the cap', () => {
    const m = new Map<string, number>();
    for (let i = 0; i < 7; i++) m.set(`k${i}`, i);
    trimOldest(m, 5);
    expect([...m.keys()]).toEqual(['k2', 'k3', 'k4', 'k5', 'k6']);
  });

  it('a flood of new addresses does not reset the count of one that is already limited', () => {
    const m = new Map<string, { count: number; resetAt: number }>();
    expect(hitBucket(m, 'busy', 0, 1, 60_000, 3)).toBe(true);
    expect(hitBucket(m, 'busy', 1, 1, 60_000, 3)).toBe(false);
    hitBucket(m, 'x1', 2, 1, 60_000, 3);
    hitBucket(m, 'x2', 3, 1, 60_000, 3);
    expect(m.size).toBe(3);
    expect(hitBucket(m, 'busy', 4, 1, 60_000, 3)).toBe(false);   // still limited: nothing was wiped
    hitBucket(m, 'x3', 5, 1, 60_000, 3);                          // now 'busy' is the oldest and goes
    expect(m.has('busy')).toBe(false);
    expect(m.size).toBe(3);
  });
});
