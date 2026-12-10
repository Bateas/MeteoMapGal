/**
 * Where a measured value is going, next to its figure in a station card: temperature, humidity and dew point over
 * one hour, pressure over three. It only SHOWS the change («baja 2,1° en 1 h»): what it means (fog on the way, put a
 * coat on) is the reader's, never the card's.
 *
 * The change is the newest reading minus the reading nearest to one window before it: two real readings, so the
 * figure can be checked by hand. No reading near that instant, or a newest one that is no longer «now»: nothing.
 *
 * Thresholds measured on the archive (10-dec-2026, 10-minute official stations, ~400,000 hourly comparisons per
 * variable in three weeks of December and three of August). «estable» sits around the median hour and «strong»
 * around one hour in ten to twenty, with one set of round figures for both seasons:
 *   temperature 1 h  p50 0.4-0.7  p90 1.5-2.3  p95 2.1-2.9 °C
 *   humidity    1 h  p50 1-3      p90 7-10     p95 10-13 points
 *   dew point   1 h  p50 0.3      p90 1.1-1.2  p95 1.5-1.7 °C
 *   pressure    3 h  p50 0.7      p90 2.0      p95 2.6 hPa (December only: no pressure archived in August)
 */
import type { WindDrift } from './windTrendService';

export type DriftKind = 'temperature' | 'humidity' | 'dewPoint' | 'pressure';

export interface ValuePoint {
  t: number;
  v: number;
}

export interface ValueDrift {
  dir: WindDrift;
  /** Signed change, already rounded to what the card prints. */
  delta: number;
  /** A change this size is rare: the card prints it in bold. */
  strong: boolean;
  /** The window the change covers, in hours. */
  hours: number;
}

interface DriftRule {
  hours: number;
  /** How far from «one window ago» the older reading may be. */
  toleranceMin: number;
  /** Decimals the card prints: the change is judged after rounding, so word and figure never disagree. */
  digits: number;
  /** Under this the value is «estable». */
  steady: number;
  /** From this on the change is «strong». */
  strong: number;
}

export const DRIFT_RULES: Record<DriftKind, DriftRule> = {
  temperature: { hours: 1, toleranceMin: 15, digits: 1, steady: 0.5, strong: 2 },
  humidity: { hours: 1, toleranceMin: 15, digits: 0, steady: 3, strong: 10 },
  dewPoint: { hours: 1, toleranceMin: 15, digits: 1, steady: 0.5, strong: 1.5 },
  pressure: { hours: 3, toleranceMin: 20, digits: 1, steady: 1, strong: 2.5 },
};

/** Past this the newest reading is not «now» and a trend would be about another moment. */
export const VALUE_DRIFT_MAX_AGE_MIN = 40;

const usable = (p: ValuePoint) => Number.isFinite(p.t) && Number.isFinite(p.v);

export function valueDrift(kind: DriftKind, points: readonly ValuePoint[], now: number = Date.now()): ValueDrift | null {
  const rule = DRIFT_RULES[kind];

  let newest: ValuePoint | null = null;
  for (const p of points) {
    if (!usable(p) || p.t > now) continue;
    if (!newest || p.t > newest.t) newest = p;
  }
  if (!newest || now - newest.t > VALUE_DRIFT_MAX_AGE_MIN * 60_000) return null;

  const target = newest.t - rule.hours * 3_600_000;
  let before: ValuePoint | null = null;
  let nearest = rule.toleranceMin * 60_000;
  for (const p of points) {
    if (!usable(p)) continue;
    const off = Math.abs(p.t - target);
    if (off <= nearest) { nearest = off; before = p; }
  }
  if (!before) return null;

  const scale = 10 ** rule.digits;
  const delta = Math.round((newest.v - before.v) * scale) / scale;
  const size = Math.abs(delta);
  if (size < rule.steady) return { dir: 'estable', delta: 0, strong: false, hours: rule.hours };
  return { dir: delta > 0 ? 'sube' : 'baja', delta, strong: size >= rule.strong, hours: rule.hours };
}
