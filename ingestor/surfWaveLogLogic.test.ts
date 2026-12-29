import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { BUOY_MAX_AGE_MS, NEARSHORE_POINTS, SURF_WAVE_COLS, hourOf, surfWaveInsertParts, surfWaveRow } from './surfWaveLogLogic';
import { ALL_SPOTS } from '../src/config/spots';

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

  it('notes the nearshore height of the same hour and leaves the shown height alone', () => {
    const near = [-60, 0, 60].map((m, i) => ({ time: new Date(NOW + m * 60_000), waveHeight: [0.5, null, 0.9][i] }));
    const without = surfWaveRow('beach', BEACH, [hour(20)], 'open-meteo', null, NOW)!;
    const r = surfWaveRow('beach', BEACH, [hour(20)], 'open-meteo', null, NOW, near)!;
    expect(without.nearshore).toBeNull();
    // The hour without a height is skipped, not read as flat.
    expect(r.nearshore).toEqual({ timeMs: NOW + 60 * 60_000, heightM: 0.9 });
    expect(r.totalHeightM).toBe(1.8);
    expect({ ...r, nearshore: null }).toEqual(without);
    expect(surfWaveInsertParts([r]).values.slice(-3)).toEqual([1.8, new Date(NOW + 60 * 60_000), 0.9]);
  });

  it('a nearshore forecast that does not cover the hour is no height', () => {
    const old = [{ time: new Date(NOW - 10 * 3_600_000), waveHeight: 2 }];
    expect(surfWaveRow('beach', BEACH, [hour(0)], 'open-meteo', null, NOW, old)!.nearshore).toBeNull();
  });

  it('every surf spot has a nearshore point, close to its beach', () => {
    for (const spot of ALL_SPOTS.filter((s) => s.category === 'surf')) {
      const p = NEARSHORE_POINTS.find((x) => x.id === spot.id);
      expect(p, spot.id).toBeDefined();
      const km = 111.19 * Math.hypot(p!.lat - spot.center[1], (p!.lon - spot.center[0]) * Math.cos((p!.lat * Math.PI) / 180));
      expect(km, spot.id).toBeLessThan(1);
    }
  });

  it('the insert names as many columns as it sends, and the schema has them all', () => {
    const code = fs.readFileSync(path.join(__dirname, 'surfWaveLog.ts'), 'utf8');
    const cols = code.match(/INSERT INTO surf_wave_log \(([^)]+)\)/)![1].split(',').map((c) => c.trim());
    expect(cols).toHaveLength(SURF_WAVE_COLS);
    const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8').replace(/\r\n/g, '\n');
    const table = schema.match(/CREATE TABLE IF NOT EXISTS surf_wave_log \(([\s\S]*?)\n\);/)![1];
    for (const c of cols) {
      const added = schema.includes(`ALTER TABLE surf_wave_log ADD COLUMN IF NOT EXISTS ${c} `);
      expect(added || new RegExp(`\\n\\s+${c}\\s`).test(table), c).toBe(true);
    }
  });
});
