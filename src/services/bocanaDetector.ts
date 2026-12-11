/**
 * Bocana (terral/land breeze) detection for Rías Baixas.
 *
 * Validates with 14 days of buoy data (March 2026):
 *   - 8/13 days: Marín morning NE/E (30-140°) → afternoon SW (200-270°)
 *   - Rande ΔT (water-air) > +1.5°C correlates with bocana
 *   - Buoys: 5-17kt while land stations: 0-3kt
 *   - Peak season: April-May (13% of mornings)
 *   - Killed by clouds/rain (no solar motor)
 *
 * Pattern: overnight cooling → cold land air drains toward warmer sea
 *          → E/NE wind on water surface, from before sunrise to mid-morning
 *          → stops when sun heats land (reverses to sea breeze)
 *
 * Open-Meteo Archive does NOT capture bocana (10km grid too coarse).
 * Only real buoy data detects it.
 *
 * It NAMES the terral and never makes up a figure. It used to add «buoy - 2 kt» on top of a consensus
 * that already counts the buoys, on the assumption that land sat at 0-3 kt: on 4-nov 09:33 that gave
 * 11.9 kt with 5.9 at the stations and 6.8 at the Vigo buoy, and from 30-sep to 4-nov the figure beat
 * the measured gust in 426 of 492 boosted cycles. Now the most a terral can do is show what the Vigo
 * buoy measures.
 */

import type { BuoyReading } from '../api/buoyClient';
import { solarElevationDeg } from './solarUtils';

// ── Types ────────────────────────────────────────────

export interface BocanaSignal {
  /** Whether bocana conditions are detected */
  active: boolean;
  /** Confidence 0-100% */
  confidence: number;
  /** Vigo buoy wind (kt) if it blows from land and is recent: the only figure the terral can show */
  localBuoyKt: number | null;
  /** Human-readable signal description */
  signal: string | null;
  /** Rande water-air delta */
  deltaT: number | null;
  /** Buoy wind that confirms bocana */
  buoyWindKt: number | null;
  /** Buoy wind direction */
  buoyDir: number | null;
}

// ── Constants ────────────────────────────────────────

/**
 * The terral is a morning wind: from 3 h before sunrise to 3 h after it, by the real sunrise of each day.
 * Until 11-dic-2026 it was 6-11 h of summer time all year, so in December it ran from 5 h to 10 h and the
 * cloud rule below read the dark before sunrise as cloud (terral review of 11-dic-2026, B).
 */
const WINDOW_BEFORE_SUNRISE_MS = 3 * 3_600_000;
const WINDOW_AFTER_SUNRISE_MS = 3 * 3_600_000;
/** No sun only means cloud once the sun has been up this long. */
const CLOUD_RULE_AFTER_SUNRISE_MS = 3_600_000;
/** Where the sun is measured from: the middle of the Ría de Vigo. */
const RIA_LAT = 42.24;
const RIA_LON = -8.72;

/**
 * Sunrise in the Ría de Vigo on the UTC day of `at` (upper limb at the horizon, refraction included).
 * In Galicia the sun rises between about 05:00 and 08:10 UTC all year, so the search stays inside that day.
 */
export function riaSunriseMs(at: number): number {
  const day = Math.floor(at / 86_400_000) * 86_400_000;
  for (let t = day + 3 * 3_600_000; t <= day + 11 * 3_600_000; t += 60_000) {
    if (solarElevationDeg(t, RIA_LAT, RIA_LON) >= -0.833) return t;
  }
  return day + 7 * 3_600_000;
}

/** Rande buoy station ID (has humidity/temp, no wind) */
const RANDE_ID = 1251;

/** Buoys that measure wind in/near Ría de Vigo */
const WIND_BUOY_IDS = new Set([3221, 3223]); // Vigo + Marín REDMAR
const WIND_BUOY_NAMES: Record<number, string> = { 3221: 'Vigo', 3223: 'Marín' };

/** The buoy on this water. Marín is another ría: it confirms a terral, it does not measure this one. */
const LOCAL_BUOY_ID = 3221;

/** A terral dies within the morning: an older reading no longer says what blows now. */
const LOCAL_BUOY_MAX_AGE_MIN = 45;

/** Bocana direction range: NE to ESE (land → sea) */
const BOCANA_DIR_MIN = 20;
const BOCANA_DIR_MAX = 140;

/** Minimum wind on buoy to confirm bocana */
const MIN_BUOY_WIND_MS = 2.0; // ~4kt

/** Minimum water-air temperature differential */
const MIN_DELTA_T = 1.5; // °C

/** Minimum Rande humidity for bocana */
const MIN_HUMIDITY = 65;

/** Solar radiation threshold — if available, confirms clear sky */
const MIN_SOLAR_RAD = 100; // W/m² (early morning value, lower than midday)

// ── Detector ─────────────────────────────────────────

/**
 * Detect bocana (morning terral) from buoy data.
 *
 * @param buoys - All available buoy readings
 * @param solarRad - Current solar radiation from nearest station (W/m²), null if unavailable
 * @param at - The instant (ms), defaults to now
 * @returns BocanaSignal with detection result
 */
export function detectBocana(
  buoys: BuoyReading[],
  solarRad: number | null = null,
  at: number = Date.now(),
): BocanaSignal {
  const sunrise = riaSunriseMs(at);
  const noSignal: BocanaSignal = {
    active: false, confidence: 0, localBuoyKt: null,
    signal: null, deltaT: null, buoyWindKt: null, buoyDir: null,
  };

  // ── Time gate: around sunrise ──────────────────────
  if (at < sunrise - WINDOW_BEFORE_SUNRISE_MS || at > sunrise + WINDOW_AFTER_SUNRISE_MS) {
    return noSignal;
  }

  // ── Find Rande buoy (temperature + humidity) ───────
  const rande = buoys.find(b => b.stationId === RANDE_ID);
  if (!rande) return noSignal;

  const waterTemp = rande.waterTemp;
  const airTemp = rande.airTemp;
  const humidity = rande.humidity;

  // Need both temps to compute differential
  if (waterTemp == null || airTemp == null) return noSignal;

  const deltaT = waterTemp - airTemp;

  // ── ΔT check: water must be warmer than air ────────
  if (deltaT < MIN_DELTA_T) return noSignal;

  // ── Humidity check ─────────────────────────────────
  if (humidity != null && humidity < MIN_HUMIDITY) return noSignal;

  // ── Find wind buoy confirming E/NE direction ───────
  let bestBuoyWind = 0;
  let bestBuoyDir: number | null = null;
  let bestBuoyId: number | null = null;
  let buoyConfirmed = false;
  let localBuoyKt: number | null = null;

  for (const b of buoys) {
    if (!WIND_BUOY_IDS.has(b.stationId)) continue;
    if (b.windSpeed == null || b.windDir == null) continue;

    const dir = b.windDir;
    const isBocanaDir = dir >= BOCANA_DIR_MIN && dir <= BOCANA_DIR_MAX;

    if (
      isBocanaDir && b.stationId === LOCAL_BUOY_ID
      && at - new Date(b.timestamp).getTime() <= LOCAL_BUOY_MAX_AGE_MIN * 60_000
    ) {
      localBuoyKt = b.windSpeed * 1.94384;
    }

    if (isBocanaDir && b.windSpeed > bestBuoyWind) {
      bestBuoyWind = b.windSpeed;
      bestBuoyDir = dir;
      bestBuoyId = b.stationId;
      buoyConfirmed = b.windSpeed >= MIN_BUOY_WIND_MS;
    }
  }

  // ── Compute confidence ─────────────────────────────
  let confidence = 0;

  // ΔT contribution (30%): +1.5° = 15%, +3° = 30%
  const deltaTScore = Math.min(deltaT / 3, 1) * 30;
  confidence += deltaTScore;

  // Humidity contribution (20%): 65% = 10%, 85%+ = 20%
  if (humidity != null) {
    const humScore = Math.min((humidity - 60) / 25, 1) * 20;
    confidence += Math.max(humScore, 0);
  }

  // Buoy wind confirmation (35%): 4kt = 17%, 8kt+ = 35%
  if (buoyConfirmed && bestBuoyDir != null) {
    const buoyKt = bestBuoyWind * 1.94384;
    const buoyScore = Math.min(buoyKt / 8, 1) * 35;
    confidence += buoyScore;
  }

  // Solar/cloud check (15%): clear sky boosts confidence
  if (solarRad != null) {
    if (solarRad >= MIN_SOLAR_RAD) {
      confidence += 15; // Clear sky confirmed
    } else if (solarRad < 50 && at >= sunrise + CLOUD_RULE_AFTER_SUNRISE_MS) {
      // No sun an hour after sunrise = cloud, no thermal motor. Before that it is only the dark.
      confidence = Math.min(confidence, 30);
    }
  } else {
    // No solar data — give half credit (assume possible)
    confidence += 7;
  }

  confidence = Math.round(Math.min(confidence, 100));

  // ── Threshold: need >40% confidence to activate ────
  if (confidence < 40) return noSignal;

  const buoyKt = bestBuoyWind * 1.94384;

  // ── Build signal description ───────────────────────
  const dirStr = bestBuoyDir != null ? `${Math.round(bestBuoyDir)}°` : 'E/NE';
  // Only the buoy on this water gives a figure: Marín is another ría and, with terral, measures about
  // twice what blows here, so the card would read «CALMA 5 kt · 11 kt en boya de Marín».
  const confirmedHere = bestBuoyId === LOCAL_BUOY_ID;
  const signal = !buoyConfirmed
    ? `Terral probable (ΔT ${deltaT.toFixed(1)}°C, hum ${humidity ?? '?'}%)`
    : confirmedHere
      ? `Terral ${dirStr} detectado (${Math.round(buoyKt)}kt en boya de ${WIND_BUOY_NAMES[LOCAL_BUOY_ID]}, ΔT ${deltaT.toFixed(1)}°C)`
      : `Terral ${dirStr} detectado (lo confirma ${WIND_BUOY_NAMES[bestBuoyId ?? 0] ?? 'otra boya'}, otra ría; ΔT ${deltaT.toFixed(1)}°C)`;

  return {
    active: true,
    confidence,
    localBuoyKt,
    signal,
    deltaT,
    buoyWindKt: buoyConfirmed ? Math.round(buoyKt) : null,
    buoyDir: bestBuoyDir,
  };
}

/** The wind to show with a terral: the consensus, or the Vigo buoy if it measures more. Nothing added. */
export function bocanaFigureKt(consensusKt: number, signal: BocanaSignal): number {
  return signal.active ? Math.max(consensusKt, signal.localBuoyKt ?? 0) : consensusKt;
}
