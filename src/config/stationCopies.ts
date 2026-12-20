/**
 * One anemometer published by two networks. MeteoGalicia's 105xx stations are amateur stations
 * that also report to MeteoClimatic; each arrives with its own id, so a spot that had both in its
 * radius counted the same instrument twice and gave it double weight.
 *
 * Checked on 19-dic-2026 by two independent analyses (12 to 19 dic, 170-174 hours per pair):
 * hourly wind correlation 0.979-0.997 with 0.13-0.38 kt of mean difference, temperature 0.04-0.10 °C
 * apart, pressure identical; two control pairs of different instruments came out far apart
 * (correlation 0.61 and 0.78). Montaos (mg_10508 and its MeteoClimatic twin) is the same instrument
 * too but its two wind series differ by a factor of 3.6 (a unit problem in one of the two ways, not
 * known which), so it is left out until that is settled.
 *
 * copy id -> primary id. While the primary has a usable reading for a spot, the copy stays out;
 * if the primary is stale or missing, the copy stands in. The primary is the one the spot
 * configuration already names (Nigrán-Panasco: preferred at O Vao, with its own bias entry, as
 * MeteoClimatic) and otherwise MeteoGalicia, which reports every 10 min instead of every 30.
 */
export const STATION_COPIES: Readonly<Record<string, string>> = {
  mg_10515: 'mc_ESGAL3600000036350C',                // Nigrán-Panasco
  mc_ESGAL3600000036212A: 'mg_10514',                // Vigo-Navia
  mc_ESGAL3600000036350A: 'mg_10516',                // IES Escolas Proval (Nigrán)
  mc_ESGAL3200000032870A: 'mg_10506',                // Lobios
  mc_ESGAL1500000015290A: 'mg_10510',                // Abelleira
  mc_ESGAL1500000015630A: 'mg_10517',                // Vilanova-San Xoán
  mc_ESGAL2700000027678A: 'mg_10513',                // Becerreá-Agüeira
};

/** The primary this station is a copy of, or null when it is not a known copy. */
export function primaryOfCopy(stationId: string): string | null {
  return STATION_COPIES[stationId] ?? null;
}

/** The instrument a station id belongs to: its primary's id, or its own. */
export function instrumentOf(stationId: string): string {
  return STATION_COPIES[stationId] ?? stationId;
}

/** Whether a spot's exclusion list names this instrument under either of its ids. */
export function instrumentExcluded(stationId: string, excluded: ReadonlySet<string>): boolean {
  if (excluded.size === 0) return false;
  if (excluded.has(stationId)) return true;
  const instrument = instrumentOf(stationId);
  if (excluded.has(instrument)) return true;
  for (const [copy, primary] of Object.entries(STATION_COPIES)) {
    if (primary === instrument && excluded.has(copy)) return true;
  }
  return false;
}

/**
 * One row per instrument. The primary is kept unless the copy's reading is newer by more than
 * one cycle of the primary's network: a MeteoGalicia station frozen for an hour (the network is
 * kept while late, 28-oct) or a MeteoClimatic one 90 min old must not hide a fresh copy.
 * The input order is kept.
 */
export function keepOnePerInstrument<T>(
  items: T[],
  idOf: (item: T) => string,
  timeMsOf: (item: T) => number,
  cadenceMinOf: (stationId: string) => number,
): T[] {
  const best = new Map<string, T>();
  for (const item of items) {
    const id = idOf(item);
    const instrument = instrumentOf(id);
    const held = best.get(instrument);
    if (held === undefined) { best.set(instrument, item); continue; }
    const heldId = idOf(held);
    const primary = id === instrument ? item : heldId === instrument ? held : null;
    const copy = primary === item ? held : item;
    if (primary === null) continue; // two rows of the same copy: keep the first
    const slackMs = cadenceMinOf(instrument) * 60_000;
    const copyNewer = timeMsOf(copy) - timeMsOf(primary) > slackMs;
    best.set(instrument, copyNewer ? copy : primary);
  }
  const kept = new Set(best.values());
  return items.filter((item) => kept.has(item));
}
