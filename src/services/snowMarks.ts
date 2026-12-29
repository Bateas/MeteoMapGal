/**
 * What the map says of each mountain range with snow, and how it says when.
 */
import { snowAt, snowDepthWords, snowMmAt, type SnowKind, type SnowPoint, type SnowState } from './snowField';

export interface SnowMark {
  point: SnowPoint;
  kind: SnowKind;
  mm: number;
  words: string | null;
  /** First hour of snow of a forecast: without it the dots read as snow that is there now (29-dec). */
  from?: string;
}

/** One mark per range: two passes 7 km apart say the same thing twice. Snow on the ground goes first. */
export function snowMarks(state: SnowState, gapKm: number): SnowMark[] {
  const real = state.real.filter((p) => p.ground).map((p): SnowMark => {
    const mm = p.mm ?? snowAt(p.lat, p.lon, p.altM, state.real);
    return { point: p, kind: 'real', mm, words: snowDepthWords(mm) };
  });
  const possible = state.possible
    .map((p): SnowMark => { const mm = snowMmAt(p, p.altM); return { point: p, kind: 'possible', mm, words: snowDepthWords(mm), from: firstSnowHour(p) }; })
    .filter((m) => m.words != null);
  const out: SnowMark[] = [];
  for (const m of [...real.sort((a, b) => b.mm - a.mm), ...possible.sort((a, b) => b.mm - a.mm)]) {
    if (out.every((o) => Math.hypot((o.point.lon - m.point.lon) * 82, (o.point.lat - m.point.lat) * 111) > gapKm)) out.push(m);
  }
  return out;
}

/** A piece of a date in the time of Galicia. */
export const part = (iso: string, o: Intl.DateTimeFormatOptions) => new Date(iso).toLocaleString('es-ES', { timeZone: 'Europe/Madrid', ...o });
export const hourOf = (iso: string) => Number(part(iso, { hour: 'numeric', hourCycle: 'h23' }));
const dayOf = (iso: string) => `${part(iso, { weekday: 'long' })} ${part(iso, { day: 'numeric' })}`;
const atHour = (iso: string) => `${hourOf(iso) === 1 ? 'a la' : 'a las'} ${hourOf(iso)} h`;

/** From the first to the last hour of snow, in words. */
export function snowSpan(from: string, to: string): string {
  return dayOf(from) === dayOf(to)
    ? `el ${dayOf(from)}, de ${hourOf(from)} a ${hourOf(to)} h`
    : `del ${dayOf(from)} ${atHour(from)} al ${dayOf(to)} ${atHour(to)}`;
}

function firstSnowHour(p: SnowPoint): string | undefined {
  return p.series?.find(([, level, mm]) => mm >= 0.1 && level <= p.altM)?.[0];
}

const DAY_MS = 86_400_000;
const dateOf = (ms: number) => part(new Date(ms).toISOString(), { year: 'numeric', month: '2-digit', day: '2-digit' });

/** The day it starts, as people say it: «hoy», «mañana» or the weekday. */
export function snowDay(from: string, nowMs: number): string {
  const at = Date.parse(from);
  if (at <= nowMs || dateOf(at) === dateOf(nowMs)) return 'hoy';
  return dateOf(at) === dateOf(nowMs + DAY_MS) ? 'mañana' : part(from, { weekday: 'long' });
}

/** What the mark says at each distance: far, closer and close. */
export function snowLabel(m: SnowMark, near: number, nowMs: number): string {
  const day = m.from ? snowDay(m.from, nowMs) : null;
  if (near === 0) return day ?? '';
  const when = day && near === 2 && Date.parse(m.from!) > nowMs ? `${day} ${hourOf(m.from!)} h` : day;
  return [near === 2 ? m.point.name : null, when, m.words ?? (m.kind === 'real' ? 'nieve' : null)].filter(Boolean).join(' · ');
}
