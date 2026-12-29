/** Snow in the mountains from our own API (/api/v1/snow): on the ground now and in the next 48 h. */
import type { SnowPoint, SnowState } from '../services/snowField';

const URL_PATH = '/api/v1/snow';
const TIMEOUT_MS = 8_000;

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parsePoint(v: unknown): SnowPoint | null {
  const p = v as Partial<SnowPoint> | null;
  if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' || !num(p.lat) || !num(p.lon) || !num(p.altM) || !Array.isArray(p.hours)) return null;
  const hours = p.hours.filter((h) => Array.isArray(h) && num(h[0]) && num(h[1]) && h[1] >= 0);
  const series = Array.isArray(p.series) ? p.series.filter((s) => Array.isArray(s) && typeof s[0] === 'string' && num(s[1]) && num(s[2])) : undefined;
  return {
    id: p.id, name: p.name.trim(), lat: p.lat, lon: p.lon, altM: p.altM, hours,
    ...(p.ground === true ? { ground: true } : {}), ...(num(p.grassC) ? { grassC: p.grassC } : {}), ...(num(p.mm) ? { mm: p.mm } : {}),
    ...(series?.length ? { series } : {}),
  };
}

/** The answer, or null when it is not one. A malformed point is skipped, never guessed. */
export function parseSnow(data: unknown): SnowState | null {
  const d = data as Partial<SnowState> | null;
  if (!d || !Array.isArray(d.real) || !Array.isArray(d.possible)) return null;
  const points = (list: readonly unknown[]) => list.map(parsePoint).filter((p): p is SnowPoint => p != null);
  return { at: typeof d.at === 'string' ? d.at : '', real: points(d.real), possible: points(d.possible) };
}

export async function fetchSnow(): Promise<SnowState | null> {
  try {
    const res = await fetch(URL_PATH, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    return res.ok ? parseSnow(await res.json()) : null;
  } catch {
    return null;
  }
}
