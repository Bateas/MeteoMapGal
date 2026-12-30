import { describe, it, expect } from 'vitest';
import { daysToJudge, healthSummary, judgeBoth, HEALTH_SLOT } from './stationHealthJob';
import type { HealthStrike, HealthVerdict } from '../src/services/stationHealth';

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

  it('healthSummary names what is out, and says when it is only written down', () => {
    const v = (stationId: string, out: boolean): HealthVerdict => ({
      stationId, variable: 'temperature', strikeDays: out ? 3 : 1, firstDay: '2026-09-10', lastDay: '2026-09-29', rules: ['picos'], out,
    });
    expect(healthSummary([], true)).toBe('[Salud] en sombra (solo se apunta): 0 variables de 0 estaciones');
    const line = healthSummary([v('mg_10087', true), v('wu_X', false)], false);
    expect(line).toContain('[Salud] no cuentan: 1 variables de 1 estaciones');
    expect(line).toContain('mg_10087 temperature (3 d: picos)');
    expect(line).not.toContain('wu_X');
  });

  it('judgeBoth keeps the rules that act apart from the shadow, and says each variable once', () => {
    const days = ['2026-12-10', '2026-12-15', '2026-12-20'];
    const of = (stationId: string, variable: HealthStrike['variable'], rule: string): HealthStrike[] => days.map((day) => ({ day, stationId, variable, rule }));
    const { acting, shadow } = judgeBoth([
      ...of('nt_96a80c', 'temperature', 'calor de noche'), ...of('nt_96a80c', 'temperature', 'cambio brusco'),
      ...of('aemet_1696O', 'temperature', 'cambio brusco'), ...of('nt_3f51ba', 'pressure', 'presion desfasada'),
    ], '2026-12-30');
    const out = (list: HealthVerdict[]) => list.filter((x) => x.out).map((x) => `${x.stationId}:${x.variable}`).sort();
    expect(out(acting)).toEqual(['nt_96a80c:temperature']);
    expect(out(shadow)).toEqual(['aemet_1696O:temperature', 'nt_3f51ba:pressure']);
  });
});
