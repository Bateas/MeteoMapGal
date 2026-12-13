import { describe, it, expect } from 'vitest';
import { lightForVision } from './webcamLight';

const T = (iso: string) => Date.parse(iso);

describe('webcamLight', () => {
  it('light follows the sun, not the clock: dark at 08 h in December, light at 08 h in June', () => {
    expect(lightForVision(T('2026-12-13T07:00:00Z'))).toBe(false);   // 08:00 Madrid, before twilight
    expect(lightForVision(T('2026-12-13T08:30:00Z'))).toBe(true);    // 09:30 Madrid
    expect(lightForVision(T('2026-06-15T05:30:00Z'))).toBe(true);    // 07:30 Madrid in summer
    expect(lightForVision(T('2026-12-13T22:00:00Z'))).toBe(false);
  });
});
