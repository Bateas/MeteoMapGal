/**
 * Quality control for incoming station readings.
 *
 * The rule this module exists to enforce: **the filter gets re-tuned, the
 * archive is forever.** Quality control must MARK a reading, never destroy it.
 *
 * The project already learned this the expensive way with fire detections,
 * where the display filter ran before the INSERT and years of night-time and
 * low-confidence hotspots were lost for good. `readings` had the same shape of
 * bug: a gust above 45kt, or more than 3x the mean, was set to null on its way
 * into the database with nothing kept and nothing recorded. Three things
 * followed from that, all of them permanent:
 *
 *  1. The 45kt threshold could never be re-tuned, because re-tuning needs the
 *     population of readings the threshold rejected, and that population was
 *     being erased as it arrived.
 *  2. A degrading anemometer was undetectable. There was no way to ask "which
 *     station gets its gusts rejected fifty times a month" — and the whole
 *     station bias map rests on knowing which sensors to trust.
 *  3. A genuine 50kt gust in a real storm was the single most likely value in
 *     the year to be censored, because the most important event looks the most
 *     like a glitch.
 *
 * What this does NOT change: the clean columns. `windSpeed` and `windGust` come
 * out of here exactly as they did before, rejections nulled, so every consumer
 * — scoring, alerts, the aggregates — sees precisely what it saw yesterday. The
 * archive is purely additive: the original value and the reason are recorded
 * alongside, and nothing downstream has to know they exist yet.
 */

import type { NormalizedReading } from '../src/types/station.js';
import { gustComparableToMean } from '../src/services/gustSemantics.js';
import { fastDistanceKm } from '../src/services/idwInterpolation.js';

/**
 * Above this, a gust is treated as a sensor artefact (~90kt). It was 23 m/s (~45kt) until
 * 29-sep, when a front took 441 real gusts from 25 stations out of the clean column in one
 * morning: A Gándara 72 kt, O Xistral and Penedo do Galo 64, Punta Langosteira 60, Fisterra 53,
 * Ons 47, all with gust factors of 1.3-1.8 over their own means. The clean column is what the
 * map, the alerts and the model read, so at the peak of a gale the most exposed stations were
 * the ones dropping out. Galician capes do reach 80-90 kt in the big storms. A spike like the
 * SkyX's 97 kt among single-digit neighbours is caught by the ratio test below (its own mean is
 * low), and by this ceiling when its mean is zero.
 */
export const MAX_PLAUSIBLE_GUST_MS = 46;

/** A gust more than this multiple of the mean is treated as an artefact. */
export const MAX_GUST_RATIO = 3;

/**
 * The ratio test only applies from this gust up. In light air real gusts routinely run four or
 * five times the mean, and below this a gust cannot mislead anyone: over 22-25 Sep, 90% of the
 * gusts the ratio discarded were under 4 m/s against a 0.3 m/s mean, and a gust rising under a
 * flat mean is how a breeze announces itself (O Viso before the Cesantes breeze, 25 Sep).
 */
export const GUST_RATIO_MIN_MS = 8;

/** Above this, a sustained wind is not physically plausible here (~97kt). */
export const MAX_PLAUSIBLE_SPEED_MS = 50;

/**
 * Above this, solar radiation did not happen — it was measured wrong.
 *
 * The solar constant is ~1361 W/m² at the top of the atmosphere, and what
 * reaches a horizontal surface is that times the sine of the sun's elevation.
 * At this latitude the sun never gets higher than about 71°, even at the
 * solstice, so the absolute ceiling on a horizontal plane is 1361 × sin(71°) ≈
 * 1290 W/m² — before the atmosphere takes its cut. Nothing on the ground can
 * exceed what arrives above it.
 *
 * Deliberately well above the ~1000 W/m² of a clear midday, because cloud
 * enhancement is real: light reflected off the edge of a cumulus can briefly
 * push a pyranometer past the clear-sky maximum, and that is a genuine
 * measurement worth keeping. This cap only rejects the impossible.
 *
 * Measured on 8 Aug 2026: one station reporting 1360 W/m² while the network
 * median sat at 773. It matters because several detectors use ABSOLUTE
 * radiation thresholds — 250 W/m² decides "the sun is out" for the rain
 * discriminator and for Cesantes channelling, 350 for the fog signature — so an
 * inflated reading certifies sunshine where there is none.
 */
export const MAX_PLAUSIBLE_SOLAR_WM2 = 1300;

/**
 * Dew point may equal the air temperature — that is saturation, fog weather —
 * but it cannot exceed it. Air holding more water than it can hold is not a
 * weather event, it is two sensors disagreeing.
 *
 * The tolerance absorbs rounding: sources publish to one decimal, and some
 * derive dew point from temperature and humidity with their own rounding on
 * top, so a genuinely saturated reading can land a tenth or two above.
 */
export const DEWPOINT_TOLERANCE_C = 0.5;

/** Outside this, a temperature is an instrument fault, not weather. The record
 *  low anywhere in Galicia is around -20°C in the mountains and the Spanish
 *  record high is 47°C, so this is generous on both ends by design: it exists
 *  to catch the -35°C that a broken station once fed into a daily summary, not
 *  to referee heatwaves. */
export const MIN_PLAUSIBLE_TEMP_C = -25;
export const MAX_PLAUSIBLE_TEMP_C = 50;

/** Outside this, a pressure is a sensor or unit fault: the same range the normalizer
 *  already applied to MeteoGalicia and AEMET. Wunderground and Meteoclimatic came in
 *  unchecked, and wu_IVILAG10 stored 0.34 hPa all day on 28-sep. A station that reports
 *  its own level instead of sea level (15-20 hPa low in the valleys) is still inside. */
export const MIN_PLAUSIBLE_PRESSURE_HPA = 900;
export const MAX_PLAUSIBLE_PRESSURE_HPA = 1100;

/**
 * Reasons a reading was corrected, as a bitmask so several can coexist and a
 * single column can be counted per station and per month later on.
 */
export const QC_OK = 0;
/** Gust above the absolute cap. */
export const QC_GUST_ABSOLUTE = 1;
/** Gust above the allowed multiple of the mean. */
export const QC_GUST_RATIO = 2;
/** Sustained wind above the absolute cap. */
export const QC_SPEED_ABSOLUTE = 4;
/** Zero from an anemometer that has not moved in a day — stopped, not calm. */
export const QC_ANEMOMETER_STUCK = 8;
/** Solar radiation above what physically arrives at this latitude. */
export const QC_SOLAR_IMPOSSIBLE = 16;
/** Dew point above the air temperature: one of the two sensors is wrong. */
export const QC_DEWPOINT_ABOVE_TEMP = 32;
/** Temperature outside anything this region produces. */
export const QC_TEMP_IMPLAUSIBLE = 64;
/** Pressure outside anything the atmosphere produces at sea level. */
export const QC_PRESSURE_IMPLAUSIBLE = 128;

/** Gust above the ratio, but kept: neighbours measured as much at the same time (keepCorroboratedGusts). */
export const QC_GUST_RATIO_CORROBORATED = 256;
/** Temperature far from the station's own last good one, and no neighbour measured it (dropIsolatedTemperatureJumps). */
export const QC_TEMP_JUMP = 512;
/** Humidity no air has (zero, or above saturation), or sent by a probe whose temperature is missing because it failed. */
export const QC_HUMIDITY_IMPLAUSIBLE = 1024;

/** Under this, no humidity. The driest air measured here is 4-5 % (Cabeza de Manzaneda and Lardeira, above the
 *  inversion of 25-26 Dec 2026), so a low value is not a fault by itself: only zero is. */
export const MIN_PLAUSIBLE_HUMIDITY_PCT = 1;
/** Without a temperature next to it, humidity this low is a failed probe: MeteoGalicia leaves the temperature empty
 *  in some of those readings and still sends the 4 %. The real 4-5 % came with a good temperature. */
export const PROBE_FAILED_HUMIDITY_PCT = 5;
/** Without a temperature, humidity this far off the station's last good one within the hour is the way in or out
 *  of the failure (Lourizán, 10 Nov 2026: 72 %, then 24 %, then 4 %). */
export const PROBE_HUMIDITY_JUMP = 30;
/** Under this, and that far off the last good one, it is not believed even after hours without a word: a failure
 *  that sends nothing at all ends the same way (Lourizán, 24 Nov 2026: silence, then 14 %, then 12 C). */
export const PROBE_LOW_HUMIDITY_PCT = 30;
/** Up to this, a sensor reading a little over saturation (Coruña-Dique sent 105-106 % for days): stored as 100. */
export const MAX_OVERSHOOT_HUMIDITY_PCT = 110;

/**
 * A temperature is a suspect jump from this far off the station's own last good reading. In March-December 2026
 * no healthy ten-minute official station moved this much between readings; hourly ones did (a valley losing its
 * fog), which is why the jump alone never decides and the neighbours do.
 */
export const TEMP_JUMP_C = 8;
/** Neighbours this near, this close in time, with a temperature this similar, say the jump is real. */
export const TEMP_JUMP_NEIGHBOUR_KM = 30;
export const TEMP_JUMP_WINDOW_MS = 75 * 60_000;
export const TEMP_JUMP_AGREE_C = 6;
/** With fewer neighbours than this there is nobody to ask, and the reading stays. */
export const TEMP_JUMP_MIN_NEIGHBOURS = 3;
/** How many must agree: two, or this share where there are many (80 home stations around Vigo). */
export const TEMP_JUMP_AGREE_SHARE = 0.1;
/** Storm outflow: colder by up to this while the humidity climbs by this many points is weather
 *  (14 Jun 2026: 28.6 to 19 C, 56 to 86 %). A failing probe cools with the humidity falling. */
export const OUTFLOW_MAX_DROP_C = 15;
export const OUTFLOW_HUMIDITY_RISE = 10;
/** A last good reading is worth comparing with while the station keeps reporting, and never beyond this. */
export const LAST_GOOD_MAX_AGE_MS = 12 * 3_600_000;
export const LAST_GOOD_MAX_SILENCE_MS = 65 * 60_000;

/**
 * The humidity can fail alone, with a good temperature next to it (Lourizán, 13 Nov 2026: hours without any, then 5 %
 * for two and a half hours at 15.7 C, with every neighbour at 92-100 %). Dry air does arrive in minutes, so a low
 * humidity its own last reading does not explain is judged only when many stations at the same height are near enough
 * to have felt it, and dropped only when almost none did.
 */
export const HUMIDITY_MIN_NEIGHBOURS = 20;
/** Over a summit or an inversion the air is another one: only neighbours within this height count. */
export const HUMIDITY_NEIGHBOUR_ALT_M = 200;
export const HUMIDITY_AGREE_PCT = 20;
/** Fewer than two, or than this share, and it is the sensor. Replayed on ten dry days of 2026 (254,000 readings) it
 *  drops nothing: in the closest real fall a third of the neighbours were as dry. */
export const HUMIDITY_AGREE_SHARE = 0.05;

/** How near, how close in time, how strong and how many, for a neighbour's gust to vouch for one. */
export const CORROBORATE_KM = 30;
export const CORROBORATE_WINDOW_MS = 15 * 60_000;
export const CORROBORATE_FRACTION = 0.8;
export const CORROBORATE_NEIGHBOURS = 2;

export interface QualityControlled {
  /** The reading as every existing consumer expects it: rejections nulled. */
  reading: NormalizedReading;
  /** The original gust, kept ONLY when it was rejected. Null means untouched. */
  windGustRaw: number | null;
  /** The original speed, kept ONLY when it was rejected. Null means untouched. */
  windSpeedRaw: number | null;
  /**
   * Bitmask of reasons. Zero means "checked and clean" — which is different
   * from the NULL that older rows carry, and that difference is the point:
   * NULL means nobody looked, zero means somebody did.
   */
  qcFlag: number;
}

/**
 * Apply the plausibility checks, returning the clean reading plus what was
 * rejected and why. Pure — no clock, no database, no logging.
 *
 * `stuckAnemometers` is the one input this cannot derive for itself. A zero is
 * a perfectly valid reading — Castrelo is genuinely dead calm most mornings —
 * so a stopped instrument and a still day are indistinguishable in a single
 * reading, which is all this function ever sees. The distinction only exists
 * over time, so the caller measures it (findStuckAnemometers, 24h) and passes
 * the answer in. Absent the set, nothing changes and every zero is trusted.
 */
export function applyQualityControl(
  r: NormalizedReading,
  stuckAnemometers?: ReadonlySet<string>,
): QualityControlled {
  const speed = r.windSpeed;
  const gust = r.windGust;

  let qcFlag = QC_OK;
  let cleanGust = gust;
  let cleanSpeed = speed;
  let windGustRaw: number | null = null;
  let windSpeedRaw: number | null = null;

  if (gust !== null) {
    if (gust > MAX_PLAUSIBLE_GUST_MS) qcFlag |= QC_GUST_ABSOLUTE;
    // The ratio test only means anything against a mean that is actually
    // turning (at 0 m/s every gust is infinitely larger than the mean), and
    // only for a gust big enough to matter (see GUST_RATIO_MIN_MS).
    // Not for AEMET: its gust is the hour's strongest, its mean the last ten minutes (gustSemantics).
    if (speed != null && speed > 0 && gust >= GUST_RATIO_MIN_MS && gust > speed * MAX_GUST_RATIO && gustComparableToMean(r.stationId)) {
      qcFlag |= QC_GUST_RATIO;
    }
    if (qcFlag !== QC_OK) {
      windGustRaw = gust;
      cleanGust = null;
    }
  }

  if (speed !== null && speed > MAX_PLAUSIBLE_SPEED_MS) {
    qcFlag |= QC_SPEED_ABSOLUTE;
    windSpeedRaw = speed;
    cleanSpeed = null;
  }

  // A zero from an instrument that has not moved in 24 hours is not a
  // measurement of calm, it is the absence of a measurement — and the scoring
  // engines treat those two very differently. Both skip a null wind; both
  // WEIGHT a zero, and a zero from a spot's preferred station arrives with an
  // exposure boost on top, so it does not merely dilute the consensus, it
  // dominates it toward calm. That is the shape of the bug this closes: the
  // reservoir's SkyX fed 0.0 kt into Castrelo for at least a week while the
  // water had 15-18 kt on it.
  //
  // Nulled, not dropped: the raw zero and the reason go to the archive, so the
  // rule stays re-tunable and "which anemometer stopped, and when" remains an
  // answerable question rather than a silence.
  if (stuckAnemometers?.has(r.stationId)) {
    if (cleanSpeed === 0) {
      qcFlag |= QC_ANEMOMETER_STUCK;
      windSpeedRaw = 0;
      cleanSpeed = null;
    }
    if (cleanGust === 0) {
      qcFlag |= QC_ANEMOMETER_STUCK;
      windGustRaw = 0;
      cleanGust = null;
    }
  }

  // ── Physical impossibilities
  //
  // These three differ from the wind checks above in a way that decides how
  // they behave: the wind caps are a JUDGEMENT (45kt is a choice, and choices
  // get re-tuned, which is why the rejected gust is archived). What follows is
  // not a choice. More radiation than the sun delivers, water vapour above
  // saturation, and -35°C in Galicia are not extreme weather to be argued
  // about later — they are instrument faults. There is no threshold to
  // re-tune, so there is nothing the archive could tell us that the flag does
  // not already say, and no new column is worth carrying for it.
  //
  // Everything else about them is the same: the reading is nulled, never
  // dropped, and the reason is recorded so "which sensor drifts, and when"
  // stays an answerable question.

  let cleanSolar = r.solarRadiation;
  if (cleanSolar !== null && cleanSolar > MAX_PLAUSIBLE_SOLAR_WM2) {
    qcFlag |= QC_SOLAR_IMPOSSIBLE;
    cleanSolar = null;
  }

  let cleanTemp = r.temperature;
  if (cleanTemp !== null && (cleanTemp < MIN_PLAUSIBLE_TEMP_C || cleanTemp > MAX_PLAUSIBLE_TEMP_C)) {
    qcFlag |= QC_TEMP_IMPLAUSIBLE;
    cleanTemp = null;
  }

  // Temperature and humidity come out of one probe. When it fails, the humidity it sends is a number too: 0-5 %
  // next to 776 of the 790 temperatures nulled at MeteoGalicia's stations from Sep to Dec 2026, stored as
  // measured. The dew point is computed from the two, so all three go together.
  let cleanHumidity = r.humidity;
  let cleanDew = r.dewPoint;
  if (qcFlag & QC_TEMP_IMPLAUSIBLE) {
    cleanHumidity = null;
    cleanDew = null;
  } else if (cleanHumidity != null && (cleanHumidity > 100 || cleanHumidity < MIN_PLAUSIBLE_HUMIDITY_PCT)) {
    qcFlag |= QC_HUMIDITY_IMPLAUSIBLE;
    cleanHumidity = cleanHumidity > 100 && cleanHumidity <= MAX_OVERSHOOT_HUMIDITY_PCT ? 100 : null;
  } else if (cleanHumidity != null && cleanTemp == null && cleanHumidity <= PROBE_FAILED_HUMIDITY_PCT) {
    qcFlag |= QC_HUMIDITY_IMPLAUSIBLE;
    cleanHumidity = null;
    cleanDew = null;
  }

  // The dew point is the one that gets dropped, not the temperature. Both are
  // suspect once they disagree and this cannot tell which, but temperature is
  // usually measured directly while dew point is often derived from it and the
  // humidity — so the derived value is the likelier fault and by far the more
  // widely read. Note this compares against the CLEANED temperature.
  if (cleanDew !== null && cleanTemp !== null && cleanDew > cleanTemp + DEWPOINT_TOLERANCE_C) {
    qcFlag |= QC_DEWPOINT_ABOVE_TEMP;
    cleanDew = null;
  }

  let cleanPressure = r.pressure;
  if (cleanPressure != null && (!Number.isFinite(cleanPressure)
    || cleanPressure < MIN_PLAUSIBLE_PRESSURE_HPA || cleanPressure > MAX_PLAUSIBLE_PRESSURE_HPA)) {
    qcFlag |= QC_PRESSURE_IMPLAUSIBLE;
    cleanPressure = null;
  }

  const touched = cleanGust !== r.windGust
    || cleanSpeed !== r.windSpeed
    || cleanSolar !== r.solarRadiation
    || cleanTemp !== r.temperature
    || cleanHumidity !== r.humidity
    || cleanDew !== r.dewPoint
    || cleanPressure !== r.pressure;

  const reading = touched
    ? {
        ...r,
        windGust: cleanGust,
        windSpeed: cleanSpeed,
        solarRadiation: cleanSolar,
        temperature: cleanTemp,
        humidity: cleanHumidity,
        dewPoint: cleanDew,
        pressure: cleanPressure,
      }
    : r;

  return { reading, windGustRaw, windSpeedRaw, qcFlag };
}

/**
 * What a cycle's quality control actually did, for the log.
 *
 * Without this the checks are invisible. Nothing downstream changes when a
 * value is rejected — the column simply arrives null, exactly as it does when a
 * station never had that sensor — so a filter that silently stopped working and
 * a filter with nothing to reject look identical from outside. This project has
 * already paid for that twice: the fire display filter ran before the insert
 * for years, and an anemometer sat at zero for a week while the map read 6kt
 * against 15 on the water. Both were silent.
 *
 * Stations are named only for the physical impossibilities. The wind caps fire
 * routinely — a cup anemometer throws spurious peaks and that is the ordinary
 * business of the filter — so naming those would bury the log in noise every
 * cycle. A dew point above the air temperature is not routine: it means an
 * instrument needs looking at, and the log should say which.
 */
export interface QualityControlSummary {
  /** Readings with at least one correction. */
  corrected: number;
  /** How many times each reason fired, keyed by its description. */
  byReason: Record<string, number>;
  /** Stations behind the physical impossibilities, deduplicated. */
  suspectStations: string[];
}

/** Reasons worth naming a station for: an instrument fault, not a rough gust. */
const NAMED_REASONS = QC_SOLAR_IMPOSSIBLE | QC_DEWPOINT_ABOVE_TEMP | QC_TEMP_IMPLAUSIBLE | QC_PRESSURE_IMPLAUSIBLE
  | QC_TEMP_JUMP | QC_HUMIDITY_IMPLAUSIBLE;

/** Cap on named stations so one badly broken source cannot flood a log line. */
export const MAX_NAMED_STATIONS = 8;

export function summariseQualityControl(
  controlled: readonly { reading: NormalizedReading; qcFlag: number }[],
): QualityControlSummary {
  const byReason: Record<string, number> = {};
  const suspects = new Set<string>();
  let corrected = 0;

  for (const c of controlled) {
    if (c.qcFlag === QC_OK) continue;
    corrected++;
    for (const reason of describeQcFlag(c.qcFlag)) {
      byReason[reason] = (byReason[reason] ?? 0) + 1;
    }
    if (c.qcFlag & NAMED_REASONS) suspects.add(c.reading.stationId);
  }

  return { corrected, byReason, suspectStations: [...suspects].slice(0, MAX_NAMED_STATIONS) };
}

/**
 * Gives back the gusts the ratio test dropped when the neighbourhood measured the same.
 *
 * In a gale a sheltered station has little mean wind and strong gusts, which is exactly what the
 * ratio test rejects: over 8-10 Nov 2026 it dropped 458 gusts (mean 19 kt, up to 36 kt) while the
 * islands and capes measured 40 kt. A gust above the ratio is kept when at least two OTHER stations
 * within 30 km have, within 15 minutes, a clean gust of at least 80 % of it. A broken anemometer
 * spikes alone, so it stays rejected. Sealed before its exam (28-30 Sep, 5-7 Oct, 10-17 Oct):
 * 211 of 217 official gusts kept in the two storms, none of the blacklisted stations let through.
 *
 * Decided from the batch as it came in: a gust kept here never vouches for another. The absolute
 * cap is untouched. No coordinates for a station = it stays as the ratio test left it.
 */
export function keepCorroboratedGusts(
  batch: QualityControlled[],
  coordsOf: (stationId: string) => { lat: number; lon: number } | undefined,
): QualityControlled[] {
  const clean = batch.flatMap((q) => {
    const at = coordsOf(q.reading.stationId);
    const gust = q.reading.windGust;
    return at && gust != null ? [{ id: q.reading.stationId, gust, t: q.reading.timestamp.getTime(), at }] : [];
  });
  if (clean.length < CORROBORATE_NEIGHBOURS) return batch;
  return batch.map((q) => {
    if (!(q.qcFlag & QC_GUST_RATIO) || (q.qcFlag & QC_GUST_ABSOLUTE) || q.windGustRaw == null) return q;
    const here = coordsOf(q.reading.stationId);
    if (!here) return q;
    const t = q.reading.timestamp.getTime();
    const need = q.windGustRaw * CORROBORATE_FRACTION;
    const vouching = new Set<string>();
    for (const c of clean) {
      if (c.id === q.reading.stationId || c.gust < need || Math.abs(c.t - t) > CORROBORATE_WINDOW_MS) continue;
      if (fastDistanceKm(here.lat, here.lon, c.at.lat, c.at.lon) <= CORROBORATE_KM) vouching.add(c.id);
    }
    if (vouching.size < CORROBORATE_NEIGHBOURS) return q;
    return {
      ...q,
      reading: { ...q.reading, windGust: q.windGustRaw },
      windGustRaw: null,
      qcFlag: (q.qcFlag & ~QC_GUST_RATIO) | QC_GUST_RATIO_CORROBORATED,
    };
  });
}

/** The last temperature of a station that passed (null = none known yet), and when it last said anything
 *  (a rejected reading counts). */
export interface LastGoodTemperature {
  t: number;
  temp: number | null;
  humidity: number | null;
  seenAt: number;
}

/** Where a station is. The height is absent when its network gives none. */
export interface StationPlace {
  lat: number;
  lon: number;
  alt?: number;
}

/** A dropped temperature, for the log: the value is not kept anywhere else, and a threshold needs it to be re-tuned. */
export interface DroppedJump {
  stationId: string;
  temp: number;
  lastGood: number | null;
}

/**
 * Drops a temperature that leaves the station's own last good one by TEMP_JUMP_C with no neighbour near it.
 *
 * The range check only catches the bottom of a probe failure. Ordes, O Fieitoso, Lourizán and Marroxo (Nov-Dec
 * 2026) send below -25 C for hours, and the first and last ten-minute mean of each failure mix good and bad
 * minutes: -14, -20, -24 C, inside the range, between 8 C before and 9 C after. 35 of those were stored as good.
 *
 * Checked on every jump of 8 C or more from March to December 2026 (276, two broken home stations aside): it
 * drops 135, none of them from AEMET or IPMA, whose hourly jumps the neighbours confirm, and none that looked
 * like its neighbours. The rest of the drops are home stations in direct sun and A Lanzada at 45 C in June.
 *
 * Some readings of a failure come with the temperature empty and the humidity still there. Those lose the humidity
 * too when it is far off the last good one (PROBE_HUMIDITY_JUMP). A humidity that fails alone, with a good
 * temperature, goes by itself (HUMIDITY_MIN_NEIGHBOURS).
 *
 * Pure: the caller keeps the state between cycles and passes it in. Empty (a cold start) nothing is judged.
 */
export function dropIsolatedTemperatureJumps(
  batch: QualityControlled[],
  lastGood: ReadonlyMap<string, LastGoodTemperature>,
  coordsOf: (stationId: string) => StationPlace | undefined,
): { batch: QualityControlled[]; lastGood: Map<string, LastGoodTemperature>; dropped: DroppedJump[] } {
  const state = new Map(lastGood);
  const dropped: DroppedJump[] = [];

  // What each station says now, or said last: the witnesses. A suspect may vouch for another, so a real change
  // that reaches several stations at once is kept; one broken probe is alone.
  const witnesses = new Map<string, { t: number; temp: number }>();
  const damp = new Map<string, { t: number; humidity: number }>();
  for (const [id, g] of lastGood) {
    if (g.temp != null) witnesses.set(id, { t: g.t, temp: g.temp });
    if (g.humidity != null) damp.set(id, { t: g.t, humidity: g.humidity });
  }
  for (const { reading: r } of batch) {
    const t = r.timestamp.getTime();
    if (r.temperature != null && t >= (witnesses.get(r.stationId)?.t ?? -Infinity)) witnesses.set(r.stationId, { t, temp: r.temperature });
    if (r.humidity != null && t >= (damp.get(r.stationId)?.t ?? -Infinity)) damp.set(r.stationId, { t, humidity: r.humidity });
  }

  const measuredNearby = (id: string, t: number, temp: number): boolean => {
    const here = coordsOf(id);
    if (!here) return true;
    let near = 0;
    let agree = 0;
    for (const [other, w] of witnesses) {
      if (other === id || Math.abs(w.t - t) > TEMP_JUMP_WINDOW_MS) continue;
      const at = coordsOf(other);
      if (!at || fastDistanceKm(here.lat, here.lon, at.lat, at.lon) > TEMP_JUMP_NEIGHBOUR_KM) continue;
      near++;
      if (Math.abs(w.temp - temp) <= TEMP_JUMP_AGREE_C) agree++;
    }
    return near < TEMP_JUMP_MIN_NEIGHBOURS || agree >= Math.max(2, Math.ceil(near * TEMP_JUMP_AGREE_SHARE));
  };

  /** A low humidity that its own last good one does not explain, and that nobody else at that height has. */
  const dryAlone = (id: string, t: number, humidity: number, prev: LastGoodTemperature): boolean => {
    if (humidity > PROBE_LOW_HUMIDITY_PCT) return false;
    if (prev.humidity != null && t - prev.t <= LAST_GOOD_MAX_AGE_MS && prev.humidity - humidity < PROBE_HUMIDITY_JUMP) return false;
    const here = coordsOf(id);
    if (here?.alt == null) return false;
    let near = 0;
    let agree = 0;
    for (const [other, w] of damp) {
      if (other === id || Math.abs(w.t - t) > TEMP_JUMP_WINDOW_MS) continue;
      const at = coordsOf(other);
      if (at?.alt == null || Math.abs(at.alt - here.alt) > HUMIDITY_NEIGHBOUR_ALT_M) continue;
      if (fastDistanceKm(here.lat, here.lon, at.lat, at.lon) > TEMP_JUMP_NEIGHBOUR_KM) continue;
      near++;
      if (Math.abs(w.humidity - humidity) <= HUMIDITY_AGREE_PCT) agree++;
    }
    return near >= HUMIDITY_MIN_NEIGHBOURS && agree < Math.max(2, Math.ceil(near * HUMIDITY_AGREE_SHARE));
  };

  const out = [...batch];
  let changed = false;
  const inOrder = batch.map((_, i) => i).sort((a, b) => batch[a].reading.timestamp.getTime() - batch[b].reading.timestamp.getTime());
  for (const i of inOrder) {
    const q = batch[i];
    const { stationId: id, temperature: temp, humidity, timestamp } = q.reading;
    const t = timestamp.getTime();
    const prev = state.get(id);
    if (temp == null) {
      let failing = (q.qcFlag & QC_TEMP_IMPLAUSIBLE) !== 0
        || (q.qcFlag & QC_HUMIDITY_IMPLAUSIBLE) !== 0 && prev != null; // a station that never had a thermometer has no state
      if (humidity != null && prev != null && t > prev.t
        && (t - prev.seenAt <= LAST_GOOD_MAX_SILENCE_MS || humidity < PROBE_LOW_HUMIDITY_PCT)) {
        const jump = prev.humidity != null && t - prev.t <= LAST_GOOD_MAX_AGE_MS && Math.abs(humidity - prev.humidity) >= PROBE_HUMIDITY_JUMP;
        // The last thing it said was wrong: half a reading from the same probe is not believed. This alone does not
        // keep the failure alive, so a station that only lost its thermometer gets its humidity back within the hour.
        const inFailure = t - prev.seenAt <= LAST_GOOD_MAX_SILENCE_MS && (prev.seenAt > prev.t || prev.temp == null);
        if (jump || inFailure || dryAlone(id, t, humidity, prev)) {
          out[i] = { ...q, reading: { ...q.reading, humidity: null, dewPoint: null }, qcFlag: q.qcFlag | QC_HUMIDITY_IMPLAUSIBLE };
          changed = true;
        }
        failing ||= jump;
      }
      if (failing && t > (prev?.seenAt ?? -Infinity)) {
        state.set(id, prev ? { ...prev, seenAt: t } : { t, temp: null, humidity: null, seenAt: t });
      }
      continue;
    }
    if (prev?.temp != null && t <= prev.t) continue; // the same reading again, or an older one that arrived late
    if (prev && t - prev.seenAt <= LAST_GOOD_MAX_SILENCE_MS) {
      // Heard from within the hour and no good reading to compare with: it is coming out of a failure that was
      // there before this process started, or that has lasted over half a day. Then the neighbours alone decide.
      const known = prev.temp != null && t - prev.t <= LAST_GOOD_MAX_AGE_MS ? prev.temp : null;
      const outflow = known != null && temp < known && known - temp <= OUTFLOW_MAX_DROP_C
        && humidity != null && prev.humidity != null && humidity - prev.humidity >= OUTFLOW_HUMIDITY_RISE;
      const suspect = known == null || (Math.abs(temp - known) >= TEMP_JUMP_C && !outflow);
      if (suspect && !measuredNearby(id, t, temp)) {
        out[i] = { ...q, reading: { ...q.reading, temperature: null, humidity: null, dewPoint: null }, qcFlag: q.qcFlag | QC_TEMP_JUMP };
        dropped.push({ stationId: id, temp, lastGood: known });
        changed = true;
        // With nothing known the clock is left alone: an hour after its last impossible value it is trusted again.
        if (known != null) state.set(id, { ...prev, seenAt: Math.max(t, prev.seenAt) });
        continue;
      }
    }
    if (humidity != null && prev && dryAlone(id, t, humidity, prev)) {
      // Not kept as the last good one: a sensor stuck at 5 % does not become its own proof.
      out[i] = { ...q, reading: { ...q.reading, humidity: null, dewPoint: null }, qcFlag: q.qcFlag | QC_HUMIDITY_IMPLAUSIBLE };
      changed = true;
      state.set(id, { t, temp, humidity: null, seenAt: t });
      continue;
    }
    state.set(id, { t, temp, humidity, seenAt: t });
  }
  return { batch: changed ? out : batch, lastGood: state, dropped };
}

/** One line for the cycle log, or null when there was nothing to say. */
export function describeQualityControl(s: QualityControlSummary): string | null {
  if (s.corrected === 0) return null;
  const reasons = Object.entries(s.byReason)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, n]) => `${n} ${reason}`)
    .join(' · ');
  const named = s.suspectStations.length > 0 ? ` — check: ${s.suspectStations.join(', ')}` : '';
  return `QC corrected ${s.corrected} readings: ${reasons}${named}`;
}

/** Human-readable reasons, for logs and for the eventual audit query. */
export function describeQcFlag(qcFlag: number): string[] {
  const reasons: string[] = [];
  if (qcFlag & QC_GUST_ABSOLUTE) reasons.push('gust above absolute cap');
  if (qcFlag & QC_GUST_RATIO) reasons.push('gust above ratio to mean');
  if (qcFlag & QC_GUST_RATIO_CORROBORATED) reasons.push('gust above ratio kept, neighbours measured as much');
  if (qcFlag & QC_SPEED_ABSOLUTE) reasons.push('speed above absolute cap');
  if (qcFlag & QC_ANEMOMETER_STUCK) reasons.push('zero from a stopped anemometer');
  if (qcFlag & QC_SOLAR_IMPOSSIBLE) reasons.push('solar above what reaches this latitude');
  if (qcFlag & QC_DEWPOINT_ABOVE_TEMP) reasons.push('dew point above air temperature');
  if (qcFlag & QC_TEMP_IMPLAUSIBLE) reasons.push('temperature outside the regional range');
  if (qcFlag & QC_PRESSURE_IMPLAUSIBLE) reasons.push('pressure outside 900-1100 hPa');
  if (qcFlag & QC_TEMP_JUMP) reasons.push('temperature jump no neighbour measured');
  if (qcFlag & QC_HUMIDITY_IMPLAUSIBLE) reasons.push('humidity outside 1-100 % or from a failed probe');
  return reasons;
}
