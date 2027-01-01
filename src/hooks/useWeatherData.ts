import { useCallback, useEffect, useRef } from 'react';
import { useWeatherStore, type WeatherSource } from '../store/weatherStore';
import { dataTimeOf, sourceAnswers, sourceWentQuiet } from '../services/sourceNotice';
import { useSectorStore } from '../store/sectorStore';
import { useStations } from './useStations';
import { useAutoRefresh } from './useAutoRefresh';
import { fetchAllObservations, isAemetRateLimited, aemetCooldownRemaining } from '../api/aemetClient';
import { fetchAemetFromApi, GALICIA_VIS_IDS } from '../api/aemetFromApi';
import { fetchLatestForStations } from '../api/meteogaliciaClient';
import { fetchMeteoclimaticFeed } from '../api/meteoclimaticClient';
import { fetchLatestReadings, historyToNormalized } from '../api/historyClient';
import { fetchWUObservations, WU_DIRECT } from '../api/wundergroundClient';
import { fetchNetatmoObservations, NETATMO_DIRECT } from '../api/netatmoClient';
import { fetchSkyXReading } from '../api/skyxClient';
import { fetchIpmaData } from '../api/ipmaClient';
import { fetchRecentReadings } from '../api/recentReadingsClient';
import { normalizeAemetObservation, normalizeMeteoGaliciaObservation, normalizeMeteoclimaticObservation } from '../services/normalizer';
import type { NormalizedReading } from '../types/station';
import { REFRESH_INTERVAL_MS } from '../config/constants';
import { useToastStore } from '../store/toastStore';

export function useWeatherData() {
  const { stations, retry: retryDiscovery } = useStations();
  const activeSector = useSectorStore((s) => s.activeSector);
  const updateReadings = useWeatherStore((s) => s.updateReadings);
  const appendHistory = useWeatherStore((s) => s.appendHistory);
  const loadFromCache = useWeatherStore((s) => s.loadFromCache);
  const setLoading = useWeatherStore((s) => s.setLoading);
  const setError = useWeatherStore((s) => s.setError);
  const updateSourceStatus = useWeatherStore((s) => s.updateSourceStatus);
  const mergeVisibilityReadings = useWeatherStore((s) => s.mergeVisibilityReadings);
  const addToast = useToastStore((s) => s.addToast);
  const toastedSourceErrors = useRef(new Set<string>());
  const cacheLoadedForSector = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Load cached readings per sector (instant display while fresh data loads)
  useEffect(() => {
    if (cacheLoadedForSector.current !== activeSector.id) {
      cacheLoadedForSector.current = activeSector.id;
      loadFromCache(activeSector.id);
    }
  }, [activeSector.id, loadFromCache]);

  const fetchData = useCallback(async () => {
    if (stations.length === 0) return;

    // Abort any in-flight fetch from a previous sector/refresh
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    // Capture sector at fetch start — if it changes mid-flight, discard results
    const fetchSectorId = activeSector.id;

    setLoading(true);
    setError(null);

    // Helper: progressively hydrate readings as each source resolves
    const onSourceReadings = (sourceReadings: NormalizedReading[]) => {
      if (controller.signal.aborted || useSectorStore.getState().activeSector.id !== fetchSectorId) {
        return;
      }
      if (sourceReadings.length > 0) {
        updateReadings(sourceReadings);
      }
    };

    // A source answered: with how many readings, and how recent they are
    const answered = (source: WeatherSource, sourceReadings: NormalizedReading[]) =>
      updateSourceStatus(source, true, sourceReadings.length, undefined, dataTimeOf(sourceReadings));

    // Build fetch tasks for each source — run all in parallel
    const tasks: Promise<NormalizedReading[]>[] = [];

    // AEMET — skip silently during rate-limit cooldown
    const aemetStationIds = new Set(
      stations.filter((s) => s.source === 'aemet').map((s) => s.id)
    );
    if (aemetStationIds.size > 0) {
      // Our own API first (the server already stores AEMET, visibility included); AEMET's
      // file of all of Spain (~750 KB compressed per visitor and poll) only as fallback.
      const directAemet = () =>
        fetchAllObservations().then((aemetObs) => {
          const readings: NormalizedReading[] = [];
          // Regional visibility — Galician AEMET stations with `vis` sensor (airports +
          // coastal METAR). Captured regardless of sector — fog detection needs region-wide
          // coverage (e.g. Lavacolla fog informs Rías even though 70km outside sector).
          const visReadings: { stationId: string; name: string; lat: number; lon: number; visibility: number; timestamp: Date }[] = [];
          const latestVisByStation = new Map<string, typeof visReadings[0]>();
          for (const obs of aemetObs) {
            if (aemetStationIds.has(`aemet_${obs.idema}`)) {
              readings.push(normalizeAemetObservation(obs));
            }
            // Also capture regional visibility independent of sector
            if (GALICIA_VIS_IDS.has(obs.idema) && obs.vis != null && obs.vis >= 0 && obs.vis <= 50) {
              const entry = {
                stationId: `aemet_${obs.idema}`,
                name: obs.ubi ?? obs.idema,
                lat: obs.lat,
                lon: obs.lon,
                visibility: obs.vis,
                timestamp: new Date(obs.fint),
              };
              const existing = latestVisByStation.get(entry.stationId);
              if (!existing || entry.timestamp > existing.timestamp) {
                latestVisByStation.set(entry.stationId, entry);
              }
            }
          }
          for (const v of latestVisByStation.values()) visReadings.push(v);
          // Prefix-scoped merge: refreshes the aemet_ entries only, so the
          // METAR poll (metar_ prefix, its own cadence) is never wiped out.
          mergeVisibilityReadings(visReadings, 'aemet_');
          answered('aemet', readings);
          onSourceReadings(readings);
          return readings;
        }).catch((err) => {
          // AEMET step-2 5xx is a transient backend hiccup (their `datos` URL
          // is sometimes overloaded; our API passes it on as 502). Don't flood
          // F12 — next poll will recover. Real failures (rate-limit, schema
          // break, network) still log as error.
          const msg = String(err);
          const isTransient = /step 2 failed: 50[23]/.test(msg);
          if (isTransient) {
            console.debug('[WeatherData] AEMET 503 transient, will retry next poll');
          } else {
            console.error('[WeatherData] AEMET fetch error:', err);
          }
          updateSourceStatus('aemet', false, 0, msg);
          return [];
        });
      tasks.push(
        fetchAemetFromApi(aemetStationIds).then(({ readings, visibility }) => {
          // null = the stations' positions are not known yet: keep the visibility already on the map
          if (visibility) mergeVisibilityReadings(visibility, 'aemet_');
          answered('aemet', readings);
          onSourceReadings(readings);
          return readings;
        }).catch(() => {
          // The direct path keeps its own rate-limit cooldown; our API does not need it.
          if (isAemetRateLimited()) {
            console.debug(`[WeatherData] AEMET rate-limited, skipping (${aemetCooldownRemaining()}s remaining)`);
            return [];
          }
          return directAemet();
        })
      );
    } else {
      // Every sector has AEMET stations. None on the list means AEMET has given nothing for hours and the
      // list let them go: say it, instead of leaving the source as if nobody had asked.
      updateSourceStatus('aemet', false, 0, 'Ninguna estación con lectura reciente');
    }

    // MeteoGalicia — ingestor API first (TimescaleDB ~10ms), fallback to direct MeteoGalicia API
    const mgStations = stations.filter((s) => s.source === 'meteogalicia');
    if (mgStations.length > 0) {
      const mgSet = new Set(mgStations.map((s) => s.id));
      tasks.push(
        fetchLatestReadings(undefined, 'meteogalicia').then((rows) => {
          const readings = historyToNormalized(rows).filter((r) => mgSet.has(r.stationId));
          if (readings.length === 0) throw new Error('No MeteoGalicia data from ingestor');
          answered('meteogalicia', readings);
          onSourceReadings(readings);
          return readings;
        }).catch((ingestorErr) => {
          console.warn('[WeatherData] MeteoGalicia ingestor failed, trying direct:', (ingestorErr as Error).message);
          return fetchLatestForStations(mgStations.map((s) => parseInt(s.id.replace('mg_', ''), 10))).then((mgResults) => {
            const readings: NormalizedReading[] = [];
            for (const [stationId, values] of mgResults) {
              const reading = normalizeMeteoGaliciaObservation(stationId, values);
              if (reading) readings.push(reading);
            }
            answered('meteogalicia', readings);
            onSourceReadings(readings);
            return readings;
          });
        }).catch((err) => {
          console.error('[WeatherData] MeteoGalicia both sources failed:', err);
          updateSourceStatus('meteogalicia', false, 0, String(err));
          return [];
        })
      );
    } else {
      updateSourceStatus('meteogalicia', false, 0, 'Ninguna estación con lectura reciente');
    }

    // Meteoclimatic — ingestor API first, fallback to direct XML feed
    const mcStationIds = new Set(
      stations.filter((s) => s.source === 'meteoclimatic').map((s) => s.id)
    );
    if (mcStationIds.size > 0) {
      tasks.push(
        fetchLatestReadings(undefined, 'meteoclimatic').then((rows) => {
          const readings = historyToNormalized(rows).filter((r) => mcStationIds.has(r.stationId));
          if (readings.length === 0) throw new Error('No Meteoclimatic data from ingestor');
          answered('meteoclimatic', readings);
          onSourceReadings(readings);
          return readings;
        }).catch((ingestorErr) => {
          console.warn('[WeatherData] Meteoclimatic ingestor failed, trying direct:', (ingestorErr as Error).message);
          return fetchMeteoclimaticFeed(activeSector.meteoclimaticRegions).then((mcFeed) => {
            const readings: NormalizedReading[] = [];
            for (const raw of mcFeed) {
              if (mcStationIds.has(`mc_${raw.id}`)) {
                readings.push(normalizeMeteoclimaticObservation(raw));
              }
            }
            answered('meteoclimatic', readings);
            onSourceReadings(readings);
            return readings;
          });
        }).catch((err) => {
          console.error('[WeatherData] Meteoclimatic both sources failed:', err);
          updateSourceStatus('meteoclimatic', false, 0, String(err));
          return [];
        })
      );
    }

    // Weather Underground — ingestor API first, fallback to direct WU API
    const wuStationIds = stations.filter((s) => s.source === 'wunderground').map((s) => s.id);
    if (wuStationIds.length > 0) {
      const wuSet = new Set(wuStationIds);
      tasks.push(
        fetchLatestReadings(undefined, 'wunderground').then((rows) => {
          const readings = historyToNormalized(rows).filter((r) => wuSet.has(r.stationId));
          if (readings.length === 0) throw new Error('No WU data from ingestor');
          answered('wunderground', readings);
          onSourceReadings(readings);
          return readings;
        }).catch((ingestorErr) => {
          // Straight to WU only in development. In production the direct path asked nobody
          // (no key) and still reported WU as working with 0 readings; now it is marked down.
          if (!WU_DIRECT) throw ingestorErr;
          console.warn('[WeatherData] WU ingestor failed, trying direct:', (ingestorErr as Error).message);
          return fetchWUObservations(wuStationIds).then((readings) => {
            answered('wunderground', readings);
            onSourceReadings(readings);
            return readings;
          });
        }).catch((err) => {
          console.error('[WeatherData] WU both sources failed:', err);
          updateSourceStatus('wunderground', false, 0, String(err));
          return [];
        })
      );
    } else {
      // Both sectors always had dozens of WU stations: none with a recent reading means WU is
      // silent (21-oct-2026, the shared key throttled). Say it, instead of «Esperando...» forever.
      updateSourceStatus('wunderground', false, 0, 'Ninguna estación con lectura reciente');
    }

    // Netatmo — ingestor API first, fallback to direct Netatmo API
    const netatmoStationIds = new Set(
      stations.filter((s) => s.source === 'netatmo').map((s) => s.id)
    );
    if (netatmoStationIds.size > 0) {
      tasks.push(
        fetchLatestReadings(undefined, 'netatmo').then((rows) => {
          const readings = historyToNormalized(rows).filter((r) => netatmoStationIds.has(r.stationId));
          if (readings.length === 0) throw new Error('No Netatmo data from ingestor');
          answered('netatmo', readings);
          onSourceReadings(readings);
          return readings;
        }).catch((ingestorErr) => {
          // Straight to Netatmo only in development: in production that is a token and an
          // uncacheable POST per visitor, every cycle, exactly when our service is struggling.
          if (!NETATMO_DIRECT) throw ingestorErr;
          console.warn('[WeatherData] Netatmo ingestor failed, trying direct:', (ingestorErr as Error).message);
          return fetchNetatmoObservations({ center: activeSector.center, radiusKm: activeSector.radiusKm }).then(({ readings }) => {
            const filtered = readings.filter((r) => netatmoStationIds.has(r.stationId));
            answered('netatmo', filtered);
            onSourceReadings(filtered);
            return filtered;
          });
        }).catch((err) => {
          console.error('[WeatherData] Netatmo both sources failed:', err);
          updateSourceStatus('netatmo', false, 0, String(err));
          return [];
        })
      );
    }

    // SkyX personal station — our API first (the server asks SkyX every 10 min and stores it);
    // SkyX through our proxy only when our API cannot be reached.
    const skyxStations = stations.filter((s) => s.source === 'skyx');
    if (skyxStations.length > 0) {
      const skyxSet = new Set(skyxStations.map((s) => s.id));
      tasks.push(
        fetchLatestReadings(undefined, 'skyx').then(
          (rows) => historyToNormalized(rows).filter((r) => skyxSet.has(r.stationId)),
          (ingestorErr) => {
            console.warn('[WeatherData] SkyX ingestor failed, trying direct:', (ingestorErr as Error).message);
            return fetchSkyXReading().then((reading) => (reading ? [reading] : []));
          },
        ).then((readings) => {
          answered('skyx', readings);
          onSourceReadings(readings);
          return readings;
        }).catch((err) => {
          console.error('[WeatherData] SkyX fetch error:', err);
          updateSourceStatus('skyx', false, 0, String(err));
          return [];
        })
      );
    }

    // IPMA (Portugal) — our API first. IPMA's GeoJSON of all of Portugal only when our API
    // cannot be reached: an answer without IPMA rows for these stations is the same answer
    // IPMA would give (the server already asked), so it no longer sends every visitor there.
    const ipmaStations = stations.filter((s) => s.source === 'ipma');
    if (ipmaStations.length > 0) {
      const ipmaSet = new Set(ipmaStations.map((s) => s.id));
      tasks.push(
        fetchLatestReadings(undefined, 'ipma').then(
          (rows) => historyToNormalized(rows).filter((r) => ipmaSet.has(r.stationId)),
          (ingestorErr) => {
            console.warn('[WeatherData] IPMA ingestor failed, trying direct:', (ingestorErr as Error).message);
            return fetchIpmaData().then(({ readings }) => readings.filter((r) => ipmaSet.has(r.stationId)));
          },
        ).then((readings) => {
          answered('ipma', readings);
          onSourceReadings(readings);
          return readings;
        }).catch((err) => {
          console.error('[WeatherData] IPMA both sources failed:', err);
          updateSourceStatus('ipma', false, 0, String(err));
          return [];
        })
      );
    }

    try {
      const results = await Promise.all(tasks);

      // Sector guard: if user switched sector while fetching, discard stale results
      if (controller.signal.aborted || useSectorStore.getState().activeSector.id !== fetchSectorId) {
        console.debug(`[WeatherData] Sector changed during fetch (${fetchSectorId}→${useSectorStore.getState().activeSector.id}), discarding`);
        return;
      }

      const allReadings = results.flat();

      if (allReadings.length > 0) {
        updateReadings(allReadings);
      }

      // A notice when a source stops giving readings with the app open (once per source). One that was
      // already silent when the app opened gets none: see services/sourceNotice.ts.
      const sourceNames: Record<WeatherSource, string> = { aemet: 'AEMET', meteogalicia: 'MeteoGalicia', meteoclimatic: 'Meteoclimatic', wunderground: 'Weather Underground', netatmo: 'Netatmo', skyx: 'SkyX', ipma: 'IPMA' };
      for (const [src, name] of Object.entries(sourceNames) as [WeatherSource, string][]) {
        const status = useWeatherStore.getState().sourceFreshness.get(src);
        if (sourceAnswers(status)) {
          toastedSourceErrors.current.delete(src);
        } else if (sourceWentQuiet(status) && !toastedSourceErrors.current.has(src)) {
          toastedSourceErrors.current.add(src);
          addToast(`${name} ha dejado de dar datos`, 'warning');
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error obteniendo datos';
      setError(message);
      addToast('Error general obteniendo datos', 'error');
    } finally {
      setLoading(false);
    }
  }, [stations, activeSector, updateReadings, setLoading, setError, updateSourceStatus]);

  const { lastRefresh, isPolling, forceRefresh } = useAutoRefresh(fetchData, REFRESH_INTERVAL_MS);

  // Load the last 3 h the stations MEASURED (our own table) on first load. Before v2.191.0 this
  // was 24 h of Open-Meteo model values under each station's id (~25 requests per visitor), which
  // sparklines, charts and trend detectors then read as measurements.
  // Uses appendHistory — never overwrites currentReadings (real-time station data)
  const hasLoadedHistoryRef = useRef(false);
  const loadHistory = useCallback(async () => {
    if (stations.length === 0) return;
    try {
      const historyReadings = await fetchRecentReadings(stations.map((s) => s.id));
      if (historyReadings.length > 0) {
        appendHistory(historyReadings);
      }
    } catch (err) {
      console.error('[WeatherData] recent history load error:', err);
    }
  }, [stations, appendHistory]);

  // Track sector changes explicitly — resets fetch state and immediately polls new sector
  const lastSectorIdRef = useRef(activeSector.id);
  const hasFetchedRef = useRef(false);
  const initialRefreshDone = useRef(false);

  useEffect(() => {
    if (lastSectorIdRef.current !== activeSector.id) {
      lastSectorIdRef.current = activeSector.id;
      hasFetchedRef.current = false;
      hasLoadedHistoryRef.current = false;
      initialRefreshDone.current = false;
      abortRef.current?.abort();

      // If stations are already available (e.g. from cached stations), refresh immediately
      if (useWeatherStore.getState().stations.length > 0) {
        hasFetchedRef.current = true;
        forceRefresh();
      }
    }
  }, [activeSector.id, forceRefresh]);

  // Reset fetch flags when stations become empty
  useEffect(() => {
    if (stations.length === 0) {
      hasFetchedRef.current = false;
      hasLoadedHistoryRef.current = false;
      initialRefreshDone.current = false;
      // Abort any in-flight fetch from the previous sector
      abortRef.current?.abort();
    }
  }, [stations.length]);

  // Trigger fetch when stations first become available
  // (useAutoRefresh fires before stations are loaded, so we need this)
  useEffect(() => {
    if (stations.length > 0 && !hasFetchedRef.current) {
      hasFetchedRef.current = true;
      forceRefresh();
      // Defer 24h history load — let forecast/thermal requests process first
      if (!hasLoadedHistoryRef.current) {
        hasLoadedHistoryRef.current = true;
        setTimeout(() => loadHistory(), 8_000);
      }
    }
  }, [stations.length, forceRefresh, loadHistory]);

  // ── Auto-refresh 15s after initial discovery — catches late arrivals ──
  useEffect(() => {
    if (stations.length === 0) {
      initialRefreshDone.current = false; // Reset on sector switch
      return;
    }
    if (initialRefreshDone.current) return;
    const timer = setTimeout(() => {
      initialRefreshDone.current = true;
      console.log('[WeatherData] Auto-refresh 15s — catching late arrivals');
      forceRefresh();
    }, 15_000);
    return () => clearTimeout(timer);
  }, [stations.length > 0, forceRefresh]); // eslint-disable-line react-hooks/exhaustive-deps

  return { stations, lastRefresh, isPolling, forceRefresh, retryDiscovery };
}
