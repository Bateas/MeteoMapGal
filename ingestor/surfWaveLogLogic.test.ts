import { describe, expect, it } from 'vitest';
import { BUOY_MAX_AGE_MS, SURF_WAVE_COLS, hourOf, surfWaveInsertParts, surfWaveRow } from './surfWaveLogLogic';

const NOW = Date.UTC(2026, 11, 22, 16, 20);
const BEACH = { coastalFactor: 0.75, beachOrientation: 270, offshoreWindDir: [45, 90], swellDirections: [225, 270, 290] };
const hour = (offsetMin: number, over: Record<string, number | null> = {}) => ({
  time: new Date(NOW + offsetMin * 60_000),
  waveHeight: 1.8, wavePeriod: 9, waveDirection: 270, swellHeight: 1.7, swellPeriod: 8,
  ...over,
});
const buoy = (ageMin: number) => ({ timeMs: NOW - ageMin * 60_000, heightM: 2.93, periodS: 11.7, dirDeg: 319 });

describe('surfWaveLogLogic', () => {
  it('notes the hour, not the minute', () => {
    expect(hourOf(NOW)).toBe(Date.UTC(2026, 11, 22, 16, 0));
  });

  it('gives the height the map shows: model at the spot, factor and alignment', () => {
    const r = surfWaveRow('beach', BEACH, [hour(-20, { waveDirection: 315 })], 'open-meteo', buoy(20), NOW)!;
    expect(r.rawHeightM).toBe(1.7);
    expect(r.alignment).toBeCloseTo(0.75, 2);
    expect(r.beachHeightM).toBeCloseTo(1.7 * 0.75 * 0.75, 3);
    expect(r.coastalFactor).toBe(0.75);
    expect(r.waveDir).toBe(315);
    expect(r.buoy?.heightM).toBe(2.93);
  });

  it('takes the forecast hour nearest to now', () => {
    const r = surfWaveRow('beach', BEACH, [hour(-200, { swellHeight: 9 }), hour(10), hour(70, { swellHeight: 5 })], 'uswan', null, NOW)!;
    expect(r.forecastTimeMs).toBe(NOW + 10 * 60_000);
    expect(r.source).toBe('uswan');
  });

  it('falls back to the total sea when the model does not split the swell', () => {
    const r = surfWaveRow('beach', BEACH, [hour(0, { swellHeight: null, swellPeriod: null })], 'uswan', null, NOW)!;
    expect(r.rawHeightM).toBe(1.8);
    expect(r.periodS).toBe(9);
  });

  it('gives nothing without an hour near now or without a height', () => {
    expect(surfWaveRow('beach', BEACH, [], 'uswan', null, NOW)).toBeNull();
    expect(surfWaveRow('beach', BEACH, [hour(-600)], 'uswan', null, NOW)).toBeNull();
    expect(surfWaveRow('beach', BEACH, [hour(0, { swellHeight: null, waveHeight: null })], 'uswan', null, NOW)).toBeNull();
  });

  it('drops a stale buoy reading but keeps the row', () => {
    const r = surfWaveRow('beach', BEACH, [hour(0)], 'uswan', buoy(BUOY_MAX_AGE_MS / 60_000 + 1), NOW)!;
    expect(r.buoy).toBeNull();
    expect(r.beachHeightM).toBeGreaterThan(0);
  });

  it('builds as many placeholders as values', () => {
    const rows = [
      surfWaveRow('a', BEACH, [hour(0)], 'uswan', buoy(10), NOW)!,
      surfWaveRow('b', BEACH, [hour(0)], 'open-meteo', null, NOW)!,
    ];
    const { tuples, values } = surfWaveInsertParts(rows);
    expect(values).toHaveLength(2 * SURF_WAVE_COLS);
    expect(tuples.match(/\$\d+/g)).toHaveLength(2 * SURF_WAVE_COLS);
    expect(tuples.endsWith(`$${2 * SURF_WAVE_COLS})`)).toBe(true);
    expect(values[SURF_WAVE_COLS + 10]).toBeNull();
  });
});
