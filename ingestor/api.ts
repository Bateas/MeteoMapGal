/**
 * MeteoMapGal History API
 *
 * Lightweight HTTP server for querying historical weather data
 * stored in TimescaleDB. Runs as a separate process alongside
 * the ingestor on app server.
 *
 * Endpoints:
 *   GET /api/v1/health           → DB status + row counts
 *   GET /api/v1/stations         → All weather stations with last reading
 *   GET /api/v1/stations/list    → Station list from discovery (?source=), no history counts
 *   GET /api/v1/stations/exposure → Measured exposure of each land station (wind arrows)
 *   GET /api/v1/readings         → Weather time series (raw or hourly)
 *   GET /api/v1/readings/latest  → Latest weather reading per station
 *   GET /api/v1/readings/precip-recent → Every station's precipitation, last 75 min (rain layer cold start)
 *   GET /api/v1/meteo-point/status?id= → How a BETA weather point's rain goes against the WRF (pointRainWatch.ts)
 *   GET /api/v1/meteo-point/rain?id=   → Rain already fallen at a weather point's gauge (24 h, 3 and 7 days)
 *   GET /api/v1/readings/recent        → Every station's readings of the last 3 h (page history on load; replaces model values)
 *   GET /api/v1/teleconnections      → NAO/AO latest values (NOAA, read every 12 h by the server)
 *   GET /api/v1/readings/compare → Multi-station comparison
 *   GET /api/v1/stats            → Aggregate statistics
 *   GET /api/v1/buoys            → All buoy stations with last reading
 *   GET /api/v1/buoys/readings   → Buoy time series (raw or hourly)
 *   GET /api/v1/buoys/latest     → Latest buoy reading per station
 *   GET /api/v1/analytics/lightning-heatmap?from=&to=&minStrikes= → Spatial cells
 *   GET /api/v1/analytics/convection-trend?sector=&days=          → Daily peak CAPE/LI
 *   GET /api/v1/analytics/air-quality-trend?days=&station=        → Daily AQ rollup
 *   GET /api/v1/analytics/convection-grid?hourOffset=             → Spatial CAPE/LI grid
 *   GET /api/v1/analytics/upper-air?sector=&hours=                → Sounding 850/700/500 hPa
 *   GET /api/v1/fires?days=                                       → Active fires + lightning attribution
 *   GET /api/v1/metar/latest                                      → Newest stored METAR of LEVX/LEST/LECO (map visibility)
 *   GET /api/v1/fires/events?days=&galicia=&province=             → EFFIS named fire events (commune + hectares)
 *   GET /api/v1/push/vapid-key                                    → Web Push VAPID public key
 *   POST /api/v1/push/{subscribe,unsubscribe,test}                → Lightning-safety push channel
 *   POST /api/v1/reports                                          → Field reports (labels, never drawn)
 *   GET /api/v1/reports/recent?spot=                              → What was said there in the last 2 h (grouped, anonymous)
 *   POST /api/v1/observers/me                                     → Name + last reports of a personal observer code (no-store)
 *   POST /api/v1/csp-report                                       → What the page's CSP blocked: directive + host only, to the log
 *
 * Usage:
 *   node --import tsx api.ts
 */

import 'dotenv/config';
import http from 'node:http';
import { initPool, pingDb, closePool } from './db.js';
import { log } from './logger.js';
import {
  queryHealth,
  queryStations,
  queryStationList,
  queryStationExposure,
  queryRecentFieldReports,
  queryReadings,
  queryHourly,
  queryLatest,
  queryStats,
  queryMultiStation,
  queryBuoyStations,
  queryBuoyReadings,
  queryBuoyLatest,
  queryBuoyHourly,
  queryLightningHeatmap,
  queryConvectionTrend,
  queryAirQualityTrend,
  queryConvectionGrid,
  queryHistoricalBaseline,
  queryFireAttribution,
  queryUpperAir,
  queryRecentLightning,
  queryLightningFeed,
  queryLatestMetar,
  LIGHTNING_RECENT_WINDOWS,
  queryGaugeRain,
  queryWitnessRain,
} from './queries.js';
import { getPool } from './db.js';
import { querySnowState } from './snowState.js';
import { assessWindSafetyNow } from './windSafetyNow.js';
import { clientKeyOf, clampInt, isSpotIdShape, hitBucket, trimOldest, isAllowedPushEndpoint, isValidPushSpotList, parseTimeRange, memoAsync, stripTrailingSlashes, MAX_API_PATH } from './requestGuards.js';
import { feedFreshness } from './feedFreshness.js';
import { parseFieldReport, summarizeRecentReports, RECENT_REPORT_WINDOW_MIN, KT_RANGES, OBSERVER_CODE_RE, type RecentReportSummary, type ObserverReport, type ObserverBeta, type ObserverLabRow } from '../src/services/fieldReport.js';
import { parseOpinaAnswer } from '../src/services/opinaSurvey.js';
import { getForecast, getMarineForecast } from './forecastFetcher.js';
import { stopForecastArchive } from './forecastArchive.js';
import { getSpotsForSector } from '../src/config/spots.js';
import { METEO_POINTS, pointRainGauge, pointRainWitness } from '../src/config/userSpots.js';
import { getVapidPublicKey, sendTestPush, logPushStartup, makeRoomForNewSubscription } from './pushDispatcher.js';
import { EFFIS_ATTRIBUTION, isGalicianProvince, normalizeProvince } from './effisFetcher.js';
import { corsHeaders, json, error, dbError, parseSearchParams, parseLimit, ALLOWED_ORIGINS } from './httpHelpers.js';
import { unknownParam, unknownRelayParam } from './routeParams.js';
import { queryRecentReadings } from './recentReadings.js';
import { queryTeleconnections } from './teleconnections.js';
import { queryRecentPrecip } from './recentPrecip.js';
import { parseCspReports } from './cspReport.js';
import {
  handleAemetProxy,
  handleAemetDataProxy,
  handleMeteoSixProxy,
  handleObsCosteiroProxy,
  handleFirmsProxy,
  handleMetarProxy,
} from './proxyHandlers.js';

// ── Configuration ──────────────────────────────────────

const PORT = parseInt(process.env.API_PORT || '3001', 10);
const HOST = process.env.API_HOST || '127.0.0.1';

// ── Input validation ──────────────────────────────────
// Every network the ingestor writes, plus ipma: the frontend already asks for
// `?source=ipma` whenever it has discovered IPMA stations, and while ipma was
// missing here each of those polls got a 400. Until the ingestor writes IPMA
// rows the answer is empty and the map falls back as before.
const VALID_SOURCES = new Set(['aemet', 'meteogalicia', 'meteoclimatic', 'wunderground', 'netatmo', 'skyx', 'ipma']);
const STATION_ID_RE = /^[a-zA-Z0-9_-]{2,50}$/;

function validateStationId(id: string | undefined): string | null {
  if (!id) return null;
  return STATION_ID_RE.test(id) ? id : null;
}

function validateSource(source: string | undefined): string | null {
  if (!source) return null;
  return VALID_SOURCES.has(source) ? source : null;
}

/**
 * from/to of a historical route (last 24 h by default), or null after
 * answering 400: unparseable dates, to before from, or a span wider than
 * MAX_RANGE_DAYS (the same cap as the analytics routes). An unbounded range
 * held one of the API's five database connections for as long as the client
 * liked.
 */
function timeRangeOr400(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): [string, string] | null {
  const r = parseTimeRange(params.from, params.to, MAX_RANGE_DAYS);
  if ('error' in r) { error(res, r.error, 400, origin); return null; }
  return [r.from, r.to];
}

// ── Route handlers ─────────────────────────────────────

// Both of these aggregate the readings hypertable. Memoised with in-flight
// sharing so the database sees at most one such query per TTL no matter how
// hard a client polls.
const cachedStations = memoAsync(5 * 60_000, queryStations);
const cachedHealth = memoAsync(60_000, queryHealth);
// The strong-wind alert of now (windSafetyNow.ts): the rows change every 5 min; a minute is plenty.
const cachedWindSafety = memoAsync(60_000, () => assessWindSafetyNow());
// Reads the stations table, not readings, so it is cheap; memoised all the same because every
// visitor's station discovery asks for it.
const cachedStationList = memoAsync(5 * 60_000, queryStationList);
// Recomputed nightly: an hour is plenty.
const cachedStationExposure = memoAsync(60 * 60_000, queryStationExposure);

async function handleHealth(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const health = await cachedHealth();
  json(res, health, health.status === 'ok' ? 200 : 503, origin);
}

/** The strong-wind safety alert as it stands now, for the spot card: the same rule and rows as
 *  the push and the Telegram message (windSafetyNow.ts). Only areas with a level. */
async function handleWindSafety(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  try {
    json(res, { areas: await cachedWindSafety() }, 200, origin, 'public, max-age=60');
  } catch (err) {
    dbError(res, err, 'handleWindSafety', origin);
  }
}

async function handleStations(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const stations = await cachedStations();
  json(res, { count: stations.length, stations }, 200, origin);
}

/** The station list without the history counts, optionally for one source. The map's
 *  discovery reads its Wunderground stations here instead of asking api.weather.com once per
 *  coverage point. Five minutes at the edge: the list changes at most once an hour. */
async function handleStationList(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const source = validateSource(params.source) ?? undefined;
  if (params.source && !source) { error(res, 'Invalid source', 400, origin); return; }
  const all = await cachedStationList();
  const stations = source ? all.filter((s) => s.source === source) : all;
  json(res, { count: stations.length, stations }, 200, origin, 'public, max-age=300');
}

/** The measured exposure of each land station (station_calibration). The map's wind arrows
 *  weigh each station by it, so sheltered gardens stop painting calm over the ria. */
async function handleStationExposure(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const stations = await cachedStationExposure();
  json(res, { count: stations.length, stations }, 200, origin, 'public, max-age=3600');
}

async function handleReadings(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const { station_id, interval, limit: limitStr } = params;

  if (!station_id) {
    error(res, 'Missing required parameter: station_id', 400, origin);
    return;
  }
  if (!validateStationId(station_id)) { error(res, 'Invalid station_id format', 400, origin); return; }

  const range = timeRangeOr400(params, res, origin);
  if (!range) return;
  const [from, to] = range;
  const limit = parseLimit(limitStr, 2000, 10000);
  if (limit === null) { error(res, 'limit must be a whole number from 1', 400, origin); return; }

  if (interval === 'hourly') {
    try {
      const rows = await queryHourly(station_id, from, to, limit);
      json(res, { count: rows.length, interval: 'hourly', from, to, readings: rows }, 200, origin);
    } catch (err) {
      // Fallback to raw if the continuous aggregate fails (missing GRANT on the
      // materialized view, aggregate not refreshed, compressed chunks...).
      // The client still gets a usable 200, but the fallback silently truncates
      // long ranges to 2000 raw rows — which looks like a normal short history
      // rather than a broken aggregate. Log it so the cause is diagnosable
      // instead of showing up as "the chart is missing old data".
      log.warn(
        `[API] hourly aggregate failed for ${station_id}, serving raw instead: ${(err as Error).message}`,
      );
      const rows = await queryReadings(station_id, from, to, Math.min(limit, 2000));
      json(res, { count: rows.length, interval: 'raw', from, to, readings: rows }, 200, origin);
    }
  } else {
    const rows = await queryReadings(station_id, from, to, limit);
    json(res, { count: rows.length, interval: 'raw', from, to, readings: rows }, 200, origin);
  }
}

async function handleLatest(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const stationId = validateStationId(params.station_id) ?? undefined;
  const source = validateSource(params.source) ?? undefined;
  if (params.station_id && !stationId) { error(res, 'Invalid station_id format', 400, origin); return; }
  if (params.source && !source) { error(res, 'Invalid source', 400, origin); return; }
  const rows = await queryLatest(stationId, source);
  json(res, { count: rows.length, readings: rows }, 200, origin);
}

async function handleCompare(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const { station_ids, interval, limit: limitStr } = params;

  if (!station_ids) {
    error(res, 'Missing required parameter: station_ids (comma-separated)', 400, origin);
    return;
  }

  const ids = station_ids.split(',').map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0 || ids.length > 10) {
    error(res, 'station_ids must contain 1-10 comma-separated station IDs', 400, origin);
    return;
  }
  if (!ids.every((id) => validateStationId(id))) { error(res, 'Invalid station_id format', 400, origin); return; }

  const range = timeRangeOr400(params, res, origin);
  if (!range) return;
  const [from, to] = range;
  const limit = parseLimit(limitStr, 5000, 20000);
  if (limit === null) { error(res, 'limit must be a whole number from 1', 400, origin); return; }
  const mode = interval === 'hourly' ? 'hourly' : 'raw';

  const rows = await queryMultiStation(ids, from, to, mode, limit);
  json(res, { count: rows.length, interval: mode, from, to, stations: ids, readings: rows }, 200, origin);
}

async function handleStats(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const { station_id } = params;

  if (!station_id) {
    error(res, 'Missing required parameter: station_id', 400, origin);
    return;
  }
  if (!validateStationId(station_id)) { error(res, 'Invalid station_id format', 400, origin); return; }

  const range = timeRangeOr400(params, res, origin);
  if (!range) return;
  const [from, to] = range;
  const stats = await queryStats(station_id, from, to);

  if (!stats) {
    error(res, 'No data found for this station in the given range', 404, origin);
    return;
  }

  json(res, { from, to, stats }, 200, origin);
}

// ── Buoy route handlers ────────────────────────────────

async function handleBuoyStations(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const stations = await queryBuoyStations();
  json(res, { count: stations.length, stations }, 200, origin);
}

async function handleBuoyReadings(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const { station_id, interval, limit: limitStr } = params;

  if (!station_id) {
    error(res, 'Missing required parameter: station_id (integer)', 400, origin);
    return;
  }

  const id = parseInt(station_id, 10);
  if (isNaN(id)) {
    error(res, 'station_id must be an integer', 400, origin);
    return;
  }

  const range = timeRangeOr400(params, res, origin);
  if (!range) return;
  const [from, to] = range;
  const limit = parseLimit(limitStr, 2000, 10000);
  if (limit === null) { error(res, 'limit must be a whole number from 1', 400, origin); return; }

  if (interval === 'hourly') {
    const rows = await queryBuoyHourly(id, from, to, limit);
    json(res, { count: rows.length, interval: 'hourly', from, to, readings: rows }, 200, origin);
  } else {
    const rows = await queryBuoyReadings(id, from, to, limit);
    json(res, { count: rows.length, interval: 'raw', from, to, readings: rows }, 200, origin);
  }
}

async function handleBuoyLatest(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const rawId = params.station_id;
  if (rawId && !/^\d{1,6}$/.test(rawId)) { error(res, 'Invalid station_id (numeric only)', 400, origin); return; }
  const stationId = rawId ? parseInt(rawId, 10) : undefined;
  const rows = await queryBuoyLatest(stationId);
  json(res, { count: rows.length, readings: rows }, 200, origin);
}

// ── Forecast endpoint ─────────────────────────────────

async function handleForecast(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const sector = params.sector as 'embalse' | 'rias' | undefined;
  if (!sector || (sector !== 'embalse' && sector !== 'rias')) {
    error(res, 'Missing or invalid parameter: sector (embalse or rias)', 400, origin);
    return;
  }

  const data = await getForecast(sector);
  json(res, {
    sector,
    count: data.length,
    hourly: data.map(h => ({
      time: h.time.toISOString(),
      temperature: h.temperature,
      humidity: h.humidity,
      windSpeed: h.windSpeed,
      windDirection: h.windDirection,
      windGusts: h.windGusts,
      cloudCover: h.cloudCover,
      precipitation: h.precipitation,
      precipProbability: h.precipProbability,
      pressure: h.pressure,
      solarRadiation: h.solarRadiation,
      cape: h.cape,
      cin: h.cin,
      liftedIndex: h.liftedIndex,
      boundaryLayerHeight: h.boundaryLayerHeight,
      visibility: h.visibility,
      snowLevel: h.snowLevel,
      skyState: h.skyState,
      temperature500hPa: h.temperature500hPa ?? null,
      isDay: h.isDay,
    })),
  }, 200, origin);
}

// ── Marine forecast endpoint (surf spots) ──────────────

async function handleMarineForecast(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const spotId = params.spot;
  if (!spotId) {
    error(res, 'Missing parameter: spot (surf-patos, surf-lanzada, surf-corrubedo)', 400, origin);
    return;
  }

  const data = await getMarineForecast(spotId);
  json(res, {
    spot: spotId,
    count: data.length,
    hourly: data.map(h => ({
      time: h.time.toISOString(),
      waveHeight: h.waveHeight,
      wavePeriod: h.wavePeriod,
      waveDirection: h.waveDirection,
      swellHeight: h.swellHeight,
      swellPeriod: h.swellPeriod,
    })),
  }, 200, origin);
}

// ── Spot scores endpoint ──────────────────────────────

async function handleSpotScores(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const spotId = params.spot_id;
  // Spot ids are short lowercase slugs (spots.ts); anything else is not a spot. The query is
  // parameterised anyway: this only refuses junk before it reaches the database.
  if (spotId && !isSpotIdShape(spotId)) { error(res, 'Invalid spot_id', 400, origin); return; }
  const days = clampInt(params.days, 1, 30, 7);
  // A short window, for what only needs the last hours: all the spots for a day weigh 400 KB
  const hours = params.hours ? clampInt(params.hours, 1, 72, 3) : days * 24;
  const db = getPool();

  try {
    const result = await db.query(
      `SELECT time::text, spot_id, sector, verdict, wind_kt, gust_kt, wind_dir, station_count,
              raw_wind_kt, boosted_by, boost_confidence
       FROM spot_scores
       WHERE ($1::text IS NULL OR spot_id = $1)
         AND time > NOW() - make_interval(hours => $2)
       ORDER BY time DESC
       LIMIT 2000`,
      [spotId || null, hours]
    );
    json(res, { count: result.rows.length, scores: result.rows }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleSpotScores', origin);
  }
}

// ── Webcam vision endpoint ────────────────────────────

async function handleWebcamVision(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const db = getPool();
  const hours = clampInt(params.hours, 1, 48, 3);

  try {
    const result = await db.query(
      `SELECT DISTINCT ON (webcam_id)
         time::text, webcam_id, spot_id, beaufort, confidence,
         fog, visibility, sky, description, provider, latency_ms
       FROM webcam_readings
       WHERE time > NOW() - make_interval(hours => $1)
       ORDER BY webcam_id, time DESC`,
      [hours]
    );
    json(res, { count: result.rows.length, readings: result.rows }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleWebcamVision', origin);
  }
}

// ── Analytics endpoints (Phase 3) ──────────────────────
// Hit the continuous aggregates created by Phase 2 (schema.sql). Each
// endpoint returns a small bounded payload (≤ 5000 rows) so the frontend can
// render heatmaps / trend lines without paginating.

const MAX_RANGE_DAYS = 365;

/** Parse an ISO timestamp from a query param; returns null if missing/invalid. */
function parseISODate(v: string | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Default `from` when caller omits it: `to` minus N days, clamped to 1 year. */
function defaultFrom(to: Date, defaultDays: number): Date {
  return new Date(to.getTime() - defaultDays * 86_400_000);
}

async function handleAnalyticsLightningHeatmap(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const to = parseISODate(params.to) ?? new Date();
  const from = parseISODate(params.from) ?? defaultFrom(to, 30);
  if (to < from) { error(res, 'Parameter "to" must be >= "from"', 400, origin); return; }
  const rangeDays = (to.getTime() - from.getTime()) / 86_400_000;
  if (rangeDays > MAX_RANGE_DAYS) {
    error(res, `Range too wide (max ${MAX_RANGE_DAYS} days)`, 400, origin); return;
  }
  const minStrikes = Math.max(1, parseInt(params.minStrikes || '1', 10) || 1);

  try {
    const cells = await queryLightningHeatmap(from, to, minStrikes);
    json(res, {
      from: from.toISOString(),
      to: to.toISOString(),
      minStrikes,
      count: cells.length,
      cells,
    }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleAnalyticsLightningHeatmap', origin);
  }
}

async function handleAnalyticsConvectionTrend(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const sector = params.sector;
  if (!sector || (sector !== 'embalse' && sector !== 'rias')) {
    error(res, 'Missing or invalid parameter: sector (embalse or rias)', 400, origin); return;
  }
  const days = Math.min(MAX_RANGE_DAYS, Math.max(1, parseInt(params.days || '30', 10) || 30));

  try {
    const days_ = await queryConvectionTrend(sector, days);
    json(res, { sector, days, count: days_.length, trend: days_ }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleAnalyticsConvectionTrend', origin);
  }
}

async function handleAnalyticsUpperAir(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const sector = params.sector;
  if (!sector || (sector !== 'embalse' && sector !== 'rias')) {
    error(res, 'Missing or invalid parameter: sector (embalse or rias)', 400, origin); return;
  }
  // Hours, not a row cap: three pressure levels per hour means a row limit
  // would silently return a partial sounding, which reads as a real one.
  const hours = Math.min(168, Math.max(1, parseInt(params.hours || '48', 10) || 48));

  try {
    const levels = await queryUpperAir(sector, hours);
    json(res, { sector, hours, count: levels.length, levels }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleAnalyticsUpperAir', origin);
  }
}

async function handleAnalyticsAirQualityTrend(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const days = Math.min(MAX_RANGE_DAYS, Math.max(1, parseInt(params.days || '30', 10) || 30));
  const station = params.station ? params.station.slice(0, 100) : undefined;

  try {
    const rows = await queryAirQualityTrend(days, station);
    json(res, { days, station: station ?? null, count: rows.length, trend: rows }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleAnalyticsAirQualityTrend', origin);
  }
}

/**
 * Spatial convection grid — CAPE/LI/CIN per cell over Galicia.
 *
 * Query params:
 *   - hourOffset: 0 (default = closest hour to now), 1..5 = future hours
 *
 * Response shape (compact tuples to keep payload small at 5km resolution):
 *   {
 *     forecastTime: "2026-05-03T14:00:00.000Z",
 *     fetchedAt:    "2026-05-03T13:32:11.000Z",
 *     resolutionKm: 10,
 *     peakCape: 1820, minLiftedIndex: -3.4, peakRisk: 6.2,
 *     cells: [{ lat, lon, cape, liftedIndex, cin, risk }, ...]
 *   }
 *
 * Cache 5min — the fetcher runs every 30min so 5min stale is acceptable
 * and cuts DB load when many users hit it simultaneously.
 */
async function handleAnalyticsConvectionGrid(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const hourOffset = Math.min(5, Math.max(0, parseInt(params.hourOffset || '0', 10) || 0));

  try {
    const result = await queryConvectionGrid(hourOffset);
    // Set cache header before sending
    res.setHeader('Cache-Control', 'public, max-age=300');
    json(res, { hourOffset, ...result }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleAnalyticsConvectionGrid', origin);
  }
}

/**
 * GET /api/v1/analytics/historical-baseline?station_id=X&metric=wind&days=30
 * Returns avg + p50/p75/p90 + max_gust from the `readings_hourly` CAGG.
 *
 * Powers the "Hoy vs media histórica" badge in SpotPopup. Browser caches
 * 1 h since baselines are slow-moving (rolling 30d window).
 */
async function handleAnalyticsHistoricalBaseline(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const stationId = params.station_id;
  if (!stationId || stationId.length > 100) {
    error(res, 'Missing or invalid station_id', 400, origin); return;
  }
  const allowed = ['wind', 'gust', 'temp', 'humidity'] as const;
  const metric = (allowed.includes(params.metric as typeof allowed[number])
    ? params.metric
    : 'wind') as 'wind' | 'gust' | 'temp' | 'humidity';
  const days = Math.min(365, Math.max(1, parseInt(params.days || '30', 10) || 30));

  try {
    const result = await queryHistoricalBaseline(stationId, metric, days);
    // 1 h cache — baselines move slow; reduces N×users → 1 query/window.
    res.setHeader('Cache-Control', 'public, max-age=3600');
    json(res, result, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleAnalyticsHistoricalBaseline', origin);
  }
}

/**
 * GET /api/v1/magic-window/latest?sector=rias
 *
 * Returns the most recent magic window detection for the sector (defaults to
 * rias). Returns `{ active: false }` when no recent entry within the last 4h
 * or when the most recent has score < threshold. Frontend banner uses this
 * to decide whether to show the "no te lo pierdas" callout.
 *
 * Cache 30s — magic windows update every poll cycle (5 min) so 30s stale
 * isn't a problem and shields the DB from a hammered endpoint.
 */
async function handleMagicWindowLatest(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const sector = params.sector === 'embalse' ? 'embalse' : 'rias';
  try {
    const db = getPool();
    const result = await db.query<{
      time: Date; sector: string; score: number; summary: string; estimated_hours: number;
    }>(
      `SELECT time, sector, score, summary, estimated_hours
       FROM magic_windows
       WHERE sector = $1
         AND time > NOW() - INTERVAL '4 hours'
       ORDER BY time DESC LIMIT 1`,
      [sector],
    );
    res.setHeader('Cache-Control', 'public, max-age=30');
    if (result.rows.length === 0) {
      json(res, { active: false, sector }, 200, origin);
      return;
    }
    const row = result.rows[0];
    json(res, {
      active: true,
      sector: row.sector,
      score: row.score,
      summary: row.summary,
      estimatedHours: row.estimated_hours,
      detectedAt: row.time.toISOString(),
    }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleMagicWindowLatest', origin);
  }
}

/**
 * Strikes of the last 30 min / 2 h / 24 h for the map (6-oct). The browser used to pull the
 * whole day from meteo2api through our proxy every minute in a storm (1 MB per tab, and one
 * provider call per half minute while anyone watched); now the ingestor is the only one asking
 * MeteoGalicia and the map takes the new strikes from here. Any other value rounds up to the
 * next window.
 */
async function handleLightningRecent(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const asked = parseInt(params.minutes || '30', 10) || 30;
  const minutes = LIGHTNING_RECENT_WINDOWS.find((m) => m >= asked) ?? 1440;
  try {
    // With the strikes, whether the feed behind them is up to date (3.0.4): an empty list from a
    // feed that stopped answering is not calm, and the map says so.
    const [strikes, feed] = await Promise.all([queryRecentLightning(minutes), queryLightningFeed()]);
    json(res, { minutes, count: strikes.length, strikes, ...feedFreshness(feed, Date.now()) }, 200, origin, 'public, max-age=20');
  } catch (err) {
    dbError(res, err, 'handleLightningRecent', origin);
  }
}

// ── Fires with lightning attribution ───────────────────

/**
 * Fires of the last `days` annotated with the strikes that may have lit them.
 *
 * Reads `active_fires` (what the 24/7 fetcher has stored) rather than the live
 * FIRMS proxy: the attribution needs our lightning history anyway, and the
 * fetcher polls at the same ~1h cadence as the satellites publish.
 */
async function handleFires(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const days = Math.min(Math.max(parseInt(params.days || '3', 10) || 3, 1), 30);
  try {
    const fires = await queryFireAttribution(days);
    json(res, {
      days,
      count: fires.length,
      attributedToLightning: fires.filter((f) => f.strikeCount > 0).length,
      fires,
    }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleFires', origin);
  }
}

// ── EFFIS named fire events ────────────────────────────

interface EffisEventRow {
  effis_id: string;
  fire_date: Date | null;
  last_update: Date | null;
  country: string | null;
  province: string | null;
  commune: string | null;
  area_ha: string | number | null;
  lat: string | number;
  lon: string | number;
  class: string | null;
  pct_natura: string | number | null;
}

/** NUMERIC columns come back from the pg driver as strings. */
function numOrNull(value: string | number | null): number | null {
  if (value === null) return null;
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * GET /api/v1/fires/events?days=7[&galicia=1][&province=pontevedra]
 *
 * Grouped fire EVENTS from EFFIS — one row per fire, with commune, province
 * and burnt hectares. This is the antidote to the hotspot count: `/api/v1/fires`
 * returns satellite pixels (several per fire, several times a day), this
 * returns the fires themselves.
 *
 * Filters:
 *   days      1-365, default 7. Ordered by ignition, most recent first.
 *   galicia   `1`/`true` keeps only the four Galician provinces.
 *   province  free text, accent- and case-insensitive (`a coruna` == `A Coruña`).
 *
 * Province filtering happens in JS on purpose: matching accented names in SQL
 * would need `unaccent`, and the day window already bounds the result to a
 * handful of rows.
 *
 * Every response carries `attribution` — EFFIS is CC BY 4.0 and crediting the
 * European Union is a licence obligation, not a courtesy.
 */
async function handleFireEvents(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const days = Math.min(Math.max(parseInt(params.days || '7', 10) || 7, 1), 365);
  const galiciaOnly = params.galicia === '1' || params.galicia === 'true';
  // Bounded before it ever reaches a comparison — no reason to accept an essay.
  const provinceFilter = (params.province || '').slice(0, 60);
  const provinceKey = normalizeProvince(provinceFilter);

  try {
    const db = getPool();
    // COALESCE because fire_date is the only nullable date of the three:
    // an event with an unreadable ignition time is still recent news.
    const result = await db.query<EffisEventRow>(
      `SELECT effis_id, fire_date, last_update, country, province, commune,
              area_ha, lat, lon, "class", pct_natura
         FROM effis_fires
        WHERE COALESCE(fire_date, last_update, fetched_at) > NOW() - ($1 || ' days')::INTERVAL
        ORDER BY COALESCE(fire_date, last_update, fetched_at) DESC
        LIMIT 500`,
      [String(days)],
    );

    let events = result.rows.map((r) => ({
      id: r.effis_id,
      fireDate: r.fire_date ? new Date(r.fire_date).toISOString() : null,
      lastUpdate: r.last_update ? new Date(r.last_update).toISOString() : null,
      country: r.country,
      province: r.province,
      commune: r.commune,
      areaHa: numOrNull(r.area_ha),
      lat: numOrNull(r.lat) ?? 0,
      lon: numOrNull(r.lon) ?? 0,
      class: r.class,
      pctNatura: numOrNull(r.pct_natura),
      galicia: isGalicianProvince(r.province),
    }));

    if (galiciaOnly) events = events.filter((e) => e.galicia);
    if (provinceKey) events = events.filter((e) => normalizeProvince(e.province) === provinceKey);

    json(res, {
      days,
      province: provinceKey || null,
      galiciaOnly,
      count: events.length,
      galiciaCount: events.filter((e) => e.galicia).length,
      attribution: EFFIS_ATTRIBUTION,
      events,
    }, 200, origin);
  } catch (err) {
    // The table is applied by hand on the DB host, so "not there yet" is an
    // expected state rather than a fault: answer with an honest empty list so
    // the frontend renders nothing instead of an error.
    if ((err as { code?: string }).code === '42P01') {
      log.warn('[handleFireEvents] table `effis_fires` does not exist yet — serving an empty list');
      json(res, {
        days,
        province: provinceKey || null,
        galiciaOnly,
        count: 0,
        galiciaCount: 0,
        attribution: EFFIS_ATTRIBUTION,
        events: [],
      }, 200, origin);
      return;
    }
    dbError(res, err, 'handleFireEvents', origin);
  }
}

/**
 * Newest stored METAR per airport (21-oct audit, finding 14). The archive already keeps every
 * report in `metar_reports`; the map read them from aviationweather.gov through our proxy as
 * well, a second series of requests to the same provider for the same reports.
 */
async function handleMetarLatest(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  try {
    const reports = await queryLatestMetar();
    res.setHeader('Cache-Control', 'public, max-age=60');
    json(res, { reports }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleMetarLatest', origin);
  }
}

/** What the rain watcher last said for a weather point; `state: null` while it is not running. */
async function handleMeteoPointStatus(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const id = params.id ?? '';
  if (!METEO_POINTS.some((p) => p.id === id)) {
    error(res, 'Unknown point', 400, origin);
    return;
  }
  try {
    const r = await getPool().query<{ time: Date; reason: string | null }>(
      `SELECT time, reason FROM beta_signals
        WHERE kind = 'point-rain' AND spot_id = $1 AND time > NOW() - INTERVAL '30 minutes'`,
      [id],
    );
    const row = r.rows[0];
    const cut = row?.reason?.indexOf('|') ?? -1;
    res.setHeader('Cache-Control', 'public, max-age=60');
    json(res, row && cut > 0
      ? { state: row.reason!.slice(0, cut), text: row.reason!.slice(cut + 1), time: row.time }
      : { state: null }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleMeteoPointStatus', origin);
  }
}

async function handleMeteoPointRain(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const point = METEO_POINTS.find((p) => p.id === (params.id ?? ''));
  if (!point) {
    error(res, 'Unknown point', 400, origin);
    return;
  }
  const gauge = pointRainGauge(point);
  if (!gauge) {
    json(res, { gauge: null }, 200, origin);
    return;
  }
  try {
    const totals = await queryGaugeRain(gauge.id);
    // With the point's own gauge barely reporting (under half of its 144 readings a day), the nearest
    // private station gives the size of what fell. Its failure never takes the main answer down.
    const other = totals.n24h < 72 ? pointRainWitness(point) : null;
    const witness = other
      ? await queryWitnessRain(other.id).then((w) => ({ gauge: other.name, ...w })).catch(() => null)
      : null;
    res.setHeader('Cache-Control', 'public, max-age=300');
    json(res, { gauge: gauge.name, ...totals, ...(witness ? { witness } : {}) }, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleMeteoPointRain', origin);
  }
}

/** Every station's precipitation of the last 75 min, so a page that just opened judges the gauges
 *  like one open for an hour (see recentPrecip.ts). */
async function handleRecentPrecip(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  try {
    const data = await queryRecentPrecip();
    res.setHeader('Cache-Control', 'public, max-age=60');
    json(res, data, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleRecentPrecip', origin);
  }
}

async function handleSnow(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  try {
    const data = await querySnowState();
    res.setHeader('Cache-Control', 'public, max-age=300');
    json(res, data, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleSnow', origin);
  }
}

async function handleRecentReadings(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  try {
    const data = await queryRecentReadings();
    res.setHeader('Cache-Control', 'public, max-age=120');
    json(res, data, 200, origin);
  } catch (err) {
    dbError(res, err, 'handleRecentReadings', origin);
  }
}

async function handleTeleconnections(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  try {
    const data = await queryTeleconnections();
    res.setHeader('Cache-Control', 'public, max-age=3600');
    json(res, data, 200, origin);
  } catch (err) {
    error(res, `NOAA: ${(err as Error).message}`, 502, origin);
  }
}

// ── Router ─────────────────────────────────────────────

type RouteHandler = (
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
) => Promise<void>;

const routes: Record<string, RouteHandler> = {
  '/api/v1/health': handleHealth,
  '/api/v1/stations': handleStations,
  '/api/v1/stations/list': handleStationList,
  '/api/v1/stations/exposure': handleStationExposure,
  '/api/v1/reports/recent': handleRecentReports,
  '/api/v1/readings': handleReadings,
  '/api/v1/readings/latest': handleLatest,
  '/api/v1/readings/precip-recent': handleRecentPrecip,
  '/api/v1/meteo-point/status': handleMeteoPointStatus,
  '/api/v1/meteo-point/rain': handleMeteoPointRain,
  '/api/v1/readings/recent': handleRecentReadings,
  '/api/v1/snow': handleSnow,
  '/api/v1/teleconnections': handleTeleconnections,
  '/api/v1/readings/compare': handleCompare,
  // No caller in the web since the dead-code cleanup of 14-dic; kept as a read-only query.
  '/api/v1/stats': handleStats,
  // Buoy endpoints
  '/api/v1/buoys': handleBuoyStations,
  '/api/v1/buoys/readings': handleBuoyReadings,
  '/api/v1/buoys/latest': handleBuoyLatest,
  // Forecast (served from ingestor cache, avoids frontend Open-Meteo 429s)
  '/api/v1/forecast': handleForecast,
  // Marine wave forecast for surf spots (cached 30min from Open-Meteo Marine)
  '/api/v1/marine': handleMarineForecast,
  // Spot score history (for verification dashboard)
  '/api/v1/spots/scores': handleSpotScores,
  // Webcam vision latest results
  '/api/v1/webcam-vision': handleWebcamVision,
  // Active fires + the lightning that may have started them (satellite hotspots)
  '/api/v1/fires': handleFires,
  '/api/v1/lightning/recent': handleLightningRecent,
  // The strong-wind safety alert of now, for the spot card (the push and Telegram send the same)
  '/api/v1/safety/wind': handleWindSafety,
  // Newest stored airport METAR (visibility for the fog pipeline)
  '/api/v1/metar/latest': handleMetarLatest,
  // Grouped fire events with commune + burnt hectares (EFFIS)
  '/api/v1/fires/events': handleFireEvents,
  // ── Analytics (Phase 3) — pre-computed rollups from continuous aggregates ──
  // Kept on purpose with no caller in the web since 3.0.0: lightning-heatmap,
  // convection-trend and air-quality-trend are the way back for the cut sector
  // summary panel, and convection-grid for the storm-risk layer, which returns
  // once it is validated against measured lightning. Not dead code.
  '/api/v1/analytics/lightning-heatmap':  handleAnalyticsLightningHeatmap,
  '/api/v1/analytics/convection-trend':   handleAnalyticsConvectionTrend,
  '/api/v1/analytics/air-quality-trend':  handleAnalyticsAirQualityTrend,
  '/api/v1/analytics/convection-grid':    handleAnalyticsConvectionGrid,
  '/api/v1/analytics/historical-baseline': handleAnalyticsHistoricalBaseline,
  '/api/v1/analytics/upper-air':          handleAnalyticsUpperAir,
  // ── Magic Window ──
  // Kept on purpose with no caller since 3.0.0: the banner returns once the
  // detector is validated. The detector and its table keep running.
  '/api/v1/magic-window/latest':          handleMagicWindowLatest,
  // ── Web Push (lightning-safety channel) ──
  '/api/v1/push/vapid-key':               handlePushVapidKey,
};

// ── CSP reports ─────────────────────────────────────────
// What the security policy blocked in visitors' browsers, while the closed host list runs as
// Report-Only (infra, 30-oct). Browsers send these on their own, often without Origin, so there is
// no origin gate: the defense is the size cap, the limits and keeping almost nothing. Only the
// directive and the blocked host reach the log (escaped by the logger); no IP, no page address.

const CSP_POST_MAX = 20;                        // per client per hour: a missing tile host fires one per tile
const CSP_GLOBAL_MAX = 600;                     // all clients per hour: a flood cannot fill the log
const CSP_WINDOW_MS = 60 * 60_000;
const CSP_MAX_BODY = 16 * 1024;                 // 16 KB, asked by infra; a real report is under 2 KB
const cspPostCounts = new Map<string, { count: number; resetAt: number }>();
const cspGlobalCount = new Map<string, { count: number; resetAt: number }>();
let cspGlobalFullLogged = 0;

async function handleCspReport(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const done = (status: number) => { res.writeHead(status, corsHeaders(origin)); res.end(); };
  const now = Date.now();
  if (!hitBucket(cspPostCounts, clientKeyOf(req.headers, req.socket.remoteAddress), now, CSP_POST_MAX, CSP_WINDOW_MS)) {
    done(429);
    return;
  }
  if (!hitBucket(cspGlobalCount, 'all', now, CSP_GLOBAL_MAX, CSP_WINDOW_MS)) {
    if (now - cspGlobalFullLogged > CSP_WINDOW_MS) {
      cspGlobalFullLogged = now;
      log.warn(`[CSP] over ${CSP_GLOBAL_MAX} reports this hour: the rest are not written`);
    }
    done(429);
    return;
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > CSP_MAX_BODY) {
    done(413);
    return;
  }
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req) {
    received += (chunk as Buffer).length;
    if (received > CSP_MAX_BODY) {
      done(413);
      return;
    }
    chunks.push(chunk as Buffer);
  }
  for (const v of parseCspReports(Buffer.concat(chunks).toString('utf8'))) {
    log.warn(`[CSP] ${v.directive} blocked ${v.blocked}`);
  }
  done(204);
}

// ── Storm prediction POST handler ──────────────────────
// This endpoint feeds the ML calibration dataset (prediction_outcomes joins
// against it), so a drive-by curl could poison accuracy math. The legitimate
// caller is the anonymous frontend — no real secret is possible (anything in
// the bundle is public) — so the defense is depth, not authentication:
// same-origin gate + per-IP rate limit + strict value validation.

const STORM_POST_MAX = 36;                      // per IP per hour: one tab posts at most 12 (5-min throttle); 12 dropped the 2nd tab on storm days (6-oct: 54 x 429)
const STORM_POST_WINDOW_MS = 60 * 60_000;
const STORM_POST_MAX_BODY = 10 * 1024;          // 10 KB — real payloads are <1 KB
const STORM_SECTORS = new Set(['rias', 'embalse']);
const STORM_HORIZONS = new Set(['imminent', 'likely', 'possible', 'none']);
const STORM_SEVERITIES = new Set(['extreme', 'severe', 'moderate', 'none']);
const stormPostCounts = new Map<string, { count: number; resetAt: number }>();

async function handleStormPredictionPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  // Same-origin gate: browsers always send Origin on cross-context fetch;
  // requests without a whitelisted Origin (curl, scripts) are rejected.
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    res.writeHead(403, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Forbidden' }));
    return;
  }

  // Per-IP rate limit (same pattern as webcam upload)
  const ip = clientKeyOf(req.headers, req.socket.remoteAddress);
  if (!hitBucket(stormPostCounts, ip, Date.now(), STORM_POST_MAX, STORM_POST_WINDOW_MS)) {
    res.writeHead(429, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
    return;
  }

  const declaredLength = parseInt(req.headers['content-length'] || '0', 10);
  if (declaredLength > STORM_POST_MAX_BODY) {
    res.writeHead(413, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Payload too large' }));
    return;
  }

  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req) {
    received += (chunk as Buffer).length;
    if (received > STORM_POST_MAX_BODY) {
      res.writeHead(413, corsHeaders(origin));
      res.end(JSON.stringify({ error: 'Payload too large' }));
      return;
    }
    chunks.push(chunk as Buffer);
  }
  let body: any;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    res.writeHead(400, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Invalid JSON' }));
    return;
  }

  // JSON can be valid and still not an object («null», «7», «[]»): destructuring null threw and the
  // request was never answered.
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    res.writeHead(400, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Invalid payload' }));
    return;
  }

  // Strict value validation — shape AND ranges (mirrors stormPredictionLogger.ts)
  const { sector, probability, horizon, severity, hasLightning, signals } = body;
  const validSignals = Array.isArray(signals) && signals.length <= 12
    && signals.every((v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1000));
  if (
    typeof sector !== 'string' || !STORM_SECTORS.has(sector)
    || typeof probability !== 'number' || !Number.isFinite(probability) || probability < 0 || probability > 100
    || (horizon != null && (typeof horizon !== 'string' || !STORM_HORIZONS.has(horizon)))
    || (severity != null && (typeof severity !== 'string' || !STORM_SEVERITIES.has(severity)))
    || (hasLightning != null && typeof hasLightning !== 'boolean')
    || !validSignals
  ) {
    res.writeHead(400, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Invalid payload' }));
    return;
  }

  try {
    await getPool().query(
      // `date_trunc('minute', NOW())` rounds the timestamp down to the
      // nearest minute so two POSTs landing within the same minute (from
      // a frontend that re-rendered fast) collapse to a single primary key
      // value and the ON CONFLICT clause catches them. Before this, NOW()
      // returned microsecond-precision and two near-simultaneous inserts
      // ended up with distinct timestamps → both rows persisted, polluting
      // the DB with virtual duplicates that broke accuracy-rate math.
      `INSERT INTO storm_predictions (time, sector, probability, horizon, severity, has_lightning,
        signal_cape, signal_precip, signal_cloud, signal_lightning, signal_approach,
        signal_shadow, signal_gusts, signal_mg_warning, signal_sky_state)
       VALUES (date_trunc('minute', NOW()), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (time, sector) DO NOTHING`,
      [
        sector, probability, horizon ?? null, severity ?? null, hasLightning ?? false,
        signals[0] ?? null, signals[1] ?? null, signals[2] ?? null,
        signals[3] ?? null, signals[4] ?? null, signals[5] ?? null,
        signals[6] ?? null, signals[7] ?? null, signals[8] ?? null,
      ],
    );
    res.writeHead(201, corsHeaders(origin));
    res.end(JSON.stringify({ ok: true }));
  } catch (err) {
    log.error('Storm prediction insert error:', (err as Error).message);
    error(res, 'DB error', 500, origin);
  }
}

// ── Field reports (people at the water: does the wind match?) ──
// Labels for checking the app, never drawn on the map. Same defence as the other
// anonymous POSTs: same-origin gate + per-IP limits + body cap + strict parse
// (shared with the popup in services/fieldReport.ts). The IP is only held in memory
// for the rate limit; nothing about the reporter is stored except an observer code
// they chose to use from a personal link.

const REPORT_MAX_PER_HOUR = 10;
const REPORT_SPOT_GAP_MS = 10 * 60_000;             // one report per IP and spot every 10 min
// All anonymous reports of one spot, whatever address they come from. The limits above are per
// address, so many addresses could still fill one spot with made-up labels. Two numbers, on purpose:
// from WARN on they are still stored and the log says so once (a burst like that is seen and set
// aside when the labels are analysed); refusing there would let two addresses use up the hour and
// shut out the people really at the water. MAX only keeps a flood from filling the table. Real use
// is a handful on a busy afternoon. Observers with a personal code are not counted.
const REPORT_ANON_SPOT_WARN_PER_HOUR = 12;
const REPORT_ANON_SPOT_MAX_PER_HOUR = 60;
const reportAnonBySpot = new Map<string, { count: number; resetAt: number }>();
const REPORT_MAX_BODY = 2 * 1024;
const reportCounts = new Map<string, { count: number; resetAt: number }>();
const reportLastBySpot = new Map<string, number>();
const VALID_REPORT_SPOT_IDS = new Set<string>(
  (['embalse', 'rias'] as const).flatMap((s) => getSpotsForSector(s).filter((x) => x.category !== 'surf').map((x) => x.id)),
);
const REPORT_SPOT_SECTOR = new Map<string, string>(
  (['embalse', 'rias'] as const).flatMap((s) => getSpotsForSector(s).map((x) => [x.id, s] as [string, string])),
);

// What people at the water said about one spot in the last two hours, grouped and without who or
// the exact minute. One query per spot a minute at most; a new report clears that spot's copy.
const RECENT_REPORTS_TTL_MS = 60_000;
const recentReportsCache = new Map<string, { at: number; summary: RecentReportSummary | null }>();

async function handleRecentReports(
  params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string
): Promise<void> {
  const spot = params.spot;
  if (!spot || !VALID_REPORT_SPOT_IDS.has(spot)) {
    error(res, 'Unknown spot', 400, origin);
    return;
  }
  const hit = recentReportsCache.get(spot);
  let summary: RecentReportSummary | null;
  if (hit && Date.now() - hit.at < RECENT_REPORTS_TTL_MS) {
    summary = hit.summary;
  } else {
    summary = summarizeRecentReports(await queryRecentFieldReports(spot, RECENT_REPORT_WINDOW_MIN));
    recentReportsCache.set(spot, { at: Date.now(), summary });
  }
  json(res, { summary }, 200, origin, 'public, max-age=60');
}

async function handleFieldReportPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    res.writeHead(403, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Forbidden' }));
    return;
  }
  const ip = clientKeyOf(req.headers, req.socket.remoteAddress);
  const now = Date.now();
  // Bounded by dropping the oldest addresses, never by wiping the map: a clear() let anyone with
  // over 5,000 IPv6 /64s reset everybody's limit (audit WB-02, 2-dec).
  if (!hitBucket(reportCounts, ip, now, REPORT_MAX_PER_HOUR, 60 * 60_000)) {
    res.writeHead(429, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
    return;
  }
  if (parseInt(req.headers['content-length'] || '0', 10) > REPORT_MAX_BODY) {
    res.writeHead(413, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Payload too large' }));
    return;
  }
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req) {
    received += (chunk as Buffer).length;
    if (received > REPORT_MAX_BODY) {
      res.writeHead(413, corsHeaders(origin));
      res.end(JSON.stringify({ error: 'Payload too large' }));
      return;
    }
    chunks.push(chunk as Buffer);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    res.writeHead(400, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Invalid JSON' }));
    return;
  }
  const parsed = parseFieldReport(body, (id) => VALID_REPORT_SPOT_IDS.has(id));
  if (!parsed.ok) {
    res.writeHead(400, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Invalid payload' }));
    return;
  }
  const r = parsed.report;
  // Undoes the two marks taken below when the row does not get stored.
  let giveBack = (): void => {};
  try {
    const pool = getPool();
    let observer: string | null = null;
    if (r.observerCode) {
      const o = await pool.query('SELECT code FROM field_observers WHERE code = $1 AND active', [r.observerCode]);
      observer = o.rowCount ? r.observerCode : null;                // unknown code: kept as anonymous
    }
    // The 10-min gap per spot counts per OBSERVER when there is one: two people on the same Wi-Fi
    // or behind the same mobile carrier address must not block each other. Anonymous: per IP.
    const spotKey = `${observer ? `obs:${observer}` : ip}|${r.spotId}`;
    if (now - (reportLastBySpot.get(spotKey) ?? 0) < REPORT_SPOT_GAP_MS) {
      res.writeHead(429, corsHeaders(origin));
      res.end(JSON.stringify({ error: 'Too soon for this spot' }));
      return;
    }
    // Both marks are taken HERE, before the first wait below, and given back if the row is not
    // stored. Checked now and written after the INSERT, several requests arriving together all
    // passed the check before any of them counted.
    if (!observer && !hitBucket(reportAnonBySpot, r.spotId, now, REPORT_ANON_SPOT_MAX_PER_HOUR, 60 * 60_000)) {
      res.writeHead(429, corsHeaders(origin));
      res.end(JSON.stringify({ error: 'Too many reports for this spot' }));
      return;
    }
    const lastBefore = reportLastBySpot.get(spotKey);
    reportLastBySpot.delete(spotKey);                               // re-insert: the newest goes last
    reportLastBySpot.set(spotKey, now);
    giveBack = (): void => {
      if (lastBefore === undefined) reportLastBySpot.delete(spotKey); else reportLastBySpot.set(spotKey, lastBefore);
      const used = reportAnonBySpot.get(r.spotId);
      if (!observer && used && used.count > 0) used.count--;
    };
    const base = [r.spotId, REPORT_SPOT_SECTOR.get(r.spotId) ?? null, observer, r.windVsApp, r.waterState, r.dirSeen, r.appVerdict, r.appWindKt, r.appVersion];
    const kt = observer && r.ktRange != null ? KT_RANGES[r.ktRange] : null;   // knots only from observers
    // Observers only: what their BETA of this spot said, and whether they opened it before reporting.
    const betaKt = observer ? await activeBetaKt(pool, r.spotId) : null;
    const cols = ['spot_id', 'sector', 'observer', 'wind_vs_app', 'water_state', 'dir_seen', 'app_verdict', 'app_wind_kt', 'app_version'];
    const vals: unknown[] = [...base];
    if (kt) { cols.push('kt_lo', 'kt_hi'); vals.push(kt[0], kt[1]); }
    if (betaKt != null) { cols.push('beta_kt', 'beta_seen'); vals.push(betaKt, r.betaSeen === true); }
    try {
      await pool.query(
        `INSERT INTO field_reports (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        vals,
      );
    } catch (err) {
      // Columns not created yet on the database (the schema goes first, but if not, keep the
      // report without the knots or the BETA rather than losing it).
      if ((err as { code?: string }).code !== '42703') throw err;
      log.warn('field_reports sin kt_lo/kt_hi o beta_kt: reporte guardado sin ellos (falta aplicar schema.sql)');
      await pool.query(
        `INSERT INTO field_reports (spot_id, sector, observer, wind_vs_app, water_state, dir_seen, app_verdict, app_wind_kt, app_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        base,
      );
    }
    if (!observer) {
      if (reportAnonBySpot.get(r.spotId)?.count === REPORT_ANON_SPOT_WARN_PER_HOUR) {
        log.warn(`reports: ${REPORT_ANON_SPOT_WARN_PER_HOUR} reportes anonimos de ${r.spotId} en una hora; se siguen guardando hasta ${REPORT_ANON_SPOT_MAX_PER_HOUR}`);
      }
    }
    recentReportsCache.delete(r.spotId);
    trimOldest(reportLastBySpot, 5000);                             // oldest marks first, never all of them
    res.writeHead(201, corsHeaders(origin));
    res.end(JSON.stringify({ ok: true }));
  } catch (err) {
    giveBack();
    log.error('Field report insert error:', (err as Error).message);
    error(res, 'DB error', 500, origin);
  }
}

// ── Survey «Opina» (?opina): would anyone pay, and for what ──
// Same gates as the field reports: same origin, per-address limit held only in memory, tiny body,
// strict parse (src/services/opinaSurvey.ts). Nothing about the sender is stored (no contact is asked
// since 3.0.21; the column stays empty), and the time only to the hour. A filled honeypot gets a 201, is not stored
// and is logged as a count. Security review of 2-dec:
// - the per-address limit is checked first (it only hurts that address); the limit for everybody is
//   spent only by answers that passed the parse, so junk cannot use up the hour for real people;
// - 10 a day per address: a school or a club shares one Wi-Fi (the browser already asks once).
const OPINA_MAX_PER_ADDRESS_DAY = 10;
const OPINA_MAX_PER_HOUR = 120;               // all addresses: keeps a flood from filling the table
const OPINA_MAX_BODY = 4 * 1024;
const opinaByAddress = new Map<string, { count: number; resetAt: number }>();
const opinaAll = new Map<string, { count: number; resetAt: number }>();
let opinaFullLoggedAt = 0;

async function handleOpinaPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    json(res, { error: 'Forbidden' }, 403, origin, 'no-store');
    return;
  }
  const now = Date.now();
  const ip = clientKeyOf(req.headers, req.socket.remoteAddress);
  if (!hitBucket(opinaByAddress, ip, now, OPINA_MAX_PER_ADDRESS_DAY, 24 * 60 * 60_000)) {
    error(res, 'Rate limit exceeded', 429, origin);
    return;
  }
  if (parseInt(req.headers['content-length'] || '0', 10) > OPINA_MAX_BODY) {
    error(res, 'Payload too large', 413, origin);
    return;
  }
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req) {
    received += (chunk as Buffer).length;
    if (received > OPINA_MAX_BODY) { error(res, 'Payload too large', 413, origin); return; }
    chunks.push(chunk as Buffer);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    error(res, 'Invalid JSON', 400, origin);
    return;
  }
  if (body && typeof body === 'object' && typeof (body as Record<string, unknown>).website === 'string'
    && (body as Record<string, string>).website !== '') {
    log.info('opina: respuesta descartada por el campo oculto');
    json(res, { ok: true }, 201, origin, 'no-store');
    return;
  }
  const parsed = parseOpinaAnswer(body);
  if (!parsed.ok) {
    error(res, 'Invalid payload', 400, origin);
    return;
  }
  if (!hitBucket(opinaAll, 'all', now, OPINA_MAX_PER_HOUR, 60 * 60_000)) {
    if (now - opinaFullLoggedAt > 60 * 60_000) {
      opinaFullLoggedAt = now;
      log.warn(`opina: ${OPINA_MAX_PER_HOUR} respuestas validas en una hora; se rechazan hasta la hora siguiente`);
    }
    const used = opinaByAddress.get(ip);
    if (used && used.count > 0) used.count--;          // a refusal for everybody does not use up this person's turn
    error(res, 'Rate limit exceeded', 429, origin);
    return;
  }
  const a = parsed.answer;
  // Built here from the parsed answer, field by field: every value is a key from a closed list (or null),
  // never something the client wrote. Grafana reads this column (security review of 2-dec).
  const answers = {
    sources: a.sources, fails: a.fails, days: a.days, paysToday: a.paysToday, useful: a.useful, assistant: a.assistant,
    teamSize: a.teamSize, whoDecides: a.whoDecides, dayCost: a.dayCost, offer: a.offer,
    ...(a.version === 1 ? { wouldPay: a.wouldPay ?? null } : {}),
    station: a.station, tryMonth: a.tryMonth,
  };
  try {
    // The hour, not the instant: an exact time could be matched against the web server's access log
    await getPool().query(
      `INSERT INTO opina_answers (time, version, profile, channel, answers, comment, app_version)
       VALUES (date_trunc('hour', NOW()), $1, $2, $3, $4, $5, $6)`,
      [a.version, a.profile, a.channel, JSON.stringify(answers), a.comment, a.appVersion],
    );
    json(res, { ok: true }, 201, origin, 'no-store');
  } catch (err) {
    const used = opinaByAddress.get(ip);
    if (used && used.count > 0) used.count--;          // a failed store does not use up the person's turn
    const all = opinaAll.get('all');
    if (all && all.count > 0) all.count--;
    log.error('Opina insert error:', (err as Error).message);
    error(res, 'DB error', 500, origin);
  }
}

// ── Observers with a personal link: who the code is and their last reports ──
// POST, never GET: the edge caches GETs under /api/v1 and would serve one observer's name to the
// next visitor. Same-origin gate, per-IP limit, tiny body, no-store. A code is ~70 random bits, so
// the limit is about load, not guessing. Unknown or switched-off code: 404 (the device forgets it).

const OBSERVER_ME_MAX_PER_HOUR = 60;
const OBSERVER_ME_MAX_BODY = 256;
// Unknown codes from all addresses together: an ALARM in the log, never a block. A global 429 would
// let anyone lock real observers out (review of v2.179.1). What stops guessing is the code itself
// (12-32 random characters; ours ~70 bits) plus the per-IP limit.
const OBSERVER_ME_ALARM_UNKNOWN_PER_HOUR = 200;
const observerMeCounts = new Map<string, { count: number; resetAt: number }>();
let observerUnknown = { count: 0, resetAt: 0 };

async function handleObserverMe(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    res.writeHead(403, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Forbidden' }));
    return;
  }
  const ip = clientKeyOf(req.headers, req.socket.remoteAddress);
  const now = Date.now();
  if (now >= observerUnknown.resetAt) observerUnknown = { count: 0, resetAt: now + 60 * 60_000 };
  const bucket = observerMeCounts.get(ip);
  if (bucket && now < bucket.resetAt) {
    if (bucket.count >= OBSERVER_ME_MAX_PER_HOUR) { error(res, 'Rate limit exceeded', 429, origin); return; }
    bucket.count++;
  } else {
    observerMeCounts.delete(ip);
    observerMeCounts.set(ip, { count: 1, resetAt: now + 60 * 60_000 });
    // Bounded without wiping everyone's count: drop the oldest entries (a Map keeps insertion order).
    for (const k of observerMeCounts.keys()) { if (observerMeCounts.size <= 5000) break; observerMeCounts.delete(k); }
  }
  let received = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    received += (chunk as Buffer).length;
    if (received > OBSERVER_ME_MAX_BODY) { error(res, 'Payload too large', 413, origin); return; }
    chunks.push(chunk as Buffer);
  }
  let code: unknown;
  try { code = (JSON.parse(Buffer.concat(chunks).toString()) as { code?: unknown }).code; } catch { code = null; }
  if (typeof code !== 'string' || !OBSERVER_CODE_RE.test(code)) { error(res, 'Invalid payload', 400, origin); return; }
  try {
    const pool = getPool();
    const o = await pool.query('SELECT name FROM field_observers WHERE code = $1 AND active', [code]);
    if (!o.rowCount) {
      observerUnknown.count++;
      if (observerUnknown.count === OBSERVER_ME_ALARM_UNKNOWN_PER_HOUR) log.warn(`observers/me: ${OBSERVER_ME_ALARM_UNKNOWN_PER_HOUR} codigos desconocidos en una hora (alguien probando codigos?)`);
      error(res, 'Unknown', 404, origin);
      return;
    }
    let rows;
    try {
      rows = (await pool.query(
        `SELECT time, spot_id, wind_vs_app, water_state, dir_seen, kt_lo, kt_hi, app_wind_kt
           FROM field_reports WHERE observer = $1 AND time > NOW() - INTERVAL '90 days' ORDER BY time DESC LIMIT 20`, [code])).rows;
    } catch (err) {
      if ((err as { code?: string }).code !== '42703') throw err;          // kt columns not created yet
      rows = (await pool.query(
        `SELECT time, spot_id, wind_vs_app, water_state, dir_seen, NULL AS kt_lo, NULL AS kt_hi, app_wind_kt
           FROM field_reports WHERE observer = $1 AND time > NOW() - INTERVAL '90 days' ORDER BY time DESC LIMIT 20`, [code])).rows;
    }
    const reports: ObserverReport[] = rows.map((x) => ({
      time: new Date(x.time).getTime(),
      spotId: x.spot_id,
      windVsApp: x.wind_vs_app,
      waterState: x.water_state,
      dirSeen: x.dir_seen,
      ktLo: x.kt_lo,
      ktHi: x.kt_hi,
      appWindKt: x.app_wind_kt,
    }));
    json(res, { name: o.rows[0].name, reports, betas: await observerBetas(pool), lab: await observerLab(pool) }, 200, origin, 'no-store');
  } catch (err) {
    log.error('Observer lookup error:', (err as Error).message);
    error(res, 'DB error', 500, origin);
  }
}

/** BETA rows written in the last 20 min (the ingestor rewrites them every 5): observers only.
 *  An absent table or any error = no BETA, never a failed lookup. */
const BETA_FRESH_SQL = `time > NOW() - INTERVAL '20 minutes'`;
async function observerBetas(pool: ReturnType<typeof getPool>): Promise<ObserverBeta[]> {
  try {
    const r = await pool.query(
      `SELECT kind, spot_id, time, active, estimate_kt, app_kt, reason FROM beta_signals WHERE kind <> 'point-rain' AND ${BETA_FRESH_SQL}`);
    return r.rows.map((x) => ({
      kind: x.kind, spotId: x.spot_id, at: new Date(x.time).getTime(), active: x.active,
      estimateKt: x.estimate_kt, appKt: x.app_kt, reason: x.reason,
    }));
  } catch {
    return [];
  }
}

/**
 * «Laboratorio» for observers: how the champion and the shadow models did in the LAST 7 DAYS at the
 * buoys, afternoons (12-21 h local), issued on time, only hours already scored. Never a forecast before
 * the fact: observers are the judges. Same filters as the weekly digest (mljob/digest.py). One answer
 * shared by every observer for 10 min; any error (tables or grant missing) = no lab, never a failed lookup.
 */
const LAB_TTL_MS = 10 * 60_000;
let labCache: { at: number; rows: ObserverLabRow[] } | null = null;
async function observerLab(pool: ReturnType<typeof getPool>): Promise<ObserverLabRow[]> {
  if (labCache && Date.now() - labCache.at < LAB_TTL_MS) return labCache.rows;
  try {
    const r = await pool.query(
      `SELECT p.model, m.role, count(*)::int AS n, avg(abs(p.kt_pred - p.obs_kt)) AS mae,
              count(*) FILTER (WHERE p.obs_kt >= 11)::int AS up,
              count(p.warn)::int AS with_warn,
              count(*) FILTER (WHERE p.obs_kt >= 11 AND p.warn)::int AS hit,
              count(*) FILTER (WHERE p.obs_kt < 11 AND p.warn)::int AS false_alarm
         FROM ml_predictions p
         JOIN (SELECT DISTINCT ON (model) model, role FROM ml_models ORDER BY model, role_since DESC) m ON m.model = p.model
        WHERE m.role IN ('champion', 'shadow')
          AND p.obs_kt IS NOT NULL AND p.kt_pred IS NOT NULL
          AND p.target_hour > NOW() - INTERVAL '7 days' AND p.target_hour < NOW()
          AND extract(hour FROM p.target_hour AT TIME ZONE 'Europe/Madrid') BETWEEN 12 AND 21
          AND p.issued_at <= p.input_hour + CASE WHEN coalesce(p.serving_version, 3) >= 3 THEN interval '2 hours' ELSE interval '4 hours' END
        GROUP BY 1, 2
        ORDER BY (m.role = 'champion') DESC, avg(abs(p.kt_pred - p.obs_kt))`);
    const rows: ObserverLabRow[] = r.rows.map((x) => ({
      model: x.model, champion: x.role === 'champion', n: x.n, maeKt: Math.round(Number(x.mae) * 100) / 100,
      strongHours: x.up, hits: x.with_warn > 0 ? x.hit : null, falseAlarms: x.with_warn > 0 ? x.false_alarm : null,
    }));
    labCache = { at: Date.now(), rows };
    return rows;
  } catch {
    return [];
  }
}

/** What the observers' BETA of a spot says now (null = none active), to stamp on a report. */
async function activeBetaKt(pool: ReturnType<typeof getPool>, spotId: string): Promise<number | null> {
  try {
    const r = await pool.query(
      `SELECT estimate_kt FROM beta_signals WHERE spot_id = $1 AND active AND ${BETA_FRESH_SQL} ORDER BY time DESC LIMIT 1`,
      [spotId]);
    return r.rowCount ? r.rows[0].estimate_kt : null;
  } catch {
    return null;
  }
}

// ── Web Push endpoints (lightning-safety channel) ──────
// Subscribe / unsubscribe / self-test for the per-spot lightning push.
// Same defense-in-depth as the storm-predictions POST (no real secret is
// possible for an anonymous frontend): same-origin gate + per-IP rate limit
// + body-size cap + strict value validation. VAPID keys live in .env only;
// without them the whole feature degrades to 503, never a crash.

const PUSH_POST_MAX = 30;                       // per IP per hour — subscription changes are rare
const PUSH_POST_WINDOW_MS = 60 * 60_000;
const PUSH_POST_MAX_BODY = 8 * 1024;            // 8 KB — a real PushSubscription is <1 KB
const pushPostCounts = new Map<string, { count: number; resetAt: number }>();

// Every opted-in id must be a real curated spot (embalse + rias) so the
// table can never accumulate junk ids from a hand-crafted POST.
// Set<string> on purpose: the ids to validate arrive as plain strings from
// the wire; a Set<SpotId> would reject the .has(string) check at compile time.
const VALID_PUSH_SPOT_IDS = new Set<string>(
  (['embalse', 'rias'] as const).flatMap((s) => getSpotsForSector(s).map((x) => x.id)),
);

/**
 * Shared gate + body reader for the push POST routes. Returns the parsed
 * JSON body, or null when the response has already been written (403 origin,
 * 429 rate limit, 413 too large, 400 bad JSON).
 */
async function readPushPostBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  origin?: string,
): Promise<Record<string, unknown> | null> {
  // Same-origin gate: browsers always send Origin on cross-context fetch;
  // requests without a whitelisted Origin (curl, scripts) are rejected.
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    res.writeHead(403, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Forbidden' }));
    return null;
  }

  const ip = clientKeyOf(req.headers, req.socket.remoteAddress);
  if (!hitBucket(pushPostCounts, ip, Date.now(), PUSH_POST_MAX, PUSH_POST_WINDOW_MS)) {
    res.writeHead(429, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
    return null;
  }

  const declaredLength = parseInt(req.headers['content-length'] || '0', 10);
  if (declaredLength > PUSH_POST_MAX_BODY) {
    res.writeHead(413, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Payload too large' }));
    return null;
  }

  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req) {
    received += (chunk as Buffer).length;
    if (received > PUSH_POST_MAX_BODY) {
      res.writeHead(413, corsHeaders(origin));
      res.end(JSON.stringify({ error: 'Payload too large' }));
      return null;
    }
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString());
    if (parsed == null || typeof parsed !== 'object') {
      res.writeHead(400, corsHeaders(origin));
      res.end(JSON.stringify({ error: 'Invalid JSON' }));
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    res.writeHead(400, corsHeaders(origin));
    res.end(JSON.stringify({ error: 'Invalid JSON' }));
    return null;
  }
}

/** GET /api/v1/push/vapid-key → { publicKey } (503 when push is disabled). */
async function handlePushVapidKey(
  _params: Record<string, string>,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const publicKey = getVapidPublicKey();
  if (!publicKey) {
    error(res, 'push disabled', 503, origin);
    return;
  }
  json(res, { publicKey }, 200, origin);
}

/** Upper bound on stored subscriptions. Real subscribers are a few dozen;
 *  the cap only exists so junk cannot grow the dispatch loop without limit. */
const PUSH_SUBSCRIPTIONS_MAX = 5000;

/** POST /api/v1/push/subscribe → upsert { subscription, spotIds }. */
async function handlePushSubscribe(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const body = await readPushPostBody(req, res, origin);
  if (body == null) return;

  const subscription = body.subscription as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | undefined;
  const endpoint = subscription?.endpoint;
  const p256dh = subscription?.keys?.p256dh;
  const auth = subscription?.keys?.auth;
  const spotIds = body.spotIds;

  const validKeys = typeof p256dh === 'string' && p256dh.length > 0 && p256dh.length <= 300
    && typeof auth === 'string' && auth.length > 0 && auth.length <= 300;
  const validSpots = isValidPushSpotList(spotIds, VALID_PUSH_SPOT_IDS);

  if (!isAllowedPushEndpoint(endpoint) || !validKeys || !validSpots) {
    error(res, 'Invalid payload', 400, origin);
    return;
  }

  try {
    // A NEW endpoint only gets in while there is room; an existing one may
    // always refresh itself, so a full table never locks out real browsers.
    const room = await getPool().query<{ n: number; known: boolean }>(
      `SELECT COUNT(*)::int AS n,
              BOOL_OR(endpoint = $1) AS known
       FROM push_subscriptions`,
      [endpoint],
    );
    if (room.rows[0].n >= PUSH_SUBSCRIPTIONS_MAX && !room.rows[0].known) {
      if (!(await makeRoomForNewSubscription())) {
        log.warn(`[Push] subscription store full (${room.rows[0].n}) and none is failed and never delivered; refusing new endpoint`);
        error(res, 'push capacity reached', 503, origin);
        return;
      }
      log.warn(`[Push] subscription store full (${room.rows[0].n}); dropped a failed, never-delivered subscription to let a new browser in`);
    }
    // Re-subscribing (or editing the spot list) refreshes the crypto keys
    // and resets the failure streak — the browser just proved it is alive.
    await getPool().query(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, spot_ids)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE
         SET p256dh = EXCLUDED.p256dh,
             auth = EXCLUDED.auth,
             spot_ids = EXCLUDED.spot_ids,
             fail_count = 0`,
      [endpoint, p256dh, auth, spotIds],
    );
    json(res, { ok: true }, 201, origin);
  } catch (err) {
    log.error('[Push] subscribe insert error:', (err as Error).message);
    error(res, 'DB error', 500, origin);
  }
}

/** POST /api/v1/push/unsubscribe → delete by endpoint (idempotent). */
async function handlePushUnsubscribe(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const body = await readPushPostBody(req, res, origin);
  if (body == null) return;

  const endpoint = body.endpoint;
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 1000) {
    error(res, 'Invalid payload', 400, origin);
    return;
  }

  try {
    await getPool().query(
      'DELETE FROM push_subscriptions WHERE endpoint = $1',
      [endpoint],
    );
    json(res, { ok: true }, 200, origin);
  } catch (err) {
    log.error('[Push] unsubscribe error:', (err as Error).message);
    error(res, 'DB error', 500, origin);
  }
}

/** POST /api/v1/push/test → one self-test notification to an endpoint the
 *  user already registered (guarded 1/min per endpoint inside the dispatcher). */
async function handlePushTest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  origin?: string,
): Promise<void> {
  const body = await readPushPostBody(req, res, origin);
  if (body == null) return;

  const endpoint = body.endpoint;
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 1000) {
    error(res, 'Invalid payload', 400, origin);
    return;
  }

  const result = await sendTestPush(endpoint);
  switch (result) {
    case 'sent':
      json(res, { ok: true }, 200, origin);
      break;
    case 'disabled':
      error(res, 'push disabled', 503, origin);
      break;
    case 'not-found':
      error(res, 'Subscription not found', 404, origin);
      break;
    case 'rate-limited':
      error(res, 'Rate limit exceeded (1/min)', 429, origin);
      break;
    default:
      error(res, 'Delivery failed', 502, origin);
  }
}

// ── Server ─────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;

  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }

  // POST routes. Inside their own try: an exception here used to leave the request unanswered
  // until the client gave up (security audit 28-oct).
  if (req.method === 'POST') {
    try {
      const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
      if (url.pathname === '/api/v1/storm-predictions') {
        await handleStormPredictionPost(req, res, origin);
      } else if (url.pathname === '/api/v1/reports') {
        await handleFieldReportPost(req, res, origin);
      } else if (url.pathname === '/api/v1/opina') {
        await handleOpinaPost(req, res, origin);
      } else if (url.pathname === '/api/v1/observers/me') {
        await handleObserverMe(req, res, origin);
      } else if (url.pathname === '/api/v1/push/subscribe') {
        await handlePushSubscribe(req, res, origin);
      } else if (url.pathname === '/api/v1/push/unsubscribe') {
        await handlePushUnsubscribe(req, res, origin);
      } else if (url.pathname === '/api/v1/push/test') {
        await handlePushTest(req, res, origin);
      } else if (url.pathname === '/api/v1/csp-report') {
        await handleCspReport(req, res, origin);
      } else {
        error(res, 'Method not allowed', 405, origin);
      }
    } catch (err) {
      log.error('POST error:', (err as Error).message);
      if (!res.headersSent) error(res, 'Internal server error', 500, origin);
      else res.end();
    }
    return;
  }

  // Only GET allowed for everything else
  if (req.method !== 'GET') {
    error(res, 'Method not allowed', 405, origin);
    return;
  }

  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    // No path of ours is near this long; a huge one is only load (S-02, 26-nov audit).
    if (url.pathname.length > MAX_API_PATH) {
      error(res, 'URI too long', 414, origin);
      return;
    }
    const pathname = stripTrailingSlashes(url.pathname);

    // A relay answers 400 to a parameter it does not read, like the routes below: a made-up
    // one is a way around the cache in front, never a request from the page.
    if (unknownRelayParam(pathname, url.searchParams) !== null) {
      error(res, 'Unknown parameter', 400, origin);
      return;
    }

    // ── API key proxy routes (keys stay server-side) ──
    if (pathname.startsWith('/api/v1/aemet/')) {
      const aemetPath = pathname.slice('/api/v1/aemet'.length);
      await handleAemetProxy(aemetPath, res, origin);
      return;
    }
    if (pathname.startsWith('/api/v1/aemet-data/')) {
      const dataPath = pathname.slice('/api/v1/aemet-data'.length);
      await handleAemetDataProxy(dataPath, res, origin);
      return;
    }
    if (pathname.startsWith('/api/v1/meteosix/')) {
      const msPath = pathname.slice('/api/v1/meteosix'.length); // e.g. /getNumericForecastInfo
      const query = url.search.slice(1); // strip leading ?
      await handleMeteoSixProxy(msPath, query, res, origin);
      return;
    }
    if (pathname.startsWith('/api/v1/obscosteiro/')) {
      const obsPath = pathname.slice('/api/v1/obscosteiro'.length); // e.g. /ultimo/recente/15009
      await handleObsCosteiroProxy(obsPath, res, origin);
      return;
    }
    if (pathname === '/api/v1/firms') {
      await handleFirmsProxy(url.searchParams.get('days'), res, origin);
      return;
    }
    if (pathname === '/api/v1/metar') {
      await handleMetarProxy(res, origin);
      return;
    }

    const handler = routes[pathname];

    if (!handler) {
      // Plain answer on purpose: listing the routes here handed the whole API map to anyone
      // probing a wrong path (external review, 27-nov).
      error(res, 'Not found', 404, origin);
      return;
    }

    // A parameter the route does not read is a way around the cache in front, never a real
    // request: the page sends only what routeParams.ts lists.
    if (unknownParam(pathname, url.searchParams) !== null) {
      error(res, 'Unknown parameter', 400, origin);
      return;
    }

    const params = parseSearchParams(url);
    await handler(params, res, origin);
  } catch (err) {
    log.error('Request error:', (err as Error).message);
    error(res, 'Internal server error', 500, origin);
  }
});

// ── Startup ────────────────────────────────────────────

async function start(): Promise<void> {
  log.info('╔══════════════════════════════════════════╗');
  log.info('║   MeteoMapGal History API v1.0.0         ║');
  log.info('╚══════════════════════════════════════════╝');

  // 1. Initialize database pool. 30 s per statement: the heaviest route measured so far
  // (grouping the whole readings table) took 9.8 s; nothing legitimate needs more.
  initPool({ statementTimeoutMs: 30_000 });
  // The forecasts this process fetches are archived by the ingestor, not here (forecastArchive.ts).
  stopForecastArchive();
  const dbOk = await pingDb();
  if (!dbOk) {
    log.error('Cannot connect to TimescaleDB — check .env configuration');
    process.exit(1);
  }
  log.ok('Connected to TimescaleDB');

  // Push channel heartbeat: "[Push] enabled, N subscriptions" (the disabled
  // case already warned once at module load). Never blocks startup.
  void logPushStartup();

  // 2. Start HTTP server
  server.listen(PORT, HOST, () => {
    log.ok(`API listening on http://${HOST}:${PORT}`);
    log.info('Endpoints:');
    for (const path of Object.keys(routes)) {
      log.info(`  GET ${path}`);
    }
  });
}

// ── Graceful shutdown ──────────────────────────────────

async function shutdown(signal: string): Promise<void> {
  log.info(`${signal} received — shutting down...`);
  server.close();
  await closePool();
  log.ok('Shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  log.error('Unhandled rejection:', String(reason));
});

// ── Go! ────────────────────────────────────────────────

start().catch((err) => {
  log.error('Fatal startup error:', (err as Error).message);
  process.exit(1);
});
