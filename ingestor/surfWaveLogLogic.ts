/**
 * Pure part of the surf wave log (surfWaveLog.ts): one row per surf beach and hour with the wave
 * the map shows there, built with the map's own function so the two cannot drift apart.
 */
import { beachWaveAt, nearestHour, type SurfSpotShape } from '../src/services/surfVerdictEngine.js';
import { DEFAULT_COASTAL_FACTOR } from '../src/services/surfVerdictEngine.js';
import type { MarineForecastHour as MapHour } from '../src/api/marineClient.js';
import type { MarineForecastHour, MarineSource } from './forecastFetcher.js';
import type { UswanHour } from './meteoSixFetcher.js';

/** A buoy reading older than this says nothing about the sea of the hour. */
export const BUOY_MAX_AGE_MS = 3 * 3_600_000;

export interface BuoyWave {
  timeMs: number;
  heightM: number;
  periodS: number | null;
  dirDeg: number | null;
}

/**
 * Where the nearshore model is asked for each surf beach: the closest point in the water found with data,
 * within ~500 m of the sand (29-dic-2026). At the sand of Patos and A Lanzada it has none (code 217).
 */
export const NEARSHORE_POINTS = [
  { id: 'surf-patos',     lat: 42.157, lon: -8.829 },
  { id: 'surf-lanzada',   lat: 42.448, lon: -8.881 },
  { id: 'surf-corrubedo', lat: 42.556, lon: -9.033 },
  { id: 'surf-montalvo',  lat: 42.394, lon: -8.853 },
] as const;

export interface SurfWaveRow {
  timeMs: number;
  spotId: string;
  source: MarineSource;
  forecastTimeMs: number;
  rawHeightM: number;
  /** Total sea of the same model and hour: what the nearshore height compares with (raw is the swell alone). */
  totalHeightM: number | null;
  periodS: number | null;
  waveDir: number | null;
  coastalFactor: number;
  alignment: number;
  beachHeightM: number;
  buoy: BuoyWave | null;
  /** The nearshore model at that hour, null when it had none. */
  nearshore: { timeMs: number; heightM: number } | null;
}

/** The start of the hour `nowMs` falls in. */
export function hourOf(nowMs: number): number {
  return Math.floor(nowMs / 3_600_000) * 3_600_000;
}

/**
 * The row for one beach, or null when the model has no usable hour near now (the map would say
 * «no wave data»). The hour is handed to the map's function as the browser receives it: the API
 * sends no swell direction, so the sea's direction stands in.
 */
export function surfWaveRow(
  spotId: string,
  spot: SurfSpotShape,
  hours: MarineForecastHour[],
  source: MarineSource,
  buoy: BuoyWave | null,
  nowMs: number,
  nearshoreHours: readonly UswanHour[] = [],
): SurfWaveRow | null {
  const asMap: MapHour[] = hours.map((h) => ({ ...h, swellDirection: null }));
  const h = nearestHour(asMap, nowMs);
  if (!h) return null;
  const w = beachWaveAt(spot, h);
  if (!(w.rawHeight > 0)) return null;
  const fresh = buoy && nowMs - buoy.timeMs <= BUOY_MAX_AGE_MS && nowMs >= buoy.timeMs - 3_600_000 ? buoy : null;
  // The nearshore hour closest to the forecast hour used, so the two heights are of the same moment.
  const near = nearestHour(nearshoreHours.filter((x) => x.waveHeight != null), h.time.getTime());
  return {
    timeMs: hourOf(nowMs),
    spotId,
    source,
    forecastTimeMs: h.time.getTime(),
    rawHeightM: w.rawHeight,
    totalHeightM: h.waveHeight,
    periodS: w.period > 0 ? w.period : null,
    waveDir: w.swellDir,
    coastalFactor: spot.coastalFactor ?? DEFAULT_COASTAL_FACTOR,
    alignment: w.alignment,
    beachHeightM: w.height,
    buoy: fresh,
    nearshore: near ? { timeMs: near.time.getTime(), heightM: near.waveHeight! } : null,
  };
}

export const SURF_WAVE_COLS = 17;

/** Placeholders and values for one multi-row INSERT, in the column order of surfWaveLog.ts. */
export function surfWaveInsertParts(rows: SurfWaveRow[]): { tuples: string; values: unknown[] } {
  const values: unknown[] = [];
  const tuples = rows.map((r, i) => {
    values.push(
      new Date(r.timeMs), r.spotId, r.source, new Date(r.forecastTimeMs),
      r.rawHeightM, r.periodS, r.waveDir, r.coastalFactor, r.alignment, r.beachHeightM,
      r.buoy ? new Date(r.buoy.timeMs) : null, r.buoy?.heightM ?? null, r.buoy?.periodS ?? null, r.buoy?.dirDeg ?? null,
      r.totalHeightM, r.nearshore ? new Date(r.nearshore.timeMs) : null, r.nearshore?.heightM ?? null,
    );
    const b = i * SURF_WAVE_COLS;
    return `(${Array.from({ length: SURF_WAVE_COLS }, (_, k) => `$${b + k + 1}`).join(',')})`;
  });
  return { tuples: tuples.join(','), values };
}
