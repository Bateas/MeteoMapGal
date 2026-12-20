/**
 * The strong-wind safety alert as it stands now, for the spot card (/api/v1/safety/wind).
 *
 * Same function (assessStrongWind) and same rows (latestRows.ts) as the analyzer that sends the
 * push and the Telegram message, so a phone that rings «Viento fuerte - Castrelo» opens a card that
 * says the same. On 19-dic Ribadavia measured 35-40 kt from 06 to 12 h and the Castrelo card said
 * BUENO: the map's own gust gate asks for a second instrument the valley never has.
 *
 * Only the areas with a level go out. No episode state: the card shows what is measured now, the
 * push and Telegram decide when to ring.
 */
import { assessStrongWind, safetySpots, type WindSafetyAssessment, type WindSafetyLevel } from './windSafetyLogic.js';
import { getLatestReadings, getLatestBuoys, singleSourceHistory } from './latestRows.js';
import type { StationReading } from './analyzerLogic.js';

export interface WindSafetyNowEvidence {
  name: string;
  gustKt: number;
  meanKt: number;
  /** When the reading was taken (epoch ms), when the row carries it. */
  atMs?: number;
  before?: { gustKt: number; atMs: number };
}

export interface WindSafetyNowArea {
  area: string;
  sector: string;
  level: WindSafetyLevel;
  singleSource: boolean;
  evidence: WindSafetyNowEvidence[];
  spotIds: string[];
}

/** The public shape: areas with a level, whole knots, at most five sources each. */
export function toWindSafetyNow(assessments: WindSafetyAssessment[]): WindSafetyNowArea[] {
  const out: WindSafetyNowArea[] = [];
  for (const a of assessments) {
    if (!a.level) continue;
    out.push({
      area: a.area,
      sector: a.sector,
      level: a.level,
      singleSource: a.singleSource,
      evidence: a.evidence.slice(0, 5).map((e) => ({
        name: e.name,
        gustKt: Math.round(e.gustKt),
        meanKt: Math.round(e.meanKt),
        ...(e.atMs != null ? { atMs: e.atMs } : {}),
        ...(e.before ? { before: { gustKt: Math.round(e.before.gustKt), atMs: e.before.atMs } } : {}),
      })),
      spotIds: a.spotIds,
    });
  }
  return out;
}

const SPOTS = safetySpots();

export async function assessWindSafetyNow(nowMs = Date.now()): Promise<WindSafetyNowArea[]> {
  const [readings, buoys] = await Promise.all([getLatestReadings(), getLatestBuoys()]);
  let history: StationReading[] = [];
  try {
    history = await singleSourceHistory(readings);
  } catch {
    // Without the earlier reading the single-station rule stays silent, as in the analyzer.
  }
  return toWindSafetyNow(assessStrongWind(SPOTS, readings, buoys, nowMs, history));
}
