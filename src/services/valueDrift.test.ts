/**
 * The trend next to a measured value: two real readings one window apart, shown and never interpreted.
 */
import { describe, it, expect } from 'vitest';
import { valueDrift, DRIFT_RULES, VALUE_DRIFT_MAX_AGE_MIN, type ValuePoint } from './valueDrift';

const NOW = Date.UTC(2026, 11, 10, 2, 0);
const at = (minutesAgo: number, v: number): ValuePoint => ({ t: NOW - minutesAgo * 60_000, v });

describe('valueDrift', () => {
  it('is the newest reading minus the one an hour before it', () => {
    const d = valueDrift('temperature', [at(65, 1.5), at(35, 0.4), at(5, -0.6)], NOW);
    expect(d).toEqual({ dir: 'baja', delta: -2.1, strong: true, hours: 1 });
  });

  it('a small change reads «sube» or «baja» without the bold', () => {
    expect(valueDrift('temperature', [at(60, 10), at(0, 10.8)], NOW)).toEqual({ dir: 'sube', delta: 0.8, strong: false, hours: 1 });
    expect(valueDrift('humidity', [at(60, 94), at(0, 88)], NOW)).toEqual({ dir: 'baja', delta: -6, strong: false, hours: 1 });
  });

  it('under the threshold of each variable it is «estable», with no figure', () => {
    expect(valueDrift('temperature', [at(60, 10), at(0, 10.4)], NOW)).toEqual({ dir: 'estable', delta: 0, strong: false, hours: 1 });
    expect(valueDrift('humidity', [at(60, 98), at(0, 100)], NOW)?.dir).toBe('estable');
    expect(valueDrift('dewPoint', [at(60, 4), at(0, 3.6)], NOW)?.dir).toBe('estable');
    expect(valueDrift('pressure', [at(180, 1034), at(0, 1034.8)], NOW)?.dir).toBe('estable');
  });

  it('judges the figure it prints: 0,46 rounds to 0,5 and is no longer «estable»', () => {
    expect(valueDrift('temperature', [at(60, 10), at(0, 10.46)], NOW)).toEqual({ dir: 'sube', delta: 0.5, strong: false, hours: 1 });
    expect(valueDrift('temperature', [at(60, 10), at(0, 10.44)], NOW)?.dir).toBe('estable');
  });

  it('humidity is counted in whole points', () => {
    expect(valueDrift('humidity', [at(60, 80.4), at(0, 90.6)], NOW)).toEqual({ dir: 'sube', delta: 10, strong: true, hours: 1 });
  });

  it('pressure looks three hours back, not one', () => {
    const points = [at(180, 1030), at(60, 1033), at(0, 1033.2)];
    expect(valueDrift('pressure', points, NOW)).toEqual({ dir: 'sube', delta: 3.2, strong: true, hours: 3 });
    expect(valueDrift('pressure', [at(60, 1030), at(0, 1033.2)], NOW)).toBeNull();
  });

  it('says nothing without a reading near one window ago', () => {
    expect(valueDrift('temperature', [at(0, 5)], NOW)).toBeNull();
    expect(valueDrift('temperature', [at(30, 9), at(0, 5)], NOW)).toBeNull();
    expect(valueDrift('temperature', [at(120, 9), at(0, 5)], NOW)).toBeNull();
    expect(valueDrift('temperature', [], NOW)).toBeNull();
  });

  it('takes the reading nearest to the hour, inside the tolerance', () => {
    const tol = DRIFT_RULES.temperature.toleranceMin;
    expect(valueDrift('temperature', [at(60 + tol, 9), at(0, 5)], NOW)?.delta).toBe(-4);
    expect(valueDrift('temperature', [at(60 + tol + 1, 9), at(0, 5)], NOW)).toBeNull();
    expect(valueDrift('temperature', [at(72, 9), at(58, 7), at(0, 5)], NOW)?.delta).toBe(-2);
  });

  it('a station that reports every hour still gives its hourly change while the reading is recent', () => {
    expect(valueDrift('temperature', [at(90, 12), at(30, 9)], NOW)).toEqual({ dir: 'baja', delta: -3, strong: true, hours: 1 });
  });

  it('says nothing when the newest reading is no longer «now»', () => {
    const old = VALUE_DRIFT_MAX_AGE_MIN + 1;
    expect(valueDrift('temperature', [at(old + 60, 9), at(old, 5)], NOW)).toBeNull();
  });

  it('ignores readings that are not numbers or come from the future', () => {
    const points = [at(60, 9), at(30, Number.NaN), at(0, 5), at(-10, 99)];
    expect(valueDrift('temperature', points, NOW)?.delta).toBe(-4);
  });

  it('the points may come in any order', () => {
    expect(valueDrift('temperature', [at(0, 5), at(60, 9), at(20, 6)], NOW)?.delta).toBe(-4);
  });
});
