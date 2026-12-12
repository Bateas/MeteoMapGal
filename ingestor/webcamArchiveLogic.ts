/**
 * When the vision model has light to look, and which camera images the server keeps (pure, testable).
 *
 * Light: the model used to run from 08 to 22 h by the clock. In December 08 h is still dark and in June the
 * morning fog is gone by then, so it now follows the sun: from civil twilight (sun 3 degrees below the
 * horizon) on, the same rule all year.
 *
 * Archive (12-dic: keep a camera's images when they are needed, when a precursor is active): the
 * cameras marked `archive` in config/webcams.ts keep one image every 10 min, in daylight, while the stations
 * around them leave room for fog or during a terral morning in the ría. A few images a day of about 30 KB;
 * kept 30 days on the server, then deleted.
 */
import { solarElevationDeg } from '../src/services/solarUtils.js';
import { riaSunriseMs } from '../src/services/bocanaDetector.js';

export const VISION_MIN_SUN_DEG = -3;
export const ARCHIVE_EVERY_MS = 10 * 60_000;
export const ARCHIVE_KEEP_DAYS = 30;
const RIA_LAT = 42.24;
const RIA_LON = -8.72;

/** The sun is high enough for a camera to show the sky and the water. */
export function lightForVision(at: number, lat = RIA_LAT, lon = RIA_LON): boolean {
  return solarElevationDeg(at, lat, lon) >= VISION_MIN_SUN_DEG;
}

/** The terral hours worth an image: from half an hour before sunrise to three hours after it. */
export function terralMorning(at: number): boolean {
  const sunrise = riaSunriseMs(at);
  return at >= sunrise - 30 * 60_000 && at <= sunrise + 3 * 3_600_000;
}

export function archiveDue(o: { archive?: boolean; at: number; lastAt?: number; fogLook: boolean }): boolean {
  if (!o.archive || !lightForVision(o.at)) return false;
  if (o.lastAt != null && o.at - o.lastAt < ARCHIVE_EVERY_MS - 30_000) return false;
  return o.fogLook || terralMorning(o.at);
}

/** Folder (local day) and file name (local time) in Madrid: the day a person would look for. */
export function archivePath(at: number, cameraId: string): { day: string; file: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, file: `${p.hour}${p.minute}_${cameraId}.jpg` };
}

/** Day folders older than `keep` days before `today` (YYYY-MM-DD). Anything else in the folder is left alone. */
export function expiredDays(names: string[], today: string, keep = ARCHIVE_KEEP_DAYS): string[] {
  const limit = Date.parse(`${today}T00:00:00Z`) - keep * 86_400_000;
  return names.filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n) && Date.parse(`${n}T00:00:00Z`) < limit);
}
