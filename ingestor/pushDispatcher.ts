/**
 * Web Push dispatcher — PWA lightning-safety notifications.
 *
 * Two levels driven by the EXISTING lightningProximityService brain (pure
 * observation of certified CG strikes, never a model):
 *   aviso   — real storm <=25km AND approaching (distance + ETA heads-up), or
 *             a strike within 10km: a storm in the zone or arriving.
 *   peligro — strikes <10km: "sal del agua". The only push that ignores
 *             night silence, because it is an immediate safety call.
 *
 * The one other push is the strong-wind SAFETY alert (windSafetyLogic: measured gusts of 35 kt
 * or more, the same episode and text as Telegram), to whoever follows a spot near those gusts.
 * And MeteoGalicia's orange and red warnings, when the archive first sees them, to whoever follows
 * a spot the warning reaches (officialWarningPushLogic: what MeteoGalicia says, nothing added).
 * Nothing else pushes through this channel: no verdicts, no «good wind», no daily summary — and
 * the storm predictor (%) NEVER reaches it.
 *
 * Structure: pure decision/payload functions (unit-tested) + an IO layer
 * (web-push + push_subscriptions table). The IO layer NEVER throws into the
 * analyzer polling loop.
 *
 * Degradation: missing/invalid VAPID keys => pushEnabled=false with a single
 * startup warn. Every public entry point then no-ops.
 */

import webpush from 'web-push';
import { getPool } from './db.js';
import { log } from './logger.js';
import { isAllowedPushEndpoint } from './requestGuards.js';
import type { SpotLightningRisk } from '../src/services/lightningProximityService.js';
import { LIGHTNING_DANGER_KM } from '../src/services/lightningProximityService.js';
import {
  buildOfficialPushPayload, isOfficialNews, markOfficialSent, officialOrder,
  type OfficialItem, type OfficialSendState, type PushSpot,
} from './officialWarningPushLogic.js';

// ── VAPID config (read once at process start) ──────────
// Both services (meteo-ingestor and meteo-api) import 'dotenv/config' as
// their first statement, so process.env is populated before this module
// body runs.

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || '';

let pushEnabled = false;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && VAPID_SUBJECT) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    pushEnabled = true;
  } catch (err) {
    // Malformed keys degrade to "feature off" — never crash the service.
    log.warn(`[Push] disabled (invalid VAPID config: ${(err as Error).message})`);
  }
} else {
  log.warn('[Push] disabled (no VAPID keys)');
}

/** Public VAPID key for the frontend PushManager.subscribe(), or null when
 *  the feature is disabled. */
export function getVapidPublicKey(): string | null {
  return pushEnabled ? VAPID_PUBLIC_KEY : null;
}

// ── Pure decision layer ────────────────────────────────

export type PushLevel = 'aviso' | 'peligro';

export interface PushPayload {
  title: string;
  body: string;
  /** Deep-link opened on notification click */
  url: string;
  /** Stable per-spot tag: a newer notification REPLACES the previous one
   *  instead of stacking (an escalation overwrites its own aviso). */
  tag: string;
}

/** Per endpoint|spot cooldown — mirrors LIGHTNING_COOLDOWN_MS (45min) in
 *  alertDispatcher.ts: a storm parked over the ría must not re-push every
 *  5min cycle. Escalation aviso→peligro bypasses it. */
export const PUSH_COOLDOWN_MS = 45 * 60_000;

// Night silence window — mirror of NIGHT_START/NIGHT_END in
// alertDispatcher.ts (module-private there, so the values are reflected
// here with this comment instead of imported). AVISO respects it; PELIGRO
// goes through: safety beats sleep.
export const PUSH_NIGHT_START = 23;
export const PUSH_NIGHT_END = 7;

const LEVEL_RANK: Record<PushLevel, number> = { aviso: 1, peligro: 2 };

export interface PushSentEntry {
  at: number;
  level: PushLevel;
}
export type PushSendState = Map<string, PushSentEntry>;

/**
 * The AVISO push is "storm <=25km AND approaching", or a strike within 10 km: a static storm parked
 * next door belongs on the map, not in the pocket, but a strike that close is what someone not
 * looking at the sky needs to hear. PELIGRO always qualifies.
 */
export function shouldNotifyRisk(
  risk: Pick<SpotLightningRisk, 'level' | 'approaching' | 'nearestKm'>,
): boolean {
  return risk.level === 'peligro' || risk.approaching || risk.nearestKm <= LIGHTNING_DANGER_KM;
}

/**
 * Cooldown + night-silence gate for one endpoint|spot key. Does NOT mutate
 * state — call markPushSent() only after the push was actually delivered.
 */
export function shouldSendPush(
  state: PushSendState,
  key: string,
  level: PushLevel,
  now: Date = new Date(),
): boolean {
  if (level === 'aviso') {
    const h = now.getHours();
    if (h >= PUSH_NIGHT_START || h < PUSH_NIGHT_END) return false;
  }
  const prev = state.get(key);
  if (
    prev
    && now.getTime() - prev.at < PUSH_COOLDOWN_MS
    && LEVEL_RANK[level] <= LEVEL_RANK[prev.level]
  ) {
    // Same-or-lower level within the cooldown window; a HIGHER level
    // (aviso → peligro escalation) falls through and sends immediately.
    return false;
  }
  return true;
}

/** Record a successful delivery for the cooldown gate. */
export function markPushSent(
  state: PushSendState,
  key: string,
  level: PushLevel,
  now: Date = new Date(),
): void {
  state.set(key, { at: now.getTime(), level });
}

/**
 * Build the notification payload for a spot risk.
 * Copy is plain Spanish, no emojis, no jargon — "mi tio en la barra" reads
 * it on a lock screen in 3 seconds.
 */
export function buildPushPayload(
  spotName: string,
  sectorId: string,
  spotId: string,
  risk: Pick<SpotLightningRisk, 'level' | 'nearestKm' | 'etaMin'> & { approaching?: boolean },
): PushPayload {
  const url = `/?sector=${sectorId}&spot=${spotId}`;
  const tag = `lightning-${spotId}`;

  if (risk.level === 'peligro') {
    return {
      title: `PELIGRO - ${spotName}`,
      body: 'Rayos a menos de 10 km. Sal del agua.',
      url,
      tag,
    };
  }

  const km = Math.max(1, Math.round(risk.nearestKm));
  // Only a storm seen moving says it is coming: a strike alone says where it fell
  // No «llegada estimada ~N min»: the minutes were off by 18 on average on the stored season.
  const body = risk.approaching === false ? `Rayo a ${km} km: posible tormenta en la zona.` : `Tormenta a ${km} km, acercandose.`;
  return {
    title: `Aviso de tormenta - ${spotName}`,
    body,
    url,
    tag,
  };
}

// ── Strong wind (pure) ─────────────────────────────────

/** What the wind push needs from a WindSafetyAssessment (windSafetyLogic.ts). */
export interface WindPushInput {
  area: string;
  sector: string;
  level: PushLevel;
  singleSource: boolean;
  evidence: { name: string; gustKt: number }[];
}

/** A retry of the same episode (Telegram down, a restart) must not ring the phone again; a new
 *  episode starts after WIND_EPISODE_GAP_MS without wind, the same two hours. */
export const WIND_PUSH_COOLDOWN_MS = 2 * 60 * 60_000;

/**
 * One wind push per browser and area, named after the first spot it follows in `spotIds` (the
 * strongest gust first): someone who follows Cíes and Patos gets one notification, not two.
 * Returns endpoint → spot id.
 */
export function pickWindPushSpots(
  subs: { endpoint: string; spot_ids: string[] }[],
  spotIds: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const sub of subs) {
    const first = spotIds.find((id) => sub.spot_ids.includes(id));
    if (first) out.set(sub.endpoint, first);
  }
  return out;
}

/** Wind follows the Telegram night silence for BOTH levels: that alert waits for the morning too,
 *  and nobody is on the water at 3 a.m. */
export function shouldSendWindPush(
  state: PushSendState,
  key: string,
  level: PushLevel,
  now: Date = new Date(),
): boolean {
  const h = now.getHours();
  if (h >= PUSH_NIGHT_START || h < PUSH_NIGHT_END) return false;
  const prev = state.get(key);
  return !(prev && now.getTime() - prev.at < WIND_PUSH_COOLDOWN_MS && LEVEL_RANK[level] <= LEVEL_RANK[prev.level]);
}

/** Lock-screen text: the place followed, the measured gusts, nothing else. */
export function buildWindPushPayload(spotName: string, spotId: string, a: WindPushInput): PushPayload {
  const shown = a.evidence.slice(0, 2).map((e) => `${Math.round(e.gustKt)} kt en ${e.name}`);
  let body = `Rachas de ${shown.join(' y ')}.`;
  if (a.singleSource) body += ' Lo mide una estación, en dos lecturas seguidas.';
  return {
    title: a.level === 'peligro' ? `VIENTO MUY FUERTE - ${spotName}` : `Viento fuerte - ${spotName}`,
    body,
    url: `/?sector=${a.sector}&spot=${spotId}`,
    tag: `wind-${a.area}`,
  };
}

/** Official warnings wait for the morning, both levels: they are announced hours ahead. */
export function isPushNight(now: Date = new Date()): boolean {
  const h = now.getHours();
  return h >= PUSH_NIGHT_START || h < PUSH_NIGHT_END;
}

// ── IO layer ───────────────────────────────────────────

interface SubscriptionRow {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** In-memory delivery state, keyed `${endpoint}|${spotId}`. Cleared on
 *  restart — worst case one duplicate push after a redeploy, acceptable. */
const sendState: PushSendState = new Map();

/** A preventive heads-up tolerates queueing while the device is offline. */
const TTL_AVISO_S = 1800;
/** A stale safety alert must NOT be delivered late — the storm either
 *  already hit or already passed. */
const TTL_PELIGRO_S = 900;

/** Threshold of consecutive delivery failures before a subscription is
 *  considered dead and pruned. */
const MAX_FAIL_COUNT = 10;

async function removeSubscription(endpoint: string): Promise<void> {
  await getPool().query(
    'DELETE FROM push_subscriptions WHERE endpoint = $1',
    [endpoint],
  );
}

/**
 * Send one notification to one subscription and keep its health columns. Returns null when it was
 * delivered, else the error for the aggregated log line. Never throws.
 */
async function deliver(sub: SubscriptionRow, payload: string, ttl: number): Promise<string | null> {
  const db = getPool();
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      payload,
      { TTL: ttl, urgency: 'high' },
    );
    // Success clears the failure streak so an intermittently flaky
    // endpoint never creeps toward the pruning threshold.
    await db.query(
      'UPDATE push_subscriptions SET last_ok = NOW(), fail_count = 0 WHERE endpoint = $1',
      [sub.endpoint],
    ).catch(() => undefined);
    return null;
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) {
      // The push service says the subscription is gone — prune it.
      await removeSubscription(sub.endpoint).catch(() => undefined);
      return `HTTP ${status} gone (removed)`;
    }
    const upd = await db.query<{ fail_count: number }>(
      'UPDATE push_subscriptions SET fail_count = fail_count + 1 WHERE endpoint = $1 RETURNING fail_count',
      [sub.endpoint],
    ).catch(() => null);
    const fails = upd?.rows[0]?.fail_count ?? 0;
    if (fails > MAX_FAIL_COUNT) {
      await removeSubscription(sub.endpoint).catch(() => undefined);
      return `HTTP ${status ?? '?'} (fail_count ${fails} — removed)`;
    }
    return `HTTP ${status ?? '?'} (fail_count ${fails})`;
  }
}

/**
 * Fan out one spot risk to every subscription opted into that spot.
 * Fire-and-forget from the analyzer: all errors are caught and aggregated
 * into a single log.warn — this function NEVER throws.
 */
export async function dispatchLightningPush(
  spotId: string,
  spotName: string,
  sectorId: string,
  risk: SpotLightningRisk,
): Promise<void> {
  if (!pushEnabled) return;
  if (!shouldNotifyRisk(risk)) return;

  try {
    const db = getPool();
    const result = await db.query<SubscriptionRow>(
      'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE $1 = ANY(spot_ids)',
      [spotId],
    );
    if (result.rows.length === 0) return;

    const payload = JSON.stringify(buildPushPayload(spotName, sectorId, spotId, risk));
    const ttl = risk.level === 'peligro' ? TTL_PELIGRO_S : TTL_AVISO_S;

    let sent = 0;
    const errors: string[] = [];

    for (const sub of result.rows) {
      // The host allowlist is checked on write; a row stored before it existed
      // must not be contacted either: drop it instead of sending.
      if (!isAllowedPushEndpoint(sub.endpoint)) {
        await removeSubscription(sub.endpoint).catch(() => undefined);
        errors.push('host not allowed (removed)');
        continue;
      }
      const key = `${sub.endpoint}|${spotId}`;
      if (!shouldSendPush(sendState, key, risk.level)) continue;

      const error = await deliver(sub, payload, ttl);
      if (error) errors.push(error);
      else {
        markPushSent(sendState, key, risk.level);
        sent++;
      }
    }

    if (sent > 0) {
      const aviso = risk.level === 'aviso' ? sent : 0;
      const peligro = risk.level === 'peligro' ? sent : 0;
      log.ok(`[Push] sent ${aviso} aviso / ${peligro} peligro to ${sent} subs (${spotId})`);
    }
    if (errors.length > 0) {
      // ONE aggregated line per dispatch, never one warn per endpoint.
      log.warn(`[Push] ${errors.length} delivery error(s) for ${spotId}: ${errors.slice(0, 5).join(', ')}`);
    }
  } catch (err) {
    // NEVER propagate into the analyzer polling loop.
    log.warn(`[Push] dispatch failed for ${spotId}: ${(err as Error).message}`);
  }
}

/** Delivery state of the wind pushes, keyed `${endpoint}|wind:${area}`. */
const windSendState: PushSendState = new Map();
const TTL_WIND_S = 1800;

/**
 * The strong-wind safety alert of one area, to every browser that follows one of `spotIds` (the
 * spots near the gusts, strongest first). The analyzer calls it when the episode is due on
 * Telegram; the cooldown keeps a retry of the same episode from ringing twice. Never throws.
 */
export async function dispatchWindPush(
  a: WindPushInput,
  spotIds: readonly string[],
  nameOf: (spotId: string) => string,
): Promise<void> {
  if (!pushEnabled || spotIds.length === 0) return;
  try {
    const db = getPool();
    const result = await db.query<SubscriptionRow & { spot_ids: string[] }>(
      'SELECT endpoint, p256dh, auth, spot_ids FROM push_subscriptions WHERE spot_ids && $1::text[]',
      [spotIds],
    );
    if (result.rows.length === 0) return;
    const pick = pickWindPushSpots(result.rows, spotIds);
    let sent = 0;
    const errors: string[] = [];
    for (const sub of result.rows) {
      const spotId = pick.get(sub.endpoint);
      if (!spotId) continue;
      if (!isAllowedPushEndpoint(sub.endpoint)) {
        await removeSubscription(sub.endpoint).catch(() => undefined);
        errors.push('host not allowed (removed)');
        continue;
      }
      const key = `${sub.endpoint}|wind:${a.area}`;
      if (!shouldSendWindPush(windSendState, key, a.level)) continue;
      const error = await deliver(sub, JSON.stringify(buildWindPushPayload(nameOf(spotId), spotId, a)), TTL_WIND_S);
      if (error) errors.push(error);
      else {
        markPushSent(windSendState, key, a.level);
        sent++;
      }
    }
    if (sent > 0) log.ok(`[Push] viento ${a.level} enviado a ${sent} subs (${a.area})`);
    if (errors.length > 0) log.warn(`[Push] ${errors.length} delivery error(s) for wind ${a.area}: ${errors.slice(0, 5).join(', ')}`);
  } catch (err) {
    log.warn(`[Push] wind dispatch failed for ${a.area}: ${(err as Error).message}`);
  }
}

// ── Self-test push (user-triggered from the frontend) ──

const officialSendState: OfficialSendState = new Map();
/** A warning is still worth hearing hours later, unlike a strike. */
const TTL_OFFICIAL_S = 6 * 3600;

/** Whether the official-warning push can go now; while false the archive keeps the warnings. */
export function officialPushOpen(now: Date = new Date()): boolean {
  return pushEnabled && !isPushNight(now);
}

/**
 * One push per browser with the official warnings that are news to it, named after the first spot
 * it follows that the most severe warning reaches. Never throws.
 */
export async function dispatchOfficialWarningPush(
  items: OfficialItem[],
  spots: readonly PushSpot[],
  nowMs: number = Date.now(),
): Promise<void> {
  if (!pushEnabled || items.length === 0) return;
  const spotIds = [...new Set(items.flatMap((i) => i.spotIds))];
  try {
    const result = await getPool().query<SubscriptionRow & { spot_ids: string[] }>(
      'SELECT endpoint, p256dh, auth, spot_ids FROM push_subscriptions WHERE spot_ids && $1::text[]',
      [spotIds],
    );
    let sent = 0;
    const errors: string[] = [];
    for (const sub of result.rows) {
      const mine = items.filter((i) => i.spotIds.some((id) => sub.spot_ids.includes(id)) && isOfficialNews(officialSendState, sub.endpoint, i));
      if (mine.length === 0) continue;
      if (!isAllowedPushEndpoint(sub.endpoint)) {
        await removeSubscription(sub.endpoint).catch(() => undefined);
        errors.push('host not allowed (removed)');
        continue;
      }
      const top = [...mine].sort(officialOrder)[0];
      const spot = spots.find((s) => s.id === top.spotIds.find((id) => sub.spot_ids.includes(id)));
      if (!spot) continue;
      const error = await deliver(sub, JSON.stringify(buildOfficialPushPayload(spot, mine, nowMs)), TTL_OFFICIAL_S);
      if (error) errors.push(error);
      else {
        markOfficialSent(officialSendState, sub.endpoint, mine);
        sent++;
      }
    }
    if (sent > 0) log.ok(`[Push] aviso oficial enviado a ${sent} subs (${items.map((i) => `${i.type} ${i.zone} nivel ${i.level}`).join('; ')})`);
    if (errors.length > 0) log.warn(`[Push] ${errors.length} delivery error(s) for official warnings: ${errors.slice(0, 5).join(', ')}`);
  } catch (err) {
    log.warn(`[Push] official warning dispatch failed: ${(err as Error).message}`);
  }
}

const lastTestPush = new Map<string, number>();
const TEST_PUSH_MIN_GAP_MS = 60_000; // 1/min per endpoint

export type TestPushResult = 'sent' | 'disabled' | 'not-found' | 'rate-limited' | 'error';

/**
 * Send ONE test notification to a single endpoint, only if that endpoint
 * already exists in the table (a user can only self-test a subscription the
 * browser previously registered — not probe arbitrary endpoints).
 */
export async function sendTestPush(endpoint: string): Promise<TestPushResult> {
  if (!pushEnabled) return 'disabled';

  const last = lastTestPush.get(endpoint);
  if (last && Date.now() - last < TEST_PUSH_MIN_GAP_MS) return 'rate-limited';

  try {
    const db = getPool();
    const result = await db.query<SubscriptionRow>(
      'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE endpoint = $1',
      [endpoint],
    );
    const sub = result.rows[0];
    if (!sub) return 'not-found';
    if (!isAllowedPushEndpoint(sub.endpoint)) {
      await removeSubscription(sub.endpoint).catch(() => undefined);
      return 'not-found';
    }

    // Arm the rate limit before the send so a hanging push service cannot
    // be hammered by an impatient user re-tapping the button.
    lastTestPush.set(endpoint, Date.now());

    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify({
        title: 'Prueba de aviso - MeteoMapGal',
        body: 'Asi te avisaremos si hay tormenta, viento fuerte o un aviso naranja o rojo de MeteoGalicia en tu spot.',
        url: '/',
        tag: 'push-test',
      } satisfies PushPayload),
      { TTL: 300, urgency: 'normal' },
    );
    await db.query(
      'UPDATE push_subscriptions SET last_ok = NOW(), fail_count = 0 WHERE endpoint = $1',
      [endpoint],
    ).catch(() => undefined);
    return 'sent';
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) {
      await removeSubscription(endpoint).catch(() => undefined);
    }
    log.warn(`[Push] test push failed: ${(err as Error).message}`);
    return 'error';
  }
}

// ── Startup heartbeat ──────────────────────────────────

let startupLogged = false;

/**
 * One-time "enabled, N subscriptions" heartbeat. Internally guarded, so it
 * is safe to call on every analyzer cycle / API boot; requires the DB pool
 * (both services init it before any cycle runs). The disabled case already
 * warned at module load — no second line needed.
 */
export async function logPushStartup(): Promise<void> {
  if (startupLogged) return;
  startupLogged = true;
  if (!pushEnabled) return;
  try {
    const r = await getPool().query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM push_subscriptions',
    );
    log.info(`[Push] enabled, ${r.rows[0]?.count ?? '0'} subscriptions`);
  } catch (err) {
    // Table missing (schema not applied yet) — visible but not fatal.
    log.warn(`[Push] enabled, subscription count unavailable: ${(err as Error).message}`);
  }
}

/** Anything that answers SQL like the pool does (the pool itself, or a fake in a test). */
interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rowCount: number | null }>;
}

/**
 * With the store full, a NEW browser makes room by dropping a subscription that has failed and
 * has NEVER been delivered to (fail_count > 0 and last_ok IS NULL), instead of getting 503
 * (security audit 28-oct, item 16). That is junk or a browser that no longer exists. Never one
 * that never failed (a real browser may still be waiting for its first storm) and never one that
 * was reached at least once (a phone that missed one alert offline): a flood of new junk must
 * not push real subscribers out (automated reviews, 28-oct). Returns false when there is no such
 * row: the caller refuses as before.
 */
export async function makeRoomForNewSubscription(db: Queryable = getPool()): Promise<boolean> {
  const r = await db.query(
    `DELETE FROM push_subscriptions
     WHERE endpoint = (SELECT endpoint FROM push_subscriptions
                       WHERE fail_count > 0 AND last_ok IS NULL
                       ORDER BY fail_count DESC, created_at ASC NULLS FIRST
                       LIMIT 1)`,
  );
  return (r.rowCount ?? 0) > 0;
}
