/**
 * Types for agricultural alerts ("Campo"), wind roses, and best-days search.
 */

// ── Alert levels ─────────────────────────────────────────

export type AlertLevel = 'none' | 'riesgo' | 'alto' | 'critico';

// ── Frost alert ──────────────────────────────────────────

export interface FrostAlert {
  level: AlertLevel;
  /** Minimum forecasted temperature (°C) */
  minTemp: number | null;
  /** ISO window when frost risk is highest */
  timeWindow: { from: Date; to: Date } | null;
  /** Cloud cover during the risk window (%) */
  cloudCover: number | null;
  /** Wind speed during the risk window (m/s) */
  windSpeed: number | null;
}

// ── Rain / hail alert ────────────────────────────────────

export interface RainAlert {
  level: AlertLevel;
  /** Max precipitation in any single hour (mm) */
  maxPrecip: number;
  /** Max precipitation probability (%) */
  maxProbability: number;
  /** Accumulated rain in next 6 hours (mm) */
  rainAccum6h: number;
  /** Hail risk detected (CAPE > 1000 + heavy precip) */
  hailRisk: boolean;
  /** When the first significant rain (>0.5mm && >50% prob) is expected */
  firstRainAt: Date | null;
  /** Hours until first significant rain */
  hoursUntilRain: number | null;
}

// ── Fog / dew point alert ────────────────────────────────

export interface FogAlert {
  level: AlertLevel;
  /** Current dew point (°C), from real station data */
  dewPoint: number | null;
  /** Dew point spread: temp - dewPoint (°C). Smaller → closer to fog. */
  spread: number | null;
  /** Spread trend over last hours: negative = converging → fog likely */
  spreadTrend: number | null; // °C/h
  /** Estimated time when spread could reach 0 (fog forms), null if diverging */
  fogEta: Date | null;
  /** Current humidity (%) */
  humidity: number | null;
  /** Current wind speed (m/s) — calm favors fog */
  windSpeed: number | null;
  /** Confidence in the prediction (0-100) based on data quality/quantity */
  confidence: number;
  /** Human-readable hypothesis */
  hypothesis: string;
}

// ── Combined field alerts ────────────────────────────────

export interface FieldAlerts {
  frost: FrostAlert;
  rain: RainAlert;
  fog: FogAlert;
}
