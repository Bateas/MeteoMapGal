/**
 * Which official MeteoGalicia warnings go to the phone, to whom and with what words (pure).
 *
 * Only orange and red, only a warning the archive has just seen for the first time, and only to
 * whoever follows a spot the warning reaches: the sector's zones (SECTOR_ZONES, the map's band)
 * and then the spot's own zone (warningReach, the spot's forecast). The text says what MeteoGalicia
 * says (kind, zone, hours) and nothing else: no advice, people decide.
 *
 * A warning that is extended or raised comes back as a new row of the archive. Raised (orange to
 * red) is news and goes out; extended is the same warning and does not ring again.
 */
import { SECTOR_ZONES } from '../src/api/mgWarningsClient.js';
import { zoneReaches } from '../src/services/warningReach.js';
import { warningTypeEs } from '../src/services/dayNotices.js';
import type { WarningRow } from './mgWarningsArchiveLogic.js';

export interface PushSpot { id: string; name: string; lat: number; lon: number; sector: 'embalse' | 'rias' }

export interface OfficialItem {
  /** Type and zone: the same warning across extensions and raises. */
  key: string;
  type: string;
  zone: string;
  level: 2 | 3;
  startMs: number;
  endMs: number;
  /** The spots it reaches, in the order of the spot list. */
  spotIds: string[];
}

/** The orange and red rows not yet over, with the spots each reaches; rows that reach none go. */
export function officialItems(rows: WarningRow[], spots: PushSpot[], nowMs: number): OfficialItem[] {
  const out: OfficialItem[] = [];
  for (const r of rows) {
    if (r.level < 2 || r.end.getTime() <= nowMs) continue;
    const zone = r.zone.trim().toLowerCase();
    const spotIds = spots
      .filter((s) => SECTOR_ZONES[s.sector].has(zone) && zoneReaches(r.zone, { lat: s.lat, lon: s.lon }))
      .map((s) => s.id);
    if (spotIds.length === 0) continue;
    out.push({
      key: `${r.typeId}|${r.zoneId}`, type: r.type, zone: r.zone.trim(), level: r.level as 2 | 3,
      startMs: r.start.getTime(), endMs: r.end.getTime(), spotIds,
    });
  }
  return out;
}

/** Two rows of the same type and zone with less than this between them are one warning. */
export const OFFICIAL_EPISODE_GAP_MS = 6 * 3_600_000;

export interface OfficialSent { level: number; endMs: number }
/** Keyed `${endpoint}|${item.key}`. */
export type OfficialSendState = Map<string, OfficialSent>;

/** News for this browser: never told, raised, or a new warning after a gap. */
export function isOfficialNews(state: OfficialSendState, endpoint: string, item: OfficialItem): boolean {
  const prev = state.get(`${endpoint}|${item.key}`);
  if (!prev) return true;
  if (item.level > prev.level) return true;
  return item.startMs > prev.endMs + OFFICIAL_EPISODE_GAP_MS;
}

export function markOfficialSent(state: OfficialSendState, endpoint: string, items: OfficialItem[]): void {
  for (const item of items) {
    const k = `${endpoint}|${item.key}`;
    const prev = state.get(k);
    state.set(k, prev && item.startMs <= prev.endMs + OFFICIAL_EPISODE_GAP_MS
      ? { level: Math.max(prev.level, item.level), endMs: Math.max(prev.endMs, item.endMs) }
      : { level: item.level, endMs: item.endMs });
  }
}

const LEVEL_ES: Record<2 | 3, string> = { 2: 'naranja', 3: 'rojo' };

/** The kinds of the archive (10-nov to 20-dic) the map's table leaves in Galician; the rest from it. */
const KIND_ES: Record<string, string> = {
  'refacho máximo de vento': 'rachas de viento',
  'precipitación 12 horas': 'lluvia en 12 horas',
  'precipitación 1 hora': 'lluvia en 1 hora',
};
export const officialKind = (type: string): string => KIND_ES[type.trim().toLowerCase()] ?? warningTypeEs(type);

const madrid = (ms: number) => {
  const parts = new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { day: get('day'), time: `${get('hour')}:${get('minute')}` };
};

/** «del 19 a las 06:00 al 20 a las 18:00», «el 19 de 06:00 a 18:00», or «hasta el 20 a las 18:00». */
export function officialSpan(startMs: number, endMs: number, nowMs: number): string {
  const a = madrid(startMs), b = madrid(endMs);
  if (startMs <= nowMs) return `hasta el ${b.day} a las ${b.time}`;
  if (a.day === b.day) return `el ${a.day} de ${a.time} a ${b.time}`;
  return `del ${a.day} a las ${a.time} al ${b.day} a las ${b.time}`;
}

/** Most severe first, then the soonest. */
export const officialOrder = (a: OfficialItem, b: OfficialItem): number => b.level - a.level || a.startMs - b.startMs;

/** Lock-screen text: what MeteoGalicia says, nothing added. Two warnings at most. */
export function buildOfficialPushPayload(
  spot: Pick<PushSpot, 'id' | 'name' | 'sector'>,
  items: OfficialItem[],
  nowMs: number,
): { title: string; body: string; url: string; tag: string } {
  const [top, next] = [...items].sort(officialOrder);
  let body = `MeteoGalicia: ${officialKind(top.type)} en ${top.zone}, ${officialSpan(top.startMs, top.endMs, nowMs)}.`;
  if (next) body += ` También ${officialKind(next.type)} (${LEVEL_ES[next.level]}).`;
  return {
    title: `Aviso ${LEVEL_ES[top.level]} - ${spot.name}`,
    body,
    url: `/?sector=${spot.sector}&spot=${spot.id}`,
    tag: `official-${top.key}`,
  };
}
