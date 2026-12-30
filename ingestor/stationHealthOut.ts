/**
 * The sensors that do not count today, applied to what the server reads.
 *
 * The nightly job (stationHealthJob.ts) writes how far each sensor can be trusted, day by day
 * (sensorConfidence.ts, table sensor_confidence). Here the rows lose the values of the sensors at
 * low confidence before anyone uses them: the analyzer, the rain, the fog check of the cameras and
 * the API that feeds the map. The readings themselves are never touched, and neither is what asks
 * for the past of a station (History, exports).
 *
 * Fail-open: with no answer from the table the last known list stays, and with none, everything
 * counts. A night without the job leaves the last list too: the newest day written is the one used.
 */
import { getPool } from './db.js';
import { log } from './logger.js';
import { memoAsync } from './requestGuards.js';
import { healthKey, type HealthVariable } from '../src/services/stationHealth.js';

/** The list changes once a night. */
const KEEP_MS = 10 * 60_000;

/** Local day (Galicia) of an instant, YYYY-MM-DD. */
export function madridDay(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(ms));
}

let known: ReadonlySet<string> = new Set();

/** The station-variables that do not count now (healthKey). Never throws. */
export const outSensors: () => Promise<ReadonlySet<string>> = memoAsync(KEEP_MS, async () => {
  try {
    const r = await getPool().query<{ station_id: string; variable: string }>(
      `SELECT station_id, variable FROM sensor_confidence
        WHERE level = 1 AND day = (SELECT max(day) FROM sensor_confidence)`,
    );
    known = new Set(r.rows.map((x) => healthKey(x.station_id, x.variable as HealthVariable)));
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
  precip?: unknown;
}

/** The rows without the values of the sensors that are out; a row with nothing to drop is the same
 *  object. The dew point comes from the temperature and the humidity, so it goes with either. */
export function dropOutSensors<T extends WeatherRow>(rows: T[], out: ReadonlySet<string>): T[] {
  if (out.size === 0) return rows;
  return rows.map((row) => {
    const noTemp = out.has(healthKey(row.station_id, 'temperature'));
    const noHum = out.has(healthKey(row.station_id, 'humidity'));
    const noRain = out.has(healthKey(row.station_id, 'precipitation'));
    if (!noTemp && !noHum && !noRain) return row;
    const copy: WeatherRow = { ...row };
    if (noTemp && 'temperature' in copy) copy.temperature = null;
    if (noHum && 'humidity' in copy) copy.humidity = null;
    if ((noTemp || noHum) && 'dew_point' in copy) copy.dew_point = null;
    if (noRain && 'precip' in copy) copy.precip = null;
    return copy as T;
  });
}

/** What a sensor that is out was reading, by variable. Only for the card of the station. */
export type Doubtful = Partial<Record<HealthVariable, number>>;

/** The same rows, and in the ones that lost something, what it was: the card shows it as doubtful. */
export function dropAndTellOutSensors<T extends WeatherRow>(rows: T[], out: ReadonlySet<string>): (T & { doubtful?: Doubtful })[] {
  return dropOutSensors(rows, out).map((row, i) => {
    const was = rows[i];
    if (row === was) return row;
    const doubtful: Doubtful = {};
    if (row.temperature == null && typeof was.temperature === 'number') doubtful.temperature = was.temperature;
    if (row.humidity == null && typeof was.humidity === 'number') doubtful.humidity = was.humidity;
    if (row.precip == null && typeof was.precip === 'number') doubtful.precipitation = was.precip;
    return Object.keys(doubtful).length > 0 ? { ...row, doubtful } : row;
  });
}
