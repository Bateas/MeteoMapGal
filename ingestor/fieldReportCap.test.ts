/**
 * Anonymous field reports are limited per address, so many addresses could still fill ONE spot with
 * made-up labels, and those labels are what we check the app against. Per spot there are two numbers
 * for all anonymous reports together: from 12 an hour the log says so and they are still stored;
 * at 60 they are refused (a ceiling against a flood, with its lock-out accepted: it takes ten
 * addresses to reach it). Refusing at 12 would let two addresses use up the hour and shut out the
 * people really at the water. The handler needs a database, so this test reads api.ts. The counting
 * itself is hitBucket, tested in requestGuards.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hitBucket } from './requestGuards.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = readFileSync(path.join(HERE, 'api.ts'), 'utf8').replace(/\r\n/g, '\n');
const start = API.indexOf('async function handleFieldReportPost(');
const HANDLER = API.slice(start, API.indexOf('\nasync function ', start + 10));
const at = (text: string) => HANDLER.indexOf(text);
/** The handler with every run of spaces and line breaks as one space: to look for a few lines in a row. */
const FLAT = HANDLER.replace(/\s+/g, ' ');

describe('anonymous field reports per spot: a warning at 12, a cap at 60', () => {
  it('the two numbers', () => {
    expect(API).toContain('const REPORT_ANON_SPOT_WARN_PER_HOUR = 12;');
    expect(API).toContain('const REPORT_ANON_SPOT_MAX_PER_HOUR = 60;');
  });

  it('refuses only at the cap, never at the warning', () => {
    expect(start).toBeGreaterThan(-1);
    expect(HANDLER).toContain('!hitBucket(reportAnonBySpot, r.spotId, now, REPORT_ANON_SPOT_MAX_PER_HOUR, 60 * 60_000)');
    expect(HANDLER).toContain("error: 'Too many reports for this spot'");
    // The warning number is only ever compared for equality, to write one line in the log.
    expect(HANDLER.split('REPORT_ANON_SPOT_WARN_PER_HOUR').length - 1).toBe(2);
    expect(HANDLER).toContain('?.count === REPORT_ANON_SPOT_WARN_PER_HOUR');
  });

  it('counts by spot, not by address, and never an observer with a personal code', () => {
    expect(HANDLER).toContain('if (!observer && !hitBucket(reportAnonBySpot, r.spotId,');
    expect(HANDLER.split('hitBucket(reportAnonBySpot').length - 1).toBe(1);
  });

  it('the place is taken before anything waits on the database again, once the observer is known', () => {
    // Checked first and counted after the INSERT, requests arriving together all passed the check
    // before any of them counted. So the count and the ten-minute mark are taken together, with no
    // wait between the check and the mark.
    const known = at('observer = o.rowCount ? r.observerCode : null;');
    const gapCheck = at('if (now - (reportLastBySpot.get(spotKey)');
    const tooSoon = at("error: 'Too soon for this spot'");
    const take = at('!hitBucket(reportAnonBySpot');
    const mark = at('reportLastBySpot.set(spotKey, now);');
    const write = at('INSERT INTO field_reports');
    expect(known).toBeGreaterThan(-1);
    expect(gapCheck).toBeGreaterThan(known);
    expect(tooSoon).toBeGreaterThan(gapCheck);
    expect(take).toBeGreaterThan(tooSoon);          // a report that came too soon does not use up the spot
    expect(mark).toBeGreaterThan(take);
    expect(write).toBeGreaterThan(mark);
    expect(HANDLER.slice(gapCheck, mark)).not.toContain('await');
  });

  it('a report that is not stored gives its place back', () => {
    expect(HANDLER).toContain('let giveBack = (): void => {};');
    expect(FLAT).toContain(
      'giveBack = (): void => { if (lastBefore === undefined) reportLastBySpot.delete(spotKey); else reportLastBySpot.set(spotKey, lastBefore); '
      + 'const used = reportAnonBySpot.get(r.spotId); if (!observer && used && used.count > 0) used.count--; };',
    );
    expect(FLAT).toContain("} catch (err) { giveBack(); log.error('Field report insert error:'");
  });

  it('the log says it once, when the twelfth goes in', () => {
    expect(FLAT).toContain('if (reportAnonBySpot.get(r.spotId)?.count === REPORT_ANON_SPOT_WARN_PER_HOUR) { log.warn(');
  });

  it('sixty in the hour go in, the next is refused, and the next hour starts clean', () => {
    const m = new Map<string, { count: number; resetAt: number }>();
    const hour = 60 * 60_000;
    for (let i = 0; i < 60; i++) expect(hitBucket(m, 'cesantes', i * 1000, 60, hour)).toBe(true);
    expect(hitBucket(m, 'cesantes', 61_000, 60, hour)).toBe(false);
    expect(hitBucket(m, 'castrelo', 61_000, 60, hour)).toBe(true);   // another spot is not affected
    expect(hitBucket(m, 'cesantes', hour + 1, 60, hour)).toBe(true);
    expect(m.get('cesantes')?.count).toBe(1);
  });
});
