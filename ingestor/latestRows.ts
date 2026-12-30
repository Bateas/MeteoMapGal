/**
 * The latest rows the analyzer reads each cycle, shared with the API (/api/v1/safety/wind) so the
 * strong-wind alert the spot card shows is computed from the very same rows as the push and the
 * Telegram message. Moved out of analyzer.ts on 20-dic; the queries are unchanged.
 */
import { getPool, stationAltitudeSql } from './db.js';
import { log } from './logger.js';
import { RIAS_BUOY_STATIONS } from '../src/api/buoyClient.js';
import { dropOutSensors, outSensors } from './stationHealthOut.js';
import { SINGLE_SOURCE_GUST_STATIONS, WIND_AVISO_GUST_KT, WIND_HISTORY_MIN } from './windSafetyLogic.js';
import type { BuoyWind, StationReading } from './analyzerLogic.js';

/**
 * Get latest reading per station (last 30 min) with coordinates.
 * Joins readings with stations table for lat/lon.
 */
export async function getLatestReadings(): Promise<StationReading[]> {
  const db = getPool();
  try {
    // Phase A (TIER 1 P0): extended fields for detector connection
    //   - dew_point, solar_rad, pressure feed the Cesantes interior-sun gate,
    //     the magic window's mouth humidity and bocana solar gating
    //   - All optional in StationReading interface — older code keeps working
    const altitude = await stationAltitudeSql();
    const result = await db.query<StationReading>(`
      SELECT DISTINCT ON (r.station_id)
        r.station_id,
        r.time,
        r.wind_speed, r.wind_gust, r.wind_dir,
        r.temperature, r.humidity,
        r.dew_point, r.solar_rad, r.pressure,
        COALESCE(s.latitude, 0.0) as latitude,
        COALESCE(s.longitude, 0.0) as longitude,
        s.name, s.source, ${altitude} AS altitude
      FROM readings r
      LEFT JOIN stations s ON s.station_id = r.station_id
      -- Four hours, not thirty minutes. AEMET publishes hourly and can run two
      -- hours behind, so a 30min window never returned a single AEMET row and
      -- the per-source gate downstream never got to see one. The gate, not this
      -- query, is what decides whether a reading is too old to count — see
      -- staleGateMinFor. This window only has to be wider than the slowest gate.
      WHERE r.time > NOW() - INTERVAL '4 hours'
      ORDER BY r.station_id, r.time DESC
    `);
    return dropOutSensors(result.rows, await outSensors());
  } catch (err) {
    log.warn(`getLatestReadings failed: ${(err as Error).message}`);
    return [];
  }
}

/**
 * The buoys the server scores, alerts and summarises with: the ones of the Rías. The table also
 * holds the buoys of the north of Galicia (stored for the map), and a query without this list
 * would hand a spot of the Rías the waves of Estaca de Bares.
 */
export const SCORING_BUOY_IDS: number[] = RIAS_BUOY_STATIONS.map((b) => b.id);

/** Buoy coords from shared frontend config */
export const BUOY_COORDS: Record<number, { lat: number; lon: number }> = Object.fromEntries(
  RIAS_BUOY_STATIONS.map(b => [b.id, { lat: b.lat, lon: b.lon }])
);

/** Buoy name lookup (station_name on each buoy row) */
export const BUOY_NAMES: Record<number, string> = Object.fromEntries(
  RIAS_BUOY_STATIONS.map(b => [b.id, b.name])
);

/**
 * Get latest buoy readings (last 6h) with coordinates and extended fields.
 *
 * Window 6h (was 2h) tolerates PORTUS publish-lag for REDEXT/CETMAR/REMPOR
 * which publish every 30-60min. The 2h window dropped >half the buoys
 * silently during normal operation. Detectors only need
 * "current state" — 6h-old buoy data is still meaningful for SW synoptic.
 *
 * Phase A (TIER 1 P0): includes water_temp, air_temp, humidity, wave_*
 * needed by bocana detector (Rande ΔT) + canalization (water temp near Cesantes)
 * + magic window (mouth buoys SW) + surf verdict (wave_height/period).
 *
 * NB: removed `wind_speed > 0` filter — Rande (1251) has no anemometer
 * but still publishes water/air temp + humidity (key signal for bocana).
 */
export async function getLatestBuoys(): Promise<BuoyWind[]> {
  const db = getPool();
  try {
    const result = await db.query<{
      station_id: number;
      time: Date;
      wind_speed: number | null;
      wind_dir: number | null;
      wind_gust: number | null;
      water_temp: number | null;
      air_temp: number | null;
      humidity: number | null;
      wave_height: number | null;
      wave_period: number | null;
      wave_dir: number | null;
    }>(`
      SELECT DISTINCT ON (station_id)
        station_id,
        time,
        wind_speed, wind_dir, wind_gust,
        water_temp, air_temp, humidity,
        wave_height, wave_period, wave_dir
      FROM buoy_readings
      WHERE time > NOW() - INTERVAL '6 hours'
        AND station_id = ANY($1::int[])
      ORDER BY station_id, time DESC
    `, [SCORING_BUOY_IDS]);
    return result.rows.map(r => ({
      station_id: r.station_id,
      time: r.time,
      wind_speed: r.wind_speed ?? 0,
      wind_dir: r.wind_dir,
      wind_gust: r.wind_gust,
      lat: BUOY_COORDS[r.station_id]?.lat ?? 0,
      lon: BUOY_COORDS[r.station_id]?.lon ?? 0,
      station_name: BUOY_NAMES[r.station_id] ?? `Boya ${r.station_id}`,
      water_temp: r.water_temp,
      air_temp: r.air_temp,
      humidity: r.humidity,
      wave_height: r.wave_height,
      wave_period: r.wave_period,
      wave_dir: r.wave_dir,
    }));
  } catch (err) {
    log.warn(`getLatestBuoys failed: ${(err as Error).message}`);
    return [];
  }
}

/** Earlier rows of the stations that may count alone, read only when one of them has a strong gust
 *  now (most cycles: no query). */
export async function singleSourceHistory(readings: StationReading[]): Promise<StationReading[]> {
  const ids = readings
    .filter((r) => SINGLE_SOURCE_GUST_STATIONS.has(r.station_id) && r.wind_gust != null && r.wind_gust * 1.94384 >= WIND_AVISO_GUST_KT)
    .map((r) => r.station_id);
  if (ids.length === 0) return [];
  const altitude = await stationAltitudeSql();
  const res = await getPool().query<StationReading>(`
    SELECT r.station_id, r.time, r.wind_speed, r.wind_gust, r.wind_dir,
           s.latitude, s.longitude, s.name, s.source, ${altitude} AS altitude,
           NULL::float8 AS temperature, NULL::float8 AS humidity
      FROM readings r JOIN stations s ON s.station_id = r.station_id
     WHERE r.station_id = ANY($1) AND r.time > NOW() - ($2::int * INTERVAL '1 minute')
       AND r.wind_gust IS NOT NULL`,
    [ids, WIND_HISTORY_MIN]);
  return res.rows;
}
