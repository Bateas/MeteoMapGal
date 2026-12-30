/**
 * The sensors that are out, applied to what the server reads.
 *
 * The nightly job (stationHealthJob.ts) stores the failures; the rule (stationHealth.ts) says which
 * variables of which stations are out. Here the rows lose those values before anyone uses them: the
 * analyzer, the fog check of the cameras and the API that feeds the map. The table is never
 * touched, and neither is what asks for the past of a station (History, exports).
 *
 * Fail-open: with no answer from the table the last known list stays, and with none, everything
 * counts, as before 30-dec.
 */
import { getPool } from './db.js';
import { log } from './logger.js';
import { memoAsync } from './requestGuards.js';
import { judgeHealth, outKeys, healthKey, strikeActs, HEALTH_WINDOW_DAYS, type HealthStrike, type HealthVariable } from '../src/services/stationHealth.js';

/** The list changes once a night. */
const KEEP_MS = 10 * 60_000;

/** Local day (Galicia) of an instant, YYYY-MM-DD. */
export function madridDay(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(ms));
}

/** The failures of the window, of every rule. */
export async function readStrikes(): Promise<HealthStrike[]> {
  const r = await getPool().query<{ d: string; station_id: string; variable: string; rule: string }>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS d, station_id, variable, rule
       FROM station_health_strikes WHERE day >= CURRENT_DATE - $1::int`,
    [HEALTH_WINDOW_DAYS + 2],
  );
  return r.rows.map((x) => ({ day: x.d, stationId: x.station_id, variable: x.variable as HealthVariable, rule: x.rule }));
}

/** The keys that are out as of `today`, counting only the failures that act. */
export function outNow(strikes: readonly HealthStrike[], today: string): Set<string> {
  return outKeys(judgeHealth(strikes.filter(strikeActs), today));
}

let known: ReadonlySet<string> = new Set();

/** The station-variables that do not count now. Never throws. */
export const outSensors: () => Promise<ReadonlySet<string>> = memoAsync(KEEP_MS, async () => {
  try {
    known = outNow(await readStrikes(), madridDay(Date.now()));
  } catch (err) {
    log.warn(`[Salud] no se pudo leer que sensores no cuentan, sigue la lista anterior (${known.size}): ${(err as Error).message}`);
  }
  return known;
});

interface WeatherRow {
  station_id: string;
  temperature?: unknown;
  humidity?: unknown;
  dew_point?: unknown;
}

/** The rows without the values of the sensors that are out; a row with nothing to drop is the same
 *  object. The dew point comes from the temperature and the humidity, so it goes with either. */
export function dropOutSensors<T extends WeatherRow>(rows: T[], out: ReadonlySet<string>): T[] {
  if (out.size === 0) return rows;
  return rows.map((row) => {
    const noTemp = out.has(healthKey(row.station_id, 'temperature'));
    const noHum = out.has(healthKey(row.station_id, 'humidity'));
    if (!noTemp && !noHum) return row;
    const copy: WeatherRow = { ...row };
    if (noTemp && 'temperature' in copy) copy.temperature = null;
    if (noHum && 'humidity' in copy) copy.humidity = null;
    if ('dew_point' in copy) copy.dew_point = null;
    return copy as T;
  });
}
