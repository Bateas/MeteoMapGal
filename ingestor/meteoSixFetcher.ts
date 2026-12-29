/**
 * MeteoSIX WRF 1km forecast fetcher for ingestor.
 *
 * Server-side equivalent of src/api/meteoSixClient.ts.
 * Calls MeteoGalicia API directly (no proxy needed server-side).
 * Caches for 60 minutes (WRF updates 2x/day).
 *
 * Used by forecastFetcher.ts as primary forecast source,
 * with Open-Meteo as fallback for convection data (CAPE/CIN/LI).
 */

import { log } from './logger.js';
import { SERVER_USER_AGENT } from '../src/config/serverIdentity.js';
import type { HourlyForecast } from '../src/types/forecast.js';
import { isDaylight } from '../src/services/solarUtils.js';

// ── Config ──────────────────────────────────────────

const METEOSIX_KEY = process.env.METEOSIX_API_KEY || '';
const BASE_URL = 'https://servizos.meteogalicia.gal/apiv5';
const CACHE_TTL_MS = 60 * 60_000; // 60 minutes (WRF updates ~2x/day)

const SECTOR_COORDS = [
  { sector: 'embalse', lat: 42.29, lon: -8.1 },
  { sector: 'rias', lat: 42.307, lon: -8.619 },
] as const;

// ── MeteoSIX response types ──

interface MeteoSIXVariable {
  name: string;
  units: string;
  values: Array<{
    timeInstant: string;
    value: string | number | null;
    moduleValue?: number | string;
    directionValue?: number | string;
  }>;
}

interface MeteoSIXFeature {
  type: 'Feature';
  geometry: { type: 'Point'; coordinates: [number, number] };
  properties: {
    days: Array<{
      timePeriod: { begin: { timeInstant: string }; end: { timeInstant: string } };
      variables: MeteoSIXVariable[];
    }>;
  };
}

interface MeteoSIXResponse {
  type: 'FeatureCollection';
  features: MeteoSIXFeature[];
  /** A refused request comes as a 200 with this and no features. */
  exception?: { code?: string; message?: string };
}

// ── WRF atmospheric variables ──

const ATMO_VARIABLES = [
  'temperature',
  'wind',
  'precipitation_amount',
  'relative_humidity',
  'cloud_area_fraction',
  'air_pressure_at_sea_level',
  'sky_state',
  'snow_level',
].join(',');

// The night used to be read off sky_state, looking for a CLEAR_NIGHT /
// NIGHT_CLOUDS vocabulary that apiv5 NEVER emits: a whole day of forecast comes
// back as SUNNY / PARTLY_CLOUDY / CLOUDY, midnight included. The set was
// unreachable, so every hour scored as daylight and the app offered night hours
// as sailable. The provider does mark the night, but only inside iconURL
// ('/sky-state/night/'), a field this parser drops.
//
// Rather than start keeping that field, the sun is computed where it belongs:
// solarUtils already does it from the coordinates, owes nothing to the upstream
// vocabulary, and cannot drift if MeteoSIX renames a state tomorrow.

// ── Helpers ──

function fixTimeOffset(timeStr: string): string {
  return timeStr.replace(/([+-]\d{2})$/, '$1:00');
}

function parseNum(v: string | number | null | undefined): number | null {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function kmhToMs(kmh: number | null): number | null {
  return kmh != null ? kmh / 3.6 : null;
}


function parseFeatureToTimeMap(feature: MeteoSIXFeature): Map<string, Record<string, string | number | null>> {
  const timeMap = new Map<string, Record<string, string | number | null>>();
  // A day can arrive without `variables` (seen in the last hour before midnight, when the
  // current day has no hours left): skip it instead of failing the whole forecast.
  for (const day of feature.properties.days ?? []) {
    for (const variable of day.variables ?? []) {
      for (const val of variable.values ?? []) {
        const key = val.timeInstant;
        if (!timeMap.has(key)) timeMap.set(key, {});
        const record = timeMap.get(key)!;
        if (variable.name === 'wind') {
          record['wind_speed'] = val.moduleValue ?? null;
          record['wind_direction'] = val.directionValue ?? null;
        } else {
          record[variable.name] = val.value ?? null;
        }
      }
    }
  }
  return timeMap;
}

// ── Cache ──

interface CacheEntry {
  data: HourlyForecast[];
  fetchedAt: number;
}

const cache = new Map<string, CacheEntry>();

// ── Fetch ──

function buildUrl(lon: number, lat: number): string {
  const count = ATMO_VARIABLES.split(',').length;
  const models = Array(count).fill('WRF').join(',');
  const grids = Array(count).fill('1km').join(',');
  return `${BASE_URL}/getNumericForecastInfo?coords=${lon},${lat}&variables=${ATMO_VARIABLES}&models=${models}&grids=${grids}&lang=es&format=application/json&API_KEY=${METEOSIX_KEY}`;
}

/** WRF 1 km at one point, uncached (wrfPointArchive.ts archives it at the buoys and spots). */
export async function fetchWrfForecast(lat: number, lon: number): Promise<HourlyForecast[]> {
  if (!METEOSIX_KEY) {
    log.warn('MeteoSIX: METEOSIX_API_KEY not set — skipping WRF fetch');
    return [];
  }

  const url = buildUrl(lon, lat);
  const res = await fetch(url, { headers: { 'User-Agent': SERVER_USER_AGENT }, signal: AbortSignal.timeout(30_000) });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`MeteoSIX WRF ${res.status}: ${text.slice(0, 200)}`);
  }

  const data: MeteoSIXResponse = await res.json();
  if (!data.features || data.features.length === 0) {
    throw new Error('MeteoSIX: no features in response');
  }

  const timeMap = parseFeatureToTimeMap(data.features[0]);
  const result: HourlyForecast[] = [];

  for (const timeStr of [...timeMap.keys()].sort()) {
    const rec = timeMap.get(timeStr)!;
    const time = new Date(fixTimeOffset(timeStr));
    if (isNaN(time.getTime())) continue;

    const skyState = rec['sky_state'] ?? null;

    result.push({
      time,
      temperature: parseNum(rec['temperature']),
      humidity: parseNum(rec['relative_humidity']),
      windSpeed: kmhToMs(parseNum(rec['wind_speed'])),
      windDirection: parseNum(rec['wind_direction']),
      windGusts: null, // WRF doesn't provide gusts
      precipitation: parseNum(rec['precipitation_amount']),
      precipProbability: null,
      cloudCover: parseNum(rec['cloud_area_fraction']),
      pressure: parseNum(rec['air_pressure_at_sea_level']),
      solarRadiation: null,
      cape: null,
      liftedIndex: null,
      cin: null,
      boundaryLayerHeight: null,
      visibility: null,
      snowLevel: parseNum(rec['snow_level']),
      skyState: typeof skyState === 'string' ? skyState : null,
      // Sun at THIS point, not a vocabulary the provider does not use.
      isDay: isDaylight(time, [lon, lat]),
    });
  }

  return result;
}

// ── Public API ──

/**
 * Get WRF 1km forecast for a sector. Uses 60min cache.
 * Returns empty array if MeteoSIX key not configured or API fails.
 */
export async function getWrfForecast(sector: 'embalse' | 'rias'): Promise<HourlyForecast[]> {
  const now = Date.now();
  const cached = cache.get(sector);

  if (cached && (now - cached.fetchedAt) < CACHE_TTL_MS) {
    return cached.data;
  }

  const coords = SECTOR_COORDS.find(c => c.sector === sector);
  if (!coords) return [];

  try {
    const data = await fetchWrfForecast(coords.lat, coords.lon);
    if (data.length > 0) {
      cache.set(sector, { data, fetchedAt: now });
      log.info(`MeteoSIX WRF ${sector}: ${data.length} hours fetched`);
    }
    return data;
  } catch (err) {
    log.warn(`MeteoSIX WRF ${sector} failed: ${(err as Error).message}`);
    return cached?.data ?? [];
  }
}

/**
 * Check if MeteoSIX API key is configured.
 */
export function isMeteoSixConfigured(): boolean {
  return METEOSIX_KEY.length > 0;
}

// ── USWAN nearshore wave forecast ──

/**
 * Height only. The model has no `mean_wave_direction` (code 315), and one variable it does not have voids
 * the whole request: asking for it left this forecast empty from the day it was added.
 */
const MARINE_VARIABLES = 'significative_wave_height';
/** The model runs once a day. */
const USWAN_TTL_MS = 3 * 60 * 60_000;
/** After a failed read the last hours are still good for a while. */
const USWAN_KEEP_MS = 12 * 60 * 60_000;

export interface UswanHour {
  time: Date;
  /** Total significant wave height (m) at the point asked. */
  waveHeight: number | null;
}

function buildMarineUrl(lon: number, lat: number): string {
  const count = MARINE_VARIABLES.split(',').length;
  const models = Array(count).fill('USWAN').join(',');
  const grids = Array(count).fill('Galicia').join(',');
  return `${BASE_URL}/getNumericForecastInfo?coords=${lon},${lat}&variables=${MARINE_VARIABLES}&models=${models}&grids=${grids}&lang=es&format=application/json&API_KEY=${METEOSIX_KEY}`;
}

const marineWrfCache = new Map<string, { data: UswanHour[]; fetchedAt: number }>();

/**
 * USWAN nearshore wave height at a point in the water. Empty when the model gives nothing there; a refusal
 * is always logged, because it arrives as a 200.
 */
export async function getUswanForecast(spotId: string, lat: number, lon: number): Promise<UswanHour[]> {
  if (!METEOSIX_KEY) return [];

  const now = Date.now();
  const cached = marineWrfCache.get(spotId);
  if (cached && (now - cached.fetchedAt) < USWAN_TTL_MS) return cached.data;

  try {
    const res = await fetch(buildMarineUrl(lon, lat), { headers: { 'User-Agent': SERVER_USER_AGENT }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const result = parseUswanHours(await res.json());
    marineWrfCache.set(spotId, { data: result, fetchedAt: now });
    log.info(`USWAN ${spotId}: ${result.length} hours fetched`);
    return result;
  } catch (err) {
    log.warn(`USWAN ${spotId} failed: ${(err as Error).message}`);
    return cached && (now - cached.fetchedAt) < USWAN_KEEP_MS ? cached.data : [];
  }
}

/** The hours of an answer, or an error that says why there are none. */
export function parseUswanHours(data: MeteoSIXResponse): UswanHour[] {
  if (!data.features?.length) {
    throw new Error(data.exception ? `refused, code ${data.exception.code}: ${data.exception.message}` : 'no features in the answer');
  }
  const timeMap = parseFeatureToTimeMap(data.features[0]);
  const result: UswanHour[] = [];
  for (const timeStr of [...timeMap.keys()].sort()) {
    const time = new Date(fixTimeOffset(timeStr));
    if (isNaN(time.getTime())) continue;
    result.push({ time, waveHeight: parseNum(timeMap.get(timeStr)![MARINE_VARIABLES]) });
  }
  if (!result.some((h) => h.waveHeight != null)) throw new Error('no wave height in the answer');
  return result;
}
