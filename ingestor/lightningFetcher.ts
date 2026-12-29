/**
 * Lightning fetcher.
 *
 * Reads MeteoGalicia's official lightning JSON (`jsonRaios.action`, listed on their RSS/JSON
 * services page) and writes every strike into the `lightning_strikes` hypertable. Runs 24/7 in
 * the ingestor; the map and the lightning alert read the table, never the provider.
 *
 * Until v2.178.22 this read meteo2api (its `lenda` feed), the service behind MeteoGalicia's own web.
 * They asked on 2-oct-2026 that third-party apps use their JSON services instead, and on 9-oct
 * that nobody ask for lightning more than once every 5 minutes (they publish with ~5 min of delay).
 * The switch was checked strike by strike on the storm of 6-oct: 9,466 of the official 9,467
 * strikes are in our table with the same minute, position and current (the extra one shares
 * minute and position with another, which the minute key merges). The official service gives
 * the time to the second, but the table keeps the MINUTE, as it always has: the PK is (time, lat,
 * lon), so storing seconds would insert again every strike already stored at the minute (the
 * whole day of the switch, or any re-asked day) and mix two precisions in the archive. Seconds
 * are only used in memory, to measure how late strikes are published.
 *
 * The service answers UTC days: no parameters = today; `dataIni`/`dataFin` (dd/mm/yyyy, up to 7
 * days) = a range; and since 29-dic-2026 `data=dd/mm/yyyy HH:mm` = one day from that UTC hour on
 * (we had suggested it on 13-oct: a storm day was ~730 KB on every poll). We ask for today from
 * an hour before the last good poll, and for yesterday and today whole right after a restart or
 * in the first half hour of the UTC day, so the strikes of 23:55 published at 00:01 are not lost.
 * Dedup is the PK (time, lat, lon) + ON CONFLICT DO NOTHING, so asking again is free.
 *
 * Since the same date each strike carries `tipo` (0 cloud-to-ground, 1 intra-cloud), and
 * `tipo=1` asks for the intra-cloud ones. We read the field; we do not ask for them yet: it would
 * be a second request every 5 minutes, and what counts a strike must first say which kind it means.
 *
 * Why persist raw strikes: the map keeps ~60 min in memory; without lat/lon/time history there
 * is no heatmap, no storm-path study and no ground truth for the storm predictor.
 */

import { getPool } from './db.js';
import { log } from './logger.js';
import {
  isOpen as isLightningBreakerOpen,
  reportFailure as reportLightningFailure,
  reportSuccess as reportLightningSuccess,
} from './lightningBreaker.js';
import { SERVER_USER_AGENT } from '../src/config/serverIdentity.js';
import { dispatchOpsNotice } from './alertDispatcher.js';

const JSON_RAIOS_URL = 'https://servizos.meteogalicia.gal/mgrss/observacion/jsonRaios.action';
/** A storm day is ~730 KB (6-oct: 9,467 strikes), answered in under a second. */
const FETCH_TIMEOUT_MS = 30_000;
const USER_AGENT = SERVER_USER_AGENT;
/** Also ask for yesterday this long after 00:00 UTC (covers the ~5 min publishing delay with margin). */
const DAY_EDGE_MS = 30 * 60_000;
/** Rows per INSERT: 7 parameters each, and PostgreSQL takes at most 65,535 per statement. */
const INSERT_CHUNK = 1000;
/** Without a good answer for this long, the owner is told (the breaker opens after ~15 min). */
const FEED_SILENT_NOTICE_MS = 20 * 60_000;

// ── Types ─────────────────────────────────────────────

/** One strike as the official service gives it. `peakCurrent` is signed (negative = negative strike). */
export interface JsonRaio { time: Date; lat: number; lon: number; peakCurrent: number | null; /** `tipo: 1`. Absent or 0 = cloud-to-ground. */ intraCloud?: boolean }

export interface PersistedStrike {
  time: Date;
  lat: number;
  lon: number;
  peakCurrent: number;
  cloudToCloud: boolean;
  multiplicity: number;
  /** Inside the Galicia + relevant-buffer bbox (see GALICIA_SCOPE). */
  isGalicia: boolean;
}

/**
 * Geographic scope for "relevant" lightning. The service returns strikes for the whole NW
 * Iberian peninsula; ~32% (audited 2026-05-14) fall outside the area that actually affects
 * Galician weather (Castilla interior, deep Portugal, Asturias). We KEEP those rows
 * (storm-approach analysis may want them) but flag them so the predictor / analyzer can
 * calibrate on `WHERE is_galicia = TRUE` only.
 *
 * Bbox rationale:
 *   N 44.5  — Estaca de Bares + ~20km buffer
 *   S 41.5  — northern Portugal down to Aveiro
 *   W -10.5 — ~100km offshore Atlantic (catch oceanic fronts before landfall)
 *   E -6.0  — Ourense interior + León/Zamora border. Wider than the strict
 *             Galicia edge (-6.5) on purpose: an eastern storm at -6.3°W can
 *             move into Ourense within an hour, so the tracker needs to see
 *             it coming. The Macizo Galaico blocks most, but not all.
 */
export const GALICIA_SCOPE = {
  north: 44.5,
  south: 41.5,
  west: -10.5,
  east: -6.0,
} as const;

/** True if a strike is within the Galicia-relevant bbox. Pure + testable. */
export function isInGaliciaScope(lat: number, lon: number): boolean {
  return (
    lat >= GALICIA_SCOPE.south &&
    lat <= GALICIA_SCOPE.north &&
    lon >= GALICIA_SCOPE.west &&
    lon <= GALICIA_SCOPE.east
  );
}

// ── Pure helpers (testable in isolation) ─────────────

/**
 * Parse a jsonRaios.action body: `{raios: [{data, numRaiosTotal, numRaiosGalicia, listaRaios:
 * [{fecha (UTC, no offset), lat, lon, peakCurrent}]}, ...]}`, one element per day asked.
 * Entries without a valid time or position are dropped.
 *
 * Null when the body does not have that shape (no `raios` list, an empty one, or a day without
 * its `listaRaios` list). A quiet day comes as `listaRaios: []` (26-nov-2026), so anything else is
 * an outage or a format change, and it must count as a failed poll: read as «no strikes», a
 * broken feed in the middle of a storm looked like calm to the map and to the alerts.
 */
export function parseJsonRaios(body: unknown): JsonRaio[] | null {
  const days = (body as { raios?: unknown } | null)?.raios;
  if (!Array.isArray(days) || days.length === 0) return null;
  const out: JsonRaio[] = [];
  for (const day of days) {
    const list = (day as { listaRaios?: unknown } | null)?.listaRaios;
    if (!Array.isArray(list)) return null;
    for (const r of list) {
      const o = r as Record<string, unknown> | null;
      if (!o) continue;
      const t = typeof o.fecha === 'string' ? Date.parse(o.fecha + 'Z') : NaN;   // documented as UTC
      if (!Number.isFinite(t) || typeof o.lat !== 'number' || typeof o.lon !== 'number') continue;
      if (!Number.isFinite(o.lat) || !Number.isFinite(o.lon)) continue;
      out.push({
        time: new Date(t), lat: o.lat, lon: o.lon,
        peakCurrent: typeof o.peakCurrent === 'number' ? o.peakCurrent : null,
        intraCloud: o.tipo === 1,
      });
    }
  }
  return out;
}

/** The persisted shape, time truncated to the minute (see the header). `cloudToCloud` is the
 *  `tipo` of the service (29-dic-2026); we ask for cloud-to-ground only, so today it is false. */
export function toPersisted(strikes: JsonRaio[]): PersistedStrike[] {
  return strikes.map((s) => ({
    time: new Date(Math.floor(s.time.getTime() / 60_000) * 60_000),
    lat: s.lat,
    lon: s.lon,
    peakCurrent: s.peakCurrent ?? 0,
    cloudToCloud: s.intraCloud === true,
    multiplicity: 1,
    isGalicia: isInGaliciaScope(s.lat, s.lon),
  }));
}

/** dd/mm/yyyy of the UTC day of `ms`, the format the service takes. */
export function utcDayParam(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

/** How far before the last good poll the next one asks from: a strike is published ~5 min late,
 *  and one published an hour late has not been seen. Asking again costs nothing (the PK dedups). */
const ASK_BACK_MS = 60 * 60_000;

/** HH:mm (UTC) of `ms`, for the `data=dd/mm/yyyy HH:mm` form of the service. */
export function utcHourParam(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/**
 * What to ask for: today from an hour before the last good poll (cloud-to-ground strikes), or
 * yesterday and today whole after a restart (`lastSuccessAt` null), after a poll that missed the
 * day change, or in the first half hour of the UTC day.
 */
export function jsonRaiosUrl(nowMs: number, lastSuccessAt: number | null): string {
  const dayStart = Math.floor(nowMs / 86_400_000) * 86_400_000;
  const needYesterday = lastSuccessAt == null || lastSuccessAt < dayStart + DAY_EDGE_MS || nowMs - dayStart < DAY_EDGE_MS;
  if (needYesterday) {
    return `${JSON_RAIOS_URL}?dataIni=${utcDayParam(dayStart - 86_400_000)}&dataFin=${utcDayParam(dayStart)}`;
  }
  // Never before 00:00 of today: the form takes one day, and yesterday is the branch above.
  const from = Math.max(dayStart, lastSuccessAt - ASK_BACK_MS);
  return `${JSON_RAIOS_URL}?data=${utcDayParam(dayStart)}%20${utcHourParam(from)}&tipo=0`;
}

/** Strike activity near Galicia: one in the last 5 min, or five in the last 15 (the same rule the
 *  map uses, with the publishing delay in mind). Only logged since the pace is fixed at 5 min. */
export function isStormActive(strikes: PersistedStrike[], nowMs: number): boolean {
  let n5 = 0, n15 = 0;
  for (const s of strikes) {
    if (!s.isGalicia) continue;
    const age = nowMs - s.time.getTime();
    if (age < 0 || age > 15 * 60_000) continue;
    n15++;
    if (age <= 5 * 60_000) n5++;
  }
  return n5 >= 1 || n15 >= 5;
}

const madridHm = (ms: number) => new Date(ms).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' });

/**
 * The owner's notice when the feed has given no good answer for FEED_SILENT_NOTICE_MS, or null.
 * Counts from the last good poll, or from the start of the process when there was none yet.
 * Plain words only: the error itself stays in the log (it could carry characters that break the
 * Telegram formatting).
 */
export function feedSilentNotice(nowMs: number, lastOkAt: number | null, startedAt: number): string | null {
  const since = lastOkAt ?? startedAt;
  if (nowMs - since < FEED_SILENT_NOTICE_MS) return null;
  const from = lastOkAt == null ? `desde que arrancó el ingestor, a las ${madridHm(startedAt)}` : `desde las ${madridHm(lastOkAt)}`;
  return `El servicio de rayos de MeteoGalicia no da una respuesta buena ${from}. `
    + 'Mientras tanto el mapa y los avisos no ven rayos: que no salgan no quiere decir que no los haya. '
    + 'El motivo está en el registro del ingestor.';
}

const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// ── Fetcher ───────────────────────────────────────────

/** Last poll whose strikes all reached the table. */
let lastSuccessAt: number | null = null;
const startedAt = Date.now();
let lastStormActive = false;
let announced = false;
/** Strikes already seen near Galicia (last 48 h), to measure how late new ones are published. */
const seen = new Map<string, number>();

async function fetchRaios(nowMs: number): Promise<JsonRaio[] | null> {
  // During a sustained outage, skip the fetch silently instead of logging a WARN every cycle.
  if (isLightningBreakerOpen()) return null;
  const url = jsonRaiosUrl(nowMs, lastSuccessAt);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      reportLightningFailure(`HTTP ${res.status}`);
      log.warn(`[Lightning] jsonRaios HTTP ${res.status}`);
      return null;
    }
    const strikes = parseJsonRaios(await res.json());
    if (!strikes) {
      reportLightningFailure('sin lista de rayos');
      log.warn('[Lightning] jsonRaios respondió sin la lista de rayos: cuenta como fallo, no como calma');
      return null;
    }
    reportLightningSuccess();
    if (!announced) {
      log.info('[Lightning] fuente: jsonRaios.action de MeteoGalicia (servicio oficial), cada 5 min');
      announced = true;
    }
    return strikes;
  } catch (err) {
    reportLightningFailure((err as Error).message);
    log.warn(`[Lightning] jsonRaios fetch failed: ${(err as Error).message}`);
    return null;
  }
}

/** Minutes between each strike and the first poll that saw it, for strikes near Galicia not seen
 *  before, with the time to the second. Empty on the first poll after a restart (everything is
 *  "new" then). */
function publishLags(strikes: JsonRaio[], nowMs: number, firstPoll: boolean): number[] {
  const lags: number[] = [];
  for (const s of strikes) {
    if (!isInGaliciaScope(s.lat, s.lon)) continue;
    const k = `${s.time.getTime()}|${s.lat}|${s.lon}`;
    if (seen.has(k)) continue;
    seen.set(k, s.time.getTime());
    if (!firstPoll) lags.push((nowMs - s.time.getTime()) / 60_000);
  }
  for (const [k, t] of seen) if (nowMs - t > 48 * 3_600_000) seen.delete(k);
  return lags;
}

// ── DB persist ────────────────────────────────────────

/** New rows stored, or null when an INSERT failed. */
async function batchInsertStrikes(strikes: PersistedStrike[]): Promise<number | null> {
  if (strikes.length === 0) return 0;
  const db = getPool();
  let inserted = 0;

  // Multi-row INSERT with ON CONFLICT DO NOTHING (PK-based dedup), in chunks: the whole day in
  // one statement went over PostgreSQL's 65,535 parameters past ~9,360 strikes (17-jun: 9,975),
  // and the storm stopped reaching the table, and the lightning alerts, until it aged out.
  for (let i = 0; i < strikes.length; i += INSERT_CHUNK) {
    const chunk = strikes.slice(i, i + INSERT_CHUNK);
    const values: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    for (const s of chunk) {
      values.push(`($${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++})`);
      params.push(s.time, s.lat, s.lon, s.peakCurrent, s.cloudToCloud, s.multiplicity, s.isGalicia);
    }
    const sql = `
      INSERT INTO lightning_strikes (time, lat, lon, peak_current, cloud_to_cloud, multiplicity, is_galicia)
      VALUES ${values.join(', ')}
      ON CONFLICT (time, lat, lon) DO NOTHING
    `;
    try {
      const result = await db.query(sql, params);
      inserted += result.rowCount ?? 0;
    } catch (err) {
      log.error(`[Lightning] DB insert failed: ${(err as Error).message}`);
      return null;
    }
  }
  return inserted;
}

// ── Feed status for the API ───────────────────────────

let feedStatusWarned = false;

/**
 * Tell the API, a separate process, when the feed last answered well (table `feed_status`): the
 * map uses it to say «sin dato» instead of drawing calm. Never throws: without the table the map
 * just cannot say the data is stale, as before 3.0.4. One warning until it works again.
 */
async function recordFeedPoll(ok: boolean, atMs: number): Promise<void> {
  try {
    await getPool().query(
      `INSERT INTO feed_status (feed, last_ok_at, last_try_at) VALUES ('lightning', $1, $2)
       ON CONFLICT (feed) DO UPDATE SET last_try_at = EXCLUDED.last_try_at,
         last_ok_at = COALESCE(EXCLUDED.last_ok_at, feed_status.last_ok_at)`,
      [ok ? new Date(atMs) : null, new Date(atMs)],
    );
    feedStatusWarned = false;
  } catch (err) {
    if (!feedStatusWarned) log.warn(`[Lightning] no se pudo apuntar el estado del servicio en feed_status: ${(err as Error).message}`);
    feedStatusWarned = true;
  }
}

// ── Public entry ──────────────────────────────────────

/**
 * One poll cycle: today's strikes (and yesterday's at the day edge or after a restart) →
 * persist. Asking again for strikes we already have is a cheap PK no-op.
 *
 * Returns whether there is storm activity near Galicia (logged by index.ts). On a failed poll
 * the last known answer stands.
 */
export async function runLightningCycle(): Promise<{ stormActive: boolean }> {
  const polledAt = Date.now();
  const firstPoll = lastSuccessAt == null;
  const raw = await fetchRaios(polledAt);
  if (!raw) {
    await recordFeedPoll(false, polledAt);
    const notice = feedSilentNotice(polledAt, lastSuccessAt, startedAt);
    if (notice) void dispatchOpsNotice('lightning-feed', 'Rayos sin dato', notice);
    return { stormActive: lastStormActive };
  }

  const strikes = toPersisted(raw);
  lastStormActive = isStormActive(strikes, polledAt);
  const lags = publishLags(raw, polledAt, firstPoll);
  if (strikes.length === 0) {
    lastSuccessAt = polledAt;
    await recordFeedPoll(true, polledAt);
    log.debug(`[Lightning] poll ok — 0 strikes`);
    return { stormActive: lastStormActive };
  }

  const inserted = await batchInsertStrikes(strikes);
  if (inserted !== null) lastSuccessAt = polledAt;
  // Strikes that did not reach the table are not on the map either: not a good poll.
  await recordFeedPoll(inserted !== null, polledAt);
  const inScope = strikes.filter((s) => s.isGalicia).length;
  const lagText = lags.length ? ` · ${lags.length} nuevos cerca, publicados con ${Math.round(median(lags))} min de retraso (mediana; max ${Math.round(Math.max(...lags))})` : '';
  log.info(
    `[Lightning] poll ok — ${strikes.length} returned (${inScope} in Galicia scope, ${strikes.length - inScope} buffer), ${inserted ?? 0} new rows persisted${lagText}`,
  );
  return { stormActive: lastStormActive };
}
