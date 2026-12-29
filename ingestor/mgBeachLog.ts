/**
 * MeteoGalicia beach forecast log: a few times a day, what their beach forecast says of the sea
 * (three steps), the water and the UV at the beaches our spots name.
 *
 * Why: their «mar débil / moderada / fuerte» has no definition we can check against, and one day
 * tells nothing. Kept next to the hourly wave of the surf beaches (surf_wave_log) and the buoys, a
 * few weeks say whether it is worth showing. Nothing reads the table and nothing is shown.
 *
 * Cost: one request per beach (five today) every four hours, six seconds apart.
 */
import { getPool } from './db.js';
import { log } from './logger.js';
import { SERVER_USER_AGENT } from '../src/config/serverIdentity.js';
import { readCapped } from './httpHelpers.js';
import { ALL_SPOTS } from '../src/config/spots.js';
import { parseBeachForecast, madridDay, type BeachForecast } from '../src/services/mgBeach.js';

export const MG_BEACH_LOG_EVERY_MS = 4 * 3_600_000;
const GAP_MS = 6_000;
const URL_BASE = 'https://servizos.meteogalicia.gal/mgrss/predicion/jsonPredPraia.action?idPraia=';

export interface MgBeachLogRow {
  day: string;
  beachId: number;
  /** Whether their forecast for `day` had been updated that day when we read it. */
  updated: boolean;
  updatedAtMs: number | null;
  seaMorning: number | null;
  seaAfternoon: number | null;
  seaNight: number | null;
  waterC: number | null;
  uvMax: number | null;
}

/** The row for today's line of a forecast, or null when it has none for today. */
export function mgBeachLogRow(f: BeachForecast, nowMs: number): MgBeachLogRow | null {
  const day = madridDay(nowMs);
  const today = f.days.find((d) => d.date === day);
  if (!today) return null;
  const updated = f.updatedAt != null && madridDay(f.updatedAt) === day;
  return {
    day,
    beachId: f.id,
    updated,
    updatedAtMs: updated ? f.updatedAt : null,
    seaMorning: today.sea.morning,
    seaAfternoon: today.sea.afternoon,
    seaNight: today.sea.night,
    waterC: today.waterC,
    uvMax: today.uvMax,
  };
}

/** One beach id per line, with the first spot that names it. */
export function loggedBeaches(): { beachId: number; spotId: string }[] {
  const seen = new Map<number, string>();
  for (const s of ALL_SPOTS) if (s.mgBeachId != null && !seen.has(s.mgBeachId)) seen.set(s.mgBeachId, s.id);
  return [...seen].map(([beachId, spotId]) => ({ beachId, spotId }));
}

let running = false;

export async function runMgBeachLog(nowMs = Date.now()): Promise<void> {
  if (running) return;
  running = true;
  let written = 0;
  try {
    const beaches = loggedBeaches();
    for (const [i, b] of beaches.entries()) {
      if (i > 0) await new Promise((r) => setTimeout(r, GAP_MS));
      try {
        const res = await fetch(`${URL_BASE}${b.beachId}`, {
          headers: { Accept: 'application/json', 'User-Agent': SERVER_USER_AGENT },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const forecast = parseBeachForecast(JSON.parse((await readCapped(res, 256 * 1024)).toString('utf8')));
        const row = forecast && mgBeachLogRow(forecast, nowMs);
        if (!row) continue;
        await getPool().query(
          `INSERT INTO mg_beach_log (day, beach_id, updated, spot_id, first_seen, last_seen, updated_at,
                                     sea_morning, sea_afternoon, sea_night, water_c, uv_max)
           VALUES ($1, $2, $3, $4, NOW(), NOW(), to_timestamp($5::double precision / 1000), $6, $7, $8, $9, $10)
           ON CONFLICT (day, beach_id, updated) DO UPDATE SET
             last_seen = NOW(), updated_at = EXCLUDED.updated_at, sea_morning = EXCLUDED.sea_morning,
             sea_afternoon = EXCLUDED.sea_afternoon, sea_night = EXCLUDED.sea_night,
             water_c = EXCLUDED.water_c, uv_max = EXCLUDED.uv_max`,
          [row.day, row.beachId, row.updated, b.spotId, row.updatedAtMs, row.seaMorning, row.seaAfternoon, row.seaNight, row.waterC, row.uvMax],
        );
        written++;
      } catch (err) {
        log.warn(`[MG beach log] ${b.beachId}: ${(err as Error).message}`);
      }
    }
    log.info(`[MG beach log] ${written} of ${beaches.length} beaches noted`);
  } finally {
    running = false;
  }
}
