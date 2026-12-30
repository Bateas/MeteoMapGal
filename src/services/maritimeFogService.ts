/**
 * Maritime (advection) fog predictor for Rías Baixas.
 *
 * Advection fog forms when warm, moist air flows over cold sea water.
 * This is a DIFFERENT mechanism from radiative fog (dewPointService.ts):
 *
 *  Radiative fog: clear night + calm + cooling → T approaches Td → ground fog (inland)
 *  Advection fog: warm moist air + cold water → air cools below Td → sea fog (coastal)
 *
 * Key indicators:
 *   1. Small air-water temperature difference (airTemp - waterTemp < 3°C)
 *   2. Onshore wind (SW-W-NW, 180°-360°) pushing moist air over cold water
 *   3. High humidity (HR > 85%)
 *   4. Light-to-moderate wind (1-6 m/s) — too strong disperses, too calm doesn't advect
 *
 * Galicia-specific context:
 *   - Summer upwelling (N/NW sustained) → cold coastal water (12-14°C)
 *   - Warm air mass arrival from S/SW → massive ΔT → fog in outer rías (Cíes, Ons)
 *   - Inner rías (Cesantes, Rande) less affected — warmer water, sheltered
 */

import type { BuoyReading } from '../api/buoyClient';
import { BUOY_COORDS_MAP } from '../api/buoyClient';
import type { NormalizedReading } from '../types/station';
import type { AlertLevel } from '../types/campo';
import type { UnifiedAlert } from '../services/alertService';
import { fastDistanceKm } from './idwInterpolation';
import { isBuoyFresh } from './buoyUtils';
import { precipKindFor, precipSamplesFromHistory, rainInWindowMm } from './precipSemantics';
import { clearSkyGhi, solarElevationDeg } from './solarUtils';

// ── Types ────────────────────────────────────────────────────

export interface MaritimeFogRisk {
  level: AlertLevel;
  /** Air-water temperature difference at assessment point (°C) */
  airWaterDelta: number | null;
  /** Average humidity from nearby stations (%) */
  humidity: number | null;
  /** Average wind speed (m/s) */
  windSpeed: number | null;
  /** Average wind direction (degrees) */
  windDir: number | null;
  /** Is wind onshore (pushing moist air over water)? */
  isOnshore: boolean;
  /** Water temperature from buoy (°C) */
  waterTemp: number | null;
  /** Air temperature from buoy or stations (°C) */
  airTemp: number | null;
  /** Confidence 0-100 */
  confidence: number;
  /** Human-readable hypothesis (Spanish) */
  hypothesis: string;
  /** Source buoy name */
  sourceBuoy: string | null;
}

// ── Constants ────────────────────────────────────────────────

/** Onshore wind directions for Galician Atlantic coast (SW through NW) */
const ONSHORE_DIR_MIN = 180; // S

/** Wind speed sweet spot for advection fog (m/s) */
const MIN_WIND_FOR_ADVECTION = 1.0;
const MAX_WIND_FOR_ADVECTION = 6.0;

/** Air-water ΔT thresholds */
const DELTA_T_CRITICAL = 1.5;  // °C — fog very likely
const DELTA_T_HIGH = 3.0;      // °C — fog conditions
const DELTA_T_RISK = 5.0;      // °C — elevated risk with other factors

/** Minimum humidity for fog (%) */
const MIN_HUMIDITY_RISK = 80;
const MIN_HUMIDITY_HIGH = 88;

/**
 * Solar radiation threshold (W/m²) — above this, fog has dissipated or cannot form.
 * At 250+ W/m² the sun is clearly shining on the stations — no fog overhead.
 * More conservative than inland threshold (200) because coastal fog can be patchy.
 */
const SOLAR_SUPPRESSION_THRESHOLD = 250;
/** Minimum stations with solar data for reliable suppression */
const MIN_SOLAR_STATIONS = 2;

// ── Helpers ──────────────────────────────────────────────────

/** Check if wind direction is onshore for the Galician Atlantic coast */
function isOnshoreWind(dir: number): boolean {
  // Onshore = S (180°) through W (270°) through NW (315°) to N (360°/0°)
  // Offshore = NE through E through SE (roughly 30°-170°)
  return dir >= ONSHORE_DIR_MIN || dir < 15; // SW-W-NW-N
}

/**
 * Get the best air temperature near a buoy.
 * Priority: buoy's own airTemp → nearest station reading.
 */
function getAirTempNearBuoy(
  buoy: BuoyReading,
  stationReadings: Map<string, NormalizedReading>,
  stations: { id: string; lat: number; lon: number }[],
): number | null {
  // Buoy's own air temp is best
  if (buoy.airTemp !== null) return buoy.airTemp;

  // Find nearest station with temperature
  const coords = BUOY_COORDS_MAP.get(buoy.stationId);
  if (!coords) return null;

  let closest: { temp: number; dist: number } | null = null;
  for (const s of stations) {
    const reading = stationReadings.get(s.id);
    if (!reading || reading.temperature === null) continue;
    const dist = fastDistanceKm(coords.lat, coords.lon, s.lat, s.lon);
    if (dist <= 25 && (!closest || dist < closest.dist)) {
      closest = { temp: reading.temperature, dist };
    }
  }

  return closest?.temp ?? null;
}

/**
 * Get average humidity from station readings near a buoy.
 */
function getHumidityNearBuoy(
  buoy: BuoyReading,
  stationReadings: Map<string, NormalizedReading>,
  stations: { id: string; lat: number; lon: number }[],
): number | null {
  // Observatorio Costeiro buoys have humidity
  if (buoy.humidity !== null) return buoy.humidity;

  const coords = BUOY_COORDS_MAP.get(buoy.stationId);
  if (!coords) return null;

  const nearby: number[] = [];
  for (const s of stations) {
    const reading = stationReadings.get(s.id);
    if (!reading || reading.humidity === null) continue;
    const dist = fastDistanceKm(coords.lat, coords.lon, s.lat, s.lon);
    if (dist <= 20) nearby.push(reading.humidity);
  }

  if (nearby.length === 0) return null;

  // Filter outliers: if most stations show <80% but 1-2 show 99%, those are likely
  // defective sensors (condensation on probe). Use median instead of mean.
  if (nearby.length >= 3) {
    const sorted = [...nearby].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)]; // median
  }
  return nearby.reduce((a, b) => a + b, 0) / nearby.length;
}

/**
 * Get average wind speed and direction from station readings near a buoy.
 */
function getWindNearBuoy(
  buoy: BuoyReading,
  stationReadings: Map<string, NormalizedReading>,
  stations: { id: string; lat: number; lon: number }[],
): { speed: number; dir: number } | null {
  // Buoy's own wind is best
  if (buoy.windSpeed !== null && buoy.windDir !== null) {
    return { speed: buoy.windSpeed, dir: buoy.windDir };
  }

  const coords = BUOY_COORDS_MAP.get(buoy.stationId);
  if (!coords) return null;

  const points: { speed: number; dir: number; dist: number }[] = [];
  for (const s of stations) {
    const reading = stationReadings.get(s.id);
    if (!reading || reading.windSpeed === null || reading.windDirection === null) continue;
    const dist = fastDistanceKm(coords.lat, coords.lon, s.lat, s.lon);
    if (dist <= 25) {
      points.push({ speed: reading.windSpeed, dir: reading.windDirection, dist });
    }
  }

  if (points.length === 0) return null;

  // Inverse-distance weighted average
  let totalW = 0, wSpeed = 0, sinSum = 0, cosSum = 0;
  for (const p of points) {
    const w = 1 / (p.dist + 1);
    wSpeed += p.speed * w;
    sinSum += Math.sin((p.dir * Math.PI) / 180) * w;
    cosSum += Math.cos((p.dir * Math.PI) / 180) * w;
    totalW += w;
  }

  return {
    speed: wSpeed / totalW,
    dir: ((Math.atan2(sinSum, cosSum) * 180) / Math.PI + 360) % 360,
  };
}

/**
 * Get average solar radiation from stations near a buoy.
 * Returns null if fewer than MIN_SOLAR_STATIONS have data.
 */
function getSolarRadiationNearBuoy(
  buoy: BuoyReading,
  stationReadings: Map<string, NormalizedReading>,
  stations: { id: string; lat: number; lon: number }[],
): number | null {
  const coords = BUOY_COORDS_MAP.get(buoy.stationId);
  if (!coords) return null;

  const nearby: number[] = [];
  for (const s of stations) {
    const reading = stationReadings.get(s.id);
    if (!reading || reading.solarRadiation === null) continue;
    const dist = fastDistanceKm(coords.lat, coords.lon, s.lat, s.lon);
    if (dist <= 30) nearby.push(reading.solarRadiation);
  }

  if (nearby.length < MIN_SOLAR_STATIONS) return null;
  return nearby.reduce((a, b) => a + b, 0) / nearby.length;
}

/**
 * Check if it's daytime (solar suppression only applies when sun should be up).
 */
function isDaytime(): boolean {
  const hour = new Date().getHours();
  return hour >= 9 && hour <= 19;
}

// ── Main Assessment ──────────────────────────────────────────

/**
 * Assess maritime fog risk at a single buoy location.
 */
function assessBuoyFogRisk(
  buoy: BuoyReading,
  stationReadings: Map<string, NormalizedReading>,
  stations: { id: string; lat: number; lon: number }[],
  northWindActive: boolean,
): MaritimeFogRisk {
  const noRisk: MaritimeFogRisk = {
    level: 'none', airWaterDelta: null, humidity: null,
    windSpeed: null, windDir: null, isOnshore: false,
    waterTemp: null, airTemp: null, confidence: 0,
    hypothesis: 'Sin datos suficientes', sourceBuoy: buoy.stationName,
  };

  // Need water temperature — the core input
  if (buoy.waterTemp === null) return noRisk;

  const airTemp = getAirTempNearBuoy(buoy, stationReadings, stations);
  if (airTemp === null) return { ...noRisk, waterTemp: buoy.waterTemp, hypothesis: 'Sin temperatura del aire' };

  const delta = airTemp - buoy.waterTemp;
  const humidity = getHumidityNearBuoy(buoy, stationReadings, stations);
  const wind = getWindNearBuoy(buoy, stationReadings, stations);
  const avgSolar = getSolarRadiationNearBuoy(buoy, stationReadings, stations);

  const onshore = wind ? isOnshoreWind(wind.dir) : false;

  // ── Solar suppression (daytime only) ─────────────────────
  // If stations near this buoy report sustained high solar radiation,
  // the sky is clear — fog has dissipated or cannot form, regardless of
  // other parameters (humidity stays high after fog clears).
  if (isDaytime() && avgSolar !== null && avgSolar > SOLAR_SUPPRESSION_THRESHOLD) {
    return {
      level: 'none',
      airWaterDelta: delta,
      humidity, windSpeed: wind?.speed ?? null, windDir: wind?.dir ?? null,
      isOnshore: onshore, waterTemp: buoy.waterTemp, airTemp,
      confidence: 0,
      hypothesis: `Niebla suprimida por radiación solar (${avgSolar.toFixed(0)} W/m²) — cielo despejado en estaciones costeras`,
      sourceBuoy: buoy.stationName,
    };
  }

  // ── North/NE wind exclusion (sector-wide consensus) ──────
  // A true Galician norte is unmistakable: ≥6kt (3 m/s) from N/NE across
  // practically ALL stations. Not just 1-2 nearby with residual breeze.
  // Check is done at sector level via the northWindSuppression flag.
  if (northWindActive) {
    return {
      level: 'none',
      airWaterDelta: delta,
      humidity, windSpeed: wind?.speed ?? null, windDir: wind?.dir ?? null,
      isOnshore: false, waterTemp: buoy.waterTemp, airTemp,
      confidence: 0,
      hypothesis: `Niebla suprimida: norte claro en estaciones del sector — aire continental seco`,
      sourceBuoy: buoy.stationName,
    };
  }

  // ── Scoring ──────────────────────────────────────────────
  let level: AlertLevel = 'none';
  let confidence = 0;
  const notes: string[] = [];

  // Factor 0: SIGN check — advection fog requires warm air over cold water.
  // When air is COLDER than water (delta < 0), the water WARMS the air →
  // air moves AWAY from dew point → advection fog mechanism is inactive.
  // Only sea smoke (steam fog) could form, which is a different phenomenon.
  if (delta < -1) {
    return {
      level: 'none',
      airWaterDelta: delta,
      humidity, windSpeed: wind?.speed ?? null, windDir: wind?.dir ?? null,
      isOnshore: onshore, waterTemp: buoy.waterTemp, airTemp,
      confidence: 0,
      hypothesis: `ΔT ${delta.toFixed(1)}°C — aire más frío que agua, sin advección`,
      sourceBuoy: buoy.stationName,
    };
  }

  // Near-equilibrium (delta -1 to 0): marginally possible but weak mechanism
  const isNearEquilibrium = delta < 0;

  // Factor 1: Air-water ΔT (most important for advection fog)
  // Only POSITIVE deltas indicate warm-air-over-cold-water mechanism
  if (delta >= 0 && delta <= DELTA_T_CRITICAL) {
    confidence += 40;
    notes.push(`ΔT aire-agua +${delta.toFixed(1)}°C — condensación muy probable`);
  } else if (isNearEquilibrium) {
    // Air barely colder than water — weak signal, cap contribution
    confidence += 10;
    notes.push(`ΔT aire-agua ${delta.toFixed(1)}°C — equilibrio térmico, señal débil`);
  } else if (delta <= DELTA_T_HIGH) {
    confidence += 30;
    notes.push(`ΔT aire-agua +${delta.toFixed(1)}°C — riesgo de condensación`);
  } else if (delta <= DELTA_T_RISK) {
    confidence += 15;
    notes.push(`ΔT aire-agua +${delta.toFixed(1)}°C — moderado`);
  } else {
    // Large ΔT — no fog risk
    return {
      level: 'none',
      airWaterDelta: delta,
      humidity, windSpeed: wind?.speed ?? null, windDir: wind?.dir ?? null,
      isOnshore: onshore, waterTemp: buoy.waterTemp, airTemp,
      confidence: 0,
      hypothesis: `ΔT aire-agua +${delta.toFixed(1)}°C — sin riesgo (aire mucho más cálido que agua)`,
      sourceBuoy: buoy.stationName,
    };
  }

  // Factor 2: Humidity
  if (humidity !== null) {
    if (humidity >= MIN_HUMIDITY_HIGH) {
      confidence += 25;
      notes.push(`HR ${humidity.toFixed(0)}% muy alta`);
    } else if (humidity >= MIN_HUMIDITY_RISK) {
      confidence += 15;
      notes.push(`HR ${humidity.toFixed(0)}%`);
    } else if (humidity < 70) {
      // Dry air — strong suppression
      confidence = Math.max(0, confidence - 20);
      notes.push(`HR ${humidity.toFixed(0)}% baja — suprime niebla`);
    }
  }

  // Factor 3: Wind direction (onshore pushes moist air over cold water)
  if (wind) {
    if (onshore && wind.speed >= MIN_WIND_FOR_ADVECTION && wind.speed <= MAX_WIND_FOR_ADVECTION) {
      confidence += 20;
      notes.push(`viento onshore ${wind.dir.toFixed(0)}° ${wind.speed.toFixed(1)} m/s — advección activa`);
    } else if (onshore && wind.speed > MAX_WIND_FOR_ADVECTION) {
      confidence += 5;
      notes.push(`viento onshore fuerte ${wind.speed.toFixed(1)} m/s — dispersa parcialmente`);
    } else if (!onshore && wind.speed >= 2) {
      // Offshore wind — suppresses advection fog (air moves away from water)
      confidence = Math.max(0, confidence - 15);
      notes.push(`viento offshore ${wind.dir.toFixed(0)}° — aleja aire húmedo`);
    } else if (wind.speed < MIN_WIND_FOR_ADVECTION) {
      confidence += 5;
      notes.push('calma — sin advección, posible niebla radiativa');
    }
  }

  // Factor 4: Solar radiation (daytime partial suppression)
  // Even below full suppression threshold, moderate sun reduces confidence
  if (isDaytime() && avgSolar !== null) {
    if (avgSolar > 150) {
      // Significant sun — fog unlikely to persist
      confidence = Math.max(0, confidence - 20);
      notes.push(`radiación solar ${avgSolar.toFixed(0)} W/m² — sol parcial, niebla improbable`);
    } else if (avgSolar > 80) {
      // Some sun filtering through — fog may be thinning
      confidence = Math.max(0, confidence - 10);
      notes.push(`radiación ${avgSolar.toFixed(0)} W/m² — posible niebla delgada`);
    }
  }

  // Factor 5: Time of day — advection fog more common in evening/night
  // (warm air arrives, sea is cold from daytime upwelling)
  const hour = new Date().getHours();
  if (hour >= 20 || hour < 8) {
    confidence += 5;
    notes.push('horario nocturno favorable');
  }

  confidence = Math.min(100, Math.max(0, confidence));

  // ── Level determination ──────────────────────────────────
  // IMPORTANT: Without webcam/visibility confirmation, cap at 'alto' max.
  // 'critico' (PELIGRO) requires external confirmation that we don't have yet.
  // High humidity + small ΔT at night is COMMON in coastal Galicia without fog.
  if (delta >= 0 && delta <= DELTA_T_CRITICAL && humidity !== null && humidity >= MIN_HUMIDITY_HIGH && onshore && confidence >= 70) {
    level = 'alto'; // was 'critico' — downgraded until we have webcam/visibility confirmation
  } else if (delta >= 0 && delta <= DELTA_T_HIGH && confidence >= 55) {
    level = 'riesgo'; // was 'alto' at 50 — tightened threshold
  } else if (delta <= DELTA_T_RISK && confidence >= 40) {
    level = 'riesgo';
  }

  // Near-equilibrium: cap at 'riesgo' — advection mechanism is marginal. Only 'alto' can reach
  // here while 'critico' stays off (above); if it comes back, cap it here too.
  if (isNearEquilibrium && level === 'alto') {
    level = 'riesgo';
    notes.push('cap: ΔT negativo limita severidad');
  }

  // Downgrade if wind is offshore or too strong
  if (!onshore && wind && wind.speed >= 3 && level !== 'none') {
    if (level === 'riesgo') level = 'none';
    else if (level === 'alto') level = 'riesgo';
    else if (level === 'critico') level = 'alto';
  }

  return {
    level,
    airWaterDelta: delta,
    humidity,
    windSpeed: wind?.speed ?? null,
    windDir: wind?.dir ?? null,
    isOnshore: onshore,
    waterTemp: buoy.waterTemp,
    airTemp,
    confidence,
    hypothesis: notes.join(' · '),
    sourceBuoy: buoy.stationName,
  };
}

// ── Public API ───────────────────────────────────────────────

/**
 * Detect sector-wide north wind consensus.
 *
 * A true Galician norte = N/NE (350°-60°) at ≥3 m/s (~6kt) across the
 * MAJORITY of stations. Not 2 stations with residual breeze — it must be
 * a clear, unmistakable signal from the whole network.
 *
 * Requirements:
 * - At least 4 stations with valid wind data
 * - ≥60% of those stations report N/NE direction
 * - Average speed of northerly stations ≥ 3 m/s (~6kt)
 */
export function detectNorthWindConsensus(
  stationReadings: Map<string, NormalizedReading>,
): boolean {
  const MIN_STATIONS = 4;
  const CONSENSUS_RATIO = 0.6; // 60% must agree
  const MIN_NORTH_SPEED = 2.5; // ~5kt — lowered: 77% N consensus at 5.7kt was missing suppression

  const windReports: { dir: number; speed: number; gust: number }[] = [];

  for (const [, reading] of stationReadings) {
    if (reading.windSpeed !== null && reading.windDirection !== null && reading.windSpeed >= 1.0) {
      windReports.push({ dir: reading.windDirection, speed: reading.windSpeed, gust: reading.windGust ?? reading.windSpeed });
    }
  }

  if (windReports.length < MIN_STATIONS) return false;

  // Count northerly stations (N/NE: 330°-80°) — wide range for Galician nortada
  const northerly = windReports.filter((w) => w.dir >= 330 || w.dir <= 80);
  const ratio = northerly.length / windReports.length;

  if (ratio < CONSENSUS_RATIO) return false;

  // Multiple checks — ANY of these means real wind = no fog:
  // 1. Max gust from any northerly station > 5 m/s (~10kt) = unambiguous
  // 2. Median speed (not mean — avoids amateur stations dragging avg down)
  // 3. Mean gust × 0.7
  const maxGust = Math.max(...northerly.map((w) => w.gust));
  if (maxGust >= 5.0) return true; // 10kt gust = clear wind, no fog possible

  const speeds = northerly.map((w) => w.speed).sort((a, b) => a - b);
  const medianSpeed = speeds[Math.floor(speeds.length / 2)];
  const avgGust = northerly.reduce((s, w) => s + w.gust, 0) / northerly.length;

  return Math.max(medianSpeed, avgGust * 0.7) >= MIN_NORTH_SPEED;
}

/**
 * Assess maritime fog risk across all buoys.
 * Returns the HIGHEST risk found (worst-case scenario for the sector).
 */
export function assessMaritimeFogRisk(
  buoys: BuoyReading[],
  stationReadings: Map<string, NormalizedReading>,
  stations: { id: string; lat: number; lon: number }[],
): MaritimeFogRisk {
  // Freshness gate (BUOY_STALE_MAX_MIN, shared with spotScoringEngine):
  // advection-fog risk hinges entirely on air-water ΔT. A SST reading hours old
  // (buoy lagging or gone silent) yields a wrong ΔT — a false "niebla marítima"
  // alert when it cleared, or suppression when it didn't. Fog is O2 safety-grade.
  const freshBuoys = buoys.filter((b) => isBuoyFresh(b));
  if (freshBuoys.length === 0) {
    return {
      level: 'none', airWaterDelta: null, humidity: null,
      windSpeed: null, windDir: null, isOnshore: false,
      waterTemp: null, airTemp: null, confidence: 0,
      hypothesis: 'Sin datos de boyas', sourceBuoy: null,
    };
  }

  // Sector-wide north wind check — done ONCE for all buoys
  const northWindActive = detectNorthWindConsensus(stationReadings);

  let worst: MaritimeFogRisk | null = null;
  const LEVEL_ORDER: Record<AlertLevel, number> = { none: 0, riesgo: 1, alto: 2, critico: 3 };

  for (const buoy of freshBuoys) {
    const risk = assessBuoyFogRisk(buoy, stationReadings, stations, northWindActive);
    if (!worst || LEVEL_ORDER[risk.level] > LEVEL_ORDER[worst.level] ||
        (risk.level === worst.level && risk.confidence > worst.confidence)) {
      worst = risk;
    }
  }

  return worst!;
}

/** Below this sun height a low reading is what a clean sky gives too, so the signature cannot judge. */
export const SIGNATURE_MIN_SUN_DEG = 15;
/** Sun blocked at a station: under this share of the clear-sky value. Sunny inland: over the second. */
export const SIGNATURE_BLOCKED_FRAC = 0.4;
export const SIGNATURE_SUNNY_FRAC = 0.7;
/** Fog on the water: only stations whose network gives an altitude, up to this (0 = not given). */
export const SIGNATURE_MAX_ALT_M = 100;
/** Stations within this distance of each other are one site: under the same patch of cloud, one reading. */
export const SIGNATURE_SITE_KM = 4;
/** Rain at a station that rules it out, in the last hour: the same line as the camera gate (orballo passes). */
export const SIGNATURE_STATION_RAIN_MM_60 = 0.5;
/** A camera that sees the water clear rules out the signature stations this close to it. */
export const SIGNATURE_CLEAR_CAMERA_KM = 6;

export interface SignatureOptions {
  /** Rain (mm) of a station over the last 60 min with its network's meaning, or null when unknown. */
  rainMm60?: (stationId: string) => number | null;
  /** Fresh cameras that looked and saw no fog (only those that can judge: not blinded, not on a hill). */
  clearCameras?: { lat: number; lon: number }[];
}

/**
 * Stations with the fog signature: air saturated (HR >= 90 %, T-Td < 2 °C) and the sun blocked at the
 * station while it shines inland, at stations near sea level, with no rain.
 *
 * What it cannot tell apart: a low cloud deck over the coast gives the same signature (with T-Td up to
 * 2 °C the cloud base, by Espy's ~125 m per degree, can sit 250 m up). Replayed over 73 days (Aug-Oct
 * 2026) it held on almost every day once rain was read properly. So it is EVIDENCE
 * for buildMaritimeFogAlerts, never an alert by itself.
 *
 * The rules, all relative to physics rather than fixed numbers:
 *  - the sun measured against its clear-sky value at that moment and place (clearSkyGhi): with the sun
 *    low, 300 W/m2 is a clean sky, and the old fixed test fired at 19:00 on clear evenings;
 *  - rain read with each network's meaning (activeRainVeto): the old «any station above 0.1 mm» was
 *    tripped by day counters still holding the morning drizzle, and on 11-oct by the drizzle of the
 *    fog itself;
 *  - near sea level only: the 11-oct cloud sat 260-450 m up and the hills were inside it.
 */
export function detectFogBySolarSignature(
  stationReadings: Map<string, NormalizedReading>,
  stations: { id: string; lat: number; lon: number; altitude?: number | null }[],
  nowMs: number = Date.now(),
  regionalVisibility?: Map<string, { precipitating?: true; timestamp: Date }>,
  opts: SignatureOptions = {},
): { id: string; humidity: number; solar: number; lat: number; lon: number }[] {
  const clearAt = (lat: number, lon: number) => {
    const elev = solarElevationDeg(nowMs, lat, lon);
    return elev >= SIGNATURE_MIN_SUN_DEG ? clearSkyGhi(elev) : null;
  };

  // Is the sun out inland? Without it, low radiation at the coast is just a cloudy day.
  let hasInteriorSun = false;
  for (const s of stations) {
    if (s.lon < -8.5) continue; // interior = inland of -8.5
    const r = stationReadings.get(s.id);
    const clear = clearAt(s.lat, s.lon);
    if (clear != null && r?.solarRadiation != null && r.solarRadiation >= SIGNATURE_SUNNY_FRAC * clear) {
      hasInteriorSun = true;
      break;
    }
  }
  if (!hasInteriorSun) return [];

  // Rain over the sector: it is not fog (two interval gauges, or a METAR in rain).
  if (activeRainVeto(stationReadings, regionalVisibility, nowMs)) return [];

  const fogStations: { id: string; humidity: number; solar: number; lat: number; lon: number }[] = [];
  for (const s of stations) {
    if (!(s.altitude != null && s.altitude > 0 && s.altitude <= SIGNATURE_MAX_ALT_M)) continue;
    const r = stationReadings.get(s.id);
    if (!r || r.humidity == null || r.solarRadiation == null || r.temperature == null || r.dewPoint == null) continue;
    if (r.humidity < 90) continue;
    if (r.temperature - r.dewPoint >= 2) continue; // not saturated: cloud above, not fog
    const clear = clearAt(s.lat, s.lon);
    if (clear == null || r.solarRadiation >= SIGNATURE_BLOCKED_FRAC * clear) continue;
    // Rain at this gauge over the last hour (the drizzle of the fog stays under it), with its network's
    // meaning. Without the history, only an interval gauge can tell it from one reading.
    const own = opts.rainMm60 ? opts.rainMm60(s.id) : null;
    if (own != null ? own >= SIGNATURE_STATION_RAIN_MM_60
      : precipKindFor(s.id) === 'interval' && r.precipitation != null && r.precipitation >= RAIN_VETO_MM) continue;
    // A camera looking at the water close by sees it clear: not fog there (fog comes in banks, so only
    // the stations near that camera are ruled out).
    if (opts.clearCameras?.some((c) => fastDistanceKm(c.lat, c.lon, s.lat, s.lon) <= SIGNATURE_CLEAR_CAMERA_KM)) continue;
    fogStations.push({ id: s.id, humidity: r.humidity, solar: r.solarRadiation, lat: s.lat, lon: s.lon });
  }
  return fogStations;
}

/** How many sites the stations make: greedy groups of SIGNATURE_SITE_KM, so two stations a few metres
 *  apart are one site wherever they fall (a fixed grid split them across its lines). */
export function signatureSites(stations: { lat: number; lon: number }[]): number {
  const centres: { lat: number; lon: number }[] = [];
  for (const s of stations) {
    if (!centres.some((c) => fastDistanceKm(c.lat, c.lon, s.lat, s.lon) <= SIGNATURE_SITE_KM)) centres.push(s);
  }
  return centres.length;
}

/** The signature options from what the map holds: the reading history (rain over the last hour, read with
 *  each network's meaning) and the cameras that see clear. */
export function signatureOptions(
  stationReadings: Map<string, NormalizedReading>,
  nowMs: number,
  readingHistory?: Map<string, NormalizedReading[]>,
  clearCameras?: { lat: number; lon: number }[],
): SignatureOptions {
  return {
    rainMm60: readingHistory
      ? (id) => rainInWindowMm(id, precipSamplesFromHistory(readingHistory.get(id), stationReadings.get(id)), nowMs, 60)
      : undefined,
    clearCameras,
  };
}

/** Rain that rules fog out: at least this much in one interval reading of a gauge (drizzle in fog
 *  stays below it), on two gauges, or a METAR reporting precipitation without fog or mist. */
const RAIN_VETO_MM = 0.5;
const RAIN_VETO_MAX_AGE_MS = 60 * 60_000;

/**
 * Is it raining in the sector right now? On 6-oct, with thunderstorm rain over the whole ría and
 * Vigo airport at 10 km visibility, the physics path still printed «Niebla marítima probable»: humid
 * air over water is what rain also brings. Only interval gauges count (a day counter keeps saying it
 * rained); two of them, so a single dripping one never vetoes real fog.
 */
export function activeRainVeto(
  stationReadings: Map<string, NormalizedReading>,
  regionalVisibility?: Map<string, { precipitating?: true; timestamp: Date }>,
  nowMs: number = Date.now(),
): boolean {
  let wet = 0;
  for (const [id, r] of stationReadings) {
    if (precipKindFor(id) !== 'interval') continue;
    if (r.precipitation == null || r.precipitation < RAIN_VETO_MM) continue;
    if (nowMs - r.timestamp.getTime() > RAIN_VETO_MAX_AGE_MS) continue;
    if (++wet >= 2) return true;
  }
  if (regionalVisibility) {
    for (const v of regionalVisibility.values()) {
      if (v.precipitating && nowMs - v.timestamp.getTime() <= RAIN_VETO_MAX_AGE_MS) return true;
    }
  }
  return false;
}

const SMALL_WORDS = new Set(['de', 'del', 'do', 'da', 'dos', 'das', 'la', 'las', 'los']);

/** An AEMET station as people name the place: «SANTIAGO DE COMPOSTELA AEROPUERTO» -> Santiago, its airport.
 *  A METAR («Santiago/Labacolla (METAR)») is that same airport. */
export function officialPlace({ id, name }: { id: string; name: string }): { place: string; airport: boolean } {
  const words = name.replace(/\/.*$/, '').trim().toLowerCase().split(/\s+/);
  const named = words.length > 1 && words[words.length - 1] === 'aeropuerto';
  const airport = named || id.startsWith('metar_');
  const place = (named ? words.slice(0, -1) : words)
    .map((w, i) => (i > 0 && SMALL_WORDS.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
    .replace(/^Santiago de Compostela$/, 'Santiago');
  return { place, airport };
}

/**
 * Build UnifiedAlert[] from maritime fog assessment.
 * Only emits alerts if risk is riesgo or above.
 */
export function buildMaritimeFogAlerts(
  buoys: BuoyReading[],
  stationReadings: Map<string, NormalizedReading>,
  stations: { id: string; lat: number; lon: number; altitude?: number | null }[],
  webcamFogDetected?: boolean,
  webcamFogCount?: number,
  webcamFogIds?: string[],
  fogSources?: { lat: number; lon: number; type: 'webcam' | 'station' | 'buoy'; id: string }[],
  regionalVisibility?: Map<string, { stationId: string; name: string; lat: number; lon: number; visibility: number; timestamp: Date; precipitating?: true }>,
  /** Camera sites that lost the horizon. Not used since 12-oct: a lost horizon at one site is still one
   *  camera; it stays in the call for the callers. */
  _webcamCriticalVisibilityCount?: number,
  /** Camera SITES (one per mast, webcamFogSites.ts) analysed in the last 30 min that saw no fog. */
  webcamClearCount?: number,
  /** For the station signature: the reading history and the cameras that see clear (signatureOptions). */
  signatureOpts?: { readingHistory?: Map<string, NormalizedReading[]>; clearCameras?: { lat: number; lon: number }[] },
): UnifiedAlert[] {
  const risk = assessMaritimeFogRisk(buoys, stationReadings, stations);

  // ── EVIDENCE-DRIVEN ALERT: kinds of evidence, not counts ─────────────────
  // Four kinds: OFFICIAL visibility (METAR/AEMET under 1 km, not in rain), CAMERA sites seeing fog,
  // the station SIGNATURE (saturated air with the sun blocked, at >= 2 sites near sea level) and the
  // PHYSICS (warm air over cold water, risk «alto», no rain). Many stations of one kind do not add up:
  // forty stations under the same low cloud are one reading, and their errors move together. Cameras
  // at two different sites do corroborate (a misted glass or a glare is local to its site).
  // Fires with: an official sensor alone; cameras at two sites; or two different kinds, except a
  // lone camera with the physics (one camera never confirms, 30-sep). The signature or the physics
  // alone never fire: replayed over 73 days, they held on almost every day.
  const sigNow = Date.now();
  const solarFogStations = detectFogBySolarSignature(stationReadings, stations, sigNow, regionalVisibility,
    signatureOptions(stationReadings, sigNow, signatureOpts?.readingHistory, signatureOpts?.clearCameras));
  const solarFogCount = solarFogStations.length;
  const sigSites = signatureSites(solarFogStations);
  const signature = sigSites >= 2;
  const cams = webcamFogCount ?? 0;

  // AEMET airport/coastal visibility <1km (ICAO fog). Each counts as 2 evidence units —
  // certified government sensors, strongest signal we have (even a single station
  // reporting fog is effectively confirmed). Uses regionalVisibility map (sector-
  // agnostic) — the 8 Galician AEMET stations that report `vis` sit outside most sector
  // radii but their data still matters for maritime fog propagation.
  const visFogStations: { id: string; vis: number; name: string }[] = [];
  if (regionalVisibility) {
    for (const v of regionalVisibility.values()) {
      // A low visibility the report itself puts down to rain is not fog evidence.
      if (v.visibility < 1 && !v.precipitating) visFogStations.push({ id: v.stationId, vis: v.visibility, name: v.name });
    }
  }
  const visFogCount = visFogStations.length;
  const hasOfficial = visFogCount > 0;
  const physicsAlto = risk.level === 'alto' && !activeRainVeto(stationReadings, regionalVisibility);
  const kinds = [hasOfficial, cams >= 1, signature, physicsAlto].filter(Boolean).length;
  const enoughEvidence = hasOfficial || cams >= 2
    || (cams >= 1 && signature) || (signature && physicsAlto) || (hasOfficial && kinds >= 2);
  if (enoughEvidence) {
    const camList = (webcamFogIds ?? []).slice(0, 3).join(', ');
    const parts: string[] = [];
    const thickestFirst = [...visFogStations].sort((a, b) => a.vis - b.vis);
    if (cams > 0) parts.push(`${cams} ${cams > 1 ? 'sitios con cámara ven' : 'sitio con cámara ve'} niebla${camList ? ` (${camList})` : ''}`);
    if (signature) {
      const avgHr = Math.round(solarFogStations.reduce((a, b) => a + b.humidity, 0) / solarFogCount);
      const avgSolar = Math.round(solarFogStations.reduce((a, b) => a + b.solar, 0) / solarFogCount);
      parts.push(`${sigSites} sitios a nivel del mar con el aire saturado y el sol tapado (HR ${avgHr} %, ${avgSolar} W/m²)`);
    }
    if (physicsAlto && risk.airWaterDelta != null) {
      parts.push(`aire ${risk.airWaterDelta >= 0 ? 'más templado que' : 'casi como'} el agua (ΔT ${risk.airWaterDelta >= 0 ? '+' : ''}${risk.airWaterDelta.toFixed(1)} °C${risk.sourceBuoy ? `, ${risk.sourceBuoy}` : ''})`);
    }
    if (hasOfficial) {
      const minVis = thickestFirst[0].vis;
      const names = thickestFirst.map(officialPlace).map((p) => (p.airport ? `el aeropuerto de ${p.place}` : p.place));
      const nameList = [...new Set(names)].slice(0, 2).join(' y ');
      parts.push(`Visibilidad de ${(minVis * 1000).toFixed(0)} m en ${nameList}`);
    }
    // Cameras alone (two sites) are not a certified sensor: «moderado». Three kinds together: critical.
    const camerasOnly = !hasOfficial && !signature && !physicsAlto;
    const critical = kinds >= 3;
    // Where, not only that there is some: seen from the whole of Galicia, «confirmada» sent people looking for it.
    // The place goes first: on a phone the end of the title is cut.
    const thickest = hasOfficial ? officialPlace(thickestFirst[0]) : null;
    const fogTitle = thickest && `Niebla en ${thickest.place} (${thickest.airport ? 'aeropuerto' : 'AEMET'})`;
    return [{
      id: 'maritime-fog-webcam',
      category: 'fog' as const,
      severity: camerasOnly ? 'moderate' as const : (critical ? 'critical' as const : 'high' as const),
      score: camerasOnly ? 50 : (critical ? 80 : 65),
      icon: 'fog' as const,
      title: fogTitle && cams > 0
        ? `${fogTitle} y vista en ${cams === 1 ? '1 cámara' : `${cams} cámaras`}`
        : fogTitle
        ? fogTitle
        // Only a certified sensor (AEMET here, METAR elsewhere) says «niebla» outright. Cameras are read
        // by an AI model and radiation is indirect: they make fog likely, so those titles say «probable».
        : cams > 0 && signature
        ? `Niebla probable (vista en ${cams === 1 ? '1 cámara' : `${cams} cámaras`} + radiación)`
        : cams > 0 ? `Niebla probable (vista en ${cams === 1 ? '1 cámara' : `${cams} cámaras`})`
        : 'Niebla probable en la costa',
      detail: parts.join(' · ') + (hasOfficial ? '. Medida por AEMET.' : '.'),
      urgent: critical,
      updatedAt: new Date(),
      confidence: hasOfficial ? 98 : (cams > 0 && signature ? 95 : 80),
      fogMeta: {
        type: 'advective' as const,
        windDir: null,
        windSpeed: null,
        spread: null,
        webcamConfirmed: cams > 0,
        sources: fogSources,
      },
    }];
  }

  if (risk.level === 'none') return [];
  if (activeRainVeto(stationReadings, regionalVisibility)) return [];

  // What the cameras say about the physics. A camera only gets here uncorroborated: two cameras,
  // or one plus a non-camera signal, already fired the evidence alert above. So a camera that sees
  // fog here is ONE camera on its own, and one camera never confirms. It used to raise this alert
  // to PELIGRO: on 30-sep a misted lens at Ons Praia, with the other eleven cameras clear, turned
  // «probable» into «NIEBLA MARÍTIMA INMINENTE». Over the previous 30 days that camera read fog in
  // 11 % of its images, 57 of 129 times with every other camera clear, mostly at sunrise and
  // sunset. Cameras that looked and saw no fog bring the alert down; a lone camera that sees fog
  // neither raises it nor outweighs them.
  //
  // And the physics alone is a RISK, not a probable fog: warm air over cold water with humid air holds
  // on most autumn nights (replayed over 73 days, «alto» on 44 nights). It reads «probable» only when a
  // camera sees fog and no fresh camera contradicts it. Cameras that were not looking (at night, or
  // with their gate closed) say nothing either way; until 12-oct they counted as «saw no fog», which
  // by accident is what kept the nights at «riesgo».
  const clearCams = webcamClearCount ?? 0;
  const cameraBacksIt = webcamFogDetected === true && clearCams === 0;
  if (risk.level === 'alto' && !cameraBacksIt) {
    risk.level = 'riesgo' as AlertLevel;
    risk.hypothesis += clearCams > 0 ? ' · Webcam no detecta niebla — rebajado' : ' · sin cámara que la vea — rebajado';
  }
  // Unless a camera backs it, the physics score is not a probability of fog: the detail says what the
  // cameras saw, or that nothing confirms it, instead of printing it.
  const camerasSawNone = clearCams > 0;

  const levelToScore: Record<AlertLevel, number> = {
    none: 0, riesgo: 35, alto: 60, critico: 85,
  };
  const score = levelToScore[risk.level];
  const severity = score >= 80 ? 'critical' : score >= 50 ? 'moderate' : score >= 25 ? 'info' : 'info';

  const deltaStr = risk.airWaterDelta !== null ? `ΔT ${risk.airWaterDelta.toFixed(1)}°C` : '';
  const buoyStr = risk.sourceBuoy ? ` (${risk.sourceBuoy})` : '';

  return [{
    id: 'maritime-fog',
    category: 'fog',
    severity: severity as 'info' | 'moderate' | 'high' | 'critical',
    score,
    icon: 'fog',
    title: risk.level === 'critico'
      ? 'NIEBLA MARÍTIMA INMINENTE'
      : risk.level === 'alto'
        ? 'Niebla marítima probable'
        : 'Riesgo de niebla marítima',
    detail: [
      `${deltaStr}${buoyStr}`,
      risk.humidity !== null ? `HR ${risk.humidity.toFixed(0)}%` : '',
      risk.isOnshore ? 'viento onshore' : risk.windDir !== null ? 'viento offshore' : '',
      camerasSawNone
        ? `${clearCams} ${clearCams === 1 ? 'sitio con cámara no la ve' : 'sitios con cámara no la ven'}`
        : cameraBacksIt ? `${risk.confidence}% confianza` : 'sin confirmar',
    ].filter(Boolean).join(' · '),
    urgent: risk.level === 'critico',
    updatedAt: new Date(),
    confidence: cameraBacksIt ? risk.confidence : undefined,
    fogMeta: {
      type: 'advective',
      windDir: risk.windDir ?? null,
      windSpeed: risk.windSpeed ?? null,
      spread: null,
      webcamConfirmed: false,
      sources: fogSources,
    },
  }];
}
