/**
 * The days the header wears its fir garland: from 23 December to 7 January, both included, by the
 * visitor's own clock. Outside them nothing is mounted.
 */
export function isFestiveSeason(now: Date = new Date()): boolean {
  const month = now.getMonth();
  const day = now.getDate();
  return (month === 11 && day >= 23) || (month === 0 && day <= 7);
}
