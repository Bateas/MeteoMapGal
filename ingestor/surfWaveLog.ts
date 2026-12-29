/**
 * Surf wave log: once an hour, the wave the map shows at each surf beach next to what the open-sea
 * buoy of Cabo Silleiro measured, and next to the nearshore model (USWAN) in the water off the beach.
 *
 * Why: each beach has a factor that turns the model height at the spot into the height at the
 * sand, and nothing kept what came out of it. With this the factors can be checked over storms and
 * ordinary days alike, and the nearshore model judged before it decides anything. Nothing reads the table
 * and nothing is shown.
 *
 * Cost: one marine forecast per surf beach and hour (three today), through the same call the API
 * uses, and one query for the buoy.
 */
import { getPool } from './db.js';
import { log } from './logger.js';
import { getMarineForecast, marineSourceOf } from './forecastFetcher.js';
import { ALL_SPOTS } from '../src/config/spots.js';
import { getUswanForecast } from './meteoSixFetcher.js';
import { NEARSHORE_POINTS, surfWaveInsertParts, surfWaveRow, type BuoyWave, type SurfWaveRow } from './surfWaveLogLogic.js';

export const SURF_WAVE_LOG_EVERY_MS = 3_600_000;
/** Cabo Silleiro, the open-sea buoy the exposed beaches are read against. */
const OPEN_SEA_BUOY = 2248;

let running = false;

async function latestBuoyWave(): Promise<BuoyWave | null> {
  const res = await getPool().query<{ t: string; h: number; p: number | null; d: number | null }>(
    `SELECT EXTRACT(EPOCH FROM time)::bigint AS t, wave_height AS h, wave_period AS p, wave_dir AS d
       FROM buoy_readings
      WHERE station_id = $1 AND wave_height IS NOT NULL AND time > NOW() - INTERVAL '3 hours'
      ORDER BY time DESC LIMIT 1`,
    [OPEN_SEA_BUOY],
  );
  const r = res.rows[0];
  if (!r) return null;
  const heightM = Number(r.h);
  if (!Number.isFinite(heightM)) return null;
  return {
    timeMs: Number(r.t) * 1000,
    heightM,
    periodS: r.p == null ? null : Number(r.p),
    dirDeg: r.d == null ? null : Number(r.d),
  };
}

/** Fire-and-forget from index.ts. Never throws. */
export async function runSurfWaveLog(nowMs = Date.now()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const buoy = await latestBuoyWave();
    const rows: SurfWaveRow[] = [];
    for (const spot of ALL_SPOTS) {
      if (spot.category !== 'surf') continue;
      const hours = await getMarineForecast(spot.id);
      const source = marineSourceOf(spot.id);
      if (!source) continue;
      const p = NEARSHORE_POINTS.find((x) => x.id === spot.id);
      const nearshore = p ? await getUswanForecast(p.id, p.lat, p.lon) : [];
      const row = surfWaveRow(spot.id, spot, hours, source, buoy, nowMs, nearshore);
      if (row) rows.push(row);
    }
    if (rows.length === 0) {
      log.warn('[SurfWaveLog] no beach had a usable forecast hour');
      return;
    }
    const { tuples, values } = surfWaveInsertParts(rows);
    const res = await getPool().query(
      `INSERT INTO surf_wave_log (time, spot_id, source, forecast_time, raw_height_m, period_s, wave_dir,
         coastal_factor, alignment, beach_height_m, buoy_time, buoy_height_m, buoy_period_s, buoy_dir,
         total_height_m, nearshore_time, nearshore_height_m)
       VALUES ${tuples} ON CONFLICT (time, spot_id) DO NOTHING`,
      values,
    );
    log.info(`[SurfWaveLog] ${res.rowCount ?? 0} of ${rows.length} beaches saved, buoy ${buoy ? 'read' : 'missing'}, nearshore model at ${rows.filter((r) => r.nearshore).length}`);
  } catch (err) {
    log.warn(`[SurfWaveLog] ${(err as Error).message}`);
  } finally {
    running = false;
  }
}
