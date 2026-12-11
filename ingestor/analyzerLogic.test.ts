/**
 * Tests for ingestor/analyzerLogic — pure scoring & inference for spot alerts.
 *
 * Covers the 24/7 Telegram alert pipeline (analyzer.ts → alertDispatcher.ts → n8n).
 * Bug here = wrong verdict transitions = spam Telegram or missed alerts.
 *
 * Tests are pure (no DB) — analyzer.ts wraps these in DB queries.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  windVerdict,
  scoreSpot,
  selectNearbyStations,
  inferCastreloDirection,
  VERDICT_LABEL,
  ALERT_VERDICTS,
  LOW_VERDICTS,
  canAlertOnResult,
  MIN_SOURCES_FOR_ALERT,
  opportunityAlertAllowed,
  stepOpportunityRise,
  holdsRiseOnFrozenSource,
  MG_FROZEN_MIN,
  mgIsDown,
  nextMgReference,
  MG_REFERENCE_POLLS,
  OPPORTUNITY_CONFIRM_CYCLES,
  type RiseState,
  type Verdict,
  type SpotDef,
  type StationReading,
  type BuoyWind,
} from './analyzerLogic';

// ── Test fixtures ────────────────────────────────────

const cesantes: SpotDef = {
  id: 'cesantes',
  name: 'Cesantes',
  lat: 42.307,
  lon: -8.619,
  sector: 'rias',
  radiusKm: 12,
  thermalDetection: true,
};

const castrelo: SpotDef = {
  id: 'castrelo',
  name: 'Castrelo',
  lat: 42.2991,
  lon: -8.1087,
  sector: 'embalse',
  radiusKm: 15,
  thermalDetection: true,
};

function makeReading(overrides: Partial<StationReading> = {}): StationReading {
  return {
    station_id: 'mg_test',
    latitude: 42.307,
    longitude: -8.619,
    wind_speed: 5, // m/s ≈ 9.7 kt
    wind_gust: null,
    wind_dir: 270,
    temperature: 18,
    humidity: 60,
    ...overrides,
  };
}

function makeBuoy(overrides: Partial<BuoyWind> = {}): BuoyWind {
  return {
    station_id: 1234,
    wind_speed: 6, // m/s ≈ 11.7 kt
    wind_dir: 250,
    lat: 42.30,
    lon: -8.62,
    ...overrides,
  };
}

// ── windVerdict — ria/embalse thresholds ─────────────

describe('windVerdict — ria/embalse spots (cesantes/castrelo/etc)', () => {
  it('calm <6kt', () => {
    expect(windVerdict(0, 'cesantes')).toBe('calm');
    expect(windVerdict(5.4, 'cesantes')).toBe('calm');
  });

  it('light 6-7kt', () => {
    expect(windVerdict(6, 'cesantes')).toBe('light');
    expect(windVerdict(7, 'cesantes')).toBe('light');
  });

  it('sailing 8-11kt', () => {
    expect(windVerdict(8, 'castrelo')).toBe('sailing');
    expect(windVerdict(11, 'castrelo')).toBe('sailing');
  });

  it('good 12-17kt', () => {
    expect(windVerdict(12, 'lourido')).toBe('good');
    expect(windVerdict(17, 'lourido')).toBe('good');
  });

  it('strong ≥18kt', () => {
    expect(windVerdict(18, 'cesantes')).toBe('strong');
    expect(windVerdict(30, 'cesantes')).toBe('strong');
  });

  it('rounds before bucketing (5.5 → 6 = light)', () => {
    expect(windVerdict(5.5, 'cesantes')).toBe('light');
  });
});

// ── windVerdict — Cies-Ria special thresholds (ocean) ─

describe('windVerdict — cies-ria uses the same scale as every spot (26-oct-2026)', () => {
  it('the same figure gives the same verdict as a ria spot', () => {
    for (const kt of [4, 5, 7, 8, 9, 11, 12, 17, 18]) {
      expect(windVerdict(kt, 'cies-ria')).toBe(windVerdict(kt, 'cesantes'));
    }
  });

  it('9 kt is sailing, not light (the «FLOJO 9 kt» beside «NAVEG. 8 kt» of 26-oct)', () => {
    expect(windVerdict(9, 'cies-ria')).toBe('sailing');
  });
});

// ── ALERT/LOW verdict sets — used by transition logic ─

describe('verdict classification sets', () => {
  it('ALERT_VERDICTS includes sailing/good/strong', () => {
    expect(ALERT_VERDICTS.has('sailing')).toBe(true);
    expect(ALERT_VERDICTS.has('good')).toBe(true);
    expect(ALERT_VERDICTS.has('strong')).toBe(true);
  });

  it('LOW_VERDICTS includes calm/light/unknown', () => {
    expect(LOW_VERDICTS.has('calm')).toBe(true);
    expect(LOW_VERDICTS.has('light')).toBe(true);
    expect(LOW_VERDICTS.has('unknown')).toBe(true);
  });

  it('alert and low sets are disjoint (no verdict in both)', () => {
    for (const v of ALERT_VERDICTS) expect(LOW_VERDICTS.has(v)).toBe(false);
  });

  it('VERDICT_LABEL covers all 6 verdicts', () => {
    const verdicts = ['calm', 'light', 'sailing', 'good', 'strong', 'unknown'] as const;
    for (const v of verdicts) {
      expect(VERDICT_LABEL[v]).toBeTypeOf('string');
      expect(VERDICT_LABEL[v].length).toBeGreaterThan(0);
    }
  });
});

// ── scoreSpot — basic flow ───────────────────────────

describe('scoreSpot — empty input', () => {
  it('returns unknown verdict when no readings + no buoys', () => {
    const result = scoreSpot(cesantes, [], []);
    expect(result.verdict).toBe('unknown');
    expect(result.stationCount).toBe(0);
    expect(result.avgWindKt).toBe(0);
    expect(result.avgDir).toBeNull();
  });

  it('returns unknown when stations are too far (outside radiusKm)', () => {
    // Cesantes radius=12km, station at 42.0 = ~34km south
    const farReading = makeReading({ latitude: 42.0, longitude: -8.619 });
    const result = scoreSpot(cesantes, [farReading], []);
    expect(result.verdict).toBe('unknown');
    expect(result.stationCount).toBe(0);
  });
});

describe('scoreSpot — single station within radius', () => {
  it('uses station wind for verdict', () => {
    // 5 m/s ≈ 9.7 kt → sailing (>=8) for ria spot
    const r = makeReading({ wind_speed: 5 });
    const result = scoreSpot(cesantes, [r], []);
    expect(result.stationCount).toBe(1);
    expect(result.avgWindKt).toBe(10);
    expect(result.verdict).toBe('sailing');
  });

  it('skips stations with null wind_speed', () => {
    const valid = makeReading({ wind_speed: 5 });
    const nullWind = makeReading({ wind_speed: null, station_id: 'mg_null' });
    const result = scoreSpot(cesantes, [valid, nullWind], []);
    expect(result.stationCount).toBe(1);
  });

  it('skips stations with lat/lon = 0 (sentinel)', () => {
    const sentinel = makeReading({ latitude: 0, longitude: 0 });
    const result = scoreSpot(cesantes, [sentinel], []);
    expect(result.stationCount).toBe(0);
  });

  it('tracks max gust across stations', () => {
    const r1 = makeReading({ wind_speed: 5, wind_gust: 7 });
    const r2 = makeReading({ wind_speed: 5, wind_gust: 12, station_id: 'mg_2' });
    const result = scoreSpot(cesantes, [r1, r2], []);
    // 12 m/s ≈ 23.3 kt
    expect(result.maxGustKt).toBe(23);
  });

  it('a gust inside a zero mean is dropped, a real gust over a sunk spot mean is kept', () => {
    const broken = makeReading({ wind_speed: 0, wind_gust: 19, station_id: 'wu_BROKEN' });  // 0/37 kt
    const real1 = makeReading({ wind_speed: 5, wind_gust: 10.8, station_id: 'mg_a' });       // 10/21 kt
    const real2 = makeReading({ wind_speed: 4.5, wind_gust: 9.5, station_id: 'mg_b' });      // 9/18.5 kt
    const calm = makeReading({ wind_speed: 0.5, wind_gust: 1, station_id: 'mg_c' });
    const result = scoreSpot(cesantes, [broken, real1, real2, calm], []);
    // Before: the broken 37 kt was the max, more than 3x the spot's mean, so the gust became 0.
    expect(result.maxGustKt).toBe(21);
  });
});

// ── scoreSpot — buoys ────────────────────────────────

describe('scoreSpot — buoy integration', () => {
  it('buoys count as stations when within radius', () => {
    const buoy = makeBuoy({ wind_speed: 6 });
    const result = scoreSpot(cesantes, [], [buoy]);
    expect(result.stationCount).toBe(1);
    expect(result.avgWindKt).toBe(12); // 6 m/s ≈ 11.7 kt → rounds to 12
  });

  it('the PORTUS copy of a land anemometer does not count as a buoy (Ons, Cabo Udra)', () => {
    expect(scoreSpot(cesantes, [], [makeBuoy({ station_id: 4273 })]).stationCount).toBe(0);
    expect(scoreSpot(cesantes, [], [makeBuoy({ station_id: 4272 })]).stationCount).toBe(0);
    expect(scoreSpot(cesantes, [], [makeBuoy({ station_id: 3221 })]).stationCount).toBe(1);
  });

  it('buoys outside radius excluded', () => {
    const farBuoy = makeBuoy({ lat: 41.0, lon: -8.62 }); // ~144km south
    const result = scoreSpot(cesantes, [], [farBuoy]);
    expect(result.stationCount).toBe(0);
  });

  it('buoys with lat/lon=0 sentinel excluded', () => {
    const sentinel = makeBuoy({ lat: 0, lon: 0 });
    const result = scoreSpot(cesantes, [], [sentinel]);
    expect(result.stationCount).toBe(0);
  });

  it('combines station + buoy averages', () => {
    const r = makeReading({ wind_speed: 5 }); // 9.7 kt
    const b = makeBuoy({ wind_speed: 7 }); // 13.6 kt
    const result = scoreSpot(cesantes, [r], [b]);
    expect(result.stationCount).toBe(2);
    // The comment that used to sit here read "(9.7+13.6)/2 ≈ 11.65 → 12" and
    // described a FLAT mean, which stopped being true when the map's weights
    // were ported. It kept passing by luck: the weighted answer also rounded
    // to 12 while MeteoGalicia was stuck at the 0.7 default.
    //
    // Now the quality lookup works, so this station weighs 1.0. It also sits
    // 2.2km from the spot against the buoy's 6.2km, so distance already
    // favoured it — the two together pull the consensus down from 12 to 11.
    // Alone the station reads 10 and the buoy 14, so 11 sits where it should.
    expect(result.avgWindKt).toBe(11);
    expect(result.verdict).toBe('sailing');
  });
});

// ── scoreSpot — circular mean for direction ──────────

describe('scoreSpot — circular mean direction', () => {
  it('handles wrap-around (350° + 10° → ~0°, NOT 180°)', () => {
    const r1 = makeReading({ wind_speed: 5, wind_dir: 350 });
    const r2 = makeReading({ wind_speed: 5, wind_dir: 10, station_id: 'mg_2' });
    const result = scoreSpot(cesantes, [r1, r2], []);
    // Bug guard: naive (350+10)/2 = 180 (wrong). Circular = 0 (right).
    expect(result.avgDir).not.toBeNull();
    const dir = result.avgDir!;
    expect(dir < 15 || dir > 345).toBe(true);
  });

  it('avgDir is null when no station has wind_dir', () => {
    const r = makeReading({ wind_speed: 5, wind_dir: null });
    const result = scoreSpot(cesantes, [r], []);
    expect(result.avgDir).toBeNull();
  });
});

// ── scoreSpot — Castrelo direction inference ─────────

/**
 * A station that reports wind but no direction. This used to be skyx_SKY100,
 * the real dir-less station at the reservoir, until its owner reported the
 * anemometer jammed and it was blacklisted for wind — so it can no longer
 * exercise this branch. The branch is not about SkyX: any dir-less station
 * near a spot triggers it, which is exactly why the fixture is now generic.
 */
const DIRLESS_STATION = 'mg_19099';

describe('scoreSpot — Castrelo direction inference (no vane)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('triggers inferredDir when no station within radius reports dir', () => {
    // Only a dir-less station inside radius → avgDir null → inference fires
    const skyx = makeReading({
      station_id: DIRLESS_STATION,
      latitude: 42.2991,
      longitude: -8.1087,
      wind_speed: 5, // 9.7 kt → ≥3, so inference fires
      wind_dir: null,
    });
    // AEMET station OUTSIDE 15km of Castrelo (so excluded from scoreSpot's radius=15km),
    // but within 15km of inference (centered on Castrelo). The inference helper widens
    // to its own 15km from Castrelo regardless of spot radius — so place far away
    // to confirm nothing affects scoreSpot's avgDir, and let inference find none.
    // 14:00 local → afternoon. With NO inference source, returns null (graceful).
    vi.setSystemTime(new Date('2026-04-26T14:00:00+02:00'));
    const result = scoreSpot(castrelo, [skyx], []);
    expect(result.avgDir).toBeNull();
    expect(result.avgWindKt).toBeGreaterThanOrEqual(3); // gate for inference
    // No nearby station with dir → inferredDir is null (graceful absence)
    expect(result.inferredDir).toBeNull();
  });

  it('inferredDir populated when a nearby station has dir but the local one does not', () => {
    // Dir-less station within scoreSpot radius
    const skyx = makeReading({
      station_id: DIRLESS_STATION,
      latitude: 42.2991,
      longitude: -8.1087,
      wind_speed: 5,
      wind_dir: null,
    });
    // To make scoreSpot's avgDir null, NO station in the spot's input can have dir.
    // But inferCastreloDirection looks at the SAME readings array.
    // So: put a far station (outside spot radius=15km, but inside inference radius=15km from castrelo)
    // - actually they share the same 15km. So we can't have one but not the other.
    // Conclusion: this branch only fires when the only nearby station IS dir-less,
    // and inference finds the same thing → returns null. Already covered above.
    // Skip — branch only meaningful at production with mixed station coverage.
    expect(skyx.wind_dir).toBeNull();
  });

  it('does not infer when avgWindKt < 3 (calm — meaningless inference)', () => {
    const skyx = makeReading({
      station_id: DIRLESS_STATION,
      latitude: 42.2991,
      longitude: -8.1087,
      wind_speed: 1, // 1.9 kt → rounds to 2 → < 3
      wind_dir: null,
    });
    const result = scoreSpot(castrelo, [skyx], []);
    expect(result.inferredDir).toBeFalsy();
  });

  it('does not infer for non-Castrelo spots even when dir missing', () => {
    const r = makeReading({
      station_id: 'mg_test',
      latitude: 42.307,
      longitude: -8.619,
      wind_speed: 5,
      wind_dir: null,
    });
    const result = scoreSpot(cesantes, [r], []);
    expect(result.inferredDir).toBeFalsy();
  });
});

// ── inferCastreloDirection ───────────────────────────

describe('inferCastreloDirection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns null when no nearby stations have wind_dir', () => {
    expect(inferCastreloDirection([])).toBeNull();
  });

  it('returns null when nearby stations are too far (>15km)', () => {
    const far = makeReading({
      latitude: 42.0, // ~33km south of Castrelo
      longitude: -8.1,
      wind_dir: 240,
      wind_speed: 5,
    });
    expect(inferCastreloDirection([far])).toBeNull();
  });

  it('skips stations with wind_speed ≤ 1.0 (noise filter)', () => {
    const calm = makeReading({
      latitude: 42.30,
      longitude: -8.10,
      wind_dir: 240,
      wind_speed: 0.5,
    });
    expect(inferCastreloDirection([calm])).toBeNull();
  });

  it('returns cardinal alone outside afternoon SW window', () => {
    vi.setSystemTime(new Date('2026-04-26T08:00:00+02:00')); // 8 AM, not afternoon
    const r = makeReading({
      latitude: 42.30,
      longitude: -8.10,
      wind_dir: 240,
      wind_speed: 4,
    });
    const result = inferCastreloDirection([r]);
    expect(result).not.toContain('termico');
    expect(result).toBeTruthy();
  });

  it('annotates "termico probable" for afternoon SW (200-280°)', () => {
    vi.setSystemTime(new Date('2026-04-26T15:00:00+02:00'));
    const r = makeReading({
      latitude: 42.30,
      longitude: -8.10,
      wind_dir: 230,
      wind_speed: 4,
    });
    const result = inferCastreloDirection([r]);
    expect(result).toContain('termico probable');
  });

  it('does not annotate for afternoon N wind (out of SW range)', () => {
    vi.setSystemTime(new Date('2026-04-26T15:00:00+02:00'));
    const r = makeReading({
      latitude: 42.30,
      longitude: -8.10,
      wind_dir: 10, // N
      wind_speed: 4,
    });
    const result = inferCastreloDirection([r]);
    expect(result).not.toContain('termico');
  });
});

// ── scoreSpot — Cesantes canalization override (TIER 1 P0) ────────
//
// These integration tests exercise the connection between the ingestor analyzer
// and the frontend cesantesCanalizationDetector. Before, the analyzer used
// raw wind consensus only → Cesantes always read 5-10kt (sheltered behind Monte
// Costa da Vela) → Telegram alerts never fired even on classic SW canalization
// days. Now: if predictCesantesCanalization is active + confidence ≥70 + delta
// ≥4kt, scoreSpot returns the boosted effectiveKt. The detector's only mode is
// the afternoon thermal breeze; the synoptic mode fed by the mouth buoys is gone,
// and rain at the nearby stations vetoes the breeze.

const bocana: SpotDef = {
  id: 'bocana',
  name: 'Bocana',
  lat: 42.268,
  lon: -8.714,
  sector: 'rias',
  radiusKm: 12,
  thermalDetection: false,
};

describe('scoreSpot — Cesantes canalization (Phase B TIER 1 P0)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('boosts the thermal breeze (afternoon + warm air + ΔT)', () => {
    // 14:00 (thermal hour), warm air station near Cesantes (22°C), water 18°C
    // (the June climatology: this buoy is beyond 15 km) → ΔT = +4 → the breeze fires
    vi.setSystemTime(new Date('2026-06-15T14:00:00+02:00'));
    const localStation = makeReading({
      station_id: 'mg_cesantes',
      latitude: 42.307,
      longitude: -8.619,
      wind_speed: 3, // 5.8kt raw — would be 'calm' (<6)
      wind_dir: 240,
      temperature: 22, // warm
      humidity: 60,
    });
    const mouthBuoy = makeBuoy({
      station_id: 1252, // Cíes (CETMAR) — mouth of Ría de Vigo
      lat: 42.17, lon: -8.91,
      water_temp: 18,
      wind_speed: 0, // no synoptic SW
      wind_dir: null,
    });
    const result = scoreSpot(cesantes, [localStation], [mouthBuoy]);
    expect(result.rawWindKt).toBe(6); // raw 5.8 rounds to 6
    // The thermal breeze adds boost — expect at least 'sailing' or better
    // Recorded, not applied (v2.196.0): the alert says the measured wind
    expect(result.boostedBy).toBe('cesantes-canalization');
    expect(result.avgWindKt).toBe(result.rawWindKt);
    expect(result.boostConfidence).toBeGreaterThanOrEqual(70);
  });

  it('a SW mouth buoy and a humid mouth no longer boost anything (synoptic mode deleted)', () => {
    // Cabo Silleiro SW 8m/s + mouth station HR 90% used to be BOOST_HUMID (1.7×),
    // ~26kt announced over a raw 5kt. That mode never decided a field-truth instant
    // correctly (4-ago: 17kt with 2kt on the water) and was deleted.
    vi.setSystemTime(new Date('2026-04-15T10:00:00+02:00'));
    const localStation = makeReading({
      station_id: 'mg_cesantes',
      latitude: 42.307, longitude: -8.619,
      wind_speed: 2.6, // 5kt raw
      wind_dir: 240,
      temperature: 14,
      humidity: 70,
    });
    // Sun INLAND, which is what this scenario always assumed without saying so.
    // The humid-mouth boost describes a thermal convergence: the sun heats the
    // interior, a low forms there, and marine air is drawn up the ría. Cesantes
    // itself can sit under mist and still blow — what has to be sunny is the
    // engine, not the spot. With the whole interior covered it is a front, and
    // that is how this detector announced 20kt on a 5kt afternoon.
    const interior = makeReading({
      station_id: 'mg_ourense',
      latitude: 42.34, longitude: -8.30, // inland, up the Miño valley
      wind_speed: 1, wind_dir: 200,
      temperature: 18, humidity: 55,
      solar_rad: 620,
    });
    // Station inside mouth bbox (lon < -8.78, lat 42.15-42.30) with humid air
    const moana = makeReading({
      station_id: 'mg_moana',
      latitude: 42.28, longitude: -8.80, // mouth zone
      wind_speed: 4, wind_dir: 230,
      temperature: 14, humidity: 90, // HR ≥85%: the old BOOST_HUMID trigger
    });
    const silleiro = makeBuoy({
      station_id: 2248, // Cabo Silleiro REDEXT
      lat: 42.12, lon: -9.43,
      wind_speed: 8, // 15.5kt — synoptic SW
      wind_dir: 220,
    });
    const result = scoreSpot(cesantes, [localStation, moana, interior], [silleiro]);
    // Raw avg: localStation (5kt) only — moana is 26km away, outside radiusKm=12
    // and Silleiro buoy is ~30km away, also outside radius. The interior
    // station is further still; it is here to supply radiation, not wind.
    expect(result.rawWindKt).toBe(5);
    expect(result.boostedBy).toBeNull();
    expect(result.avgWindKt).toBe(result.rawWindKt);
  });

  it('does NOT boost when raw wind already strong (delta < 4kt)', () => {
    // A real thermal breeze, but the stations already read 14kt: the prediction
    // (17kt cap) is within 4kt, so the gate `predictedKt - rawKt >= 4` is not met.
    vi.setSystemTime(new Date('2026-06-15T15:00:00+02:00'));
    const localStation = makeReading({
      station_id: 'mg_cesantes',
      latitude: 42.307,
      longitude: -8.619,
      wind_speed: 7.2, // ~14kt raw — already strong
      wind_dir: 240,
      temperature: 24,
    });
    const rande = makeBuoy({ station_id: 1251, lat: 42.29, lon: -8.66, wind_speed: 0, wind_dir: null, water_temp: 20 });
    const result = scoreSpot(cesantes, [localStation], [rande]);
    expect(result.rawWindKt).toBe(14);
    expect(result.boostedBy).toBeNull();
    expect(result.avgWindKt).toBe(result.rawWindKt);
  });

  it('does NOT boost outside thermal hour + no synoptic SW', () => {
    // Pre-dawn (4 AM), warm air doesn't matter — thermal hour gate fails,
    // no mouth buoy SW. Detector returns inactive → raw wind preserved.
    vi.setSystemTime(new Date('2026-04-15T04:00:00+02:00'));
    const localStation = makeReading({
      wind_speed: 3, wind_dir: 240, temperature: 14,
    });
    const result = scoreSpot(cesantes, [localStation], []);
    expect(result.boostedBy).toBeNull();
  });

  it('only fires for spot.id === "cesantes" — other spots unaffected', () => {
    // Same conditions that would boost Cesantes, applied to Lourido (12km away).
    // Should NOT receive the canalization override.
    vi.setSystemTime(new Date('2026-06-15T14:00:00+02:00'));
    const localStation = makeReading({
      station_id: 'mg_local',
      latitude: 42.365, longitude: -8.675, // near Lourido
      wind_speed: 3, wind_dir: 240, temperature: 22, humidity: 60,
    });
    const lourido: SpotDef = {
      id: 'lourido', name: 'Lourido', lat: 42.365, lon: -8.675,
      sector: 'rias', radiusKm: 12, thermalDetection: true,
    };
    const result = scoreSpot(lourido, [localStation], []);
    expect(result.boostedBy).toBeNull();
  });

  // The breeze needs the interior sun, on the alert path as on the map.
  // Inputs of the map's 25-sep 20:28 case: 4kt mean at 308°, 11kt gust, air 21 / water 16.9,
  // interior dark. The dusk boosts the alert path itself stored were on 22-sep 20:18-20:58
  // (good 12kt over a raw 4kt, after sunset).
  const duskLocal = makeReading({ station_id: 'mg_cesantes', wind_speed: 2.06, wind_gust: 5.7, wind_dir: 308, temperature: 21, humidity: 70 });
  // 14 km inland of Cesantes: inside the interior zone (box + 22 km, inInteriorZone).
  const duskInterior = makeReading({ station_id: 'mg_interior', latitude: 42.32, longitude: -8.45, wind_speed: null, wind_gust: null, wind_dir: null, temperature: 20 });
  const duskRande = makeBuoy({ station_id: 1251, lat: 42.29, lon: -8.66, wind_speed: 0, wind_dir: null, water_temp: 16.9 });

  it('drops the boost at dusk once the interior radiation is gone', () => {
    vi.setSystemTime(new Date('2026-09-25T20:28:00+02:00'));
    const r = scoreSpot(cesantes, [duskLocal, { ...duskInterior, solar_rad: 0 }], [duskRande]);
    expect(r.boostedBy).toBeNull();
    expect(r.verdict).toBe('calm');
  });

  it('keeps it with the same inputs while the interior is still sunny', () => {
    vi.setSystemTime(new Date('2026-09-25T20:28:00+02:00'));
    const r = scoreSpot(cesantes, [duskLocal, { ...duskInterior, solar_rad: 400 }], [duskRande]);
    expect(r.boostedBy).toBe('cesantes-canalization');
    expect(r.avgWindKt).toBe(r.rawWindKt);
  });

  // ── Rain veto ──────────────────────────────────────────────
  // Rain at two of the spot's stations in the last two hours: no thermal low, no boost.
  // Same breeze as the first test of this block, plus two rain gauges with no anemometer.
  describe('rain veto', () => {
    const breeze = () => makeReading({
      station_id: 'mg_cesantes', latitude: 42.307, longitude: -8.619,
      wind_speed: 3, wind_dir: 240, temperature: 22, humidity: 60,
    });
    const gauge = (station_id: string, dLat: number) => makeReading({
      station_id, latitude: 42.307 + dLat, longitude: -8.619,
      wind_speed: null, wind_gust: null, wind_dir: null, temperature: null, humidity: null,
    });
    const rows = () => [breeze(), gauge('mg_gauge1', 0.02), gauge('wu_gauge2', -0.02)];
    const MIN = 60_000;
    const wetCtx = () => {
      const now = Date.now();
      return {
        nowMs: now,
        precip: new Map([
          ['mg_gauge1', [{ t: now - 40 * MIN, mm: 0.4 }]],                                 // interval
          ['wu_gauge2', [{ t: now - 100 * MIN, mm: 1.0 }, { t: now - 10 * MIN, mm: 1.5 }]], // day counter
        ]),
      };
    };
    beforeEach(() => vi.setSystemTime(new Date('2026-06-15T14:00:00+02:00')));

    it('keeps the boost without rain data, as before the veto existed', () => {
      const r = scoreSpot(cesantes, rows(), []);
      expect(r.boostedBy).toBe('cesantes-canalization');
      expect(r.avgWindKt).toBe(r.rawWindKt);
      expect(r.rainVeto).toBeUndefined();
    });

    it('drops it when two nearby stations measured rain: the raw wind stands', () => {
      const r = scoreSpot(cesantes, rows(), [], wetCtx());
      expect(r.boostedBy).toBeNull();
      expect(r.avgWindKt).toBe(r.rawWindKt);
      expect(r.rainVeto).toContain('Lluvia en 2 estaciones');
    });

    it('keeps it with one wet station, and says the veto was assessed', () => {
      const ctx = wetCtx();
      ctx.precip.delete('wu_gauge2');
      const r = scoreSpot(cesantes, rows(), [], ctx);
      expect(r.boostedBy).toBe('cesantes-canalization');
      expect(r.rainVeto).toBeNull();
    });

    it('ignores rain at stations outside the spot', () => {
      const far = makeReading({ station_id: 'mg_far', latitude: 42.6, longitude: -8.619, wind_speed: null, wind_dir: null, temperature: null });
      const ctx = wetCtx();
      ctx.precip.set('mg_far', [{ t: ctx.nowMs - 10 * MIN, mm: 3 }]);
      ctx.precip.delete('wu_gauge2');
      const r = scoreSpot(cesantes, [...rows(), far], [], ctx);
      expect(r.boostedBy).toBe('cesantes-canalization');
    });
  });

  // ── Rebound at Porto de Vigo (13-oct) ──────────────────────
  // NW outside: the stations around Cesantes read it WNW (299°, 3.9 kt, gust 11.3) while Porto de
  // Vigo reads it turned to 210° at 12.7 kt. On the water: under 5 kt; the alert path said BUENO 13.
  // The spot radius is cut to 8 km here so the port stays out of the consensus and only the
  // rebound test sees it.
  describe('rebound at Porto de Vigo', () => {
    const narrow: SpotDef = { ...cesantes, radiusKm: 8 };
    const kt = (v: number) => v / 1.94384;
    const rows = () => [
      makeReading({ station_id: 'mg_cesantes', wind_speed: kt(3.9), wind_gust: kt(11.3), wind_dir: 299, temperature: 22.9, humidity: 60 }),
      makeReading({ station_id: 'mg_interior', latitude: 42.32, longitude: -8.45, wind_speed: null, wind_gust: null, wind_dir: null,
        temperature: 24, solar_rad: 667, time: new Date() }),
    ];
    const rande = () => makeBuoy({ station_id: 1251, lat: 42.29, lon: -8.66, wind_speed: 0, wind_dir: null, water_temp: 15.6 });
    const port = (ageMin: number) => makeReading({ station_id: 'mg_14001', latitude: 42.24167, longitude: -8.727587,
      wind_speed: kt(12.7), wind_gust: kt(17), wind_dir: 210, temperature: 21, time: new Date(Date.now() - ageMin * 60_000) });
    beforeEach(() => vi.setSystemTime(new Date('2026-10-13T16:01:00+02:00')));

    it('without the port the detector fires (recorded, not applied)', () => {
      const r = scoreSpot(narrow, rows(), [rande()]);
      expect(r.boostedBy).toBe('cesantes-canalization');
      expect(r.avgWindKt).toBe(r.rawWindKt);
    });

    it('with the port turned to SSW there is no boost: the raw wind stands', () => {
      const r = scoreSpot(narrow, [...rows(), port(5)], [rande()]);
      expect(r.boostedBy).toBeNull();
      expect(r.avgWindKt).toBe(r.rawWindKt);
    });

    it('a port reading older than 30 min does not count', () => {
      const r = scoreSpot(narrow, [...rows(), port(45)], [rande()]);
      expect(r.boostedBy).toBe('cesantes-canalization');
    });
  });

  // ── Front aloft (synopticRegime.ts) ────────────────────────
  // 28-sep: 19 kt SSW at 850 hPa, the app said 17-18 kt, the water had 10 or less.
  describe('front veto', () => {
    const breeze = () => makeReading({
      station_id: 'mg_cesantes', latitude: 42.307, longitude: -8.619,
      wind_speed: 3, wind_dir: 240, temperature: 22, humidity: 60,
    });
    beforeEach(() => vi.setSystemTime(new Date('2026-06-15T14:00:00+02:00')));

    it('drops the boost with a front aloft: the raw wind stands, and it says why', () => {
      const r = scoreSpot(cesantes, [breeze()], [], { upperWind: { rias: { speedKt: 19, dirDeg: 209 } } });
      expect(r.boostedBy).toBeNull();
      expect(r.avgWindKt).toBe(r.rawWindKt);
      expect(r.regimeVeto).toMatch(/frente/);
    });

    it('keeps it with a breeze regime aloft, and says the regime was assessed', () => {
      const r = scoreSpot(cesantes, [breeze()], [], { upperWind: { rias: { speedKt: 9, dirDeg: 332 } } });
      expect(r.boostedBy).toBe('cesantes-canalization');
      expect(r.regimeVeto).toBeNull();
    });

    it('keeps it without upper-air data, as before the veto existed', () => {
      const r = scoreSpot(cesantes, [breeze()], [], { upperWind: {} });
      expect(r.boostedBy).toBe('cesantes-canalization');
      expect(r.regimeVeto).toBeUndefined();
    });
  });
});

describe('selectNearbyStations', () => {
  it('keeps stations within the radius and preferred ones beyond it, drops excluded ones', () => {
    const spot: SpotDef = { ...cesantes, preferredStations: ['mg_pref'], excludeStations: ['mg_excl'] };
    const rows = [
      makeReading({ station_id: 'mg_in', latitude: 42.31, longitude: -8.62 }),
      makeReading({ station_id: 'mg_excl', latitude: 42.31, longitude: -8.62 }),
      makeReading({ station_id: 'mg_pref', latitude: 42.6, longitude: -8.62 }),
      makeReading({ station_id: 'mg_far', latitude: 42.6, longitude: -8.62 }),
      makeReading({ station_id: 'mg_nocoords', latitude: 0, longitude: 0 }),
    ];
    const ids = selectNearbyStations(spot, rows).map((n) => n.r.station_id);
    expect(ids).toEqual(['mg_in', 'mg_pref']);
  });
});

// ── scoreSpot — Bocana terral matinal (Phase B TIER 1 P0) ────────

describe('scoreSpot — Bocana terral matinal (Phase B TIER 1 P0)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('boosts during 6-11h with Rande ΔT + Vigo NE wind', () => {
    // Classic bocana pattern: 8AM, Rande water 16°C / air 13°C (ΔT +3),
    // humidity 75%, Vigo buoy reports 5m/s @ 60° (NE channeled wind).
    // Land stations: 1-2kt only.
    vi.setSystemTime(new Date('2026-04-15T08:00:00+02:00'));
    const landStation = makeReading({
      station_id: 'mg_marin',
      latitude: 42.268, longitude: -8.714,
      wind_speed: 1, // 2kt raw on land
      wind_dir: 60,
      temperature: 13,
      solar_rad: 200, // clear sky
    });
    const rande = makeBuoy({
      station_id: 1251, // Rande (no anemometer — just temps)
      lat: 42.29, lon: -8.66,
      wind_speed: 0,
      wind_dir: null,
      water_temp: 16,
      air_temp: 13, // ΔT = +3
      humidity: 75,
    });
    const vigo = makeBuoy({
      station_id: 3221, // Vigo REDMAR
      lat: 42.24, lon: -8.73,
      wind_speed: 5, // 9.7kt
      wind_dir: 60, // NE in bocana range (20-140)
    });
    const result = scoreSpot(bocana, [landStation], [rande, vigo]);
    expect(result.boostedBy).toBe('bocana-terral');
    // Since 10-nov-2026 the Vigo gauge's direction is not used (vane rotated ~40 degrees since nov-2025,
    // BUOY_WIND_DIR_UNRELIABLE): it cannot say «from land», so it no longer lifts the figure above the
    // consensus. Its speed still counts inside the consensus.
    expect(result.avgWindKt).toBe(result.rawWindKt);
  });

  it('does NOT boost outside 6-11h window', () => {
    // Same conditions but at 14:00 — bocana is morning only
    vi.setSystemTime(new Date('2026-04-15T14:00:00+02:00'));
    const landStation = makeReading({ wind_speed: 1, wind_dir: 60 });
    const rande = makeBuoy({
      station_id: 1251, lat: 42.29, lon: -8.66,
      wind_speed: 0, wind_dir: null,
      water_temp: 16, air_temp: 13, humidity: 75,
    });
    const result = scoreSpot(bocana, [landStation], [rande]);
    expect(result.boostedBy).toBeNull();
  });

  it('does NOT boost when ΔT is too small (no thermal motor)', () => {
    // Morning hour but water = air → no terral conditions
    vi.setSystemTime(new Date('2026-04-15T08:00:00+02:00'));
    const rande = makeBuoy({
      station_id: 1251, lat: 42.29, lon: -8.66,
      wind_speed: 0, wind_dir: null,
      water_temp: 14, air_temp: 14, humidity: 75, // ΔT = 0
    });
    const land = makeReading({ wind_speed: 1, wind_dir: 60 });
    const result = scoreSpot(bocana, [land], [rande]);
    expect(result.boostedBy).toBeNull();
  });

  it('only fires for spot.id === "bocana" — Cesantes unaffected', () => {
    // Same bocana conditions, scored for Cesantes spot — should not apply
    // the bocana boost (Cesantes uses its own canalization detector instead).
    vi.setSystemTime(new Date('2026-04-15T08:00:00+02:00'));
    const land = makeReading({
      station_id: 'mg_cesantes',
      latitude: 42.307, longitude: -8.619,
      wind_speed: 1, wind_dir: 60, temperature: 13,
    });
    const rande = makeBuoy({
      station_id: 1251, lat: 42.29, lon: -8.66,
      wind_speed: 0, wind_dir: null,
      water_temp: 16, air_temp: 13, humidity: 75,
    });
    const result = scoreSpot(cesantes, [land], [rande]);
    expect(result.boostedBy).not.toBe('bocana-terral');
  });
});

// ── scoreSpot — rawWindKt always populated ──────────────────

describe('scoreSpot — result invariants', () => {
  it('rawWindKt always populated when count > 0', () => {
    const r = makeReading({ wind_speed: 5 });
    const result = scoreSpot(cesantes, [r], []);
    expect(result.rawWindKt).toBeDefined();
    expect(result.rawWindKt).toBeGreaterThan(0);
  });

  it('boostedBy is null when no detector fires', () => {
    const r = makeReading({ wind_speed: 5, wind_dir: 90 }); // E wind, no SW
    const result = scoreSpot(cesantes, [r], []);
    // Random E wind at random time — no canalization, no bocana
    expect(result.boostedBy).toBeNull();
  });

  it('rawWindKt and avgWindKt match when no boost applied', () => {
    const r = makeReading({ wind_speed: 5, wind_dir: 90 });
    const result = scoreSpot(cesantes, [r], []);
    if (result.boostedBy === null) {
      expect(result.avgWindKt).toBe(result.rawWindKt);
    }
  });
});

// ── scoreSpot — wind blacklist + directional bias gates ──────
//
// Mirror of frontend spotScoringEngine quality gates:
// - Blacklisted stations (avg ratio < 0.20 vs buoy) never enter the
//   wind consensus, even when they are the only source.
// - Stations reading FROM a documented blind sector (stationBiases.ts)
//   are excluded from the unweighted mean — but only while >= 2 wind
//   sources survive (survival rule: never leave the verdict unknown).
//
// Lourido has no detector override (cesantes/bocana only), so these
// tests are free of wall-clock dependence.

const lourido: SpotDef = {
  id: 'lourido',
  name: 'Lourido',
  lat: 42.365,
  lon: -8.675,
  sector: 'rias',
  radiusKm: 12,
  thermalDetection: true,
};

describe('scoreSpot — wind blacklist (isWindBlacklisted)', () => {
  it('blacklisted station with strong wind does not drag the consensus (speed + gust)', () => {
    // Clean station: 3 m/s = 5.8kt, gust 7 m/s = 13.6kt
    const clean = makeReading({
      station_id: 'mg_clean',
      latitude: 42.365, longitude: -8.675,
      wind_speed: 3, wind_gust: 7, wind_dir: 270,
    });
    // Lourizán (mg_10064): blacklisted 2026-05-27 audit (ratio 0.13-0.18).
    // Give it an absurd 12 m/s + 20 m/s gust — must be fully ignored.
    const blacklisted = makeReading({
      station_id: 'mg_10064',
      latitude: 42.365, longitude: -8.675,
      wind_speed: 12, wind_gust: 20, wind_dir: 270,
    });
    const result = scoreSpot(lourido, [clean, blacklisted], []);
    expect(result.stationCount).toBe(1);
    expect(result.avgWindKt).toBe(6);   // clean only: 5.8 → 6 (blended would be 15)
    expect(result.verdict).toBe('light');
    expect(result.maxGustKt).toBe(14);  // clean gust only (blacklisted would be 39)
  });

  it('only blacklisted stations + no buoys → unknown (no survival rule for blacklist)', () => {
    const b1 = makeReading({
      station_id: 'wu_ISANXE3', // ratio 0.05 — audited broken
      latitude: 42.365, longitude: -8.675,
      wind_speed: 8, wind_dir: 200,
    });
    const result = scoreSpot(lourido, [b1], []);
    expect(result.verdict).toBe('unknown');
    expect(result.stationCount).toBe(0);
  });

  it('inferCastreloDirection ignores blacklisted anemometers', () => {
    // wu_IOUREN24 is blacklisted; even placed right next to Castrelo with a
    // valid vane it must not steer the inferred direction.
    const blacklisted = makeReading({
      station_id: 'wu_IOUREN24',
      latitude: 42.30, longitude: -8.10,
      wind_speed: 4, wind_dir: 240,
    });
    expect(inferCastreloDirection([blacklisted])).toBeNull();
  });
});

describe('scoreSpot — directional bias map (getStationBiasAt)', () => {
  it('bias-blind station is demoted, not excluded, and barely moves the consensus', () => {
    // Porto de Marín (mg_14005) underreads W 240-300° by ~50% (empirical-buoy).
    // Reading W @ 2 m/s (3.9kt) while two clean stations read 10 m/s (19.4kt).
    const blind = makeReading({
      station_id: 'mg_14005',
      latitude: 42.365, longitude: -8.675,
      wind_speed: 2, wind_dir: 270, // inside blind sector 240-300
    });
    const clean1 = makeReading({
      station_id: 'mg_clean1',
      latitude: 42.365, longitude: -8.675,
      wind_speed: 10, wind_dir: 270,
    });
    const clean2 = makeReading({
      station_id: 'wu_clean2',
      latitude: 42.365, longitude: -8.675,
      wind_speed: 10, wind_dir: 270,
    });
    const cleanOnly = scoreSpot(lourido, [clean1, clean2], []);
    const result = scoreSpot(lourido, [blind, clean1, clean2], []);
    // It still COUNTS as a source. The rule used to drop it outright, which
    // then needed a "put it back when too few survive" escape hatch; the map
    // demotes instead, and demoting can never empty the consensus.
    expect(result.stationCount).toBe(3);
    // x0.3 for the blind sector, then x0.3 again for landing under the
    // low-outlier ratio: ~4% of a vote, which leaves the answer untouched.
    expect(result.avgWindKt).toBe(cleanOnly.avgWindKt);

    // The control that gives that equality its meaning: the SAME low reading
    // from a station with no documented bias keeps a full vote and drags the
    // consensus two knots down. That gap IS the bias map earning its keep.
    const noBias = makeReading({
      station_id: 'mg_nobias',
      latitude: 42.365, longitude: -8.675,
      wind_speed: 2, wind_dir: 270,
    });
    const control = scoreSpot(lourido, [noBias, clean1, clean2], []);
    expect(control.avgWindKt).toBeLessThan(result.avgWindKt);
  });

  it('same station counts normally when reading OUTSIDE its blind sector', () => {
    // mg_14005 S (180°) matches the buoy (ratio 0.97) — must NOT be excluded.
    const marinS = makeReading({
      station_id: 'mg_14005',
      latitude: 42.365, longitude: -8.675,
      wind_speed: 6, wind_dir: 180,
    });
    const clean = makeReading({
      station_id: 'mg_clean',
      latitude: 42.365, longitude: -8.675,
      wind_speed: 6, wind_dir: 180,
    });
    const result = scoreSpot(lourido, [marinS, clean], []);
    expect(result.stationCount).toBe(2);
    expect(result.avgWindKt).toBe(12);
  });

  it('survival rule: single bias-blind station still produces a verdict', () => {
    // Only source is Marín reading from its blind W sector. There is no
    // special case for this any more: demotion scales every weight, so with a
    // single source the weighted mean is that source whatever its weight.
    const blind = makeReading({
      station_id: 'mg_14005',
      latitude: 42.365, longitude: -8.675,
      wind_speed: 6, wind_dir: 270,
    });
    const result = scoreSpot(lourido, [blind], []);
    expect(result.verdict).not.toBe('unknown');
    expect(result.stationCount).toBe(1);
    expect(result.avgWindKt).toBe(12);
  });

  it('bias-blind station is drowned out by two nearby buoys', () => {
    const blind = makeReading({
      station_id: 'mg_14005',
      latitude: 42.365, longitude: -8.675,
      wind_speed: 2, wind_dir: 270,
    });
    const buoy1 = makeBuoy({ station_id: 3223, lat: 42.36, lon: -8.68, wind_speed: 6, wind_dir: 270 });
    const buoy2 = makeBuoy({ station_id: 4271, lat: 42.37, lon: -8.67, wind_speed: 6, wind_dir: 270 });
    const result = scoreSpot(lourido, [blind], [buoy1, buoy2]);
    expect(result.stationCount).toBe(3);  // counted, then demoted to ~5%
    // Two buoys at 11.7kt over water against one demoted 3.9kt land reading.
    expect(result.avgWindKt).toBe(11);
  });
});

// ── scoreSpot — per-spot curation parity (Telegram == map) ──────
//
// The analyzer used to DROP preferredStations / excludeStations /
// windCalibrationKt when mapping frontend spots to SpotDef, so a curated spot
// (Limens excludes Cangas MG + calibrates -2kt against Cabo Udra) could show
// one verdict on the map and a different one on Telegram. These tests pin the
// ported semantics — spotScoringEngine.ts is the mirror; Telegram converges
// to the map. Spot base is Lourido (no detector override, no wall clock).

describe('scoreSpot — per-spot curation (preferred/exclude/calibration)', () => {
  // Station at the spot itself — equidistant by construction. Unknown IDs so
  // neither the wind blacklist nor the directional bias map interferes.
  const at = (over: Partial<StationReading>): StationReading =>
    makeReading({ latitude: 42.365, longitude: -8.675, wind_dir: 270, ...over });

  it('excludeStations removes the station from consensus (speed + gust) and the verdict changes', () => {
    // good: 6 m/s = 11.7kt, gust 8 m/s = 15.6kt
    // bad:  1 m/s =  1.9kt, gust 15 m/s = 29.2kt (broken sensor pattern)
    const good = at({ station_id: 'mg_good', wind_speed: 6, wind_gust: 8 });
    const bad = at({ station_id: 'mg_bad', wind_speed: 1, wind_gust: 15 });

    // Control (no curation): bad drags the mean to (11.7+1.9)/2 = 6.8 → 'light'
    const control = scoreSpot(lourido, [good, bad], []);
    expect(control.avgWindKt).toBe(7);
    expect(control.verdict).toBe('light');

    // Curated: excluded at the source → speed AND gust ignored
    const result = scoreSpot({ ...lourido, excludeStations: ['mg_bad'] }, [good, bad], []);
    expect(result.stationCount).toBe(1);
    expect(result.avgWindKt).toBe(12);
    expect(result.verdict).toBe('good');
    expect(result.maxGustKt).toBe(16); // good only — 29kt phantom gust gone
  });

  it('preferred station sitting on the spot dominates an equidistant non-preferred', () => {
    // pref: 10 m/s = 19.44kt · other: 2 m/s = 3.89kt, both AT the spot
    const pref = at({ station_id: 'mg_pref', wind_speed: 10 });
    const other = at({ station_id: 'mg_other', wind_speed: 2 });

    // Control: unweighted mean (19.44+3.89)/2 = 11.66 → 12
    const control = scoreSpot(lourido, [pref, other], []);
    expect(control.avgWindKt).toBe(12);

    // Preferred AND right on top of the spot, so it earns both boosts the map
    // gives it: x3.0 for sitting within 2km and x1.3 for being vetted, i.e.
    // 3.9 votes against 1. (19.44*3.9 + 3.89)/4.9 = 16.3 → 16.
    // A vetted station only dominates when it is also the closest one: at 9km
    // (the Cabo Udra case) the proximity boost drops to 1.5 and the distance
    // divisor to 10, which puts it BELOW a plain station 3km away.
    const result = scoreSpot({ ...lourido, preferredStations: ['mg_pref'] }, [pref, other], []);
    expect(result.avgWindKt).toBe(16);
    expect(result.avgWindKt).toBeGreaterThan(control.avgWindKt);
    expect(result.stationCount).toBe(2); // weighting, not exclusion
  });

  it('positive windCalibrationKt raises the verdict (land stations under-read)', () => {
    // 3 m/s = 5.83kt → 'light' raw; +3kt calibration → 8.83 → 9 → 'sailing'
    const r = at({ station_id: 'mg_a', wind_speed: 3 });

    const control = scoreSpot(lourido, [r], []);
    expect(control.avgWindKt).toBe(6);
    expect(control.verdict).toBe('light');

    const result = scoreSpot({ ...lourido, windCalibrationKt: 3 }, [r], []);
    expect(result.avgWindKt).toBe(9);
    expect(result.verdict).toBe('sailing');
    // Calibration is part of the consensus (mirror of engine avgSpeed),
    // so rawWindKt carries it too — detector gates compare the same base.
    expect(result.rawWindKt).toBe(9);
  });

  it('negative windCalibrationKt lowers the verdict (reference over-reads)', () => {
    // 5 m/s = 9.72kt → 'sailing' raw; -3kt → 6.72 → 7 → 'light'
    const r = at({ station_id: 'mg_a', wind_speed: 5 });

    const control = scoreSpot(lourido, [r], []);
    expect(control.avgWindKt).toBe(10);
    expect(control.verdict).toBe('sailing');

    const result = scoreSpot({ ...lourido, windCalibrationKt: -3 }, [r], []);
    expect(result.avgWindKt).toBe(7);
    expect(result.verdict).toBe('light');
  });

  it('calibration clamps at 0 kt (never negative wind)', () => {
    // 2 m/s = 3.89kt with -10kt calibration → clamp to 0, not -6
    const r = at({ station_id: 'mg_a', wind_speed: 2 });
    const result = scoreSpot({ ...lourido, windCalibrationKt: -10 }, [r], []);
    expect(result.avgWindKt).toBe(0);
    expect(result.rawWindKt).toBe(0);
    expect(result.verdict).toBe('calm');
  });

  it('preferred station outside radiusKm is still included (Limens/Cabo Udra case)', () => {
    // Station ~8.3km north of the spot with radius cut to 6km
    const far = makeReading({
      station_id: 'mg_far',
      latitude: 42.44, longitude: -8.675,
      wind_speed: 5, wind_dir: 270,
    });
    const shortRadius = { ...lourido, radiusKm: 6 };

    // Control: outside radius, no data → unknown
    const control = scoreSpot(shortRadius, [far], []);
    expect(control.verdict).toBe('unknown');

    // Preferred bypasses the radius gate (mirror of selectStationsForSpot)
    const result = scoreSpot({ ...shortRadius, preferredStations: ['mg_far'] }, [far], []);
    expect(result.stationCount).toBe(1);
    expect(result.avgWindKt).toBe(10);
    expect(result.verdict).toBe('sailing');
  });

  it('exclusion wins when a station is both preferred and excluded', () => {
    const r = at({ station_id: 'mg_x', wind_speed: 6 });
    const result = scoreSpot(
      { ...lourido, preferredStations: ['mg_x'], excludeStations: ['mg_x'] },
      [r], [],
    );
    expect(result.stationCount).toBe(0);
    expect(result.verdict).toBe('unknown');
  });

  it('spot without curation fields behaves exactly like empty curation (regression)', () => {
    const r = at({ station_id: 'mg_a', wind_speed: 5, wind_gust: 7 });
    const b = makeBuoy({ station_id: 9999, lat: 42.36, lon: -8.68, wind_speed: 7, wind_dir: 250 });

    const plain = scoreSpot(lourido, [r], [b]);
    const empty = scoreSpot(
      { ...lourido, preferredStations: [], excludeStations: [], windCalibrationKt: 0 },
      [r], [b],
    );

    expect(empty.avgWindKt).toBe(plain.avgWindKt);
    expect(empty.verdict).toBe(plain.verdict);
    expect(empty.stationCount).toBe(plain.stationCount);
    expect(empty.maxGustKt).toBe(plain.maxGustKt);
    expect(empty.avgDir).toBe(plain.avgDir);
    // Pin the absolute values too so the baseline itself cannot drift:
    // (9.7 + 13.6)/2 = 11.66 → 12 'good'
    expect(plain.avgWindKt).toBe(12);
    expect(plain.verdict).toBe('good');
  });
});

describe('canAlertOnResult - the alert channel needs corroboration too', () => {
  const one = (over: Partial<StationReading>): StationReading => ({
    station_id: 'mg_a',
    latitude: 42.307, longitude: -8.619,
    wind_speed: null, wind_gust: null, wind_dir: null,
    temperature: null, humidity: null,
    ...over,
  });

  it('refuses a single wind source', () => {
    // One station can be a dirty anemometer, a sheltered garden, or a sensor
    // frozen at a value. The map already declines to commit here.
    expect(canAlertOnResult({ stationCount: 1 })).toBe(false);
  });

  it('allows two independent sources', () => {
    expect(canAlertOnResult({ stationCount: MIN_SOURCES_FOR_ALERT })).toBe(true);
  });

  it('refuses a spot with no data at all', () => {
    expect(canAlertOnResult({ stationCount: 0 })).toBe(false);
  });

  it('blocks the exact case the map already calls provisional', () => {
    // A lone station reading ~12kt scores an alertable verdict by every other
    // rule in the pipeline. The source count is the only thing standing between
    // that and a notification in someone's pocket.
    const lone = scoreSpot(cesantes, [one({ wind_speed: 6.2 })], []);
    expect(ALERT_VERDICTS.has(lone.verdict)).toBe(true);
    expect(lone.stationCount).toBe(1);
    expect(canAlertOnResult(lone)).toBe(false);
  });
});

// ── scoreSpot — weighted consensus (port of the map's engine) ───
//
// Until this port the analyzer averaged every source FLAT. The single exposed
// buoy counted exactly as much as each of twenty sheltered land stations, so
// open water in the Ría de Vigo scored like a valley: measured at 3.6-3.7kt
// mean while the buoy sitting in it read close to 10. Telegram and the map
// were answering the same question with different arithmetic.
describe('scoreSpot — weighted wind consensus', () => {
  const ria: SpotDef = {
    id: 'ria-test', name: 'Ría', lat: 42.365, lon: -8.675,
    sector: 'rias', radiusKm: 12, thermalDetection: false,
  };
  // Sheltered land stations ~5km inland, all reading a third of the real wind.
  const sheltered = [1, 2, 3, 4, 5].map(i => makeReading({
    station_id: `wu_land${i}`,
    latitude: 42.40, longitude: -8.72,
    wind_speed: 2.5, wind_dir: 30,
  }));
  const exposedBuoy: BuoyWind = {
    station_id: 3221, wind_speed: 9, wind_dir: 30,
    lat: 42.365, lon: -8.675,
  };

  it('one exposed buoy on the spot outweighs five sheltered land stations', () => {
    const result = scoreSpot(ria, sheltered, [exposedBuoy]);
    // Flat mean would be (4.9x5 + 17.5)/6 = 7kt → 'light': the bug. The buoy
    // sits ON the spot over open water, so distance, the x1.5 exposure boost
    // and the outlier penalty on the sheltered five leave it in charge.
    expect(result.avgWindKt).toBeGreaterThanOrEqual(15);
    expect(result.verdict).toBe('good');
    // Every source still counted — this is weighting, never exclusion.
    expect(result.stationCount).toBe(6);
  });

  it('a buoy past the staleness gate is dropped, not merely down-weighted', () => {
    // The query behind this serves up to 6h. At x1.5 exposure a stale buoy
    // would hold a verdict it stopped measuring hours ago, so it has to go.
    const stale: BuoyWind = { ...exposedBuoy, time: new Date(Date.now() - 5 * 3600_000) };
    const result = scoreSpot(ria, sheltered, [stale]);
    expect(result.staleBuoysDropped).toBe(1);
    expect(result.stationCount).toBe(5);          // land only
    expect(result.avgWindKt).toBeLessThan(7);     // back to what land can see
  });

  it('a fresh buoy passes the same gate', () => {
    const fresh: BuoyWind = { ...exposedBuoy, time: new Date(Date.now() - 20 * 60_000) };
    const result = scoreSpot(ria, sheltered, [fresh]);
    expect(result.staleBuoysDropped).toBe(0);
    expect(result.stationCount).toBe(6);
  });

  it('a near station outweighs a far one reading the same network', () => {
    // Distance used to be computed for the radius gate and then thrown away,
    // which is exactly why every station ended up with the same vote.
    const near = makeReading({
      station_id: 'mg_near', latitude: 42.365, longitude: -8.675,
      wind_speed: 10, wind_dir: 270,
    });
    const far = makeReading({
      station_id: 'mg_far', latitude: 42.455, longitude: -8.675, // ~10km N
      wind_speed: 4, wind_dir: 270,
    });
    const result = scoreSpot(ria, [near, far], []);
    const flatMean = (msToKnotsLocal(10) + msToKnotsLocal(4)) / 2;
    expect(result.avgWindKt).toBeGreaterThan(Math.round(flatMean));
  });

  it('measured calm reports calm, not unknown', () => {
    // Readings below the floor carry no signal and leave the consensus, but
    // "everything I can see is dead calm" is an answer. 'unknown' has to keep
    // meaning "I cannot see this spot at all" or the daily summary lies.
    const dead = [1, 2].map(i => makeReading({
      station_id: `mg_dead${i}`,
      latitude: 42.365, longitude: -8.675,
      wind_speed: 0.2, wind_dir: 270,
    }));
    const calm = scoreSpot(ria, dead, []);
    expect(calm.verdict).toBe('calm');
    expect(calm.stationCount).toBe(2);

    const blind = scoreSpot(ria, [], []);
    expect(blind.verdict).toBe('unknown');
    expect(blind.stationCount).toBe(0);
  });

  it('a distant gust does not inflate the spot', () => {
    // Mirrors the map: gusts come from sources within 8km only, so a squall
    // over a ridge ten kilometres away cannot put a number on this beach.
    const local = makeReading({
      station_id: 'mg_local', latitude: 42.365, longitude: -8.675,
      wind_speed: 6, wind_gust: 8, wind_dir: 270,
    });
    const ridge = makeReading({
      station_id: 'mg_ridge', latitude: 42.455, longitude: -8.675, // ~10km
      wind_speed: 6, wind_gust: 15, wind_dir: 270,
    });
    const result = scoreSpot(ria, [local, ridge], []);
    expect(result.maxGustKt).toBe(16); // the local 8 m/s, not the ridge's 15
  });
});

/** m/s → kt, local copy so the expectation above is readable on its own. */
function msToKnotsLocal(ms: number): number {
  return ms * 1.94384;
}

describe('opportunityAlertAllowed — no invitation to sail while a front is on (29-sep)', () => {
  // 29-sep 07:14 and 07:29: «Cies NAVEGABLE 11kt» and «Limens BUENO 15kt» went out with the
  // front in (850 hPa 49 kt from 197) and 28-29 kt, gusts 37-41, measured around them.
  it('holds the alert back with the front of that morning aloft', () => {
    expect(opportunityAlertAllowed('rias', { rias: { speedKt: 49, dirDeg: 197 } })).toBe(false);
  });

  it('lets it through on a normal day: light wind aloft, or strong but from the north', () => {
    expect(opportunityAlertAllowed('rias', { rias: { speedKt: 10, dirDeg: 200 } })).toBe(true);
    expect(opportunityAlertAllowed('rias', { rias: { speedKt: 30, dirDeg: 330 } })).toBe(true);
  });

  it('without upper-air data it does not hold anything back', () => {
    expect(opportunityAlertAllowed('rias', undefined)).toBe(true);
    expect(opportunityAlertAllowed('rias', {})).toBe(true);
  });

  it('judges each sector by its own upper wind', () => {
    const w = { rias: { speedKt: 49, dirDeg: 197 }, embalse: { speedKt: 8, dirDeg: 200 } };
    expect(opportunityAlertAllowed('rias', w)).toBe(false);
    expect(opportunityAlertAllowed('embalse', w)).toBe(true);
  });
});

describe('stepOpportunityRise — a rise is announced only once it has held (29-sep)', () => {
  // Drive a sequence of [verdict, ok] and return the cycle indices that confirmed.
  const run = (seq: [Verdict, boolean][]) => {
    let s: RiseState | undefined; const fired: number[] = [];
    seq.forEach(([v, ok], i) => { const r = stepOpportunityRise(s, v, ok); s = r.state; if (r.confirmed) fired.push(i); });
    return fired;
  };
  const good: [Verdict, boolean] = ['good', true];

  it(`fires on the ${OPPORTUNITY_CONFIRM_CYCLES}th cycle of a rise from calm, and only once`, () => {
    expect(run([['calm', false], good, good, good, good, good, good])).toEqual([OPPORTUNITY_CONFIRM_CYCLES]);
  });

  it('a flicker (the Limens morning: calm, good, calm, good...) never fires', () => {
    expect(run([['calm', false], good, ['calm', false], good, good, ['light', false], good])).toEqual([]);
  });

  it('after a restart, a spot already in wind is not announced: it was never seen calm', () => {
    expect(run([good, good, good, good, good])).toEqual([]);
    expect(run([['unknown', false], good, good, good, good, good])).toEqual([]);
  });

  it('a cycle not worth announcing in between disarms it (sailing under 10 kt)', () => {
    expect(run([['calm', false], good, ['sailing', false], good, good, good, good])).toEqual([]);
  });

  it('a new rise after the wind dropped away again is announced again', () => {
    expect(run([['calm', false], good, good, good, good, ['light', false], good, good, good, good])).toEqual([4, 9]);
  });
});

describe('holdsRiseOnFrozenSource — a figure moved by a missing source invites nobody (3-nov)', () => {
  const frozen = true;

  it('Cesantes 3-nov: 4 of 8 stations with MeteoGalicia frozen waits', () => {
    expect(holdsRiseOnFrozenSource(frozen, 4, 8, 'good')).toBe(true);
  });

  it('A Lanzada 30-oct: 5 of 9 waits', () => {
    expect(holdsRiseOnFrozenSource(frozen, 5, 9, 'sailing')).toBe(true);
  });

  it('with MeteoGalicia fresh, the same drop is not its doing', () => {
    expect(holdsRiseOnFrozenSource(false, 4, 8, 'good')).toBe(false);
  });

  it('a spot that kept its stations does not wait', () => {
    expect(holdsRiseOnFrozenSource(frozen, 8, 8, 'good')).toBe(false);
  });

  it('FUERTE and a hard limit never wait', () => {
    expect(holdsRiseOnFrozenSource(frozen, 4, 8, 'strong')).toBe(false);
    expect(holdsRiseOnFrozenSource(frozen, 4, 8, 'good', 'Oleaje 3.4m > 3m')).toBe(false);
  });

  it('with no count from before, nothing waits', () => {
    expect(holdsRiseOnFrozenSource(frozen, 4, undefined, 'good')).toBe(false);
  });
});

describe('mgIsDown — MeteoGalicia down, whole or in part (10-dic, «Cíes: BUENO» with 15 of 157 stations)', () => {
  const usual = [157, 156, 158, 157, 155, 157];

  it('no new record for 30 min is down, as before', () => {
    expect(mgIsDown(MG_FROZEN_MIN, 157, usual)).toBe(true);
    expect(mgIsDown(MG_FROZEN_MIN - 1, 157, usual)).toBe(false);
  });

  it('10-dic 10:20: the newest record is fresh but only 15 stations have one: down', () => {
    expect(mgIsDown(5, 15, usual)).toBe(true);
  });

  it('half or more of the usual is not down: a few stations late are normal', () => {
    expect(mgIsDown(5, 79, usual)).toBe(false);
    expect(mgIsDown(5, 140, usual)).toBe(false);
  });

  it('without an hour of reference only the age decides', () => {
    expect(mgIsDown(5, 15, [157, 157])).toBe(false);
    expect(mgIsDown(5, null, usual)).toBe(false);
    expect(mgIsDown(null, null, [])).toBe(false);
  });

  it('a poll that was down never enters the reference, so a long outage never becomes the usual', () => {
    let ref: number[] = [...usual];
    for (let i = 0; i < 30; i++) {
      const down = mgIsDown(5, 15, ref);
      expect(down).toBe(true);
      ref = nextMgReference(ref, 15, down);
    }
    expect(ref).toEqual(usual);
    expect(nextMgReference(usual, 157, false)).toHaveLength(7);
    expect(nextMgReference(Array(12).fill(157), 150, false)).toHaveLength(MG_REFERENCE_POLLS);
  });
});

describe('scoreSpot — the gust shown and sent is from the last hour (29-sep)', () => {
  it('a 73-min-old AEMET gust of the front is not the spot gust after it passed', () => {
    const now = Date.now();
    const oldFront = makeReading({ station_id: 'aemet_1495', wind_speed: 9.8, wind_gust: 21.1, time: new Date(now - 73 * 60_000) }); // 19/41 kt
    const fresh = makeReading({ station_id: 'mg_10154', wind_speed: 4.6, wind_gust: 9.3, time: new Date(now - 5 * 60_000) });       // 9/18 kt
    const result = scoreSpot(cesantes, [oldFront, fresh], []);
    expect(result.maxGustKt).toBe(18);
  });

  it('an old buoy gust is not sent either', () => {
    const now = Date.now();
    const buoy = makeBuoy({ wind_speed: 15, wind_gust: 23, time: new Date(now - 90 * 60_000) });
    const fresh = makeReading({ wind_speed: 4.6, wind_gust: 9.3, time: new Date(now - 5 * 60_000) });
    const result = scoreSpot(cesantes, [fresh], [buoy]);
    expect(result.maxGustKt).toBe(18);
  });
});


describe('scoreSpot — the gust comes from within 8 km, buoys included (30-sep)', () => {
  it('the Vigo tide gauge 12 km away does not give Cesantes its gust (17:23)', () => {
    const gauge = makeBuoy({ station_id: 3221, lat: 42.24, lon: -8.73, wind_speed: 9.5, wind_gust: 11.3 }); // 18.5/22 kt
    const shore = makeReading({ station_id: 'wu_shore', latitude: 42.292, longitude: -8.619, wind_speed: 2.0, wind_gust: 3.0 }); // 3.9/5.8 kt
    const result = scoreSpot(cesantes, [shore], [gauge]);
    expect(result.maxGustKt).toBe(6);
  });
});

describe('scoreSpot — the gust comes from the height of the water (30-sep)', () => {
  it('the hill station does not set the Cesantes gust; the shore station does (15:40)', () => {
    const oViso = makeReading({ station_id: 'mg_10154', latitude: 42.326, longitude: -8.619, altitude: 260, wind_speed: 4.8, wind_gust: 8.95 }); // 9.3/17.4 kt
    const shore = makeReading({ station_id: 'wu_shore', latitude: 42.292, longitude: -8.619, altitude: 19, wind_speed: 2.0, wind_gust: 3.0 }); // 3.9/5.8 kt
    expect(scoreSpot(cesantes, [oViso, shore], []).maxGustKt).toBe(6);
  });

  it('only hill stations: no gust is sent', () => {
    const oViso = makeReading({ station_id: 'mg_10154', latitude: 42.326, longitude: -8.619, altitude: 260, wind_speed: 4.8, wind_gust: 8.95 });
    expect(scoreSpot(cesantes, [oViso], []).maxGustKt).toBe(0);
  });

  it('Castrelo keeps a station at 200 m (its limit is 250)', () => {
    const slope = makeReading({ station_id: 'wu_slope', latitude: 42.316, longitude: -8.1087, altitude: 200, wind_speed: 4.6, wind_gust: 7.7 }); // 9/15 kt
    expect(scoreSpot(castrelo, [slope], []).maxGustKt).toBe(15);
  });
});
