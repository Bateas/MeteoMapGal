/**
 * Snow in the mountains, from the stations: how low it came down in each hour, and where it is still on the
 * ground. Pure part of snowState.ts.
 *
 * What the numbers rest on (nov and dec 2026): the wet-bulb temperature of the stations where something
 * falls is close to a straight line with height, and the snow comes down to about where it crosses 1 °C;
 * 14 days fitted, with a spread of some 120 m. That 1 °C is a convention still to be checked with cameras.
 */
import { snowAt, type SnowPoint } from '../src/services/snowField.js';

const WET_MM = 0.2;
const MIN_WET_STATIONS = 8;
const MIN_SPAN_M = 700;
const MIN_R2 = 0.5;
const SNOW_WET_BULB_C = 1;
/** Usual change of the wet-bulb temperature with height while it rains, °C per m. */
const LAPSE = 0.0063;

/** Wet-bulb temperature (Stull 2011), °C. */
export function wetBulb(t: number, rh: number): number {
  const h = Math.min(100, Math.max(5, rh));
  return t * Math.atan(0.151977 * Math.sqrt(h + 8.313659)) + Math.atan(t + h) - Math.atan(h - 1.676331)
    + 0.00391838 * h ** 1.5 * Math.atan(0.023101 * h) - 4.686035;
}

export interface StationHour { altM: number; tempC: number; humidity: number; mm: number }

/** Height the snow came down to in one hour, or null when the stations cannot say. */
export function measuredSnowLevel(rows: readonly StationHour[]): number | null {
  const wet = rows.filter((r) => r.mm >= WET_MM && r.altM >= 300);
  if (wet.length < MIN_WET_STATIONS) return null;
  const alts = wet.map((r) => r.altM);
  if (Math.max(...alts) - Math.min(...alts) < MIN_SPAN_M) return null;
  const n = wet.length;
  const tw = wet.map((r) => wetBulb(r.tempC, r.humidity));
  const ma = alts.reduce((a, b) => a + b, 0) / n;
  const mt = tw.reduce((a, b) => a + b, 0) / n;
  let saa = 0; let sat = 0; let stt = 0;
  for (let i = 0; i < n; i++) { saa += (alts[i] - ma) ** 2; sat += (alts[i] - ma) * (tw[i] - mt); stt += (tw[i] - mt) ** 2; }
  const slope = sat / saa;
  if (!(slope <= -0.002 && slope >= -0.012) || stt === 0 || (sat * sat) / (saa * stt) < MIN_R2) return null;
  return Math.round((SNOW_WET_BULB_C - (mt - slope * ma)) / slope);
}

/** The same height from one station alone, for the hours with too few wet stations to fit the line. */
export function localSnowLevel(row: StationHour): number {
  return Math.round(row.altM + (wetBulb(row.tempC, row.humidity) - SNOW_WET_BULB_C) / LAPSE);
}

export interface MountainHour extends StationHour { hourMs: number; grassMax: number | null; grassMin: number | null }
export interface MountainStation { id: string; name: string; lat: number; lon: number; altM: number; hours: MountainHour[] }

/** Above this, 10 cm over the ground, there is no snow under the thermometer. */
const BARE_GRASS_C = 3;
/** Without that thermometer: air this warm does not leave a thin cover standing. */
const BARE_AIR_C = 5;
/** Under snow it stays at zero or below; the margin is what was read on 20-dec at O Cebreiro (1.3 °C). */
const COVERED_GRASS_C = 1.5;
const COVERED_HOURS = 3;
/** Snow that has to have fallen there before a cold ground is called snow, mm of water. */
const COVERED_MIN_MM = 2;

/** When the ground was last seen bare (ms), or -Infinity. */
export function lastBareMs(hours: readonly MountainHour[]): number {
  let t = -Infinity;
  for (const h of hours) {
    const bare = h.grassMax != null ? h.grassMax > BARE_GRASS_C : h.tempC > BARE_AIR_C;
    if (bare && h.hourMs > t) t = h.hourMs;
  }
  return t;
}

/**
 * What is on the ground now. Each station counts the snow since its ground was last bare; «under snow» needs
 * two things that do not depend on each other: the thermometer at 10 cm held at zero, and enough snow fallen at
 * that height by the stations around it. Its own gauge is not asked: covered by snow it reads zero (Cabeza de
 * Manzaneda, 20-dec: 0 mm that day and 36 the next, when it melted).
 */
export function snowOnGround(stations: readonly MountainStation[], levels: ReadonlyMap<number, number>, nowMs: number): SnowPoint[] {
  const points: SnowPoint[] = stations.map((s) => {
    const bare = lastBareMs(s.hours);
    const hours = s.hours
      .filter((h) => h.hourMs > bare && h.mm >= 0.1)
      .map((h) => [levels.get(h.hourMs) ?? localSnowLevel(h), Math.round(h.mm * 10) / 10] as const);
    return { id: s.id, name: s.name, lat: s.lat, lon: s.lon, altM: s.altM, hours };
  });
  return points.map((p, i) => {
    const recent = stations[i].hours.filter((h) => h.hourMs > nowMs - (COVERED_HOURS + 1) * 3_600_000 && h.grassMax != null);
    const grass = recent.length ? Math.max(...recent.map((h) => h.grassMax as number)) : null;
    const others = points.filter((q) => q.id !== p.id);
    const mm = Math.max(snowAt(p.lat, p.lon, p.altM, others), snowAt(p.lat, p.lon, p.altM, points));
    const ground = recent.length >= COVERED_HOURS && grass != null && grass <= COVERED_GRASS_C && mm >= COVERED_MIN_MM;
    return ground ? { ...p, ground, mm: Math.round(mm * 10) / 10, grassC: Math.round(grass * 10) / 10 } : p;
  });
}
