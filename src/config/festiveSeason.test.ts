import { describe, it, expect } from 'vitest';
import { isFestiveSeason } from './festiveSeason';

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h);

describe('isFestiveSeason', () => {
  it('starts on 23 December and not the day before', () => {
    expect(isFestiveSeason(at(2026, 12, 22, 23))).toBe(false);
    expect(isFestiveSeason(at(2026, 12, 23, 0))).toBe(true);
  });
  it('covers the turn of the year', () => {
    expect(isFestiveSeason(at(2026, 12, 31))).toBe(true);
    expect(isFestiveSeason(at(2027, 1, 1))).toBe(true);
  });
  it('ends with 7 January, the whole day', () => {
    expect(isFestiveSeason(at(2027, 1, 7, 23))).toBe(true);
    expect(isFestiveSeason(at(2027, 1, 8, 0))).toBe(false);
  });
  it('is off the rest of the year', () => {
    expect(isFestiveSeason(at(2027, 6, 14))).toBe(false);
    expect(isFestiveSeason(at(2027, 12, 1))).toBe(false);
  });
});
