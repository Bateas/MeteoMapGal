/**
 * Open-Meteo forecast fetcher for the ingestor.
 *
 * Fetches hourly forecast for both sectors (Embalse + Rías).
 * Caches for 30 minutes to avoid rate limits.
 * Returns HourlyForecast[] compatible with thermalForecastDetector.
 */

import { log } from './logger.js';
import { getWrfForecast, getUswanForecast, isMeteoSixConfigured } from './meteoSixFetcher.js';
import {
  isOpen as isOpenMeteoBreakerOpen,
  reportRateLimit as reportOpenMeteoRateLimit,
  reportSuccess as reportOpenMeteoSuccess,
  OpenMeteoBreakerError,
} from './openMeteoBreaker.js';
import { singleFlight } from './singleFlight.js';
import { archiveForecast } from './forecastArchive.js';
import type { HourlyForecast } from '../src/types/forecast.js';

export type { HourlyForecast };

// ── Config ──────────────────────────────────────────

const FORECAST_COORDS = [
  { sector: 'embalse', lat: 42.29, lon: -8.1 },
  { sector: 'rias', lat: 42.307, lon: -8.619 },
] as const;

// Bumped 30min → 60min to halve the forecast share of the Open-Meteo
// daily quota. The underlying WRF/ICON/GFS models refresh every 6 h, so 60min
// of cache age is well within model freshness. Forecast panels are predictive
// (not reactive) — user looking at "wind tomorrow" doesn't notice 30 vs 60 min.
const CACHE_TTL_MS = 60 * 60_000;
const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';
const HOUR_MS = 3_600_000;
/** An expired copy younger than this is served at once while the refresh runs behind it. */
const STALE_SERVE_MS = 3 * HOUR_MS;

/**
 * A sector forecast is reused only while it is younger than the TTL AND was fetched in the
 * current clock hour. The archive files each refresh under the hour it was issued, and with
 * the TTL alone the refresh drifted: calls every 30-35 min put refreshes 60-70 min apart, so
 * every few hours one hour got none (21 and 02 UTC on 24-25 Sep, both sectors). Refreshing on
 * the first call of each hour keeps the same one refresh per hour and sector.
 */
export function isForecastFresh(fetchedAt: number, now = Date.now()): boolean {
  return now - fetchedAt < CACHE_TTL_MS && Math.floor(now / HOUR_MS) === Math.floor(fetchedAt / HOUR_MS);
}

// ── Cache ───────────────────────────────────────────

interface CacheEntry {
  data: HourlyForecast[];
  fetchedAt: number;
}

const cache = new Map<string, CacheEntry>();

// ── Fetch ───────────────────────────────────────────

async function fetchForecast(lat: number, lon: number): Promise<HourlyForecast[]> {
  if (isOpenMeteoBreakerOpen()) {
    throw new OpenMeteoBreakerError('forecast: paused');
  }
  const params = new URLSearchParams({
    latitude: lat.toString(),
    longitude: lon.toString(),
    hourly: [
      'temperature_2m', 'relative_humidity_2m',
      'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m',
      'precipitation', 'precipitation_probability',
      'cloud_cover', 'surface_pressure',
      'shortwave_radiation', 'cape', 'lifted_index', 'convective_inhibition',
      'boundary_layer_height', 'is_day', 'visibility', 'cloud_cover_low',
      // Cold-tops indicator for hail risk
      'temperature_500hPa',
    ].join(','),
    past_hours: '6',
    forecast_hours: '48',
    wind_speed_unit: 'ms',
    timezone: 'Europe/Madrid',
  });

  const res = await fetch(`${OPEN_METEO_URL}?${params}`, {
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    if (res.status === 429) reportOpenMeteoRateLimit('forecast');
    throw new Error(`Open-Meteo ${res.status}: ${res.statusText}`);
  }
  reportOpenMeteoSuccess();

  const json = await res.json() as {
    hourly: {
      time: string[];
      temperature_2m: (number | null)[];
      relative_humidity_2m: (number | null)[];
      wind_speed_10m: (number | null)[];
      wind_direction_10m: (number | null)[];
      wind_gusts_10m: (number | null)[];
      cloud_cover: (number | null)[];
      precipitation: (number | null)[];
      precipitation_probability: (number | null)[];
      surface_pressure: (number | null)[];
      shortwave_radiation: (number | null)[];
      cape: (number | null)[];
      lifted_index?: (number | null)[];
      convective_inhibition?: (number | null)[];
      boundary_layer_height: (number | null)[];
      is_day: (number | null)[];
      visibility: (number | null)[];
      cloud_cover_low?: (number | null)[];
      temperature_500hPa?: (number | null)[];
    };
  };

  const h = json.hourly;
  if (!h || !h.time) return [];

  return h.time.map((t, i) => ({
    time: new Date(t),
    temperature: h.temperature_2m?.[i] ?? null,
    humidity: h.relative_humidity_2m?.[i] ?? null,
    windSpeed: h.wind_speed_10m?.[i] ?? null, // already m/s with wind_speed_unit=ms
    windDirection: h.wind_direction_10m?.[i] ?? null,
    windGusts: h.wind_gusts_10m?.[i] ?? null, // already m/s
    cloudCover: h.cloud_cover?.[i] ?? null,
    precipitation: h.precipitation?.[i] ?? null,
    precipProbability: h.precipitation_probability?.[i] ?? null,
    pressure: h.surface_pressure?.[i] ?? null,
    solarRadiation: h.shortwave_radiation?.[i] ?? null,
    cape: h.cape?.[i] ?? null,
    cin: h.convective_inhibition?.[i] ?? null,
    liftedIndex: h.lifted_index?.[i] ?? null,
    boundaryLayerHeight: h.boundary_layer_height?.[i] ?? null,
    visibility: h.visibility?.[i] ?? null,
    cloudLow: h.cloud_cover_low?.[i] ?? null,
    snowLevel: null,
    skyState: null,
    temperature500hPa: h.temperature_500hPa?.[i] ?? null,
    isDay: h.is_day?.[i] === 1,
  }));
}

// ── Public API ──────────────────────────────────────

/**
 * Get forecast for a sector. Tries MeteoSIX WRF 1km first (more accurate
 * for Galicia), falls back to Open-Meteo. Merges CAPE/CIN/visibility/solar
 * from Open-Meteo into WRF data (WRF doesn't provide these).
 */
export async function getForecast(sector: 'embalse' | 'rias'): Promise<HourlyForecast[]> {
  const cached = cache.get(sector);
  if (cached && isForecastFresh(cached.fetchedAt)) {
    return cached.data;
  }

  // The API serves this to visitors. Once an hour the copy expires, and every
  // visitor arriving while the refresh is in flight used to start one of their
  // own: two provider calls each, one against Open-Meteo's daily quota. Now
  // they all share the same one. Deadline above the worst case of the two
  // calls in a row (30 s + 10 s); past it, the last good copy.
  const refresh = singleFlight(`forecast:${sector}`, () => refreshForecast(sector), 45_000);
  // With a recent copy in hand nobody waits for it: on 6-oct about one request in ten
  // landed on the expiry and waited 2-3.4 s for the two provider calls.
  if (cached && cached.data.length > 0 && Date.now() - cached.fetchedAt < STALE_SERVE_MS) {
    refresh.catch((err) => log.warn(`Forecast ${sector}: background refresh failed: ${(err as Error).message}`));
    return cached.data;
  }
  try {
    const { value } = await refresh;
    return value;
  } catch (err) {
    log.warn(`Forecast ${sector}: refresh abandoned: ${(err as Error).message}`);
    return cached?.data ?? [];
  }
}

async function refreshForecast(sector: 'embalse' | 'rias'): Promise<HourlyForecast[]> {
  const now = Date.now();
  const cached = cache.get(sector);

  const coords = FORECAST_COORDS.find(c => c.sector === sector);
  if (!coords) return [];

  let data: HourlyForecast[] = [];
  let usedWrf = false;
  let convectionMerged = false;

  // Try MeteoSIX WRF 1km first (primary — 1km resolution, best for Galicia)
  if (isMeteoSixConfigured()) {
    try {
      data = await getWrfForecast(sector);
      usedWrf = data.length > 0;
    } catch (err) {
      log.warn(`WRF primary failed for ${sector}: ${(err as Error).message}`);
    }
  }

  // Always fetch Open-Meteo for CAPE/CIN/solar/visibility/gusts (WRF lacks these)
  try {
    const omData = await fetchForecast(coords.lat, coords.lon);

    if (data.length > 0 && omData.length > 0) {
      // Merge convection data from Open-Meteo into WRF forecast
      const omMap = new Map(omData.map(h => [h.time.getTime(), h]));
      for (const h of data) {
        const om = omMap.get(h.time.getTime());
        if (om) {
          h.cape = om.cape;
          h.cin = om.cin;
          h.liftedIndex = om.liftedIndex;
          h.solarRadiation = om.solarRadiation;
          h.visibility = om.visibility;
          h.cloudLow = om.cloudLow;
          h.windGusts = om.windGusts;
          h.boundaryLayerHeight = om.boundaryLayerHeight;
          h.precipProbability = om.precipProbability;
          h.temperature500hPa = om.temperature500hPa;
        }
      }
      convectionMerged = true;
      log.info(`Forecast ${sector}: WRF primary + Open-Meteo convection merged`);
    } else if (data.length === 0) {
      // WRF failed or not configured — use Open-Meteo as fallback
      data = omData;
      log.info(`Forecast ${sector}: Open-Meteo fallback, ${data.length} hours`);
    }
  } catch (err) {
    log.warn(`Open-Meteo fallback for ${sector} failed: ${(err as Error).message}`);
    // If both failed, return stale cache
    if (data.length === 0) return cached?.data ?? [];
  }

  if (data.length > 0) {
    cache.set(sector, { data, fetchedAt: now });
    // Keep this issue for training models that must warn hours ahead. Only a
    // FRESH forecast: the stale-cache returns above never reach this line.
    archiveForecast(sector, usedWrf ? (convectionMerged ? 'wrf+om' : 'wrf') : 'om', new Date(now), data);
  }

  return data;
}

/**
 * Get forecast for ALL sectors. Sequential to respect rate limits.
 */
export async function getAllForecasts(): Promise<Map<string, HourlyForecast[]>> {
  const result = new Map<string, HourlyForecast[]>();

  for (const { sector } of FORECAST_COORDS) {
    const data = await getForecast(sector);
    result.set(sector, data);
    // 1s delay between requests to be polite
    await new Promise(r => setTimeout(r, 1000));
  }

  return result;
}

// ── Marine Forecast (surf spots) ──────────────────────

const MARINE_URL = 'https://marine-api.open-meteo.com/v1/marine';

/**
 * Surf spot coordinates for marine forecast: a point in the water off each beach, where the nearshore
 * wave model has data (at the sand itself it has none). Every surf spot of the config needs one, or the
 * server answers it with no hours: forecastFetcher.surfCoords.test.ts names the one that is missing.
 */
export const SURF_COORDS = [
  { id: 'surf-patos',     lat: 42.1548, lon: -8.8243 },
  { id: 'surf-lanzada',   lat: 42.448,  lon: -8.876 },
  { id: 'surf-corrubedo', lat: 42.556,  lon: -9.033 },
  { id: 'surf-montalvo',  lat: 42.394,  lon: -8.853 }, // 400 m off the beach, checked to have data
] as const;

export interface MarineForecastHour {
  time: Date;
  waveHeight: number | null;
  wavePeriod: number | null;
  waveDirection: number | null;
  swellHeight: number | null;
  swellPeriod: number | null;
}

/** Which model the cached hours of a spot came from. */
export type MarineSource = 'uswan' | 'open-meteo';

const marineCache = new Map<string, { data: MarineForecastHour[]; fetchedAt: number; source: MarineSource }>();

/** The model behind what getMarineForecast last returned for this spot, null before the first answer. */
export function marineSourceOf(spotId: string): MarineSource | null {
  return marineCache.get(spotId)?.source ?? null;
}

async function fetchMarine(lat: number, lon: number): Promise<MarineForecastHour[]> {
  if (isOpenMeteoBreakerOpen()) {
    throw new OpenMeteoBreakerError('marine: paused');
  }
  const params = new URLSearchParams({
    latitude: lat.toString(),
    longitude: lon.toString(),
    hourly: 'wave_height,wave_period,wave_direction,swell_wave_height,swell_wave_period',
    forecast_hours: '48',
    timezone: 'Europe/Madrid',
  });

  const res = await fetch(`${MARINE_URL}?${params}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) {
    if (res.status === 429) reportOpenMeteoRateLimit('marine');
    throw new Error(`Marine API ${res.status}`);
  }
  reportOpenMeteoSuccess();

  const json = await res.json() as {
    hourly: {
      time: string[];
      wave_height: (number | null)[];
      wave_period: (number | null)[];
      wave_direction: (number | null)[];
      swell_wave_height: (number | null)[];
      swell_wave_period: (number | null)[];
    };
  };

  const h = json.hourly;
  if (!h?.time) return [];

  return h.time.map((t, i) => ({
    time: new Date(t),
    waveHeight: h.wave_height?.[i] ?? null,
    wavePeriod: h.wave_period?.[i] ?? null,
    waveDirection: h.wave_direction?.[i] ?? null,
    swellHeight: h.swell_wave_height?.[i] ?? null,
    swellPeriod: h.swell_wave_period?.[i] ?? null,
  }));
}

/**
 * Get marine forecast for a surf spot.
 * Tries USWAN (MeteoSIX) first → better nearshore resolution for Galicia.
 * Falls back to Open-Meteo Marine (global model, less accurate).
 * Uses 30min cache.
 */
export async function getMarineForecast(spotId: string): Promise<MarineForecastHour[]> {
  const cached = marineCache.get(spotId);
  if (cached && (Date.now() - cached.fetchedAt) < CACHE_TTL_MS) return cached.data;

  // Same as getForecast: one refresh per spot at a time. USWAN 15 s + the
  // Open-Meteo fallback 10 s.
  try {
    const { value } = await singleFlight(`marine:${spotId}`, () => refreshMarine(spotId), 30_000);
    return value;
  } catch (err) {
    log.warn(`Marine ${spotId}: refresh abandoned: ${(err as Error).message}`);
    return cached?.data ?? [];
  }
}

async function refreshMarine(spotId: string): Promise<MarineForecastHour[]> {
  const now = Date.now();
  const cached = marineCache.get(spotId);

  const coords = SURF_COORDS.find(c => c.id === spotId);
  if (!coords) return [];

  // Try USWAN first (nearshore, MeteoSIX)
  if (isMeteoSixConfigured()) {
    try {
      const uswan = await getUswanForecast(spotId, coords.lat, coords.lon);
      if (uswan.length > 0) {
        // Map USWAN to MarineForecastHour (missing swell separation)
        const data: MarineForecastHour[] = uswan.map(h => ({
          time: h.time,
          waveHeight: h.waveHeight,
          wavePeriod: h.wavePeriod,
          waveDirection: h.waveDirection,
          swellHeight: null, // USWAN doesn't separate swell
          swellPeriod: null,
        }));
        marineCache.set(spotId, { data, fetchedAt: now, source: 'uswan' });
        log.info(`Marine ${spotId}: USWAN primary, ${data.length} hours`);
        return data;
      }
    } catch (err) {
      log.warn(`USWAN ${spotId} failed, trying Open-Meteo: ${(err as Error).message}`);
    }
  }

  // Fallback: Open-Meteo Marine (global model)
  try {
    const data = await fetchMarine(coords.lat, coords.lon);
    marineCache.set(spotId, { data, fetchedAt: now, source: 'open-meteo' });
    log.info(`Marine ${spotId}: Open-Meteo fallback, ${data.length} hours`);
    return data;
  } catch (err) {
    log.warn(`Marine ${spotId} failed: ${(err as Error).message}`);
    return cached?.data ?? [];
  }
}

