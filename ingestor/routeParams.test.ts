/**
 * ROUTE_PARAMS says which query parameters each GET route reads; a request with any other gets a
 * 400. If the table and the handlers drift apart, either a real parameter starts answering 400 or
 * a made-up one gets through again, and neither shows up until production. So this test reads
 * api.ts and compares the table with what every handler actually reads.
 *
 * Limits, on purpose: it knows the three ways our handlers read a parameter (`params.name`,
 * `const { name } = params` and `timeRangeOr400(params, …)`, which reads from and to). A handler
 * that reads them some other way fails here with "passes params to something this test does not
 * know", and the fix is to teach the test, not to skip it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROUTE_PARAMS, ACCEPTED_AND_IGNORED, RELAY_PARAMS, unknownParam, unknownRelayParam } from './routeParams.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = readFileSync(path.join(HERE, 'api.ts'), 'utf8').replace(/\r\n/g, '\n');

/** path → handler name, from the `routes` table of api.ts. */
function routeTable(): Map<string, string> {
  const start = API.indexOf('const routes: Record<string, RouteHandler> = {');
  expect(start).toBeGreaterThan(-1);
  const block = API.slice(start, API.indexOf('\n};', start));
  const out = new Map<string, string>();
  for (const m of block.matchAll(/^\s*'(\/api\/v1\/[^']+)':\s*(\w+),/gm)) out.set(m[1], m[2]);
  return out;
}

/** The source of one handler: from its declaration to the next top-level declaration. */
function handlerSource(name: string): string {
  const m = new RegExp(`^async function ${name}\\(`, 'm').exec(API);
  if (!m) throw new Error(`handler ${name} not found in api.ts`);
  const rest = API.slice(m.index + 1);
  const end = rest.search(/\n(?:async function |function |const |export |\/\/ ──|\/\*\*)/);
  return API.slice(m.index, m.index + 1 + (end < 0 ? rest.length : end));
}

/** The parameters a handler reads, or an error text when it uses them in a way we cannot follow. */
function paramsRead(src: string): { read: string[]; problem: string | null } {
  const arg = /\(\s*(_?\w+)\s*:/.exec(src)?.[1];
  if (!arg) return { read: [], problem: 'no first argument found' };
  const body = src.slice(src.indexOf('{', src.indexOf('Promise<void>')));
  const read = new Set<string>();
  let rest = body;
  for (const m of body.matchAll(new RegExp(`\\b${arg}\\.(\\w+)`, 'g'))) read.add(m[1]);
  rest = rest.replace(new RegExp(`\\b${arg}\\.\\w+`, 'g'), '');
  for (const m of body.matchAll(new RegExp(`\\{([^{}]*)\\}\\s*=\\s*${arg}\\b`, 'g'))) {
    for (const part of m[1].split(',')) {
      const key = part.split(':')[0].trim();
      if (key) read.add(key);
    }
  }
  rest = rest.replace(new RegExp(`\\{[^{}]*\\}\\s*=\\s*${arg}\\b`, 'g'), '');
  if (new RegExp(`timeRangeOr400\\(${arg}\\b`).test(body)) { read.add('from'); read.add('to'); }
  rest = rest.replace(new RegExp(`timeRangeOr400\\(${arg}\\b`, 'g'), '');
  const left = new RegExp(`\\b${arg}\\b`).test(rest);
  return { read: [...read].sort(), problem: left ? 'passes params to something this test does not know' : null };
}

describe('ROUTE_PARAMS matches what the handlers read', () => {
  const table = routeTable();

  it('finds the routes of api.ts', () => {
    expect(table.size).toBeGreaterThan(30);
  });

  it('lists every route and no route that does not exist', () => {
    expect(Object.keys(ROUTE_PARAMS).sort()).toEqual([...table.keys()].sort());
  });

  it('timeRangeOr400 still reads from and to', () => {
    expect(API).toMatch(/parseTimeRange\(params\.from, params\.to,/);
  });

  for (const [route, handler] of routeTable()) {
    it(`${route}: the table is exactly what ${handler} reads`, () => {
      const { read, problem } = paramsRead(handlerSource(handler));
      expect(problem).toBeNull();
      const listed = ROUTE_PARAMS[route];
      if (listed === null) {
        // Not checked at the door: only allowed for a handler that reads nothing.
        expect(read).toEqual([]);
        return;
      }
      expect(read).toEqual([...listed].sort());
    });
  }

  it('accepted-and-ignored names belong to a real route, are not read by it and have closed values', () => {
    for (const [route, names] of Object.entries(ACCEPTED_AND_IGNORED)) {
      const handler = table.get(route);
      expect(handler, route).toBeDefined();
      const { read } = paramsRead(handlerSource(handler!));
      for (const [name, values] of Object.entries(names)) {
        expect(read, `${route} reads ${name}: list it in ROUTE_PARAMS`).not.toContain(name);
        expect(values.length).toBeGreaterThan(0);
        expect(values.length).toBeLessThanOrEqual(4);
      }
    }
    // A closed list: growing it should be a decision, not a habit.
    expect(ACCEPTED_AND_IGNORED).toEqual({
      '/api/v1/readings/latest': { sector: ['rias', 'embalse'] },
      '/api/v1/stations/list': { sector: ['rias', 'embalse'] },
    });
  });

  it('the router asks before running the handler', () => {
    const ask = API.indexOf('unknownParam(pathname, url.searchParams)');
    const run = API.indexOf('await handler(params, res, origin)');
    expect(ask).toBeGreaterThan(-1);
    expect(run).toBeGreaterThan(ask);
  });

  it('the refusal goes out through error(), which is never cacheable', () => {
    // Some of these routes are cached in front ignoring the query string: a 400 that could be
    // stored there would be served to every visitor. error() always answers no-store
    // (httpHelpers.test.ts holds that), so the refusal must not be written any other way.
    const ask = API.indexOf('unknownParam(pathname, url.searchParams)');
    const branch = API.slice(ask, API.indexOf('const params = parseSearchParams(url);', ask));
    expect(branch).toContain("error(res, 'Unknown parameter', 400, origin);");
    expect(branch).not.toMatch(/\bjson\(|writeHead|setHeader/);
  });
});

/** A query as the router gives it: name and value pairs. */
const q = (s: string) => new URLSearchParams(s);

describe('unknownParam', () => {
  it('lets through a request with no parameters', () => {
    expect(unknownParam('/api/v1/readings/recent', q(''))).toBeNull();
  });

  it('names a made-up parameter on a route that reads none', () => {
    expect(unknownParam('/api/v1/readings/recent', q('loquesea=1'))).toBe('loquesea');
  });

  it('lets through the parameters a route reads, in any order', () => {
    expect(unknownParam('/api/v1/spots/scores', q('hours=2&spot_id=cesantes&days=1'))).toBeNull();
  });

  it('names the extra one next to real parameters', () => {
    expect(unknownParam('/api/v1/readings/latest', q('source=aemet&zz=1'))).toBe('zz');
    expect(unknownParam('/api/v1/lightning/recent', q('minutes=30&t=123'))).toBe('t');
  });

  it('accepts the sector our own watchers send, with its two values and only on those routes', () => {
    expect(unknownParam('/api/v1/readings/latest', q('sector=rias'))).toBeNull();
    expect(unknownParam('/api/v1/readings/latest', q('source=meteogalicia&sector=embalse'))).toBeNull();
    expect(unknownParam('/api/v1/stations/list', q('sector=rias'))).toBeNull();
    expect(unknownParam('/api/v1/readings/recent', q('sector=rias'))).toBe('sector');
    expect(unknownParam('/api/v1/spots/scores', q('sector=rias&hours=2'))).toBe('sector');
  });

  it('an ignored parameter with any other value is refused: it would be a way around the cache', () => {
    expect(unknownParam('/api/v1/readings/latest', q('sector=x1'))).toBe('sector');
    expect(unknownParam('/api/v1/readings/latest', q('sector='))).toBe('sector');
    expect(unknownParam('/api/v1/readings/latest', q('sector=rias&sector=x2'))).toBe('sector');
    expect(unknownParam('/api/v1/readings/latest', q('sector=RIAS'))).toBe('sector');
  });

  it('is exact about case', () => {
    expect(unknownParam('/api/v1/fires', q('Days=3'))).toBe('Days');
  });

  it('does not check the health route', () => {
    expect(unknownParam('/api/v1/health', q('t=1'))).toBeNull();
  });

  it('treats a route missing from the table as reading nothing', () => {
    expect(unknownParam('/api/v1/not-listed', q(''))).toBeNull();
    expect(unknownParam('/api/v1/not-listed', q('a=1'))).toBe('a');
  });

  it('is not fooled by names that exist on every object', () => {
    expect(unknownParam('/api/v1/readings/recent', q('constructor=1'))).toBe('constructor');
    expect(unknownParam('/api/v1/readings/latest', q('constructor=rias'))).toBe('constructor');
    expect(unknownParam('constructor', q('a=1'))).toBe('a');
  });
});

describe('health answers yes or no, and nothing about the archive', () => {
  const QUERIES = readFileSync(path.join(HERE, 'queries.ts'), 'utf8').replace(/\r\n/g, '\n');
  const start = QUERIES.indexOf('export async function queryHealth');
  const body = QUERIES.slice(start, QUERIES.indexOf('\n}\n', start));

  it('gives only status and db_connected', () => {
    expect(start).toBeGreaterThan(-1);
    for (const gone of ['total_readings', 'sources', 'time_range', 'FROM readings']) {
      expect(body).not.toContain(gone);
    }
    expect(body).toContain("status: 'ok', db_connected: true");
  });
});

describe('relays answered before the route table', () => {
  const PROXIES = readFileSync(path.join(HERE, 'proxyHandlers.ts'), 'utf8').replace(/\r\n/g, '\n');

  it('every checked relay is one api.ts really answers, matched the same way', () => {
    for (const r of RELAY_PARAMS) {
      const how = r.prefix ? `pathname.startsWith('${r.path}')` : `pathname === '${r.path}'`;
      expect(API, r.path).toContain(how);
    }
  });

  it('the only relays left unchecked are the two with a written reason', () => {
    const answered = [...API.matchAll(/if \(pathname(?:\.startsWith\(| === )'(\/api\/v1\/[^']+)'\)?\) \{\n\s+(?:const [^\n]+\n\s+)*await handle\w+Proxy\(/g)].map((m) => m[1]);
    expect(answered.length).toBeGreaterThanOrEqual(6);
    const checked = RELAY_PARAMS.map((r) => r.path);
    expect(answered.filter((p) => !checked.includes(p)).sort()).toEqual(['/api/v1/aemet-data/', '/api/v1/meteosix/']);
  });

  it('the refusal comes before any relay runs and goes out through error()', () => {
    const ask = API.indexOf('unknownRelayParam(pathname, url.searchParams)');
    const firstRelay = API.indexOf("if (pathname.startsWith('/api/v1/aemet/'))");
    expect(ask).toBeGreaterThan(-1);
    expect(firstRelay).toBeGreaterThan(ask);
    expect(API.slice(ask, firstRelay)).toContain("error(res, 'Unknown parameter', 400, origin);");
  });

  it('firms still reads days, and only days', () => {
    expect(API).toContain("handleFirmsProxy(url.searchParams.get('days'), res, origin)");
    expect(unknownRelayParam('/api/v1/firms', q('days=3'))).toBeNull();
    expect(unknownRelayParam('/api/v1/firms', q('days=3&x=1'))).toBe('x');
  });

  it('refuses a made-up parameter on the relays that read none', () => {
    expect(unknownRelayParam('/api/v1/metar', q(''))).toBeNull();
    expect(unknownRelayParam('/api/v1/metar', q('cb=1'))).toBe('cb');
    expect(unknownRelayParam('/api/v1/aemet/api/observacion/convencional/todas', q(''))).toBeNull();
    expect(unknownRelayParam('/api/v1/aemet/api/observacion/convencional/todas', q('cb=1'))).toBe('cb');
    expect(unknownRelayParam('/api/v1/obscosteiro/ultimo/recente/15009', q('cb=1'))).toBe('cb');
  });

  it('leaves alone what it does not check', () => {
    expect(unknownRelayParam('/api/v1/aemet-data/opendata/sh/abc', q('x=1'))).toBeNull();
    expect(unknownRelayParam('/api/v1/meteosix/getTidesInfo', q('x=1'))).toBeNull();
    expect(unknownRelayParam('/api/v1/metar/latest', q('x=1'))).toBeNull(); // a table route: unknownParam's job
    expect(unknownRelayParam('/api/v1/readings/recent', q('x=1'))).toBeNull();
    expect(unknownParam('/api/v1/metar/latest', q('x=1'))).toBe('x');
  });

  it('a good METAR answer may be kept in front; an error or a stale copy may not', () => {
    const start = PROXIES.indexOf('export async function handleMetarProxy');
    const body = PROXIES.slice(start);
    expect(start).toBeGreaterThan(-1);
    expect(PROXIES).toContain("export const METAR_EDGE_CACHE = 'public, max-age=60';");
    expect(body).toMatch(/'Cache-Control': METAR_EDGE_CACHE, 'X-Cache': 'HIT'/);
    expect(body).toMatch(/'Cache-Control': status === 200 \? METAR_EDGE_CACHE : 'no-store'/);
    expect(body).toMatch(/'Cache-Control': 'no-store', 'X-Cache': 'STALE'/);
  });
});
