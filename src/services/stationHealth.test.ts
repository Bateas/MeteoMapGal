import { describe, it, expect } from 'vitest';
import {
  judgeHealth, outKeys, strikeActs, healthKey,
  HEALTH_OUT_MIN_DAYS, HEALTH_CLEAN_DAYS, HEALTH_WINDOW_DAYS, type HealthStrike,
} from './stationHealth';

const strike = (day: string, stationId = 'mg_10087', variable: HealthStrike['variable'] = 'temperature', rule = 'spike'): HealthStrike =>
  ({ day, stationId, variable, rule });

describe('judgeHealth — out only when the failure repeats on distinct days', () => {
  it('a one-off failure (a leaf, a spider) does not take anything out', () => {
    const [v] = judgeHealth([strike('2026-09-29'), strike('2026-09-29', 'mg_10087', 'temperature', 'range')], '2026-09-30');
    expect(v.strikeDays).toBe(1);
    expect(v.out).toBe(false);
  });

  it(`${HEALTH_OUT_MIN_DAYS} distinct days in the window: out`, () => {
    const [v] = judgeHealth([strike('2026-09-10'), strike('2026-09-20'), strike('2026-09-29')], '2026-09-30');
    expect(v).toMatchObject({ strikeDays: 3, firstDay: '2026-09-10', lastDay: '2026-09-29', out: true });
  });

  it(`back in after ${HEALTH_CLEAN_DAYS} clean days`, () => {
    const strikes = [strike('2026-09-01'), strike('2026-09-02'), strike('2026-09-03')];
    expect(judgeHealth(strikes, '2026-09-16')[0].out).toBe(true);
    expect(judgeHealth(strikes, '2026-09-17')[0].out).toBe(false);
  });

  it(`only the last ${HEALTH_WINDOW_DAYS} days count`, () => {
    const [v] = judgeHealth([strike('2026-08-20'), strike('2026-09-25'), strike('2026-09-29')], '2026-09-30');
    expect(v.strikeDays).toBe(2);
    expect(v.out).toBe(false);
  });

  it('per variable: a broken thermometer does not take the anemometer out', () => {
    const verdicts = judgeHealth([strike('2026-09-10'), strike('2026-09-20'), strike('2026-09-29')], '2026-09-30');
    const out = outKeys(verdicts);
    expect(out.has(healthKey('mg_10087', 'temperature'))).toBe(true);
    expect(out.has(healthKey('mg_10087', 'wind'))).toBe(false);
  });
});

describe('strikeActs — which failures take a variable out', () => {
  it('a house, spikes or a stuck sensor do; what weather can also do does not', () => {
    for (const rule of ['calor de noche', 'dentro de casa', 'picos', 'congelado', 'anulado por QC']) {
      expect(strikeActs({ variable: 'temperature', rule }), rule).toBe(true);
    }
    expect(strikeActs({ variable: 'temperature', rule: 'cambio brusco' })).toBe(false); // Beariz: fails no other rule
    expect(strikeActs({ variable: 'humidity', rule: 'humedad fija' })).toBe(true);
    // Stored before 30-dec: 100 % on a hill inside the cloud
    expect(strikeActs({ variable: 'humidity', rule: 'congelado' })).toBe(false);
    expect(strikeActs({ variable: 'humidity', rule: 'humedad clavada' })).toBe(false);
  });

  it('wind, rain, sun and pressure are only written down', () => {
    expect(strikeActs({ variable: 'wind', rule: 'anulado por QC' })).toBe(false);
    expect(strikeActs({ variable: 'precipitation', rule: 'pluviometro seco' })).toBe(false);
    expect(strikeActs({ variable: 'solar', rule: 'sol de noche' })).toBe(false);
    expect(strikeActs({ variable: 'pressure', rule: 'presion desfasada' })).toBe(false);
  });
});
