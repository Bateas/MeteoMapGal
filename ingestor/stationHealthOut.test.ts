import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
vi.mock('./db.js', () => ({ getPool: () => ({ query }) }));
vi.mock('./logger.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), ok: vi.fn(), error: vi.fn() } }));

import { dropOutSensors, madridDay } from './stationHealthOut';
import { healthKey } from '../src/services/stationHealth';

describe('madridDay', () => {
  it('00:30 local on the 30th is the 30th, though it is still the 29th in UTC', () => {
    expect(madridDay(Date.parse('2026-09-29T22:30:00Z'))).toBe('2026-09-30');
    expect(madridDay(Date.parse('2026-09-29T21:30:00Z'))).toBe('2026-09-29');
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

  it('only the rain gauge', () => {
    const [r] = dropOutSensors([{ ...row, precip: 0 }], new Set([healthKey('nt_96a80c', 'precipitation')]));
    expect(r).toEqual({ ...row, precip: null });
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
    query.mockRejectedValue(new Error('permission denied for table sensor_confidence'));
    const { outSensors } = await import('./stationHealthOut');
    expect((await outSensors()).size).toBe(0);
  });

  it('one query serves every reader of the next ten minutes', async () => {
    query.mockResolvedValue({ rows: [{ station_id: 'nt_x', variable: 'temperature' }, { station_id: 'nt_y', variable: 'precipitation' }] });
    const { outSensors } = await import('./stationHealthOut');
    const [a, b] = await Promise.all([outSensors(), outSensors()]);
    expect([...a]).toEqual(['nt_x|temperature', 'nt_y|precipitation']);
    expect(await outSensors()).toBe(b);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
