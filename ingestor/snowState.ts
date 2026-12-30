/**
 * Snow for the map: what the mountain stations say is on the ground now and what the forecast brings in the
 * next 48 h. Reads only our own tables; the answer is shared by every visitor for ten minutes.
 */
import { getPool } from './db.js';
import { memoAsync } from './requestGuards.js';
import { MOUNTAIN_POINTS } from './wrfPointArchive.js';
import { forecastSnowLevel, measuredSnowLevel, snowOnGround, type MountainHour, type MountainStation } from './snowLogic.js';
import type { SnowPoint, SnowState } from '../src/services/snowField.js';

/** How far back the snow on the ground is counted. */
const BACK_H = 96;
const AHEAD_H = 48;
const HIGH_M = 700;
const KEEP_MS = 10 * 60_000;

interface HourRow {
  station_id: string; name: string; lat: number; lon: number; alt: number; hr: Date;
  t: number | null; rh: number | null; mm: number | null; gmax: number | null; gmin: number | null;
}
interface ForecastRow { sector: string; valid_time: Date; t: number; rh: number; mm: number | null }

const HOURS_SQL = `
  WITH st AS (
    SELECT station_id, name, latitude AS lat, longitude AS lon, altitude AS alt
      FROM stations WHERE source = 'meteogalicia' AND altitude >= 300
  ), r AS (
    SELECT station_id, date_trunc('hour', time) AS hr, avg(temperature) AS t, avg(humidity) AS rh, sum(precip) AS mm
      FROM readings
     WHERE time > NOW() - make_interval(hours => $1) AND station_id IN (SELECT station_id FROM st)
     GROUP BY 1, 2
  ), g AS (
    SELECT station_id, date_trunc('hour', time) AS hr, max(grass_temp) AS gmax, min(grass_temp) AS gmin
      FROM mg_aux_readings
     WHERE time > NOW() - make_interval(hours => $1) AND grass_temp BETWEEN -40 AND 60
     GROUP BY 1, 2
  )
  SELECT st.*, r.hr, r.t::float8 AS t, r.rh::float8 AS rh, r.mm::float8 AS mm, g.gmax::float8 AS gmax, g.gmin::float8 AS gmin
    FROM st JOIN r USING (station_id) LEFT JOIN g USING (station_id, hr)
   ORDER BY r.hr`;

const FORECAST_SQL = `
  WITH last AS (
    SELECT sector, max(issued_at) AS issued_at FROM forecast_archive
     WHERE sector LIKE 'monte:%' AND issued_at > NOW() - INTERVAL '30 hours' GROUP BY sector
  )
  SELECT f.sector, f.valid_time, f.temp_c::float8 AS t, f.humidity::float8 AS rh, f.precip_mm::float8 AS mm
    FROM last JOIN forecast_archive f USING (sector, issued_at)
   WHERE f.valid_time > NOW() - INTERVAL '1 hour' AND f.valid_time <= NOW() + make_interval(hours => $1)
     AND f.temp_c IS NOT NULL AND f.humidity IS NOT NULL
   ORDER BY f.valid_time`;

/** Rows to stations and the measured level of each hour (pure, tested). */
export function groupHours(rows: readonly HourRow[]): { stations: MountainStation[]; levels: Map<number, number> } {
  const byStation = new Map<string, MountainStation>();
  const byHour = new Map<number, MountainHour[]>();
  for (const r of rows) {
    if (r.t == null || r.rh == null || !(r.t > -30 && r.t < 45)) continue;
    const h: MountainHour = { hourMs: r.hr.getTime(), altM: r.alt, tempC: r.t, humidity: r.rh, mm: Math.max(0, r.mm ?? 0), grassMax: r.gmax, grassMin: r.gmin };
    const list = byHour.get(h.hourMs);
    if (list) list.push(h); else byHour.set(h.hourMs, [h]);
    if (r.alt < HIGH_M) continue;
    const s = byStation.get(r.station_id) ?? { id: r.station_id, name: r.name, lat: r.lat, lon: r.lon, altM: Math.round(r.alt), hours: [] };
    s.hours.push(h);
    byStation.set(r.station_id, s);
  }
  const levels = new Map<number, number>();
  for (const [t, list] of byHour) { const m = measuredSnowLevel(list); if (m != null) levels.set(t, m); }
  return { stations: [...byStation.values()], levels };
}

/** The forecast rows as one point per place (pure, tested). */
export function groupForecast(rows: readonly ForecastRow[]): SnowPoint[] {
  const out = new Map<string, SnowPoint & { series: [string, number, number][]; hours: [number, number][] }>();
  for (const r of rows) {
    const place = MOUNTAIN_POINTS.find((m) => m.id === r.sector);
    if (!place) continue;
    const id = place.id.slice('monte:'.length);
    const p = out.get(id) ?? { id, name: place.name, lat: place.lat, lon: place.lon, altM: place.altM, hours: [], series: [] };
    const mm = Math.round(Math.max(0, r.mm ?? 0) * 10) / 10;
    const level = forecastSnowLevel(place, r.t, r.rh);
    p.series.push([r.valid_time.toISOString(), level, mm]);
    if (mm >= 0.1) p.hours.push([level, mm]);
    out.set(id, p);
  }
  return [...out.values()];
}

export const querySnowState = memoAsync<SnowState>(KEEP_MS, async () => {
  const pool = getPool();
  const [h, f] = await Promise.all([
    pool.query<HourRow>(HOURS_SQL, [BACK_H]),
    pool.query<ForecastRow>(FORECAST_SQL, [AHEAD_H]),
  ]);
  const { stations, levels } = groupHours(h.rows);
  const real = snowOnGround(stations, levels, Date.now());
  // Nothing on the ground anywhere: the hours of the stations would travel for nothing.
  return { at: new Date().toISOString(), real: real.some((p) => p.ground) ? real : [], possible: groupForecast(f.rows) };
});
