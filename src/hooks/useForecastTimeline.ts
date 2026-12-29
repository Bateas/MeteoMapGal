import { useCallback, useEffect, useRef } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { HourlyForecast, ForecastState } from '../types/forecast';
import { MAP_CENTER } from '../config/constants';
import { useVisibilityPolling } from './useVisibilityPolling';
import { useSectorStore } from '../store/sectorStore';
import { isBetaSector } from '../config/sectors';
import { openMeteoFetch } from '../api/openMeteoQueue';
import { fetchMeteoSixForecast } from '../api/meteoSixClient';

/** Sector-specific forecast coordinates */
const SECTOR_COORDS: Record<string, [number, number]> = {
  embalse: [MAP_CENTER[1], MAP_CENTER[0]],  // 42.29, -8.1
  rias: [42.307, -8.619],                    // Cesantes center (inner ría)
};

/** Refresh forecast every 30 minutes */
const POLL_INTERVAL_MS = 30 * 60 * 1000;

/** Hours of forecast to fetch */
const FORECAST_HOURS = 48;
/** Hours of past data to include (for comparison) */
const PAST_HOURS = 6;

// ---------------------------------------------------------------------------
// Open-Meteo response shape (forecast-specific)
// ---------------------------------------------------------------------------

interface OMForecastResponse {
  hourly: {
    time: string[];
    temperature_2m: (number | null)[];
    relative_humidity_2m: (number | null)[];
    wind_speed_10m: (number | null)[];
    wind_direction_10m: (number | null)[];
    wind_gusts_10m: (number | null)[];
    precipitation: (number | null)[];
    precipitation_probability: (number | null)[];
    cloud_cover: (number | null)[];
    surface_pressure: (number | null)[];
    shortwave_radiation: (number | null)[];
    cape: (number | null)[];
    lifted_index: (number | null)[];
    convective_inhibition: (number | null)[];
    boundary_layer_height: (number | null)[];
    is_day: (number | null)[];
    visibility: (number | null)[];
    temperature_500hPa?: (number | null)[];
  };
}

// ---------------------------------------------------------------------------
// Zustand store
// ---------------------------------------------------------------------------

interface ForecastStore extends ForecastState {
  /** Background Open-Meteo data for CAPE/CIN/LI/gusts/visibility — always fetched regardless of active model */
  convectionData: HourlyForecast[];
  setHourly: (data: HourlyForecast[]) => void;
  setConvectionData: (data: HourlyForecast[]) => void;
  setLoading: (v: boolean) => void;
  setError: (e: string | null) => void;
  setFetchedAt: (d: Date) => void;
}

export const useForecastStore = create<ForecastStore>((set) => ({
  hourly: [],
  convectionData: [],
  fetchedAt: null,
  isLoading: false,
  error: null,

  setHourly: (hourly) => set({ hourly }),
  setConvectionData: (convectionData) => set({ convectionData }),
  setLoading: (isLoading) => set({ isLoading }),
  setError: (error) => set({ error }),
  setFetchedAt: (fetchedAt) => set({ fetchedAt }),
}));

// ---------------------------------------------------------------------------
// Fetch function
// ---------------------------------------------------------------------------

/** Try our own API first (ingestor cache), fallback to Open-Meteo direct */
async function fetchFromOwnAPI(sectorId: string): Promise<HourlyForecast[] | null> {
  try {
    const sector = sectorId === 'embalse' ? 'embalse' : 'rias';
    const res = await fetch(`/api/v1/forecast?sector=${sector}`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;

    const data = await res.json() as {
      hourly: Array<{
        time: string; temperature: number | null; humidity: number | null;
        windSpeed: number | null; windDirection: number | null; windGusts: number | null;
        cloudCover: number | null; precipitation: number | null; precipProbability: number | null;
        pressure: number | null; solarRadiation: number | null; cape: number | null;
        liftedIndex?: number | null; cin?: number | null;
        boundaryLayerHeight: number | null; visibility: number | null;
        snowLevel?: number | null; skyState?: string | null;
        temperature500hPa?: number | null;
        isDay: boolean;
      }>;
    };

    if (!data.hourly || data.hourly.length === 0) return null;

    return data.hourly.map(h => ({
      time: new Date(h.time),
      temperature: h.temperature,
      humidity: h.humidity,
      windSpeed: h.windSpeed,
      windDirection: h.windDirection,
      windGusts: h.windGusts,
      precipitation: h.precipitation,
      precipProbability: h.precipProbability,
      cloudCover: h.cloudCover,
      pressure: h.pressure ?? null,
      solarRadiation: h.solarRadiation ?? null,
      cape: h.cape ?? null,
      liftedIndex: h.liftedIndex ?? null,
      cin: h.cin ?? null,
      boundaryLayerHeight: h.boundaryLayerHeight ?? null,
      visibility: h.visibility ?? null,
      snowLevel: h.snowLevel ?? null,
      skyState: h.skyState ?? null,
      temperature500hPa: h.temperature500hPa ?? null,
      isDay: h.isDay ?? false,
    }));
  } catch {
    return null; // API not available (dev mode, network issue)
  }
}

/** Fetch directly from Open-Meteo (used for specific models or as fallback) */
async function fetchFromOpenMeteo(lat: number, lon: number): Promise<HourlyForecast[]> {
  const params = [
    'temperature_2m', 'relative_humidity_2m',
    'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m',
    'precipitation', 'precipitation_probability',
    'cloud_cover', 'surface_pressure',
    'shortwave_radiation', 'cape', 'lifted_index', 'convective_inhibition',
    'boundary_layer_height', 'is_day', 'visibility',
    // Cold-tops indicator → enables full hail-risk classification
    'temperature_500hPa',
  ].join(',');

  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${lat}&longitude=${lon}` +
    `&hourly=${params}` +
    `&past_hours=${PAST_HOURS}` +
    `&forecast_hours=${FORECAST_HOURS}` +
    `&wind_speed_unit=ms` +
    `&timezone=Europe%2FMadrid`;

  const res = await openMeteoFetch(url, undefined, 15_000);
  if (!res.ok) throw new Error(`Open-Meteo forecast: ${res.status}`);

  const data: OMForecastResponse = await res.json();
  const h = data.hourly;
  const result: HourlyForecast[] = [];

  for (let i = 0; i < h.time.length; i++) {
    result.push({
      time: new Date(h.time[i]),
      temperature: h.temperature_2m[i],
      humidity: h.relative_humidity_2m[i],
      windSpeed: h.wind_speed_10m[i],
      windDirection: h.wind_direction_10m[i],
      windGusts: h.wind_gusts_10m[i],
      precipitation: h.precipitation[i],
      precipProbability: h.precipitation_probability[i],
      cloudCover: h.cloud_cover[i],
      pressure: h.surface_pressure[i],
      solarRadiation: h.shortwave_radiation[i],
      cape: h.cape[i],
      liftedIndex: h.lifted_index?.[i] ?? null,
      cin: h.convective_inhibition?.[i] ?? null,
      boundaryLayerHeight: h.boundary_layer_height[i],
      visibility: h.visibility[i],
      snowLevel: null,
      skyState: null,
      temperature500hPa: h.temperature_500hPa?.[i] ?? null,
      isDay: h.is_day[i] === 1,
    });
  }

  return result;
}

/** True when our API's forecast is the WRF (MeteoGalicia's sky state on most hours). */
export function isWrfAnswer(h: HourlyForecast[] | null): h is HourlyForecast[] {
  if (!h || h.length === 0) return false;
  const withSky = h.filter((x) => x.skyState != null).length;
  return withSky >= h.length * 0.5;
}

// ---------------------------------------------------------------------------
// Hook: auto-polls forecast data
// ---------------------------------------------------------------------------

export function useForecastTimeline() {
  const { setHourly, setConvectionData, setLoading, setError, setFetchedAt } = useForecastStore(
    useShallow((s) => ({
      setHourly: s.setHourly,
      setConvectionData: s.setConvectionData,
      setLoading: s.setLoading,
      setError: s.setError,
      setFetchedAt: s.setFetchedAt,
    })),
  );

  // Fetch forecast for both sectors using sector-specific coordinates
  const sectorId = useSectorStore((s) => s.activeSector.id);
  const coords = SECTOR_COORDS[sectorId] ?? SECTOR_COORDS.embalse;

  // Track the current sector so an in-flight fetch from a previous sector
  // can detect that the user has switched and drop its stale result before
  // overwriting fresh state (race-condition audit — useVisibilityPolling does
  // not abort in-flight fetches when its callback ref updates, so a slow
  // Embalse fetch could still land after the Rías one started).
  const sectorIdRef = useRef(sectorId);
  useEffect(() => { sectorIdRef.current = sectorId; }, [sectorId]);

  const poll = useCallback(async () => {
    const fetchSectorId = sectorId;
    // A zone in beta has no forecast of its own yet. The answer for an unknown zone used to be the
    // forecast of the Rías, and it fed the ticker, the alerts and the storm predictor.
    if (isBetaSector(sectorId)) {
      setHourly([]);
      setConvectionData([]);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const own: HourlyForecast[] | null = await fetchFromOwnAPI(sectorId);
      const serverAnswer = own; // the check below narrows `own` to null in its other branch
      if (sectorIdRef.current !== fetchSectorId) return; // sector changed mid-fetch — drop stale
      // MeteoSIX WRF: our server already downloads this same run for these coordinates (hourly,
      // meteoSixFetcher.ts). Asking MeteoGalicia from every browser repeated it up to 480 times a day per
      // URL; they asked for prudent use. Only the WRF carries the sky state, so an answer without it means
      // the server fell back to Open-Meteo: then, and only then, ask MeteoSIX directly.
      const data = isWrfAnswer(own)
        ? own
        : await fetchMeteoSixForecast(coords[0], coords[1]).catch((err) => {
            if (serverAnswer && serverAnswer.length > 0) return serverAnswer; // better the server's fallback than no forecast
            throw err;
          });
      if (sectorIdRef.current !== fetchSectorId) return;
      setHourly(data);
      setError(null);
      setFetchedAt(new Date());

      // CAPE/CIN/LI, gusts and visibility for the storm predictor and the alerts: our answer carries them
      // merged, whichever model it comes from. This used to ask for the same URL a second time.
      if (serverAnswer && serverAnswer.length > 0) {
        setConvectionData(serverAnswer);
      } else {
        fetchFromOpenMeteo(coords[0], coords[1])
          .then((bg) => {
            if (sectorIdRef.current !== fetchSectorId) return;
            setConvectionData(bg);
          })
          .catch(() => { /* silent — convection data is supplementary */ });
      }
    } catch (err) {
      if (sectorIdRef.current !== fetchSectorId) return; // dropped: stale sector
      const msg = err instanceof Error ? err.message : 'Error cargando previsión';
      setError(msg);
      console.error('[Forecast] Error:', err);
    } finally {
      if (sectorIdRef.current === fetchSectorId) setLoading(false);
    }
  }, [sectorId, coords, setHourly, setConvectionData, setLoading, setError, setFetchedAt]);

  // Visibility-aware polling — pauses when tab is hidden
  useVisibilityPolling(poll, POLL_INTERVAL_MS, true, 5_000); // Stagger: 5s after page load

  // Force immediate re-fetch when the sector changes (callback ref updates alone wait for the next interval
  // tick, which can be up to 5 min away — meanwhile the user sees stale forecast for the new sector).
  const prevSectorRef = useRef(sectorId);
  useEffect(() => {
    if (prevSectorRef.current !== sectorId) {
      prevSectorRef.current = sectorId;
      setHourly([]); // Clear stale data to show loading state
      // And the convection of the old sector: Condiciones reads it when the hours are empty, so the storm
      // risk of the Rías could be said in the Interior until the answer came, or for good if it failed.
      setConvectionData([]);
      poll();
    }
  }, [sectorId, poll, setHourly, setConvectionData]);
}
