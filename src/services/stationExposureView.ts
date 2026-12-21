/**
 * What the station card says about a station's measured exposure (station_calibration, nightly, against the free
 * stream of Ons, Sálvora, Cabo Udra and A Lanzada in the afternoons): whether it follows the wind at all, and how much
 * of the free wind it reads from the direction blowing now. A measurement, said as one: no advice.
 *
 * Why not «compare with the neighbours»: tried on 21-dec against the stations measured with a buoy, it failed.
 * Inland gardens are sheltered, so the exposed stations read «high» against them.
 */
import type { StationExposure } from './idwInterpolation';

/** The four free-stream sites (ingestor/calibrationLogic.ts, COMBINED_REFERENCE_SITES; a test keeps them equal).
 *  Against themselves they read about 1 by construction: the card names them instead of giving a share. */
export const REFERENCE_SITE_IDS: readonly string[] = ['mg_10126', 'mg_10134', 'mg_10905', 'mg_19069'];

/** Bands of the share of the free wind. One place: the bar, the wheel and its legend read them. */
export const EXPOSURE_FULL = 0.8;
export const EXPOSURE_PART = 0.5;
export type ExposureLevel = 'full' | 'part' | 'sheltered';

export function exposureLevel(ratio: number): ExposureLevel {
  return ratio >= EXPOSURE_FULL ? 'full' : ratio >= EXPOSURE_PART ? 'part' : 'sheltered';
}

/** Under this the wind has no direction worth naming: the card gives the overall share instead. */
const CALM_KT = 2;

/** 45° sector of a «from» direction, 0 = N … 7 = NW: the same cut as the calibration's table. */
export function sectorOf(dirDeg: number): number {
  return Math.round((((dirDeg % 360) + 360) % 360) / 45) % 8;
}

export type ExposureView =
  | { kind: 'dead' }
  | { kind: 'reference' }
  | {
      kind: 'share';
      /** Share of the free wind, 0..1 (capped at 1 for the bar). */
      ratio: number;
      level: ExposureLevel;
      /** The sector the share belongs to, or null when it is the overall figure. */
      sector: number | null;
      /** Per sector, as measured (null where the sector lacked hours): the wheel. */
      sectors: (number | null)[];
    };

/**
 * Null when there is nothing measured to say (no calibration, too few hours, no comparable reference): the card then
 * shows nothing rather than a line saying so.
 */
export function exposureView(
  stationId: string,
  exposure: StationExposure | undefined,
  dirDeg: number | null | undefined,
  speedKt: number | null | undefined,
): ExposureView | null {
  if (REFERENCE_SITE_IDS.includes(stationId)) return { kind: 'reference' };
  if (!exposure) return null;
  if (exposure.status === 'dead') return { kind: 'dead' };
  if (exposure.status === 'unreferenced' || exposure.status === 'insufficient') return null;

  const blowing = dirDeg != null && Number.isFinite(dirDeg) && speedKt != null && speedKt >= CALM_KT;
  const sector = blowing ? sectorOf(dirDeg) : null;
  const bySector = sector != null ? exposure.sectors[sector] : null;
  const ratio = bySector ?? exposure.ratio;
  if (ratio == null || !Number.isFinite(ratio)) return null;
  return {
    kind: 'share',
    ratio: Math.max(0, Math.min(1, ratio)),
    level: exposureLevel(ratio),
    sector: bySector != null ? sector : null,
    sectors: exposure.sectors,
  };
}

export const SECTOR_NAMES = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

/** The card's one sentence. «Con este viento ve el 40 % del viento de los cabos.» No direction name: the card's head
 *  names it with 16 points (ENE) and the table has 8 (NE), and the two side by side read as a contradiction. */
export function exposureSentence(view: Extract<ExposureView, { kind: 'share' }>): string {
  const pct = Math.round(view.ratio * 100);
  const share = pct >= 100 ? 've lo mismo que los cabos' : `ve el ${pct} % del viento de los cabos`;
  return view.sector != null ? `Con este viento ${share}.` : `En conjunto ${share}.`;
}
