/**
 * Tests for the reading quality control.
 *
 * Two things are being pinned here, and the second matters more than the first.
 * One: the plausibility checks still reject exactly what they always rejected —
 * the clean columns must not shift by a single value, because scoring, alerts
 * and every aggregate read them. Two: whatever gets rejected is now KEPT, with
 * the reason. That is the whole point of the change; a test that only checked
 * the nulling would have passed against the old destructive code.
 */

import { describe, it, expect } from 'vitest';
import { readingFromSkyXReport } from '../src/api/skyxClient';
import {
  applyQualityControl,
  describeQcFlag,
  QC_OK,
  QC_GUST_ABSOLUTE,
  QC_GUST_RATIO,
  QC_SPEED_ABSOLUTE,
  QC_ANEMOMETER_STUCK,
  QC_SOLAR_IMPOSSIBLE,
  QC_DEWPOINT_ABOVE_TEMP,
  QC_TEMP_IMPLAUSIBLE,
  QC_PRESSURE_IMPLAUSIBLE,
  MAX_PLAUSIBLE_GUST_MS,
  MAX_NAMED_STATIONS,
  summariseQualityControl,
  describeQualityControl,
  keepCorroboratedGusts,
  QC_GUST_RATIO_CORROBORATED,
  dropIsolatedTemperatureJumps,
  QC_TEMP_JUMP,
  QC_HUMIDITY_IMPLAUSIBLE,
  type LastGoodTemperature,
} from './readingQuality';
import type { NormalizedReading } from '../src/types/station';

const reading = (over: Partial<NormalizedReading> = {}): NormalizedReading => ({
  stationId: 'skyx_test',
  timestamp: new Date('2026-07-30T12:00:00Z'),
  temperature: 20,
  humidity: 60,
  windSpeed: 5,
  windGust: 7,
  windDirection: 250,
  pressure: 1015,
  dewPoint: 12,
  precipitation: 0,
  solarRadiation: 600,
  ...over,
});

describe('applyQualityControl — the clean columns do not move', () => {
  it('leaves a plausible reading untouched and marks it checked', () => {
    const r = reading();
    const out = applyQualityControl(r);
    expect(out.reading).toBe(r); // same object: nothing to correct
    expect(out.qcFlag).toBe(QC_OK);
    expect(out.windGustRaw).toBeNull();
    expect(out.windSpeedRaw).toBeNull();
  });

  it('still nulls a gust above the absolute cap', () => {
    const out = applyQualityControl(reading({ windSpeed: 12, windGust: 50 }));
    expect(out.reading.windGust).toBeNull();
    expect(out.reading.windSpeed).toBe(12); // untouched
  });

  it('still nulls a gust more than three times the mean', () => {
    const out = applyQualityControl(reading({ windSpeed: 2, windGust: 9 }));
    expect(out.reading.windGust).toBeNull();
  });

  it('keeps light-air gusts that run several times the mean', () => {
    // 22-25 Sep: nine in ten gusts the ratio threw away were calm-air gusts like these.
    for (const [windSpeed, windGust] of [[0.3, 1.4], [1.2, 4.8], [1.5, 5]]) {
      const out = applyQualityControl(reading({ windSpeed, windGust }));
      expect(out.reading.windGust).toBe(windGust);
      expect(out.qcFlag).toBe(QC_OK);
    }
  });

  it('still nulls an implausible sustained wind', () => {
    const out = applyQualityControl(reading({ windSpeed: 60, windGust: null }));
    expect(out.reading.windSpeed).toBeNull();
  });

  it('does not apply the ratio test against a still anemometer', () => {
    // At 0 m/s every gust is infinitely larger than the mean; the ratio test
    // says nothing there, and a real 5 m/s gust off a calm lake is ordinary.
    const out = applyQualityControl(reading({ windSpeed: 0, windGust: 5 }));
    expect(out.reading.windGust).toBe(5);
    expect(out.qcFlag).toBe(QC_OK);
  });

  it('keeps AEMET gusts: the strongest of the hour, next to the mean of its last ten minutes (29-sep)', () => {
    const kt = (x: number) => x / 1.94384;
    // Fisterra 19:00 16/62 kt, Noia 20:00 18/58, Vilagarcía 20:00 9/38: all matched by MeteoGalicia within 25 km.
    for (const [id, mean, gust] of [['aemet_1400', 16, 62], ['aemet_1437P', 18, 58], ['aemet_1477V', 9, 38]] as const) {
      const out = applyQualityControl(reading({ stationId: id, windSpeed: kt(mean), windGust: kt(gust) }));
      expect(out.qcFlag).toBe(QC_OK);
      expect(out.reading.windGust).toBeCloseTo(kt(gust));
    }
  });

  it('the same numbers from a ten-minute network are still a broken sensor', () => {
    const kt = (x: number) => x / 1.94384;
    const out = applyQualityControl(reading({ stationId: 'mg_10087', windSpeed: kt(9), windGust: kt(38) }));
    expect(out.qcFlag & QC_GUST_RATIO).toBeTruthy();
    expect(out.reading.windGust).toBeNull();
  });

  it('the absolute ceiling still applies to AEMET', () => {
    const out = applyQualityControl(reading({ stationId: 'aemet_1400', windSpeed: 20, windGust: 50 }));
    expect(out.qcFlag & QC_GUST_ABSOLUTE).toBeTruthy();
  });

  it('keeps the real gusts of a gale (29-sep: A Gándara 72 kt over a 42 kt mean, Ons 47 over 31)', () => {
    const kt = (x: number) => x / 1.94384;
    for (const [mean, gust] of [[42, 72], [31, 47], [33, 53]]) {
      const out = applyQualityControl(reading({ windSpeed: kt(mean), windGust: kt(gust) }));
      expect(out.qcFlag).toBe(QC_OK);
      expect(out.reading.windGust).toBeCloseTo(kt(gust));
    }
  });

  it('still rejects a spike among a low mean (the SkyX 97 kt case)', () => {
    const out = applyQualityControl(reading({ windSpeed: 3, windGust: 50 }));
    expect(out.reading.windGust).toBeNull();
    expect(out.qcFlag).not.toBe(QC_OK);
  });

  it('accepts a gust exactly at the cap', () => {
    const out = applyQualityControl(reading({ windSpeed: 20, windGust: MAX_PLAUSIBLE_GUST_MS }));
    expect(out.reading.windGust).toBe(MAX_PLAUSIBLE_GUST_MS);
    expect(out.qcFlag).toBe(QC_OK);
  });
});

describe('applyQualityControl — what it rejects, it keeps', () => {
  it('preserves the original gust and says why', () => {
    // The case the archive exists for: this is either a real storm gust or a
    // failing sensor, and with the value erased there was no way to ever know.
    const out = applyQualityControl(reading({ windSpeed: 12, windGust: 50 }));
    expect(out.windGustRaw).toBe(50);
    expect(out.qcFlag & QC_GUST_ABSOLUTE).toBeTruthy();
  });

  it('preserves the original speed and says why', () => {
    const out = applyQualityControl(reading({ windSpeed: 60, windGust: null }));
    expect(out.windSpeedRaw).toBe(60);
    expect(out.qcFlag).toBe(QC_SPEED_ABSOLUTE);
  });

  it('records both reasons when a gust trips the cap and the ratio', () => {
    const out = applyQualityControl(reading({ windSpeed: 5, windGust: 50 }));
    expect(out.qcFlag & QC_GUST_ABSOLUTE).toBeTruthy();
    expect(out.qcFlag & QC_GUST_RATIO).toBeTruthy();
    expect(describeQcFlag(out.qcFlag)).toHaveLength(2);
  });

  it('keeps the raw column null when nothing was rejected', () => {
    // Storing the value twice when it was not touched buys nothing; null here
    // means "identical to the clean column", and the flag says it was checked.
    const out = applyQualityControl(reading({ windSpeed: 8, windGust: 14 }));
    expect(out.windGustRaw).toBeNull();
    expect(out.qcFlag).toBe(QC_OK);
  });

  it('does not confuse a missing gust with a rejected one', () => {
    // A station without an anemometer gust sensor reports null forever. That
    // must stay distinguishable from a value we deleted, which is exactly the
    // ambiguity already sitting in production rows.
    const out = applyQualityControl(reading({ windGust: null }));
    expect(out.reading.windGust).toBeNull();
    expect(out.windGustRaw).toBeNull();
    expect(out.qcFlag).toBe(QC_OK);
  });

  it('leaves a real storm gust alone', () => {
    // 22 m/s (~43kt) with a 10 m/s mean is a gale, not a glitch: under the cap
    // and just over twice the mean. The archive is there for the ones above it.
    const out = applyQualityControl(reading({ windSpeed: 10, windGust: 22 }));
    expect(out.reading.windGust).toBe(22);
    expect(out.qcFlag).toBe(QC_OK);
  });
});

describe('applyQualityControl — a stopped anemometer is not a calm day', () => {
  const STUCK = new Set(['skyx_SKY100']);

  it('drops the zero of an instrument known to be stopped', () => {
    const out = applyQualityControl(reading({ windSpeed: 0, windGust: 0, stationId: 'skyx_SKY100' }), STUCK);
    expect(out.reading.windSpeed).toBeNull();
    expect(out.reading.windGust).toBeNull();
    expect(out.qcFlag & QC_ANEMOMETER_STUCK).toBeTruthy();
  });

  it('archives the zero rather than destroying it', () => {
    // The reason the whole module exists: the rule will be re-tuned, and
    // re-tuning needs the population the rule removed.
    const out = applyQualityControl(reading({ windSpeed: 0, windGust: 0, stationId: 'skyx_SKY100' }), STUCK);
    expect(out.windSpeedRaw).toBe(0);
    expect(out.windGustRaw).toBe(0);
    expect(describeQcFlag(out.qcFlag)).toContain('zero from a stopped anemometer');
  });

  it('KEEPS the zero of a station that is simply becalmed', () => {
    // This is the test that matters. Castrelo is genuinely dead calm most
    // mornings, and that zero is real information the verdict needs: drop
    // every zero and the reservoir stops being able to say "no sailing today".
    const out = applyQualityControl(reading({ windSpeed: 0, windGust: 0, stationId: 'aemet_1701X' }), STUCK);
    expect(out.reading.windSpeed).toBe(0);
    expect(out.qcFlag).toBe(QC_OK);
  });

  it('lets a stopped station through the moment it reports movement again', () => {
    // Self-healing: nothing to un-flag by hand when the unit goes back outside.
    // Only the exact zero is suppressed, never a real value.
    const out = applyQualityControl(reading({ windSpeed: 3.2, windGust: 5.1, stationId: 'skyx_SKY100' }), STUCK);
    expect(out.reading.windSpeed).toBe(3.2);
    expect(out.reading.windGust).toBe(5.1);
    expect(out.qcFlag).toBe(QC_OK);
  });

  it('changes nothing at all when no set is supplied', () => {
    const out = applyQualityControl(reading({ windSpeed: 0, windGust: 0, stationId: 'skyx_SKY100' }));
    expect(out.reading.windSpeed).toBe(0);
    expect(out.qcFlag).toBe(QC_OK);
  });
});

describe('readingFromSkyXReport — a SKY-100 report as a reading', () => {
  const report = (over: Partial<{ t: number; h: number; p: number; wav: number; wmax: number }> = {}) =>
    ({ ts: '2026-10-28T23:00:00Z', t: 14.1, h: 98, p: 1013.9, wav: 0, wmax: 0, ...over });

  it('keeps mean and peak both at zero as calm', () => {
    // The unit has been on a boat 1.8 m over the reservoir since 18-oct, and its
    // 0/0 nights line up with Ribadavia at 0.5-1.5 kt: real calm, the night fog
    // and frost need. Until 29-oct these arrived as null.
    const r = readingFromSkyXReport(report());
    expect(r.windSpeed).toBe(0);
    expect(r.windGust).toBe(0);
  });

  it('a stopped unit is still caught, by the 24 h check and not by one report', () => {
    // What used to be the parser's job: in August the unit sat indoors sending 0/0
    // for a week. The stuck-anemometer set nulls those zeros and keeps the raw value.
    const out = applyQualityControl(readingFromSkyXReport(report()), new Set(['skyx_SKY100']));
    expect(out.reading.windSpeed).toBeNull();
    expect(out.windSpeedRaw).toBe(0);
  });

  it('turns the 9999 sentinel into null and never invents a direction', () => {
    const r = readingFromSkyXReport(report({ wav: 4.1, wmax: 7.3, t: 9999 }));
    expect(r.temperature).toBeNull();
    expect(r.windSpeed).toBe(4.1);
    expect(r.windGust).toBe(7.3);
    expect(r.windDirection).toBeNull();
    expect(r.stationId).toBe('skyx_SKY100');
  });
});

describe('physical impossibilities — radiation, dew point and temperature', () => {
  it('rejects the 1360 W/m2 measured on 8 Aug, and says why', () => {
    // The reading that prompted this: one station at 1360 while the network
    // median sat at 773. It matters because detectors read ABSOLUTE radiation
    // thresholds — 250 decides "the sun is out" for the rain discriminator and
    // for Cesantes channelling, 350 for the fog signature.
    const out = applyQualityControl(reading({ solarRadiation: 1360.1 }));
    expect(out.reading.solarRadiation).toBeNull();
    expect(out.qcFlag & QC_SOLAR_IMPOSSIBLE).toBeTruthy();
    expect(describeQcFlag(out.qcFlag)).toContain('solar above what reaches this latitude');
  });

  it('keeps cloud enhancement, which is real and beats a clear midday', () => {
    // Light reflected off the edge of a cumulus genuinely pushes a pyranometer
    // past the ~1000 W/m2 of clear sky. Rejecting that would be throwing away
    // a measurement, so the cap sits at the physical ceiling and not at the
    // typical maximum.
    const out = applyQualityControl(reading({ solarRadiation: 1150 }));
    expect(out.reading.solarRadiation).toBe(1150);
    expect(out.qcFlag).toBe(QC_OK);
  });

  it('drops the dew point when it exceeds the air temperature, and keeps the temperature', () => {
    // Air holding more water than it can hold is two sensors disagreeing, not
    // weather. Dew point goes because it is usually the derived value, and by
    // far the more widely read of the two.
    const out = applyQualityControl(reading({ temperature: 24, dewPoint: 28 }));
    expect(out.reading.dewPoint).toBeNull();
    expect(out.reading.temperature).toBe(24);
    expect(out.qcFlag & QC_DEWPOINT_ABOVE_TEMP).toBeTruthy();
  });

  it('allows saturation, which is fog weather and not a fault', () => {
    // Equal values are exactly what a saturated morning looks like. Plus the
    // tolerance, because sources publish to one decimal and some derive the
    // dew point with their own rounding on top.
    expect(applyQualityControl(reading({ temperature: 12, dewPoint: 12 })).qcFlag).toBe(QC_OK);
    expect(applyQualityControl(reading({ temperature: 12, dewPoint: 12.4 })).qcFlag).toBe(QC_OK);
  });

  it('rejects the -35 C that once reached a daily summary', () => {
    const out = applyQualityControl(reading({ temperature: -35 }));
    expect(out.reading.temperature).toBeNull();
    expect(out.qcFlag & QC_TEMP_IMPLAUSIBLE).toBeTruthy();
  });

  it('rejects the 0.34 hPa that wu_IVILAG10 sent all day on 28-sep, and names the station', () => {
    const out = applyQualityControl(reading({ stationId: 'wu_IVILAG10', pressure: 0.34 }));
    expect(out.reading.pressure).toBeNull();
    expect(out.qcFlag & QC_PRESSURE_IMPLAUSIBLE).toBeTruthy();
    expect(summariseQualityControl([out]).suspectStations).toEqual(['wu_IVILAG10']);
  });

  it('keeps a valley station that reports its own level, 17 hPa under sea level', () => {
    expect(applyQualityControl(reading({ pressure: 998 })).qcFlag).toBe(QC_OK);
  });

  it('leaves a Galician heatwave alone', () => {
    // 42 C happens inland in Ourense. The cap exists to catch broken sensors,
    // not to referee records.
    expect(applyQualityControl(reading({ temperature: 42 })).qcFlag).toBe(QC_OK);
  });

  it('drops the humidity and the dew point of a probe whose temperature was rejected', () => {
    // Ordes, 21-dec-2026: the temperature went under -25 C for three hours and the humidity said 4 % the whole
    // time, next to 100 % before and after. The dew point is computed from the two.
    const out = applyQualityControl(reading({ temperature: -40, humidity: 4, dewPoint: -66 }));
    expect(out.reading.temperature).toBeNull();
    expect(out.reading.humidity).toBeNull();
    expect(out.reading.dewPoint).toBeNull();
    expect(out.qcFlag).toBe(QC_TEMP_IMPLAUSIBLE); // one fault, one reason
  });

  it('keeps the very dry air over an inversion (Cabeza de Manzaneda, 26-dec-2026: 5 % at 12 C)', () => {
    const r = reading({ temperature: 12, humidity: 5, dewPoint: -28 });
    expect(applyQualityControl(r).reading).toBe(r);
  });

  it('drops the 4 % of a failed probe that comes with no temperature, and keeps a station that has none', () => {
    // Ordes, 21-dec-2026 22:10: no temperature and 5 %, between a -39 C and a good 10.7 C.
    const failed = applyQualityControl(reading({ temperature: null, humidity: 5, dewPoint: null }));
    expect(failed.reading.humidity).toBeNull();
    expect(failed.qcFlag).toBe(QC_HUMIDITY_IMPLAUSIBLE);
    // O Xistral has no thermometer: its humidity is all it sends, down to 6 % so far.
    const r = reading({ temperature: null, humidity: 6, dewPoint: null });
    expect(applyQualityControl(r).reading).toBe(r);
  });

  it('stores a sensor a little over saturation as 100 %, and drops zero and anything further off', () => {
    const wet = applyQualityControl(reading({ humidity: 106 }));
    expect(wet.reading.humidity).toBe(100);
    expect(wet.qcFlag).toBe(QC_HUMIDITY_IMPLAUSIBLE);
    expect(applyQualityControl(reading({ humidity: 0 })).reading.humidity).toBeNull();
    expect(applyQualityControl(reading({ humidity: 255 })).reading.humidity).toBeNull();
    expect(applyQualityControl(reading({ humidity: 0 })).reading.temperature).toBe(20);
  });

  it('leaves the wind columns untouched, which every consumer depends on', () => {
    // The whole reason these checks were safe to add: scoring, alerts and the
    // aggregates read wind, and none of them should see a single value shift.
    const out = applyQualityControl(reading({ solarRadiation: 1400, temperature: 60, windSpeed: 6, windGust: 9 }));
    expect(out.reading.windSpeed).toBe(6);
    expect(out.reading.windGust).toBe(9);
    expect(out.windSpeedRaw).toBeNull();
    expect(out.windGustRaw).toBeNull();
  });

  it('accumulates with the wind flags instead of replacing them', () => {
    // One reading can be wrong in several ways at once, and the bitmask has to
    // carry all of them so a per-station count stays honest. Four here, not
    // three: a 50 m/s gust over a 5 m/s mean trips the absolute cap AND the
    // ratio, which is the bitmask doing exactly what it is for.
    const out = applyQualityControl(reading({ windGust: 50, solarRadiation: 1400, temperature: 70 }));
    expect(out.qcFlag & QC_GUST_ABSOLUTE).toBeTruthy();
    expect(out.qcFlag & QC_GUST_RATIO).toBeTruthy();
    expect(out.qcFlag & QC_SOLAR_IMPOSSIBLE).toBeTruthy();
    expect(out.qcFlag & QC_TEMP_IMPLAUSIBLE).toBeTruthy();
    expect(describeQcFlag(out.qcFlag)).toHaveLength(4);
  });

  it('returns the very same object when nothing was wrong', () => {
    // Cheap guarantee that the common path allocates nothing and that no field
    // is being rewritten by accident.
    const r = reading();
    expect(applyQualityControl(r).reading).toBe(r);
  });
});

describe('the cycle summary — because a nulled column says nothing on its own', () => {
  const controlledOf = (rs: NormalizedReading[]) => rs.map((r) => applyQualityControl(r));

  it('stays silent on a clean cycle, which is most of them', () => {
    const s = summariseQualityControl(controlledOf([reading(), reading({ stationId: 'b' })]));
    expect(s.corrected).toBe(0);
    expect(describeQualityControl(s)).toBeNull();
  });

  it('counts every reason and names the station behind a suspect instrument', () => {
    const s = summariseQualityControl(controlledOf([
      reading({ stationId: 'wu_bad', solarRadiation: 1500 }),
      reading({ stationId: 'nt_wet', temperature: 20, dewPoint: 25 }),
      reading({ stationId: 'ok' }),
    ]));
    expect(s.corrected).toBe(2);
    expect(s.byReason['solar above what reaches this latitude']).toBe(1);
    expect(s.byReason['dew point above air temperature']).toBe(1);
    expect(s.suspectStations).toEqual(['wu_bad', 'nt_wet']);
    expect(describeQualityControl(s)).toContain('check: wu_bad, nt_wet');
  });

  it('counts a rough gust without naming it, so the log does not drown', () => {
    // Cup anemometers throw spurious peaks constantly; that is the filter doing
    // its ordinary job, not an instrument to go and inspect. Naming these would
    // bury the ones that matter under noise every single cycle.
    const s = summariseQualityControl(controlledOf([
      reading({ stationId: 'skyx_gusty', windGust: 40 }),
    ]));
    expect(s.corrected).toBe(1);
    expect(s.suspectStations).toEqual([]);
    expect(describeQualityControl(s)).not.toContain('check:');
  });

  it('lists a station once however many ways its reading was wrong', () => {
    const s = summariseQualityControl(controlledOf([
      reading({ stationId: 'broken', solarRadiation: 1500, temperature: 80 }),
    ]));
    expect(s.corrected).toBe(1);
    expect(s.suspectStations).toEqual(['broken']);
  });

  it('caps the names so one broken source cannot flood the line', () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      reading({ stationId: `st_${i}`, solarRadiation: 1500 }));
    const s = summariseQualityControl(controlledOf(many));
    expect(s.corrected).toBe(20);
    expect(s.suspectStations).toHaveLength(MAX_NAMED_STATIONS);
  });

  it('puts the commonest reason first, which is what a tired eye reads', () => {
    const s = summariseQualityControl(controlledOf([
      reading({ stationId: 'a', temperature: 90 }),
      reading({ stationId: 'b', temperature: 90 }),
      reading({ stationId: 'c', solarRadiation: 1500 }),
    ]));
    expect(describeQualityControl(s)!).toMatch(/^QC corrected 3 readings: 2 temperature/);
  });
});

describe('keepCorroboratedGusts — a gale at a sheltered site is not a spike', () => {
  // Sanxenxo, 10-nov-2026: mean 4 m/s, gust 15 m/s (29 kt) while the island and the cape gusted 20 m/s.
  const COORDS: Record<string, { lat: number; lon: number }> = {
    mg_sheltered: { lat: 42.40, lon: -8.80 },
    mg_island: { lat: 42.38, lon: -8.93 },   // ~11 km
    mg_cape: { lat: 42.34, lon: -8.83 },     // ~7 km
    mg_far: { lat: 43.30, lon: -8.00 },      // ~120 km
    nt_alone: { lat: 42.45, lon: -8.70 },
  };
  const coordsOf = (id: string) => COORDS[id];
  const at = (min: number) => new Date(Date.UTC(2026, 10, 10, 9, min));
  const qc = (stationId: string, windSpeed: number, windGust: number, min = 0) =>
    applyQualityControl(reading({ stationId, windSpeed, windGust, timestamp: at(min) }));
  const sheltered = () => qc('mg_sheltered', 4, 15);

  it('the ratio test alone drops it', () => {
    const q = sheltered();
    expect(q.qcFlag & QC_GUST_RATIO).toBeTruthy();
    expect(q.reading.windGust).toBeNull();
    expect(q.windGustRaw).toBe(15);
  });

  it('two neighbours measuring as much give it back, marked', () => {
    const [q] = keepCorroboratedGusts([sheltered(), qc('mg_island', 14, 20, 10), qc('mg_cape', 12, 13)], coordsOf);
    expect(q.reading.windGust).toBe(15);
    expect(q.windGustRaw).toBeNull();
    expect(q.qcFlag).toBe(QC_GUST_RATIO_CORROBORATED);
    expect(describeQcFlag(q.qcFlag)).toEqual(['gust above ratio kept, neighbours measured as much']);
  });

  it('one neighbour is not enough, nor are two that are weaker, far away or from another hour', () => {
    const stays = (others: ReturnType<typeof qc>[]) =>
      expect(keepCorroboratedGusts([sheltered(), ...others], coordsOf)[0].reading.windGust).toBeNull();
    stays([qc('mg_island', 14, 20)]);
    stays([qc('mg_island', 8, 11), qc('mg_cape', 8, 11.9)]);            // under 80 % of 15
    stays([qc('mg_island', 14, 20), qc('mg_far', 14, 20)]);
    stays([qc('mg_island', 14, 20, 20), qc('mg_cape', 12, 18, -20)]);   // 20 min away
  });

  it('a gust that was itself dropped never vouches, so two spikes do not rescue each other', () => {
    const out = keepCorroboratedGusts([sheltered(), qc('mg_island', 4, 15), qc('mg_cape', 4, 15)], coordsOf);
    expect(out.every((q) => q.reading.windGust === null)).toBe(true);
  });

  it('leaves the absolute cap and the stations without coordinates as they were', () => {
    const over = qc('mg_sheltered', 10, MAX_PLAUSIBLE_GUST_MS + 1);
    expect(keepCorroboratedGusts([over, qc('mg_island', 30, 45), qc('mg_cape', 30, 45)], coordsOf)[0].reading.windGust).toBeNull();
    const unknown = qc('nt_nowhere', 4, 15);
    expect(keepCorroboratedGusts([unknown, qc('mg_island', 14, 20), qc('mg_cape', 12, 18)], coordsOf)[0].reading.windGust).toBeNull();
  });

  it('does not touch a clean reading', () => {
    const clean = qc('mg_island', 14, 20);
    expect(keepCorroboratedGusts([clean, sheltered()], coordsOf)[0]).toBe(clean);
  });
});

describe('dropIsolatedTemperatureJumps — the two ends of a probe failure', () => {
  const COORDS: Record<string, { lat: number; lon: number }> = {
    mg_probe: { lat: 43.069, lon: -8.412 },
    mg_a: { lat: 43.125, lon: -8.279 },
    mg_b: { lat: 43.009, lon: -8.561 },
    nt_c: { lat: 43.15, lon: -8.45 },
    mg_far: { lat: 42.12, lon: -7.34 }, // over 100 km away
  };
  const coordsOf = (id: string) => COORDS[id];
  const at = (hhmm: string) => new Date(`2026-12-21T${hhmm}:00Z`);
  const one = (stationId: string, hhmm: string, temperature: number | null, humidity: number | null = 95) =>
    applyQualityControl(reading({ stationId, timestamp: at(hhmm), temperature, humidity, dewPoint: null }));
  /** One cycle after another, with the state carried over. Returns what each cycle stored for the probe. */
  const run = (cycles: ReturnType<typeof one>[][], start: ReadonlyMap<string, LastGoodTemperature> = new Map()) => {
    let state = start;
    return cycles.map((c) => {
      const r = dropIsolatedTemperatureJumps(c, state, coordsOf);
      state = r.lastGood;
      return r.batch.find((q) => q.reading.stationId === 'mg_probe');
    });
  };
  const zone = (hhmm: string, temp: number) => [one('mg_a', hhmm, temp), one('mg_b', hhmm, temp + 0.8), one('nt_c', hhmm, temp - 0.5)];

  it('Ordes, 21-dec-2026: drops the way in and the way out, and takes the first good one back', () => {
    const out = run([
      [one('mg_probe', '07:10', 7.81, 100), ...zone('07:10', 7.5)],
      [one('mg_probe', '07:20', -14.28, 58), ...zone('07:20', 7.6)],
      ...['07:30', '08:20', '09:10', '10:00', '10:30'].map((h) => [one('mg_probe', h, -39.5, 4), ...zone(h, 8.4)]),
      [one('mg_probe', '10:40', -22.82, 39), ...zone('10:40', 9)],
      [one('mg_probe', '10:50', 9.31, 100), ...zone('10:50', 9.1)],
    ]);
    expect(out.map((q) => q?.reading.temperature)).toEqual([7.81, null, null, null, null, null, null, null, 9.31]);
    expect(out[1]?.qcFlag).toBe(QC_TEMP_JUMP);
    expect(out[1]?.reading.humidity).toBeNull();
    expect(out[2]?.qcFlag).toBe(QC_TEMP_IMPLAUSIBLE);
    expect(out[7]?.qcFlag).toBe(QC_TEMP_JUMP);
  });

  it('says what it dropped, because the value is kept nowhere else', () => {
    const first = dropIsolatedTemperatureJumps([one('mg_probe', '07:10', 7.81), ...zone('07:10', 7.5)], new Map(), coordsOf);
    const second = dropIsolatedTemperatureJumps([one('mg_probe', '07:20', -14.28, 58), ...zone('07:20', 7.6)], first.lastGood, coordsOf);
    expect(second.dropped).toEqual([{ stationId: 'mg_probe', temp: -14.28, lastGood: 7.81 }]);
  });

  it('keeps a jump the neighbours measured: a valley losing its fog in an hour (Lamas de Mouro)', () => {
    const out = run([
      [one('mg_probe', '09:00', 3.8), ...zone('09:00', 6)],
      [one('mg_probe', '10:00', 12.4, 60), ...zone('10:00', 11)],
    ]);
    expect(out[1]?.reading.temperature).toBe(12.4);
    expect(out[1]?.qcFlag).toBe(QC_OK);
  });

  it('keeps the outflow of a storm that hit this station first: colder and wetter (14-jun-2026)', () => {
    const out = run([
      [one('mg_probe', '15:18', 28.6, 56), ...zone('15:18', 31)],
      [one('mg_probe', '15:33', 19, 86), ...zone('15:33', 31)],
    ]);
    expect(out[1]?.reading.temperature).toBe(19);
  });

  it('a change that reaches several stations in the same cycle vouches for itself', () => {
    const out = run([
      [one('mg_probe', '15:00', 30), ...zone('15:00', 30)],
      [one('mg_probe', '15:10', 20, 80), ...zone('15:10', 20)],
    ]);
    expect(out[1]?.reading.temperature).toBe(20);
  });

  it('never judges without something to compare with: cold start, few neighbours, no place, a long silence', () => {
    expect(run([[one('mg_probe', '07:20', -14.28), ...zone('07:20', 7.6)]])[0]?.reading.temperature).toBe(-14.28);
    const alone = [one('mg_a', '07:20', 7.6), one('mg_far', '07:20', 5)];
    expect(run([[one('mg_probe', '07:10', 7.8)], [one('mg_probe', '07:20', -14.28), ...alone]])[1]?.reading.temperature).toBe(-14.28);
    expect(run([[one('mg_probe', '07:10', 2)], [one('mg_probe', '12:00', 14), ...zone('12:00', 4)]])[1]?.reading.temperature).toBe(14);
    const lost = dropIsolatedTemperatureJumps([one('mg_nowhere', '07:20', -14)], new Map([['mg_nowhere', { t: at('07:10').getTime(), temp: 8, humidity: 90, seenAt: at('07:10').getTime() }]]), coordsOf);
    expect(lost.dropped).toEqual([]);
  });

  it('after a wrong start it recovers with the first good reading, instead of dropping every good one', () => {
    const out = run([
      [one('mg_probe', '07:20', -14.28), ...zone('07:20', 7.6)],
      [one('mg_probe', '07:30', 7.9, 100), ...zone('07:30', 7.7)],
    ]);
    expect(out[1]?.reading.temperature).toBe(7.9);
  });

  it('O Fieitoso, 17-dec-2026: a failure that was there at the start still gets its way out dropped', () => {
    const out = run([
      [one('mg_probe', '04:50', -39.5, 0), ...zone('04:50', 7)],
      [one('mg_probe', '05:10', -23.8, 34), ...zone('05:10', 7)],
      [one('mg_probe', '05:20', 7.69, 100), ...zone('05:20', 7)],
    ]);
    expect(out.map((q) => q?.reading.temperature)).toEqual([null, null, 7.69]);
  });

  it('with nothing known, an odd reading is trusted again an hour after the last impossible one', () => {
    const out = run([
      [one('mg_probe', '04:50', -39.5, 0), ...zone('04:50', 7)],
      [one('mg_probe', '05:10', -3, 80), ...zone('05:10', 7)],
      [one('mg_probe', '06:00', -3, 80), ...zone('06:00', 7)],
    ]);
    expect(out.map((q) => q?.reading.temperature)).toEqual([null, null, -3]);
  });

  it('Lourizán, 10-nov-2026: the humidity on the way into a failure goes, even with the temperature empty', () => {
    let state: ReadonlyMap<string, LastGoodTemperature> = new Map();
    const humidities = ([['13:40', 16.7, 82], ['14:20', null, 24], ['14:30', null, 4], ['16:20', null, 4], ['19:10', 16.45, 75]] as const).map(([h, temp, rh]) => {
      const r = dropIsolatedTemperatureJumps([one('mg_probe', h, temp, rh), ...zone(h, 16)], state, coordsOf);
      state = r.lastGood;
      return r.batch[0].reading.humidity;
    });
    expect(humidities).toEqual([82, null, null, null, 75]);
  });

  it('a station that comes back without its thermometer gets its humidity back within the hour', () => {
    const out = run([
      [one('mg_probe', '07:10', 7.8, 96), ...zone('07:10', 7.5)],
      [one('mg_probe', '07:20', -39.5, 4), ...zone('07:20', 7.5)],
      [one('mg_probe', '07:30', null, 90), ...zone('07:30', 7.5)],
      [one('mg_probe', '08:20', null, 91), ...zone('08:20', 7.5)],
      [one('mg_probe', '08:30', null, 92), ...zone('08:30', 7.5)],
    ]);
    expect(out.map((q) => q?.reading.humidity)).toEqual([96, null, null, null, 92]);
  });

  it('Lourizán, 24-nov-2026: after hours of silence a 14 % with no temperature is still the failure', () => {
    const out = run([
      [one('mg_probe', '02:00', 9.6, 88), ...zone('02:00', 9)],
      [one('mg_probe', '04:50', null, 14), ...zone('04:50', 9)],
    ]);
    expect(out.map((q) => q?.reading.humidity)).toEqual([88, null]);
  });

  it('a gap in the thermometer alone keeps its humidity', () => {
    const out = run([
      [one('mg_probe', '07:10', 7.8, 96), ...zone('07:10', 7.5)],
      [one('mg_probe', '07:20', null, 94), ...zone('07:20', 7.5)],
      [one('mg_probe', '12:20', null, 60), ...zone('12:20', 11)], // five hours on, the air has dried: nothing to compare with
    ]);
    expect(out.map((q) => q?.reading.humidity)).toEqual([96, 94, 60]);
  });

  it('a station that never had a thermometer is left alone', () => {
    const first = dropIsolatedTemperatureJumps([one('mg_probe', '07:10', null, 90), ...zone('07:10', 7.5)], new Map(), coordsOf);
    const second = dropIsolatedTemperatureJumps([one('mg_probe', '07:20', null, 40), ...zone('07:20', 7.5)], first.lastGood, coordsOf);
    expect(second.batch[0].reading.humidity).toBe(40);
  });

  describe('a humidity that fails alone, with a good temperature', () => {
    // 24 stations around Lourizán at its height, and four on the hills above.
    const placeOf = (id: string) => {
      if (id === 'mg_probe') return { lat: 42.409, lon: -8.664, alt: 52 };
      const n = Number(id.split('_')[1]);
      return { lat: 42.409 + (n % 5) * 0.02, lon: -8.664 + (n % 7) * 0.02, alt: id.startsWith('hill') ? 600 : 10 + n * 3 };
    };
    const around = (hhmm: string, humidity: number, count = 24, dry = 0) => [
      ...Array.from({ length: count }, (_, i) => one(`mg_${i}`, hhmm, 15.5, i < dry ? 12 : humidity)),
      ...Array.from({ length: 4 }, (_, i) => one(`hill_${i}`, hhmm, 12, 8)),
    ];
    const humidities = (cycles: [string, number | null, number | null, ReturnType<typeof around>][], place: typeof placeOf | ((id: string) => { lat: number; lon: number }) = placeOf) => {
      let state: ReadonlyMap<string, LastGoodTemperature> = new Map();
      return cycles.map(([hhmm, temp, humidity, others]) => {
        const r = dropIsolatedTemperatureJumps([one('mg_probe', hhmm, temp, humidity), ...others], state, place);
        state = r.lastGood;
        return [r.batch[0].reading.temperature, r.batch[0].reading.humidity];
      });
    };

    it('Lourizán, 13-nov-2026: hours without humidity, then 5 % among neighbours at 98 %, then back at 100 %', () => {
      expect(humidities([
        ['09:10', 15.3, null, around('09:10', 98)],
        ['09:30', 15.7, 5, around('09:30', 98)],
        ['11:40', 15.7, 5, around('11:40', 98)],
        ['12:10', 15.6, 13, around('12:10', 98)],
        ['12:20', 15.4, 100, around('12:20', 98)],
      ])).toEqual([[15.3, null], [15.7, null], [15.7, null], [15.6, null], [15.4, 100]]);
    });

    it('Lourizán, 10-nov-2026: 72 % and ten minutes later 24 %, marked with its reason', () => {
      const first = dropIsolatedTemperatureJumps([one('mg_probe', '13:50', 16.7, 72), ...around('13:50', 90)], new Map(), placeOf);
      const second = dropIsolatedTemperatureJumps([one('mg_probe', '14:10', 16.25, 24), ...around('14:10', 90)], first.lastGood, placeOf);
      expect(second.batch[0].reading.humidity).toBeNull();
      expect(second.batch[0].reading.dewPoint).toBeNull();
      expect(second.batch[0].qcFlag).toBe(QC_HUMIDITY_IMPLAUSIBLE);
      expect(second.dropped).toEqual([]);
    });

    it('keeps dry air that a few neighbours feel too, and one that dries little by little', () => {
      expect(humidities([['13:50', 16, 70, around('13:50', 80)], ['14:00', 20, 14, around('14:00', 80, 24, 2)]])[1]).toEqual([20, 14]);
      expect(humidities([['13:50', 20, 45, around('13:50', 80)], ['14:00', 21, 28, around('14:00', 80)]])[1]).toEqual([21, 28]);
    });

    it('does not judge without enough neighbours at its height, without its height, or on the first reading', () => {
      const flat = (id: string) => ({ lat: placeOf(id).lat, lon: placeOf(id).lon });
      expect(humidities([['13:50', 16, 70, around('13:50', 90, 19)], ['14:00', 16, 14, around('14:00', 90, 19)]])[1]).toEqual([16, 14]);
      expect(humidities([['13:50', 16, 70, around('13:50', 90)], ['14:00', 16, 14, around('14:00', 90)]], flat)[1]).toEqual([16, 14]);
      expect(humidities([['14:00', 16, 14, around('14:00', 90)]])[0]).toEqual([16, 14]);
    });
  });

  it('the same reading sent again gets the same answer, and an older one that arrives late moves nothing', () => {
    const good = [one('mg_probe', '07:10', 7.81), ...zone('07:10', 7.5)];
    const bad = [one('mg_probe', '07:20', -14.28, 58), ...zone('07:20', 7.6)];
    const out = run([good, good, bad, bad, [one('mg_probe', '06:00', 7), ...zone('07:20', 7.6)], bad]);
    expect(out.map((q) => q?.reading.temperature)).toEqual([7.81, 7.81, null, null, 7, null]);
  });

  it('returns the batch as it came when there was nothing to drop', () => {
    const batch = [one('mg_probe', '07:10', 7.81), ...zone('07:10', 7.5)];
    expect(dropIsolatedTemperatureJumps(batch, new Map(), coordsOf).batch).toBe(batch);
  });
});
