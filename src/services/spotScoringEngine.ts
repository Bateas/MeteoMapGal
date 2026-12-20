/**
 * Spot-based sailing scoring engine for Rías Baixas + Embalse.
 *
 * Each spot gets its own verdict based on:
 *   - Nearby station wind consensus (filtered by spot radius + preferred stations)
 *   - Buoy wave conditions (per-spot wave relevance)
 *   - Wind pattern recognition (thermal, nortada, virazón detection)
 *   - Safety hard gates (max wind, max wave height)
 *
 * 5-level verdict system calibrated to real sailing experience:
 *   calm    (<6kt)  — nobody sails
 *   light   (6-8kt) — marginal, not worth it
 *   sailing (8-12kt)— racers maybe, casual no
 *   good    (12-18kt)— good day for everyone
 *   strong  (18+kt) — experts only
 *
 * Philosophy: Coastal sailing decisions are WIND + WAVE. The key question
 * is "¿merece la pena preparar el barco?"
 */

import { localWaveHeight } from './spotWaveLocal';
import type { NormalizedStation, NormalizedReading } from '../types/station';
import type { BuoyReading } from '../api/buoyClient';
import { BUOY_COORDS_MAP } from '../api/buoyClient';
import type { SailingSpot, SpotId } from '../config/spots';
import { patternHours, getSpotsForSector } from '../config/spots';
import { madridHour, sunHour } from './localTime';
import { msToKnots, degToCardinal8, angleDifference, windStep } from './windUtils';
import { isBuoyFresh, isLandStationCopy, isOpenWaterWind, LAND_STATION_BUOY_COPIES, BUOY_STALE_MAX_MIN, BUOY_WAVE_MAX_MIN } from './buoyUtils';
import { fastDistanceKm, computeBearing } from './idwInterpolation';
import { STALE_THRESHOLD_MIN } from '../config/constants';
import type { TeleconnectionIndex } from '../api/naoClient';
import { analyzeSpotWindTrend, type WindTrend } from './windTrendService';
import { detectBocana, bocanaFigureKt } from './bocanaDetector';
import { predictCesantesCanalization, computeInteriorSolar, freshPortWind, PORT_VIGO_STATION_ID, type CesantesPrediction } from './cesantesCanalizationDetector';
import { assessRainVeto, type RainVeto } from './rainVeto';
import { assessSynopticRegime, type RegimeVeto, type UpperWind } from './synopticRegime';
import { precipSamplesFromHistory, type PrecipSample } from './precipSemantics';
import { getStationBiasAt } from '../config/stationBiases';
import { instrumentExcluded, keepOnePerInstrument } from '../config/stationCopies';
import { isDirVariable } from '../config/verdictStyles';
import { settleVerdict, verdictRank, VERDICT_CLEAR_MARGIN_KT, type VerdictHoldState } from './verdictHold';

/** Spots of the inland sector: the offshore-aloft veto (synopticRegime.ts) was measured on the coast only. */
const INLAND_SPOT_IDS = new Set<string>(getSpotsForSector('embalse').map((s) => s.id));

// ── Types ────────────────────────────────────────────────────

export type SpotVerdict = 'calm' | 'light' | 'sailing' | 'good' | 'strong' | 'unknown';

/** Individual station/buoy contribution to wind consensus */
export interface WindContribution {
  name: string;
  source: 'aemet' | 'meteogalicia' | 'meteoclimatic' | 'wunderground' | 'netatmo' | 'skyx' | 'ipma' | 'buoy';
  speedKt: number;
  dir: string | null;
  distKm: number;
  /** Percentage of total weight this source contributed (0-100) */
  weightPct: number;
  /** Minutes since the reading was taken, when known: the card says it when an old reading
   *  carries the figure (spotFigureAge). */
  ageMin?: number;
}

export interface SpotWindConsensus {
  stationCount: number;
  avgSpeedKt: number;
  /** The weighted mean BEFORE the per-spot calibration and the consensus bonus.
   *  Only the sanity checks on the instruments should use this: whether a gust
   *  looks like a broken anemometer is a fact about the sensor, and must not
   *  depend on a constant written for the spot. */
  rawAvgSpeedKt: number;
  dominantDir: string;
  /** Consensus wind direction in degrees (for arrow display) */
  dirDeg: number;
  /** How well the sources agree on the direction, 0-1 (length of the weighted mean vector).
   *  Null when no source reports a direction. */
  dirSteadiness?: number | null;
  /** Matched wind pattern name, if any */
  matchedPattern: string | null;
  /** Individual station/buoy contributions, sorted by weight descending */
  contributions: WindContribution[];
}

export interface SpotWaveConditions {
  /** Significant wave height (m) — from nearest buoy */
  waveHeight: number | null;
  /** Peak wave period (s) */
  wavePeriod: number | null;
  /** Wave direction (degrees) */
  waveDir: number | null;
  /** Source buoy name */
  sourceBuoy: string | null;
  /** The sea AT the spot (spotWaveLocal.ts): SWAN there, or the buoy times the spot factor.
   *  The hard gate decides on this, never on the open-ocean buoy alone. Absent = as the buoy. */
  localHeight?: number | null;
  localSource?: 'swan' | 'estimate' | 'buoy' | null;
}

/** Thermal context for spots with thermalDetection: true */
export interface SpotThermalContext {
  deltaT: number | null;
  thermalProbability: number;
  windWindow: { startHour: number; endHour: number; avgSpeedKt: number; dominantDir: string } | null;
  atmosphere: { cloudCover: number | null; cape: number | null };
  bestTendency: string;
  hasStormAlert: boolean;
  rainProbability: number | null;
}

export interface SpotScore {
  spotId: SpotId;
  spotName: string;
  verdict: SpotVerdict;
  score: number; // 0-100
  summary: string;
  /** What the card adds to its head: the reason alone, without the state, the figure, the sources or the
   *  water, which are all on the same card. Absent on a hard gate, whose summary is the message. */
  reason?: string;
  wind: SpotWindConsensus | null;
  waves: SpotWaveConditions | null;
  /** Water temperature from nearest buoy */
  waterTemp: number | null;
  /** Air temperature from nearest station (°C) */
  airTemp: number | null;
  /** Humidity from nearest station (%) */
  humidity: number | null;
  /** Wind chill / thermal sensation (°C) — when T<10°C and wind>4.8km/h */
  windChill: number | null;
  /** Heat index / thermal sensation (°C) — when T>27°C and HR>40% */
  heatIndex: number | null;
  /** Consensus wind direction in degrees (for arrow display) */
  windDirDeg: number | null;
  /** Hard gate that triggered calm/nogo, if any */
  hardGateTriggered: string | null;
  /** Which limit it was. 'wave' keeps the verdict 'strong' (order and styles unchanged) but every
   *  surface must name the SEA, not the wind: «FUERTE 4kt» at Cíes was a 3 m swell at Silleiro. */
  hardGateKind: 'wind' | 'wave' | null;
  /** Thermal context — only for spots with thermalDetection: true */
  thermal: SpotThermalContext | null;
  /** Active storm alert — applies to ALL spots in the sector */
  hasStormAlert: boolean;
  /** True when thermal boost was applied (land stations underestimate water wind) */
  thermalBoosted: boolean;
  /** Effective wind speed that drove the verdict (kt). Equals wind.avgSpeedKt
   *  unless a boost/override applied (thermal, canalization, bocana). Used by
   *  SpotMarker so the displayed kt stays coherent with the verdict color. */
  effectiveWindKt: number | null;
  /** Scoring confidence: 'high' (3+ sources), 'medium' (2), 'low' (1 or only land) */
  scoringConfidence: 'high' | 'medium' | 'low';
  /** Cold-load readiness gate (O3): true when the verdict was computed from an
   *  input set too thin to trust — the sector's reading set is still clearly
   *  partial (F5 / shared ?spot= deep-link / sector switch, sources arriving in
   *  waves) AND fewer than 2 wind sources reached this spot's consensus.
   *  UI contract (marker=popup coherence): SpotMarker and SpotPopup read THIS
   *  flag from THIS score and render a neutral "calculando" state instead of
   *  the verdict/kt. Never true for surf spots (wave-based verdict, separate
   *  pipeline) nor when a hard safety gate triggered (danger always renders). */
  provisional: boolean;
  /** Wind trend from reading history (30min window) */
  windTrend: WindTrend | null;
  /** Max wind gust from nearby stations (kt) */
  gustKt: number | null;
  /** The gust of an hourly station too late to be the gust of now, shown apart with its hour
   *  (lateHourlyGust). Decides nothing. Absent on scores built elsewhere. */
  lateHourlyGust?: LateHourlyGust | null;
  /** Dew point from nearest buoy (°C) — Rande/ObsCosteiro */
  dewPoint: number | null;
  /** Buoy humidity precursor signal (bruma pattern) */
  humiditySignal: string | null;
  /** Virtual potential temperature gradient: +K=land warmer (virazon), -K=land cooler (bocana) */
  thetaVGradient: number | null;
  /** Rain at the spot's stations that vetoes the thermal breeze. Only computed for the
   *  spots with a canalization detector (Cesantes); null elsewhere. */
  rainVeto?: RainVeto | null;
  /** A front coming in aloft (850 hPa, synopticRegime.ts). Vetoed = no thermal boost of
   *  any kind for any spot: what the stations measure is what comes in. Null = no data. */
  regimeVeto?: RegimeVeto | null;
  /** The canalization detector's output as the engine computed it (Cesantes). The popup
   *  reads it from here instead of running the detector a second time. */
  channeling?: CesantesPrediction | null;
  /** The canalization's figure when it would have been applied: since v2.196.0 a «posible brisa»
   *  band next to the measured wind, never the verdict. A recent field report can cancel it on
   *  the card (canalizationBand). Null or absent = no band. */
  channelingPossibleKt?: number | null;
  /** The morning terral detector (bocanaDetector.ts) on the spots that run it, as it decided this cycle:
   *  stored by the server with each score so it can be judged later. Null = it did not run. */
  bocana?: { active: boolean; confidence: number } | null;
  computedAt: Date;
}

// ── Station Selection ────────────────────────────────────────

/**
 * Select stations relevant to a spot.
 * Priority: preferred stations first, then any station within spot radius.
 */
function selectStationsForSpot(
  spot: SailingSpot,
  stations: NormalizedStation[],
  readings: Map<string, NormalizedReading>,
  lateSources: Map<string, number> = new Map(),
): { station: NormalizedStation; reading: NormalizedReading; distKm: number }[] {
  const result: { station: NormalizedStation; reading: NormalizedReading; distKm: number }[] = [];
  const [spotLon, spotLat] = spot.center;
  const preferredSet = new Set(spot.preferredStations);
  // Per-spot exclusion: a station that's fine elsewhere but misrepresents THIS
  // spot (e.g. Cangas MG underreads Liméns, which has its own N-channeled wind).
  // Removed at the source so wind/thermal/airTemp/gust all ignore it for this spot.
  const excludeSet = new Set(spot.excludeStations ?? []);

  const now = Date.now();

  for (const s of stations) {
    if (instrumentExcluded(s.id, excludeSet)) continue;
    const reading = readings.get(s.id);
    if (!reading) continue;
    if (reading.windSpeed === null) continue; // Direction is optional (SkyX, some Netatmo)

    // Skip stale readings — prevents offline stations from dragging consensus.
    // The gate is PER SOURCE (see SOURCE_CADENCE_MIN): a flat 30min threshold
    // silently excluded every AEMET station from every spot, forever, because
    // an hourly network is never that fresh.
    const ageMin = (now - reading.timestamp.getTime()) / 60_000;
    if (ageMin > staleGateForStation(s.id) && !keptWithLateSource(s.id, ageMin, lateSources.get(sourceOf(s.id)))) continue;

    const distKm = fastDistanceKm(s.lat, s.lon, spotLat, spotLon);
    const isPreferred = preferredSet.has(s.id);

    // Include if preferred OR within spot radius
    if (isPreferred || distKm <= spot.radiusKm) {
      result.push({ station: s, reading, distKm });
    }
  }

  // The same anemometer under two networks counts once (config/stationCopies.ts): the primary
  // is kept unless the copy is newer by more than one cycle, and the copy stands in when the
  // primary is stale or missing.
  return keepOnePerInstrument(result, (r) => r.station.id, (r) => r.reading.timestamp.getTime(), sourceCadenceMin);
}

/** The publishing cycle of a station's network, in minutes. */
export function sourceCadenceMin(stationIdOrSource: string): number {
  return SOURCE_CADENCE_MIN[sourceOf(stationIdOrSource)] ?? DEFAULT_CADENCE_MIN;
}

/**
 * Select buoy readings relevant to a spot.
 *
 * `maxAgeMin` defaults to the strict wind-scale gate. Callers that consume a
 * slower-moving field (waves) pass a wider window — see BUOY_WAVE_MAX_MIN.
 */
function selectBuoysForSpot(
  spot: SailingSpot,
  buoys: BuoyReading[],
  maxAgeMin: number = BUOY_STALE_MAX_MIN,
): { buoy: BuoyReading; distKm: number; lat: number; lon: number }[] {
  const [spotLon, spotLat] = spot.center;
  const preferredSet = new Set(spot.preferredBuoys);
  const result: { buoy: BuoyReading; distKm: number; lat: number; lon: number }[] = [];

  for (const b of buoys) {
    const coords = BUOY_COORDS_MAP.get(b.stationId);
    if (!coords) continue;

    // Freshness gate (BUOY_STALE_MAX_MIN, shared with maritimeFogService): a
    // 3-6h-old marine reading at the x1.5 over-water exposure boost could
    // otherwise dominate a sheltered spot's consensus and hold a stale
    // "good/strong" verdict against fresh, calm land stations (O3).
    if (!isBuoyFresh(b, maxAgeMin)) continue;

    const distKm = fastDistanceKm(coords.lat, coords.lon, spotLat, spotLon);
    const isPreferred = preferredSet.has(b.stationId);

    // Include preferred buoys regardless of distance, or within 30km
    if (isPreferred || distKm <= 30) {
      result.push({ buoy: b, distKm, lat: coords.lat, lon: coords.lon });
    }
  }

  // Sort by distance
  result.sort((a, b) => a.distKm - b.distKm);
  return result;
}

// ── Source Quality Multipliers ────────────────────────────────
// Official agencies > curated amateur > consumer PWS
// Applied to IDW weighting in consensus — AEMET/MG readings "out-vote" nearby WU/Netatmo

const SOURCE_QUALITY: Record<string, number> = {
  aemet: 1.0,           // calibrated professional instruments
  meteogalicia: 1.0,    // calibrated professional instruments
  meteoclimatic: 0.85,  // amateur but curated network, good placement
  wunderground: 0.7,    // variable quality, placement unknown
  netatmo: 0.6,         // consumer devices, often building-mounted
  skyx: 0.6,            // single consumer device
  // Portugal's national met service: WMO-standard stations, anemometer at
  // 10m, the peer of AEMET across the border. What it lacks is resolution,
  // not calibration: direction comes in 8 classes (45°) and there is no gust
  // field. That is a reporting limit, so it does not buy a lower weight here;
  // the hourly cadence already costs it weight through freshnessMulFor.
  ipma: 1.0,
};

/**
 * How often each network actually publishes, in minutes, with its own lag
 * folded in. MEASURED against production on 20-Aug: Wunderground 4-6 min,
 * Netatmo 5-6, MeteoGalicia 17, Meteoclimatic 18-28, AEMET 64-89 (hourly, and
 * it can publish up to two hours behind).
 *
 * This exists because a single absolute age threshold asks every network the
 * wrong question. A 25-minute-old Meteoclimatic reading is PUNCTUAL; a
 * 25-minute-old Wunderground has missed five cycles and its station is
 * probably offline. Judging both by the same stopwatch reads "late" off the
 * publication schedule instead of off the sensor.
 *
 * The cost of getting this wrong was not a rounding error. With a flat 30-min
 * gate, AEMET readings — which are never younger than that — were dropped from
 * every spot consensus in both sectors, permanently. At Castrelo that meant
 * `aemet_1701X`, 1.7km from the water, listed in `preferredStations`, and the
 * station the thermal engine was validated on, never once contributed. Its
 * PREFERRED_EXPOSURE_BOOST was dead code. On 19-Aug the app reported CALMA at
 * 4-6kt for nine hours while that station measured a steady 8-12.2kt.
 *
 * `buoyFreshness` in the ingestor already reasoned exactly this way about
 * PORTUS. The idea was right and was only ever applied to buoys.
 *
 * IPMA, measured on 21-Sep: rows exactly 60 min apart for 22 hours in a row,
 * and the HH:00 observation is published around HH+1:31 (feed Last-Modified),
 * so a healthy reading is 31-91 min old when we read it. Without an entry it
 * fell to the 10-min default and its 40-min gate threw it away for most of
 * every hour.
 */
const SOURCE_CADENCE_MIN: Record<string, number> = {
  aemet: 60,           // hourly, and published with up to 2h of lag
  meteogalicia: 10,
  meteoclimatic: 30,
  wunderground: 5,
  netatmo: 10,
  skyx: 10,
  ipma: 60,            // hourly, published ~30 min after the next hour starts
};

const DEFAULT_CADENCE_MIN = 10;

/** Beyond this many missed cycles a station is not late, it is gone. */
const STALE_CYCLES = 3;

/** How old a reading from this source may be before we stop believing it. */
export function staleGateMinFor(stationIdOrSource: string): number {
  const source = sourceOf(stationIdOrSource);
  const cadence = SOURCE_CADENCE_MIN[source] ?? DEFAULT_CADENCE_MIN;
  // One cycle of slack on top, so a reading that arrives a little late is not
  // thrown away for it. AEMET lands at 60*3 + 60 = 240min, which covers its
  // hourly cycle plus the two hours of publication lag it is documented to
  // have, and still drops a station that has genuinely stopped. IPMA lands on
  // the same 240min.
  return cadence * STALE_CYCLES + cadence;
}

/**
 * A 10-minute station that drops to one reading an hour is hourly while it lasts, not gone. On the
 * night of 18-dic MeteoGalicia sent A Lanzada (mg_19069) once an hour for 16 hours, 10-21 min late,
 * and Ons the same from 23 h. The 40-min gate above counted each reading for about 25 minutes of its
 * hour: for the rest the spot showed «BUENO 13-14 kt» while the station measured 21-24 (108 cycles,
 * 100 of them open, 25 jumps of 6 kt or more, measured by replaying each cycle).
 * The engine remembers when it last saw each station's reading change. A station whose last change
 * came HOURLY_MODE_GAP_MIN to HOURLY_MODE_GAP_MAX_MIN after the one before keeps its reading up to
 * HOURLY_MODE_GATE_MIN, an hour plus the lag. The next 10-minute reading ends it; a station that
 * stops after an hourly reading still leaves at 90 min. Its weight is not touched: an hour-old wind
 * still weighs what an hour-old reading of a 10-minute network weighs (freshnessMulFor).
 * The memory lives in the module, so the map and the server each keep their own: after a reload or a
 * restart the first hourly reading is judged as before, and hourly mode starts with the second.
 */
export const HOURLY_MODE_GAP_MIN = 45;
export const HOURLY_MODE_GAP_MAX_MIN = 80;
export const HOURLY_MODE_GATE_MIN = 90;
const CADENCE_MEMORY_MS = 6 * 3_600_000;
const CADENCE_MEMORY_PRUNE_AT = 3000;
const stationCadence = new Map<string, { lastMs: number; gapMin: number | null; seenMs: number }>();

/** Note each station's reading time, to tell a 10-minute station that has gone hourly. */
export function noteReadingTimes(readings: Map<string, NormalizedReading>, nowMs: number): void {
  for (const [id, r] of readings) {
    if (sourceCadenceMin(id) >= 60) continue;
    const t = r.timestamp.getTime();
    if (!Number.isFinite(t)) continue;
    const prev = stationCadence.get(id);
    if (!prev) stationCadence.set(id, { lastMs: t, gapMin: null, seenMs: nowMs });
    else if (t > prev.lastMs) stationCadence.set(id, { lastMs: t, gapMin: (t - prev.lastMs) / 60_000, seenMs: nowMs });
    else prev.seenMs = nowMs;
  }
  if (stationCadence.size > CADENCE_MEMORY_PRUNE_AT) {
    for (const [id, e] of stationCadence) if (nowMs - e.seenMs > CADENCE_MEMORY_MS) stationCadence.delete(id);
  }
}

/** Whether a 10-minute station's last reading came about an hour after the one before. */
export function inHourlyMode(stationId: string): boolean {
  const gap = stationCadence.get(stationId)?.gapMin;
  return gap != null && gap >= HOURLY_MODE_GAP_MIN && gap <= HOURLY_MODE_GAP_MAX_MIN;
}

/** The stale gate of one station: its network's, or HOURLY_MODE_GATE_MIN while it reports hourly. */
export function staleGateForStation(stationId: string): number {
  const gate = staleGateMinFor(stationId);
  return inHourlyMode(stationId) ? Math.max(gate, HOURLY_MODE_GATE_MIN) : gate;
}

/** Tests only. */
export function __resetStationCadenceForTests(): void {
  stationCadence.clear();
}

/**
 * A whole network late at once is late, not gone. Since 28-oct MeteoGalicia keeps answering its
 * 10-min feed on working mornings, with all its stations, but the same old record for 30-90 min.
 * Its stations then crossed the gate above together and left the consensus, and the figure jumped
 * with no change of wind: Cesantes 3-nov 08:30, 8 stations and 5.1 kt, then 4 and 10.8 kt (BUENO on
 * the map and in Telegram), 7 again at 09:10 when the feed came back. A station of such a source
 * stays while it reported at the source's last record, up to LATE_SOURCE_MAX_MIN, with the weight
 * its age already costs it (freshnessMulFor). Only a network counts (LATE_SOURCE_MIN_STATIONS): a
 * single station that stops, like SkyX, is gone.
 */
export const LATE_SOURCE_MIN = 30;
export const LATE_SOURCE_MAX_MIN = 120;
export const LATE_SOURCE_MIN_STATIONS = 5;

/** Minutes since the newest reading of each source that has LATE_SOURCE_MIN_STATIONS or more. */
export function lateSourceAges(readings: Map<string, NormalizedReading>, nowMs: number): Map<string, number> {
  const newest = new Map<string, number>();
  const count = new Map<string, number>();
  for (const [id, r] of readings) {
    const t = r.timestamp.getTime();
    if (!Number.isFinite(t)) continue;
    const source = sourceOf(id);
    count.set(source, (count.get(source) ?? 0) + 1);
    if (t > (newest.get(source) ?? -Infinity)) newest.set(source, t);
  }
  const ages = new Map<string, number>();
  for (const [source, t] of newest) {
    if ((count.get(source) ?? 0) >= LATE_SOURCE_MIN_STATIONS) ages.set(source, (nowMs - t) / 60_000);
  }
  return ages;
}

/** Whether a reading past its stale gate stays because its whole source is late (see above). */
export function keptWithLateSource(stationIdOrSource: string, ageMin: number, sourceAgeMin: number | undefined): boolean {
  if (sourceAgeMin == null || sourceAgeMin < LATE_SOURCE_MIN || ageMin > LATE_SOURCE_MAX_MIN) return false;
  const cadence = SOURCE_CADENCE_MIN[sourceOf(stationIdOrSource)] ?? DEFAULT_CADENCE_MIN;
  return ageMin - sourceAgeMin <= cadence;
}

/**
 * Weight decay by MISSED CYCLES rather than by minutes, so being hourly is not
 * itself a penalty. A punctual AEMET reading still weighs less than a punctual
 * Wunderground one at the same distance — an hour-old wind is an hour old
 * whatever produced it — but it is no longer excluded outright.
 */
export function freshnessMulFor(stationIdOrSource: string, ageMin: number): number {
  const source = sourceOf(stationIdOrSource);
  const cadence = SOURCE_CADENCE_MIN[source] ?? DEFAULT_CADENCE_MIN;
  const cycles = Math.max(0, ageMin) / cadence;
  if (cycles <= 1) return 1.0;
  if (cycles <= 2) return 0.85;
  if (cycles <= 3) return 0.7;
  return 0.5;
}

/**
 * An hourly reading describes the hour it was taken, not now. It is dropped from the wind
 * consensus when it is older than HOURLY_OUTDATED_MIN, at least FRESH_WITNESSES_MIN stations
 * reported in the last FRESH_WITNESS_MAX_MIN, and it is more than HOURLY_OUTLIVED_RATIO times
 * the STRONGEST of them: no fresh station sees even a third of it, so the wind it measured is
 * gone. The 3x is the same line the consensus already draws for a high outlier. Calm counts as
 * a witness (a fresh 0.6 kt measures now, though the consensus skips it below 1 kt).
 * 22-oct 19:47, Castrelo: Ribadavia's 18:00 value (17.3 kt, 107 min old, preferred at 1.7 km)
 * held NAVEG 9 kt while every fresh station read 0.6-5.4 kt.
 * Judged against the max, not the median: at Castrelo the fresh land stations under-read and
 * Ribadavia is usually the best witness, so demoting every old hourly reading (or comparing
 * with the median) cost Castrelo 0.04-0.74 kt of mean error on the field truths of 26-oct;
 * this rule left them unchanged. Without fresh witnesses (night, or only AEMET reporting) the
 * old reading always counts: an old wind beats none.
 */
const HOURLY_OUTDATED_MIN = 90;
const FRESH_WITNESS_MAX_MIN = 20;
const FRESH_WITNESSES_MIN = 2;
const HOURLY_OUTLIVED_RATIO = 3;

/**
 * Has this hourly-network reading outlived its hour? `freshWitnessKt` = the wind (kt, calm
 * included) of the spot's stations younger than FRESH_WITNESS_MAX_MIN.
 */
export function hourlyReadingOutlived(
  stationId: string, ageMin: number, speedKt: number, freshWitnessKt: number[],
): boolean {
  const cadence = SOURCE_CADENCE_MIN[sourceOf(stationId)] ?? DEFAULT_CADENCE_MIN;
  if (cadence < 60 || ageMin <= HOURLY_OUTDATED_MIN) return false;
  if (freshWitnessKt.length < FRESH_WITNESSES_MIN) return false;
  // Compared at the 0.1 kt the networks report, so m/s rounding cannot tip an exact 3x.
  const tenth = (kt: number) => Math.round(kt * 10) / 10;
  return tenth(speedKt) > HOURLY_OUTLIVED_RATIO * tenth(Math.max(1, ...freshWitnessKt));
}

/**
 * Once an hourly reading has been dropped for a spot, it stays dropped for its whole life.
 * The fresh witnesses come and go cycle by cycle (a MeteoClimatic station reports every 15 min
 * and is «fresh» in some cycles and not in others), so judging the same reading again every
 * 5 min made it enter and leave the consensus. 19-dic, Castrelo: Ribadavia's 15.9 kt was out at
 * 05:45 (strongest fresh witness 4.1 kt) and in at 05:50 (a fresh 8.6 kt), and the spot jumped
 * CALMA 6 kt <-> BUENO 16 kt 17 times from 03:40 to 06:05 (104 of 353 cycles that day); an
 * approximate replay of that night cut the changes from 33 to 7.
 * Only «dropped» is remembered: a reading that still counts is asked again every cycle, so it
 * can leave once the fresh stations calm down (the 22-oct case this rule exists for) but can
 * never come back, and a spot changes at most once per reading. Remembering «counts» too would
 * freeze a lucky first cycle for up to 2.5 h (an AEMET reading lives 240 min).
 * The key carries the value, so a reading the source corrects is judged afresh, and so is a new
 * reading of the station. Per spot, because each spot has its own witnesses. The memory lives in
 * the module, so the map and the server each keep their own (a reload or a restart judges again);
 * entries are dropped 6 h after the decision.
 */
const OUTLIVED_MEMORY_MS = 6 * 3_600_000;
const OUTLIVED_MEMORY_PRUNE_AT = 500;
const outlivedMemory = new Map<string, number>();

export function hourlyReadingOutlivedOnce(
  spotId: string, stationId: string, readingTimeMs: number,
  ageMin: number, speedKt: number, freshWitnessKt: number[], nowMs = Date.now(),
): boolean {
  const key = `${spotId}|${stationId}|${readingTimeMs}|${Math.round(speedKt * 10)}`;
  if (outlivedMemory.has(key)) return true;
  const outlived = hourlyReadingOutlived(stationId, ageMin, speedKt, freshWitnessKt);
  if (outlived && Number.isFinite(readingTimeMs)) {
    if (outlivedMemory.size >= OUTLIVED_MEMORY_PRUNE_AT) {
      for (const [k, atMs] of outlivedMemory) if (nowMs - atMs > OUTLIVED_MEMORY_MS) outlivedMemory.delete(k);
    }
    outlivedMemory.set(key, nowMs);
  }
  return outlived;
}

/** Tests only: forget every judged reading. */
export function __resetHourlyOutlivedMemoryForTests(): void {
  outlivedMemory.clear();
}

/**
 * The most a gust can plausibly reach on this coast. Above it, a cup
 * anemometer is throwing a spike rather than measuring weather — the SkyX has
 * produced peaks up to 97kt while its neighbours sat in single digits.
 *
 * Exported because the display side needs the same ceiling: when the popup
 * scales a gust by the channelling boost, a large multiplier on an already
 * gusty reading could otherwise print a number no station here has recorded.
 * One constant, so the two can never drift apart.
 *
 * 90, not 45 (29-sep): a front brought real gusts of 47-72 kt at Ons, Fisterra and the capes,
 * with gust factors of 1.3-1.8 over their own means, and 45 threw every one of them away. The
 * spike case is left to the per-source ratio (gustIsPlausible, and the ingestion QC).
 */
export const MAX_PLAUSIBLE_GUST_KT = 90;

// ── Spatial wind coherence constants (#63) ────────────────────
const BUOY_EXPOSURE_BOOST = 1.5;          // Buoys over water — inherently unobstructed
const PREFERRED_EXPOSURE_BOOST = 1.3;     // Manually vetted preferred stations
const BIAS_BLIND_PENALTY = 0.3;           // station reading FROM a documented-unreliable sector (stationBiases.ts)
const FREE_STREAM_MIN_COHERENCE = 0.8;    // resultant length of the buoy directions; below it they disagree

const DIR_AGREE_THRESHOLD = 60;           // degrees — direction "agreement"
const SPEED_RATIO_MIN = 0.35;            // min ratio for speed "agreement"
const SPEED_RATIO_MAX = 2.8;             // max ratio for speed "agreement"
const MIN_SPEED_CORROBORATION = 4;        // kt — ignore calm readings for coherence

const REGIONAL_COHERENCE_PCT = 0.6;       // 60% majority for regional coherence
const REGIONAL_COHERENCE_BOOST = 2.0;     // weight boost for agreeing majority
const REGIONAL_OUTLIER_PENALTY = 0.3;     // weight penalty for disagreeing minority

const BRACKET_BEARING_THRESHOLD = 120;    // degrees — min bearing separation for bracketing
const BRACKET_BOOST = 2.5;               // weight boost for bracketed pairs

const CORROBORATION_BOOST_2 = 1.5;        // 2 agreeing sources
const CORROBORATION_BOOST_3 = 2.0;        // 3+ agreeing sources
const PRO_CORROBORATION_EXTRA = 0.5;      // extra when high-quality sources agree

const LOW_OUTLIER_THRESHOLD = 0.35;       // ratio below weighted median (was 0.2)
const SEVERE_LOW_THRESHOLD = 0.15;        // near-zero — certainly broken/sheltered
const LOW_OUTLIER_PENALTY = 0.3;          // (was 0.4)
const SEVERE_LOW_PENALTY = 0.1;           // near-zero weight

// ── Cold-load readiness gate (provisional verdicts, O3) ───────
const PROVISIONAL_MIN_WIND_SOURCES = 2;   // <2 wind contributions = thin consensus
const PROVISIONAL_FRESH_RATIO = 0.4;      // <40% of stations with a fresh reading = clearly partial set
const PROVISIONAL_MIN_STATIONS = 8;       // ratio is meaningless for tiny station lists

/** Is a direction inside a clockwise arc from `from` to `to` (degrees, wrapping through north)? */
export function dirInArc(dir: number, from: number, to: number): boolean {
  const d = ((dir % 360) + 360) % 360;
  return from <= to ? d >= from && d <= to : d >= from || d <= to;
}

/** Weighted median — entries with higher weight (corroborated) set the reference */
function computeWeightedMedian(entries: { speedKt: number; weight: number }[]): number {
  const sorted = [...entries].sort((a, b) => a.speedKt - b.speedKt);
  const totalWeight = sorted.reduce((sum, e) => sum + e.weight, 0);
  let cumWeight = 0;
  for (const e of sorted) {
    cumWeight += e.weight;
    if (cumWeight >= totalWeight / 2) return e.speedKt;
  }
  return sorted[sorted.length - 1].speedKt;
}

/**
 * Stations statistically confirmed as sheltered/broken for WIND.
 * Criterion: avg_ratio < 0.20 vs Vigo/Silleiro buoys over 30 days
 * (effectively measures <20% of real wind = useless for scoring).
 * These stations still contribute temperature/humidity but are excluded
 * from wind consensus.
 *
 * Last audit: 2026-05-27 (30-day window vs buoy 3221+2248).
 * Audit method: ratio of station hourly avg vs buoy hourly avg, when
 * buoy_ms > 1.5 (monthly bias audit in the project notes).
 * Re-evaluate monthly.
 */
const WIND_BLACKLIST = new Set([
  // Vigo city — balcony/patio stations
  'wu_IVIGO51', 'wu_IVIGO54', 'wu_IVIGO48', 'wu_IVIGO73', 'wu_IVIGO61',
  'wu_IVIGO83', 'wu_IVIGO79', 'wu_IVIGO80', 'wu_IVIGO63',
  'wu_IPONTEVE11',  // Vigo-Coia
  'wu_IGAVIGO3',    // Vigo (avg 1.9kt but p90=1.9 — flat readings = likely broken)
  // Near Cesantes — critical proximity, always calm
  'wu_IVILAB5',     // Vilaboa 4km from Cesantes, avg 1.0kt = sheltered
  // Near Lourido — sheltered
  'wu_IMARN6',      // Marín 4km from Lourido, avg 1.4kt = sheltered
  'wu_IMARN3',      // Marín: broken anemometer. 30 days to 29-sep: mean exactly 0 in ~85% of
                    // readings with gusts up to 45kt; on the frontal morning 0/37, 0/41 and 39/41
                    // while the Marín port station and buoy read 6-10kt. Its zeros drag the consensus.
  // Pontevedra area
  'wu_IPONTE198',   // avg 0.4kt
  // Netatmo sheltered
  'nt_a9b428',      // Pontevedra 14m, avg 0.6kt
  'nt_6b3de8',      // Pontevedra 68m, avg 0.8kt
  'nt_7feb46',      // avg 0.5kt
  'nt_af6fe8',      // Vigo 88m, avg 0.5kt
  'nt_3a1174',      // Vigo 122m, avg 1.0kt
  // Other sheltered
  'wu_IBAION2',     // Baiona, avg 0.6kt
  'wu_ICAMBA7',     // Cambados, avg 1.0kt
  'wu_ITOMIO12', 'wu_ITOMIO8', // Tomiño
  'wu_IOUREN24', 'wu_IOUREN7', // Ourense
  'wu_IESGOS1',     // Esgos
  'wu_IAVIN3',      // Avión
  'wu_IAMERC22',    // A Merca
  'wu_IMOS560', 'wu_IMOS556', // Mos
  'wu_IRAMIR1',     // Ramirás
  'wu_IBARBA92',    // Barbadás
  'wu_IMASID1',     // Maside
  'wu_ISALVA29',    // Salvaterra
  'mc_ESGAL3200000032003A', // MC Ourense area, avg 0.8kt
  'mc_ESGAL3600000036110B', // MC 380m, avg 0.9kt
  // ── Added 2026-05-27 audit (ratio < 0.20 vs buoy) ──
  // MG official station globally useless for wind — broken or completely
  // sheltered. Still useful for temperature/humidity.
  'mg_10064',       // Lourizán: ratio 0.13-0.18 all 4 dirs (was 0.13-0.39 in last audit — got WORSE)
  // WU stations confirmed broken/sheltered (ratio < 0.20)
  'wu_IOROSA14',    // A Pobra do Caramiñal: ratio 0.00, peak 1.5 m/s
  'wu_ICANGA14',    // Cangas: ratio 0.00, peak 0.0 m/s (dead)
  'wu_ISANXE3',     // Sanxenxo: ratio 0.05
  'wu_ISEIXA6',     // ratio 0.06
  'wu_INOIA11',     // Noia: ratio 0.07
  'wu_IPONTE102',   // Pontevedra: ratio 0.10
  'wu_ITOMIO10',    // Tomiño: ratio 0.12
  'wu_INOIA4',      // Noia: ratio 0.12
  'wu_INOIA10',     // Noia: ratio 0.15
  'wu_IRIANX3',     // Rianxo: ratio 0.15
  'wu_IRIANX5',     // Rianxo: ratio 0.16
  'wu_IOROSA9',     // A Pobra: ratio 0.16
  'wu_IRIBEI61',    // Ribeira: ratio 0.16
  'wu_IBAION7',     // Baiona: ratio 0.17
  'wu_IBOIRO4',     // Boiro: ratio 0.14
  'wu_IGALICIA35',  // ratio 0.18
  'wu_IREDON36',    // Redondela: ratio 0.18
  'wu_INOIA1',      // Noia: ratio 0.18
  // ── Reads HIGH: the high-outlier penalty only acts when the median is above 3 kt, so on a
  //    calm night nothing stops a broken anemometer from carrying a spot ──
  'nt_1c4a68',      // Sanxenxo 108 m: like its neighbours to 27-sep (2 kt), from 28-sep 9-12 kt of daily
                    // mean. 1-oct 03:00: 17 kt from 160-167° with gusts of 19 while every station
                    // within 10 km read 0-6 kt and the Castrove hill (515 m) 5 kt, and the real wind on
                    // the water was the opposite way: the Marín buoy 3 km from Lourido read 8 kt from NE.
  'nt_52e140',      // Bueu: 13-15 kt from exactly 359° in every 6 h block of 9-13 oct, day and night, while
                    // wu_IBUEU17 beside it read 0-2 kt. Vane and cups both stuck; inside Bocana's radius
                    // across the Morrazo, where it pulled the consensus towards a northerly that was not there.
  // ── Frozen ──
  'wu_ICARBA26',    // Carballeda de Avia: stuck since 27-sep, 842 of 842 readings in the 3 days to 7-oct
                    // were 1.9 kt from 168°. Up to 19 % of Castrelo's consensus, 139° off the real wind.
]);

/** The codebase speaks two vocabularies for the same seven networks: station ids
 *  are prefixed `mg_`, `mc_`, `wu_`, `nt_`, while `NormalizedStation.source`
 *  spells the name out. Both are legitimate; the table above uses the long one.
 *
 *  That mismatch is why this lookup silently did nothing for months: it was
 *  handed an id, split off `mg`, found no key called `mg`, and returned the
 *  0.7 default. So MeteoGalicia — meant to weigh 1.0 as a calibrated
 *  professional instrument — counted the same as an unknown backyard station,
 *  and Netatmo counted MORE than intended. Only `aemet` and `skyx` ever
 *  matched, because for those two the prefix and the name happen to coincide.
 *
 *  `ipma` coincides too, so the fallback below would find it anyway. It is
 *  listed all the same: this table is the roster of prefixes the code knows,
 *  and a network that works only by coincidence is the next one to break. */
const PREFIX_TO_SOURCE: Record<string, string> = {
  aemet: 'aemet',
  mg: 'meteogalicia',
  mc: 'meteoclimatic',
  wu: 'wunderground',
  nt: 'netatmo',
  skyx: 'skyx',
  ipma: 'ipma',
};

/**
 * The network a station belongs to, from either vocabulary: a station id
 * (`mg_10154`) or a source name (`meteogalicia`). Exported because readings
 * do NOT carry their source — `NormalizedReading` has only `stationId`, so
 * anything that wants to group by network has to derive it here rather than
 * keep a second copy of the prefix table.
 */
export function sourceOf(stationIdOrSource: string): string {
  const head = stationIdOrSource.split('_')[0];
  return PREFIX_TO_SOURCE[head] ?? head;
}

/** Source quality multiplier by network. Accepts either vocabulary — a station
 *  id (`mg_10154`) or a source name (`meteogalicia`) — so passing the wrong one
 *  can no longer degrade to the default without anyone noticing. */
export function getSourceQuality(stationIdOrSource: string): number {
  const source = sourceOf(stationIdOrSource);
  return SOURCE_QUALITY[source] ?? 0.7;
}

/** Check if station is blacklisted for wind (still valid for temp/humidity) */
export function isWindBlacklisted(stationId: string): boolean {
  return WIND_BLACKLIST.has(stationId);
}

// ── Wind Consensus ───────────────────────────────────────────

/**
 * Direction of the free stream over the water near a spot, from the buoys in its
 * consensus: circular mean weighted by closeness and speed. Copies of land
 * anemometers and calm buoys don't count. Null when there is no buoy with wind,
 * or when the buoys disagree (resultant length under FREE_STREAM_MIN_COHERENCE):
 * then there is no single free stream to key a station's blind sector on.
 */
export function freeStreamDirection(buoyData: { buoy: BuoyReading; distKm: number }[]): number | null {
  let sin = 0, cos = 0, total = 0;
  for (const { buoy, distKm } of buoyData) {
    if (buoy.windSpeed === null || buoy.windDir === null) continue;
    if (isLandStationCopy(buoy.stationId)) continue;
    const kt = msToKnots(buoy.windSpeed);
    if (kt < MIN_SPEED_CORROBORATION) continue;
    const w = kt / (distKm + 1);
    const rad = (buoy.windDir * Math.PI) / 180;
    sin += w * Math.sin(rad);
    cos += w * Math.cos(rad);
    total += w;
  }
  if (total === 0) return null;
  if (Math.hypot(sin, cos) / total < FREE_STREAM_MIN_COHERENCE) return null;
  return ((Math.atan2(sin, cos) * 180) / Math.PI + 360) % 360;
}

function computeSpotWindConsensus(
  spot: SailingSpot,
  stationData: { station: NormalizedStation; reading: NormalizedReading; distKm: number }[],
  buoyData: { buoy: BuoyReading; distKm: number }[],
  regimeVeto: RegimeVeto | null = null,
): SpotWindConsensus | null {
  // Collect speed, direction, and metadata for each contributing source
  type SourceEntry = {
    speedKt: number; weight: number; dir: number | null; name: string;
    source: WindContribution['source']; distKm: number;
    bearing: number; isOverWater: boolean; stationId: string; ageMin?: number;
  };
  const entries: SourceEntry[] = [];
  const [spotLon, spotLat] = spot.center;
  const preferredSet = new Set(spot.preferredStations);
  const freeDir = freeStreamDirection(buoyData);
  const ageMinOf = (r: NormalizedReading) => (Date.now() - r.timestamp.getTime()) / 60_000;
  // Fresh witnesses, calm included: they decide whether an old hourly reading still counts
  // (hourlyReadingOutlived, judged once per reading: hourlyReadingOutlivedOnce).
  const freshKt = stationData.filter(({ station, reading }) =>
    reading.windSpeed !== null && !isWindBlacklisted(station.id) && ageMinOf(reading) < FRESH_WITNESS_MAX_MIN)
    .map(({ reading }) => msToKnots(reading.windSpeed!));

  for (const { station, reading, distKm } of stationData) {
    if (reading.windSpeed === null) continue;
    if (isWindBlacklisted(station.id)) continue;
    const speedKt = msToKnots(reading.windSpeed);
    if (speedKt < 1) continue;
    const ageMin = ageMinOf(reading);
    if (hourlyReadingOutlivedOnce(spot.id, station.id, reading.timestamp.getTime(), ageMin, speedKt, freshKt)) continue;
    const isPreferred = preferredSet.has(station.id);
    const proximityBoost = isPreferred ? (distKm <= 2 ? 3.0 : distKm <= 5 ? 2.0 : 1.5) : 1.0;
    const distWeight = proximityBoost / (distKm + 1);
    const qualityMul = getSourceQuality(station.id);
    const freshnessMul = freshnessMulFor(station.id, ageMin);
    // Documented orographic bias: when the wind comes FROM a direction the
    // station is known to misread (sheltered/channeled/accelerated — empirical
    // buoy audits + geography, see stationBiases.ts), demote its weight so its
    // bad reading doesn't drag the consensus. The sector is looked up with the
    // free stream's direction (the buoys), not the station's own vane: the
    // terrain that eats its speed also bends its vane, so a sheltered station
    // reports a direction outside its blind sector and the demotion never fired
    // (Cies read S on 1-oct with N outside; Cangas MC read NW on 7-oct).
    // Without a coherent buoy direction (inland, or buoys that disagree) the
    // station's own reading is all there is.
    const biasDir = freeDir ?? reading.windDirection;
    const biasMul = (biasDir !== null && getStationBiasAt(station.id, biasDir))
      ? BIAS_BLIND_PENALTY : 1;
    const weight = distWeight * qualityMul * freshnessMul * biasMul;
    const src = station.id.split('_')[0] as WindContribution['source'];
    const bearing = computeBearing(spotLat, spotLon, station.lat, station.lon);
    entries.push({ speedKt, weight, dir: reading.windDirection, name: station.name, source: src, distKm, bearing, isOverWater: false, stationId: station.id, ageMin });
  }

  for (const { buoy, distKm } of buoyData) {
    if (buoy.windSpeed === null) continue;
    // A copy of a land station's anemometer is not a sensor over water (LAND_STATION_BUOY_COPIES).
    if (isLandStationCopy(buoy.stationId)) continue;
    const speedKt = msToKnots(buoy.windSpeed);
    if (speedKt < 1) continue;
    const isPreferred = spot.preferredBuoys.includes(buoy.stationId);
    const proximityBoost = (isPreferred && distKm <= 5) ? 2.0 : 1.0;
    const distWeight = proximityBoost / (distKm + 1);
    const buoyAgeMin = buoy.timestamp ? (Date.now() - new Date(buoy.timestamp).getTime()) / 60_000 : 0;
    const buoyFreshness = buoyAgeMin <= 10 ? 1.0 : buoyAgeMin <= 30 ? 0.95 : buoyAgeMin <= 60 ? 0.85 : 0.7;
    const weight = distWeight * buoyFreshness;
    const coords = BUOY_COORDS_MAP.get(buoy.stationId);
    const bearing = coords ? computeBearing(spotLat, spotLon, coords.lat, coords.lon) : 0;
    entries.push({ speedKt, weight, dir: buoy.windDir, name: buoy.stationName, source: 'buoy', distKm, bearing, isOverWater: isOpenWaterWind(buoy.stationId), stationId: `buoy_${buoy.stationId}`, ageMin: buoyAgeMin });
  }

  if (entries.length < 1) return null;

  // ── Step 2: Exposure-aware weighting ────────────────────────
  // Buoys over water are inherently more representative for sailing spots.
  // Harbour tide gauges and the Lourizán land station are not (SHELTERED_BUOY_WIND).
  // Preferred stations were manually vetted as exposed.
  for (const e of entries) {
    if (e.isOverWater) e.weight *= BUOY_EXPOSURE_BOOST;
    else if (preferredSet.has(e.stationId)) e.weight *= PREFERRED_EXPOSURE_BOOST;
  }

  // ── Step 3: Spatial corroboration (3 tiers) ─────────────────
  // Each entry gets the MAX multiplier from all applicable tiers.
  const tierMultipliers = new Map<SourceEntry, number>();

  // Filter entries eligible for corroboration (wind ≥4kt with direction)
  const eligible = entries.filter(e => e.speedKt >= MIN_SPEED_CORROBORATION && e.dir !== null);

  if (eligible.length >= 2) {
    // ── Tier 1: Regional coherence ────────────────────────────
    // When 60%+ of sources agree on direction and speed, the majority is right.
    // Compute circular mean direction of eligible entries
    let sinSum = 0, cosSum = 0;
    for (const e of eligible) {
      const rad = (e.dir! * Math.PI) / 180;
      sinSum += Math.sin(rad);
      cosSum += Math.cos(rad);
    }
    const consensusDir = ((Math.atan2(sinSum, cosSum) * 180) / Math.PI + 360) % 360;
    const speeds = eligible.map(e => e.speedKt).sort((a, b) => a - b);
    const medianSpeed = speeds[Math.floor(speeds.length / 2)];

    const agreeing = new Set<SourceEntry>();
    for (const e of eligible) {
      if (angleDifference(e.dir!, consensusDir) <= DIR_AGREE_THRESHOLD &&
          e.speedKt >= medianSpeed * SPEED_RATIO_MIN &&
          e.speedKt <= medianSpeed * SPEED_RATIO_MAX) {
        agreeing.add(e);
      }
    }

    if (agreeing.size >= eligible.length * REGIONAL_COHERENCE_PCT && agreeing.size >= 2) {
      // Regional coherence confirmed — boost majority, penalize minority
      for (const e of eligible) {
        tierMultipliers.set(e, agreeing.has(e) ? REGIONAL_COHERENCE_BOOST : REGIONAL_OUTLIER_PENALTY);
      }
    }

    // ── Tier 2: Spatial bracketing ────────────────────────────
    // Pairs of stations on opposite sides of spot (bearing ≥120° apart)
    // that agree on direction and speed → very strong signal.
    const bracketedSet = new Set<SourceEntry>();
    for (let i = 0; i < eligible.length; i++) {
      for (let j = i + 1; j < eligible.length; j++) {
        const bearingDiff = angleDifference(eligible[i].bearing, eligible[j].bearing);
        if (bearingDiff >= BRACKET_BEARING_THRESHOLD &&
            angleDifference(eligible[i].dir!, eligible[j].dir!) <= DIR_AGREE_THRESHOLD &&
            eligible[i].speedKt >= eligible[j].speedKt * SPEED_RATIO_MIN &&
            eligible[i].speedKt <= eligible[j].speedKt * SPEED_RATIO_MAX) {
          bracketedSet.add(eligible[i]);
          bracketedSet.add(eligible[j]);
        }
      }
    }
    for (const e of bracketedSet) {
      const prev = tierMultipliers.get(e) ?? 1;
      tierMultipliers.set(e, Math.max(prev, BRACKET_BOOST));
    }

    // ── Tier 3: Source corroboration ──────────────────────────
    // Any 2+ sources agreeing on direction+speed (any quality) get a boost.
    // Extra bonus when high-quality sources agree.
    const refDir2 = eligible[0].dir!;
    const corroborating = eligible.filter(e =>
      angleDifference(e.dir!, refDir2) <= DIR_AGREE_THRESHOLD &&
      e.speedKt >= eligible[0].speedKt * SPEED_RATIO_MIN &&
      e.speedKt <= eligible[0].speedKt * SPEED_RATIO_MAX,
    );
    if (corroborating.length >= 2) {
      const hasProAgreement = corroborating.filter(e => (SOURCE_QUALITY[e.source] ?? 0.7) >= 0.85).length >= 2;
      const boost = (corroborating.length >= 3 ? CORROBORATION_BOOST_3 : CORROBORATION_BOOST_2)
        + (hasProAgreement ? PRO_CORROBORATION_EXTRA : 0);
      for (const e of corroborating) {
        const prev = tierMultipliers.get(e) ?? 1;
        tierMultipliers.set(e, Math.max(prev, boost));
      }
    }
  }

  // Apply max tier multiplier to each entry
  for (const e of entries) {
    const mul = tierMultipliers.get(e);
    if (mul !== undefined) e.weight *= mul;
  }

  // ── Step 4: Outlier detection (weighted median, tighter thresholds) ──
  if (entries.length >= 3) {
    const wMedian = computeWeightedMedian(entries);
    if (wMedian > 3) { // Only when there's meaningful wind
      for (const e of entries) {
        const ratio = e.speedKt / wMedian;
        if (ratio > 3.0) {
          e.weight *= 0.5;  // Outlier high — broken anemometer or gust spike
        } else if (ratio < SEVERE_LOW_THRESHOLD) {
          e.weight *= SEVERE_LOW_PENALTY;  // Near-zero — certainly broken/sheltered
        } else if (ratio < LOW_OUTLIER_THRESHOLD) {
          e.weight *= LOW_OUTLIER_PENALTY;  // Low — likely sheltered
        }
      }
    }
  }

  // Weighted average speed
  let totalWeight = 0;
  let weightedSpeed = 0;
  for (const e of entries) {
    weightedSpeed += e.speedKt * e.weight;
    totalWeight += e.weight;
  }
  const calibration = spot.windCalibrationKt ?? 0;
  let avgSpeed = Math.max(0, weightedSpeed / totalWeight + calibration);

  // Consensus bonus: when 3+ sources agree on decent wind (>7kt), add +1kt
  const sourcesAbove7kt = entries.filter(e => e.speedKt >= 7).length;
  if (sourcesAbove7kt >= 3) avgSpeed += 1;

  // Weighted circular mean for direction
  let avgDir = 0;
  let dirSteadiness: number | null = null;
  const dirPoints = entries.filter(e => e.dir !== null) as (SourceEntry & { dir: number })[];
  if (dirPoints.length > 0) {
    let sinSum = 0, cosSum = 0, dirWeight = 0;
    for (const dp of dirPoints) {
      const rad = (dp.dir * Math.PI) / 180;
      sinSum += Math.sin(rad) * dp.weight;
      cosSum += Math.cos(rad) * dp.weight;
      dirWeight += dp.weight;
    }
    avgDir = ((Math.atan2(sinSum, cosSum) * 180) / Math.PI + 360) % 360;
    // Length of the mean vector: 1 when every source points the same way, near 0 when they
    // cancel out and the mean direction above is noise.
    dirSteadiness = dirWeight > 0 ? Math.round((Math.hypot(sinSum, cosSum) / dirWeight) * 100) / 100 : null;
  }

  // Shore shelter by direction (spot config, measured against field reports): the consensus is the
  // ría's wind; with a wind from that side the water near this beach is in its lee.
  if (spot.windShelter && dirPoints.length > 0) {
    const lee = spot.windShelter.find((s) => dirInArc(avgDir, s.fromDeg, s.toDeg));
    if (lee) avgSpeed *= lee.factor;
  }

  // Wind pattern match
  const patternThreshold = spot.thermalDetection ? 5 : 8;
  let matchedPattern: string | null = null;
  if (avgSpeed >= patternThreshold) {
    const hour = madridHour(Date.now());
    for (const pattern of spot.windPatterns) {
      // A breeze pattern is not named with a front aloft: the wind comes from the same side but
      // it is the front, and the card would call it «Brisa SW (tardes) activa».
      if (pattern.thermal && regimeVeto?.vetoed) continue;
      // Nor outside the hours its name promises (spots.ts, patternHours).
      const hours = patternHours(pattern.name);
      if (hours && !(hour >= hours[0] && hour < hours[1])) continue;
      if (angleDifference(avgDir, pattern.direction) <= 45) {
        matchedPattern = pattern.name;
        break;
      }
    }
  }

  // Build contributions list sorted by weight descending
  const contributions: WindContribution[] = entries
    .map(e => ({
      name: e.name,
      source: e.source,
      speedKt: Math.round(e.speedKt * 10) / 10,
      dir: e.dir != null ? degToCardinal8(e.dir) : null,
      distKm: Math.round(e.distKm * 10) / 10,
      weightPct: totalWeight > 0 ? Math.round((e.weight / totalWeight) * 100) : 0,
      ...(e.ageMin != null && Number.isFinite(e.ageMin) ? { ageMin: Math.round(e.ageMin) } : {}),
    }))
    .sort((a, b) => b.weightPct - a.weightPct);

  return {
    stationCount: entries.length,
    avgSpeedKt: Math.round(avgSpeed * 10) / 10,
    rawAvgSpeedKt: Math.round((weightedSpeed / totalWeight) * 10) / 10,
    dominantDir: degToCardinal8(avgDir),
    dirDeg: Math.round(avgDir),
    dirSteadiness,
    matchedPattern,
    contributions,
  };
}

// ── Wave Conditions ──────────────────────────────────────────

function extractWaveConditions(
  buoyData: { buoy: BuoyReading; distKm: number }[],
): SpotWaveConditions | null {
  // Find nearest buoy with wave data
  for (const { buoy } of buoyData) {
    if (buoy.waveHeight != null) {
      return {
        waveHeight: buoy.waveHeight,
        wavePeriod: buoy.wavePeriod,
        waveDir: buoy.waveDir,
        sourceBuoy: buoy.stationName,
      };
    }
  }
  return null;
}

/** Metres with a Spanish decimal comma and one decimal (3 -> «3,0»). */
function fmtM(m: number): string {
  return m.toFixed(1).replace('.', ',');
}

// ── Verdict from wind speed ──────────────────────────────────

/**
 * Determine base verdict purely from wind speed (kt).
 * This is the PRIMARY driver — score adjustments are secondary.
 */
function windVerdict(spd: number, _spotId: SpotId): SpotVerdict {
  // One scale for every spot: the same figure is the same colour on the map. Cíes-Ría had its own
  // (9 kt «FLOJO» beside 8 kt «NAVEG.» elsewhere, 26-oct). The open sea is told by the wave gate
  // (waveBuoys + maxWaveHeight), not by a hidden scale. Rounded like the figure, so no «CALMA 8kt».
  return (['calm', 'light', 'sailing', 'good', 'strong'] as const)[windStep(spd)];
}

// ── Per-Spot Scoring ─────────────────────────────────────────

/**
 * Score a single spot.
 *
 * The VERDICT is driven primarily by wind speed (windVerdict above).
 * The SCORE (0-100) adds nuance from patterns, consensus, waves, and context.
 * Score is used for sorting/comparison but verdict drives the color on the map.
 */
// ── Virtual Potential Temperature (θv) ────────────────────────
// Based on nicobm115/monitor approach — normalizes air density accounting for
// humidity and pressure. More physically accurate than raw ΔT.
// θv_mar vs θv_tierra gradient determines thermal/bocana potential.

/** Calculate Virtual Potential Temperature (K) from temp, humidity, pressure.
 * Magnus-Tetens formula for saturation vapor pressure. */
function calcThetaV(tempC: number, humidityPct: number, pressureHpa: number): number {
  const Tk = tempC + 273.15;
  const es = 6.112 * Math.exp((17.67 * tempC) / (tempC + 243.5));
  const e = (humidityPct / 100.0) * es;
  const r = 0.622 * e / (pressureHpa - e);
  const Tv = Tk * (1 + 0.61 * r);
  return Tv * Math.pow(1000.0 / pressureHpa, 0.286);
}

/** Compute θv gradient between marine (buoy) and land (nearest stations).
 * Returns: positive = land warmer (virazón potential), negative = land cooler (bocana/terral).
 * Uses nearest station with temp+humidity+pressure for land reference.
 * Buoy provides marine temp+humidity; pressure borrowed from nearest station. */
function computeThetaVGradient(
  buoyData: { buoy: BuoyReading; distKm: number }[],
  stationData: { station: NormalizedStation; reading: NormalizedReading; distKm: number }[],
): { gradient: number | null; thetaMar: number | null; thetaTierra: number | null } {
  // Marine θv: need buoy temp + humidity (Rande has both from ObsCosteiro)
  let marTemp: number | null = null;
  let marHumidity: number | null = null;
  for (const { buoy } of buoyData) {
    if (marTemp === null && buoy.airTemp !== null) marTemp = buoy.airTemp;
    if (marHumidity === null && buoy.humidity !== null) marHumidity = buoy.humidity;
    if (marTemp !== null && marHumidity !== null) break;
  }
  if (marTemp === null || marHumidity === null) return { gradient: null, thetaMar: null, thetaTierra: null };

  // Land θv: need closest station with temp + humidity + pressure
  let landTemp: number | null = null;
  let landHumidity: number | null = null;
  let landPressure: number | null = null;
  // Sort by distance for closest-first
  const sorted = [...stationData].sort((a, b) => a.distKm - b.distKm);
  for (const { reading } of sorted) {
    if (reading.temperature !== null && reading.humidity !== null) {
      landTemp = reading.temperature;
      landHumidity = reading.humidity;
      landPressure = reading.pressure ?? 1013.25; // Default if missing
      break;
    }
  }
  if (landTemp === null || landHumidity === null) return { gradient: null, thetaMar: null, thetaTierra: null };

  // Use same pressure for both (pressure varies <1hPa across 10km at sea level)
  const pressure = landPressure ?? 1013.25;
  const thetaMar = calcThetaV(marTemp, marHumidity, pressure);
  const thetaTierra = calcThetaV(landTemp, landHumidity, pressure);

  return { gradient: thetaTierra - thetaMar, thetaMar, thetaTierra };
}

/** Check humidity precursor from buoy data for ria thermal/bruma detection.
 * Historical analysis (2023-2025): 96% of WSW wind events at Cesantes
 * had humidity >65% three hours before. Rande buoy has humidity but NO wind.
 * Enhanced with theta-v gradient (virtual potential temperature) from
 * nicobm115/monitor approach — more physically accurate than raw humidity alone.
 * Returns boost factor (0-1) based on humidity + theta-v + time of day + direction. */
function humidityPrecursorBoost(
  spot: SailingSpot,
  buoyData: { buoy: BuoyReading; distKm: number }[],
  wind: SpotWindConsensus | null,
  stationData?: { station: NormalizedStation; reading: NormalizedReading; distKm: number }[],
): { boost: number; humidity: number | null; signal: string | null; thetaVGradient: number | null; terral?: boolean } {
  if (!spot.thermalDetection) return { boost: 0, humidity: null, signal: null, thetaVGradient: null };

  // Compute theta-v gradient if station data available
  const thetaV = stationData ? computeThetaVGradient(buoyData, stationData) : { gradient: null, thetaMar: null, thetaTierra: null };

  // Find nearest buoy with humidity data (Rande for Cesantes)
  let nearestHumidity: number | null = null;
  for (const { buoy } of buoyData) {
    if (buoy.humidity !== null && buoy.humidity > 0) {
      nearestHumidity = buoy.humidity;
      break;
    }
  }
  if (nearestHumidity === null) return { boost: 0, humidity: null, signal: null, thetaVGradient: thetaV.gradient };

  const hour = sunHour();

  // ── Extreme thermal detector (T>30°C + HR<45% + calm) ──────
  // Source: Foro La Taberna del Puerto, 20 Aug 2011 event.
  // Cangas: 32.6°C, HR 40% → 30kt in minutes. Forecasts showed 0kt.
  // Precursor: extreme heat + dry air + no wind = explosive thermal potential.
  if (stationData && stationData.length > 0 && hour >= 11 && hour <= 17) {
    const hotStations = stationData.filter(s =>
      s.reading.temperature !== null && s.reading.temperature >= 28 &&
      s.reading.humidity !== null && s.reading.humidity <= 50);
    const calmConditions = !wind || wind.avgSpeedKt < 4;

    if (hotStations.length >= 2 && calmConditions) {
      const maxTemp = Math.max(...hotStations.map(s => s.reading.temperature!));
      const minHR = Math.min(...hotStations.map(s => s.reading.humidity!));

      if (maxTemp >= 30 && minHR <= 45) {
        // Epic day: strong thermal onset expected
        const signal = `Día épico: ${maxTemp.toFixed(0)}°C + HR ${minHR.toFixed(0)}% — viento fuerte inminente`;
        return { boost: 1.0, humidity: nearestHumidity, signal, thetaVGradient: thetaV.gradient };
      } else {
        // Good conditions building
        const signal = `${maxTemp.toFixed(0)} C + HR baja ${minHR.toFixed(0)}% - viento SW probable con fuerza`;
        return { boost: 0.7, humidity: nearestHumidity, signal, thetaVGradient: thetaV.gradient };
      }
    }
  }

  // ── Bocana/terral detection (early morning 6-11h) ──────────
  // Theta-v gradient < -1.5K = land denser/cooler than sea = drainage flow
  if (thetaV.gradient !== null && thetaV.gradient < -1.5 && hour >= 6 && hour <= 11) {
    const strength = Math.min(1.0, Math.abs(thetaV.gradient) / 5.0);
    // Confidence: strong gradient + early morning = high
    const conf = Math.abs(thetaV.gradient) >= 3.0 ? 'alta' : Math.abs(thetaV.gradient) >= 2.0 ? 'media' : 'baja';
    const endHour = Math.min(11, 8 + Math.round(Math.abs(thetaV.gradient))); // Stronger gradient = lasts longer
    const signal = `Viento probable hasta ~${endHour}h (E/NE) - Confianza: ${conf}`;
    return { boost: strength * 0.8, humidity: nearestHumidity, signal, thetaVGradient: thetaV.gradient, terral: true };
  }

  // ── Pre-virazon morning signal (9-12h) ──────────
  // Theta-v positive + humidity or temperature rising = virazon building
  // PhD Montero: upwelling cold water + solar heating = max ΔT in spring
  if (hour >= 9 && hour < 12) {
    // Check land temperature trend — if already >20°C by morning, strong thermal potential
    const landTemp = stationData?.find(s => s.reading.temperature !== null)?.reading.temperature ?? null;
    const warmMorning = landTemp !== null && landTemp >= 18;

    if (thetaV.gradient !== null && thetaV.gradient > 1.5 && (nearestHumidity >= 55 || warmMorning)) {
      let signals = 0;
      if (thetaV.gradient >= 3.0) signals++;
      if (nearestHumidity >= 70) signals++;
      if (warmMorning) signals++;
      if (landTemp !== null && landTemp >= 22) signals++; // Hot morning = strong potential
      const conf = signals >= 3 ? 'alta' : signals >= 1 ? 'media' : 'baja';
      const tempNote = landTemp !== null ? ` (${landTemp.toFixed(0)} C)` : '';
      const signal = `Viento probable 12-17h (SW)${tempNote} - Confianza: ${conf}`;
      return { boost: 0.5 + (signals * 0.1), humidity: nearestHumidity, signal, thetaVGradient: thetaV.gradient };
    }
  }

  // ── Virazon/bruma active detection (12-18h) ──────────
  if (hour < 9 || hour > 18) return { boost: 0, humidity: nearestHumidity, signal: null, thetaVGradient: thetaV.gradient };

  // Humidity >65% = precursor signal (96% correlation in 3-year analysis)
  if (nearestHumidity < 65) {
    // Even without high humidity, strong theta-v gradient is informative
    if (thetaV.gradient !== null && thetaV.gradient > 2.0 && hour >= 12) {
      const signal = `Gradiente termico activo - condiciones favorables`;
      return { boost: 0.3, humidity: nearestHumidity, signal, thetaVGradient: thetaV.gradient };
    }
    return { boost: 0, humidity: nearestHumidity, signal: null, thetaVGradient: thetaV.gradient };
  }

  // Direction check: if wind exists, should be WSW-ish (200-280°)
  const dirOk = !wind || (wind.dirDeg >= 200 && wind.dirDeg <= 280) || wind.avgSpeedKt < 3;
  if (!dirOk) return { boost: 0, humidity: nearestHumidity, signal: null, thetaVGradient: thetaV.gradient };

  // Boost scales with humidity level, time of day, AND theta-v gradient
  const timeFactor = (hour >= 12 && hour <= 16) ? 1.0 : (hour >= 10 && hour <= 17) ? 0.7 : 0.4;
  const humFactor = nearestHumidity >= 80 ? 1.0 : nearestHumidity >= 70 ? 0.7 : 0.4;

  // Theta-v bonus: positive gradient (land warmer) = stronger thermal drive
  let thetaBonus = 0;
  if (thetaV.gradient !== null && thetaV.gradient > 2.0) {
    thetaBonus = Math.min(0.3, (thetaV.gradient - 2.0) / 10.0);
  }

  const boost = Math.min(1.0, timeFactor * humFactor + thetaBonus);

  // Count confidence signals
  let signals = 0;
  if (nearestHumidity >= 65) signals++;
  if (nearestHumidity >= 80) signals++;
  if (thetaV.gradient !== null && thetaV.gradient > 2.0) signals++;
  if (wind && wind.dirDeg >= 200 && wind.dirDeg <= 280) signals++;
  if (hour >= 12 && hour <= 16) signals++;
  const conf = signals >= 4 ? 'alta' : signals >= 2 ? 'media' : 'baja';

  // User-facing conclusion
  const remaining = 17 - hour;
  let signal: string;
  if (boost >= 0.7) {
    signal = `Viento activo SW - ventana ~${remaining}h - Confianza: ${conf}`;
  } else if (boost >= 0.4) {
    signal = `Viento probable SW ~${remaining}h restantes - Confianza: ${conf}`;
  } else {
    signal = `Condiciones favorables para viento SW - Confianza: ${conf}`;
  }

  return { boost, humidity: nearestHumidity, signal, thetaVGradient: thetaV.gradient };
}

function scoreSpot(
  spot: SailingSpot,
  wind: SpotWindConsensus | null,
  waves: SpotWaveConditions | null,
  waterTemp: number | null,
  thermalData?: SpotThermalContext,
  buoyData?: { buoy: BuoyReading; distKm: number }[],
  stationData?: { station: NormalizedStation; reading: NormalizedReading; distKm: number }[],
  channelingPrediction?: CesantesPrediction | null,
  /** Rain at the spot's stations (Cesantes). Vetoed = no thermal low: neither the
   *  generic thermal boost nor the humidity precursor may lift the wind. */
  rainVeto?: RainVeto | null,
  /** A front aloft (850 hPa). Same effect as the rain veto, for every spot. */
  regimeVeto?: RegimeVeto | null,
  /** Map only: holds the verdict through noise on a threshold line (verdictHold.ts). */
  settle?: (raw: SpotVerdict, effectiveKt: number) => SpotVerdict,
): { score: number; verdict: SpotVerdict; hardGate: string | null; summary: string; reason?: string; thermalBoosted: boolean; effectiveWindKt: number | null; humiditySignal: string | null; thetaVGradient: number | null; channelingPossibleKt?: number | null; bocana?: { active: boolean; confidence: number } | null } {
  // ── Hard gates (instant danger override) ──────────────
  if (wind && spot.hardGates.maxWindKt && wind.avgSpeedKt > spot.hardGates.maxWindKt) {
    return {
      score: 0,
      verdict: 'strong',
      hardGate: `Viento ${wind.avgSpeedKt.toFixed(0)}kt > ${spot.hardGates.maxWindKt}kt`,
      summary: `Viento excesivo (${wind.avgSpeedKt.toFixed(0)}kt). Peligroso.`,
      thermalBoosted: false, effectiveWindKt: wind?.avgSpeedKt ?? null, humiditySignal: null, thetaVGradient: null,
    };
  }

  // Compared at the precision it is shown with: a 3.04 m sea must not read «3,0 m > 3 m».
  // Waves only come from a spot's `waveBuoys`, which are open-ocean buoys by policy (Cabo
  // Silleiro today), so the text always says where the sea was measured: the same height
  // at the buoy is not the same at a sheltered mouth.
  const seaAtSpot = waves?.localHeight ?? waves?.waveHeight ?? null;
  const waveM = seaAtSpot != null ? Math.round(seaAtSpot * 10) / 10 : null;
  if (waves && spot.hardGates.maxWaveHeight && waveM != null && waveM > spot.hardGates.maxWaveHeight) {
    const buoy = waves.sourceBuoy ?? 'la boya';
    const buoyM = waves.waveHeight != null ? `${fmtM(Math.round(waves.waveHeight * 10) / 10)} m` : null;
    const where = waves.localSource === 'swan'
      ? ` en la zona (SWAN, modelo)${buoyM ? `; en ${buoy} ${buoyM} (mar abierto)` : ''}`
      : waves.localSource === 'estimate'
        ? ` estimado en la zona desde ${buoy}${buoyM ? ` (${buoyM}, mar abierto)` : ''}`
        : ` en ${buoy} (mar abierto)`;
    const period = waves.wavePeriod != null ? ` · ${Math.round(waves.wavePeriod)} s` : '';
    const windNote = wind ? ` No es viento: ${Math.round(wind.avgSpeedKt)} kt.` : '';
    return {
      score: 0,
      verdict: 'strong',
      hardGate: `Oleaje ${fmtM(waveM)} m > ${fmtM(spot.hardGates.maxWaveHeight)} m`,
      summary: `Mar de fondo de ${fmtM(waveM)} m${period}${where}, por encima del límite del spot.${windNote}`,
      thermalBoosted: false, effectiveWindKt: wind?.avgSpeedKt ?? null, humiditySignal: null, thetaVGradient: null,
    };
  }

  // ── No data ────────────────────────────────────────────
  if (!wind) {
    return { score: 0, verdict: 'unknown', hardGate: null, summary: 'Sin datos de viento.', thermalBoosted: false, effectiveWindKt: null, humiditySignal: null, thetaVGradient: null };
  }

  const spd = wind.avgSpeedKt;

  // ── Thermal boost: land stations systematically underestimate water wind ──
  // During thermal conditions, sheltered land stations read 30-50% below actual
  // water surface wind. When thermal probability is high AND direction matches
  // a thermal pattern, we apply an amplification factor to the consensus.
  let thermalBoosted = false;
  let effectiveSpd = spd;
  const rainVetoed = rainVeto?.vetoed === true;
  // A front aloft means the SW at the surface is the front itself, not a breeze:
  // nothing to amplify (28-sep: Lourido 15 kt shown, 10 on the water).
  const thermalVetoed = rainVetoed || regimeVeto?.vetoed === true;

  if (!thermalVetoed && spot.thermalDetection && thermalData && thermalData.thermalProbability >= 40) {
    // Check if current wind direction matches a thermal pattern
    const dirMatchesThermal = spot.windPatterns.some(
      (p) => angleDifference(wind.dirDeg, p.direction) <= 50,
    );
    // Also check forecast wind window direction
    const forecastMatchesThermal = thermalData.windWindow?.dominantDir &&
      ['SW', 'WSW', 'W', 'SSW'].includes(thermalData.windWindow.dominantDir);

    if ((dirMatchesThermal || forecastMatchesThermal) && spd >= 3) {
      // Amplification factor: +20% at 40% probability → +50% at 100% probability
      // Capped at +50% (e.g., 5kt consensus → 7.5kt effective)
      const boostFactor = 1 + (thermalData.thermalProbability / 100) * 0.5;
      effectiveSpd = spd * boostFactor;
      thermalBoosted = true;
    }
  }

  // ── Cesantes canalization override (replaces thermal boost when stronger) ──
  // Sheltered preferred stations (Lourizán, Marín Porto, Vigo Porto) consistently
  // under-read by 0.4-0.6× ratio vs real ría wind (see monthly-station-bias-audit).
  // When the canalization detector confirms strong thermal breeze with confidence ≥70%
  // AND predicts ≥4kt higher than measured, trust the physical model — empirical
  // webcam evidence (kiters/windsurfers planning) matches detector when stations don't.
  // Generic channeling override: applies to any spot the engine computed a
  // local-channeling prediction for (Cesantes SW canalization, Liméns N/NNW).
  // The engine only sets channelingPrediction for those spots, so no per-id
  // gate is needed here.
  //
  // Since v2.196.0 it no longer lifts the figure: it is a «posible brisa» band next to the
  // measured wind (owner decision, 21-oct). That afternoon it showed BUENO 13 (and sent the
  // alert) over a mirror-calm ensenada with 4-5 kt measured. The exam (caso_cesantes_1021)
  // found no rule on these inputs that separates that day from the real breezes of 25-sep and
  // 14-oct, so the honest answer is to say it may come, not that it is here. The costly error is
  // sending someone for nothing; on a real breeze day the card still names the possible figure.
  let channelingApplied = false;
  let channelingPossibleKt: number | null = null;
  // The 4 kt test reads the breeze at full sun; the figure offered is the dimmed one (dusk ramp).
  if (channelingPrediction?.active
      && channelingPrediction.predictedKt !== null
      && channelingPrediction.confidence >= 70
      && ((channelingPrediction.predictedKtFullSun ?? channelingPrediction.predictedKt) - spd) >= 4
      && channelingPrediction.predictedKt > spd) {
    channelingApplied = true;
    channelingPossibleKt = channelingPrediction.predictedKt;
    // The band is this spot's whole breeze story: the generic thermal factor does not lift the
    // measured figure underneath it either (it used to be replaced by the canalization figure).
    effectiveSpd = spd;
    thermalBoosted = false;
  }

  // ── Humidity precursor boost (ría bruma pattern) ──────────
  // Historical analysis: 96% of Cesantes wind events preceded by humidity >65%
  // When buoy humidity is high + time is right + direction is WSW → boost score
  // Vetoed (rain or a front aloft): the precursor describes a breeze that is not coming,
  // so it neither lifts the wind nor the score, nor speaks. Theta-v stays: it is a
  // measurement. And on top of an applied canalization it adds nothing: the
  // canalization figure already IS the breeze, adding +3 counted it twice
  // (28-sep: 15 kt predicted, 18 shown, <= 10 on the water).
  const precursorRaw = buoyData ? humidityPrecursorBoost(spot, buoyData, wind, stationData) : { boost: 0, humidity: null, signal: null, thetaVGradient: null };
  // The morning land breeze (E/NE) is not a sea breeze: strong NE aloft does not rule it out.
  const keepTerral = precursorRaw.terral === true && !rainVetoed && regimeVeto?.kind === 'offshore';
  const precursor = thermalVetoed && !keepTerral
    ? { ...precursorRaw, boost: 0, signal: null }
    : channelingApplied ? { ...precursorRaw, boost: 0 } : precursorRaw;
  if (precursor.boost > 0 && effectiveSpd >= 2) {
    // Additive boost: up to +3kt at max precursor signal
    effectiveSpd += precursor.boost * 3;
    thermalBoosted = true;
  }

  // ── Bocana detection (morning terral E/NE) ─────────────
  // Validated: 14 days buoy data, 8/13 days Marín NE→SW rotation.
  // Land stations show 0-3kt while buoys show 5-17kt.
  let bocanaSignal: string | null = null;
  let bocanaState: { active: boolean; confidence: number } | null = null;
  if (spot.bocanaDetection && buoyData && !thermalBoosted) {
    const buoyReadings = buoyData.map(bd => bd.buoy);
    /**
     * Solar radiation is the detector's DISCRIMINATOR, not an optional extra:
     * it is what separates a real terral from a temperature difference that
     * moves no air. Passing nothing is not neutral — `null` earns "+7, assume
     * possible" instead of applying the veto that caps confidence at 30 on a
     * cloudy morning after 8AM.
     *
     * The ingestor has always passed it (`analyzerLogic.ts`), so the map was
     * boosting the wind on mornings when Telegram was not: same spot, same
     * minute, two different kt. Nearest station with a solar reading — these
     * spots all sit at the mouth of the ría, so it samples the same sky the
     * ingestor samples from its fixed bocana anchor.
     */
    const solarRad = [...stationData ?? []]
      .sort((a, b) => a.distKm - b.distKm)
      .find(s => s.reading.solarRadiation != null)?.reading.solarRadiation ?? null;
    const bocana = detectBocana(buoyReadings, solarRad);
    bocanaState = { active: bocana.active, confidence: bocana.confidence };
    if (bocana.active) {
      const figure = bocanaFigureKt(effectiveSpd, bocana);
      if (figure > effectiveSpd) {
        effectiveSpd = figure;
        thermalBoosted = true;
      }
      bocanaSignal = bocana.signal;
    }
  }

  // ── Upwind propagation check (frontal only, not thermal) ─────
  // If upwind stations have wind in a pattern direction but spot is calm,
  // this signals approaching wind. Only for frontal patterns.
  // Note: humidityPrecursorBoost already handles thermal/bruma separately.

  // ── Primary verdict from wind speed (using effective speed with thermal boost) ──
  const rawVerdict = windVerdict(effectiveSpd, spot.id);

  // ── Gust gate: the mean is not all that a small boat feels ──
  // 9-nov, twelve hours of a southerly gale: Lourido, Centro Ria, Bocana and Vao read NAVEGABLE or
  // BUENO in 20-25 of 144 cycles with gusts of 30 kt or more. A spot already FUERTE by its mean
  // stays as it is: a 20 kt nortada gusting 30 is an ordinary day for those who go out in it.
  if (rawVerdict !== 'strong' && spot.category !== 'surf' && stationData && buoyData) {
    const gusts = gustGateReading(gustSourcesOf(stationData, buoyData), Date.now(), waterLevelMaxAltitudeM(spot.id));
    if (gusts) {
      const peak = Math.round(gusts.peakKt);
      const second = Math.round(gusts.secondKt);
      return {
        score: 0,
        verdict: 'strong',
        hardGate: `Rachas de ${peak} kt, y ${second} kt en otra estación`,
        summary: `Media de ${Math.round(effectiveSpd)} kt, pero rachas de ${peak} kt, y ${second} kt en otra estación a menos de ${SPOT_GUST_MAX_DIST_KM} km. Requiere experiencia.`,
        thermalBoosted, effectiveWindKt: Math.round(effectiveSpd * 10) / 10, humiditySignal: null, thetaVGradient: null, channelingPossibleKt,
      };
    }
  }

  // Summary and score below follow the verdict SHOWN, so the popup text matches the colour.
  const verdict = settle ? settle(rawVerdict, effectiveSpd) : rawVerdict;

  // ── Score computation (0-100) for ranking ──────────────
  let score = 0;

  // Wind speed score — calibrated to real Rías experience
  // Uses effectiveSpd (includes thermal boost when applicable)
  const spdForScore = effectiveSpd;
  if (spot.id === 'cesantes' || spot.id === 'castrelo') {
    if (spdForScore < 6) score += 0;
    else if (spdForScore < 8) score += 10;
    else if (spdForScore < 12) score += 22;
    else if (spdForScore < 15) score += 38;
    else if (spdForScore <= 22) score += 48;
    else score += 35;
  } else if (spot.id === 'bocana') {
    if (spdForScore < 6) score += 0;
    else if (spdForScore < 8) score += 8;
    else if (spdForScore < 12) score += 20;
    else if (spdForScore < 15) score += 38;
    else if (spdForScore <= 22) score += 48;
    else score += 30;
  } else {
    // Centro Ría, Cíes and the rest (Cíes had its own ladder until 26-oct)
    if (spdForScore < 6) score += 0;
    else if (spdForScore < 8) score += 8;
    else if (spdForScore < 12) score += 18;
    else if (spdForScore < 15) score += 35;
    else if (spdForScore <= 22) score += 45;
    else score += 28;
  }

  // ── Wind pattern match (requires ≥8kt) ─────────────────
  if (wind.matchedPattern) {
    score += spot.id === 'bocana' ? 20 : 15;
    // Cesantes thermal channel bonus: stations underestimate water wind
    if (spot.id === 'cesantes' && wind.matchedPattern === 'Térmica WSW') {
      score += 8;
    }
  }

  // ── Station/buoy consensus bonus ───────────────────────
  if (wind.stationCount >= 4) score += 15;
  else if (wind.stationCount >= 2) score += 10;
  else if (wind.stationCount >= 1) score += 5;

  // ── Wave scoring (per spot relevance) ──────────────────
  // The sea AT the spot (SWAN or estimate), not at the open-ocean buoy.
  const spotSea = waves ? (waves.localHeight ?? waves.waveHeight) : null;
  if (spot.waveRelevance === 'critical' && spotSea != null) {
    const wh = spotSea;
    if (wh >= 0.3 && wh <= 1.5) score += 25;
    else if (wh <= 2.5) score += 15;
    else if (wh <= 3.0) score += 5;
  } else if (spot.waveRelevance === 'moderate' && spotSea != null) {
    const wh = spotSea;
    if (wh <= 0.5) score += 15;
    else if (wh <= 1.0) score += 10;
    else if (wh <= 1.5) score += 5;
  } else if (spot.waveRelevance === 'none') {
    score += 10; // Flat water bonus
  }

  // ── N wind penalty for Cesantes ────────────────────────
  if (spot.id === 'cesantes' && wind.dominantDir === 'N') {
    score -= 15;
  }

  // ── Humidity precursor bonus (bruma pattern) ────────────
  if (precursor.boost > 0) {
    score += Math.round(precursor.boost * 12); // up to +12 pts
  }

  // ── Bocana bonus ────────────────────────────────────────
  if (bocanaSignal) {
    score += 15; // Morning terral confirmed by buoy
  }

  // Cap score — calm verdict should never score high (confusing to see "CALMA 30/100")
  // Exception: when thermal boost is active, don't cap — the score reflects thermal potential
  if (verdict === 'calm' && !thermalBoosted) score = Math.min(score, 10);
  score = Math.max(0, Math.min(100, score));

  // ── Summary ────────────────────────────────────────────
  // Pass effectiveSpd so summary reflects boosted/canalized wind, not raw stations.
  let summary = buildSpotSummary(spot, verdict, wind, waves, waterTemp, thermalBoosted, thermalData, effectiveSpd);
  if (bocanaSignal) summary += ' · ' + bocanaSignal;
  const reason = [verdictReason(verdict, effectiveSpd), bocanaSignal].filter(Boolean).join(' ');

  return { score, verdict, hardGate: null, summary, reason, thermalBoosted, effectiveWindKt: Math.round(effectiveSpd * 10) / 10, humiditySignal: precursor.signal ?? bocanaSignal, thetaVGradient: precursor.thetaVGradient, channelingPossibleKt, bocana: bocanaState };
}

/**
 * Past the line by a margin = a real change, not noise on it: the verdict a bit nearer the shown
 * one agrees with the raw one. Shared with the server's record of what the map shows
 * (ingestor/shownVerdict.ts), so both hold the colour by the same rule.
 */
export function isClearlyPastLine(shown: SpotVerdict | undefined, raw: SpotVerdict, kt: number, spotId: SpotId): boolean {
  const prevRank = shown ? verdictRank(shown) : -1;
  const rawRank = verdictRank(raw);
  const probe = windVerdict(rawRank > prevRank ? kt - VERDICT_CLEAR_MARGIN_KT : kt + VERDICT_CLEAR_MARGIN_KT, spotId);
  return rawRank > prevRank ? verdictRank(probe) >= rawRank : verdictRank(probe) <= rawRank;
}

// ── Summary Builder ──────────────────────────────────────────

/**
 * The line under the state in the card, only when it adds to the word: «Navegable» needs no «viento
 * justo, condiciones limitadas» and «Calma» no «sin condiciones» (18-nov: phrases that say
 * nothing). Empty = no line. Pure.
 */
export function verdictReason(verdict: SpotVerdict, spd: number): string {
  switch (verdict) {
    case 'good': return spd >= 15 ? 'Hay viento para todas las modalidades.' : '';
    case 'strong': return 'Requiere experiencia.';
    case 'light': return 'Insuficiente para navegar.';
    default: return '';
  }
}

function buildSpotSummary(
  spot: SailingSpot,
  verdict: SpotVerdict,
  wind: SpotWindConsensus,
  waves: SpotWaveConditions | null,
  waterTemp: number | null,
  thermalBoosted = false,
  thermalData?: SpotThermalContext,
  effectiveSpd?: number,
): string {
  const parts: string[] = [];
  // When thermal/canalization boost overrides the consensus, the summary should
  // reflect the effective wind that drove the verdict (not the raw station read).
  const spd = effectiveSpd ?? wind.avgSpeedKt;
  // Sources pointing every which way have no direction worth stating, and a named pattern
  // ("Viento SW (tardes) activa") would claim one.
  const variable = isDirVariable(wind);
  const pattern = variable ? null : wind.matchedPattern;
  const windText = variable
    ? `${spd.toFixed(0)}kt, dirección variable`
    : `${wind.dominantDir} ${spd.toFixed(0)}kt`;

  switch (verdict) {
    case 'good':
      if (pattern) {
        parts.push(`${pattern} activa.`);
      }
      parts.push(`Buenas condiciones (${windText}).`);
      if (spd >= 15) {
        parts.push('Viento estable, apto para todas las modalidades.');
      } else {
        parts.push('Viento suficiente para navegación.');
      }
      break;
    case 'strong':
      parts.push(`Viento fuerte (${windText}).`);
      parts.push('Requiere experiencia.');
      break;
    case 'sailing':
      if (pattern) {
        parts.push(`${pattern} débil.`);
      }
      parts.push(`Navegable (${windText}).`);
      parts.push('Viento justo, condiciones limitadas.');
      break;
    case 'light':
      parts.push(`Flojo (${windText}). Insuficiente para navegar.`);
      break;
    case 'calm':
      if (spd >= 3) {
        parts.push(`Calma (${windText}). Sin condiciones.`);
      } else {
        parts.push('Sin viento. Sin condiciones.');
      }
      break;
    default:
      parts.push('Sin datos.');
  }

  if (wind.stationCount > 1 && verdict !== 'calm') {
    parts.push(`(${wind.stationCount} fuentes)`);
  }

  const seaHere = waves ? (waves.localHeight ?? waves.waveHeight) : null;
  if (seaHere != null && spot.waveRelevance !== 'none') {
    const tag = waves?.localSource === 'swan' ? ' (SWAN)' : waves?.localSource === 'estimate' ? ' (estimada)' : '';
    parts.push(`\u00b7 Olas ${seaHere.toFixed(1)}m${tag}`);
  }

  if (waterTemp !== null && verdict !== 'calm') {
    parts.push(`\u00b7 Agua ${waterTemp.toFixed(0)}\u00b0C`);
  }

  // Thermal boost indicator — tell user the score accounts for localized thermal
  if (thermalBoosted && thermalData) {
    parts.push(`\u00b7 Térmica ${thermalData.thermalProbability}%`);
  }

  // Humidity precursor indicator (bruma pattern)
  // Note: precursor data not available here directly — handled via thermalBoosted flag

  return parts.join(' ');
}

/**
 * Whether one source's gust is consistent with its OWN mean: at least the mean, and at most
 * three times it (or the mean + 12 kt in light wind, where a gusty 3/11 is real). Judged per
 * source, not against the spot's mean: on 29-sep a real 21 kt gust at Limens was dropped because
 * the spot's mean had sunk, while a broken anemometer's 37 kt gust inside a 0 kt mean was not.
 */
export function gustIsPlausible(meanKt: number | null, gustKt: number): boolean {
  if (meanKt == null || !(gustKt > 0) || gustKt > MAX_PLAUSIBLE_GUST_KT) return false;
  return gustKt >= meanKt && gustKt <= Math.max(3 * meanKt, meanKt + 12);
}

/** The gust SHOWN and SENT for a spot: the highest of the gusts that passed gustIsPlausible.
 *  Not "the second highest, so two sources agree": replayed on 29-sep that took Cies from 35 kt
 *  to 14 and A Lanzada from 36-39 to 14-23, because there the one exposed station is the one
 *  telling the truth. */
export function peakPlausibleGustKt(gusts: number[]): number | null {
  if (gusts.length === 0) return null;
  return Math.round(Math.max(...gusts) * 10) / 10;
}

/**
 * A gust is a moment: older than this it does not describe now, whatever the source's cadence.
 * The stale gates let an AEMET reading count for 4 h (hourly, published late), and that is right
 * for the mean, which weighs an old reading less. The shown gust is a MAXIMUM and weighs nothing:
 * on 29-sep at 21:13 Cesantes and the Bocana showed «racha 41» with 8-10 kt, from Vigo airport's
 * reading of 20:00, the gust of the front that had already passed. Readings without a time
 * (fixtures) still count.
 */
export const GUST_SHOWN_MAX_AGE_MIN = 60;

export function gustIsCurrent(time: Date | string | null | undefined, nowMs = Date.now()): boolean {
  if (time == null) return true;
  const t = new Date(time).getTime();
  return !Number.isFinite(t) || nowMs - t <= GUST_SHOWN_MAX_AGE_MIN * 60_000;
}

/** The spot gust only comes from sources this close, buoys included. */
export const SPOT_GUST_MAX_DIST_KM = 8;

/** Above this a station measures the mountain, not the water. The same limits as the server's
 *  wind-safety alert (windSafetyLogic reads them from here); Castrelo's water sits near 95 m. */
export const WATER_LEVEL_MAX_ALTITUDE_M = { rias: 150, embalse: 250 } as const;

/** The altitude limit of a spot's sector. A spot of no sector (a user's pin) takes the Rias one. */
export function waterLevelMaxAltitudeM(spotId: string): number {
  return getSpotsForSector('embalse').some((s) => s.id === spotId)
    ? WATER_LEVEL_MAX_ALTITUDE_M.embalse
    : WATER_LEVEL_MAX_ALTITUDE_M.rias;
}

export interface GustSource {
  gustKt: number | null;
  /** The same source's mean, to judge its gust (gustIsPlausible). */
  meanKt: number | null;
  distKm: number;
  time?: Date | string | null;
  /** Metres. Unknown counts: the map cannot tell it from sea level, and with the terrain model
   *  filling the stations that send none, almost none is unknown. Buoys: 0. */
  altitudeM?: number | null;
  blacklisted?: boolean;
  /** Which instrument measured it: two sources with the same id are one anemometer. */
  sensorId?: string;
}

/**
 * A gust above gustIsPlausible's ratio still counts when ANOTHER instrument around the spot gusts
 * at least this share of it in the same hour: a broken anemometer spikes alone, a front gusts
 * everywhere. 17-nov 11:48, Castrelo: SkyX 32 kt over a 10.5 mean and Prado 21 over 5.3, each just
 * past its own ratio, each backing the other; the card read «racha 15» from Remuíño while the
 * water was white. Replayed over 30 days and 16 spots (69,136 moments, stations only): 0.48 %
 * change, almost all on the front days (8-9, 15-17 nov); the FUERTE gate fires in 307 moments
 * instead of 287, all of them gusts of 30+ backed by 25+ on those days.
 */
export const GUST_CORROBORATION_RATIO = 0.6;
/** Below this mean the ratio is no evidence of anything (a dead mean with a gust is a fault). */
export const GUST_CORROBORATION_MIN_MEAN_KT = 2;
/** Even backed, a gust stays within max(5 x its mean, mean + 20): 40 kt over a 4 kt mean beside a
 *  real 35 is still a fault, and with the 35 it would close the FUERTE gate on its own. The real
 *  ones of the replay sat at 3-5x (AEMET's hourly maximum over its 10-min mean: up to 7x in light
 *  wind, inside the + 20). */
export const GUST_CORROBORATED_MAX_RATIO = 5;
export const GUST_CORROBORATED_MAX_EXCESS_KT = 20;

/** Whether a source is close, low, current and sane enough to say anything about the spot. */
function gustInRange(s: GustSource, nowMs: number, maxAltitudeM: number): boolean {
  if (s.gustKt == null || s.blacklisted || s.distKm > SPOT_GUST_MAX_DIST_KM) return false;
  if (s.altitudeM != null && s.altitudeM > maxAltitudeM) return false;
  if (s.meanKt == null || !(s.gustKt > 0) || s.gustKt < s.meanKt || s.gustKt > MAX_PLAUSIBLE_GUST_KT) return false;
  return gustIsCurrent(s.time, nowMs);
}

/** Indexes of the sources whose gust says something about this spot now (spotGustKt,
 *  gustGateReading): plausible on its own, or above its ratio and backed by another instrument. */
function countedGustIndexes(sources: GustSource[], nowMs: number, maxAltitudeM: number): number[] {
  const sensorOf = (i: number) => sources[i].sensorId ?? `source-${i}`;
  const inRange = sources.map((_, i) => i).filter((i) => gustInRange(sources[i], nowMs, maxAltitudeM));
  const backed = (i: number) => inRange.some((j) => sensorOf(j) !== sensorOf(i)
    && (sources[j].gustKt as number) >= GUST_CORROBORATION_RATIO * (sources[i].gustKt as number));
  const hasOther = (i: number) => inRange.some((j) => sensorOf(j) !== sensorOf(i));
  return inRange.filter((i) => {
    const s = sources[i];
    const gust = s.gustKt as number;
    if (gustIsPlausible(s.meanKt, gust)) {
      // A hobby station sets the gust alone only when it is the one instrument around the spot.
      return !isHobbySensor(s.sensorId) || !hasOther(i) || backed(i);
    }
    const mean = s.meanKt as number;
    if (mean < GUST_CORROBORATION_MIN_MEAN_KT) return false;
    if (gust > Math.max(GUST_CORROBORATED_MAX_RATIO * mean, mean + GUST_CORROBORATED_MAX_EXCESS_KT)) return false;
    return backed(i);
  });
}

/**
 * Stations of the hobby networks (Netatmo, Weather Underground, Meteoclimatic). Their gust needs
 * another instrument around the spot at GUST_CORROBORATION_RATIO of it, like a gust above its
 * ratio does. 24-nov: A Lanzada read «racha 17» from a Netatmo in Cambados, 6.5 km away on the
 * other shore, while the official station 900 m from the beach gusted 7; over 30 days that one
 * station set the gust of A Lanzada and Illa de Arousa in most of their calm hours.
 */
export function isHobbySensor(sensorId: string | undefined): boolean {
  return sensorId != null && /^(nt|wu|mc)_/.test(sensorId);
}

/**
 * The gust SHOWN and SENT for a spot, one rule for the map and the server: the highest plausible
 * gust of the last hour (peakPlausibleGustKt, gustIsCurrent) among the sources within 8 km,
 * buoys included, that sit at the height of the water (maxAltitudeM, per sector). On 30-sep
 * Cesantes showed «racha 14-15» at 15:34 with 8-10 kt and no gusts on its water, set by O Viso
 * (260 m, gusts of 15-17 between 15:30 and 15:40), and «racha 19-22» at 17:23 from the Vigo tide
 * gauge, 12 km away, during a burst that stayed on the south shore of Vigo while Cesantes had
 * 6 kt. A spot with no source at water level shows no gust: none is better than one measured
 * on a hill (Cesantes, whose one shore station is blacklisted for wind, is such a spot).
 */
export function spotGustKt(
  sources: GustSource[],
  nowMs = Date.now(),
  maxAltitudeM: number = WATER_LEVEL_MAX_ALTITUDE_M.rias,
): number | null {
  const gusts = countedGustIndexes(sources, nowMs, maxAltitudeM).map((i) => sources[i].gustKt as number);
  return peakPlausibleGustKt(gusts);
}

/** A gust of this much (as shown, in whole knots) at one instrument, backed by GUST_GATE_SECOND_KT
 *  at another, makes the spot FUERTE whatever its mean. 30 and 30 was tried first and closed
 *  nothing on 9-nov: around each spot one station passed 30 and the next stayed at 25-29 (Cangas
 *  34 with Porto de Vigo 29). 30 and 25 replayed from 1-aug: Centro Ria, Bocana and Vao on 2 days
 *  of 100 (29-sep and 9-nov), Castineiras, the most exposed, on 6. */
export const GUST_GATE_KT = 30;
export const GUST_GATE_SECOND_KT = 25;
/** On the map the gate stays closed this long after its last reading: stations report every 10
 *  minutes and a gust is not repeated in each one, so without it the colour flips cycle by cycle. */
export const GUST_GATE_HOLD_MS = 15 * 60_000;

/**
 * Two independent instruments around the spot with strong gusts, under the same rules as the gust
 * shown. Two because one anemometer is never enough for a warning, and a mast or a port roof can
 * gust alone. Null when they are not there.
 */
export function gustGateReading(
  sources: GustSource[],
  nowMs = Date.now(),
  maxAltitudeM: number = WATER_LEVEL_MAX_ALTITUDE_M.rias,
): { peakKt: number; secondKt: number } | null {
  const bySensor = new Map<string, number>();
  for (const i of countedGustIndexes(sources, nowMs, maxAltitudeM)) {
    const s = sources[i];
    const sensor = s.sensorId ?? `source-${i}`;
    bySensor.set(sensor, Math.max(bySensor.get(sensor) ?? 0, s.gustKt as number));
  }
  const [peakKt, secondKt] = [...bySensor.values()].sort((a, b) => b - a);
  if (peakKt === undefined || secondKt === undefined) return null;
  return Math.round(peakKt) >= GUST_GATE_KT && Math.round(secondKt) >= GUST_GATE_SECOND_KT ? { peakKt, secondKt } : null;
}

/** Whether a hard gate is the gust one. It closes a spot but invites nobody: no opportunity alert. */
export function isGustGate(gate: string | null | undefined): boolean {
  return gate?.startsWith('Rachas') ?? false;
}

function gustSourcesOf(
  stationData: { reading: NormalizedReading; distKm: number; station?: { altitude?: number | null } }[],
  buoyData: { buoy: BuoyReading; distKm: number }[],
): GustSource[] {
  return [
    ...stationData.map(({ reading, distKm, station }) => ({
      gustKt: reading.windGust == null ? null : msToKnots(reading.windGust),
      meanKt: reading.windSpeed == null ? null : msToKnots(reading.windSpeed),
      distKm,
      time: reading.timestamp,
      altitudeM: station?.altitude ?? null,
      blacklisted: isWindBlacklisted(reading.stationId),
      sensorId: reading.stationId,
    })),
    ...buoyData.map(({ buoy, distKm }) => ({
      gustKt: buoy.windGust == null ? null : msToKnots(buoy.windGust),
      meanKt: buoy.windSpeed == null ? null : msToKnots(buoy.windSpeed),
      distKm,
      time: buoy.timestamp,
      altitudeM: 0,
      sensorId: LAND_STATION_BUOY_COPIES.get(buoy.stationId) ?? `buoy_${buoy.stationId}`,
    })),
  ];
}

/** The map's side of spotGustKt. localGustKt stays as it was for the Cesantes detector, which
 *  was validated with it. */
export function reportedGustKt(
  stationData: { reading: NormalizedReading; distKm: number; station?: { altitude?: number | null } }[],
  buoyData: { buoy: BuoyReading; distKm: number }[],
  nowMs = Date.now(),
  maxAltitudeM: number = WATER_LEVEL_MAX_ALTITUDE_M.rias,
): number | null {
  return spotGustKt(gustSourcesOf(stationData, buoyData), nowMs, maxAltitudeM);
}

/**
 * The gust of an hourly station that arrives too late to be shown as the spot's gust. An AEMET
 * reading is the maximum of the hour that ends at its time and lands 95-115 min later, so the
 * 60-min limit of the shown gust (GUST_SHOWN_MAX_AGE_MIN) hides it always: on 19-dic Castrelo
 * never showed Ribadavia's 35-40 kt. It is shown apart, named and with its hour, and decides
 * nothing (verdict, gust gate and alerts stay with the gust of now).
 * Same filters as the shown gust (within 8 km, at the height of the water, not blacklisted, a
 * sane gust over its mean), an hourly network only, no older than LATE_HOURLY_GUST_MAX_AGE_MIN,
 * and above the gust already shown, or it says nothing new.
 */
export const LATE_HOURLY_GUST_MAX_AGE_MIN = 180;

/** «racha 40 en Ribadavia (10-11 h)»: the measured gust of an hourly station, with the hour it
 *  belongs to (the reading closes the hour). Station names come in capitals from AEMET. */
export function lateGustText(g: { kt: number; stationName: string; hourEndMs: number }): string {
  const name = titleCaseStation(g.stationName);
  const end = madridHour(g.hourEndMs);
  const start = (end + 23) % 24;
  return `racha ${Math.round(g.kt)} en ${name} (${start}-${end} h)`;
}

/**
 * When the figure rests on an old reading, say it: «medido hace 1 h 40 en Ribadavia». The station
 * with the most weight carries at least half of it and its reading is an hour old or more. On
 * 19-dic Castrelo showed 16 kt from a Ribadavia reading of almost two hours and nothing said so.
 * Null otherwise: a fresh figure needs no note.
 */
export const FIGURE_AGE_SAY_MIN = 60;
export const FIGURE_AGE_MIN_WEIGHT_PCT = 50;

export function spotFigureAge(contributions: WindContribution[] | undefined | null): string | null {
  const top = contributions?.[0];
  if (!top || top.ageMin == null || top.weightPct < FIGURE_AGE_MIN_WEIGHT_PCT || top.ageMin < FIGURE_AGE_SAY_MIN) return null;
  const h = Math.floor(top.ageMin / 60);
  const m = top.ageMin % 60;
  const age = m === 0 ? `${h} h` : `${h} h ${m}`;
  return `medido hace ${age} en ${titleCaseStation(top.name)}`;
}

/** AEMET names come in capitals: «RIBADAVIA» -> «Ribadavia», «VIGO AEROPUERTO» -> «Vigo Aeropuerto». */
export function titleCaseStation(name: string): string {
  return name.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}


export interface LateHourlyGust {
  kt: number;
  stationName: string;
  /** End of the hour the gust belongs to (the reading's time). */
  hourEndMs: number;
}

export function lateHourlyGust(
  stationData: { reading: NormalizedReading; distKm: number; station?: { name?: string; altitude?: number | null } }[],
  shownGustKt: number | null,
  nowMs = Date.now(),
  maxAltitudeM: number = WATER_LEVEL_MAX_ALTITUDE_M.rias,
): LateHourlyGust | null {
  let best: LateHourlyGust | null = null;
  for (const { reading, distKm, station } of stationData) {
    if (reading.windGust == null || reading.windSpeed == null) continue;
    if (sourceCadenceMin(reading.stationId) < 60 || isWindBlacklisted(reading.stationId)) continue;
    if (distKm > SPOT_GUST_MAX_DIST_KM) continue;
    if (station?.altitude != null && station.altitude > maxAltitudeM) continue;
    const t = reading.timestamp.getTime();
    const ageMin = (nowMs - t) / 60_000;
    if (!Number.isFinite(t) || ageMin <= GUST_SHOWN_MAX_AGE_MIN || ageMin > LATE_HOURLY_GUST_MAX_AGE_MIN) continue;
    const gust = msToKnots(reading.windGust);
    const mean = msToKnots(reading.windSpeed);
    if (mean < GUST_CORROBORATION_MIN_MEAN_KT || gust < mean || gust > MAX_PLAUSIBLE_GUST_KT) continue;
    if (gust > Math.max(GUST_CORROBORATED_MAX_RATIO * mean, mean + GUST_CORROBORATED_MAX_EXCESS_KT)) continue;
    if (shownGustKt != null && Math.round(gust) <= Math.round(shownGustKt)) continue;
    if (best === null || gust > best.kt) best = { kt: Math.round(gust * 10) / 10, stationName: station?.name ?? reading.stationId, hourEndMs: t };
  }
  return best;
}

/** Peak gust from the CLOSEST sources only (stations <= 8 km, buoys <= 12 km), so a distant
 *  mountain or ocean gust does not inflate a sheltered spot. Rejected as a sensor glitch above
 *  45 kt or above 3x the RAW mean (the calibrated mean carries a per-spot constant that says
 *  nothing about the anemometer). Exported so the Cesantes detector receives the same gust the
 *  score shows: it used to get `wind.gustKt`, a field that does not exist, i.e. always null. */
export function localGustKt(
  stationData: { reading: NormalizedReading; distKm: number }[],
  buoyData: { buoy: BuoyReading; distKm: number }[],
  rawAvgKt: number,
): number | null {
  let gustKt: number | null = null;
  for (const { reading, distKm } of stationData) {
    if (reading.windGust != null && distKm <= 8) {
      const gKt = msToKnots(reading.windGust);
      if (gustKt === null || gKt > gustKt) gustKt = gKt;
    }
  }
  for (const { buoy, distKm } of buoyData) {
    if (buoy.windGust != null && distKm <= 12) {
      const gKt = msToKnots(buoy.windGust);
      if (gustKt === null || gKt > gustKt) gustKt = gKt;
    }
  }
  if (gustKt !== null && (gustKt > MAX_PLAUSIBLE_GUST_KT || (rawAvgKt > 0 && gustKt > rawAvgKt * 3))) gustKt = null;
  return gustKt === null ? null : Math.round(gustKt * 10) / 10;
}

// ── Public API ───────────────────────────────────────────────

/**
 * Marks the wind verdicts provisional while a coastal sector's buoys have not
 * arrived yet. They load a few seconds after the stations, and a ria scored
 * without them reads 2-6 kt low (no over-water source, no free-stream direction
 * to demote the sheltered stations) and corrects itself seconds later: the
 * same "calculando" contract as the cold-load gate. Surf spots (wave verdict)
 * and hard gates (danger always shows) are left as they are.
 */
export function markProvisionalUntilBuoys(
  scores: Map<string, SpotScore>,
  spots: SailingSpot[],
): Map<string, SpotScore> {
  const surf = new Set<string>(spots.filter((sp) => sp.category === 'surf').map((sp) => sp.id));
  const out = new Map<string, SpotScore>();
  for (const [id, sc] of scores) {
    out.set(id, surf.has(id) || sc.hardGateTriggered !== null ? sc : { ...sc, provisional: true });
  }
  return out;
}

/**
 * Score all spots with current data.
 * Returns a Map of spotId → SpotScore.
 * Accepts spots array to support multiple sectors.
 */
export function scoreAllSpots(
  spots: SailingSpot[],
  stations: NormalizedStation[],
  readings: Map<string, NormalizedReading>,
  buoys: BuoyReading[],
  thermalData?: SpotThermalContext,
  /** Kept for callers; unused since v2.192.0 (the NAO/AO modulation was never validated). */
  _teleconnections?: TeleconnectionIndex[],
  readingHistory?: Map<string, NormalizedReading[]>,
  /** Precipitation samples per station for the rain veto. The ingestor passes what it read
   *  from the database; the browser omits it and the samples come from readingHistory. */
  precipHistory?: Map<string, PrecipSample[]>,
  /** 850 hPa wind for the sector (synopticRegime.ts). A front aloft vetoes every thermal
   *  boost. Omitted (or no data) = no veto, as before it existed. */
  upperWind?: UpperWind | null,
  /** Map only (verdictHold.ts): the hold state per spot, updated in place. The server omits it
   *  and keeps the raw verdict for alerts and spot_scores. */
  verdictHold?: { states: Map<string, VerdictHoldState>; nowMs: number },
  /** CESGA SWAN wave height at each spot's centre (m), when it answered. Spots closed by the sea
   *  decide on it; without it the buoy times the spot's coastalFactor (spotWaveLocal.ts). */
  swanBySpot?: Map<string, number>,
): Map<string, SpotScore> {
  const results = new Map<string, SpotScore>();
  const computedAt = new Date();
  // Frontal flow vetoes the breeze boosts everywhere; strong NNE-E aloft only on the coast,
  // where it was measured (synopticRegime.ts). The reservoir keeps the frontal rule alone.
  const regimeCoastal = assessSynopticRegime(upperWind, { coastal: true });
  const regimeInland = assessSynopticRegime(upperWind);

  // ── Cold-load readiness gate (O3 — honest "calculando" state) ────────
  // On a cold load (F5, shared ?spot= deep-link, sector switch) the sector's
  // reading set fills in waves: cache hydration first (possibly stale), then
  // each source's fetch. A verdict computed from that partial set can be
  // confidently WRONG for 1-2 polling cycles (real case: Cesantes "BUENO 12kt"
  // that corrects to "NAVEG 8kt" once the rest of the network lands).
  // Criterion — cheap, measured only from what this function already receives:
  //   provisional = reading set clearly partial AND <2 wind sources for the spot.
  // "Clearly partial" = fewer than 40% of the sector's discovered stations have
  // a FRESH (<STALE_THRESHOLD_MIN) reading. BOTH legs are required:
  //   - The <2-sources leg alone would stick "cargando" forever on calm days:
  //     the Embalse regularly runs on a single wind contribution (castrelo has
  //     2 preferred stations — skyx_SKY100 + aemet_1484C — and either can read
  //     <1kt and drop out of the consensus). A 1-source verdict over a COMPLETE
  //     reading set is a legitimate low-confidence verdict (scoringConfidence
  //     'low' already surfaces that in the popup), NOT a loading state.
  //   - The partial-set leg alone would hide 2+-corroborated verdicts that are
  //     already grounded enough to show.
  // The flag clears by DATA, not by time: once the fetch waves land, the fresh
  // count crosses the ratio and provisional drops. In steady state the ratio
  // sits near 1 (currentReadings persists across polls), so the gate can only
  // re-arm on a genuine reset (sector switch) or a massive network outage —
  // where "esperando estaciones" is literally true.
  const nowMs = computedAt.getTime();
  const freshMs = STALE_THRESHOLD_MIN * 60_000;
  let freshReadingCount = 0;
  for (const r of readings.values()) {
    if (nowMs - r.timestamp.getTime() <= freshMs) freshReadingCount++;
  }
  const readingSetPartial =
    stations.length >= PROVISIONAL_MIN_STATIONS &&
    freshReadingCount < stations.length * PROVISIONAL_FRESH_RATIO;

  noteReadingTimes(readings, Date.now());
  const lateSources = lateSourceAges(readings, Date.now());

  for (const spot of spots) {
    const regimeVeto = INLAND_SPOT_IDS.has(spot.id) ? regimeInland : regimeCoastal;
    const stationData = selectStationsForSpot(spot, stations, readings, lateSources);
    const buoyData = selectBuoysForSpot(spot, buoys);

    const wind = computeSpotWindConsensus(spot, stationData, buoyData, regimeVeto);
    // Waves get their own, wider freshness window. Everything else on this
    // list (wind, theta-v, humidity, bocana) stays on the strict wind-scale
    // gate — swell is the only field here slow enough to survive the PORTUS
    // publication lag without misleading anyone. Only the spot's own wave buoys count
    // (SailingSpot.waveBuoys): the nearest buoy with a wave is usually open ocean.
    const waveSet = new Set(spot.waveBuoys ?? []);
    const buoyWaves = extractWaveConditions(
      selectBuoysForSpot(spot, buoys, BUOY_WAVE_MAX_MIN).filter((d) => waveSet.has(d.buoy.stationId)),
    );
    // The sea at the spot, not at the open-ocean buoy (spotWaveLocal.ts). SWAN only counts with
    // a buoy reading alongside: the spot's sea state stays tied to a measurement.
    const local = buoyWaves ? localWaveHeight(spot, buoyWaves.waveHeight, swanBySpot?.get(spot.id)) : null;
    const waves = buoyWaves
      ? { ...buoyWaves, localHeight: local?.heightM ?? null, localSource: local?.source ?? null }
      : null;

    // Water temp + dew point from nearest buoy.
    // SURF spots SKIP the buoy water temp: the closest buoy can sit in a totally
    // different water mass than an exposed surf beach. Real case: Patos grabbed
    // A Guarda (Miño river mouth, ~28km south) at 15.5°C — river-cooled — while
    // Patos / Cabo Silleiro were ~18°C. Same "distant buoys != beach conditions"
    // trap the engine already avoids for waves. With waterTemp left null, the
    // SpotPopup falls back to the per-spot MOHID model (localized SST), or shows
    // nothing rather than a wrong number.
    const skipBuoyWaterTemp = spot.category === 'surf';
    let waterTemp: number | null = null;
    let dewPoint: number | null = null;
    for (const { buoy } of buoyData) {
      if (!skipBuoyWaterTemp && waterTemp === null && buoy.waterTemp !== null) waterTemp = buoy.waterTemp;
      if (dewPoint === null && buoy.dewPoint !== null) dewPoint = buoy.dewPoint;
      if ((skipBuoyWaterTemp || waterTemp !== null) && dewPoint !== null) break;
    }

    // Pass thermal data to scoring when spot has thermalDetection
    const spotThermal = spot.thermalDetection ? thermalData : undefined;

    // Cesantes canalization prediction — feeds scoring override when stations
    // under-read by ≥4kt during thermal breeze hours. Detector is gated by
    // physics (ΔT ≥2°C + hour 12-20 + airTemp ≥16°C), not always-on, and vetoed
    // by rain at the spot's own stations (rainVeto.ts).
    let channelingPrediction: CesantesPrediction | null = null;
    let rainVeto: RainVeto | null = null;
    if (spot.id === 'cesantes') {
      // Each station's rain read with its own network's meaning (precipSemantics.ts).
      rainVeto = assessRainVeto({
        stationIds: stationData.map((sd) => sd.station.id),
        precip: new Map(stationData.map((sd) => [
          sd.station.id,
          precipHistory?.get(sd.station.id)
            ?? precipSamplesFromHistory(readingHistory?.get(sd.station.id), sd.reading),
        ])),
        nowMs: computedAt.getTime(),
      });
      // Bug v2.81.31: stationData is not distance-sorted, so .find() may return
      // a far station with a low temp (e.g. interior 15°C) → ΔT goes negative
      // → detector inactive. Same logic as score.airTemp computed later in the
      // same loop. Sort by distance first to get the *nearest* station's temp,
      // matching what SpotPopup reads from score.airTemp.
      const airTempLocal = [...stationData]
        .sort((a, b) => a.distKm - b.distKm)
        .find(s => s.reading.temperature !== null)?.reading.temperature ?? null;
      const localStationKt = wind?.avgSpeedKt ?? null;
      // Climatological SST fallback for Ría de Vigo interior (Rande area).
      // Required when the closest buoys (Rande 1251 ObsCosteiro) don't report
      // a waterTemp sensor — SpotPopup falls back to MOHID fetch but the
      // scoring engine has no fetch access. Gated by airTempLocal >= 20°C
      // so the fallback only kicks in during clear summer-like conditions
      // where the canalization is physically plausible (May-Sep daytime),
      // not on cold/marginal days where the prediction would be unreliable.
      // Values from MOHID monthly climatology, ±1°C accurate for inner ría.
      const RIA_VIGO_INTERIOR_SST_BY_MONTH = [
        13, 13, 13, 14, 16, 18, 20, 21, 20, 18, 16, 14, // Jan..Dec
      ];
      const summerLike = airTempLocal !== null && airTempLocal >= 20;
      const waterTempForDetector = waterTemp
        ?? (summerLike ? RIA_VIGO_INTERIOR_SST_BY_MONTH[new Date().getMonth()] : null);
      // Peak radiation INLAND, not over the spot. Cesantes can sit under mist
      // and still blow — the engine pulling the air is the thermal low further
      // in. What kills the boost is the interior being covered too, which is a
      // front rather than a sea breeze.
      // From every station the engine was handed, not just the spot's (they sit within 12 km and
      // only one of them is inland): the zone itself (box + 22 km) decides, the same on map and server.
      const solarRadInterior = computeInteriorSolar(stations, readings);
      // Porto de Vigo for the rebound test, read by id from every reading the engine was handed
      // (11.5 km away, at the edge of the spot's radius: the station list may weigh or drop it).
      const port = readings.get(PORT_VIGO_STATION_ID);
      const portAt = port ? (port.timestamp instanceof Date ? port.timestamp.getTime() : new Date(port.timestamp as unknown as string).getTime()) : NaN;
      const portWind = freshPortWind(port ? {
        kt: port.windSpeed == null ? null : msToKnots(port.windSpeed),
        dirDeg: port.windDirection,
        atMs: portAt,
      } : null, computedAt.getTime());
      channelingPrediction = predictCesantesCanalization(
        airTempLocal, waterTempForDetector, localStationKt, wind?.dirDeg ?? null,
        solarRadInterior,
        localGustKt(stationData, buoyData, wind?.rawAvgSpeedKt ?? 0),
        rainVeto?.vetoed ? rainVeto : regimeVeto,
        portWind,
      );
    }

    // Hold through noise on a line only for wind verdicts; surf spots and hard gates go straight.
    const settle = verdictHold && spot.category !== 'surf'
      ? (raw: SpotVerdict, kt: number): SpotVerdict => {
          const prev = verdictHold.states.get(spot.id);
          const out = settleVerdict(prev, raw, verdictHold.nowMs, isClearlyPastLine(prev?.shown, raw, kt, spot.id));
          verdictHold.states.set(spot.id, out.state);
          return out.shown;
        }
      : undefined;
    const gustLatch = verdictHold?.states.get(spot.id)?.gustGate;
    const scored = scoreSpot(spot, wind, waves, waterTemp, spotThermal, buoyData, stationData, channelingPrediction, rainVeto, regimeVeto, settle);
    let { score, verdict, hardGate, summary, reason, thermalBoosted, effectiveWindKt, humiditySignal, thetaVGradient, channelingPossibleKt } = scored;
    const bocanaState = scored.bocana;
    let gustGate = verdictHold && hardGate !== null && isGustGate(hardGate)
      ? { hardGate, summary, atMs: verdictHold.nowMs }
      : undefined;
    if (verdictHold && gustLatch && hardGate === null && verdict !== 'unknown'
      && verdictHold.nowMs - gustLatch.atMs < GUST_GATE_HOLD_MS) {
      score = 0;
      verdict = 'strong';
      hardGate = gustLatch.hardGate;
      summary = gustLatch.summary;
      reason = undefined;
      gustGate = gustLatch;
    }
    // Early returns of scoreSpot (danger gates, no wind) never reach settle: they are shown at once
    // and become the state, so the next ordinary verdict is compared with what the map showed.
    if (verdictHold && (hardGate !== null || verdict === 'unknown')) {
      const state = settleVerdict(undefined, verdict, verdictHold.nowMs, true).state;
      verdictHold.states.set(spot.id, gustGate ? { ...state, gustGate } : state);
    }

    // Scoring confidence based on source count and type
    const sourceCount = wind?.stationCount ?? 0;
    const scoringConfidence: 'high' | 'medium' | 'low' =
      sourceCount >= 3 ? 'high' : sourceCount >= 2 ? 'medium' : 'low';

    // Provisional gate (see readingSetPartial above). Never for surf spots —
    // their verdict is wave-based (marine forecast pipeline, already fixed via
    // closest-hour) and must not flicker to "cargando" over the WIND set.
    // Never over a hard gate — hiding "35kt peligroso" behind "calculando"
    // would hurt the safety objective (O2); danger verdicts always render.
    const provisional =
      spot.category !== 'surf' &&
      readingSetPartial &&
      sourceCount < PROVISIONAL_MIN_WIND_SOURCES &&
      hardGate === null;
    // The map shows «Calculando…» for it: a verdict nobody saw is no reference for the next one.
    if (verdictHold && provisional) verdictHold.states.delete(spot.id);

    // NAO/AO no longer modulates the score nor adds a line to the summary (v2.192.0): a textbook
    // rule («NAO+ = steadier wind») never checked against our data, applied at up to +-12 %, and on
    // 21-oct with an index three weeks old (NOAA's file stopped on 30-sep).

    // ── Upwind propagation signal (frontal only) ─────────
    // If upwind stations show wind in a pattern direction but spot is calm → score boost
    if (spot.upwindStations && spot.upwindStations.length > 0 && verdict === 'calm') {
      for (const upId of spot.upwindStations) {
        const upReading = readings.get(upId);
        // Absence check, not falsiness: windDirection 0 = North is real data,
        // and a falsy guard silently skipped every due-north upwind station.
        if (upReading?.windSpeed == null || upReading.windDirection == null) continue;
        const upKt = msToKnots(upReading.windSpeed);
        if (upKt < 6) continue; // Need meaningful wind upwind
        // Check if upwind direction matches a frontal pattern (NOT thermal — thermal is local)
        const isFrontalDir = spot.windPatterns.some(
          (p) => angleDifference(upReading.windDirection!, p.direction) <= 45,
        );
        if (isFrontalDir) {
          score = Math.min(100, score + 8);
          summary += ` · Viento ${upKt.toFixed(0)}kt detectado en costa`;
          if (reason) reason += ` Viento de ${upKt.toFixed(0)} kt en la costa.`;
          break;
        }
      }
    }

    // ── Wind trend detection (30min window) ──────────────
    // Near stations only (half the radius, at least 6 km) or the spot's own, never an
    // excluded anemometer, and two moving together (windTrendService).
    const preferredIds = new Set(spot.preferredStations);
    const windTrend = readingHistory
      ? analyzeSpotWindTrend(
        stationData.map((s) => ({ id: s.station.id, distKm: s.distKm, preferred: preferredIds.has(s.station.id) })),
        readingHistory, readings, Math.max(6, spot.radiusKm / 2), isWindBlacklisted,
      )
      : null;

    // Wind building → score bonus (early signal for user)
    if (windTrend && verdict !== 'unknown') {
      if (windTrend.signal === 'rapid') score = Math.min(100, score + 10);
      else if (windTrend.signal === 'building') score = Math.min(100, score + 5);
      // Add trend to summary
      if (windTrend.label) summary += ` · ${windTrend.label}`;
    }

    // Gust from sources within 8 km at the height of the water, buoys included, each checked
    // against its own mean (spotGustKt, the same rule as the server).
    const gustKt = reportedGustKt(stationData, buoyData, Date.now(), waterLevelMaxAltitudeM(spot.id));
    const lateGust = lateHourlyGust(stationData, gustKt, Date.now(), waterLevelMaxAltitudeM(spot.id));

    // Air temp & humidity from nearest station with valid data (IDW-weighted by distance)
    let airTemp: number | null = null;
    let humidity: number | null = null;
    // Sort by distance, pick nearest with data
    const sortedStations = [...stationData].sort((a, b) => a.distKm - b.distKm);
    for (const { reading } of sortedStations) {
      if (airTemp === null && reading.temperature !== null) airTemp = reading.temperature;
      if (humidity === null && reading.humidity !== null) humidity = reading.humidity;
      if (airTemp !== null && humidity !== null) break;
    }
    // Fallback: check buoy humidity (Rande has humidity from ObsCosteiro but no wind)
    if (humidity === null) {
      for (const { buoy } of buoyData) {
        if (buoy.humidity !== null && buoy.humidity > 0) {
          humidity = buoy.humidity;
          break;
        }
      }
    }

    // Wind chill (sensación térmica) — Environment Canada formula
    // Valid when T < 10°C and wind > 4.8 km/h
    let windChill: number | null = null;
    if (airTemp !== null && wind !== null) {
      const windKmh = wind.avgSpeedKt * 1.852; // kt → km/h
      if (airTemp < 10 && windKmh > 4.8) {
        windChill = Math.round(
          (13.12 + 0.6215 * airTemp - 11.37 * Math.pow(windKmh, 0.16) +
            0.3965 * airTemp * Math.pow(windKmh, 0.16)) * 10,
        ) / 10;
      }
    }

    // Heat index (sensación térmica calor) — Rothfusz regression (NWS)
    // Valid when T > 27°C and HR > 40%
    let heatIndex: number | null = null;
    if (airTemp !== null && humidity !== null && airTemp > 27 && humidity > 40) {
      const tf = airTemp * 9 / 5 + 32; // °C → °F for formula
      const rh = humidity;
      let hi = -42.379 + 2.04901523 * tf + 10.14333127 * rh
        - 0.22475541 * tf * rh - 0.00683783 * tf * tf
        - 0.05481717 * rh * rh + 0.00122874 * tf * tf * rh
        + 0.00085282 * tf * rh * rh - 0.00000199 * tf * tf * rh * rh;
      hi = (hi - 32) * 5 / 9; // °F → °C
      heatIndex = Math.round(hi * 10) / 10;
    }

    results.set(spot.id, {
      spotId: spot.id,
      spotName: spot.name,
      verdict,
      score,
      summary,
      reason,
      wind,
      waves,
      waterTemp,
      airTemp,
      humidity,
      windChill,
      heatIndex,
      windDirDeg: wind?.dirDeg ?? null,
      hardGateTriggered: hardGate,
      hardGateKind: hardGate == null ? null : hardGate.startsWith('Oleaje') ? 'wave' : 'wind',
      thermal: spot.thermalDetection ? (thermalData ?? null) : null,
      hasStormAlert: thermalData?.hasStormAlert ?? false,
      thermalBoosted,
      effectiveWindKt,
      scoringConfidence,
      provisional,
      gustKt,
      lateHourlyGust: lateGust,
      windTrend,
      dewPoint,
      humiditySignal,
      thetaVGradient,
      rainVeto,
      regimeVeto,
      channeling: channelingPrediction,
      channelingPossibleKt: channelingPossibleKt ?? null,
      bocana: bocanaState ?? null,
      computedAt,
    });
  }

  return results;
}

