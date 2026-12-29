/**
 * MeteoGalicia's beach forecast (`jsonPredPraia.action`), as the cards use it. Pure: the server parses
 * the provider's answer with this and the page reads the result.
 *
 * A forecast for the beach itself, written by their forecasters' system: water temperature, the
 * sea's agitation in three steps, the UV maximum and when it was last updated today (null until the
 * first update of the day, usually around noon).
 */
import { parseMadridWallTime } from './localTime';

export type BeachSlot = 'morning' | 'afternoon' | 'night';
export type BeachSlots = Record<BeachSlot, number | null>;

export interface BeachForecastDay {
  /** Local day, YYYY-MM-DD */
  date: string;
  /** Sea agitation: 1 weak, 2 moderate, 3 strong */
  sea: BeachSlots;
  /** Probability of rain, % */
  rainPct: BeachSlots;
  waterC: number | null;
  tMinC: number | null;
  tMaxC: number | null;
  uvMax: number | null;
}

export interface BeachForecast {
  id: number;
  name: string;
  /** When today's forecast was updated (UTC ms), or null while today's has not been yet. */
  updatedAt: number | null;
  days: BeachForecastDay[];
}

/** The provider's "not available". */
const MISSING = -9999;

function num(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n !== MISSING ? n : null;
}

function slots(v: unknown): BeachSlots {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  return { morning: num(o.manha), afternoon: num(o.tarde), night: num(o.noite) };
}

/** The provider's answer to our shape, or null when it carries no forecast (unknown beach, bad body). */
export function parseBeachForecast(body: unknown): BeachForecast | null {
  const p = (body as { predPraia?: Record<string, unknown> } | null)?.predPraia;
  if (!p || typeof p !== 'object') return null;
  const id = num(p.idPraia);
  const list = Array.isArray(p.listaPredDiaPraia) ? p.listaPredDiaPraia : [];
  if (id == null || list.length === 0) return null;
  const days: BeachForecastDay[] = [];
  for (const raw of list as Record<string, unknown>[]) {
    const date = typeof raw?.dataPredicion === 'string' ? raw.dataPredicion.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    days.push({
      date,
      sea: slots(raw.mar),
      rainPct: slots(raw.pchoiva),
      waterC: num(raw.tAuga),
      tMinC: num(raw.tMin),
      tMaxC: num(raw.tMax),
      uvMax: num(raw.uvMax),
    });
  }
  if (days.length === 0) return null;
  const updated = typeof p.dataActualizacion === 'string' ? parseMadridWallTime(p.dataActualizacion.slice(0, 19)) : NaN;
  return {
    id,
    name: typeof p.nomePraia === 'string' ? p.nomePraia.slice(0, 80) : '',
    updatedAt: Number.isFinite(updated) ? updated : null,
    days,
  };
}

/** Their three steps of sea agitation, in the card's words. */
export function seaLabel(level: number | null): string | null {
  if (level === 1) return 'mar débil';
  if (level === 2) return 'mar moderada';
  if (level === 3) return 'mar fuerte';
  return null;
}

/** The part of the day their forecast splits in three, for a Madrid hour. */
export function beachSlotAt(madridHourNow: number): BeachSlot {
  if (madridHourNow >= 6 && madridHourNow < 14) return 'morning';
  if (madridHourNow >= 14 && madridHourNow < 21) return 'afternoon';
  return 'night';
}

/** UV is only said from «alto» up: below it changes nothing for anyone. */
export const BEACH_UV_SAY_FROM = 6;

/** The local (Madrid) day of an instant, YYYY-MM-DD: the key of a forecast day. */
export function madridDay(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

export interface BeachLine {
  /** «agua 14 °C · mar débil» */
  today: string;
  /** «Mañana, mar fuerte»: only when tomorrow's sea is stronger than what today's line says. */
  tomorrow: string | null;
}

function strongestSea(d: BeachForecastDay): number | null {
  const v = [d.sea.morning, d.sea.afternoon, d.sea.night].filter((x): x is number => x != null);
  return v.length ? Math.max(...v) : null;
}

/**
 * What the card says of a beach forecast at an instant, or null when it has nothing for today.
 * Today's sea is the one of the part of the day we are in.
 */
export function beachLine(f: BeachForecast, nowMs: number, madridHourNow: number): BeachLine | null {
  const today = f.days.find((d) => d.date === madridDay(nowMs));
  if (!today) return null;
  const seaNow = today.sea[beachSlotAt(madridHourNow)];
  const parts: string[] = [];
  if (today.waterC != null) parts.push(`agua ${Math.round(today.waterC)} °C`);
  const sea = seaLabel(seaNow);
  if (sea) parts.push(sea);
  if (today.uvMax != null && today.uvMax >= BEACH_UV_SAY_FROM) parts.push(`UV máximo ${Math.round(today.uvMax)}`);
  if (parts.length === 0) return null;
  const next = f.days.find((d) => d.date === madridDay(nowMs + 24 * 3_600_000));
  const nextSea = next ? strongestSea(next) : null;
  const tomorrow = nextSea != null && seaNow != null && nextSea > seaNow ? `Mañana, ${seaLabel(nextSea)}` : null;
  return { today: parts.join(' · '), tomorrow };
}
