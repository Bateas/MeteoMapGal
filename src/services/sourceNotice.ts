/**
 * When a data source is worth a notice on screen.
 *
 * The notice is for a change: a source that gave readings while the app was open and then stopped. A source
 * that was already silent when the app opened is no news and nothing the reader can act on; every visitor
 * got «error de conexión» for a source that had been silent for six weeks. The sources indicator and the
 * banner of the main sources still say which ones are down.
 */
import type { NormalizedReading } from '../types/station';
import type { SourceStatus, WeatherSource } from '../store/weatherStore';

/** The source answers now: it gave readings, and has not failed since. */
export function sourceAnswers(status: SourceStatus | undefined): boolean {
  return !!status?.lastSuccess && (!status.lastError || status.lastSuccess > status.lastError);
}

/** The source gave readings in this visit and then failed. Never true for one that has not answered yet. */
export function sourceWentQuiet(status: SourceStatus | undefined): boolean {
  return !!status?.lastSuccess && !!status.lastError && !(status.lastSuccess > status.lastError);
}

/**
 * How old the data of a network has to be before it counts as missing, in minutes. AEMET and IPMA give one
 * reading an hour, and it reaches us up to 90 min late; the others, one every few minutes.
 */
export const SILENT_AFTER_MIN: Record<WeatherSource, number> = {
  aemet: 150,
  ipma: 150,
  meteogalicia: 45,
  meteoclimatic: 60,
  netatmo: 60,
  wunderground: 60,
  skyx: 60,
};

/** A failed request right after a good answer is a hiccup, not a network down. */
const HICCUP_MS = 10 * 60_000;

/**
 * How recent the data of a network is: the time that at least a quarter of its stations have reached. Not
 * the newest reading: on 1-jan-2027, with MeteoGalicia down, one or two of its 150 stations kept reporting,
 * and a station with a wrong clock would do the same. Null when there is no reading.
 */
export function dataTimeOf(readings: readonly NormalizedReading[]): Date | null {
  if (readings.length === 0) return null;
  const times = readings.map((r) => r.timestamp.getTime()).sort((a, b) => b - a);
  return new Date(times[Math.ceil(times.length / 4) - 1]);
}

/**
 * The network gives no current data. Our own server answering says nothing about the network behind it: on
 * 1-jan-2027 it answered every request for AEMET, with no station in it, for a day and a half, and the app
 * counted AEMET as working. What counts is how old its data is.
 */
export function sourceSilent(source: WeatherSource, status: SourceStatus | undefined, now: number): boolean {
  if (!status) return false; // not asked yet
  const { lastSuccess, lastError, dataTime } = status;
  if (lastError && (!lastSuccess || lastError > lastSuccess)) {
    return !lastSuccess || now - lastSuccess.getTime() >= HICCUP_MS;
  }
  if (!lastSuccess || dataTime === undefined) return false; // cannot tell
  return dataTime === null || now - dataTime.getTime() > SILENT_AFTER_MIN[source] * 60_000;
}
