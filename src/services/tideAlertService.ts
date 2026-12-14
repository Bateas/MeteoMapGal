/**
 * Tide strength — derives the Spanish "coeficiente de marea" from the day's
 * predicted heights, classifies the band, and says in plain words how much
 * the sea moves today (the tide panel).
 *
 * Mariscadores recreativos and surfistas plan around BAJAMARES VIVAS
 * (extreme low tides), and the coefficient alone means nothing to a casual
 * visitor.
 *
 * The strip's old "aguas vivas (coef N)" alert left in 3.0.0: the strip now
 * gives the meteorological tide measured at the gauge (meteoTideService).
 *
 * Pure module — no fetches, no React. Inputs come from `tideClient`.
 */

import type { TidePoint } from '../api/tideClient';

// ── Coeficiente de marea ──────────────────────────────────

/**
 * Convert tidal amplitude (height difference between consecutive high/low)
 * into the Spanish coeficiente scale (0-120).
 *
 * Standard reference (IHM): coef 120 ≈ 4.0 m amplitude (Galician Atlantic
 * extremes), coef 50 ≈ 2.0 m (typical), coef 20 ≈ 0.7 m (neaps).
 *
 * Galician Atlantic gradient is steeper than the Bay of Biscay average,
 * so we calibrate against amplitude_max ≈ 4.2 m observed in Vigo. Output
 * clamped to 20-120 (matches IHM bulletins).
 */
export function tideCoefficient(amplitudeM: number | null | undefined): number | null {
  if (amplitudeM == null || !Number.isFinite(amplitudeM) || amplitudeM <= 0) return null;
  const raw = (amplitudeM / 4.2) * 120;
  return Math.max(20, Math.min(120, Math.round(raw)));
}

export type TideCategory = 'muertas' | 'medias' | 'vivas' | 'extremas';

/**
 * Classify a coefficient into the four standard IHM bands.
 *   < 45       muertas
 *   45-69      medias
 *   70-99      vivas
 *   ≥ 100      extremas (high-amplitude springs, intermareal exposure)
 */
export function coefCategory(coef: number | null | undefined): TideCategory | null {
  if (coef == null || !Number.isFinite(coef)) return null;
  if (coef < 45) return 'muertas';
  if (coef < 70) return 'medias';
  if (coef < 100) return 'vivas';
  return 'extremas';
}

// ── Casual strength translation (on-demand, for non-experts) ──

export interface TideStrength {
  /** Spanish coefficient 20-120 */
  coef: number;
  category: TideCategory;
  /** Short headline, e.g. "Marea muy viva" */
  label: string;
  /** Plain-language one-liner a non-expert understands (no coefficient jargon) */
  casual: string;
  /** 0-1, for a strength bar (coef normalised over the 20-120 scale) */
  strength: number;
  /** coef ≥ 100 — among the strongest tides of the year (the ~4 m / 0.4 m ceiling in Vigo) */
  isSeasonalPeak: boolean;
}

/**
 * Largest single high→low (or low→high) amplitude across a day's tide points
 * (m) — the day's strongest cycle, the value that best represents "how big is
 * the tide today" and feeds the coefficient.
 */
export function peakAmplitude(points: TidePoint[]): number | null {
  if (!points || points.length < 2) return null;
  let max = 0;
  for (let i = 1; i < points.length; i++) {
    const d = Math.abs(points[i].height - points[i - 1].height);
    if (d > max) max = d;
  }
  return max > 0 ? max : null;
}

/**
 * Translate a tidal amplitude into a casual, jargon-free description of how
 * much the sea moves today. The "coeficiente"/"+ -" scale means nothing to a
 * casual visitor (the recurring user complaint), so this pairs the number with
 * plain words + a strength bar. Returns null when there isn't enough data.
 */
export function describeTideStrength(amplitudeM: number | null | undefined): TideStrength | null {
  const coef = tideCoefficient(amplitudeM);
  if (coef == null) return null;
  const category = coefCategory(coef)!;
  const strength = Math.max(0, Math.min(1, (coef - 20) / 100));
  let label: string;
  let casual: string;
  switch (category) {
    case 'muertas':
      label = 'Marea muerta';
      casual = 'El mar apenas sube y baja hoy';
      break;
    case 'medias':
      label = 'Marea media';
      casual = 'Subida y bajada normales';
      break;
    case 'vivas':
      label = 'Marea viva';
      casual = 'El mar baja bastante — buen rato para marisqueo a pie';
      break;
    default: // extremas
      label = 'Marea muy viva';
      casual = 'El mar baja a tope — gran marisqueo a pie; con barco, ojo a las piedras';
      break;
  }
  return { coef, category, label, casual, strength, isSeasonalPeak: coef >= 100 };
}
