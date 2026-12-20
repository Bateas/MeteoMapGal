/**
 * The strong-wind safety alert in the spot card: the same areas the push and the Telegram message
 * come from (/api/v1/safety/wind, computed by the ingestor with assessStrongWind), turned into one
 * line. Nothing is decided here: the card only says what the alert says.
 */

export type WindSafetyLevel = 'aviso' | 'peligro';

export interface WindSafetyEvidence {
  name: string;
  gustKt: number;
  meanKt: number;
  atMs?: number;
  before?: { gustKt: number; atMs: number };
}

export interface WindSafetyArea {
  area: string;
  sector: string;
  level: WindSafetyLevel;
  singleSource: boolean;
  evidence: WindSafetyEvidence[];
  /** Spots near the gusts, strongest first. */
  spotIds: string[];
}

/** The area whose alert covers this spot, or null. */
export function windSafetyForSpot(areas: readonly WindSafetyArea[] | null | undefined, spotId: string): WindSafetyArea | null {
  return areas?.find((a) => a.spotIds.includes(spotId)) ?? null;
}

function hour(ms: number): string {
  return new Date(ms).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });
}

/** «Viento fuerte medido cerca» and the gusts behind it, with their hour. */
export function windSafetyCardText(a: WindSafetyArea): { title: string; detail: string } {
  const shown = a.evidence.slice(0, 2).map((e) => {
    let t = `${Math.round(e.gustKt)} kt en ${e.name}`;
    if (e.atMs != null) t += ` a las ${hour(e.atMs)}`;
    if (e.before) t += ` (antes ${Math.round(e.before.gustKt)} kt a las ${hour(e.before.atMs)})`;
    return t;
  });
  let detail = `Rachas de ${shown.join(' y ')}.`;
  if (a.singleSource) detail += ' Lo mide una sola estación.';
  if (a.level === 'peligro') detail += ' Peligroso para embarcaciones ligeras.';
  return { title: a.level === 'peligro' ? 'Viento muy fuerte medido cerca' : 'Viento fuerte medido cerca', detail };
}

/**
 * `?simwind=<spotId>` (demo): Ribadavia's two readings of 19-dic for an inland spot, the Vigo gusts
 * of the same day for any other. `?simwind=<spotId>,peligro` forces the higher level.
 */
export function simulatedWindSafety(value: string, nowMs: number): WindSafetyArea[] {
  const [spotId, lvl] = value.split(',');
  if (!spotId) return [];
  const level: WindSafetyLevel = lvl === 'peligro' ? 'peligro' : 'aviso';
  const inland = ['castrelo', 'belesar', 'velle'].includes(spotId);
  const at = nowMs - 35 * 60_000;
  return [inland
    ? {
      area: 'embalse', sector: 'embalse', level: 'aviso', singleSource: true, spotIds: [spotId],
      evidence: [{ name: 'Ribadavia', gustKt: 36, meanKt: 17, atMs: at, before: { gustKt: 37, atMs: at - 60 * 60_000 } }],
    }
    : {
      area: 'sim', sector: 'rias', level, singleSource: false, spotIds: [spotId],
      evidence: [{ name: 'Cíes', gustKt: level === 'peligro' ? 53 : 37, meanKt: 30, atMs: at }, { name: 'Porto de Vigo', gustKt: level === 'peligro' ? 52 : 36, meanKt: 25, atMs: at }],
    }];
}
