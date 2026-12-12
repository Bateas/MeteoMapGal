/**
 * Mornings with terral in the Ría de Vigo: what the cards say and whom they ask (terral review of 11-dic-2026).
 *
 * On 8 and 10-dic people on the water had about 15 kt while the port instruments, and so the app, read 4-7 kt:
 * with terral the land consensus reads a quarter to a half of the water. The figure is not touched until the
 * shadow forecast of the water passes its exam; until then the card says so in words, and asks the observers
 * for the one thing that exam needs, a report with knots.
 *
 * The terral state comes from the Bocana spot, the only one with the detector: the same morning wind reaches
 * Cesantes and the mouth (Cíes), so their cards ask too.
 */
import { activeSimParams } from '../config/simulation';

export const TERRAL_ASK_SPOTS: readonly string[] = ['bocana', 'cesantes', 'cies-ria'];

/** Shown on the Bocana card while the detector sees terral. No figure on purpose. */
export const TERRAL_NOTE = 'Con terral, en el agua suele haber bastante más viento del que miden los puertos.';

/** Shown to observers only, above the report, while there is terral. */
export const TERRAL_ASK = 'Hay terral en la ría. Si estás en el agua, dinos cuántos nudos hay: es el dato que nos falta.';

/** `?simterral`: a terral morning, to review the cards without waiting for one (config/simulation.ts). */
export const terralSimulated = (search?: string): boolean => activeSimParams(search).includes('simterral');

export const terralOn = (scores: ReadonlyMap<string, { bocana?: { active: boolean } | null }>): boolean =>
  scores.get('bocana')?.bocana?.active === true;

export const terralAskFor = (spotId: string, on: boolean): string | null =>
  on && TERRAL_ASK_SPOTS.includes(spotId) ? TERRAL_ASK : null;
