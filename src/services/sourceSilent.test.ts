/**
 * When a network counts as missing. 1-jan-2027: AEMET had given nothing for a day and a half and MeteoGalicia's
 * readings were 40 to 90 min old, and the app said both were fine because our own server answered.
 */
import { describe, it, expect } from 'vitest';
import { dataTimeOf, sourceSilent, SILENT_AFTER_MIN } from './sourceNotice';
import type { NormalizedReading } from '../types/station';
import type { SourceStatus, WeatherSource } from '../store/weatherStore';

const NOW = Date.UTC(2027, 0, 1, 21, 0);
const ago = (min: number) => new Date(NOW - min * 60_000);
const readings = (...agesMin: number[]) => agesMin.map((m, i) => ({ stationId: `mg_${i}`, timestamp: ago(m) }) as NormalizedReading);
const status = (over: Partial<SourceStatus>): SourceStatus => ({ lastSuccess: null, lastError: null, errorMessage: null, readingCount: 0, ...over });
const answeredWith = (...agesMin: number[]) => status({ lastSuccess: ago(0), readingCount: agesMin.length, dataTime: dataTimeOf(readings(...agesMin)) });

describe('how recent the data of a network is', () => {
  it('no reading: nothing to date', () => {
    expect(dataTimeOf([])).toBeNull();
  });

  it('one station: its own', () => {
    expect(dataTimeOf(readings(7))).toEqual(ago(7));
  });

  it('a quarter of the stations decide, in whatever order they come', () => {
    expect(dataTimeOf(readings(80, 10, 80, 12, 80, 80, 80, 80))).toEqual(ago(12));
  });

  it('two stations alive out of 150 do not make the network alive', () => {
    const mg = readings(5, 5, ...Array.from({ length: 148 }, () => 70));
    expect(dataTimeOf(mg)).toEqual(ago(70));
  });

  it('a clock in the future does not either', () => {
    expect(dataTimeOf(readings(-600, 90, 90, 90, 90, 90, 90, 90))).toEqual(ago(90));
  });

  it('does not reorder what it was given', () => {
    const r = readings(30, 10, 20);
    dataTimeOf(r);
    expect(r.map((x) => x.stationId)).toEqual(['mg_0', 'mg_1', 'mg_2']);
  });
});

describe('a network that gives no data', () => {
  it('not asked yet: cannot tell', () => {
    expect(sourceSilent('aemet', undefined, NOW)).toBe(false);
    expect(sourceSilent('aemet', status({}), NOW)).toBe(false);
  });

  it('our server answers with no station of it: missing', () => {
    expect(sourceSilent('aemet', answeredWith(), NOW)).toBe(true);
  });

  it('an answer nobody dated: cannot tell', () => {
    expect(sourceSilent('aemet', status({ lastSuccess: ago(0), readingCount: 9 }), NOW)).toBe(false);
  });

  it('AEMET an hour and a half late is AEMET on a normal day', () => {
    expect(sourceSilent('aemet', answeredWith(90, 90, 90), NOW)).toBe(false);
    expect(sourceSilent('aemet', answeredWith(151, 151, 151), NOW)).toBe(true);
  });

  it('MeteoGalicia at 20 min is fine, at 50 it is missing', () => {
    expect(sourceSilent('meteogalicia', answeredWith(20, 20, 20, 20), NOW)).toBe(false);
    expect(sourceSilent('meteogalicia', answeredWith(50, 50, 50, 50), NOW)).toBe(true);
  });

  it.each(Object.entries(SILENT_AFTER_MIN) as [WeatherSource, number][])('%s: at its limit it still counts, a minute later it does not', (source, limit) => {
    expect(sourceSilent(source, answeredWith(limit), NOW)).toBe(false);
    expect(sourceSilent(source, answeredWith(limit + 1), NOW)).toBe(true);
  });

  it('failed a moment after a good answer: a hiccup; failed for a while: missing', () => {
    expect(sourceSilent('meteogalicia', status({ lastSuccess: ago(5), lastError: ago(0) }), NOW)).toBe(false);
    expect(sourceSilent('meteogalicia', status({ lastSuccess: ago(15), lastError: ago(0) }), NOW)).toBe(true);
  });

  it('never a good answer and an error: missing', () => {
    expect(sourceSilent('aemet', status({ lastError: ago(0) }), NOW)).toBe(true);
  });

  it('an old error before the last answer does not count against it', () => {
    expect(sourceSilent('aemet', { ...answeredWith(40, 40), lastError: ago(120) }, NOW)).toBe(false);
  });
});
