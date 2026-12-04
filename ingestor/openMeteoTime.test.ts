import { describe, it, expect } from 'vitest';
import { parseOpenMeteoUtc } from './openMeteoTime';
import { parseSynopticPayload } from './synopticFetcher';
import { parseGridResponses } from './convectionGridFetcher';

describe('parseOpenMeteoUtc', () => {
  it('reads a label without offset as UTC, whatever the machine zone', () => {
    expect(parseOpenMeteoUtc('2026-12-04T10:00').toISOString()).toBe('2026-12-04T10:00:00.000Z');
    expect(parseOpenMeteoUtc('2026-07-04T10:00').toISOString()).toBe('2026-07-04T10:00:00.000Z');
  });

  it('leaves labels that already carry a zone alone', () => {
    expect(parseOpenMeteoUtc('2026-05-03T14:00:00Z').toISOString()).toBe('2026-05-03T14:00:00.000Z');
    expect(parseOpenMeteoUtc('2026-05-03T16:00+02:00').toISOString()).toBe('2026-05-03T14:00:00.000Z');
  });

  it('returns an invalid date for garbage, so callers can skip it', () => {
    expect(Number.isNaN(parseOpenMeteoUtc('invalid-date').getTime())).toBe(true);
  });
});

describe('Open-Meteo hours stored as the UTC instant they name', () => {
  it('upper air and convection (synoptic)', () => {
    const r = parseSynopticPayload({
      hourly: { time: ['2026-12-04T10:00'], cape: [120], temperature_850hPa: [3] },
    } as never, 'rias');
    expect(r.convection[0].time.toISOString()).toBe('2026-12-04T10:00:00.000Z');
    expect(r.upperAir[0].time.toISOString()).toBe('2026-12-04T10:00:00.000Z');
  });

  it('convection grid', () => {
    const rows = parseGridResponses([{
      cell: { i: 0, j: 0, lat: 42.2, lon: -8.7 },
      hourly: { time: ['2026-07-04T15:00'], cape: [800], lifted_index: [-3] },
    }] as never);
    expect(rows[0].time.toISOString()).toBe('2026-07-04T15:00:00.000Z');
  });
});
