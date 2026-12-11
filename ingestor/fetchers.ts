/**
 * Observation fetchers — server-side fetch of current readings from all 7 sources.
 * Calls APIs directly (no proxy), normalizes with shared normalizer functions.
 */

import type { NormalizedStation, NormalizedReading } from '../src/types/station.js';
import type { AemetApiResponse, AemetRawObservation } from '../src/types/aemet.js';
import type { MeteoGaliciaObsEntry } from '../src/types/meteogalicia.js';
import { latestObservationUrls, indexLatestById } from '../src/api/mgLatestBatch.js';
import { parseMgAux2m, type MgAuxReading } from '../src/api/mgAux2m.js';
import { archiveAemetAux } from './aemetAuxArchive.js';
import { SERVER_USER_AGENT } from '../src/config/serverIdentity.js';
import type { MeteoclimaticRawStation } from '../src/types/meteoclimatic.js';
import { METEOCLIMATIC_STATIONS } from '../src/types/meteoclimatic.js';
import {
  normalizeAemetObservation,
  normalizeMeteoGaliciaObservation,
  normalizeMeteoclimaticObservation,
  normalizeIpmaReading,
  parseIpmaTimestamp,
} from '../src/services/normalizer.js';
import { parseMeteoclimaticXml } from './xml.js';
import { readingFromSkyXReport } from '../src/api/skyxClient.js';
import { WU_UNITS, wuMetricFields, type WuMetric } from '../src/api/wundergroundUnits.js';
import { getNetatmoToken, GALICIA_SWEEP_POINTS, GALICIA_SWEEP_RADIUS_KM } from './discover.js';

/** The sectors are what someone is deciding on right now, so they keep the
 *  five-minute cadence. The rest of Galicia is archive: half an hour is plenty
 *  for a dataset, and it keeps the whole sweep far inside Netatmo's budget.
 *  Together: ~24 sector calls an hour plus ~50 for the sweep. */
export const NETATMO_SWEEP_INTERVAL_MS = 30 * 60 * 1000;
let lastNetatmoSweep = 0;

/** What the last sweep brought, for the heartbeat in index.ts. The sectors
 *  keep `NT` alive on their own, so without this a dead sweep is invisible. */
const netatmoSweep: SweepStatus = { firstAttemptAt: null, attemptedAt: null, productiveAt: null, readings: 0 };
export function getNetatmoSweepStatus(): Readonly<SweepStatus> {
  return { ...netatmoSweep };
}
import { describeSweep, type SweepStatus } from './sourceHealth.js';
import { log } from './logger.js';
import { allSettledLimit } from './concurrency.js';
import * as aemetBreaker from './aemetBreaker.js';
import { aemetPollDue, isAemetQuotaAnswer, isAemetKeyRefusal, aemetKeyNotice, lateAemetReadings } from './aemetCadence.js';
import { batchUpsert } from './db.js';
import { jwtExpiryMs } from './poemLogic.js';
import { dispatchOpsNotice } from './alertDispatcher.js';
import { ipmaFeed } from './ipmaCadence.js';
import { SKYX_SLOT_MS, SKYX_SLOT_OFFSET_MS, slotOf, slotPollDue } from './sourceCadence.js';
import * as mgBreaker from './mgBreaker.js';
import * as wuBreaker from './wuBreaker.js';

const AEMET_BASE = 'https://opendata.aemet.es/opendata';
const MG_BASE = 'https://servizos.meteogalicia.gal';
const MC_BASE = 'https://www.meteoclimatic.net';
const WU_BASE = 'https://api.weather.com';
const NETATMO_API = 'https://app.netatmo.net';

const TIMEOUT = 15_000;

// ── AEMET observations ───────────────────────────────

let aemetLastGoodAt: number | null = null;
let aemetLastReadings: NormalizedReading[] = [];
let aemetKeyNotedDay = '';
const aemetLateSent = new Map<string, number>();

/** Hours that arrived too old for the cycle go straight to the table. Never throws: the poll comes first. */
async function storeLateAemet(late: NormalizedReading[]): Promise<void> {
  try {
    const { inserted } = await batchUpsert(late);
    if (inserted > 0) log.info(`AEMET: ${inserted} late hourly readings stored (${late.length} in the file were over 2 h old)`);
  } catch (err) {
    log.warn('AEMET late readings not stored:', (err as Error).message);
  }
}

/** Once a day: when the AEMET key stops working, from its own `exp`. Warnings also go to the owner. */
function noteAemetKeyExpiry(apiKey: string): void {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  if (aemetKeyNotedDay === day) return;
  aemetKeyNotedDay = day;
  const n = aemetKeyNotice(jwtExpiryMs(apiKey), now);
  if (n.level === 'info') { log.info(`AEMET: ${n.text}`); return; }
  if (n.level === 'error') log.error(`AEMET: ${n.text}`); else log.warn(`AEMET: ${n.text}`);
  void dispatchOpsNotice('aemet-key', 'Clave de AEMET', n.text);
}

async function fetchAemet(
  stationIds: Set<string>
): Promise<NormalizedReading[]> {
  const apiKey = process.env.AEMET_API_KEY;
  if (!apiKey || stationIds.size === 0) return [];
  noteAemetKeyExpiry(apiKey);

  // Skip silently if we tripped a 429 recently — AEMET's quota recovers
  // slowly, hammering it just keeps the breaker open. The first 429
  // already logged a single WARN; no need for 12 more this hour.
  try {
    aemetBreaker.checkBreaker('observation poll');
  } catch {
    return [];
  }

  // Hourly data: between good answers, hand back the last batch (the upsert
  // ignores rows it already has) instead of downloading the same file again.
  if (!aemetPollDue(aemetLastGoodAt, Date.now())) {
    return aemetLastReadings.filter((r) => stationIds.has(r.stationId));
  }

  try {
    // Step 1: metadata URL
    const metaRes = await fetch(
      `${AEMET_BASE}/api/observacion/convencional/todas?api_key=${apiKey}`,
      { signal: AbortSignal.timeout(TIMEOUT) }
    );

    if (metaRes.status === 429) {
      aemetBreaker.reportRateLimit('observation poll');
      return [];
    }

    const meta: AemetApiResponse = await metaRes.json();
    if (isAemetQuotaAnswer(metaRes.status, meta.estado)) {
      aemetBreaker.reportRateLimit('observation poll');
      return [];
    }
    if (isAemetKeyRefusal(metaRes.status, meta.estado)) {
      aemetBreaker.reportKeyRefused('observation poll', meta.estado ?? metaRes.status);
      return [];
    }
    if (meta.estado !== 200 || !meta.datos) {
      log.warn('AEMET obs: unexpected status', meta.estado);
      return [];
    }

    // Step 2: actual data (ISO-8859-1 charset)
    const dataRes = await fetchWithRetry(meta.datos, 'AEMET datos', 2, 3000);
    const buf = await dataRes.arrayBuffer();
    const charset = dataRes.headers.get('content-type')?.match(/charset=([^\s;]+)/i)?.[1] ?? 'iso-8859-1';
    const text = new TextDecoder(charset).decode(buf);
    const rawObs = JSON.parse(text) as AemetRawObservation[] | { descripcion?: string; estado?: number };

    // AEMET sometimes returns an error object instead of an array (transient
    // backend hiccups, especially overnight). Guard against `.filter is not
    // a function` crash by checking shape before accessing array methods.
    if (!Array.isArray(rawObs)) {
      const detail = (rawObs as { descripcion?: string; estado?: number }).descripcion
        ?? `estado=${(rawObs as { estado?: number }).estado ?? 'unknown'}`;
      log.warn(`AEMET obs: response not an array (${detail}), skipping cycle`);
      return [];
    }

    // Filter to our stations only
    const readings = rawObs
      .filter((o) => stationIds.has(`aemet_${o.idema}`))
      .map(normalizeAemetObservation);

    aemetBreaker.reportSuccess();
    if (readings.length > 0) {
      aemetLastGoodAt = Date.now();
      void archiveAemetAux(rawObs, stationIds);
      aemetLastReadings = readings;
      const late = lateAemetReadings(readings, Date.now(), aemetLateSent);
      if (late.length > 0) void storeLateAemet(late);
    }
    log.info(`AEMET: ${readings.length} readings`);
    return readings;
  } catch (err) {
    // Transient (network, JSON parse, AEMET 5xx) — next poll recovers.
    // Downgraded to warn after / audit; was log.error before, but
    // these errors are systemic to AEMET's flaky overnight API and would
    // spam ERROR-level logs nightly without action signal.
    log.warn('AEMET fetch failed:', (err as Error).message);
    return [];
  }
}

// ── MeteoGalicia observations ────────────────────────

/** Fetch with retry for transient upstream 5xx. Used by MeteoGalicia since
 *  the start; AEMET's second hop (the `datos` URL) gets the same treatment
 *  because it answers 503 a couple of times an hour and each one used to
 *  cost the whole cycle: the heartbeat showed `AEMET 0` twice an hour with
 *  nothing actually wrong upstream a few seconds later. */
async function fetchWithRetry(url: string, label: string, retries = 2, delayMs = 2000): Promise<Response> {
  let last: Response | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    last = await fetch(url, { headers: { 'User-Agent': SERVER_USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT) });
    if (last.ok) return last;
    if (attempt < retries) await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`${label} fetch failed after ${retries + 1} attempts (last HTTP ${last?.status ?? '?'})`);
}

// SHADOW: the 2 m wind and leaf wetness of the same answer (src/api/mgAux2m.ts), kept aside for
// mgAuxArchive.ts and never turned into a reading. No extra request: it is the payload already here.
let pendingMgAux: MgAuxReading[] = [];

/** The 2 m rows of the last MeteoGalicia poll, handed over once (the next call gives []). */
export function takeMgAuxRows(): MgAuxReading[] {
  const rows = pendingMgAux;
  pendingMgAux = [];
  return rows;
}

/** Time of the newest MeteoGalicia record seen. A failed poll leaves it as it was, so the age grows. */
let mgNewestMs: number | null = null;

/** Whole minutes since that record; null until one has been seen. */
export function mgNewestAgeMin(nowMs: number): number | null {
  return mgNewestMs == null ? null : Math.round((nowMs - mgNewestMs) / 60_000);
}

/** A record younger than this counts as fresh: the same 30 min that make the whole source count as frozen. */
const MG_FRESH_MS = 30 * 60_000;
/**
 * How many MeteoGalicia stations had a fresh record at the last poll; null until one. The newest record alone
 * does not see a partial outage: on 10-dic, from 10:20 to 12:10, 15 of some 157 stations kept answering and
 * nothing was held (terral review of 11-dic-2026, C).
 */
let mgFresh: number | null = null;
export function mgFreshStations(): number | null {
  return mgFresh;
}

async function fetchMeteoGalicia(
  stations: NormalizedStation[]
): Promise<NormalizedReading[]> {
  const mgStations = stations.filter((s) => s.source === 'meteogalicia');
  if (mgStations.length === 0) return [];

  // Skip the whole fan-out if a recent cycle already found the resolver/
  // network to MeteoGalicia down — no point hammering it again this soon.
  try {
    mgBreaker.checkBreaker('observation poll');
  } catch {
    return [];
  }

  // All stations in one request (comma-separated ids), not one per station:
  // MeteoGalicia audits request efficiency and blocks the IPs below its
  // threshold. ~155 requests every 5 min became 1. See src/api/mgLatestBatch.ts.
  const ids = mgStations.map((s) => parseInt(s.id.replace('mg_', ''), 10));
  const urls = latestObservationUrls(MG_BASE, ids);
  const results = await Promise.allSettled(urls.map(async (url) => {
    const res = await fetchWithRetry(url, 'MG');
    return indexLatestById(await res.json());
  }));

  const failedCount = results.filter((r) => r.status === 'rejected').length;
  mgBreaker.reportCycleResult(urls.length, failedCount);
  if (failedCount > 0) {
    const reason = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason;
    log.warn(`MeteoGalicia: ${failedCount}/${urls.length} requests failed: ${(reason as Error)?.message ?? reason}`);
  }

  const byId = new Map<number, MeteoGaliciaObsEntry>();
  for (const r of results) if (r.status === 'fulfilled') for (const [id, e] of r.value) byId.set(id, e);

  const readings: NormalizedReading[] = [];
  const shadow: MgAuxReading[] = [];
  for (const id of ids) {
    const entry = byId.get(id);
    const reading = entry ? normalizeMeteoGaliciaObservation(id, entry) : null;
    if (reading) readings.push(reading);
    const aux = entry ? parseMgAux2m(id, entry) : null;
    if (aux) shadow.push(aux);
  }
  pendingMgAux = shadow;

  // How old the newest 10-min record was when we asked. Zero extra requests; a few days of these
  // lines give MeteoGalicia's publication delay, which is what a fixed 10-min slot needs before
  // the poll can be halved without making the wind late (21-oct audit, finding 10).
  const newestMs = readings.reduce((m, r) => Math.max(m, r.timestamp.getTime()), -Infinity);
  if (Number.isFinite(newestMs)) mgNewestMs = newestMs;
  const freshFrom = Date.now() - MG_FRESH_MS;
  mgFresh = readings.filter((r) => r.timestamp.getTime() >= freshFrom).length;
  const newestNote = Number.isFinite(newestMs) ? `, newest ${Math.round((Date.now() - newestMs) / 60_000)} min old` : '';
  log.info(`MeteoGalicia: ${readings.length}/${mgStations.length} readings (${urls.length} request${urls.length === 1 ? '' : 's'}${newestNote})`);
  return readings;
}

// ── Meteoclimatic observations ───────────────────────

async function fetchMeteoclimatic(
  stationIds: Set<string>
): Promise<NormalizedReading[]> {
  if (stationIds.size === 0) return [];

  // The four Galician provinces. ESGAL27 (Lugo) was missing entirely, so no
  // Meteoclimatic station in that province could ever be fetched, curated
  // coordinates or not.
  const regions = ['ESGAL32', 'ESGAL36', 'ESGAL15', 'ESGAL27'];
  const allRaw: MeteoclimaticRawStation[] = [];

  const results = await Promise.allSettled(
    regions.map(async (region) => {
      const res = await fetch(
        `${MC_BASE}/feed/xml/${region}`,
        { signal: AbortSignal.timeout(TIMEOUT) }
      );
      // An error page used to be parsed as an empty feed: one region less, no reason given.
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      return parseMeteoclimaticXml(xml);
    })
  );

  const failedRegions: string[] = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      allRaw.push(...result.value);
    } else {
      failedRegions.push(`${regions[i]} ${rejectionReason(result.reason)}`);
    }
  });

  // Dedup by station ID, filter to our stations, require known coords
  const seen = new Set<string>();
  const readings: NormalizedReading[] = [];

  for (const raw of allRaw) {
    const id = `mc_${raw.id}`;
    if (seen.has(id) || !stationIds.has(id)) continue;
    seen.add(id);

    // Verify coordinates exist in our metadata
    const meta = METEOCLIMATIC_STATIONS.find((m) => m.id === raw.id);
    if (!meta) continue;

    readings.push(normalizeMeteoclimaticObservation(raw));
  }

  // Stations the feed is publishing that we cannot place. The XML carries no
  // coordinates and Meteoclimatic exposes none in machine-readable form, so a
  // station only becomes usable once someone adds its lat/lon to
  // METEOCLIMATIC_STATIONS by hand. Rather than leave that as a chore nobody
  // remembers, say out loud what is being left on the table — and keep saying
  // it as the network grows, so a station added next year surfaces by itself.
  //
  // Guessing the coordinates instead would be worse than skipping them: a
  // station dropped in the wrong place lands inside some spot's radius and
  // quietly corrupts a verdict.
  const placeable = new Set(METEOCLIMATIC_STATIONS.map((m) => m.id));
  const unplaceable = [...new Set(allRaw.map((r) => r.id))].filter((id) => !placeable.has(id));
  if (unplaceable.length > 0 && Date.now() - lastMcCandidateLog > MC_CANDIDATE_LOG_INTERVAL) {
    lastMcCandidateLog = Date.now();
    const named = unplaceable
      .map((id) => `${id} (${allRaw.find((r) => r.id === id)?.location ?? '?'})`)
      .join(', ');
    log.info(`Meteoclimatic: ${unplaceable.length} stations publishing without coordinates on our side — add them to METEOCLIMATIC_STATIONS to use them: ${named}`);
  }

  const failedNote = failedRegions.length > 0 ? ` · regions failed: ${failedRegions.join(', ')}` : '';
  log.info(`Meteoclimatic: ${readings.length} readings${unplaceable.length ? ` (+${unplaceable.length} unplaceable)` : ''}${failedNote}`);
  if (failedRegions.length === regions.length) {
    log.warn(`Meteoclimatic: all ${regions.length} regional feeds failed this cycle (${failedRegions.join(', ')})`);
  }
  return readings;
}

/** The unplaceable-station notice is worth seeing, but not every five
 *  minutes. Once an hour is enough to be noticed and ignored until someone
 *  has time for it. */
const MC_CANDIDATE_LOG_INTERVAL = 60 * 60 * 1000;
let lastMcCandidateLog = 0;

/** A rejection as a short label for the per-cycle summary: «HTTP 503», «timeout», «no answer». */
export function rejectionReason(reason: unknown): string {
  const msg = reason instanceof Error ? reason.message : String(reason);
  if (/^HTTP \d{3}$/.test(msg) || msg === 'no observation') return msg;
  if (/timeout|aborted/i.test(msg)) return 'timeout';
  if (/JSON|Unexpected/i.test(msg)) return 'not JSON';
  return 'no answer';
}

/** «3× HTTP 204, 1× timeout», most frequent first; '' when nothing. */
export function countBreakdown(counts: Map<string, number>): string {
  return [...counts.entries()]
    .sort(([, a], [, b]) => b - a)
    .map(([what, n]) => `${n}× ${what}`)
    .join(', ');
}

// ── Weather Underground observations ─────────────────

interface WUObservation {
  stationID: string;
  obsTimeUtc: string;
  lat: number;
  lon: number;
  winddir: number | null;
  humidity: number | null;
  solarRadiation: number | null;
  metric?: WuMetric;   // units=m: wind in km/h (wundergroundUnits.ts)
}

async function fetchWunderground(
  stations: NormalizedStation[]
): Promise<NormalizedReading[]> {
  const allWu = stations.filter((s) => s.source === 'wunderground');
  if (allWu.length === 0) return [];

  // The shared public key can be refused for everyone (401 «API key is throttled»). While it is,
  // stay silent; when the pause ends ask ONE station to find out (wuBreaker.ts).
  const plan = wuBreaker.planCycle();
  if (plan === 'skip') return [];
  const wuStations = plan === 'probe' ? allWu.slice(0, 1) : allWu;
  if (plan === 'probe') log.info('Weather Underground: pause over, asking one station to see if the key answers');

  // WU public API key fallback — IBM-embedded public key (see src/api/wundergroundClient.ts).
  // NOT a credential leak. Required: removing it breaks discovery (9f07f33 → 58ea5ca).
  const apiKey = process.env.WU_API_KEY || 'e1f10a1e78da46f5b10a1e78da96f525';
  const readings: NormalizedReading[] = [];

  // Cap parallelism at 6 — same DNS-storm rationale as MeteoGalicia.
  // WU was ~30 stations all firing in the same second.
  const results = await allSettledLimit(wuStations, async (station) => {
    const rawId = station.id.replace('wu_', '');
    const res = await fetch(
      `${WU_BASE}/v2/pws/observations/current?stationId=${rawId}&format=json&units=${WU_UNITS}&apiKey=${apiKey}`,
      { signal: AbortSignal.timeout(TIMEOUT) },
    );
    // WU answers 204 (no body) for a station that is not reporting: say so instead of a JSON error.
    if (res.status === 204) throw new Error('HTTP 204');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const obs: WUObservation[] = data.observations ?? [];
    if (obs.length === 0) throw new Error('no observation');

    const o = obs[0];
    const m = wuMetricFields(o.metric);
    const reading: NormalizedReading = {
      stationId: station.id,
      timestamp: new Date(o.obsTimeUtc),
      windSpeed: m.windSpeed,
      windGust: m.windGust,
      windDirection: o.winddir,
      temperature: m.temperature,
      humidity: o.humidity,
      precipitation: m.precipitation,
      solarRadiation: o.solarRadiation,
      pressure: m.pressure,
      dewPoint: m.dewPoint,
    };
    return reading;
  }, 6);

  const rejected = new Map<string, number>();
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) {
      readings.push(result.value);
    } else {
      const why = result.status === 'rejected' ? rejectionReason(result.reason) : 'no observation';
      rejected.set(why, (rejected.get(why) ?? 0) + 1);
    }
  }

  // What kept the rest out, as POEM does: a 204 is a station off the air (routine, WU prunes
  // them from discovery by itself); a 401/403/429 is about us, and that one is a WARN.
  const breakdown = countBreakdown(rejected);
  log.info(`Weather Underground: ${readings.length}/${wuStations.length} readings${breakdown ? ` (left out: ${breakdown})` : ''}`);
  const aboutUs = [...rejected.keys()].filter((k) => wuBreaker.isRefusal(k));
  if (aboutUs.length > 0) {
    log.warn(`Weather Underground: refused this cycle (${aboutUs.map((k) => `${rejected.get(k)}× ${k}`).join(', ')})`);
  }
  // Nothing got through = the key is refused: pause the poll. Any answer, even a 204, = it works.
  const refusedN = aboutUs.reduce((n, k) => n + (rejected.get(k) ?? 0), 0);
  const verdict = wuBreaker.judgeBatch(wuStations.length, refusedN);
  if (verdict === 'refused') {
    if (wuBreaker.reportRefused()) {
      log.warn(`Weather Underground: key refused by every request, polling paused ${wuBreaker.cooldownMinutes()} min, then one probe`);
    }
  } else if (verdict === 'answered' && wuBreaker.reportAnswered()) {
    log.info('Weather Underground: the key answers again, polling resumed');
  }
  return readings;
}

// ── Netatmo observations ─────────────────────────────

interface NetatmoMeasure {
  res?: Record<string, number[]>;
  type?: string[];
  wind_strength?: number;
  wind_angle?: number;
  gust_strength?: number;
  wind_timeutc?: number;
  rain_60min?: number;
}

interface NetatmoRawStation {
  _id: string;
  place: { location: [number, number]; altitude: number; city?: string };
  measures: Record<string, NetatmoMeasure>;
  module_types?: Record<string, string>;
}

async function fetchNetatmo(
  stations: NormalizedStation[]
): Promise<NormalizedReading[]> {
  const ntStations = stations.filter((s) => s.source === 'netatmo');
  if (ntStations.length === 0) return [];

  const token = await getNetatmoToken();
  if (!token) return [];

  // Build a lookup of our station IDs for filtering
  const stationMacs = new Map<string, NormalizedStation>();
  for (const s of ntStations) {
    // Extract short MAC from station ID
    const shortMac = s.id.replace('nt_', '');
    stationMacs.set(shortMac, s);
  }

  const readings: NormalizedReading[] = [];

  // The two sectors every cycle, plus the rest of Galicia on a slower turn.
  // `getpublicdata` answers with the stations AND their readings, so one call
  // per box does both jobs — which is why the sweep can be this cheap.
  const sectors = (await import('../src/config/sectors.js')).SECTORS;
  const areas: { id: string; lat: number; lon: number; radiusKm: number; requiredData?: string }[] =
    sectors.map((sec) => ({
      id: sec.id,
      lat: sec.center[1],
      lon: sec.center[0],
      radiusKm: sec.radiusKm,
      requiredData: 'wind',
    }));

  const sweeping = Date.now() - lastNetatmoSweep > NETATMO_SWEEP_INTERVAL_MS;
  let sweepReadings = 0;
  if (sweeping) {
    lastNetatmoSweep = Date.now();
    for (const p of GALICIA_SWEEP_POINTS) {
      areas.push({
        id: `galicia/${p.name}`,
        lat: p.lat,
        lon: p.lon,
        radiusKm: GALICIA_SWEEP_RADIUS_KM,
      });
    }
  }

  for (const area of areas) {
    const { lat, lon } = area;
    const latDelta = (area.radiusKm / 111) * 1.1;
    const lonDelta = (area.radiusKm / 82) * 1.1;

    try {
      // Fetch wind stations
      const res = await fetch(`${NETATMO_API}/api/getpublicdata`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          lat_ne: lat + latDelta,
          lat_sw: lat - latDelta,
          lon_ne: lon + lonDelta,
          lon_sw: lon - lonDelta,
          ...(area.requiredData ? { required_data: area.requiredData } : {}),
          filter: false,
        }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const data = await res.json();
      // Netatmo answers a refused token or a bad box with HTTP 200 and an
      // `error` object, and no `body`. Read as `[]` that was a silent zero.
      if (data.error) {
        throw new Error(`HTTP ${res.status}: ${data.error.message ?? JSON.stringify(data.error)}`);
      }
      const body: NetatmoRawStation[] = data.body ?? [];

      for (const raw of body) {
        const shortMac = raw._id.replace(/:/g, '').slice(-6).toLowerCase();
        const station = stationMacs.get(shortMac);
        if (!station) continue;

        // Already processed this station?
        if (readings.some((r) => r.stationId === station.id)) continue;
        if (area.id.startsWith('galicia/')) sweepReadings++;

        // Extract measurements
        let temperature: number | null = null;
        let humidity: number | null = null;
        let pressure: number | null = null;
        let windSpeed: number | null = null;
        let windDirection: number | null = null;
        let windGust: number | null = null;
        let rain: number | null = null;
        let timestamp = new Date();

        for (const measure of Object.values(raw.measures)) {
          // Wind data (from NAModule2)
          if (measure.wind_strength != null) {
            windSpeed = measure.wind_strength / 3.6; // km/h → m/s
            windDirection = measure.wind_angle !== -1 ? (measure.wind_angle ?? null) : null;
            windGust = measure.gust_strength != null ? measure.gust_strength / 3.6 : null;
            if (measure.wind_timeutc) {
              timestamp = new Date(measure.wind_timeutc * 1000);
            }
          }

          // Rain
          if (measure.rain_60min != null) {
            rain = measure.rain_60min;
          }

          // Temperature, humidity, pressure from res/type arrays
          if (measure.res && measure.type) {
            const entries = Object.entries(measure.res);
            if (entries.length > 0) {
              const [ts, values] = entries[entries.length - 1];
              const measTime = new Date(parseInt(ts, 10) * 1000);
              if (measTime > timestamp) timestamp = measTime;

              for (let i = 0; i < measure.type.length; i++) {
                const val = values[i];
                if (val == null) continue;
                switch (measure.type[i]) {
                  case 'temperature': temperature = val; break;
                  case 'humidity': humidity = val; break;
                  case 'pressure': pressure = val; break;
                }
              }
            }
          }
        }

        readings.push({
          stationId: station.id,
          timestamp,
          windSpeed,
          windGust,
          windDirection,
          temperature,
          humidity,
          precipitation: rain,
          solarRadiation: null,
          pressure,
          dewPoint: null,
        });
      }
    } catch (err) {
      log.error(`Netatmo fetch (${area.id}) failed:`, (err as Error).message);
    }
  }

  // Say which kind of cycle this was: `NT 18` is healthy between sweeps and
  // a symptom during one, and the count alone cannot tell the reader which.
  if (sweeping) {
    netatmoSweep.attemptedAt = Date.now();
    netatmoSweep.firstAttemptAt ??= netatmoSweep.attemptedAt;
    netatmoSweep.readings = sweepReadings;
    if (sweepReadings > 0) netatmoSweep.productiveAt = netatmoSweep.attemptedAt;
    log.info(
      `Netatmo: ${readings.length} readings (sectors ${readings.length - sweepReadings} + Galicia sweep ${sweepReadings})`,
    );
  } else {
    log.info(`Netatmo: ${readings.length} readings (sectors; ${describeSweep(netatmoSweep, Date.now())})`);
  }
  return readings;
}

// ── SkyX ─────────────────────────────────────────────

// SkyX public auth token — see ingestor/discover.ts for rationale. Public token, not a leak.
const SKYX_API = 'https://api.skyxglobal.com';
const SKYX_SN = 'SKY-100A0B765294EA4';
const SKYX_AUTH = 'a21bd737-a714-4a5c-9b08-e7d3d2693a51';

interface SkyXReport {
  sn: string;
  ts: string;
  t: number;
  h: number;
  p: number;
  wmax: number;
  wav: number;
  extra: { gps: string };
}

interface SkyXResponse {
  code: number;
  message: string;
  data: SkyXReport;
}

let skyxLastReading: NormalizedReading | null = null;
let skyxLastGoodSlot: number | null = null;

async function fetchSkyX(
  stations: NormalizedStation[]
): Promise<NormalizedReading[]> {
  const skyxStations = stations.filter((s) => s.source === 'skyx');
  if (skyxStations.length === 0) return [];

  // The unit reports every 10 min: one ask per 10-min slot of the clock, the last
  // reading handed back in between (the upsert ignores rows it already has).
  if (skyxLastReading && !slotPollDue(skyxLastGoodSlot, Date.now(), SKYX_SLOT_MS, SKYX_SLOT_OFFSET_MS)) {
    return [skyxLastReading];
  }

  try {
    const res = await fetch(
      `${SKYX_API}/api/v1/pub/device/last/report/${SKYX_SN}`,
      {
        headers: { 'X-Auth': SKYX_AUTH },
        signal: AbortSignal.timeout(5_000),
      }
    );
    if (!res.ok) {
      log.warn(`SkyX: HTTP ${res.status}`);
      return [];
    }

    const json: SkyXResponse = await res.json();
    if (json.code !== 200 || !json.data || json.data.t === 9999) {
      log.warn('SkyX: offline or error');
      return [];
    }

    // Shared with the frontend client so the two paths into the same station
    // cannot read the report differently (0/0 is calm: see readingFromSkyXReport).
    const reading = readingFromSkyXReport(json.data);

    skyxLastReading = reading;
    skyxLastGoodSlot = slotOf(Date.now(), SKYX_SLOT_MS, SKYX_SLOT_OFFSET_MS);
    log.info('SkyX: 1 reading');
    return [reading];
  } catch (err) {
    log.error('SkyX fetch failed:', (err as Error).message);
    return [];
  }
}

// ── IPMA (Portugal) observations ──────────────────────

async function fetchIpma(
  stationList: NormalizedStation[]
): Promise<NormalizedReading[]> {
  const ipmaStations = stationList.filter((s) => s.source === 'ipma');
  if (ipmaStations.length === 0) return [];
  const ipmaIds = new Set(ipmaStations.map((s) => s.id));

  try {
    // Hourly data for four stations out of all of Portugal: IPMA is asked at most once per
    // 30-min slot, and the last good file is reused in between (ipmaCadence.ts).
    const { features, reused } = await ipmaFeed.forPoll();

    const latestByStation = new Map<number, any>();
    for (const feat of features) {
      if (!feat?.properties?.idEstacao) continue;
      const id = feat.properties.idEstacao;
      const current = latestByStation.get(id);
      if (!current) {
        latestByStation.set(id, feat);
      } else {
        // Same UTC parse as the normalizer, so "latest" here and the stored
        // timestamp can never disagree.
        const currentTime = parseIpmaTimestamp(current.properties.time).getTime();
        const featTime = parseIpmaTimestamp(feat.properties.time).getTime();
        if (featTime > currentTime) latestByStation.set(id, feat);
      }
    }

    const readings: NormalizedReading[] = [];
    for (const feat of latestByStation.values()) {
      const reading = normalizeIpmaReading(feat.properties);
      if (ipmaIds.has(reading.stationId)) {
        readings.push(reading);
      }
    }
    log.info(`IPMA: ${readings.length} readings${reused ? ' (last file, next ask in the next 30-min slot)' : ''}`);
    return readings;
  } catch (err) {
    log.error('IPMA fetch failed:', (err as Error).message);
    return [];
  }
}

// ── Orchestrator ──────────────────────────────────────

/**
 * Fetch observations from all sources in parallel.
 * Returns array of NormalizedReading ready for DB insert.
 */
export async function fetchAllObservations(
  stations: Map<string, NormalizedStation>
): Promise<NormalizedReading[]> {
  const stationList = Array.from(stations.values());

  // Build source-specific station ID sets
  const aemetIds = new Set(stationList.filter((s) => s.source === 'aemet').map((s) => s.id));
  const mcIds = new Set(stationList.filter((s) => s.source === 'meteoclimatic').map((s) => s.id));

  const results = await Promise.allSettled([
    fetchAemet(aemetIds),
    fetchMeteoGalicia(stationList),
    fetchMeteoclimatic(mcIds),
    fetchWunderground(stationList),
    fetchNetatmo(stationList),
    fetchSkyX(stationList),
    fetchIpma(stationList),
  ]);

  const allReadings: NormalizedReading[] = [];
  const sourceNames = ['AEMET', 'MeteoGalicia', 'Meteoclimatic', 'WU', 'Netatmo', 'SkyX', 'IPMA'];

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'fulfilled') {
      allReadings.push(...result.value);
    } else {
      log.error(`${sourceNames[i]} fetch rejected:`, result.reason?.message ?? result.reason);
    }
  }

  // Filter out readings with invalid timestamps
  const validReadings = allReadings.filter((r) => {
    if (isNaN(r.timestamp.getTime())) {
      log.warn(`Invalid timestamp for ${r.stationId}, skipping`);
      return false;
    }
    // Skip readings older than 2 hours (stale data)
    const ageMs = Date.now() - r.timestamp.getTime();
    if (ageMs > 2 * 60 * 60_000) {
      return false;
    }
    return true;
  });

  return validReadings;
}
