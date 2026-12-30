import { describe, it, expect } from 'vitest';
import fixture from './snowLogic.fixture.json';
import { forecastSnowLevel, lastBareMs, localSnowLevel, measuredSnowLevel, snowOnGround, wetBulb, type MountainHour, type StationHour } from './snowLogic';
import { groupForecast, groupHours } from './snowState';
import { MOUNTAIN_POINTS } from './wrfPointArchive';
import { snowMmAt } from '../src/services/snowField';

/** Fourteen MeteoGalicia stations from 19-dec 10 h to 20-dec 12 h: the snowfall that covered the summits. */
const ROWS = (fixture as { id: string; name: string; lat: number; lon: number; alt: number; h: (number | null)[][] }[])
  .flatMap((s) => s.h.map(([hr, t, rh, mm, g]) => ({
    station_id: s.id, name: s.name, lat: s.lat, lon: s.lon, alt: s.alt, hr: new Date((hr as number) * 3_600_000), t, rh, mm, gmax: g, gmin: g,
  })));
const NOW = Date.parse('2026-12-20T11:00:00Z');

describe('the height the snow comes down to', () => {
  it('wet bulb: equal to the air when it is saturated, lower when it is dry', () => {
    expect(wetBulb(5, 100)).toBeCloseTo(5, 0);
    expect(wetBulb(10, 50)).toBeLessThan(6.5);
  });

  const line = (alts: number[], base = 7): StationHour[] => alts.map((altM) => ({ altM, tempC: base - 0.006 * altM, humidity: 99, mm: 1 }));
  it('comes from the line through the stations where something falls', () => {
    const level = measuredSnowLevel(line([320, 450, 600, 700, 850, 1000, 1200, 1500]))!;
    expect(level).toBeGreaterThan(900);
    expect(level).toBeLessThan(1100);
  });
  it('says nothing with few wet stations, with all of them at one height, or on a dry hour', () => {
    expect(measuredSnowLevel(line([320, 600, 900, 1500]))).toBeNull();
    expect(measuredSnowLevel(line([500, 520, 540, 560, 580, 600, 620, 640]))).toBeNull();
    expect(measuredSnowLevel(line([320, 450, 600, 700, 850, 1000, 1200, 1500]).map((r) => ({ ...r, mm: 0 })))).toBeNull();
  });
  it('one station alone places it above itself when it is warm and below when it freezes', () => {
    expect(localSnowLevel({ altM: 1000, tempC: 5, humidity: 95, mm: 1 })).toBeGreaterThan(1000);
    expect(localSnowLevel({ altM: 1000, tempC: -2, humidity: 95, mm: 1 })).toBeLessThan(1000);
  });
});

describe('snow on the ground, 20-dec-2026', () => {
  const { stations, levels } = groupHours(ROWS);
  const now = snowOnGround(stations, levels, NOW);
  const covered = now.filter((p) => p.ground).map((p) => p.id);

  it('covers the summits that were under snow, and none of the low stations', () => {
    expect(covered).toEqual(expect.arrayContaining(['mg_10131', 'mg_10130', 'mg_10062', 'mg_10132']));
    for (const p of now.filter((q) => q.ground)) expect(p.altM, p.name).toBeGreaterThan(1200);
  });
  it('counts Manzaneda although its own gauge, under the snow, read nothing', () => {
    const p = now.find((q) => q.id === 'mg_10131')!;
    expect(p.mm).toBeGreaterThanOrEqual(2);
    expect(p.grassC).toBeLessThanOrEqual(0);
  });
  it('without the snowfall around, a cold ground is only frost', () => {
    const dry = groupHours(ROWS.map((r) => ({ ...r, mm: 0 })));
    expect(snowOnGround(dry.stations, dry.levels, NOW).some((p) => p.ground)).toBe(false);
  });
  it('with a warm reading at 10 cm in the last hours there is no snow left', () => {
    const melted = groupHours(ROWS.map((r) => (r.hr.getTime() > NOW - 3 * 3_600_000 ? { ...r, gmax: 6 } : r)));
    expect(snowOnGround(melted.stations, melted.levels, NOW).some((p) => p.ground)).toBe(false);
  });
  it('without a recent reading of that thermometer it does not say so', () => {
    expect(snowOnGround(stations, levels, NOW + 12 * 3_600_000).some((p) => p.ground)).toBe(false);
  });
});

describe('since when it counts', () => {
  const at = (h: number, tempC: number, grassMax: number | null): MountainHour => ({ hourMs: h * 3_600_000, altM: 1300, tempC, humidity: 90, mm: 1, grassMax, grassMin: grassMax });
  it('from the last hour the ground was bare; the air decides only where there is no thermometer at 10 cm', () => {
    expect(lastBareMs([at(1, 2, 8), at(2, 8, 0.2), at(3, 0, 0)])).toBe(3_600_000);
    expect(lastBareMs([at(1, 8, null), at(2, 2, null)])).toBe(3_600_000);
    expect(lastBareMs([at(1, 1, 0)])).toBe(-Infinity);
  });
});

describe('the forecast rows', () => {
  it('one point per place, with every hour for the graph and the wet ones for the sum', () => {
    const row = (h: number, t: number, mm: number | null) => ({ sector: 'monte:mg_10132', valid_time: new Date(Date.UTC(2026, 11, 31, h)), t, rh: 99, mm });
    const [p, ...rest] = groupForecast([row(0, 1, 0), row(1, 0, 0.44), row(2, 0, null), { ...row(3, -2, 1), sector: 'monte:gone' }]);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ id: 'mg_10132', name: 'O Cebreiro', altM: 1310 });
    expect(p.series).toHaveLength(3);
    const level = (t: number) => forecastSnowLevel({ altM: 1310, modelAltM: 1036 }, t, 99);
    expect(p.series![0]).toEqual(['2026-12-31T00:00:00.000Z', level(1), 0]);
    expect(p.hours).toEqual([[level(0), 0.4]]);
  });

  it('the temperature is the one of the real height, not of the ground of the model', () => {
    const same = forecastSnowLevel({ altM: 1500, modelAltM: 1500 }, 1, 99);
    expect(Math.abs(same - 1500)).toBeLessThan(60); // 1 °C and saturated: about there
    expect(forecastSnowLevel({ altM: 1500, modelAltM: 1200 }, 3, 99)).toBeLessThan(1550); // 3 °C at 1,200 m is 1 °C up there
    expect(forecastSnowLevel({ altM: 1200, modelAltM: 1500 }, 1, 99)).toBeGreaterThan(1400);
  });

  it('30-dec-2026, 17 h: rain on Lardeira and Cebreiro, where MeteoGalicia put the snow at 1,478 and 1,405 m', () => {
    const asSnow = (id: string, t: number, rh: number) => {
      const m = MOUNTAIN_POINTS.find((p) => p.id === `monte:${id}`)!;
      return snowMmAt({ hours: [[forecastSnowLevel(m, t, rh), 1]] }, m.altM);
    };
    expect(asSnow('mg_10130', 3, 99)).toBeLessThan(0.02);
    expect(asSnow('mg_10132', 4, 100)).toBe(0);
    expect(asSnow('trevinca', 0, 99)).toBe(1); // up there it does snow
  });
});
