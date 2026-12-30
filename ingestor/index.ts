/**
 * MeteoMapGal Weather Ingestor
 *
 * Standalone service that polls 6 weather sources every 5 minutes
 * and persists readings into TimescaleDB.
 *
 * Usage:
 *   npm start          # production
 *   npm run dev        # watch mode (auto-restart on file changes)
 */

import 'dotenv/config';
import { initPool, pingDb, getPool, batchUpsert, batchUpsertBuoys, batchUpsertStations, closePool, setStuckAnemometers } from './db.js';
import { findStuckAnemometers } from './queries.js';
import { discoverAllStations } from './discover.js';
import { carryOverEmptySources } from './discoveryCarry.js';
import { resolveMissingAltitudes } from './demAltitudes.js';
import { fetchAllObservations, getNetatmoSweepStatus, NETATMO_SWEEP_INTERVAL_MS, takeMgAuxRows } from './fetchers.js';
import { archiveMgAux } from './mgAuxArchive.js';
import { fetchBuoyObservations, obsCosteiroLastTimes } from './buoyFetcher.js';
import { log } from './logger.js';
import { checkAndSendDailySummary, seedDailySummary } from './dailySummary.js';
import { runAnalysis, runLightningSafety, seedWindEpisodes, reopenWindEpisodesFromHistory } from './analyzer.js';
import { setSendRecorder, seedCooldowns, dispatchSourceSilenceAlert } from './alertDispatcher.js';
import { recordSent, loadRecentSends } from './sentAlerts.js';
import { runWebcamAnalysis } from './webcamAnalyzer.js';
import { runLightningCycle } from './lightningFetcher.js';
import { runLightningProbShadow } from './lightningProbShadow.js';
import { runShadowClaims } from './shadowClaims.js';
import { runSynopticCycle, lastSynopticRunMs } from './synopticFetcher.js';
import { runFirmsCycle } from './firmsFetcher.js';
import { runEffisCycle } from './effisFetcher.js';
import { runIcaCycle } from './icaFetcher.js';
import { runConvectionGridCycle, lastConvectionGridRunMs } from './convectionGridFetcher.js';
import { firstRunDelayMs, msToNextSlot, msToSlotAfterRun } from './startupSchedule.js';
import { runOutcomeEvaluatorCycle } from './outcomeEvaluator.js';
import { runFireWatchCycle } from './fireWatch.js';
import { runCalibrationCycle, CALIBRATION_CHECK_INTERVAL_MS } from './calibration.js';
import { runStationHealthCycle, loadStationHealth, HEALTH_CHECK_INTERVAL_MS } from './stationHealthJob.js';
import { runNwpPreviousCycle, NWP_PREVIOUS_INTERVAL_MS } from './nwpPreviousFetcher.js';
import { runWrfPointArchive, WRF_POINT_CHECK_MS } from './wrfPointArchive.js';
import { runPointRainWatch, POINT_WATCH_EVERY_MS } from './pointRainWatch.js';
import { runMetarArchive, METAR_ARCHIVE_INTERVAL_MS } from './metarArchive.js';
import { runMgWarningsArchive, MG_WARNINGS_EVERY_MS } from './mgWarningsArchive.js';
import { runPoemWaveForecast, POEM_WAVE_EVERY_MS } from './poemWaveForecast.js';
import { runSurfWaveLog, SURF_WAVE_LOG_EVERY_MS } from './surfWaveLog.js';
import { runMgBeachLog, MG_BEACH_LOG_EVERY_MS } from './mgBeachLog.js';
import { runIntecmarArchive, INTECMAR_CHECK_MS } from './intecmarArchive.js';
import { runIntecmarHistory } from './intecmarHistory.js';
import { runMgHourlyArchive } from './mgHourlyArchive.js';
import { runIntecmarLive, intecmarLiveIntervalMs } from './intecmarLive.js';
import { findStaleBuoys, formatSilence } from './buoyStaleness.js';
import {
  countBySource,
  formatHeartbeat,
  findSilentSources,
  describeSilence,
  describeSilenceEs,
  findDeadSweep,
  describeDeadSweep,
  parseSilenceMute,
  POLLED_SOURCES,
  type PolledSource,
} from './sourceHealth.js';
import type { NormalizedStation } from '../src/types/station.js';

// ── Configuration ────────────────────────────────────

const POLL_INTERVAL_MIN = parseInt(process.env.POLL_INTERVAL_MIN || '5', 10);
const DISCOVER_INTERVAL_MIN = parseInt(process.env.DISCOVER_INTERVAL_MIN || '60', 10);

const POLL_MS = POLL_INTERVAL_MIN * 60_000;
const DISCOVER_MS = DISCOVER_INTERVAL_MIN * 60_000;

// ── State ────────────────────────────────────────────

let stations = new Map<string, NormalizedStation>();
/** Last discovery in which each source answered with stations (discoveryCarry.ts). */
let discoveryGoodAt = new Map<string, number>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let discoverTimer: ReturnType<typeof setInterval> | null = null;
let lightningTimer: ReturnType<typeof setTimeout> | null = null;
let lightningStopped = false;
/** MeteoGalicia publishes strikes with ~5 min of delay and asked (9-oct) for no more than one
 *  request every 5 minutes, so the pace no longer speeds up in a storm (it was 2 min). */
const LIGHTNING_POLL_MS = 5 * 60_000;
/** Polls sit on fixed slots of the clock, 30 s past each 5 minutes (startupSchedule.ts): a deploy,
 *  or a crash loop with the unit's 30 s restart, waits for the next slot instead of asking again
 *  sooner than 5 minutes. */
const LIGHTNING_SLOT_OFFSET_MS = 30_000;
let lightningStormMode = false;

/** One lightning poll, the safety check on what it stored, and the next poll 5 minutes later.
 *  Neither step can stop the loop. */
async function lightningLoop(): Promise<void> {
  let stormActive = lightningStormMode;
  try {
    stormActive = (await runLightningCycle()).stormActive;
    await runLightningSafety();
    // Shadow lightning probability (stored, shown nowhere). Not awaited: it never throws and must
    // not delay the next poll or the safety check above.
    void runLightningProbShadow();
    if (stormActive !== lightningStormMode) {
      log.info(stormActive ? '[Lightning] tormenta activa (sondeo cada 5 min, lo que pide MeteoGalicia)' : '[Lightning] sin tormenta cerca');
      lightningStormMode = stormActive;
    }
  } catch (err) {
    log.error('[Lightning] cycle err:', (err as Error).message);
  } finally {
    if (!lightningStopped) lightningTimer = setTimeout(lightningLoop, msToSlotAfterRun(Date.now(), LIGHTNING_POLL_MS, LIGHTNING_SLOT_OFFSET_MS));
  }
}
let synopticTimer: ReturnType<typeof setInterval> | null = null;
let firmsTimer: ReturnType<typeof setInterval> | null = null;
let effisTimer: ReturnType<typeof setInterval> | null = null;
let icaTimer: ReturnType<typeof setInterval> | null = null;
let convGridTimer: ReturnType<typeof setInterval> | null = null;
let outcomesTimer: ReturnType<typeof setInterval> | null = null;
let fireWatchTimer: ReturnType<typeof setInterval> | null = null;
let calibrationTimer: ReturnType<typeof setInterval> | null = null;
let stationHealthTimer: ReturnType<typeof setInterval> | null = null;
let nwpPreviousTimer: ReturnType<typeof setInterval> | null = null;
let wrfPointTimer: ReturnType<typeof setInterval> | null = null;
let pointRainTimer: ReturnType<typeof setInterval> | null = null;
let metarTimer: ReturnType<typeof setInterval> | null = null;
let mgWarningsTimer: ReturnType<typeof setInterval> | null = null;
let poemWaveTimer: ReturnType<typeof setInterval> | null = null;
let surfWaveLogTimer: ReturnType<typeof setInterval> | null = null;
let mgBeachLogTimer: ReturnType<typeof setInterval> | null = null;
let intecmarTimer: ReturnType<typeof setInterval> | null = null;
let intecmarHistoryTimer: ReturnType<typeof setInterval> | null = null;
let mgHourlyTimer: ReturnType<typeof setInterval> | null = null;
let intecmarLiveTimer: ReturnType<typeof setInterval> | null = null;
let isShuttingDown = false;
let cycleCount = 0;

// Staleness alarm for buoy data. The 5-min polling cycle gives:
//   12 cycles  = ~1 h    (warn — could be transient)
//   288 cycles = ~24 h   (error — pipeline definitely broken; re-emit daily)
// Calibrated from the incident where buoys were silently dead for
// 40 days (PORTUS IP block in late March 2026, undetected because no log
// alarm was wired up).
let consecutiveEmptyBuoyCycles = 0;
const BUOY_STALE_CYCLES_WARN = 12;
const BUOY_STALE_CYCLES_ERROR = 288;

// Per-station buoy staleness. The counter above answers "did ANY buoy
// report?", which is green as long as one station is alive — that is exactly
// how buoys 2248 + 3223 stayed dead for 40 days without a single log line.
// These maps answer the question that actually matters: "which station that
// used to report has stopped?".
const buoyLastSeen = new Map<number, number>();
const buoyStaleWarnedAt = new Map<number, number>();

// PORTUS publishes with up to ~2h of lag and the REDEXT/CETMAR moorings only
// refresh every 30-60min, so anything under a few hours is normal operation
// rather than a fault. 12h is comfortably clear of every upstream cadence
// while still catching a blackout on its first day instead of its fortieth.
// (buoyFetcher runs a tighter per-cycle check for transient flakiness; this
// one is the escalation, so it must not fire on the same noise.)
const BUOY_STATION_STALE_MS = 12 * 60 * 60_000;
// One line per station per 12h at most — an outage stays visible in the log
// without burying the cycle output.
const BUOY_STATION_REWARN_MS = 12 * 60 * 60_000;

// How far back to look when seeding the roster at startup. Without seeding,
// a station that died BEFORE the process started is simply "never seen" and
// can never be flagged — a restart would erase the very outage we are hunting.
// 90 days both covers the 40-day case and retires stations decommissioned a
// quarter ago, so a permanently removed buoy stops warning on its own.
const BUOY_SEED_LOOKBACK_DAYS = 90;

/**
 * Seed `buoyLastSeen` from the DB so staleness survives a restart.
 * Best-effort: on failure the map stays empty and tracking degrades to
 * "stations observed since boot", which is still better than nothing.
 */
async function seedBuoyLastSeen(): Promise<void> {
  try {
    const { rows } = await getPool().query<{ station_id: number; last_time: Date }>(
      `SELECT station_id, MAX(time) AS last_time
         FROM buoy_readings
        WHERE time > NOW() - ($1 || ' days')::INTERVAL
        GROUP BY station_id`,
      [String(BUOY_SEED_LOOKBACK_DAYS)],
    );
    for (const row of rows) {
      buoyLastSeen.set(Number(row.station_id), new Date(row.last_time).getTime());
    }
    log.info(`[Buoys] staleness roster seeded: ${rows.length} stations seen in the last ${BUOY_SEED_LOOKBACK_DAYS} days`);
  } catch (err) {
    log.warn(`[Buoys] could not seed staleness roster — per-station alarm only covers stations seen since boot: ${(err as Error).message}`);
  }
}

/**
 * Record which stations reported this cycle, then log any known station that
 * has gone quiet for longer than the threshold.
 */
function checkBuoyStationStaleness(stationIds: number[]): void {
  const now = Date.now();
  for (const id of stationIds) buoyLastSeen.set(id, now);

  const stale = findStaleBuoys({
    now,
    lastSeen: buoyLastSeen,
    lastWarnedAt: buoyStaleWarnedAt,
    staleAfterMs: BUOY_STATION_STALE_MS,
    reWarnAfterMs: BUOY_STATION_REWARN_MS,
  });
  if (stale.length === 0) return;

  for (const s of stale) buoyStaleWarnedAt.set(s.stationId, now);
  const detail = stale.map((s) => `${s.stationId} (${formatSilence(s.silentMs)})`).join(', ');
  log.error(
    `[Buoys] STALE STATIONS: no data for ${detail}. ` +
      `Other buoys are reporting, so this is a per-station outage — ` +
      `check the station upstream, or disable it in buoyFetcher if it is gone for good.`,
  );
}

/** source -> epoch ms of the last cycle that brought anything from it. */
const sourceLastSeen = new Map<PolledSource, number>();
const sourceStaleWarnedAt = new Map<PolledSource, number>();
const SOURCE_REWARN_MS = 6 * 60 * 60_000;

/**
 * Print what every source brought this cycle and shout about any that has
 * gone quiet for longer than its own cadence allows.
 *
 * Runs on EVERY cycle including empty ones, same as the buoy check: a cycle
 * that fetched nothing is still evidence that nothing reported. And the
 * heartbeat names every polled source every time, so a fetcher that returns early and
 * prints nothing shows up as `MG 0` instead of as a line that is not there.
 * On 18 August that missing line cost two hours of scoring spots without
 * MeteoGalicia, and reading the log gave no hint at all.
 */
function checkSourceHealth(readings: readonly { stationId: string }[]): void {
  const now = Date.now();
  const counts = countBySource(readings);

  for (const [source, count] of counts) {
    if (count > 0) sourceLastSeen.set(source, now);
  }

  log.info(`Sources: ${formatHeartbeat(counts)}`);

  checkNetatmoSweep(now);

  const silent = findSilentSources({
    now,
    lastSeen: sourceLastSeen,
    lastWarnedAt: sourceStaleWarnedAt,
    reWarnAfterMs: SOURCE_REWARN_MS,
  });
  if (silent.length === 0) return;

  for (const s of silent) sourceStaleWarnedAt.set(s.source, now);
  log.error(
    `SILENT SOURCE: ${silent.map(describeSilence).join(', ')}. ` +
      `The other sources are reporting, so the global counter will not catch this — ` +
      `check that fetcher, it may be returning early rather than failing.`,
  );
  const toOwner = silent.filter((s) => !silenceMuted.has(s.source));
  if (toOwner.length < silent.length) {
    log.info(`SILENT SOURCE no Telegram (SOURCE_SILENCE_MUTE): ${silent.filter((s) => silenceMuted.has(s.source)).map((s) => s.source).join(', ')}`);
  }
  if (toOwner.length > 0) {
    void dispatchSourceSilenceAlert(toOwner.map((s) => ({ source: s.source, text: describeSilenceEs(s) })));
  }
}

const silenceMuted = parseSilenceMute(process.env.SOURCE_SILENCE_MUTE);

/** A source that brings nothing from the first cycle was never «seen», so the check above stayed
 *  quiet for it after a restart. Start EVERY polled source's clock at process start, also one whose
 *  discovery found no stations: in production all of them have stations in Galicia, so an empty
 *  discovery is the failure itself (Wunderground, 27-oct: dead key, no stations, no warning). */
function seedSourceClocks(list: Map<string, NormalizedStation>): void {
  const now = Date.now();
  const withStations = new Set<string>();
  for (const st of list.values()) withStations.add(st.source);
  for (const src of POLLED_SOURCES) {
    if (!sourceLastSeen.has(src)) sourceLastSeen.set(src, now);
  }
  const empty = POLLED_SOURCES.filter((s) => !withStations.has(s));
  if (empty.length > 0) log.warn(`Discovery found no stations for: ${empty.join(', ')}`);
  if (silenceMuted.size > 0) log.info(`Source silence Telegram muted for: ${[...silenceMuted].join(', ')}`);
}

let sweepWarnedAt: number | null = null;

/**
 * The one Netatmo failure the check above cannot see: the sectors keep `NT`
 * on the heartbeat every cycle, so the half-hourly Galicia sweep can die and
 * every line still looks alive. `NT 18` is healthy between sweeps and a
 * symptom during one; only the sweep's own clock tells them apart.
 */
function checkNetatmoSweep(now: number): void {
  const dead = findDeadSweep({
    now,
    status: getNetatmoSweepStatus(),
    intervalMs: NETATMO_SWEEP_INTERVAL_MS,
    lastWarnedAt: sweepWarnedAt,
    reWarnAfterMs: SOURCE_REWARN_MS,
  });
  if (!dead) return;

  sweepWarnedAt = now;
  log.error(
    `SILENT SWEEP: ${describeDeadSweep(dead.silentMs, NETATMO_SWEEP_INTERVAL_MS)}. ` +
      `The sectors keep NT on the heartbeat, so the silent-source check will not catch this — ` +
      `look for "Netatmo fetch (galicia/...) failed" above (token, rate limit), ` +
      `or check that discovery still knows the stations outside the sectors.`,
  );
}

// ── Core cycle ───────────────────────────────────────

async function runCycle(): Promise<void> {
  if (isShuttingDown) return;
  cycleCount++;

  const cycleStart = Date.now();
  log.info(`── Cycle ${cycleCount} ──────────────────────────────`);

  if (stations.size === 0) {
    log.warn('No stations discovered — skipping weather fetch (buoys still run)');
  }

  try {
    // 0. Which anemometers are stopped? A single reading cannot tell a stopped
    // instrument from a calm day, so quality control is told before it runs.
    // Failure here is deliberately non-fatal: the poll matters more than the
    // refinement, and an empty set simply trusts every zero as it did before.
    try {
      const stuck = await findStuckAnemometers();
      setStuckAnemometers(stuck);
      if (stuck.size > 0) {
        log.warn(`Stopped anemometers (24h at zero, their wind is dropped): ${[...stuck].join(', ')}`);
      }
    } catch (err) {
      log.warn(`Stuck-anemometer check failed, trusting every zero this cycle: ${(err as Error).message}`);
    }

    // 1. Fetch weather observations from all 5 sources (requires stations)
    if (stations.size > 0) {
      const readings = await fetchAllObservations(stations);

      // SHADOW archive of MeteoGalicia's 2 m wind and leaf wetness, from the answer just fetched.
      // Fire-and-forget: it never throws and must not hold the poll.
      void archiveMgAux(takeMgAuxRows());

      // Before the early return: a cycle that brought nothing is exactly the
      // one whose per-source breakdown matters most.
      checkSourceHealth(readings);

      if (readings.length === 0) {
        log.warn('No weather readings fetched this cycle');
      } else {
        // 2. Persist weather readings to TimescaleDB
        const { inserted, skipped } = await batchUpsert(readings);
        log.info(`Weather: ${readings.length} readings → ${inserted} new, ${skipped} dedup`);
      }
    }

    // 3. Fetch buoy observations (PORTUS + Observatorio Costeiro)
    const buoyReadings = await fetchBuoyObservations();

    // Per-station tracking runs on EVERY cycle, including empty ones: a cycle
    // with zero readings is still evidence that no station reported.
    checkBuoyStationStaleness(buoyReadings.map((r) => r.stationId));

    if (buoyReadings.length > 0) {
      const { inserted: bInserted, skipped: bSkipped } = await batchUpsertBuoys(buoyReadings);
      log.info(`Buoys: ${buoyReadings.length} readings → ${bInserted} new, ${bSkipped} dedup`);
      consecutiveEmptyBuoyCycles = 0;  // success — clear the GLOBAL counter only
    } else {
      // Track empty cycles. Five-minute polling × 288 cycles/day = >50 empty
      // cycles in a row means buoys have been silent for a couple of hours.
      // The audit caught a 40-DAY blackout (PORTUS IP block) that
      // went unnoticed because the analyzer happily ran with stale data.
      // Escalate the log level so this CAN'T be missed again.
      consecutiveEmptyBuoyCycles++;
      if (consecutiveEmptyBuoyCycles === BUOY_STALE_CYCLES_WARN) {
        log.warn(
          `[Buoys] no readings for ${consecutiveEmptyBuoyCycles} cycles ` +
            `(~${Math.round((consecutiveEmptyBuoyCycles * 5) / 60)} h) — investigate PORTUS / ObsCosteiro`,
        );
      } else if (
        consecutiveEmptyBuoyCycles >= BUOY_STALE_CYCLES_ERROR &&
        consecutiveEmptyBuoyCycles % BUOY_STALE_CYCLES_ERROR === 0
      ) {
        // Re-emit error every 24h while the situation persists.
        log.error(
          `[Buoys] STALE: zero readings for ${consecutiveEmptyBuoyCycles} cycles ` +
            `(~${Math.round((consecutiveEmptyBuoyCycles * 5) / 60 / 24)} days). ` +
            `Pipeline almost certainly broken — ` +
            `check PORTUS reachability and ObsCosteiro auth.`,
        );
      }
    }

    // 4. Run spot analyzer — scoring + transitions + thermal forecast
    // Failure here means alert pipeline is broken — promoted to error after
    // audit (was warn — masking real pipeline outage).
    await runAnalysis().catch(err =>
      log.error('Analyzer failed:', (err as Error).message));
    // Shadow record of what the map says (alert_log, shown nowhere). After the analysis so it
    // sees this cycle's spot scores. Not awaited: never throws.
    void runShadowClaims();

    // 5. Webcam vision analysis (every 3 cycles = ~15min, if enabled)
    // Fire-and-forget — Ollama CPU inference takes 6-7min for 12 cameras.
    // MUST NOT block the polling loop (caused 2h freeze in).
    // Failure = vision pipeline down, not transient → log.error.
    runWebcamAnalysis().catch(err =>
      log.error('Webcam analysis failed:', (err as Error).message));

    // 6. Check if daily summary should be sent (9:00 AM, once per day)
    // Failure here means user does NOT receive Telegram morning summary —
    // critical visibility, log.error mandatory.
    await checkAndSendDailySummary().catch(err =>
      log.error('Daily summary check failed:', (err as Error).message));

    const elapsed = ((Date.now() - cycleStart) / 1000).toFixed(1);
    log.ok(`Cycle ${cycleCount} complete (${elapsed}s)`);
  } catch (err) {
    log.error('Cycle failed:', (err as Error).message);
  }
}

async function rediscover(): Promise<void> {
  if (isShuttingDown) return;

  try {
    const discovered = await discoverAllStations();
    const prevCount = stations.size;
    // A source whose discovery failed comes back empty: keep the stations it had, or it goes
    // unpolled for an hour (29-sep 04:04 -> 05:04, MeteoGalicia and three more).
    const merge = carryOverEmptySources(stations, discovered, discoveryGoodAt, Date.now());
    discoveryGoodAt = merge.lastGoodAt;
    for (const c of merge.carried) {
      log.warn(`Descubrimiento: ${c.source} vino vacio, se mantienen sus ${c.count} estaciones del ultimo descubrimiento bueno`);
    }
    stations = merge.stations;

    // Persist station coordinates to DB for analyzer distance queries. Only what this discovery
    // really listed: stations.updated_at is the mark of "discovery still sees it".
    const upserted = await batchUpsertStations(discovered);
    log.info(`Stations persisted: ${upserted} upserted to DB`);
    // Ground altitude for any new station whose network gives none. Fire-and-forget.
    void resolveMissingAltitudes();

    if (stations.size !== prevCount) {
      log.info(`Station count changed: ${prevCount} → ${stations.size}`);
    }
  } catch (err) {
    log.error('Station re-discovery failed:', (err as Error).message);
    // Keep existing station map on failure
  }
}

// ── Startup ──────────────────────────────────────────

async function start(): Promise<void> {
  log.info('╔══════════════════════════════════════════╗');
  log.info('║   MeteoMapGal Weather Ingestor v1.0.0   ║');
  log.info('╚══════════════════════════════════════════╝');
  log.info(`Poll interval: ${POLL_INTERVAL_MIN}min | Re-discover: ${DISCOVER_INTERVAL_MIN}min`);

  // 1. Initialize database pool
  initPool();
  const dbOk = await pingDb();
  if (!dbOk) {
    log.error('Cannot connect to TimescaleDB — check .env configuration');
    process.exit(1);
  }
  log.ok('Connected to TimescaleDB');

  // Must run before the first cycle so a station that died before this
  // process started is already on the roster and can be flagged.
  await seedBuoyLastSeen();

  // Alert cooldowns live in memory. Store every send and restore them from what was actually
  // sent, or each restart announces again what already went out (sentAlerts.ts).
  setSendRecorder(recordSent);
  const recentSends = await loadRecentSends();
  const restored = seedCooldowns(recentSends);
  // A gale announced more than the episode gap ago can still be blowing: the readings decide.
  const windEpisodesOpen = seedWindEpisodes(recentSends) + await reopenWindEpisodesFromHistory(recentSends);
  seedDailySummary(recentSends);
  log.info(`Alert cooldowns: ${restored} restored, ${windEpisodesOpen} strong-wind episode(s) still open, from ${recentSends.length} sends in the last 24 h`);

  // 2. Initial station discovery + persist coords
  stations = await discoverAllStations();
  discoveryGoodAt = carryOverEmptySources(new Map(), stations, new Map(), Date.now()).lastGoodAt;
  seedSourceClocks(stations);
  if (stations.size === 0) {
    log.warn('No stations found — will retry on next discovery cycle');
  } else {
    // Report what the database accepted, not what we handed it. This line used
    // to print `stations.size` and ignore the return value, so it said "OK 413
    // persisted" while every batch was being rejected and the errors scrolled
    // past one line above.
    const upserted = await batchUpsertStations(stations);
    if (upserted < stations.size) {
      log.warn(`Station coords: ${upserted}/${stations.size} persisted — the rest were rejected, see the errors above`);
    } else {
      log.ok(`${upserted} station coords persisted to DB`);
    }
    // Ground altitude for stations whose network gives none (one download on the first run).
    void resolveMissingAltitudes();
  }

  // 3. First fetch cycle immediately
  await runCycle();

  // 4. Set up recurring timers
  pollTimer = setInterval(() => {
    runCycle().catch((err) => log.error('Poll timer error:', (err as Error).message));
  }, POLL_MS);

  discoverTimer = setInterval(() => {
    rediscover().catch((err) => log.error('Discover timer error:', (err as Error).message));
  }, DISCOVER_MS);

  // Lightning fetcher — its own loop, decoupled from the main weather cycle so a slow station
  // fetch never delays strike persistence. Every 5 min, on fixed slots of the clock, storm or no
  // storm (what MeteoGalicia asked for); the lightning safety check (Telegram) runs right after
  // each poll. The first poll waits for the next slot (0-5 min after the start), never sooner.
  const firstLightningMs = msToNextSlot(Date.now(), LIGHTNING_POLL_MS, LIGHTNING_SLOT_OFFSET_MS);
  log.info(`[Lightning] primer sondeo en ${Math.round(firstLightningMs / 1000)} s (franjas fijas de 5 min)`);
  lightningTimer = setTimeout(lightningLoop, firstLightningMs);

  // Synoptic fetcher — upper-air winds + convection.
  // Bumped 1h → 2h to fit within Open-Meteo free tier daily quota.
  // Real upper-air radiosonde launches happen twice/day (00 UTC + 12 UTC) — 2h
  // refresh from the model is already overkill. Halves the synoptic share of
  // the daily quota with zero operational loss.
  // The first run waits for its turn after the last stored one (startupSchedule.ts):
  // a deploy does not spend the Open-Meteo quota again.
  const SYNOPTIC_INTERVAL_MS = 2 * 60 * 60_000;
  void lastSynopticRunMs().then((last) => {
    const delay = firstRunDelayMs(last, SYNOPTIC_INTERVAL_MS, 90_000, Date.now());
    if (delay > 90_000) log.info(`[Synoptic] sondeo guardado reciente: el primero tras el arranque va en ${Math.round(delay / 60_000)} min`);
    setTimeout(() => {
      runSynopticCycle().catch((err) => log.error('[Synoptic] init err:', (err as Error).message));
      synopticTimer = setInterval(() => {
        runSynopticCycle().catch((err) => log.error('[Synoptic] timer err:', (err as Error).message));
      }, SYNOPTIC_INTERVAL_MS);
    }, delay);
  });

  // FIRMS fetcher — wildfire hotspots persistence.
  // 60min cadence (bumped from 30min after an audit): FIRMS NRT latency is
  // ~1h, so 30min polling re-fetched the same hotspots ~half the time. 60min
  // matches the data's real refresh and halves NASA FIRMS API calls. Fire
  // positions don't move fast enough to need sub-hourly refresh.
  // 150s stagger so it lands after lightning + synoptic to spread network load.
  setTimeout(() => {
    runFirmsCycle().catch((err) => log.error('[FIRMS Fetcher] init err:', (err as Error).message));
  }, 150_000);
  firmsTimer = setInterval(() => {
    runFirmsCycle().catch((err) => log.error('[FIRMS Fetcher] timer err:', (err as Error).message));
  }, 60 * 60_000);

  // EFFIS fetcher — grouped burnt-area EVENTS (the named-fire layer).
  // Complements FIRMS rather than replacing it: FIRMS answers "is something
  // burning right now", EFFIS answers "which fire is it, where, how big".
  //
  // 45min cadence: EFFIS re-delineates its polygons "at each acquisition
  // cycle (up to 14 passes per day)", i.e. one revision every ~100min at best,
  // so polling at roughly half that period sees every update without ever
  // asking twice for the same one. That is ~32 requests/day against a single
  // WFS GetFeature — negligible for the provider and for us.
  //
  // Fire-and-forget: runEffisCycle() is internally fail-soft (it warns and
  // returns on every failure path, including a missing table) so it can never
  // interfere with the polling loop.
  // 480s stagger so it lands after the fire watch's first run.
  setTimeout(() => {
    runEffisCycle().catch((err) => log.warn('[EFFIS] init err: ' + (err as Error).message));
  }, 480_000);
  effisTimer = setInterval(() => {
    runEffisCycle().catch((err) => log.warn('[EFFIS] timer err: ' + (err as Error).message));
  }, 45 * 60_000);

  // ICA fetcher — Xunta air-quality persistence.
  // 60min cadence (bumped from 30min after an audit): Xunta publishes ICA
  // hourly, so the 30min poll produced ~50% duplicate inserts (ON CONFLICT
  // no-ops). 60min matches the actual publication rate with zero data loss.
  // 210s stagger so it lands after FIRMS to spread Xunta API load.
  setTimeout(() => {
    runIcaCycle().catch((err) => log.error('[ICA Fetcher] init err:', (err as Error).message));
  }, 210_000);
  icaTimer = setInterval(() => {
    runIcaCycle().catch((err) => log.error('[ICA Fetcher] timer err:', (err as Error).message));
  }, 60 * 60_000);

  // Convection grid fetcher — spatial CAPE/LI grid persistence.
  // Replaces frontend-direct Open-Meteo multi-point queries (which hit free-tier
  // burst limit). 120min cadence (bumped 90→120min after an audit): each cycle
  // costs ~600 coordinate-equivalent calls (Open-Meteo charges per coord). This
  // is the single biggest Open-Meteo consumer. History: 30min=~28,800/day
  // (quota blown), 90min=~9,600/day (~90% of the 10k daily limit, too tight
  // alongside forecast+synoptic), 120min=~7,200/day (comfortable headroom).
  // Operationally fine: CAPE ramps gradually, 120min refresh is plenty for
  // "where do storms form this afternoon" — it's a predictive overlay, not live.
  // 270s stagger so it lands after ICA to spread Open-Meteo load; and never before its
  // turn after the last stored grid (startupSchedule.ts): seven deploys on 29-sep asked
  // for the 600 points seven times and ran out the daily quota.
  const CONV_GRID_INTERVAL_MS = 120 * 60_000;
  void lastConvectionGridRunMs().then((last) => {
    const delay = firstRunDelayMs(last, CONV_GRID_INTERVAL_MS, 270_000, Date.now());
    if (delay > 270_000) log.info(`[ConvGrid] rejilla guardada reciente: la primera tras el arranque va en ${Math.round(delay / 60_000)} min`);
    setTimeout(() => {
      runConvectionGridCycle().catch((err) => log.error('[ConvGrid] init err:', (err as Error).message));
      convGridTimer = setInterval(() => {
        runConvectionGridCycle().catch((err) => log.error('[ConvGrid] timer err:', (err as Error).message));
      }, CONV_GRID_INTERVAL_MS);
    }, delay);
  });

  // Outcome evaluator — nightly job that evaluates each storm_prediction
  // against real lightning + rain (Open-Meteo grid + station pluviometers).
  // Runs every 6h instead of "true 3 AM cron" — simpler scheduling and the
  // job is idempotent (skips already-evaluated rows) so re-running is free.
  // 360s stagger so it lands after ConvGrid first cycle, ensuring data is in.
  setTimeout(() => {
    runOutcomeEvaluatorCycle().catch((err) => log.error('[Outcomes] init err:', (err as Error).message));
  }, 360_000);
  outcomesTimer = setInterval(() => {
    runOutcomeEvaluatorCycle().catch((err) => log.error('[Outcomes] timer err:', (err as Error).message));
  }, 6 * 60 * 60_000);

  // Fire watch — dry-lightning post-storm vigilance (August fire season).
  // Ground strikes without rain ignite fires that surface 7-18h later (the
  // lightning-to-fire attribution validated 106/106 June hotspots in that
  // window), so 30min cadence warns HOURS before FIRMS sees the hotspot.
  // Fire-and-forget like webcam/dailySummary — NEVER awaited in the poll
  // loop, and runFireWatchCycle() is internally fail-soft (log.warn only).
  // 420s stagger so it lands after the outcome evaluator's first run.
  setTimeout(() => {
    runFireWatchCycle().catch((err) => log.warn('[FireWatch] init err: ' + (err as Error).message));
  }, 420_000);
  fireWatchTimer = setInterval(() => {
    runFireWatchCycle().catch((err) => log.warn('[FireWatch] timer err: ' + (err as Error).message));
  }, 30 * 60_000);

  // Station calibration — how much of the free stream each land station sees,
  // measured against the combined reference over 90 days. The timer only asks
  // whether a run is due: the run itself happens once a night in the small
  // hours (shouldRunCalibration), not wherever the last restart left the clock
  // — every midday deploy used to fire the ninety-day read at midday.
  // Fire-and-forget and internally fail-soft, like the others: it is a
  // refinement computed FROM the history, and the loop that gathers that
  // history must never wait on it.
  // 600s stagger so the first check lands after everything else has settled.
  setTimeout(() => {
    runCalibrationCycle().catch((err) => log.warn('[Calibration] init err: ' + (err as Error).message));
  }, 600_000);
  calibrationTimer = setInterval(() => {
    runCalibrationCycle().catch((err) => log.warn('[Calibration] timer err: ' + (err as Error).message));
  }, CALIBRATION_CHECK_INTERVAL_MS);

  // Station health (stationHealthJob.ts): at 01-03 h the detectors judge the previous day's sensors.
  // A thermometer or hygrometer that keeps failing stops counting (stationHealthOut.ts); the other
  // variables are only written down. The hourly timer only asks whether it is the hour; fail-soft.
  void loadStationHealth();
  stationHealthTimer = setInterval(() => { void runStationHealthCycle(); }, HEALTH_CHECK_INTERVAL_MS);

  // Day-before forecast at the ML buoys and every spot (nwpPreviousFetcher.ts): every 6 h, ~76
  // coordinate-calls a day. 200s stagger, after synoptic and FIRMS, before ConvGrid, to spread the calls.
  setTimeout(() => {
    runNwpPreviousCycle().catch((err) => log.warn('[NWP] init err: ' + (err as Error).message));
  }, 200_000);
  nwpPreviousTimer = setInterval(() => {
    runNwpPreviousCycle().catch((err) => log.warn('[NWP] timer err: ' + (err as Error).message));
  }, NWP_PREVIOUS_INTERVAL_MS);

  // MeteoGalicia's WRF at the buoys and spots (wrfPointArchive.ts): the API keeps no past runs, so it is
  // stored as issued. Checked hourly; the table says whether 12 h have passed. 260s stagger, after NWP.
  setTimeout(() => { void runWrfPointArchive(); }, 260_000);
  wrfPointTimer = setInterval(() => { void runWrfPointArchive(); }, WRF_POINT_CHECK_MS);

  // Rain of the BETA weather points against the WRF (pointRainWatch.ts): a dated test, stops by itself.
  setTimeout(() => { void runPointRainWatch(); }, 300_000);
  pointRainTimer = setInterval(() => { void runPointRainWatch(); }, POINT_WATCH_EVERY_MS);

  // Airport reports (metarArchive.ts): the measured fog label. The first pass fills the ~3 days the
  // API still holds; then every 30 min. 280s stagger, after the WRF points.
  setTimeout(() => { void runMetarArchive(); }, 280_000);
  metarTimer = setInterval(() => { void runMetarArchive(); }, METAR_ARCHIVE_INTERVAL_MS);

  // MeteoGalicia's official warnings with their start and end (mgWarningsArchive.ts): the feed only
  // says what is in force now. One request every 30 min. 290s stagger, after METAR.
  setTimeout(() => { void runMgWarningsArchive(); }, 290_000);
  mgWarningsTimer = setInterval(() => { void runMgWarningsArchive(); }, MG_WARNINGS_EVERY_MS);

  // Nearshore wave forecast of Puertos del Estado, one set per model run (poemWaveForecast.ts).
  setTimeout(() => { void runPoemWaveForecast(); }, 410_000);
  poemWaveTimer = setInterval(() => { void runPoemWaveForecast(); }, POEM_WAVE_EVERY_MS);

  // The wave the map shows at each surf beach next to the open-sea buoy, once an hour (surfWaveLog.ts).
  setTimeout(() => { void runSurfWaveLog(); }, 440_000);
  surfWaveLogTimer = setInterval(() => { void runSurfWaveLog(); }, SURF_WAVE_LOG_EVERY_MS);

  // What MeteoGalicia's beach forecast says at the beaches our spots name, every four hours (mgBeachLog.ts).
  setTimeout(() => { void runMgBeachLog(); }, 500_000);
  mgBeachLogTimer = setInterval(() => { void runMgBeachLog(); }, MG_BEACH_LOG_EVERY_MS);

  // INTECMAR's own record of the platforms and the CTD casts (intecmarArchive.ts): checked hourly,
  // runs once per UTC day after 01:00 and asks only what the table still lacks. 300s stagger, after METAR.
  setTimeout(() => { void runIntecmarArchive(); }, 300_000);
  intecmarTimer = setInterval(() => { void runIntecmarArchive(); }, INTECMAR_CHECK_MS);

  // The platforms' hourly record since 2007 (intecmarHistory.ts): after 02:00 UTC, at most a thousand
  // requests a night, state in intecmar_history_months. Fire-and-forget: a night takes up to about an hour.
  setTimeout(() => { void runIntecmarHistory(); }, 330_000);
  intecmarHistoryTimer = setInterval(() => { void runIntecmarHistory(); }, INTECMAR_CHECK_MS);

  // MeteoGalicia's hourly record of every station (mgHourlyArchive.ts): checked hourly, one request a
  // night after 03:00 UTC. What a frozen 10-min feed did not show is still there. 360s stagger.
  setTimeout(() => { void runMgHourlyArchive(); }, 360_000);
  mgHourlyTimer = setInterval(() => { void runMgHourlyArchive(); }, INTECMAR_CHECK_MS);

  // The platforms in real time from INTECMAR itself (intecmarLive.ts), every INTECMAR_LIVE_MS (30 min by
  // default, agreed with INTECMAR; INTECMAR_LIVE=0 switches it off). Fire-and-forget: the buoy step of each poll merges the
  // newest rows it kept. 45s stagger so the first rows are there for the second poll.
  setTimeout(() => { void runIntecmarLive(obsCosteiroLastTimes()); }, 45_000);
  intecmarLiveTimer = setInterval(() => { void runIntecmarLive(obsCosteiroLastTimes()); }, intecmarLiveIntervalMs());

  log.ok(`Ingestor running — next poll in ${POLL_INTERVAL_MIN}min`);
}

// ── Graceful shutdown ────────────────────────────────

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  log.info(`${signal} received — shutting down gracefully...`);

  // Clear timers
  if (pollTimer) clearInterval(pollTimer);
  if (discoverTimer) clearInterval(discoverTimer);
  lightningStopped = true;
  if (lightningTimer) clearTimeout(lightningTimer);
  if (synopticTimer) clearInterval(synopticTimer);
  if (firmsTimer) clearInterval(firmsTimer);
  if (effisTimer) clearInterval(effisTimer);
  if (icaTimer) clearInterval(icaTimer);
  if (convGridTimer) clearInterval(convGridTimer);
  if (outcomesTimer) clearInterval(outcomesTimer);
  if (fireWatchTimer) clearInterval(fireWatchTimer);
  if (calibrationTimer) clearInterval(calibrationTimer);
  if (stationHealthTimer) clearInterval(stationHealthTimer);
  if (nwpPreviousTimer) clearInterval(nwpPreviousTimer);
  if (wrfPointTimer) clearInterval(wrfPointTimer);
  if (pointRainTimer) clearInterval(pointRainTimer);
  if (metarTimer) clearInterval(metarTimer);
  if (mgWarningsTimer) clearInterval(mgWarningsTimer);
  if (poemWaveTimer) clearInterval(poemWaveTimer);
  if (surfWaveLogTimer) clearInterval(surfWaveLogTimer);
  if (mgBeachLogTimer) clearInterval(mgBeachLogTimer);
  if (intecmarTimer) clearInterval(intecmarTimer);
  if (intecmarHistoryTimer) clearInterval(intecmarHistoryTimer);
  if (mgHourlyTimer) clearInterval(mgHourlyTimer);
  if (intecmarLiveTimer) clearInterval(intecmarLiveTimer);

  // Close database pool
  await closePool();
  log.ok('Database pool closed');

  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Catch unhandled errors
process.on('unhandledRejection', (reason) => {
  log.error('Unhandled rejection:', String(reason));
});

// ── Go! ──────────────────────────────────────────────

start().catch((err) => {
  log.error('Fatal startup error:', (err as Error).message);
  process.exit(1);
});
