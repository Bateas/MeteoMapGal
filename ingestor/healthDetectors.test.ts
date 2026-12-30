import { describe, it, expect } from 'vitest';
import { detectStrikes, type HealthStation, type DayRow } from './healthDetectors';
import { solarElevationDeg } from '../src/services/solarUtils';

const DAY = '2026-09-29';
const START = Date.parse('2026-09-29T00:00:00+02:00');
const END = Date.parse('2026-09-30T00:00:00+02:00');
const MIN = 60_000;
const VIGO = { lat: 42.24, lon: -8.72 };

/** A plausible autumn day every 10 minutes: mild, breezy, some sun, no rain. */
function day(over: (i: number, t: number) => Partial<DayRow> = () => ({})): DayRow[] {
  const rows: DayRow[] = [];
  for (let i = 0; i < 144; i++) {
    const t = START + i * 10 * MIN;
    const h = i / 6;
    const sun = Math.max(0, Math.sin(((h - 8) / 12) * Math.PI));
    rows.push({
      t,
      temperature: 15 + 5 * sun + 0.3 * Math.sin(i),
      humidity: 80 - 20 * sun + Math.round(2 * Math.cos(i)),
      windSpeed: 3 + 2 * sun + 0.5 * Math.sin(i / 3),
      windGust: 5 + 3 * sun,
      pressure: 1015 + 0.02 * i,
      precip: 0,
      solar: Math.round(650 * sun),
      ...over(i, t),
    });
  }
  return rows;
}

const at = (id: string, dLatKm: number, rows = day()): HealthStation => ({ id, lat: VIGO.lat + dLatKm / 111, lon: VIGO.lon, rows });
const rulesFor = (strikes: ReturnType<typeof detectStrikes>, id: string) => strikes.filter((s) => s.stationId === id).map((s) => `${s.variable}:${s.rule}`).sort();

describe('detectStrikes — a normal day raises nothing', () => {
  it('four healthy stations, no strikes', () => {
    const strikes = detectStrikes([at('mg_1', 0), at('mg_2', 3), at('mg_3', -4), at('wu_1', 5)], DAY, END);
    expect(strikes).toEqual([]);
  });
});

describe('detectStrikes — the failures of this network', () => {
  it('frozen outdoor unit (wu_IVIGO83): temperature, wind and sun stuck; the indoor barometer still moves', () => {
    const stuck = at('wu_IVIGO83', 0, day(() => ({ temperature: 29, humidity: 56, windSpeed: 2, solar: 720.7 })));
    const strikes = detectStrikes([stuck, at('mg_2', 3), at('mg_3', -4)], DAY, END);
    expect(rulesFor(strikes, 'wu_IVIGO83')).toEqual(['solar:congelado', 'solar:sol de noche', 'temperature:congelado', 'wind:congelado']);
  });

  it('frozen needs two neighbours that move: a twin on another network does not count', () => {
    const stuck = at('wu_A', 0, day(() => ({ temperature: 29 })));
    const twin = at('mc_A', 0.05);
    const strikes = detectStrikes([stuck, twin, at('mg_3', -4)], DAY, END);
    expect(rulesFor(strikes, 'wu_A')).toEqual([]);
  });

  it('Fontecada in the rain (29-sep): temperature spikes that come back', () => {
    const broken = at('mg_10087', 0, day((i) => (i === 10 ? { temperature: -16.1 } : i === 110 ? { temperature: -13.2 } : {})));
    expect(rulesFor(detectStrikes([broken], DAY, END), 'mg_10087')).toEqual(['temperature:picos']);
  });

  it('one spike in the day is a bad reading, not a bad sensor', () => {
    const once = at('mg_10087', 0, day((i) => (i === 10 ? { temperature: -16.1 } : {})));
    expect(rulesFor(detectStrikes([once], DAY, END), 'mg_10087')).toEqual([]);
  });

  it('a dry gauge between two wet neighbours within 6 km', () => {
    const rainy = (mmPerSlot: number) => (i: number) => ({ precip: i >= 60 && i < 72 ? mmPerSlot : 0 });
    const dry = at('mg_dry', 0);
    const strikes = detectStrikes([dry, at('mg_w1', 2, day(rainy(0.6))), at('mg_w2', -3, day(rainy(0.8)))], DAY, END);
    expect(rulesFor(strikes, 'mg_dry')).toEqual(['precipitation:pluviometro seco']);
  });

  it('a day counter that jumps tens of millimetres every few minutes (Nigrán, 29-sep)', () => {
    let total = 0;
    const counter = at('wu_INIGRN10', 0, day((i) => {
      if (i >= 90 && i < 110) total += 40;
      return { precip: total };
    }));
    expect(rulesFor(detectStrikes([counter], DAY, END), 'wu_INIGRN10')).toEqual(['precipitation:contador roto']);
  });

  it('sun at night, and a pyranometer dark at midday while the neighbours see the sun', () => {
    const lit = at('wu_lit', 0, day((i) => (i >= 138 ? { solar: 60 } : {})));
    const dark = at('wu_INOIA11', 1, day((_i, t) => ({ solar: new Date(t).getUTCHours() >= 10 && new Date(t).getUTCHours() < 15 ? 40 : 0 })));
    const strikes = detectStrikes([lit, dark, at('mg_2', 3), at('mg_3', -4)], DAY, END);
    expect(rulesFor(strikes, 'wu_lit')).toEqual(['solar:sol de noche']);
    expect(rulesFor(strikes, 'wu_INOIA11')).toEqual(['solar:a oscuras']);
  });

  it('an anemometer with a mean of exactly zero and real gusts (wu_IMARN3)', () => {
    const cups = at('wu_IMARN3', 0, day((i) => ({ windSpeed: i % 10 === 0 ? 1 : 0, windGust: i % 12 === 0 ? 9 : 2 })));
    expect(rulesFor(detectStrikes([cups], DAY, END), 'wu_IMARN3')).toEqual(['wind:media a cero con rachas']);
  });

  it('a barometer 20 hPa below three neighbours', () => {
    const low = at('nt_low', 0, day((i) => ({ pressure: 995 + 0.02 * i })));
    const strikes = detectStrikes([low, at('mg_2', 3), at('mg_3', -4), at('mg_4', 8)], DAY, END);
    expect(rulesFor(strikes, 'nt_low')).toEqual(['pressure:presion desfasada']);
  });

  it('8 hPa off (an owner who typed the wrong altitude) is a calibration, not a broken barometer', () => {
    const off = at('nt_off', 0, day((i) => ({ pressure: 1007 + 0.02 * i })));
    const strikes = detectStrikes([off, at('mg_2', 3), at('mg_3', -4), at('mg_4', 8)], DAY, END);
    expect(rulesFor(strikes, 'nt_off')).toEqual([]);
  });

  it('a neighbour with a broken counter is not a wet neighbour', () => {
    const rainy = (i: number) => ({ precip: i >= 60 && i < 72 ? 0.6 : 0 });
    let total = 0;
    const counter = day((i) => { if (i >= 90 && i < 110) total += 90; return { precip: total }; });
    const strikes = detectStrikes([at('mg_dry', 0), at('mg_w1', 2, day(rainy)), at('wu_counter', -3, counter)], DAY, END);
    expect(rulesFor(strikes, 'mg_dry')).toEqual([]);
  });
});

describe('detectStrikes — humidity that does not move', () => {
  const atAlt = (id: string, dLatKm: number, alt: number | null, rows = day()): HealthStation => ({ ...at(id, dLatKm, rows), alt });
  /** The fixture day dries out about 20 points in the afternoon. */
  const valley = () => [atAlt('mg_1', 3, 20), atAlt('wu_1', -4, 40), atAlt('nt_1', 12, 30)];
  const wet = day((i) => ({ humidity: i % 2 ? 99 : 100 }));

  it('at 100 % all day while three stations of its height dry out (nt_839520, a month like that)', () => {
    const strikes = detectStrikes([atAlt('nt_839520', 0, 18, wet), ...valley()], DAY, END);
    expect(rulesFor(strikes, 'nt_839520')).toEqual(['humidity:humedad fija']);
    expect(strikes[0].detail).toContain('100 % todo el dia; 3 vecinas de su altura');
  });

  it('stuck at any value, not only at the top (nt_177ca6, at 94 %)', () => {
    const strikes = detectStrikes([atAlt('nt_177ca6', 0, 80, day(() => ({ humidity: 94 }))), ...valley()], DAY, END);
    expect(rulesFor(strikes, 'nt_177ca6')).toEqual(['humidity:humedad fija']);
  });

  it('a hill inside the cloud above a valley in the sun is right at 100 % (Xesteiras, Alto do Faro)', () => {
    const strikes = detectStrikes([atAlt('mg_10133', 0, 715, wet), ...valley()], DAY, END);
    expect(rulesFor(strikes, 'mg_10133')).toEqual([]);
  });

  it('fog everywhere: nobody at its height moves', () => {
    const foggy = valley().map((s) => ({ ...s, rows: wet }));
    expect(detectStrikes([atAlt('nt_x', 0, 18, wet), ...foggy], DAY, END)).toEqual([]);
  });

  it('silent without its altitude, with two of its height, or with half a day of data', () => {
    expect(rulesFor(detectStrikes([atAlt('a', 0, null, wet), ...valley()], DAY, END), 'a')).toEqual([]);
    expect(rulesFor(detectStrikes([atAlt('a', 0, 18, wet), ...valley().slice(0, 2)], DAY, END), 'a')).toEqual([]);
    expect(rulesFor(detectStrikes([atAlt('a', 0, 18, wet.slice(0, 80)), ...valley()], DAY, END), 'a')).toEqual([]);
  });
});

describe('detectStrikes — a module that measures the house (warm nights)', () => {
  /** Readings 01-05 h local are rows 6..35 of the fixture day. */
  const night = (temperature: number, humidity: number) => day((i) => (i >= 6 && i <= 35 ? { temperature, humidity } : {}));
  const atAlt = (id: string, dLatKm: number, alt: number | null, rows = day()): HealthStation => ({ ...at(id, dLatKm, rows), alt });
  const neighbours = () => [atAlt('mg_1', 3, 20), atAlt('wu_1', -4, 40), atAlt('nt_1', 6, 30)];
  const RULE = ['humidity:calor de noche', 'temperature:calor de noche'];

  it('6 C above every neighbour and 22 points drier at sea level: temperature and humidity out', () => {
    const strikes = detectStrikes([atAlt('nt_house', 0, 19, night(21, 58)), ...neighbours()], DAY, END);
    expect(rulesFor(strikes, 'nt_house')).toEqual(RULE);
    expect(strikes.find((s) => s.stationId === 'nt_house')?.detail).toContain('frente a 3 vecinas');
  });

  it('warmer but MOISTER is air off the sea, not a house', () => {
    const strikes = detectStrikes([atAlt('nt_shore', 0, 2, night(20, 92)), ...neighbours()], DAY, END);
    expect(rulesFor(strikes, 'nt_shore')).toEqual([]);
  });

  it('a hill station well above its neighbours is warm at night for real (above the inversion)', () => {
    const strikes = detectStrikes([atAlt('mg_hill', 0, 600, night(21, 58)), ...neighbours()], DAY, END);
    expect(rulesFor(strikes, 'mg_hill')).toEqual([]);
  });

  it('one neighbour as warm: not warmer than all, so it can be the weather', () => {
    const warmToo = atAlt('mg_warm', 5, 25, night(21.5, 60));
    const strikes = detectStrikes([atAlt('nt_a', 0, 19, night(21, 58)), ...neighbours(), warmToo], DAY, END);
    expect(rulesFor(strikes, 'nt_a')).toEqual([]);
  });

  it('silent without its altitude or with fewer than three neighbours', () => {
    expect(rulesFor(detectStrikes([atAlt('nt_noalt', 0, null, night(21, 58)), ...neighbours()], DAY, END), 'nt_noalt')).toEqual([]);
    const two = neighbours().slice(0, 2);
    expect(rulesFor(detectStrikes([atAlt('nt_few', 0, 19, night(21, 58)), ...two], DAY, END), 'nt_few')).toEqual([]);
  });
});

describe('detectStrikes — a module indoors that the warm-night rule does not see', () => {
  const night = (temperature: number, humidity: number) => day((i) => (i >= 6 && i <= 35 ? { temperature, humidity } : {}));
  const atAlt = (id: string, dLatKm: number, alt: number | null, rows = day()): HealthStation => ({ ...at(id, dLatKm, rows), alt });
  /** Its own height, 12-20 km away, and a valley far below. */
  const around = (cold = 6) => [
    atAlt('mg_1', 12, 600, night(cold, 82)), atAlt('mg_2', -15, 700, night(cold + 1, 80)), atAlt('nt_1', 20, 560, night(cold - 1, 85)),
    atAlt('mg_v1', 3, 80, night(1, 99)), atAlt('mg_v2', -4, 60, night(1, 99)), atAlt('mg_v3', 5, 90, night(2, 99)),
  ];
  const RULE = ['humidity:dentro de casa', 'temperature:dentro de casa'];

  it('Melgaço (nt_8381ca): 18 C with the air as damp as outside, its height at 6 C', () => {
    const strikes = detectStrikes([atAlt('nt_8381ca', 0, 646, night(18, 80)), ...around()], DAY, END);
    expect(rulesFor(strikes, 'nt_8381ca')).toEqual(RULE);
    expect(strikes.find((s) => s.stationId === 'nt_8381ca')?.detail).toBe('+12 C frente a 3 vecinas de su altura (1-5 h)');
  });

  it('a hill above the inversion: far warmer than the valley, like the others of its height', () => {
    const strikes = detectStrikes([atAlt('mg_hill', 0, 646, night(13, 40)), ...around(11)], DAY, END);
    expect(rulesFor(strikes, 'mg_hill')).toEqual([]);
  });

  it('nine degrees above its height is not enough, nor is one neighbour as warm', () => {
    expect(rulesFor(detectStrikes([atAlt('mg_a', 0, 646, night(15, 80)), ...around()], DAY, END), 'mg_a')).toEqual([]);
    const asWarm = atAlt('mg_b2', 18, 640, night(18.5, 70));
    expect(rulesFor(detectStrikes([atAlt('mg_b', 0, 646, night(18, 80)), ...around(), asWarm], DAY, END), 'mg_b')).toEqual([]);
  });

  it('silent without its altitude or with fewer than three of its height', () => {
    expect(rulesFor(detectStrikes([atAlt('nt_n', 0, null, night(18, 80)), ...around()], DAY, END), 'nt_n')).toEqual([]);
    expect(rulesFor(detectStrikes([atAlt('nt_f', 0, 646, night(18, 80)), ...around().slice(1)], DAY, END), 'nt_f')).toEqual([]);
  });
});

describe('detectStrikes — what the per-reading QC already nulled (anulado por QC)', () => {
  it('stopped anemometer (wu_ITRUTE1, week to 20-oct): every wind reading nulled with mark 8', () => {
    const stopped = at('wu_ITRUTE1', 0, day(() => ({ windSpeed: null, windGust: null, qc: 8 })));
    const strikes = detectStrikes([stopped, at('mg_2', 3), at('mg_3', -4)], DAY, END);
    expect(rulesFor(strikes, 'wu_ITRUTE1')).toEqual(['wind:anulado por QC']);
    expect(strikes.find((s) => s.stationId === 'wu_ITRUTE1')?.detail).toBe('144 de 144 lecturas anuladas (anemometro parado)');
  });

  it('impossible pressure (wu_IVILAG10): every pressure nulled with mark 128', () => {
    const broken = at('wu_IVILAG10', 0, day(() => ({ pressure: null, qc: 128 })));
    expect(rulesFor(detectStrikes([broken], DAY, END), 'wu_IVILAG10')).toEqual(['pressure:anulado por QC']);
  });

  it('impossible temperature (mark 64) and solar over the ceiling with the sun up (mark 16)', () => {
    const hot = at('wu_IMAZAR39', 0, day(() => ({ temperature: null, qc: 64 })));
    const sun = at('wu_SUN', 0, day((_, t) => (solarElevationDeg(t, VIGO.lat, VIGO.lon) > 0 ? { solar: null, qc: 16 } : { solar: 0 })));
    expect(rulesFor(detectStrikes([hot], DAY, END), 'wu_IMAZAR39')).toEqual(['temperature:anulado por QC']);
    expect(rulesFor(detectStrikes([sun], DAY, END), 'wu_SUN')).toEqual(['solar:anulado por QC']);
  });

  it('several marks in one reading count for each variable', () => {
    const both = at('wu_BOTH', 0, day(() => ({ windSpeed: null, pressure: null, qc: 8 | 128 })));
    expect(rulesFor(detectStrikes([both], DAY, END), 'wu_BOTH')).toEqual(['pressure:anulado por QC', 'wind:anulado por QC']);
  });

  it('silent below half the day, with few readings, or for the routine wind caps', () => {
    const third = at('wu_THIRD', 0, day((i) => (i % 3 === 0 ? { pressure: null, qc: 128 } : {})));
    const few = at('wu_FEW', 0, day().slice(0, 10).map((r) => ({ ...r, pressure: null, qc: 128 })));
    const caps = at('wu_CAPS', 0, day(() => ({ windGust: null, qc: 1 | 2 })));
    const strikes = detectStrikes([third, few, caps], DAY, END);
    expect(rulesFor(strikes, 'wu_THIRD')).toEqual([]);
    expect(rulesFor(strikes, 'wu_FEW')).toEqual([]);
    expect(rulesFor(strikes, 'wu_CAPS')).toEqual([]);
  });
});
