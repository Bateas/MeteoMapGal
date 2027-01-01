import type { NormalizedStation } from '../types/station';
import { fetchStationInventory } from './aemetClient';
import { fetchListedAemetStations } from './aemetFromApi';
import { fetchStationList } from './meteogaliciaClient';
import { fetchMeteoclimaticFeed } from './meteoclimaticClient';
import { fetchWUNearbyStations, fetchWUStationsFromApi, WU_DIRECT } from './wundergroundClient';
import { fetchNetatmoStations, netatmoStationsInRadius, NETATMO_DIRECT } from './netatmoClient';
import { fetchListedStations } from './stationListClient';
import { normalizeAemetStation, normalizeMeteoGaliciaStation, normalizeMeteoclimaticStation } from '../services/normalizer';
import { isWithinRadius } from '../services/geoUtils';
import { METEOCLIMATIC_STATIONS } from '../types/meteoclimatic';
import { fetchSkyXData } from './skyxClient';
import { fetchIpmaNearby } from './ipmaClient';

export interface DiscoveryParams {
  center: [number, number];        // [lon, lat]
  radiusKm: number;
  meteoclimaticRegions: string[];
  /** Extra coverage points outside the main radius (stations within 8km included) */
  extraCoveragePoints?: { name: string; lon: number; lat: number }[];
  /** Sector ID — used to skip dedup for Embalse and apply Rías exclusion zones */
  sectorId?: string;
}

/** Check if a station falls within any extra coverage point (15km radius — matches ingestor) */
function isInExtraCoverage(
  lat: number,
  lon: number,
  extraPoints?: { name: string; lon: number; lat: number }[]
): boolean {
  if (!extraPoints?.length) return false;
  return extraPoints.some((p) => isWithinRadius(p.lat, p.lon, lat, lon, 15));
}

import { APP_VERSION } from '../config/version';

// In-memory cache for discovered stations per sector (60min TTL)
const SECTOR_STATIONS_CACHE = new Map<string, { stations: NormalizedStation[]; ts: number }>();
const DISCOVERY_CACHE_TTL_MS = 60 * 60 * 1000;
/** A run that came without AEMET or MeteoGalicia, which every sector has: asked again soon, not in an hour. */
const INCOMPLETE_CACHE_TTL_MS = 5 * 60 * 1000;
export const DISCOVERY_STORAGE_KEY_PREFIX = `meteo_discovered_stations_v${APP_VERSION}_`;

// Auto-purge discovery cache from older app versions
try {
  for (let i = sessionStorage.length - 1; i >= 0; i--) {
    const key = sessionStorage.key(i);
    if (key?.startsWith('meteo_discovered_stations_') && !key.startsWith(DISCOVERY_STORAGE_KEY_PREFIX)) {
      sessionStorage.removeItem(key);
    }
  }
} catch {
  // Ignore
}

/** Clear sector stations cache (both in-memory and sessionStorage) */
export function clearSectorStationsCache(sectorId?: string): void {
  if (sectorId) {
    SECTOR_STATIONS_CACHE.delete(sectorId);
    try {
      sessionStorage.removeItem(`${DISCOVERY_STORAGE_KEY_PREFIX}${sectorId}`);
    } catch {
      // Ignore
    }
  } else {
    SECTOR_STATIONS_CACHE.clear();
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key?.startsWith('meteo_discovered_stations_')) {
          sessionStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore
    }
  }
}

/** Retrieve cached discovered stations for a sector (in-memory or sessionStorage) */
export function getCachedSectorStations(sectorId: string): NormalizedStation[] | null {
  // 1. In-memory fast path
  const mem = SECTOR_STATIONS_CACHE.get(sectorId);
  if (mem && Date.now() - mem.ts < DISCOVERY_CACHE_TTL_MS) {
    return mem.stations;
  }
  // 2. SessionStorage fast path (survives tab navigation, zero latency)
  try {
    const raw = sessionStorage.getItem(`${DISCOVERY_STORAGE_KEY_PREFIX}${sectorId}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Date.now() - parsed.ts < DISCOVERY_CACHE_TTL_MS && Array.isArray(parsed.stations) && parsed.stations.length > 0) {
        SECTOR_STATIONS_CACHE.set(sectorId, { stations: parsed.stations, ts: parsed.ts });
        return parsed.stations;
      }
    }
  } catch {
    // Quota exceeded or private browsing — fallback gracefully
  }
  return null;
}

/**
 * One run of each at a time.
 *
 * On a cold load the page ran discovery three times at once: once for the
 * default sector, then twice more when the link or the saved sector switched
 * it (the sector effect and the mount effect both fire, and the first run's
 * cache is not written yet). Every run fetched everything again: the AEMET
 * inventory, the MeteoGalicia list and the IPMA feed three times each, every
 * Wunderground lookup twice — 11 MB for a modest laptop to parse at startup.
 * Now a run for a sector already in flight is joined, and the fetches that do
 * not depend on the sector are shared between sectors.
 */
const inFlight = new Map<string, Promise<unknown>>();

function shared<T>(key: string, work: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const p = work().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

/**
 * Discover all weather stations within the given sector params
 * from AEMET, MeteoGalicia, Meteoclimatic, Weather Underground, and Netatmo.
 * Non-blocking: returns available stations immediately without delaying user.
 */
export async function discoverStations(params: DiscoveryParams): Promise<NormalizedStation[]> {
  // Fast path: return in-memory or sessionStorage cached stations for this sector if fresh
  if (params.sectorId) {
    const cached = getCachedSectorStations(params.sectorId);
    if (cached && cached.length > 0) {
      console.debug(`[Discovery] Returning ${cached.length} cached stations for sector '${params.sectorId}'`);
      return cached;
    }
  }

  const key = `sector:${params.sectorId ?? `${params.center.join(',')}:${params.radiusKm}`}`;
  return shared(key, () => runDiscovery(params));
}

/**
 * Wunderground stations for a sector, from the list our own server keeps (one request, shared
 * by both sectors and at the edge). Straight from WU only in development, without our service:
 * the centre plus one lookup per extra coverage point, because WU's nearby search returns just
 * the ten closest stations to each point. Both come back unfiltered — the radius and coverage
 * checks below apply to either.
 */
async function discoverWU(params: DiscoveryParams): Promise<NormalizedStation[]> {
  const listed = await shared('wu-list', fetchWUStationsFromApi);
  if (listed) return listed;
  if (!WU_DIRECT) return [];
  const lookups = await Promise.allSettled([
    fetchWUNearbyStations(params.center, params.radiusKm),
    ...(params.extraCoveragePoints ?? []).map((p) => fetchWUNearbyStations([p.lon, p.lat], 10)),
  ]);
  return lookups.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
}

/**
 * Netatmo stations for a sector, from the list our server keeps: one request shared by both
 * sectors instead of a token and a POST per visitor that no cache can share. Straight from
 * Netatmo only when running without our service (development).
 */
async function discoverNetatmo(params: DiscoveryParams): Promise<NormalizedStation[]> {
  const listed = await shared('netatmo-list', () => fetchListedStations('netatmo'));
  const inRadius = netatmoStationsInRadius(listed, params.center, params.radiusKm);
  // The coverage points too, as for WU and AEMET: until v2.194.0 the Netatmo stations around
  // them (Corrubedo, A Guarda, Muros...) were scored by the server but never reached the map.
  if (inRadius) {
    const extra = (listed ?? []).filter((s) => !inRadius.includes(s) && isInExtraCoverage(s.lat, s.lon, params.extraCoveragePoints));
    return [...inRadius, ...extra];
  }
  if (!NETATMO_DIRECT) return [];
  return fetchNetatmoStations(params.center, params.radiusKm, false);
}

/**
 * AEMET stations from the list our server keeps (inventory and observation feed joined, so it
 * also has the stations the inventory lacks). AEMET's own inventory only when the list cannot
 * be read: until v2.191.3 every visitor asked AEMET for it through our proxy.
 */
async function discoverAemet(): Promise<NormalizedStation[]> {
  const listed = await fetchListedAemetStations();
  if (listed) return listed;
  return (await fetchStationInventory()).map(normalizeAemetStation);
}

/**
 * MeteoGalicia stations from the list our server keeps; MeteoGalicia's own only when ours cannot be read.
 * Until 3.0.90 every visitor asked MeteoGalicia for it: on 1-jan-2027 that list answered with an error page
 * and the map had none of its stations, with 152 of them reporting to our server.
 */
async function discoverMeteoGalicia(): Promise<NormalizedStation[]> {
  const listed = await fetchListedStations('meteogalicia');
  if (listed) return listed;
  return (await fetchStationList()).map(normalizeMeteoGaliciaStation);
}

/**
 * IPMA (Portuguese border) stations from the list our server keeps: one request shared by both
 * sectors instead of every visitor downloading IPMA's GeoJSON of all of Portugal to find the
 * same four stations. IPMA's feed only when the list cannot be read.
 */
async function discoverIpma(params: DiscoveryParams): Promise<NormalizedStation[]> {
  const listed = await shared('ipma-list', () => fetchListedStations('ipma'));
  if (listed) {
    const [centerLon, centerLat] = params.center;
    return listed.filter((s) =>
      isWithinRadius(centerLat, centerLon, s.lat, s.lon, params.radiusKm) ||
      isInExtraCoverage(s.lat, s.lon, params.extraCoveragePoints));
  }
  return (await fetchIpmaNearby(params.center, params.radiusKm, params.extraCoveragePoints)).stations;
}

/**
 * The SkyX station from the list our server keeps (it already asks SkyX every 10 min); SkyX
 * itself, through our proxy, only when the list cannot be read.
 */
async function discoverSkyX(params: DiscoveryParams): Promise<NormalizedStation | null> {
  const listed = await shared('skyx-list', () => fetchListedStations('skyx'));
  if (listed) {
    const [centerLon, centerLat] = params.center;
    return listed.find((s) => isWithinRadius(centerLat, centerLon, s.lat, s.lon, params.radiusKm)) ?? null;
  }
  return (await fetchSkyXData(params.center, params.radiusKm)).station;
}

async function runDiscovery(params: DiscoveryParams): Promise<NormalizedStation[]> {
  const [centerLon, centerLat] = params.center;
  const radiusKm = params.radiusKm;
  const extraPoints = params.extraCoveragePoints;

  const [aemetStations, mgStations, mcStations, wuStations, netatmoStations, ipmaResult] =
    await Promise.allSettled([
      shared('aemet-stations', discoverAemet),
      shared('mg-station-list', discoverMeteoGalicia),
      fetchMeteoclimaticFeed(params.meteoclimaticRegions),
      discoverWU(params),
      discoverNetatmo(params),
      discoverIpma(params),
    ]);

  const stations: NormalizedStation[] = [];

  // Process AEMET stations
  if (aemetStations.status === 'fulfilled') {
    for (const station of aemetStations.value) {
      if (isWithinRadius(centerLat, centerLon, station.lat, station.lon, radiusKm) ||
          isInExtraCoverage(station.lat, station.lon, extraPoints)) {
        stations.push(station);
      }
    }
    console.debug(`[Discovery] Found ${stations.length} AEMET stations in radius`);
  } else {
    // A 5xx from AEMET step-2 is transient (our API passes it on as 502) — next discovery cycle (1h) will recover
    const msg = String(aemetStations.reason);
    if (/step 2 failed: 50[23]/.test(msg)) {
      console.debug('[Discovery] AEMET 503 transient, will retry next cycle');
    } else {
      console.error('[Discovery] AEMET station fetch failed:', aemetStations.reason);
    }
  }

  // Process MeteoGalicia stations
  if (mgStations.status === 'fulfilled') {
    const mgCount = stations.length;
    for (const station of mgStations.value) {
      if (isWithinRadius(centerLat, centerLon, station.lat, station.lon, radiusKm) ||
          isInExtraCoverage(station.lat, station.lon, extraPoints)) {
        const isDuplicate = stations.some(
          (s) => s.source === 'aemet' &&
            Math.abs(s.lat - station.lat) < 0.005 &&
            Math.abs(s.lon - station.lon) < 0.005
        );
        if (!isDuplicate) {
          stations.push(station);
        }
      }
    }
    console.debug(`[Discovery] Found ${stations.length - mgCount} MeteoGalicia stations in radius`);
  } else {
    console.error('[Discovery] MeteoGalicia station fetch failed:', mgStations.reason);
  }

  // Process Meteoclimatic stations
  if (mcStations.status === 'fulfilled') {
    const mcCount = stations.length;
    const metaMap = new Map(METEOCLIMATIC_STATIONS.map((m) => [m.id, m]));

    for (const raw of mcStations.value) {
      const meta = metaMap.get(raw.id);
      if (!meta) continue;

      if (isWithinRadius(centerLat, centerLon, meta.lat, meta.lon, radiusKm) ||
          isInExtraCoverage(meta.lat, meta.lon, extraPoints)) {
        const isDuplicate = stations.some(
          (s) =>
            Math.abs(s.lat - meta.lat) < 0.005 &&
            Math.abs(s.lon - meta.lon) < 0.005
        );
        if (!isDuplicate) {
          stations.push(normalizeMeteoclimaticStation(raw, meta));
        }
      }
    }
    console.debug(`[Discovery] Found ${stations.length - mcCount} Meteoclimatic stations in radius`);
  } else {
    console.error('[Discovery] Meteoclimatic feed fetch failed:', mcStations.reason);
  }

  // Process Weather Underground PWS stations (center + extra coverage points)
  if (wuStations.status === 'fulfilled') {
    const wuCount = stations.length;
    let allWU = [...wuStations.value];

    // Intra-WU dedup: cluster WU stations within 500m, keep closest to center
    allWU = deduplicateWUByProximity(allWU, centerLat, centerLon);

    for (const station of allWU) {
      // Accept if within main radius OR within extra coverage
      const inRadius = isWithinRadius(centerLat, centerLon, station.lat, station.lon, radiusKm);
      const inExtra = isInExtraCoverage(station.lat, station.lon, extraPoints);
      if (!inRadius && !inExtra) continue;

      const isDuplicate = stations.some(
        (s) =>
          Math.abs(s.lat - station.lat) < 0.005 &&
          Math.abs(s.lon - station.lon) < 0.005
      );
      if (!isDuplicate) {
        stations.push(station);
      }
    }
    console.debug(`[Discovery] Found ${stations.length - wuCount} Weather Underground stations in radius`);
  } else {
    console.error('[Discovery] WU station fetch failed:', wuStations.reason);
  }

  // Process Netatmo stations
  if (netatmoStations.status === 'fulfilled') {
    let windCount = 0;
    let tempOnlyCount = 0;
    for (const station of netatmoStations.value) {
      const isDuplicate = stations.some(
        (s) =>
          !s.tempOnly &&
          Math.abs(s.lat - station.lat) < 0.005 &&
          Math.abs(s.lon - station.lon) < 0.005
      );
      if (!isDuplicate) {
        stations.push(station);
        if (station.tempOnly) tempOnlyCount++;
        else windCount++;
      }
    }
    console.debug(`[Discovery] Found ${windCount} Netatmo wind + ${tempOnlyCount} temp-only stations in radius`);
  } else {
    console.error('[Discovery] Netatmo station fetch failed:', netatmoStations.reason);
  }

  // Process IPMA stations (Portugal border)
  if (ipmaResult.status === 'fulfilled') {
    const ipmaCount = stations.length;
    for (const station of ipmaResult.value) {
      const isDuplicate = stations.some(
        (s) =>
          Math.abs(s.lat - station.lat) < 0.005 &&
          Math.abs(s.lon - station.lon) < 0.005
      );
      if (!isDuplicate) {
        stations.push(station);
      }
    }
    console.debug(`[Discovery] Found ${stations.length - ipmaCount} IPMA stations in radius`);
  } else {
    console.warn('[Discovery] IPMA station fetch failed:', ipmaResult.reason);
  }

  // Post-processing: exclusion zones + proximity dedup (Rías only)
  const sectorId = params.sectorId ?? '';

  let result = stations;

  if (sectorId === 'rias') {
    result = excludeRiasInterior(result);
    result = deduplicateByProximity(result);
  }

  // Process SkyX personal station AFTER dedup (user's own — never deduped)
  // Non-blocking: race against 5s timeout to prevent blocking other sources
  try {
    const skyxStation = await Promise.race([
      discoverSkyX(params),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
    ]);
    if (skyxStation) {
      result.push(skyxStation);
    }
  } catch (err) {
    console.debug('[Discovery] SkyX fetch failed:', err);
  }

  if (params.sectorId && result.length > 0) {
    const complete = (['aemet', 'meteogalicia'] as const).every((source) => result.some((s) => s.source === source));
    const ts = Date.now() - (complete ? 0 : DISCOVERY_CACHE_TTL_MS - INCOMPLETE_CACHE_TTL_MS);
    SECTOR_STATIONS_CACHE.set(params.sectorId, { stations: result, ts });
    try {
      sessionStorage.setItem(`${DISCOVERY_STORAGE_KEY_PREFIX}${params.sectorId}`, JSON.stringify({ stations: result, ts }));
    } catch {
      // Ignore quota/private browsing errors
    }
  }

  console.debug(`[Discovery] Total stations: ${result.length}`);
  return result;
}

// ── WU intra-source proximity deduplication ───────────────────

/**
 * Dedup WU stations within ~500m of each other.
 * When multiple PWS are clustered (e.g. neighbors in the same street),
 * keep only the one closest to sector center (most representative).
 *
 * 500m ≈ 0.0045° latitude at Galician latitudes.
 * Uses simple union-find clustering: stations within threshold of ANY
 * member of a cluster get merged into that cluster.
 */
function deduplicateWUByProximity(
  wuStations: NormalizedStation[],
  centerLat: number,
  centerLon: number,
): NormalizedStation[] {
  if (wuStations.length <= 1) return wuStations;

  const THRESHOLD = 0.0045; // ~500m
  const used = new Set<number>();
  const kept: NormalizedStation[] = [];

  // Remove exact ID duplicates first (from overlapping extra coverage queries)
  const uniqueById = new Map<string, NormalizedStation>();
  for (const s of wuStations) {
    if (!uniqueById.has(s.id)) uniqueById.set(s.id, s);
  }
  const unique = [...uniqueById.values()];

  for (let i = 0; i < unique.length; i++) {
    if (used.has(i)) continue;

    // Build cluster: all stations within 500m of station[i]
    const cluster = [i];
    used.add(i);

    for (let j = i + 1; j < unique.length; j++) {
      if (used.has(j)) continue;
      // Check against any member of the cluster
      const isNear = cluster.some((k) =>
        Math.abs(unique[k].lat - unique[j].lat) < THRESHOLD &&
        Math.abs(unique[k].lon - unique[j].lon) < THRESHOLD
      );
      if (isNear) {
        cluster.push(j);
        used.add(j);
      }
    }

    if (cluster.length === 1) {
      kept.push(unique[i]);
    } else {
      // Pick the one closest to sector center
      let bestIdx = cluster[0];
      let bestDist = Infinity;
      for (const idx of cluster) {
        const dlat = unique[idx].lat - centerLat;
        const dlon = unique[idx].lon - centerLon;
        const dist = dlat * dlat + dlon * dlon;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = idx;
        }
      }
      kept.push(unique[bestIdx]);
      console.debug(
        `[Discovery] WU cluster dedup: kept ${unique[bestIdx].id} ` +
        `(${unique[bestIdx].name}), dropped ${cluster.length - 1}: ` +
        `${cluster.filter(k => k !== bestIdx).map(k => unique[k].id).join(', ')}`
      );
    }
  }

  if (kept.length < unique.length) {
    console.debug(
      `[Discovery] WU intra-dedup: ${unique.length} → ${kept.length} ` +
      `(${unique.length - kept.length} nearby WU stations merged)`
    );
  }

  return kept;
}

// ── Rías interior exclusion zone ─────────────────────────────

/**
 * Polygon defining interior mountain area to exclude from Rías Baixas.
 * Removes inland stations (A Lama, Ponte Caldelas, Campo Lameiro,
 * Pazos de Borbén, A Granxa, Ponteareas, Fornelos, Gargamala, Meder,
 * San Nomedio) that don't contribute to coastal wind monitoring.
 *
 * Western boundary at -8.55 separates interior (lon > -8.55) from
 * coastal corridor (O Viso -8.60, Atios -8.61, Vigo -8.62).
 */
const RIAS_INTERIOR_EXCLUSION: [number, number][] = [
  [-8.55, 42.42],   // NW — captures Ponte Caldelas, Campo Lameiro, A Lama
  [-8.25, 42.42],   // NE — east of A Lama
  [-8.15, 42.25],   // E — Covelo area
  [-8.20, 42.05],   // SE — south of Mondariz
  [-8.55, 41.95],   // SW — southern interior
];

/** Point-in-polygon test (ray casting algorithm) */
function isInsidePolygon(lon: number, lat: number, polygon: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** Remove interior mountain stations from Rías Baixas sector */
function excludeRiasInterior(stations: NormalizedStation[]): NormalizedStation[] {
  const before = stations.length;
  // Never exclude IPMA (Portuguese border stations)
  const filtered = stations.filter(
    (s) => s.source === 'ipma' || !isInsidePolygon(s.lon, s.lat, RIAS_INTERIOR_EXCLUSION)
  );
  if (filtered.length < before) {
    console.debug(
      `[Discovery] Rías interior exclusion: ${before} → ${filtered.length} ` +
      `(${before - filtered.length} inland stations removed)`
    );
  }
  return filtered;
}

// ── Cross-source proximity deduplication (Rías only) ─────────

/** Source priority — higher value = keep over lower */
const SOURCE_PRIORITY: Record<string, number> = {
  aemet: 50,          // official national agency, calibrated
  ipma: 45,           // official national agency (Portugal), calibrated
  meteogalicia: 40,   // official regional agency, calibrated
  meteoclimatic: 30,  // curated amateur network, consistent
  wunderground: 20,   // personal weather stations, variable quality
  netatmo: 10,        // consumer devices
  skyx: 5,            // personal consumer device
};

/**
 * Score a station by data richness — stations with more sensor types rank higher.
 * Wind is essential for Rías (coastal monitoring). Solar, pressure, humidity add value.
 */
function dataRichnessScore(s: NormalizedStation): number {
  if (s.tempOnly) return 0;
  let score = 10; // has wind = base 10
  // Source-specific data richness (AEMET/MG/IPMA report more fields)
  if (s.source === 'aemet' || s.source === 'meteogalicia' || s.source === 'ipma') score += 5;
  return score;
}

/**
 * Proximity dedup for Rías Baixas only.
 *
 * Rules:
 * 1. Sort by: source priority → data richness → wind over tempOnly
 * 2. When a lower-ranked station is within ~1.3km of kept station, drop it
 * 3. BUT: guarantee at least 2 wind stations per cluster (redundancy)
 * 4. tempOnly stations use wider 2km radius (less useful in Rías)
 */
function deduplicateByProximity(stations: NormalizedStation[]): NormalizedStation[] {
  const sorted = [...stations].sort((a, b) => {
    const pa = SOURCE_PRIORITY[a.source] ?? 0;
    const pb = SOURCE_PRIORITY[b.source] ?? 0;
    if (pa !== pb) return pb - pa;
    const da = dataRichnessScore(a);
    const db = dataRichnessScore(b);
    if (da !== db) return db - da;
    return (a.tempOnly ? 1 : 0) - (b.tempOnly ? 1 : 0);
  });

  const kept: NormalizedStation[] = [];

  for (const station of sorted) {
    const threshold = station.tempOnly ? 0.018 : 0.012; // ~2km / ~1.3km

    // Find how many already-kept stations are nearby
    const nearbyKept = kept.filter(
      (s) =>
        Math.abs(s.lat - station.lat) < threshold &&
        Math.abs(s.lon - station.lon) < threshold
    );

    if (nearbyKept.length === 0) {
      // No nearby stations — always keep
      kept.push(station);
    } else if (!station.tempOnly && nearbyKept.length < 2) {
      // Wind station with only 1 neighbor — keep for redundancy
      // (never leave just 1 station alone)
      kept.push(station);
    }
    // else: already 2+ nearby → skip this one
  }

  if (kept.length < sorted.length) {
    console.debug(
      `[Discovery] Proximity dedup: ${sorted.length} → ${kept.length} ` +
      `(${sorted.length - kept.length} nearby duplicates removed)`
    );
  }

  return kept;
}
