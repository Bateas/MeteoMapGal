/**
 * How far each sensor can be trusted, day by day. Pure: failures and daily rain in, levels out.
 *
 * The readings are always kept as they came. What changes is a mark next to them, one per day,
 * station and variable (table sensor_confidence):
 *   - low (1): the day falls inside a stretch of failures. It does not count, neither now nor when
 *     the archive is read later;
 *   - medium (2): it failed that day alone, or it is under observation after a stretch;
 *   - high: everything else. It has no row, so a day without a mark is a good day.
 *
 * The marks look back: three failures make a stretch, and the stretch starts at the first of them.
 * And they let go: a sensor that works again stops getting marks, and its new data counts, while
 * the days it was broken stay marked. Punta Langosteira's rain gauge did exactly that in the autumn
 * of 2026 (0 mm on 15 rainy days, repaired, right on the last five).
 *
 * Temperature and humidity: the failures of the nightly detectors with the rule of
 * stationHealth.ts (three days of thirty; back after fourteen clean ones). Rain is judged on the
 * days it rains, or a dry month would clear a blocked gauge: three rainy days in a row at 0 mm and
 * it is out, three in a row measuring and it is back. Over 121 days and 3.700 rainy station-days a
 * working official gauge read 0 on one in two hundred, so three in a row is not bad luck.
 */
import { haversineDistance } from '../src/services/geoUtils.js';
import { precipKindFor } from '../src/services/precipSemantics.js';
import { RAIN_GAUGE_BLACKLIST } from '../src/services/rainNowService.js';
import { strikeActs, HEALTH_CLEAN_DAYS, HEALTH_OUT_MIN_DAYS, HEALTH_WINDOW_DAYS, type HealthStrike, type HealthVariable } from '../src/services/stationHealth.js';

export const LOW = 1;
export const MEDIUM = 2;
export type ConfidenceLevel = typeof LOW | typeof MEDIUM;

export interface ConfidenceMark {
  /** Local day (Galicia), YYYY-MM-DD. */
  day: string;
  stationId: string;
  variable: HealthVariable;
  level: ConfidenceLevel;
  /** What failed, for whoever reads the table. */
  reason: string;
}

/** One station's rain on one local day: the sum of its hourly totals (readings_hourly). For a day
 *  counter (wu_, mc_) the sum is not the rain, but it is 0 only when the counter never left 0. */
export interface GaugeDay { stationId: string; day: string; mm: number; hours: number }

/** Official gauges this close say whether it rained here; two at least. */
export const RAIN_WITNESS_KM = 10;
export const RAIN_MIN_WITNESSES = 2;
/** A rainy day: their median, and what two of them measured at least (one can be blocked too). */
export const RAIN_DAY_MEDIAN_MM = 5;
export const RAIN_DAY_WITNESS_MM = 3;
/** Rainy days in a row at 0 mm that take a gauge out, and measuring that bring it back. */
export const RAIN_RUN = 3;
/** Hours with data for a day to be judged. */
export const RAIN_MIN_HOURS = 18;

const DAY_MS = 86_400_000;
const num = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
const str = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The marks of one station-variable: the lowest level wins, with its reason. */
class Marks {
  private readonly byDay = new Map<number, { level: ConfidenceLevel; reason: string }>();
  set(from: number, to: number, level: ConfidenceLevel, reason: string): void {
    for (let d = from; d <= to; d++) {
      const old = this.byDay.get(d);
      if (!old || level < old.level) this.byDay.set(d, { level, reason });
    }
  }
  list(stationId: string, variable: HealthVariable): ConfidenceMark[] {
    return [...this.byDay].sort((a, b) => a[0] - b[0]).map(([d, m]) => ({ day: str(d), stationId, variable, ...m }));
  }
}

const WATCHED = 'en observacion';

/** The marks that come from the nightly failures, up to and including `today`. */
export function marksFromFailures(strikes: readonly HealthStrike[], today: string): ConfidenceMark[] {
  const end = num(today);
  const groups = new Map<string, { stationId: string; variable: HealthVariable; days: Map<number, Set<string>> }>();
  for (const s of strikes) {
    if (!strikeActs(s) || num(s.day) > end) continue;
    const key = `${s.stationId}|${s.variable}`;
    const g = groups.get(key) ?? { stationId: s.stationId, variable: s.variable, days: new Map<number, Set<string>>() };
    const d = num(s.day);
    g.days.set(d, (g.days.get(d) ?? new Set()).add(s.rule));
    groups.set(key, g);
  }
  const out: ConfidenceMark[] = [];
  for (const g of groups.values()) {
    const days = [...g.days.keys()].sort((a, b) => a - b);
    const why = (ds: number[]) => [...new Set(ds.flatMap((d) => [...g.days.get(d)!]))].sort().join(', ');
    const marks = new Marks();
    for (const d of days) marks.set(d, d, MEDIUM, why([d]));
    for (let t = days[0]; t <= end; t++) {
      // The live rule (judgeHealth), day by day
      const inWindow = days.filter((d) => d <= t && t - d < HEALTH_WINDOW_DAYS);
      const last = inWindow[inWindow.length - 1];
      if (inWindow.length < HEALTH_OUT_MIN_DAYS || t - last >= HEALTH_CLEAN_DAYS) continue;
      // This stretch only: what failed before two clean weeks was another one, and the days between
      // them were good
      let k = inWindow.length - 1;
      while (k > 0 && inWindow[k] - inWindow[k - 1] < HEALTH_CLEAN_DAYS) k--;
      const stretch = inWindow.slice(k);
      marks.set(stretch[0], last, LOW, why(stretch));
      if (t === end) marks.set(last, t, LOW, why(stretch)); // still out
      else marks.set(t, t, MEDIUM, WATCHED);
    }
    out.push(...marks.list(g.stationId, g.variable));
  }
  return out;
}

/** The marks of the rain gauges, up to and including `today`. */
export function marksFromRain(daily: readonly GaugeDay[], coords: ReadonlyMap<string, { lat: number; lon: number }>, today: string): ConfidenceMark[] {
  const end = num(today);
  const byStation = new Map<string, Map<number, number>>();
  for (const r of daily) {
    if (!Number.isFinite(r.mm) || r.mm < 0 || r.hours < RAIN_MIN_HOURS || num(r.day) > end) continue;
    const m = byStation.get(r.stationId) ?? new Map<number, number>();
    m.set(num(r.day), r.mm);
    byStation.set(r.stationId, m);
  }
  const witnesses = [...byStation.keys()].filter((id) => precipKindFor(id) === 'interval' && !RAIN_GAUGE_BLACKLIST.has(id) && coords.has(id));
  const out: ConfidenceMark[] = [];
  for (const [id, own] of byStation) {
    const at = coords.get(id);
    if (!at) continue;
    const near = witnesses.filter((w) => {
      if (w === id) return false;
      const c = coords.get(w)!;
      return haversineDistance(at.lat, at.lon, c.lat, c.lon) <= RAIN_WITNESS_KM;
    });
    if (near.length < RAIN_MIN_WITNESSES) continue;

    const marks = new Marks();
    let isOut = false;
    let run: number[] = [];  // the rainy days in a row that go against its present state
    let stretch = 0;         // first day of the stretch, when out
    let blocked = 0;         // rainy days at 0 mm in the stretch
    const why = () => `0 mm en ${blocked} dias de lluvia`;
    for (const day of [...own.keys()].sort((a, b) => a - b)) {
      const theirs = near.map((w) => byStation.get(w)!.get(day)).filter((mm): mm is number => mm != null);
      if (theirs.length < RAIN_MIN_WITNESSES || median(theirs) < RAIN_DAY_MEDIAN_MM
        || theirs.filter((mm) => mm >= RAIN_DAY_WITNESS_MM).length < RAIN_MIN_WITNESSES) continue;
      const zero = own.get(day) === 0;
      if (zero && !isOut) marks.set(day, day, MEDIUM, `0 mm con ${Math.round(median(theirs))} alrededor`);
      if (zero && isOut) blocked++;
      run = zero !== isOut ? [...run, day] : [];
      if (run.length < RAIN_RUN) continue;
      if (!isOut) {
        stretch = run[0];
        blocked = RAIN_RUN;
      } else {
        marks.set(stretch, run[0] - 1, LOW, why());
        marks.set(run[0], day, MEDIUM, WATCHED);
      }
      isOut = !isOut;
      run = [];
    }
    if (isOut) marks.set(stretch, end, LOW, why());
    out.push(...marks.list(id, 'precipitation'));
  }
  return out;
}
