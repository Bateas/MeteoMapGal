import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
vi.mock('./db.js', () => ({ getPool: () => ({ query }) }));
vi.mock('./logger.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), ok: vi.fn(), error: vi.fn() } }));

import { dropOutSensors, madridDay, outNow } from './stationHealthOut';
import { healthKey, type HealthStrike } from '../src/services/stationHealth';

const of = (stationId: string, variable: HealthStrike['variable'], rule: string, days: string[]): HealthStrike[] =>
  days.map((day) => ({ day, stationId, variable, rule }));

describe('madridDay', () => {
  it('00:30 local on the 30th is the 30th, though it is still the 29th in UTC', () => {
    expect(madridDay(Date.parse('2026-09-29T22:30:00Z'))).toBe('2026-09-30');
    expect(madridDay(Date.parse('2026-09-29T21:30:00Z'))).toBe('2026-09-29');
  });
});

describe('outNow — real cases of December 2026', () => {
  const strikes = [
    ...of('nt_96a80c', 'temperature', 'calor de noche', ['2026-12-14', '2026-12-26', '2026-12-29']),
    ...of('nt_96a80c', 'humidity', 'calor de noche', ['2026-12-14', '2026-12-26', '2026-12-29']),
    ...of('nt_bd0754', 'temperature', 'calor de noche', ['2026-12-13', '2026-12-14', '2026-12-15']),
    ...of('aemet_1696O', 'temperature', 'cambio brusco', ['2026-12-11', '2026-12-12', '2026-12-20']),
    ...of('mg_10133', 'humidity', 'congelado', ['2026-12-20', '2026-12-26', '2026-12-27']),
    ...of('nt_3f51ba', 'pressure', 'presion desfasada', ['2026-12-27', '2026-12-28', '2026-12-29']),
  ];

  it('a module against the house is out; two clean weeks, a sudden change, cloud and pressure are not', () => {
    expect([...outNow(strikes, '2026-12-30')].sort()).toEqual(['nt_96a80c|humidity', 'nt_96a80c|temperature']);
  });
});

describe('dropOutSensors', () => {
  const row = { station_id: 'nt_96a80c', time: 't', temperature: 13.1, humidity: 82, dew_point: 10.1, wind_speed: 2, pressure: 1022 };

  it('the thermometer goes with its dew point; the rest of the station still counts', () => {
    const [r] = dropOutSensors([row], new Set([healthKey('nt_96a80c', 'temperature')]));
    expect(r).toEqual({ ...row, temperature: null, dew_point: null });
    expect(row.temperature).toBe(13.1); // the original is untouched
  });

  it('only the humidity', () => {
    const [r] = dropOutSensors([row], new Set([healthKey('nt_96a80c', 'humidity')]));
    expect(r).toEqual({ ...row, humidity: null, dew_point: null });
  });

  it('adds no column the query did not ask for', () => {
    const [r] = dropOutSensors([{ station_id: 'nt_96a80c', temperature: 13, dew_point: 10 }], new Set([healthKey('nt_96a80c', 'humidity')]));
    expect(r).toEqual({ station_id: 'nt_96a80c', temperature: 13, dew_point: null });
  });

  it('another station, or nobody out: the same rows', () => {
    const rows = [row];
    expect(dropOutSensors(rows, new Set())).toBe(rows);
    expect(dropOutSensors(rows, new Set([healthKey('mg_14001', 'temperature')]))[0]).toBe(row);
  });
});

describe('outSensors — never stops a reading', () => {
  beforeEach(() => { vi.resetModules(); query.mockReset(); });

  it('with no permission or no table everything counts', async () => {
    query.mockRejectedValue(new Error('permission denied for table station_health_strikes'));
    const { outSensors } = await import('./stationHealthOut');
    expect((await outSensors()).size).toBe(0);
  });

  it('one query serves every reader of the next ten minutes', async () => {
    const today = Date.now();
    const d = (k: number) => new Date(today - k * 86_400_000).toISOString().slice(0, 10);
    query.mockResolvedValue({ rows: [2, 3, 4].map((k) => ({ d: d(k), station_id: 'nt_x', variable: 'temperature', rule: 'dentro de casa' })) });
    const { outSensors } = await import('./stationHealthOut');
    const [a, b] = await Promise.all([outSensors(), outSensors()]);
    expect([...a]).toEqual(['nt_x|temperature']);
    expect(await outSensors()).toBe(b);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
