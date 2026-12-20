/**
 * Strong-wind SAFETY alert — the counterpart the spot alert never had.
 *
 * The spot alert announces a spot rising into a sailable verdict: an invitation. On 29-sep a
 * front brought 27-36 kt means and 35-46 kt gusts at the exposed stations and buoys of the Rías
 * from dawn, and Telegram said nothing about it, because nothing in the pipeline was ever meant
 * to. This is that message.
 *
 * It fires on MEASURED gusts, never on a model, and never on one instrument: at least two
 * sources near a spot must agree. Each source passes a physical plausibility check first, so a
 * cup anemometer that reports a 39 kt gust inside a 4 kt mean (wu_IMARN3, same morning) cannot
 * start it. Mountain stations are left out: the sailor is at sea level.
 *
 * Thresholds from 90 days of hourly maxima, daytime hours, two or more sources within 10 km of
 * a spot: gusts of 30 kt happened on 9 days (strong nortada afternoons, too common to be news),
 * 35 kt on 3 days, 40 kt only on the front of 29-sep.
 */
import { haversineDistance } from '../src/services/geoUtils.js';
import { isWindBlacklisted, WATER_LEVEL_MAX_ALTITUDE_M, sourceCadenceMin } from '../src/services/spotScoringEngine.js';
import { keepOnePerInstrument } from '../src/config/stationCopies.js';
import { LAND_STATION_BUOY_COPIES } from '../src/services/buoyUtils.js';
import { getSpotsForSector } from '../src/config/spots.js';
import type { BuoyWind, StationReading } from './analyzerLogic.js';
import { escapeTelegramMarkdown } from './telegramText.js';

export type WindSafetyLevel = 'aviso' | 'peligro';
export type WindSector = 'rias' | 'embalse';
/**
 * Each area is its own episode and its own message. With one episode for all the Rías, on 19-dic
 * the two messages of the day went with the Arousa stations and the Vigo gusts of 52-53 kt (Cíes,
 * Porto de Vigo, Cabo Udra, 11-13 h) were never named.
 */
export type WindArea = 'vigo' | 'pontevedra' | 'arousa' | 'embalse';
export const WIND_AREAS: readonly WindArea[] = ['vigo', 'pontevedra', 'arousa', 'embalse'];

/** The area of a spot: the Rías split by latitude (Vigo with Cíes and Patos; Pontevedra with
 *  Lourido and A Lanzada; Arousa with Castiñeiras and Corrubedo), so a new spot falls in one. */
export function windAreaOf(spot: Pick<SafetySpot, 'sector' | 'lat'>): WindArea {
  if (spot.sector === 'embalse') return 'embalse';
  return spot.lat < 42.35 ? 'vigo' : spot.lat < 42.5 ? 'pontevedra' : 'arousa';
}

export function isWindArea(key: string): key is WindArea {
  return (WIND_AREAS as readonly string[]).includes(key);
}

export const WIND_AVISO_GUST_KT = 35;
export const WIND_PELIGRO_GUST_KT = 40;
/** Two independent sources, never one (the project's rule for every alert). The one exception is
 *  SINGLE_SOURCE_GUST_STATIONS, inland. */
export const WIND_MIN_SOURCES = 2;
/**
 * Stations whose gust may start an INLAND alert alone, because it was checked against the water and
 * does not read high. Not a list of networks: what earns a place is the comparison, written here.
 * Inland there is never a second instrument: the land stations of the valley sit sheltered and read
 * far below the water, so the two-source rule left Castrelo without any alert, also on 19-dic with
 * 36-40 kt at Ribadavia.
 * The station still has to repeat the gust in two consecutive readings (WIND_REPEAT_FACTOR).
 */
export const SINGLE_SOURCE_GUST_STATIONS: ReadonlyMap<string, string> = new Map([
  // Hourly maxima, jul-dic 2026: gust 0.76 and mean 0.82 of the SkyX on the water (509 h); Prado,
  // Remuíño and Leiro read lower still (Prado 0.79 of the valley median, Ribadavia 1.34).
  ['aemet_1701X', 'Ribadavia: gust 0.76 of the reservoir buoy station'],
]);
/** Two readings are consecutive when the gap is at most this many cadences of the source. */
export const WIND_REPEAT_FACTOR = 1.5;
/** A source counts only if some spot of the sector is within this distance of it. */
export const WIND_NEAR_SPOT_KM = 10;
/** A gust that strong inside a weaker mean is a spike, not a gale. */
export const WIND_MIN_MEAN_KT = 12;
export const WIND_MAX_GUST_RATIO = 3;
export const WIND_MAX_GUST_KT = 90; // the same ceiling as the engines (MAX_PLAUSIBLE_GUST_KT)
export const WIND_MAX_AGE_MIN = 90;
/** Up to this age a reading is «now» in the message. An older one still counts as a source, but
 *  the message gives its hour: on 24-nov the alert of 12:14 said «Medido ahora» over a gust of
 *  10:50, the only reading that station had sent all day. */
export const WIND_NOW_MAX_AGE_MIN = 20;
/** Above this a station measures the mountain, not the water. Unknown altitude: left out. The
 *  same limits as the spot gust (spotScoringEngine), defined there once. */
export const WIND_MAX_ALTITUDE_M: Record<WindSector, number> = WATER_LEVEL_MAX_ALTITUDE_M;
/** Without a qualifying reading for this long, the episode is over and a new one alerts again. */
export const WIND_EPISODE_GAP_MS = 2 * 60 * 60_000;

/** The age limit of a reading. An hourly source (AEMET, IPMA) arrives 90-115 min after its hour:
 *  Ribadavia entered with 95 min all through 19-dic and never counted under the flat 90. */
export function windMaxAgeMin(stationId: string): number {
  const cadence = sourceCadenceMin(stationId);
  return cadence >= 60 ? cadence + WIND_MAX_AGE_MIN : WIND_MAX_AGE_MIN;
}
/** How far back the `history` rows must reach: the oldest hourly reading that still counts and the
 *  reading before it. */
export const WIND_HISTORY_MIN = 60 + WIND_MAX_AGE_MIN + Math.ceil(60 * WIND_REPEAT_FACTOR);

const MS_TO_KT = 1.94384;

export interface SafetySpot { id: string; name: string; lat: number; lon: number; sector: WindSector }

/** Every spot of both sectors, surf included: a surfer in the water cares about a gale or a strike
 *  more than anyone. The wind and lightning safety alerts both use this list (analyzer.ts), and so
 *  does the exam day of 29-sep (exams/). */
export function safetySpots(): SafetySpot[] {
  return (['embalse', 'rias'] as const).flatMap((sector) =>
    getSpotsForSector(sector).map((s) => ({
      id: s.id, name: s.shortName, lat: s.center[1], lon: s.center[0], sector,
    })),
  );
}

export interface WindEvidence {
  name: string; meanKt: number; gustKt: number; lat: number; lon: number;
  /** When the reading was taken (epoch ms). Absent when the row carries no time. */
  atMs?: number;
  /** The reading before, when this source counts alone (SINGLE_SOURCE_GUST_STATIONS). */
  before?: { gustKt: number; atMs: number };
}

function readingAtMs(time: string | Date | undefined): number | undefined {
  if (time == null) return undefined;
  const t = new Date(time).getTime();
  return Number.isFinite(t) ? t : undefined;
}

export interface WindSafetyAssessment {
  sector: WindSector;
  area: WindArea;
  level: WindSafetyLevel | null;
  /** The level rests on one station that repeated its gust (SINGLE_SOURCE_GUST_STATIONS). */
  singleSource: boolean;
  /** Every source that passed the checks with a gust at or above the aviso threshold, strongest first. */
  evidence: WindEvidence[];
  /** Spots within WIND_NEAR_SPOT_KM of that evidence, without naming the same place twice. */
  spots: string[];
  /** Every spot of the area near that evidence, strongest gust first, twins included: the push
   *  goes to whoever follows any of them (a surfer at A Lanzada follows the surf spot, not the sail one). */
  spotIds: string[];
}

function fresh(time: string | Date | undefined, nowMs: number, maxAgeMin = WIND_MAX_AGE_MIN): boolean {
  if (time == null) return true;
  const t = new Date(time).getTime();
  return Number.isFinite(t) && nowMs - t <= maxAgeMin * 60_000;
}

function plausible(meanKt: number, gustKt: number): boolean {
  return meanKt >= WIND_MIN_MEAN_KT && gustKt <= WIND_MAX_GUST_RATIO * meanKt && gustKt <= WIND_MAX_GUST_KT;
}

function nearSpot(spots: SafetySpot[], lat: number, lon: number): boolean {
  return spots.some((s) => haversineDistance(s.lat, s.lon, lat, lon) <= WIND_NEAR_SPOT_KM);
}

/** The latest earlier reading of the station that also passed the aviso threshold, if it is the
 *  one just before (at most WIND_REPEAT_FACTOR cadences earlier). */
export function previousStrongGust(history: StationReading[], stationId: string, atMs: number): { gustKt: number; atMs: number } | null {
  const maxGapMs = sourceCadenceMin(stationId) * WIND_REPEAT_FACTOR * 60_000;
  let best: { gustKt: number; atMs: number } | null = null;
  for (const r of history) {
    if (r.station_id !== stationId || r.wind_speed == null || r.wind_gust == null) continue;
    const t = readingAtMs(r.time);
    if (t == null || !(t < atMs) || atMs - t > maxGapMs) continue;
    const gustKt = r.wind_gust * MS_TO_KT;
    if (gustKt < WIND_AVISO_GUST_KT || !plausible(r.wind_speed * MS_TO_KT, gustKt)) continue;
    if (!best || best.atMs < t) best = { gustKt, atMs: t };
  }
  return best;
}

/**
 * Corroboration is counted over the whole sector, as always (two sources near any spot of the
 * Rías). What goes by area is the message: each area with a qualifying source near its spots gets
 * its own assessment, episode and message, at aviso, or at peligro if a source of its own reached
 * the peligro gust. On 24-nov Sálvora (Arousa) and Ons (Pontevedra) made the aviso together.
 * `history`: earlier rows of the stations (the last WIND_HISTORY_MIN minutes is enough), read only
 * for the single-source rule inland. Without it that rule never fires and the rest is unchanged.
 */
export function assessStrongWind(
  spots: SafetySpot[],
  readings: StationReading[],
  buoys: BuoyWind[],
  nowMs: number,
  history: StationReading[] = [],
): WindSafetyAssessment[] {
  const out: WindSafetyAssessment[] = [];
  for (const sector of ['rias', 'embalse'] as const) {
    const sectorSpots = spots.filter((s) => s.sector === sector);
    if (sectorSpots.length === 0) continue;
    const evidence: WindEvidence[] = [];
    const stationOf = new Map<WindEvidence, string>();
    const measuredBy = new Set<string>();

    const usable: (StationReading & { wind_speed: number; wind_gust: number })[] = [];
    for (const r of readings) {
      if (r.wind_speed == null || r.wind_gust == null) continue;
      if (r.altitude == null || r.altitude > WIND_MAX_ALTITUDE_M[sector]) continue;
      if (!r.latitude || !r.longitude || isWindBlacklisted(r.station_id)) continue;
      if (!fresh(r.time, nowMs, windMaxAgeMin(r.station_id)) || !nearSpot(sectorSpots, r.latitude, r.longitude)) continue;
      usable.push(r as StationReading & { wind_speed: number; wind_gust: number });
    }
    // One anemometer published by MeteoGalicia and by MeteoClimatic is one source, not the two
    // the rule asks for (config/stationCopies.ts), as with the buoy copies below.
    for (const r of keepOnePerInstrument(usable, (x) => x.station_id, (x) => readingAtMs(x.time) ?? 0, sourceCadenceMin)) {
      const meanKt = r.wind_speed * MS_TO_KT;
      const gustKt = r.wind_gust * MS_TO_KT;
      if (gustKt < WIND_AVISO_GUST_KT || !plausible(meanKt, gustKt)) continue;
      const e: WindEvidence = { name: r.name ?? r.station_id, meanKt, gustKt, lat: r.latitude, lon: r.longitude, atMs: readingAtMs(r.time) };
      evidence.push(e);
      stationOf.set(e, r.station_id);
      measuredBy.add(r.station_id);
    }

    for (const b of buoys) {
      if (b.wind_gust == null || !b.lat || !b.lon) continue;
      // Ons and Cabo Udra reach us twice, as the MeteoGalicia station and as a Puertos del Estado
      // feed of the same anemometer (LAND_STATION_BUOY_COPIES): two rows, one instrument. On
      // 9-nov «Ons» and «Boya Ons» alone made the two sources of an aviso at 08:15. The copy still
      // speaks when the station does not, which is what happens when MeteoGalicia freezes.
      const original = LAND_STATION_BUOY_COPIES.get(b.station_id);
      if (original && measuredBy.has(original)) continue;
      if (!fresh(b.time, nowMs) || !nearSpot(sectorSpots, b.lat, b.lon)) continue;
      const meanKt = b.wind_speed * MS_TO_KT;
      const gustKt = b.wind_gust * MS_TO_KT;
      if (gustKt < WIND_AVISO_GUST_KT || !plausible(meanKt, gustKt)) continue;
      evidence.push({ name: `Boya ${b.station_name ?? b.station_id}`, meanKt, gustKt, lat: b.lat, lon: b.lon, atMs: readingAtMs(b.time) });
    }

    evidence.sort((a, b) => b.gustKt - a.gustKt);
    const strong = evidence.filter((e) => e.gustKt >= WIND_PELIGRO_GUST_KT).length;
    let level: WindSafetyLevel | null = strong >= WIND_MIN_SOURCES ? 'peligro'
      : evidence.length >= WIND_MIN_SOURCES ? 'aviso' : null;
    let singleSource = false;
    // Inland, one station checked against the water may speak alone if it repeats (never peligro).
    if (!level && sector === 'embalse' && evidence.length === 1) {
      const e = evidence[0];
      const id = stationOf.get(e);
      const before = id && e.atMs != null && SINGLE_SOURCE_GUST_STATIONS.has(id) ? previousStrongGust(history, id, e.atMs) : null;
      if (before) { e.before = before; level = 'aviso'; singleSource = true; }
    }

    for (const area of WIND_AREAS) {
      const areaSpots = sectorSpots.filter((s) => windAreaOf(s) === area);
      if (areaSpots.length === 0) continue;
      const near = (e: WindEvidence) => nearSpot(areaSpots, e.lat, e.lon);
      const areaEvidence = evidence.filter(near);
      const areaLevel: WindSafetyLevel | null = !level || areaEvidence.length === 0 ? null
        : level === 'peligro' && areaEvidence.some((e) => e.gustKt >= WIND_PELIGRO_GUST_KT) ? 'peligro' : 'aviso';
      // Spots ordered by the strongest gust measured near them, so the message names the most
      // exposed first. In config order, the first alert on 29-sep listed five spots of the inner
      // ría and cut A Lanzada and Cíes, where the 44-46 kt gusts were.
      const ranked = areaSpots
        .map((s) => ({ s, peak: Math.max(0, ...areaEvidence
          .filter((e) => haversineDistance(s.lat, s.lon, e.lat, e.lon) <= WIND_NEAR_SPOT_KM)
          .map((e) => e.gustKt)) }))
        .filter((x) => x.peak > 0)
        .sort((a, b) => b.peak - a.peak);
      const named: SafetySpot[] = [];
      for (const { s } of ranked) {
        if (named.some((n) => haversineDistance(n.lat, n.lon, s.lat, s.lon) <= 2)) continue; // A Lanzada and its surf twin
        named.push(s);
      }
      out.push({ sector, area, level: areaLevel, singleSource: singleSource && areaLevel != null, evidence: areaEvidence, spots: named.map((s) => s.name), spotIds: ranked.map((x) => x.s.id) });
    }
  }
  return out;
}

export interface WindEpisode { sentLevel: WindSafetyLevel | null; lastActiveMs: number }

const RANK: Record<WindSafetyLevel, number> = { aviso: 1, peligro: 2 };

/**
 * One message per episode, plus one more if it escalates to peligro. The caller records
 * `sentLevel` only after a successful send, so an episode that starts at night is announced
 * on the first cycle after the night silence, if it is still going on.
 */
export function windAlertDue(prev: WindEpisode | undefined, level: WindSafetyLevel | null, nowMs: number): { due: boolean; episode: WindEpisode | undefined } {
  const over = !prev || nowMs - prev.lastActiveMs > WIND_EPISODE_GAP_MS;
  if (!level) return { due: false, episode: over ? undefined : prev };
  const episode: WindEpisode = { sentLevel: over ? null : prev!.sentLevel, lastActiveMs: nowMs };
  const due = episode.sentLevel == null || RANK[level] > RANK[episode.sentLevel];
  return { due, episode };
}

/** Episodes still open after a restart, from the stored sends (`wind:<area>` keys). A send older
 *  than the episode gap closed its episode already, and a new one is announced as usual. The old
 *  `wind:rias` sends (one episode for all the Rías, until 3.0.59) belong to no area: skipped. */
export function episodesFromSends(sends: { key: string; atMs: number; level: string }[], nowMs: number): Map<string, WindEpisode> {
  const out = new Map<string, WindEpisode>();
  for (const s of sends) {
    if (!s.key.startsWith('wind:') || (s.level !== 'aviso' && s.level !== 'peligro')) continue;
    if (nowMs - s.atMs > WIND_EPISODE_GAP_MS) continue;
    const area = s.key.slice(5);
    if (!isWindArea(area)) continue;
    const cur = out.get(area);
    if (!cur || cur.lastActiveMs < s.atMs) out.set(area, { sentLevel: s.level, lastActiveMs: s.atMs });
  }
  return out;
}

/** How far back a send can still belong to an episode that the readings show never ended. */
export const WIND_REOPEN_MAX_MS = 24 * 60 * 60_000;
/** Step of the replay over past readings in reopenFromHistory. */
export const WIND_REPLAY_STEP_MS = 10 * 60_000;

function timeMs(t: string | Date | undefined): number {
  return t == null ? NaN : new Date(t).getTime();
}

/** The latest row of each station/buoy at or before `atMs`, from rows spanning some hours. */
export function latestAt<T extends { time?: string | Date }>(rows: T[], idOf: (r: T) => string | number, atMs: number): T[] {
  const best = new Map<string | number, T>();
  for (const r of rows) {
    const t = timeMs(r.time);
    if (!(t <= atMs)) continue;
    const cur = best.get(idOf(r));
    if (!cur || timeMs(cur.time) < t) best.set(idOf(r), r);
  }
  return [...best.values()];
}

/**
 * Reopen, after a restart, a strong-wind episode whose last SEND is older than the gap but that
 * the readings show still going. episodesFromSends alone closed it: on 29-sep the gale was
 * announced at 12:06 and blew on all afternoon, so the deploy of 16:41 found a send four hours
 * old and would announce the same gale again. The episode is really closed only when the wind
 * stopped for the whole gap, and that is in the readings: the check is replayed every
 * WIND_REPLAY_STEP_MS over the last gap, newest first, with the same rules as the live one.
 * `sends` are the stored sends; `readings`/`buoys` every row of the last gap plus WIND_HISTORY_MIN
 * (the replay picks, at each step, the latest row of each source at or before it; the earlier rows
 * are the history of the single-source rule).
 */
export function reopenFromHistory(
  sends: { key: string; atMs: number; level: string }[],
  already: ReadonlySet<string>,
  spots: SafetySpot[],
  readings: StationReading[],
  buoys: BuoyWind[],
  nowMs: number,
): Map<string, WindEpisode> {
  const out = new Map<string, WindEpisode>();
  const lastSent = new Map<string, { atMs: number; level: WindSafetyLevel }>();
  for (const s of sends) {
    if (!s.key.startsWith('wind:') || (s.level !== 'aviso' && s.level !== 'peligro')) continue;
    if (nowMs - s.atMs > WIND_REOPEN_MAX_MS) continue;
    const area = s.key.slice(5);
    if (!isWindArea(area) || already.has(area)) continue;
    const cur = lastSent.get(area);
    if (!cur || cur.atMs < s.atMs) lastSent.set(area, { atMs: s.atMs, level: s.level });
  }
  if (lastSent.size === 0) return out;
  for (let t = nowMs; t >= nowMs - WIND_EPISODE_GAP_MS && out.size < lastSent.size; t -= WIND_REPLAY_STEP_MS) {
    const assessed = assessStrongWind(spots, latestAt(readings, (r) => r.station_id, t), latestAt(buoys, (b) => b.station_id, t), t, readings);
    for (const a of assessed) {
      const sent = lastSent.get(a.area);
      if (!sent || out.has(a.area) || !a.level || t < sent.atMs) continue;
      out.set(a.area, { sentLevel: sent.level, lastActiveMs: t });
    }
  }
  return out;
}

/** How often the state line is repeated while nothing changes, as a heartbeat. */
export const WIND_LOG_HEARTBEAT_MS = 60 * 60_000;

/** The state that decides whether the log line is news: the level, or whether there is anything
 *  at all. The figures move every cycle, so logging on any change wrote the same line every five
 *  minutes through the whole front of 29-sep. */
export function windLogState(a: Pick<WindSafetyAssessment, 'level' | 'evidence'>): string {
  return a.level ?? (a.evidence.length > 0 ? 'sin corroborar' : 'sin rachas fuertes');
}

/** Log when the state changes, and once an hour while it holds with something to report. The
 *  first cycle after a start stays quiet when there is nothing: only changes are news. */
export function windLogDue(prev: { state: string; atMs: number } | undefined, state: string, nowMs: number): boolean {
  if (!prev) return state !== 'sin rachas fuertes';
  if (prev.state !== state) return true;
  return state !== 'sin rachas fuertes' && nowMs - prev.atMs >= WIND_LOG_HEARTBEAT_MS;
}

const AREA_LABEL: Record<WindArea, string> = {
  vigo: 'Ría de Vigo', pontevedra: 'Pontevedra y A Lanzada', arousa: 'Arousa y Corrubedo', embalse: 'Interior',
};

function localHour(ms: number): string {
  return new Date(ms).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Madrid' });
}

/**
 * `nowMs` is the instant of the check. With it, a reading older than WIND_NOW_MAX_AGE_MIN carries
 * its local hour and the heading stops saying «ahora» for all of them; the fresh ones say «ahora»
 * each. Without it, or with every reading fresh, the message is the one it always was.
 */
export function formatWindSafetyMessage(a: WindSafetyAssessment, nowMs?: number): { title: string; message: string } {
  const where = AREA_LABEL[a.area];
  const title = a.level === 'peligro' ? `VIENTO MUY FUERTE — ${where}` : `Viento fuerte — ${where}`;
  const shown = a.evidence.slice(0, 5);
  const isOld = (e: WindEvidence) => nowMs != null && e.atMs != null && nowMs - e.atMs > WIND_NOW_MAX_AGE_MIN * 60_000;
  const someOld = shown.some(isOld);
  const lines = shown.map((e) => {
    // Station names are third-party text: escaped, or one `_` loses the whole alert (S-03).
    const figures = `${escapeTelegramMarkdown(e.name)}: rachas ${Math.round(e.gustKt)} kt (media ${Math.round(e.meanKt)})`;
    const before = e.before ? `; antes ${Math.round(e.before.gustKt)} kt a las ${localHour(e.before.atMs)}` : '';
    if (!someOld) return figures + before;
    return (isOld(e) ? `${figures}, a las ${localHour(e.atMs!)}` : `${figures}, ahora`) + before;
  });
  let message = `*${title}*\n${someOld ? 'Medido' : 'Medido ahora'}:\n${lines.join('\n')}`;
  if (a.spots.length > 0) message += `\nCerca de: ${a.spots.slice(0, 5).join(', ')}`;
  if (a.singleSource) message += '\nLo mide una sola estación, en dos lecturas seguidas.';
  if (a.level === 'peligro') message += '\nCondiciones peligrosas para embarcaciones ligeras.';
  return { title, message };
}
