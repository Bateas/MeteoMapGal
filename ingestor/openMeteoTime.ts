/**
 * Open-Meteo hour labels, asked for with `timezone=UTC`, come without an offset
 * ("2026-12-04T10:00"). `new Date()` reads such a string as LOCAL time, so on a
 * server in Madrid every hour was stored 1 h early in winter and 2 h in summer
 * (the 10:00 UTC values landed at 09:00 UTC).
 * This reads the label as the UTC instant it is; a label that already carries
 * `Z` or an offset is left alone.
 */
const HAS_ZONE = /(Z|[+-]\d{2}:?\d{2})$/i;

export function parseOpenMeteoUtc(label: string): Date {
  const s = String(label).trim();
  return new Date(HAS_ZONE.test(s) ? s : `${s}Z`);
}
