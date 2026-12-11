/**
 * Tests for spotScoringEngine — core verdict + scoring logic.
 * Covers: windVerdict thresholds, scoreAllSpots integration, hard gates.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { scoreAllSpots, isWindBlacklisted, getSourceQuality, gustIsPlausible, peakPlausibleGustKt, freeStreamDirection, markProvisionalUntilBuoys } from './spotScoringEngine';
import type { NormalizedStation, NormalizedReading } from '../types/station';
import type { BuoyReading } from '../api/buoyClient';
import { RIAS_SPOTS, EMBALSE_SPOTS } from '../config/spots';

// ── Helpers ──────────────────────────────────────────────

function makeStation(id: string, lat: number, lon: number, source: NormalizedStation['source'] = 'meteogalicia'): NormalizedStation {
  return { id, name: id, lat, lon, altitude: 10, source, tempOnly: false };
}

function makeReading(stationId: string, windSpeed: number | null, windDir: number | null, temp = 18): NormalizedReading {
  return {
    stationId,
    timestamp: new Date(),
    windSpeed,
    windGust: windSpeed ? windSpeed * 1.3 : null,
    windDirection: windDir,
    temperature: temp,
    humidity: 55,
    precipitation: null,
    solarRadiation: null,
    pressure: 1015,
    dewPoint: 12,
  };
}

const msFromKt = (kt: number) => kt / 1.94384;

// ── Verdict Thresholds ───────────────────────────────────

describe('scoreAllSpots', () => {
  const cesantes = RIAS_SPOTS.find(s => s.id === 'cesantes')!;

  it('returns unknown for spot with no stations nearby', () => {
    const results = scoreAllSpots([cesantes], [], new Map(), []);
    const score = results.get('cesantes');
    expect(score).toBeDefined();
    expect(score!.verdict).toBe('unknown');
  });

  it('returns calm for 3kt wind', () => {
    const station = makeStation('test1', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('test1', msFromKt(3), 225);
    const results = scoreAllSpots([cesantes], [station], new Map([['test1', reading]]), []);
    expect(results.get('cesantes')!.verdict).toBe('calm');
  });

  it('returns light for 7kt wind', () => {
    const station = makeStation('test1', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('test1', msFromKt(7), 225);
    const results = scoreAllSpots([cesantes], [station], new Map([['test1', reading]]), []);
    expect(results.get('cesantes')!.verdict).toBe('light');
  });

  it('returns sailing for 10kt wind', () => {
    const station = makeStation('test1', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('test1', msFromKt(10), 225);
    const results = scoreAllSpots([cesantes], [station], new Map([['test1', reading]]), []);
    expect(results.get('cesantes')!.verdict).toBe('sailing');
  });

  it('returns good for 14kt wind', () => {
    const station = makeStation('test1', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('test1', msFromKt(14), 225);
    const results = scoreAllSpots([cesantes], [station], new Map([['test1', reading]]), []);
    expect(results.get('cesantes')!.verdict).toBe('good');
  });

  it('returns strong for 20kt wind', () => {
    const station = makeStation('test1', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('test1', msFromKt(20), 225);
    const results = scoreAllSpots([cesantes], [station], new Map([['test1', reading]]), []);
    expect(results.get('cesantes')!.verdict).toBe('strong');
  });

  it('includes wind consensus data', () => {
    const station = makeStation('test1', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('test1', msFromKt(12), 225);
    const results = scoreAllSpots([cesantes], [station], new Map([['test1', reading]]), []);
    const score = results.get('cesantes')!;
    expect(score.wind).toBeDefined();
    expect(score.wind!.avgSpeedKt).toBeGreaterThan(10);
    expect(score.wind!.stationCount).toBe(1);
  });

  it('scores multiple spots simultaneously', () => {
    // Use a subset to avoid wave-related crashes with empty buoy data
    const subset = [cesantes, EMBALSE_SPOTS[0]];
    const results = scoreAllSpots(subset, [], new Map(), []);
    for (const spot of subset) {
      expect(results.has(spot.id)).toBe(true);
      expect(results.get(spot.id)!.verdict).toBe('unknown');
    }
  });

  it('ocean spot (cies-ria) has different thresholds', () => {
    const cies = RIAS_SPOTS.find(s => s.id === 'cies-ria')!;
    const station = makeStation('test1', cies.center[1], cies.center[0]);
    const reading = makeReading('test1', msFromKt(7), 330);
    // Cies needs buoy data (waveRelevance: 'critical')
    const buoy: BuoyReading = {
      stationId: 2248, stationName: 'Silleiro', timestamp: new Date().toISOString(),
      waveHeight: 1.0, wavePeriod: 8, waveDir: 300, waveHeightMax: null, wavePeriodMean: null,
      windSpeed: msFromKt(7), windDir: 330, windGust: null,
      waterTemp: 14, airTemp: 16, humidity: null, dewPoint: null,
      airPressure: null, salinity: null, currentSpeed: null, currentDir: null,
      seaLevel: null,
    };
    const results = scoreAllSpots([cies], [station], new Map([['test1', reading]]), [buoy]);
    // 7kt = light for ocean (needs 10+ for sailing)
    expect(results.get('cies-ria')!.verdict).toBe('light');
  });

  it('excludes stale buoys (>2h) from the wind verdict', () => {
    const cies = RIAS_SPOTS.find(s => s.id === 'cies-ria')!;
    const base: BuoyReading = {
      stationId: 2248, stationName: 'Silleiro', timestamp: new Date().toISOString(),
      waveHeight: 1.0, wavePeriod: 8, waveDir: 300, waveHeightMax: null, wavePeriodMean: null,
      windSpeed: msFromKt(20), windDir: 330, windGust: null,
      waterTemp: 14, airTemp: 16, humidity: null, dewPoint: null,
      airPressure: null, salinity: null, currentSpeed: null, currentDir: null,
      seaLevel: null,
    };
    // A fresh buoy drives a verdict (no land stations supplied)...
    const fresh = scoreAllSpots([cies], [], new Map(), [base]);
    expect(fresh.get('cies-ria')!.verdict).not.toBe('unknown');
    // ...but the same reading 3h old must be ignored → no usable wind data.
    const stale = scoreAllSpots([cies], [], new Map(), [
      { ...base, timestamp: new Date(Date.now() - 3 * 60 * 60_000).toISOString() },
    ]);
    expect(stale.get('cies-ria')!.verdict).toBe('unknown');
  });

  it('rejects stale readings (lower freshness weight)', () => {
    const station = makeStation('test1', cesantes.center[1], cesantes.center[0]);
    const staleReading = makeReading('test1', msFromKt(12), 225);
    staleReading.timestamp = new Date(Date.now() - 60 * 60_000); // 1 hour old
    const results = scoreAllSpots([cesantes], [station], new Map([['test1', staleReading]]), []);
    const score = results.get('cesantes')!;
    // Stale data should still produce a verdict but with lower confidence
    expect(score.verdict).toBeDefined();
    expect(score.scoringConfidence).toBe('low');
  });

  it('new spots are valid and scoreable', () => {
    const newSpots = RIAS_SPOTS.filter(s =>
      ['castineiras', 'vao', 'lanzada', 'illa-arousa'].includes(s.id)
    );
    expect(newSpots).toHaveLength(4);
    const results = scoreAllSpots(newSpots, [], new Map(), []);
    for (const spot of newSpots) {
      expect(results.has(spot.id)).toBe(true);
      expect(results.get(spot.id)!.verdict).toBe('unknown');
    }
  });
});

// ── Spatial Wind Coherence (#63) ─────────────────────────────

describe('spatial wind coherence', () => {
  const cesantes = RIAS_SPOTS.find(s => s.id === 'cesantes')!;

  it('regional coherence: sheltered station does not drag consensus below majority', () => {
    // 3 exposed stations at 15-20kt NW, 1 sheltered at 5kt — consensus should be ≥13kt
    const exposed1 = makeStation('mg_exp1', 42.32, -8.63, 'meteogalicia');
    const exposed2 = makeStation('mg_exp2', 42.30, -8.60, 'aemet');
    const exposed3 = makeStation('mg_exp3', 42.31, -8.64, 'meteogalicia');
    const sheltered = makeStation('wu_shelt', 42.307, -8.619, 'wunderground');
    const readings = new Map([
      ['mg_exp1', makeReading('mg_exp1', msFromKt(18), 330)],
      ['mg_exp2', makeReading('mg_exp2', msFromKt(16), 320)],
      ['mg_exp3', makeReading('mg_exp3', msFromKt(20), 340)],
      ['wu_shelt', makeReading('wu_shelt', msFromKt(5), 330)],
    ]);
    const results = scoreAllSpots([cesantes], [exposed1, exposed2, exposed3, sheltered], readings, []);
    const score = results.get('cesantes')!;
    // With spatial coherence, sheltered station should not drag below 13kt
    expect(score.wind!.avgSpeedKt).toBeGreaterThanOrEqual(13);
  });

  it('buoy readings get exposure boost over land stations', () => {
    // Open-water buoy in the ria (Rande) with 14kt vs land WU at 4km with 7kt — buoy should have more influence
    const land = makeStation('wu_land', 42.31, -8.62, 'wunderground');
    const buoy: BuoyReading = {
      stationId: 1251, stationName: 'Rande', timestamp: new Date().toISOString(),
      waveHeight: null, wavePeriod: null, waveDir: null, waveHeightMax: null, wavePeriodMean: null,
      windSpeed: msFromKt(14), windDir: 225, windGust: null,
      waterTemp: 14, airTemp: 16, humidity: null, dewPoint: null,
      airPressure: null, salinity: null, currentSpeed: null, currentDir: null,
      seaLevel: null,
    };
    const readings = new Map([['wu_land', makeReading('wu_land', msFromKt(7), 225)]]);
    const results = scoreAllSpots([cesantes], [land], readings, [buoy]);
    // With buoy exposure boost, consensus should favor buoy over pure distance average
    // Buoy with 1.5x boost vs WU at 4km with 0.7 quality — buoy pulls up
    expect(results.get('cesantes')!.wind!.avgSpeedKt).toBeGreaterThan(8);
  });

  it('leaves out the PORTUS copy of a land anemometer: it is not over water (Cabo Udra, 28-sep)', () => {
    const land = makeStation('wu_land', 42.31, -8.62, 'wunderground');
    const udraCopy: BuoyReading = {
      stationId: 4273, stationName: 'Cabo Udra', timestamp: new Date().toISOString(),
      waveHeight: null, wavePeriod: null, waveDir: null, waveHeightMax: null, wavePeriodMean: null,
      windSpeed: msFromKt(14), windDir: 225, windGust: null,
      waterTemp: null, airTemp: null, humidity: null, dewPoint: null,
      airPressure: null, salinity: null, currentSpeed: null, currentDir: null,
      seaLevel: null,
    };
    const readings = new Map([['wu_land', makeReading('wu_land', msFromKt(7), 225)]]);
    const withCopy = scoreAllSpots([cesantes], [land], readings, [udraCopy]).get('cesantes')!;
    const without = scoreAllSpots([cesantes], [land], readings, []).get('cesantes')!;
    expect(withCopy.wind!.avgSpeedKt).toBe(without.wind!.avgSpeedKt);
  });

  it('calm day: no false boost when all sources are calm', () => {
    const s1 = makeStation('mg_calm1', 42.31, -8.63, 'meteogalicia');
    const s2 = makeStation('mg_calm2', 42.30, -8.61, 'aemet');
    const readings = new Map([
      ['mg_calm1', makeReading('mg_calm1', msFromKt(3), 180)],
      ['mg_calm2', makeReading('mg_calm2', msFromKt(2), 200)],
    ]);
    const results = scoreAllSpots([cesantes], [s1, s2], readings, []);
    expect(results.get('cesantes')!.verdict).toBe('calm');
    expect(results.get('cesantes')!.wind!.avgSpeedKt).toBeLessThan(5);
  });

  it('tighter outlier catches 0.35x ratio sheltered station', () => {
    // 3 stations at ~15kt, 1 sheltered at 5.3kt (ratio 0.35) — should be penalized
    const s1 = makeStation('mg_s1', 42.31, -8.63, 'aemet');
    const s2 = makeStation('mg_s2', 42.30, -8.61, 'meteogalicia');
    const s3 = makeStation('mg_s3', 42.32, -8.62, 'meteogalicia');
    const shelt = makeStation('wu_lo', 42.307, -8.619, 'wunderground');
    const readings = new Map([
      ['mg_s1', makeReading('mg_s1', msFromKt(15), 225)],
      ['mg_s2', makeReading('mg_s2', msFromKt(15), 225)],
      ['mg_s3', makeReading('mg_s3', msFromKt(15), 225)],
      ['wu_lo', makeReading('wu_lo', msFromKt(5.3), 225)],
    ]);
    const results = scoreAllSpots([cesantes], [s1, s2, s3, shelt], readings, []);
    // Sheltered penalized by regional coherence + tighter outlier → consensus ≥12kt
    expect(results.get('cesantes')!.wind!.avgSpeedKt).toBeGreaterThanOrEqual(12);
  });
});

// ── Cesantes Canalization Override ────────────────────────────────────
// Connects cesantesCanalizationDetector to scoring — sheltered preferred
// stations (Lourizán/Marín/Vigo Porto) under-read by ~50% during thermal breeze.
// Without this fix, popup said "FLOJO 6kt" while kiters/windsurfers planning
// in the water with ~14-18kt SW (validated by webcam evidence May 2026).

describe('Cesantes canalization override', () => {
  const cesantes = RIAS_SPOTS.find(s => s.id === 'cesantes')!;

  // Rande buoy 1251 with realistic water temp (ObsCosteiro has no wind, only T/HR)
  const randeBuoy: BuoyReading = {
    stationId: 1251, stationName: 'Rande', timestamp: new Date().toISOString(),
    waveHeight: null, wavePeriod: null, waveDir: null,
    waveHeightMax: null, wavePeriodMean: null,
    windSpeed: null, windDir: null, windGust: null,
    waterTemp: 21, airTemp: null, humidity: 70, dewPoint: 18,
    airPressure: null, salinity: null, currentSpeed: null, currentDir: null,
    seaLevel: null,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    // 17:00 local = peak thermal breeze hour in Cesantes
    vi.setSystemTime(new Date('2026-05-25T15:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  // v2.196.0: the canalization is a «posible brisa» band, never the verdict (21-oct: BUENO 13 over a
  // mirror-calm ensenada, the alert sent with it). These tests keep the detector's figure as the band.
  it('offers the thermal breeze as a band and keeps the measured verdict', () => {
    // Reproduces the v2.81.29 prod bug: station reads 6kt + airTemp 25°C + waterTemp 21°C (ΔT=4°C)
    // → detector predicts baseKt 6 + (4 × 2) = 14kt → verdict should be 'good', not 'light'.
    //
    // Note on the kt range below: the final summary speed depends on the
    // humidityPrecursorBoost which uses `new Date().getHours()` (local time).
    // The test runs in CI Linux UTC (15h → timeFactor 1.0) and on Windows CEST
    // (17h → timeFactor 0.7), producing different boost magnitudes. Both are
    // physically valid; assert the BAND (>= 13 kt, the relevant outcome) not
    // an exact number so the test is timezone-stable.
    const station = makeStation('mg_test', cesantes.center[1], cesantes.center[0]);
    // Gust 12kt: the breeze has come in, so the thermal boost applies in full (the boost now
    // scales with the nearby gust; with the default 7.8kt gust it would be under half).
    const reading = { ...makeReading('mg_test', msFromKt(6), 230, 25), windGust: msFromKt(12) };
    const results = scoreAllSpots([cesantes], [station], new Map([['mg_test', reading]]), [randeBuoy]);
    const score = results.get('cesantes')!;
    expect(score.verdict).not.toBe('good');
    expect(score.channelingPossibleKt!).toBeGreaterThanOrEqual(13);
    expect(score.effectiveWindKt!).toBeLessThan(10);
    expect(score.summary).not.toMatch(/1[3-9]kt/i);
  });

  // 12-oct dusk (user, tmkites): «8-10 yes, 13 no» with the interior at 202-259 W/m². The detector's
  // ramp said 9, but the 4 kt test against the measured 6 dropped it and the map showed 6 (v2.178.19).
  // The interior station sits 14 km inland: outside the spot's own 12 km, inside the interior zone.
  it('offers the dimmed band at dusk (250 W/m² inland): ~9 kt, not the full 14', () => {
    const station = makeStation('mg_test', cesantes.center[1], cesantes.center[0]);
    const inland = makeStation('mg_inland', 42.32, -8.45);
    const reading = { ...makeReading('mg_test', msFromKt(6), 230, 25), windGust: msFromKt(12) };
    const sun = (w: number) => new Map<string, NormalizedReading>([
      ['mg_test', reading],
      ['mg_inland', { ...makeReading('mg_inland', null, null, 25), solarRadiation: w }],
    ]);
    const dusk = scoreAllSpots([cesantes], [station, inland], sun(250), [randeBuoy]).get('cesantes')!;
    expect(dusk.channelingPossibleKt!).toBeGreaterThanOrEqual(8);
    expect(dusk.channelingPossibleKt!).toBeLessThanOrEqual(11);
    const full = scoreAllSpots([cesantes], [station, inland], sun(600), [randeBuoy]).get('cesantes')!;
    expect(full.channelingPossibleKt!).toBeGreaterThanOrEqual(13);
    expect(full.effectiveWindKt!).toBeLessThan(10);
    const dark = scoreAllSpots([cesantes], [station, inland], sun(100), [randeBuoy]).get('cesantes')!;
    expect(dark.channelingPossibleKt ?? null).toBeNull();
  });

  it('does NOT override when ΔT <2°C (detector gate fails)', () => {
    // ΔT 1°C (airTemp 22, water 21) — fails detector's ≥2°C gate → no canalization
    // Use a low-humidity buoy to avoid other thermal boosts polluting the assertion.
    const dryBuoy: BuoyReading = { ...randeBuoy, humidity: 40 };
    const station = makeStation('mg_test', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('mg_test', msFromKt(7), 230, 22);
    const results = scoreAllSpots([cesantes], [station], new Map([['mg_test', reading]]), [dryBuoy]);
    const score = results.get('cesantes')!;
    // Without canalization boost (14kt), verdict cannot reach 'good' (≥12kt threshold)
    expect(score.verdict).not.toBe('good');
    // Summary should NOT contain "14kt" or similar canalized values
    expect(score.summary).not.toMatch(/1[2-9]kt/);
  });

  it('does NOT trigger outside thermal hours (early morning)', () => {
    vi.setSystemTime(new Date('2026-05-25T05:00:00Z')); // 07h local — before window
    const dryBuoy: BuoyReading = { ...randeBuoy, humidity: 40 };
    const station = makeStation('mg_test', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('mg_test', msFromKt(6), 230, 25);
    const results = scoreAllSpots([cesantes], [station], new Map([['mg_test', reading]]), [dryBuoy]);
    const score = results.get('cesantes')!;
    // Outside window → no canalization → no thermalBoosted from this path
    expect(score.thermalBoosted).toBe(false);
    expect(score.verdict).not.toBe('good');
  });

  it('does NOT apply to other Rías spots (Cesantes-only gate)', () => {
    const bocana = RIAS_SPOTS.find(s => s.id === 'bocana')!;
    const dryBuoy: BuoyReading = { ...randeBuoy, humidity: 40 };
    const station = makeStation('mg_test', bocana.center[1], bocana.center[0]);
    const reading = makeReading('mg_test', msFromKt(6), 230, 25);
    const results = scoreAllSpots([bocana], [station], new Map([['mg_test', reading]]), [dryBuoy]);
    const score = results.get('bocana')!;
    // Bocana wouldn't reach 'good' from 6kt without Cesantes-specific canalization
    expect(score.verdict).not.toBe('good');
    // avgSpeedKt remains close to measured 6kt — not promoted to 14kt
    expect(score.wind!.avgSpeedKt).toBeLessThan(10);
  });

  it('uses climatological SST fallback when buoys have no waterTemp (real prod case)', () => {
    // Reproduces v2.81.30 prod bug: buoys near Cesantes (Rande, Vigo Porto) don't
    // report waterTemp → engine had no SST → detector inactive → verdict stays FLOJO
    // even when SpotPopup shows the prediction (it uses MOHID fetch as fallback).
    // After fix: when airTempLocal >= 20°C, engine falls back to monthly climatology.
    const buoyWithoutWaterTemp: BuoyReading = { ...randeBuoy, waterTemp: null };
    const station = makeStation('mg_test', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('mg_test', msFromKt(7), 230, 27); // 27°C summer day
    const results = scoreAllSpots(
      [cesantes], [station], new Map([['mg_test', reading]]), [buoyWithoutWaterTemp],
    );
    const score = results.get('cesantes')!;
    // May climatology SST=16°C, airTemp=27 → ΔT=11°C → +8kt cap → 7+8=15kt offered as the band
    expect(score.channelingPossibleKt!).toBeGreaterThanOrEqual(13);
    expect(score.verdict).not.toBe('good');
  });

  it('the band never reaches the marker figure (marker-popup coherence)', () => {
    // After v2.81.31/32: marker was showing wind.avgSpeedKt (7kt) while
    // the verdict was 'good' (from canalized 15kt). The user saw "BUENO 7kt"
    // which is incoherent. effectiveWindKt should equal the boosted speed
    // when the override fires.
    const buoyWithoutWaterTemp: BuoyReading = { ...randeBuoy, waterTemp: null };
    const station = makeStation('mg_test', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('mg_test', msFromKt(7), 230, 27);
    const results = scoreAllSpots(
      [cesantes], [station], new Map([['mg_test', reading]]), [buoyWithoutWaterTemp],
    );
    const score = results.get('cesantes')!;
    expect(score.verdict).not.toBe('good');
    expect(score.wind!.avgSpeedKt).toBeLessThanOrEqual(8);
    expect(score.effectiveWindKt!).toBeLessThan(10);
    expect(score.channelingPossibleKt!).toBeGreaterThanOrEqual(12);
  });

  it('effectiveWindKt equals wind.avgSpeedKt when no boost applies', () => {
    // For spots without canalization (e.g. cold day), effectiveWindKt should
    // equal raw consensus — no silent inflation of displayed kt.
    const dryBuoy: BuoyReading = { ...randeBuoy, humidity: 40 };
    const station = makeStation('mg_test', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('mg_test', msFromKt(8), 230, 15); // cold airTemp
    const results = scoreAllSpots(
      [cesantes], [station], new Map([['mg_test', reading]]), [dryBuoy],
    );
    const score = results.get('cesantes')!;
    expect(score.thermalBoosted).toBe(false);
    // effectiveWindKt should match raw consensus within ±0.5kt rounding
    expect(Math.abs((score.effectiveWindKt ?? 0) - score.wind!.avgSpeedKt)).toBeLessThan(1);
  });

  it('does NOT use SST fallback in cold conditions (airTemp <20°C)', () => {
    // On cool spring/autumn days (airTemp <20°C), the SST fallback is too risky
    // — better to leave detector inactive and use raw station consensus.
    const buoyWithoutWaterTemp: BuoyReading = { ...randeBuoy, waterTemp: null, humidity: 40 };
    const station = makeStation('mg_test', cesantes.center[1], cesantes.center[0]);
    const reading = makeReading('mg_test', msFromKt(7), 230, 18); // 18°C, below threshold
    const results = scoreAllSpots(
      [cesantes], [station], new Map([['mg_test', reading]]), [buoyWithoutWaterTemp],
    );
    const score = results.get('cesantes')!;
    // No fallback → detector inactive → verdict from raw 7kt → 'light'
    expect(score.verdict).toBe('light');
    expect(score.thermalBoosted).toBe(false);
  });
});

// ── Cesantes rain veto (engine) ───────────────────────────────────────
// Rain at two of the spot's stations in the last two hours: no thermal low. The
// canalization, the generic thermal boost and the humidity precursor all stand down and
// the verdict is the stations' consensus. The ingestor hands the rain in (8th argument);
// the browser reads it from the reading history.

describe('Cesantes rain veto', () => {
  const cesantes = RIAS_SPOTS.find(s => s.id === 'cesantes')!;
  const MIN = 60_000;
  // Rande: water 21, humidity 70 — the humidity precursor would fire at this hour.
  const randeBuoy: BuoyReading = {
    stationId: 1251, stationName: 'Rande', timestamp: new Date().toISOString(),
    waveHeight: null, wavePeriod: null, waveDir: null,
    waveHeightMax: null, wavePeriodMean: null,
    windSpeed: null, windDir: null, windGust: null,
    waterTemp: 21, airTemp: null, humidity: 70, dewPoint: 18,
    airPressure: null, salinity: null, currentSpeed: null, currentDir: null,
    seaLevel: null,
  };
  // Three stations reading the same 6kt SW with a 12kt gust, air 25: a breeze coming in.
  const ids = ['mg_test', 'mg_g1', 'wu_g2'];
  const stations = () => ids.map((id, i) => makeStation(id, cesantes.center[1] + (i - 1) * 0.01, cesantes.center[0]));
  const readings = () => new Map(ids.map((id) => [id, { ...makeReading(id, msFromKt(6), 230, 25), windGust: msFromKt(12) }]));
  // A thermal context that would give the generic thermal boost its full say.
  const thermal = {
    deltaT: 6, thermalProbability: 90, windWindow: null,
    atmosphere: { cloudCover: 10, cape: null }, bestTendency: 'estable',
    hasStormAlert: false, rainProbability: null,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-25T15:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('control: without rain the canalization is offered as a band', () => {
    const score = scoreAllSpots([cesantes], stations(), readings(), [randeBuoy], thermal).get('cesantes')!;
    expect(score.channelingPossibleKt!).toBeGreaterThanOrEqual(12);
    expect(score.channeling?.active).toBe(true);
    expect(score.rainVeto?.vetoed).toBe(false);
  });

  it('with rain at two stations (ingestor path) the verdict is the consensus, unboosted', () => {
    const now = Date.now();
    const precip = new Map([
      ['mg_g1', [{ t: now - 30 * MIN, mm: 0.5 }]],
      ['wu_g2', [{ t: now - 100 * MIN, mm: 2.0 }, { t: now - 5 * MIN, mm: 2.6 }]],
    ]);
    const score = scoreAllSpots([cesantes], stations(), readings(), [randeBuoy], thermal, undefined, undefined, precip).get('cesantes')!;
    expect(score.thermalBoosted).toBe(false);
    expect(score.effectiveWindKt).toBeCloseTo(score.wind!.avgSpeedKt, 1);
    expect(score.verdict).toBe('light');
    expect(score.rainVeto?.vetoed).toBe(true);
    expect(score.channeling?.active).toBe(false);
    expect(score.channeling?.signals[0]).toContain('Lluvia');
    expect(score.humiditySignal).toBeNull();
  });

  it('with rain at two stations in the reading history (browser path) it is vetoed too', () => {
    const now = Date.now();
    const at = (id: string, minAgo: number, precipitation: number) =>
      ({ ...makeReading(id, msFromKt(6), 230, 25), timestamp: new Date(now - minAgo * MIN), precipitation });
    const current = readings();
    current.set('mg_g1', { ...current.get('mg_g1')!, precipitation: 0 });
    current.set('wu_g2', { ...current.get('wu_g2')!, precipitation: 2.6 });
    const history = new Map([
      ['mg_g1', [at('mg_g1', 40, 0.3), at('mg_g1', 20, 0)]],
      ['wu_g2', [at('wu_g2', 100, 2.0)]],
    ]);
    const score = scoreAllSpots([cesantes], stations(), current, [randeBuoy], thermal, undefined, history).get('cesantes')!;
    expect(score.rainVeto?.vetoed).toBe(true);
    expect(score.thermalBoosted).toBe(false);
    expect(score.effectiveWindKt).toBeCloseTo(score.wind!.avgSpeedKt, 1);
  });

  // 850 hPa from the upper-air table (synopticRegime.ts). 28-sep: 19 kt SSW aloft, the
  // app said 17-18 kt at Cesantes and 15 at Lourido, the water had 10 or less.
  const front = { speedKt: 19, dirDeg: 209 };
  const breezeAloft = { speedKt: 9, dirDeg: 332 }; // 25-sep, when the boost was right

  it('a front aloft vetoes the boost: what the stations measure is what comes in', () => {
    const score = scoreAllSpots([cesantes], stations(), readings(), [randeBuoy], thermal,
      undefined, undefined, undefined, front).get('cesantes')!;
    expect(score.regimeVeto?.vetoed).toBe(true);
    expect(score.channeling?.active).toBe(false);
    expect(score.channeling?.signals[0]).toMatch(/frente/);
    expect(score.thermalBoosted).toBe(false);
    expect(score.effectiveWindKt).toBeCloseTo(score.wind!.avgSpeedKt, 1);
    expect(score.humiditySignal).toBeNull();
    expect(score.verdict).not.toBe('good');
  });

  it('a breeze afternoon aloft keeps the band', () => {
    const score = scoreAllSpots([cesantes], stations(), readings(), [randeBuoy], thermal,
      undefined, undefined, undefined, breezeAloft).get('cesantes')!;
    expect(score.regimeVeto?.vetoed).toBe(false);
    expect(score.channeling?.active).toBe(true);
    expect(score.channelingPossibleKt!).toBeGreaterThanOrEqual(12);
  });

  it('strong NE aloft on the coast vetoes the breeze boost too (8-oct, 19 kt ENE)', () => {
    const score = scoreAllSpots([cesantes], stations(), readings(), [randeBuoy], thermal,
      undefined, undefined, undefined, { speedKt: 19, dirDeg: 65 }).get('cesantes')!;
    expect(score.regimeVeto).toMatchObject({ vetoed: true, kind: 'offshore' });
    expect(score.channeling?.active).toBe(false);
    expect(score.thermalBoosted).toBe(false);
  });

  it('the same NE aloft does not veto the reservoir (measured on the coast only)', () => {
    const castrelo = EMBALSE_SPOTS.find((s) => s.id === 'castrelo')!;
    const st = makeStation('cas1', castrelo.center[1], castrelo.center[0]);
    const score = scoreAllSpots([castrelo], [st], new Map([['cas1', makeReading('cas1', msFromKt(8), 240)]]), [],
      undefined, undefined, undefined, undefined, { speedKt: 19, dirDeg: 65 }).get('castrelo')!;
    expect(score.regimeVeto?.vetoed ?? false).toBe(false);
  });

  it('with the band offered the humidity precursor adds nothing to the measured figure', () => {
    const score = scoreAllSpots([cesantes], stations(), readings(), [randeBuoy], thermal).get('cesantes')!;
    expect(score.channeling?.active).toBe(true);
    expect(score.channelingPossibleKt).toBe(score.channeling!.predictedKt);
    expect(score.effectiveWindKt).toBeCloseTo(score.wind!.avgSpeedKt, 1);
  });

  it('a front aloft also vetoes the generic thermal boost (Lourido)', () => {
    const lourido = RIAS_SPOTS.find((sp) => sp.id === 'lourido')!;
    const near = ids.map((id, i) => makeStation(id, lourido.center[1] + (i - 1) * 0.01, lourido.center[0]));
    const tenKt = new Map(ids.map((id) => [id, makeReading(id, msFromKt(10), 230, 22)]));
    const dry = { ...randeBuoy, humidity: 40 };
    const open = scoreAllSpots([lourido], near, tenKt, [dry], thermal).get('lourido')!;
    const frontal = scoreAllSpots([lourido], near, tenKt, [dry], thermal,
      undefined, undefined, undefined, front).get('lourido')!;
    expect(open.thermalBoosted).toBe(true);
    expect(open.effectiveWindKt!).toBeGreaterThan(open.wind!.avgSpeedKt);
    expect(frontal.thermalBoosted).toBe(false);
    expect(frontal.effectiveWindKt).toBeCloseTo(frontal.wind!.avgSpeedKt, 1);
  });

  it('rain at one station alone vetoes nothing', () => {
    const precip = new Map([['mg_g1', [{ t: Date.now() - 30 * MIN, mm: 0.5 }]]]);
    const score = scoreAllSpots([cesantes], stations(), readings(), [randeBuoy], thermal, undefined, undefined, precip).get('cesantes')!;
    expect(score.rainVeto?.vetoed).toBe(false);
    expect(score.channelingPossibleKt!).toBeGreaterThanOrEqual(12);
  });

  it('other spots carry no veto and no canalization', () => {
    const bocana = RIAS_SPOTS.find(s => s.id === 'bocana')!;
    const score = scoreAllSpots([bocana], stations(), readings(), [randeBuoy]).get('bocana')!;
    expect(score.rainVeto).toBeNull();
    expect(score.channeling).toBeNull();
  });
});

describe('isWindBlacklisted — audited 2026-05-27', () => {
  it('blacklists Lourizán MG (mg_10064) — globally broken (0.13-0.18 all dirs)', () => {
    expect(isWindBlacklisted('mg_10064')).toBe(true);
  });

  it('blacklists confirmed-dead WU stations', () => {
    expect(isWindBlacklisted('wu_IVIGO48')).toBe(true);
    expect(isWindBlacklisted('wu_IOROSA14')).toBe(true);
    expect(isWindBlacklisted('wu_ICANGA14')).toBe(true);
  });

  it('blacklists very-sheltered WU stations (audit < 0.20 ratio)', () => {
    expect(isWindBlacklisted('wu_ISANXE3')).toBe(true);
    expect(isWindBlacklisted('wu_IRIANX3')).toBe(true);
    expect(isWindBlacklisted('wu_IBAION7')).toBe(true);
  });

  it('does NOT blacklist usable WU stations (ratio > 0.50)', () => {
    // Top WU performers from 2026-05-27 audit
    expect(isWindBlacklisted('wu_IPOIO15')).toBe(false);  // 0.63
    expect(isWindBlacklisted('wu_IMEIS30')).toBe(false);  // 0.55
    expect(isWindBlacklisted('wu_ICAMBA8')).toBe(false);  // 0.54
  });

  it('does NOT blacklist healthy official stations', () => {
    expect(isWindBlacklisted('mg_14001')).toBe(false);    // Vigo Porto: gold standard
    expect(isWindBlacklisted('aemet_1387E')).toBe(false); // Alvedro airport
    expect(isWindBlacklisted('aemet_1428')).toBe(false);  // Lavacolla airport
  });
});

describe('scoreAllSpots — per-spot station exclusion (excludeStations)', () => {
  const limens = RIAS_SPOTS.find((s) => s.id === 'limens')!;
  const CANGAS = 'mc_ESGAL3600000036940A';

  it('Liméns ignores the excluded Cangas MG station even when in range', () => {
    const cangas = makeStation(CANGAS, limens.center[1], limens.center[0]);
    const reading = makeReading(CANGAS, msFromKt(12), 340);
    const results = scoreAllSpots([limens], [cangas], new Map([[CANGAS, reading]]), []);
    // Cangas is the only nearby station and it's excluded → no wind source left.
    expect(results.get('limens')!.verdict).toBe('unknown');
  });

  it('Liméns DOES read a non-excluded station at the same location', () => {
    const other = makeStation('wu_LIMENS_CTRL', limens.center[1], limens.center[0], 'wunderground');
    const reading = makeReading('wu_LIMENS_CTRL', msFromKt(12), 340);
    const results = scoreAllSpots([limens], [other], new Map([['wu_LIMENS_CTRL', reading]]), []);
    expect(results.get('limens')!.verdict).not.toBe('unknown');
  });
});

describe('scoreAllSpots — documented station-bias de-weighting', () => {
  // Without Lourido's shore lee (windShelter, tested on its own below): these tests are about station bias.
  const lourido = { ...RIAS_SPOTS.find((s) => s.id === 'lourido')!, windShelter: undefined };
  const CANGAS = 'mc_ESGAL3600000036940A'; // documented sheltered 0-150° (N/NE/E/SE)
  const [lon, lat] = lourido.center;

  // Same setup, only the wind DIRECTION changes: in Cangas's blind sector (N)
  // its low reading is demoted → consensus leans to the reliable station; in a
  // reliable sector (SW) it counts fully → consensus drags toward its low value.
  function consensusAt(dir: number) {
    const cangas = makeStation(CANGAS, lat, lon);
    const reliable = makeStation('wu_RELIABLE', lat, lon, 'wunderground');
    const readings = new Map([
      [CANGAS, makeReading(CANGAS, msFromKt(5), dir)],            // sheltered station reads low
      ['wu_RELIABLE', makeReading('wu_RELIABLE', msFromKt(15), dir)], // exposed station reads high
    ]);
    return scoreAllSpots([lourido], [cangas, reliable], readings, []).get('lourido')!;
  }

  it('demotes a station reading from its blind sector (consensus higher than when it counts fully)', () => {
    const blindN = consensusAt(10);    // N → Cangas blind → demoted
    const reliableSW = consensusAt(240); // SW → Cangas reliable → full weight
    expect(blindN.wind).not.toBeNull();
    expect(reliableSW.wind).not.toBeNull();
    expect(blindN.wind!.avgSpeedKt).toBeGreaterThan(reliableSW.wind!.avgSpeedKt);
  });

  it('a station with no documented bias is never demoted (control)', () => {
    const clean = makeStation('wu_CLEAN', lat, lon, 'wunderground');
    const readings = new Map([['wu_CLEAN', makeReading('wu_CLEAN', msFromKt(12), 10)]]);
    const r = scoreAllSpots([lourido], [clean], readings, []).get('lourido')!;
    expect(r.wind).not.toBeNull();
    expect(r.wind!.avgSpeedKt).toBeGreaterThan(10); // ~12 + calibration, not demoted
  });
});

// ── Provisional flag — cold-load readiness gate (O3) ─────────────

describe('provisional flag (cold-load readiness gate)', () => {
  const cesantes = RIAS_SPOTS.find((s) => s.id === 'cesantes')!;
  const castrelo = EMBALSE_SPOTS.find((s) => s.id === 'castrelo')!;

  /** Filler stations WITHOUT readings — raise stations.length only (partial set).
   *  Placed far away so they can never enter any spot's consensus. */
  function fillersNoReadings(n: number): NormalizedStation[] {
    return Array.from({ length: n }, (_, i) => makeStation(`wu_FILL${i}`, 43.9, -6.5, 'wunderground'));
  }

  /** Filler stations WITH fresh temp-only readings (windSpeed null) — raise the
   *  fresh-reading count (complete set) without contributing to wind consensus. */
  function fillersTempOnly(n: number): { stations: NormalizedStation[]; readings: [string, NormalizedReading][] } {
    const stations = Array.from({ length: n }, (_, i) => makeStation(`wu_TEMP${i}`, 43.9, -6.5, 'wunderground'));
    const readings: [string, NormalizedReading][] = stations.map((s) => [s.id, makeReading(s.id, null, null)]);
    return { stations, readings };
  }

  it('marks provisional with 1 wind source while the reading set is clearly partial (cold load)', () => {
    const main = makeStation('wu_MAIN', cesantes.center[1], cesantes.center[0], 'wunderground');
    const stations = [main, ...fillersNoReadings(9)]; // 10 stations, 1 fresh reading → 10% < 40%
    const readings = new Map([['wu_MAIN', makeReading('wu_MAIN', msFromKt(12), 225)]]);
    const r = scoreAllSpots([cesantes], stations, readings, []).get('cesantes')!;
    expect(r.provisional).toBe(true);
    // The engine still computes a verdict (the UI hides it) — flag, not scoring change
    expect(r.verdict).not.toBe('unknown');
  });

  it('does NOT mark provisional with 2+ wind sources even while the set is partial', () => {
    const a = makeStation('wu_A', cesantes.center[1], cesantes.center[0], 'wunderground');
    const b = makeStation('wu_B', cesantes.center[1] + 0.01, cesantes.center[0], 'wunderground');
    const stations = [a, b, ...fillersNoReadings(8)]; // 10 stations, 2 fresh → 20% < 40%
    const readings = new Map([
      ['wu_A', makeReading('wu_A', msFromKt(14), 225)],
      ['wu_B', makeReading('wu_B', msFromKt(14), 230)],
    ]);
    const r = scoreAllSpots([cesantes], stations, readings, []).get('cesantes')!;
    expect(r.provisional).toBe(false);
  });

  it('does NOT mark provisional with 1 wind source over a COMPLETE reading set (Embalse normal operation — flag must not stick)', () => {
    // Castrelo often runs on a single wind contribution in steady state — that is
    // a legitimate low-confidence verdict (scoringConfidence 'low'), NOT loading.
    const main = makeStation('skyx_TEST', castrelo.center[1], castrelo.center[0], 'skyx');
    const filler = fillersTempOnly(7);
    const stations = [main, ...filler.stations]; // 8 stations, 8 fresh readings → 100% ≥ 40%
    const readings = new Map<string, NormalizedReading>([
      ['skyx_TEST', makeReading('skyx_TEST', msFromKt(8), 250)],
      ...filler.readings,
    ]);
    const r = scoreAllSpots([castrelo], stations, readings, []).get('castrelo')!;
    expect(r.provisional).toBe(false);
    expect(r.verdict).toBe('sailing'); // 8kt verdict renders normally
    expect(r.scoringConfidence).toBe('low');
  });

  it('verdict and kt stay intact when not provisional (flag never alters scoring)', () => {
    const a = makeStation('wu_A', cesantes.center[1], cesantes.center[0], 'wunderground');
    const b = makeStation('wu_B', cesantes.center[1] + 0.01, cesantes.center[0], 'wunderground');
    const readings = new Map([
      ['wu_A', makeReading('wu_A', msFromKt(14), 225)],
      ['wu_B', makeReading('wu_B', msFromKt(14), 230)],
    ]);
    // Same inputs, with and without a partial station set around them
    const partial = scoreAllSpots([cesantes], [a, b, ...fillersNoReadings(8)], readings, []).get('cesantes')!;
    const complete = scoreAllSpots([cesantes], [a, b], readings, []).get('cesantes')!;
    expect(partial.provisional).toBe(false);
    expect(complete.provisional).toBe(false);
    expect(partial.verdict).toBe(complete.verdict);
    expect(partial.effectiveWindKt).toBe(complete.effectiveWindKt);
  });

  it('never marks surf spots provisional (wave-based verdict, separate pipeline)', () => {
    const patos = RIAS_SPOTS.find((s) => s.id === 'surf-patos')!;
    const main = makeStation('wu_SURF', patos.center[1], patos.center[0], 'wunderground');
    const stations = [main, ...fillersNoReadings(9)]; // clearly partial + 1 wind source
    const readings = new Map([['wu_SURF', makeReading('wu_SURF', msFromKt(12), 20)]]);
    const r = scoreAllSpots([patos], stations, readings, []).get('surf-patos')!;
    expect(r.provisional).toBe(false);
  });

  it('never hides a hard safety gate behind provisional (danger always renders)', () => {
    const main = makeStation('wu_DANGER', castrelo.center[1], castrelo.center[0], 'wunderground');
    const stations = [main, ...fillersNoReadings(9)]; // partial set + 1 source
    const readings = new Map([['wu_DANGER', makeReading('wu_DANGER', msFromKt(35), 250)]]);
    const r = scoreAllSpots([castrelo], stations, readings, []).get('castrelo')!;
    expect(r.hardGateTriggered).not.toBeNull(); // 35kt > maxWindKt 30
    expect(r.verdict).toBe('strong');
    expect(r.provisional).toBe(false);
  });
});

// ── getSourceQuality ─────────────────────────────────────
//
// This axis was inert for months. The table is keyed by network name
// (`meteogalicia`) and the function was handed a station id (`mg_10154`), so
// every lookup missed and fell through to the 0.7 default. Only `aemet` and
// `skyx` worked, because for those two the id prefix and the network name
// happen to be the same word — which is exactly why nobody spotted it.
describe('getSourceQuality — reads both vocabularies', () => {
  it('gives the official networks the weight the table says', () => {
    expect(getSourceQuality('aemet_1701X')).toBe(1.0);
    expect(getSourceQuality('mg_10154')).toBe(1.0);
  });

  it('weighs IPMA as the official national service it is, not as an unknown network', () => {
    // It fell through to the 0.7 default — the level of a backyard station.
    expect(getSourceQuality('ipma_1200551')).toBe(1.0);
    expect(getSourceQuality('ipma')).toBe(getSourceQuality('aemet'));
  });

  it('places the curated amateur network between official and unknown', () => {
    expect(getSourceQuality('mc_ESGAL3600000036202A')).toBe(0.85);
  });

  it('keeps consumer devices below', () => {
    expect(getSourceQuality('wu_IREDON16')).toBe(0.7);
    expect(getSourceQuality('nt_c3e8c6')).toBe(0.6);
    expect(getSourceQuality('skyx_SKY100')).toBe(0.6);
  });

  it('accepts a source name as well as an id', () => {
    // Passing station.source instead of station.id is an easy slip, and it
    // used to degrade silently to the default rather than fail.
    expect(getSourceQuality('meteogalicia')).toBe(1.0);
    expect(getSourceQuality('netatmo')).toBe(0.6);
  });

  it('ranks the networks in the intended order', () => {
    // The point of the axis: an official reading out-votes a backyard one.
    // While the lookup was broken these were all equal, which is the whole bug.
    expect(getSourceQuality('mg_10154')).toBeGreaterThan(getSourceQuality('mc_X'));
    expect(getSourceQuality('mc_X')).toBeGreaterThan(getSourceQuality('wu_X'));
    expect(getSourceQuality('wu_X')).toBeGreaterThan(getSourceQuality('nt_X'));
  });

  it('falls back to the default for something it does not know', () => {
    expect(getSourceQuality('quienquiera_123')).toBe(0.7);
  });
});

describe('AEMET is no longer excluded from the consensus for being hourly', () => {
  // 19-Aug at Castrelo: the app reported CALMA at 4-6kt for nine hours while
  // aemet_1701X — 1.7km from the water, listed in preferredStations, and the
  // station the thermal engine was validated on — measured a steady 8-12.2kt.
  // It was not down-weighted. A flat 30-minute gate dropped it outright, and
  // an hourly network is never that fresh, so it had never contributed once.
  const castrelo = EMBALSE_SPOTS.find(s => s.id === 'castrelo')!;
  const [spotLon, spotLat] = castrelo.center;

  /** Ribadavia's real position, and the age its readings actually arrive with. */
  function ribadavia(ageMin: number, kt: number) {
    const station = makeStation('aemet_1701X', 42.30, -8.1292, 'aemet');
    const reading = makeReading('aemet_1701X', msFromKt(kt), 221);
    reading.timestamp = new Date(Date.now() - ageMin * 60_000);
    return { station, reading };
  }

  it('counts a 100-minute-old AEMET reading — punctual for an hourly network', () => {
    const { station, reading } = ribadavia(100, 12);
    const score = scoreAllSpots([castrelo], [station], new Map([[station.id, reading]]), []).get('castrelo')!;
    expect(score.wind).not.toBeNull();
    expect(score.wind!.stationCount).toBeGreaterThan(0);
  });

  it('lets it move the verdict off calm, which is the whole point', () => {
    // Two neighbours reading the background flow, as on the 19th, plus
    // Ribadavia in the valley reading the real thing.
    const far = [
      { s: makeStation('wu_A', spotLat + 0.09, spotLon + 0.09, 'wunderground'), kt: 4 },
      { s: makeStation('wu_B', spotLat - 0.09, spotLon - 0.09, 'wunderground'), kt: 4 },
    ];
    const stations = far.map(f => f.s);
    const readings = new Map(far.map(f => [f.s.id, makeReading(f.s.id, msFromKt(f.kt), 280)]));

    const withoutRib = scoreAllSpots([castrelo], stations, readings, []).get('castrelo')!;

    const { station, reading } = ribadavia(100, 12);
    const withRib = scoreAllSpots(
      [castrelo],
      [...stations, station],
      new Map([...readings, [station.id, reading]]),
      [],
    ).get('castrelo')!;

    expect(withRib.wind!.stationCount).toBe(withoutRib.wind!.stationCount + 1);
    expect(withRib.wind!.avgSpeedKt).toBeGreaterThan(withoutRib.wind!.avgSpeedKt);
  });

  it('still drops one that has genuinely stopped', () => {
    const { station, reading } = ribadavia(8 * 60, 12);
    const score = scoreAllSpots([castrelo], [station], new Map([[station.id, reading]]), []).get('castrelo')!;
    // No survivors at all — the engine reports no wind rather than a zero.
    expect(score.wind).toBeNull();
  });

  it('does NOT extend the same grace to a five-minute network', () => {
    // 100 minutes is punctual for AEMET and twenty missed cycles for WU.
    const st = makeStation('wu_C', spotLat + 0.01, spotLon + 0.01, 'wunderground');
    const rd = makeReading(st.id, msFromKt(12), 221);
    rd.timestamp = new Date(Date.now() - 100 * 60_000);
    const score = scoreAllSpots([castrelo], [st], new Map([[st.id, rd]]), []).get('castrelo')!;
    expect(score.wind).toBeNull();
  });
});

describe('skyx_SKY100 — back in the wind consensus', () => {
  // It sat in WIND_BLACKLIST while the owner had the anemometer out of service
  // (jammed, link dropping). The hardware is back, so the entry went; these
  // pin that it stays out of the blacklist. What made reinstating safe is
  // elsewhere and tested there: a 24h-at-zero anemometer is nulled by quality
  // control (`readingQuality.test.ts`), and with wind around it a lone zero takes
  // the low-outlier weight — so a relapse cannot vote calm at 1.3x. Since 29-oct
  // a single 0/0 report is calm, not null (`readingFromSkyXReport`).
  it('is not excluded from the wind consensus', () => {
    expect(isWindBlacklisted('skyx_SKY100')).toBe(false);
  });

  it('reaches the verdict when it reports real wind next to the spot', () => {
    const castrelo = EMBALSE_SPOTS.find(s => s.id === 'castrelo')!;
    const [lon, lat] = castrelo.center;
    const st = makeStation('skyx_SKY100', lat, lon, 'skyx');
    const rd = makeReading('skyx_SKY100', msFromKt(18), 250);
    const score = scoreAllSpots([castrelo], [st], new Map([[st.id, rd]]), []).get('castrelo')!;
    expect(score.wind).not.toBeNull();
    expect(score.wind!.avgSpeedKt).toBeGreaterThan(10);
  });
});

// ── Direction agreement ─────────────────────────────────

describe('direction agreement', () => {
  const lourido = RIAS_SPOTS.find((s) => s.id === 'lourido')!;
  const [lon, lat] = lourido.center;
  const around = (dirs: number[]) => {
    const stations = dirs.map((_, i) => makeStation('st' + i, lat + 0.01 * (i % 2 ? 1 : -1), lon + 0.01 * (i < 2 ? 1 : -1)));
    const readings = new Map(dirs.map((d, i) => ['st' + i, makeReading('st' + i, msFromKt(9), d)] as const));
    return scoreAllSpots([lourido], stations, readings, []).get('lourido')!;
  };

  it('measures how well the sources agree on the direction', () => {
    expect(around([250, 255, 245, 250]).wind?.dirSteadiness).toBeGreaterThan(0.95);
    expect(around([60, 240, 70, 250]).wind?.dirSteadiness).toBeLessThan(0.5);
  });

  it('writes "dirección variable" in the summary when they do not agree', () => {
    // 25-Sep at midday the sources were split between the NE morning and the W afternoon.
    expect(around([60, 240, 70, 250]).summary).toContain('dirección variable');
    expect(around([250, 255, 245, 250]).summary).not.toContain('variable');
  });
});

describe('gustIsPlausible / peakPlausibleGustKt — the gust shown for a spot (29-sep)', () => {
  it('judges each gust against its own mean', () => {
    expect(gustIsPlausible(0, 37)).toBe(false);    // wu_IMARN3: gusts inside a dead mean
    expect(gustIsPlausible(3.9, 39)).toBe(false);  // same station, earlier
    expect(gustIsPlausible(36.9, 25.3)).toBe(false); // a mean above its own gust
    expect(gustIsPlausible(10, 21)).toBe(true);    // Limens: real, even with the spot mean sunk
    expect(gustIsPlausible(3, 11)).toBe(true);     // gusty light breeze
    expect(gustIsPlausible(29, 44)).toBe(true);    // Ons in the front
    expect(gustIsPlausible(40, 95)).toBe(false);   // above the Galician ceiling (90)
    expect(gustIsPlausible(42, 72)).toBe(true);    // A Gándara in the 29-sep front
    expect(gustIsPlausible(null, 20)).toBe(false); // no mean, nothing to check it against
  });

  it('reports the highest plausible gust: the exposed station is often the one telling the truth', () => {
    expect(peakPlausibleGustKt([36, 14, 12])).toBe(36); // Cies: the island, not the sheltered shore
    expect(peakPlausibleGustKt([22])).toBe(22);
    expect(peakPlausibleGustKt([])).toBeNull();
  });
});

describe('scoreAllSpots — the spot gust comes from the height of the water', () => {
  const cesantes = RIAS_SPOTS.find((s) => s.id === 'cesantes')!;
  const castrelo = EMBALSE_SPOTS.find((s) => s.id === 'castrelo')!;
  const at = (id: string, spot: typeof cesantes, altitude: number, dLat: number): NormalizedStation =>
    ({ ...makeStation(id, spot.center[1] + dLat, spot.center[0]), altitude });
  const gusty = (id: string, meanKt: number, gustKt: number): NormalizedReading =>
    ({ ...makeReading(id, msFromKt(meanKt), 225), windGust: msFromKt(gustKt) });

  it('Cesantes: a hill station 2 km away does not set the gust, a shore one does', () => {
    const results = scoreAllSpots([cesantes],
      [at('test_hill', cesantes, 260, 0.018), at('test_shore', cesantes, 19, -0.015)],
      new Map([['test_hill', gusty('test_hill', 9, 17)], ['test_shore', gusty('test_shore', 8, 11)]]), []);
    expect(results.get('cesantes')!.gustKt).toBeCloseTo(11, 0);
  });

  it('Cesantes with only the hill station: no gust', () => {
    const results = scoreAllSpots([cesantes], [at('test_hill', cesantes, 260, 0.018)],
      new Map([['test_hill', gusty('test_hill', 9, 17)]]), []);
    expect(results.get('cesantes')!.gustKt).toBeNull();
  });

  it('Castrelo keeps a station at 200 m: its limit is 250', () => {
    const results = scoreAllSpots([castrelo], [at('test_slope', castrelo, 200, 0.018)],
      new Map([['test_slope', gusty('test_slope', 9, 15)]]), []);
    expect(results.get('castrelo')!.gustKt).toBeCloseTo(15, 0);
  });
});

// ── Blind sectors keyed on the free stream (7-oct) ───────

describe('station blind sectors use the buoys direction', () => {
  // centro-ria: mg_10125 is not one of its preferred stations, so it weighs like any twin.
  const centro = RIAS_SPOTS.find(s => s.id === 'centro-ria')!;
  const buoy = (stationId: number, kt: number, dir: number): BuoyReading => ({
    stationId, stationName: String(stationId), timestamp: new Date().toISOString(),
    waveHeight: 1.0, wavePeriod: 8, waveDir: 300, waveHeightMax: null, wavePeriodMean: null,
    windSpeed: msFromKt(kt), windDir: dir, windGust: null,
    waterTemp: 14, airTemp: 16, humidity: null, dewPoint: null,
    airPressure: null, salinity: null, currentSpeed: null, currentDir: null,
    seaLevel: null,
  });
  const near = (b: BuoyReading, distKm = 5) => ({ buoy: b, distKm });

  it('freeStreamDirection: circular mean of the buoys, null without wind or when they disagree', () => {
    const n = freeStreamDirection([near(buoy(2248, 15, 350)), near(buoy(3221, 12, 10))])!;
    expect(Math.min(n, 360 - n)).toBeLessThan(10);
    expect(freeStreamDirection([])).toBeNull();
    expect(freeStreamDirection([near(buoy(2248, 2, 0))])).toBeNull();                     // calm
    expect(freeStreamDirection([near(buoy(2248, 15, 0)), near(buoy(3221, 15, 180))])).toBeNull(); // N vs S
    expect(freeStreamDirection([near(buoy(4273, 15, 0))])).toBeNull();                    // land copy (Cabo Udra)
  });

  // Cies read 5 kt from the S (eddy behind the island) with 15-18 kt N in the ria on 1-oct.
  // Keyed on its own vane, its N blind sector never fired.
  it('demotes a sheltered station whose own vane points outside its blind sector', () => {
    const vigo = buoy(3221, 15, 0);
    const score = (id: string) => scoreAllSpots(
      [centro], [makeStation(id, 42.22, -8.84)], new Map([[id, makeReading(id, msFromKt(7), 189)]]), [vigo],
    ).get('centro-ria')!.wind!.avgSpeedKt;
    expect(score('mg_10125')).toBeGreaterThan(score('mg_twin') + 0.5);
  });

  it('without buoys (inland) the blind sector still uses the own vane of the station', () => {
    const score = (id: string, dir: number) => scoreAllSpots(
      [centro], [makeStation(id, 42.22, -8.84), makeStation('mg_other', 42.24, -8.78)],
      new Map([[id, makeReading(id, msFromKt(5), dir)], ['mg_other', makeReading('mg_other', msFromKt(12), dir)]]), [],
    ).get('centro-ria')!.wind!.avgSpeedKt;
    expect(score('mg_10125', 0)).toBeGreaterThan(score('mg_twin', 0) + 0.5);  // N: inside the sector
    expect(score('mg_10125', 189)).toBe(score('mg_twin', 189));               // S: outside, as before
  });
});

// ── Coastal cold load: buoys not arrived yet (7-oct) ─────

describe('markProvisionalUntilBuoys', () => {
  const ria = RIAS_SPOTS.filter(s => ['centro-ria', 'patos'].includes(s.id) || s.category === 'surf');
  const centro = RIAS_SPOTS.find(s => s.id === 'centro-ria')!;
  const st = makeStation('mg_a', centro.center[1], centro.center[0]);

  it('turns sailing verdicts into "calculando", leaves surf spots alone and does not mutate the input', () => {
    const scores = scoreAllSpots(ria, [st], new Map([['mg_a', makeReading('mg_a', msFromKt(12), 0)]]), []);
    const sailingId = 'centro-ria' as const;
    expect(scores.get(sailingId)!.provisional).toBe(false);
    const marked = markProvisionalUntilBuoys(scores, ria);
    expect(marked.get(sailingId)!.provisional).toBe(true);
    expect(scores.get(sailingId)!.provisional).toBe(false);
    for (const sp of ria.filter(s => s.category === 'surf')) {
      expect(marked.get(sp.id)!.provisional).toBe(scores.get(sp.id)!.provisional);
    }
  });

  it('never hides a hard gate: danger always shows', () => {
    const scores = scoreAllSpots([centro], [st], new Map([['mg_a', makeReading('mg_a', msFromKt(45), 0)]]), []);
    expect(scores.get('centro-ria')!.hardGateTriggered).not.toBeNull();
    expect(markProvisionalUntilBuoys(scores, [centro]).get('centro-ria')!.provisional).toBe(false);
  });
});

describe('Lourido calibration (field truths 25-sep..14-oct)', () => {
  it('the consensus is not lifted by a fixed calibration: its lead sources are on the water', () => {
    const lourido = RIAS_SPOTS.find((s) => s.id === 'lourido')!;
    const [lon, lat] = lourido.center;
    const st = makeStation('wu_LOU_CTRL', lat, lon, 'wunderground');
    const r = scoreAllSpots([lourido], [st], new Map([[st.id, makeReading(st.id, msFromKt(5), 240)]]), []).get('lourido')!;
    // 14-oct 16:09 / 17:50 / 19:12: raw 5.1-5.8 kt with 4-6 on the water; the +1 put the figure out of the band
    expect(r.wind!.avgSpeedKt).toBeCloseTo(r.wind!.rawAvgSpeedKt, 1);
  });
});

// ── Wave source per spot (15-oct) ────────────────────────

describe('waves only from the spot own wave buoys', () => {
  const silleiro = (waveHeight: number): BuoyReading => ({
    stationId: 2248, stationName: 'Cabo Silleiro', timestamp: new Date().toISOString(),
    waveHeight, wavePeriod: 12, waveDir: 300, waveHeightMax: null, wavePeriodMean: null,
    windSpeed: null, windDir: null, windGust: null,
    waterTemp: 16, airTemp: 17, humidity: null, dewPoint: null,
    airPressure: null, salinity: null, currentSpeed: null, currentDir: null,
    seaLevel: null,
  });
  const calmAt = (id: string) => {
    const spot = RIAS_SPOTS.find((s) => s.id === id)!;
    const st = makeStation(`mg_${id}`, spot.center[1], spot.center[0]);
    return { spot, st, readings: new Map([[st.id, makeReading(st.id, msFromKt(4), 300)]]) };
  };

  // 15-oct 19:00: Vao in 4 kt read «FUERTE» from Silleiro's open-ocean 2,7 m
  it('Vao in 4 kt is not strong because of the open-ocean swell at Silleiro', () => {
    const { spot, st, readings } = calmAt('vao');
    const r = scoreAllSpots([spot], [st], readings, [silleiro(2.7)]).get('vao')!;
    expect(r.hardGateTriggered).toBeNull();
    expect(r.verdict).not.toBe('strong');
    expect(r.waves).toBeNull();
  });

  const swanAt = (hs: number) => new Map([['cies-ria', hs]]);
  const scoreCies = (buoyM: number, swan?: Map<string, number>) => {
    const { spot, st, readings } = calmAt('cies-ria');
    return scoreAllSpots([spot], [st], readings, [silleiro(buoyM)], undefined, undefined, undefined, undefined, undefined, undefined, swan).get('cies-ria')!;
  };

  // 21-oct 13 h: Silleiro 3,4 m, SWAN 2,1 m at the spot, about a metre at Patos. Not closed.
  it('decides on the sea AT the spot: SWAN 2,1 m does not close a 3 m gate with 3,4 m at Silleiro', () => {
    const r = scoreCies(3.4, swanAt(2.08));
    expect(r.hardGateTriggered).toBeNull();
    expect(r.waves!.waveHeight).toBeCloseTo(3.4, 1);
    expect(r.waves!.localHeight).toBeCloseTo(2.08, 2);
    expect(r.waves!.localSource).toBe('swan');
  });

  it('without SWAN it estimates from Silleiro with the spot factor, and says so', () => {
    const r = scoreCies(3.4);
    expect(r.waves!.localSource).toBe('estimate');
    expect(r.waves!.localHeight).toBeCloseTo(2.04, 2);
    expect(r.hardGateTriggered).toBeNull();
  });

  it('a big sea at the spot still closes it, named as the sea', () => {
    const r = scoreCies(5.5, swanAt(3.4));
    expect(r.hardGateKind).toBe('wave');
    expect(r.summary).toContain('en la zona (SWAN, modelo)');
    expect(r.summary).toContain('Cabo Silleiro 5,5 m (mar abierto)');
    expect(r.summary).toContain('No es viento');
  });

  it('compares the sea at the precision it is shown with (3,04 m is not «3,0 m > 3 m»)', () => {
    expect(scoreCies(5, swanAt(3.04)).hardGateKind).toBeNull();
    expect(scoreCies(5, swanAt(3.06)).hardGateKind).toBe('wave');
  });

  it('the middle of the ria decides on its own sea too (its 2 m gate could never fire)', () => {
    const { spot, st, readings } = calmAt('centro-ria');
    const calm = scoreAllSpots([spot], [st], readings, [silleiro(3.4)]).get('centro-ria')!;
    expect(calm.waves!.localSource).toBe('estimate');
    expect(calm.hardGateTriggered).toBeNull();
    const storm = scoreAllSpots([spot], [st], readings, [silleiro(6)], undefined, undefined, undefined, undefined, undefined, undefined, new Map([['centro-ria', 2.3]])).get('centro-ria')!;
    expect(storm.hardGateKind).toBe('wave');
  });

  it('a harbour gauge never stands for a spot sea state', () => {
    const { spot, st, readings } = calmAt('vao');
    const gauge = { ...silleiro(0.05), stationId: 3221, stationName: 'Vigo (marea)' };
    expect(scoreAllSpots([spot], [st], readings, [gauge]).get('vao')!.waves).toBeNull();
  });

  it('every wave buoy is also a preferred buoy (else the selection drops it past 30 km)', () => {
    for (const s of [...RIAS_SPOTS, ...EMBALSE_SPOTS]) {
      for (const id of s.waveBuoys ?? []) expect(s.preferredBuoys).toContain(id);
    }
  });
});

// ── Shore shelter by direction (windShelter) ─────────────

describe('windShelter', () => {
  const lourido = RIAS_SPOTS.find(s => s.id === 'lourido')!;
  const bare = { ...lourido, windShelter: undefined };
  const at = (spot: typeof lourido, dir: number) => {
    const station = makeStation('t1', lourido.center[1], lourido.center[0]);
    const reading = makeReading('t1', msFromKt(12), dir);
    return scoreAllSpots([spot], [station], new Map([['t1', reading]]), []).get('lourido')!.wind!.avgSpeedKt;
  };

  it('Lourido has a measured lee with N-NE', () => {
    expect(lourido.windShelter).toEqual([{ fromDeg: 300, toDeg: 90, factor: 0.81 }]);
  });

  it('cuts the consensus with a wind from inside the arc (NE)', () => {
    expect(at(lourido, 40)).toBeCloseTo(at(bare, 40) * 0.81, 0);
    expect(at(lourido, 40)).toBeLessThan(at(bare, 40));
  });

  it('wraps through north (NW) and leaves S-W alone', () => {
    expect(at(lourido, 330)).toBeLessThan(at(bare, 330));
    expect(at(lourido, 225)).toBe(at(bare, 225));
  });
});

describe('dirInArc', () => {
  it('handles plain and wrapping arcs', async () => {
    const { dirInArc } = await import('./spotScoringEngine');
    expect(dirInArc(45, 0, 90)).toBe(true);
    expect(dirInArc(120, 0, 90)).toBe(false);
    expect(dirInArc(350, 300, 90)).toBe(true);
    expect(dirInArc(10, 300, 90)).toBe(true);
    expect(dirInArc(200, 300, 90)).toBe(false);
    expect(dirInArc(-20, 300, 90)).toBe(true);
  });
});

describe('Bocana terral in the engine — a measured figure, nothing added', () => {
  const bocana = RIAS_SPOTS.find(s => s.id === 'bocana')!;
  const blank: BuoyReading = {
    stationId: 0, stationName: '', timestamp: '',
    waveHeight: null, waveHeightMax: null, wavePeriod: null, wavePeriodMean: null, waveDir: null,
    windSpeed: null, windDir: null, windGust: null,
    waterTemp: null, airTemp: null, airPressure: null,
    currentSpeed: null, currentDir: null, salinity: null, seaLevel: null,
    humidity: null, dewPoint: null,
  };
  const score = (vigoKt: number, marinKt: number) => {
    const timestamp = new Date().toISOString();
    const buoys: BuoyReading[] = [
      { ...blank, stationId: 1251, timestamp, waterTemp: 16, airTemp: 12, humidity: 85 },
      { ...blank, stationId: 3221, timestamp, windSpeed: msFromKt(vigoKt), windDir: 60 },
      { ...blank, stationId: 3223, timestamp, windSpeed: msFromKt(marinKt), windDir: 60 },
    ];
    const station = makeStation('mg_test', bocana.center[1], bocana.center[0]);
    const reading = { ...makeReading('mg_test', msFromKt(3), 60), solarRadiation: 300 };
    return scoreAllSpots([bocana], [station], new Map([['mg_test', reading]]), buoys).get('bocana')!;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-04T09:33:00+01:00'));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('never shows more than the strongest thing measured', () => {
    const s = score(7, 8);
    expect(s.summary).toMatch(/Terral/);
    expect(s.effectiveWindKt!).toBeLessThanOrEqual(8);
  });

  it('a strong Marin does not lift the figure over the consensus', () => {
    const s = score(5, 15);
    // Marín names the terral, never its figure: it is another ría (terral review of 11-dic-2026, B)
    expect(s.summary).toMatch(/lo confirma Marín, otra ría/);
    expect(s.summary).not.toMatch(/boya de Marín/);
    expect(s.bocana).toMatchObject({ active: true });
    expect(s.effectiveWindKt!).toBeLessThanOrEqual(Math.max(s.wind!.avgSpeedKt, 5));
  });
});
