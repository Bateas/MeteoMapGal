import { describe, it, expect, vi, beforeEach } from 'vitest';

const { query, clientQuery, release } = vi.hoisted(() => ({ query: vi.fn(), clientQuery: vi.fn(), release: vi.fn() }));
vi.mock('./db.js', () => ({
  getPool: () => ({ query, connect: async () => ({ query: clientQuery, release }) }),
  stationAltitudeSql: async () => 's.altitude',
}));

import { daysToJudge, loadStationHealth, outSummary, shadowSummary, HEALTH_SLOT } from './stationHealthJob';
import type { ConfidenceMark } from './sensorConfidence';
import type { HealthStrike } from '../src/services/stationHealth';

describe('stationHealthJob — the pure parts', () => {
  it('daysToJudge: the 30 days before today, oldest first, never today, skipping the done ones', () => {
    const days = daysToJudge(new Set(['2026-09-28']), '2026-09-30');
    expect(days).toHaveLength(29);
    expect(days[0]).toBe('2026-08-31');
    expect(days[days.length - 1]).toBe('2026-09-29');
    expect(days).not.toContain('2026-09-28');
    expect(days).not.toContain('2026-09-30');
  });

  it('runs in the small hours, before the calibration', () => {
    expect(HEALTH_SLOT[0]).toBeGreaterThanOrEqual(0);
    expect(HEALTH_SLOT[1]).toBeLessThanOrEqual(3);
  });

  it('outSummary names every sensor that does not count and why', () => {
    expect(outSummary([])).toBe('[Salud] no cuentan: 0 sensores de 0 estaciones');
    const m = (stationId: string, variable: ConfidenceMark['variable'], reason: string): ConfidenceMark => ({ day: '2026-12-30', stationId, variable, level: 1, reason });
    expect(outSummary([m('nt_x', 'temperature', 'dentro de casa'), m('nt_x', 'humidity', 'dentro de casa'), m('nt_y', 'precipitation', '0 mm en 9 dias de lluvia')]))
      .toBe('[Salud] no cuentan: 3 sensores de 2 estaciones — nt_x temperature (dentro de casa); nt_x humidity (dentro de casa); nt_y precipitation (0 mm en 9 dias de lluvia)');
  });

  it('shadowSummary only speaks of the rules that do not act', () => {
    const of = (stationId: string, variable: HealthStrike['variable'], rule: string): HealthStrike[] =>
      ['2026-12-10', '2026-12-15', '2026-12-20'].map((day) => ({ day, stationId, variable, rule }));
    const line = shadowSummary([...of('nt_96a80c', 'temperature', 'calor de noche'), ...of('nt_3f51ba', 'pressure', 'presion desfasada')], '2026-12-30');
    expect(line).toBe('[Salud] en sombra (solo se apunta): 1 variables de 1 estaciones — nt_3f51ba pressure (3 d: presion desfasada)');
    expect(shadowSummary([], '2026-12-30')).toContain('0 variables');
  });
});

describe('loadStationHealth — the marks are rewritten whole or not at all', () => {
  const NOW = Date.parse('2026-12-30T11:00:00Z');
  const strikes = ['2026-12-20', '2026-12-22', '2026-12-28'].map((d) => ({ d, station_id: 'nt_x', variable: 'temperature', rule: 'dentro de casa' }));
  beforeEach(() => {
    clientQuery.mockReset().mockResolvedValue({ rows: [] });
    release.mockReset();
    query.mockReset().mockImplementation(async (sql: string) => ({ rows: /station_health_strikes/.test(sql) ? strikes : [] }));
  });

  it('deletes the window and writes it again in one transaction', async () => {
    await loadStationHealth(NOW);
    const sql = clientQuery.mock.calls.map((x) => String(x[0]).trim().split(/\s+/).slice(0, 2).join(' '));
    expect(sql).toEqual(['BEGIN', 'DELETE FROM', 'INSERT INTO', 'COMMIT']);
    expect(clientQuery.mock.calls[1][1]).toEqual(['2026-09-01']);
    const params = clientQuery.mock.calls[2][1] as unknown[];
    expect(params.slice(0, 5)).toEqual(['2026-12-20', 'nt_x', 'temperature', 1, 'dentro de casa']);
    expect(params.at(-5)).toBe('2026-12-30');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('a failure half way leaves the old list and never throws', async () => {
    clientQuery.mockImplementation(async (sql: string) => { if (/INSERT/.test(sql)) throw new Error('disk full'); return { rows: [] }; });
    await expect(loadStationHealth(NOW)).resolves.toBeUndefined();
    expect(clientQuery.mock.calls.map((x) => x[0])).toContain('ROLLBACK');
    expect(clientQuery.mock.calls.map((x) => x[0])).not.toContain('COMMIT');
    expect(release).toHaveBeenCalledTimes(1);
  });
});
