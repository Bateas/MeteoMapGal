/**
 * User-suggested spots ("chincheta").
 *
 * A user can drop a pin anywhere on the map to get a BASIC, UNCALIBRATED
 * estimate scored by the same config-driven engine (`scoreAllSpots`) using the
 * stations/buoys that happen to fall within the pin's radius. They can also
 * report it through the anonymous feedback pipeline so it can be curated into
 * an official spot later.
 *
 * MOAT (O3 — confianza del dato): user spots are intentionally kept SEPARATE
 * from the official `spots.ts` list. They NEVER feed the official scoring
 * store, the Telegram alerts, the daily summary, or the ingestor. They live
 * only in the user's browser (localStorage) and always carry a "SIN CALIBRAR"
 * badge — because the lección Liméns proved the radius consensus can be wrong
 * in a microclimate, and only a curated reference station fixes that.
 *
 * This module is PURE (no React, no store) so it is fully unit-testable.
 */

import type { SailingSpot } from './spots';
import { sanitize } from '../services/feedbackSanitize';

/** A user-created pin. Only the location is persisted — the verdict is always
 *  recomputed live, never stored (it would go stale and the user must see that
 *  it reflects current conditions, not a snapshot). */
export interface UserSpot {
  /** Stable id, generated at creation time (`user-<base36 ts>`). */
  id: string;
  /** Short display name. Sanitized + length-capped. */
  name: string;
  /** [lon, lat] */
  center: [number, number];
  /** Sector this pin belongs to ('rias' | 'embalse'). Set from the active sector. */
  sectorId: string;
  /** Creation timestamp (ms). */
  createdAt: number;
  /** A weather point, not a place to sail: its card shows the forecast and warnings instead of a verdict. */
  meteoOnly?: boolean;
  /** Official warning zones of a weather point, by the name the feed gives them. */
  warningZones?: string[];
  /** Rain gauges that stand for a weather point, nearest first. */
  gauges?: { id: string; name: string }[];
  /** Last local day (YYYY-MM-DD) the server compares its rain with the model: a dated test. */
  watchUntil?: string;
}

/** BETA weather points everyone sees. They use the pin's marker and card but cannot be edited,
 *  and stay out of the official spots on purpose: no verdict, no alerts, no rankings. */
export const METEO_POINTS: UserSpot[] = [
  { id: 'meteo-alto-avion', name: 'Alto de Avión', center: [-8.25178, 42.38513], sectorId: 'embalse', createdAt: 0, meteoOnly: true, warningZones: ['Noroeste de Ourense', 'Ourense (provincia)'],
    gauges: [{ id: 'mg_10109', name: 'Amiudal' }, { id: 'nt_2d0b7e', name: 'Surribas' }, { id: 'aemet_1696O', name: 'Beariz' }],
    watchUntil: '2026-11-15' },
];

/** The gauge whose totals stand for a weather point: its nearest MeteoGalicia one, which reports
 *  every 10 minutes the rain of those 10 minutes, so a total is a sum and a missing row shows. */
export function pointRainGauge(point: UserSpot): { id: string; name: string } | null {
  return point.gauges?.find((g) => g.id.startsWith('mg_')) ?? null;
}

/** The private station that speaks for the point when its own gauge is barely reporting: the nearest
 *  one that gives the rain of the last hour, whose day can be worked out (rollingWindowTotalMm). */
export function pointRainWitness(point: UserSpot): { id: string; name: string } | null {
  return point.gauges?.find((g) => g.id.startsWith('nt_')) ?? null;
}

/** The weather points plus this browser's own pins. */
export function withMeteoPoints(userSpots: UserSpot[]): UserSpot[] {
  return [...METEO_POINTS, ...userSpots];
}

/** Hard cap on stored pins — guards localStorage growth + map clutter. */
export const MAX_USER_SPOTS = 12;

/** Default scoring radius for a pin (km). Generous so it picks up nearby
 *  stations/buoys, matching the official spots' typical 6-12 km. */
export const USER_SPOT_RADIUS_KM = 8;

/** Max characters for a user spot name. */
export const MAX_NAME_CHARS = 40;

/** Generous Galicia bounding box [lon, lat]. Pins outside are rejected — a
 *  basic estimate over the open Atlantic or another region is meaningless and
 *  would only confuse. */
export const GALICIA_BBOX = {
  minLon: -9.6,
  maxLon: -6.7,
  minLat: 41.7,
  maxLat: 44.0,
} as const;

/** True when [lon, lat] is finite and inside the Galicia bbox. */
export function isInGalicia(lon: number, lat: number): boolean {
  return (
    Number.isFinite(lon) &&
    Number.isFinite(lat) &&
    lon >= GALICIA_BBOX.minLon &&
    lon <= GALICIA_BBOX.maxLon &&
    lat >= GALICIA_BBOX.minLat &&
    lat <= GALICIA_BBOX.maxLat
  );
}

/** Sanitize + cap a user-provided spot name. Reuses the feedback sanitizer
 *  (strips HTML/JS/SQL/control chars) for defense-in-depth, even though it is
 *  only ever rendered inside React (which escapes) and persisted locally. */
export function sanitizeSpotName(raw: string): string {
  return sanitize(raw).slice(0, MAX_NAME_CHARS).trim();
}

/** Deterministic id from a timestamp — pure for testability. The store adds a
 *  collision suffix in the rare case two pins share the same millisecond. */
export function makeUserSpotId(now: number): string {
  return `user-${Math.floor(now).toString(36)}`;
}

/** Default name based on how many pins already exist. */
export function defaultUserSpotName(existingCount: number): string {
  return `Mi spot ${existingCount + 1}`;
}

const USER_SPOT_ID_RE = /^user-[a-z0-9-]{1,40}$/;
const SECTOR_ID_RE = /^[a-z0-9-]{1,32}$/;

/**
 * The saved pins, as they may be trusted: what was written to this browser's storage can come from an older
 * version, from a move between addresses or from someone editing it by hand, so it passes the same rules as a
 * pin made on the map (inside Galicia, a clean name, the cap) and keeps only the fields a pin of the user has.
 * Anything that does not fit is dropped, never repaired by guessing.
 */
export function sanitizeUserSpots(raw: unknown): UserSpot[] {
  if (!Array.isArray(raw)) return [];
  const spots: UserSpot[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (spots.length >= MAX_USER_SPOTS) break;
    if (item == null || typeof item !== 'object') continue;
    const { id, name, center, sectorId, createdAt } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !USER_SPOT_ID_RE.test(id) || seen.has(id)) continue;
    if (!Array.isArray(center) || center.length !== 2) continue;
    const [lon, lat] = center as unknown[];
    if (typeof lon !== 'number' || typeof lat !== 'number' || !isInGalicia(lon, lat)) continue;
    if (typeof sectorId !== 'string' || !SECTOR_ID_RE.test(sectorId)) continue;
    seen.add(id);
    spots.push({
      id,
      name: (typeof name === 'string' ? sanitizeSpotName(name) : '') || defaultUserSpotName(spots.length),
      center: [lon, lat],
      sectorId,
      createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt >= 0 ? createdAt : 0,
    });
  }
  return spots;
}

// ── Suggestion report ─────────────────────────────────────────

/** Data snapshot bundled into the "suggest validation" report so the spot can
 *  be curated with real context. All fields optional — missing ones are
 *  omitted. ASCII-only output (no °/·/~) so it matches what the user sees and
 *  survives the feedback sanitizer untouched. */
export interface SuggestionData {
  name: string;
  lat: number;
  lon: number;
  windKt?: number | null;
  windDir?: string | null;
  windSources?: number;
  waveHeightM?: number | null;
  waterTempC?: number | null;
  /** Next tide (high/low) — conveys whether it is rising or falling now. */
  tide?: { type: 'high' | 'low'; time: string; heightM: number } | null;
  /** WRF-MG forecast for the next few hours. */
  wrf?: { kt: number; dir: string } | null;
}

/** Build the pre-filled "suggest validation" report text (multi-line, concise,
 *  ASCII-safe). Always leads with name + coords; appends whatever data exists. */
export function buildSpotSuggestion(d: SuggestionData): string {
  const lines: string[] = [];
  lines.push(`Sugiero validar este spot: ${d.name}`);
  lines.push(`Coordenadas: ${d.lat.toFixed(5)}, ${d.lon.toFixed(5)}`);

  if (d.windKt != null) {
    const dir = d.windDir ? ` ${d.windDir}` : '';
    const src = d.windSources ? ` (${d.windSources} fuentes)` : '';
    lines.push(`Viento ahora: ${Math.round(d.windKt)}kt${dir}${src}`);
  }
  if (d.waveHeightM != null) {
    lines.push(`Olas: ${d.waveHeightM.toFixed(1)}m`);
  }
  if (d.waterTempC != null) {
    lines.push(`Agua: ${Math.round(d.waterTempC)}C`);
  }
  if (d.tide) {
    const trend = d.tide.type === 'high' ? 'subiendo' : 'bajando';
    const label = d.tide.type === 'high' ? 'pleamar' : 'bajamar';
    lines.push(`Marea: ${trend} (${label} ${d.tide.time}, ${d.tide.heightM.toFixed(1)}m)`);
  }
  if (d.wrf) {
    lines.push(`WRF prox horas: ${Math.round(d.wrf.kt)}kt ${d.wrf.dir}`);
  }
  return lines.join('\n');
}

/**
 * Convert a UserSpot into a `SailingSpot` the engine can score.
 *
 * Deliberately minimal: no preferred stations, no wind patterns, no thermal /
 * bocana detection, no calibration. This forces the engine down its GENERIC
 * path — verdict driven purely by the nearby wind consensus — which is exactly
 * the honest "basic estimate" we want. The id is cast to `SpotId`; the engine
 * only string-compares ids against known literals (cesantes/cies-ria/…), so an
 * unknown `user-*` id simply never matches a special case.
 */
export function userSpotToSailingSpot(us: UserSpot): SailingSpot {
  return {
    id: us.id as SailingSpot['id'],
    name: us.name,
    shortName: us.name,
    icon: 'map-pin',
    center: us.center,
    radiusKm: USER_SPOT_RADIUS_KM,
    description: '',
    windPatterns: [],
    preferredStations: [],
    preferredBuoys: [],
    waveRelevance: 'none',
    thermalDetection: false,
    hardGates: {},
    beta: true,
  };
}
