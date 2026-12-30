/**
 * Which variables of which stations are out, because their sensor keeps failing.
 *
 * Judged per variable, never per station: on 29-sep Fontecada's thermometer broke in the rain
 * (-16 C, spikes that came back in ten minutes) while its anemometer kept measuring the gale.
 * And judged over several days: one bad reading is a leaf on the pyranometer or a spider in the
 * rain gauge, and the per-reading quality control already drops it. A failure seen on
 * HEALTH_OUT_MIN_DAYS distinct days within HEALTH_WINDOW_DAYS takes the variable out; it comes
 * back by itself after HEALTH_CLEAN_DAYS without a failure. The raw data is always stored: this
 * decides who uses it, not what is kept.
 *
 * The failures ("strikes") come from the nightly detectors of the server; this module only
 * holds the rule. The server applies it to what it reads (ingestor/stationHealthOut.ts), and the
 * map gets its readings from the server, so both leave out the same sensors.
 */

export type HealthVariable = 'wind' | 'temperature' | 'humidity' | 'precipitation' | 'solar' | 'pressure';

export interface HealthStrike {
  /** Local day of the failure, YYYY-MM-DD (Galicia). */
  day: string;
  stationId: string;
  variable: HealthVariable;
  /** Which detector saw it. */
  rule: string;
}

export interface HealthVerdict {
  stationId: string;
  variable: HealthVariable;
  /** Distinct days with a failure in the window. */
  strikeDays: number;
  firstDay: string;
  lastDay: string;
  rules: string[];
  out: boolean;
}

export const HEALTH_WINDOW_DAYS = 30;
export const HEALTH_OUT_MIN_DAYS = 3;
export const HEALTH_CLEAN_DAYS = 14;

const DAY_MS = 86_400_000;
const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);

/**
 * The failures that take a variable out. A rule is here only if months of its own output point at
 * broken or badly placed sensors and would not have dropped a good station; the rest are written
 * down and take nothing out. Looked at on 30-dec over the 121 days stored:
 *  - temperature, «cambio brusco»: stays out of the list. It would have dropped Beariz and
 *    Rebordelo, which fail no other rule.
 *  - humidity, «congelado» and «humedad clavada» (no longer written): 100 % all day on a hill is
 *    cloud, and they pointed at Alto do Faro, Xesteiras, Manzaneda or San Nomedio. «humedad fija»
 *    replaces them.
 *  - wind, rain, sun and pressure: not yet; each needs the same look first.
 */
export const RULES_THAT_ACT: Partial<Record<HealthVariable, ReadonlySet<string>>> = {
  temperature: new Set(['calor de noche', 'dentro de casa', 'picos', 'congelado', 'anulado por QC']),
  humidity: new Set(['calor de noche', 'dentro de casa', 'picos', 'humedad fija']),
};

export const strikeActs = (s: Pick<HealthStrike, 'variable' | 'rule'>): boolean => RULES_THAT_ACT[s.variable]?.has(s.rule) ?? false;

export const healthKey = (stationId: string, variable: HealthVariable) => `${stationId}|${variable}`;

/** Every station-variable with a failure in the window, and whether it is out as of `today`. */
export function judgeHealth(strikes: readonly HealthStrike[], today: string): HealthVerdict[] {
  const now = dayNumber(today);
  const groups = new Map<string, { stationId: string; variable: HealthVariable; days: Set<string>; rules: Set<string> }>();
  for (const s of strikes) {
    const age = now - dayNumber(s.day);
    if (!(age >= 0 && age < HEALTH_WINDOW_DAYS)) continue;
    const key = healthKey(s.stationId, s.variable);
    const g = groups.get(key) ?? { stationId: s.stationId, variable: s.variable, days: new Set<string>(), rules: new Set<string>() };
    g.days.add(s.day);
    g.rules.add(s.rule);
    groups.set(key, g);
  }
  const out: HealthVerdict[] = [];
  for (const g of groups.values()) {
    const days = [...g.days].sort();
    const lastDay = days[days.length - 1];
    out.push({
      stationId: g.stationId,
      variable: g.variable,
      strikeDays: days.length,
      firstDay: days[0],
      lastDay,
      rules: [...g.rules].sort(),
      out: days.length >= HEALTH_OUT_MIN_DAYS && now - dayNumber(lastDay) < HEALTH_CLEAN_DAYS,
    });
  }
  return out.sort((a, b) => b.strikeDays - a.strikeDays || a.stationId.localeCompare(b.stationId));
}

/** The keys (healthKey) of the station-variables that are out. */
export function outKeys(verdicts: readonly HealthVerdict[]): Set<string> {
  return new Set(verdicts.filter((v) => v.out).map((v) => healthKey(v.stationId, v.variable)));
}
