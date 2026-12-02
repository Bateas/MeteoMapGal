/**
 * The «Opina» survey handler, as fixed by the security review of 2-dec. It needs a database, so this
 * test reads api.ts (same approach as fieldReportCap.test.ts). What it holds in place:
 * - junk cannot use up the hour for everybody: the global limit is spent after the parse and the honeypot;
 * - the time is stored to the hour, never the instant (it could be matched against the access log);
 * - the answer is never cacheable, and the address limit allows a shared Wi-Fi (school, club).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = readFileSync(path.join(HERE, 'api.ts'), 'utf8').replace(/\r\n/g, '\n');
const SCHEMA = readFileSync(path.join(HERE, 'schema.sql'), 'utf8').replace(/\r\n/g, '\n');
const start = API.indexOf('async function handleOpinaPost(');
const HANDLER = API.slice(start, API.indexOf('\n}\n', start));
const at = (text: string) => HANDLER.indexOf(text);

describe('Opina handler', () => {
  it('exists and is routed', () => {
    expect(start).toBeGreaterThan(-1);
    expect(API).toContain("url.pathname === '/api/v1/opina'");
  });

  it('checks the origin first, then the address, then the body, and spends the global limit last', () => {
    const origin = at('ALLOWED_ORIGINS.has(origin)');
    const address = at('hitBucket(opinaByAddress');
    const honeypot = at('.website');
    const parse = at('parseOpinaAnswer(body)');
    const global = at("hitBucket(opinaAll, 'all'");
    const insert = at('INSERT INTO opina_answers');
    for (const i of [origin, address, honeypot, parse, global, insert]) expect(i).toBeGreaterThan(-1);
    expect(origin).toBeLessThan(address);
    expect(address).toBeLessThan(honeypot);
    expect(honeypot).toBeLessThan(parse);
    expect(parse).toBeLessThan(global);
    expect(global).toBeLessThan(insert);
  });

  it('stores the hour, not the instant, in the insert and in the table default', () => {
    expect(HANDLER).toContain("date_trunc('hour', NOW())");
    expect(SCHEMA).toContain("time         TIMESTAMPTZ NOT NULL DEFAULT date_trunc('hour', NOW())");
  });

  it('never writes the address or a header into the table or the log', () => {
    const from = at('INSERT INTO opina_answers');
    const insertSql = HANDLER.slice(from, HANDLER.indexOf("json(res, { ok: true }, 201", from));
    expect(insertSql.length).toBeGreaterThan(0);
    expect(insertSql).not.toMatch(/\bip\b|headers/);
    for (const line of HANDLER.split('\n').filter((l) => /log\.(info|warn|error)/.test(l))) {
      expect(line).not.toMatch(/\bip\b|headers|contact|comment/);
    }
  });

  it('the answers column is built field by field from the parsed answer, never from the body', () => {
    const from = at('const answers = {');
    const block = HANDLER.slice(from, HANDLER.indexOf('};', from));
    expect(from).toBeGreaterThan(-1);
    expect(block).not.toMatch(/body|\.\.\.a\b|\.\.\.parsed/);
    // Every field takes its value from the parsed answer `a`
    expect(block).not.toMatch(/\b\w+: (?!a\.)/);
  });

  it('answers are not cacheable and the limits are the reviewed ones', () => {
    expect(HANDLER).toContain("json(res, { ok: true }, 201, origin, 'no-store')");
    expect(API).toContain('const OPINA_MAX_PER_ADDRESS_DAY = 10;');
    expect(API).toContain('const OPINA_MAX_PER_HOUR = 120;');
  });

  it('the API user can only insert; Grafana reads only the closed-list columns', () => {
    expect(SCHEMA).toContain('GRANT INSERT ON opina_answers TO meteomap_api;');
    expect(SCHEMA).not.toMatch(/GRANT [A-Z, ]*SELECT[A-Z, ]* ON opina_answers/);   // no whole-table read
    const grants = SCHEMA.split('\n').filter((l) => /GRANT .*opina_answers/.test(l));
    const grafana = grants.filter((l) => l.includes('grafana_ro'));
    expect(grafana).toEqual(['    GRANT SELECT (time, version, profile, channel, answers) ON opina_answers TO grafana_ro;']);
    for (const l of grants) expect(l).not.toMatch(/comment|contact/);
  });
});
