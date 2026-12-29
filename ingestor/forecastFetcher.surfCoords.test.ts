import { describe, it, expect } from 'vitest';
import { SURF_COORDS } from './forecastFetcher';
import { ALL_SPOTS } from '../src/config/spots';

describe('marine forecast points', () => {
  it('every surf spot of the config has a point in the water, close to its beach', () => {
    for (const spot of ALL_SPOTS.filter((s) => s.category === 'surf')) {
      const p = SURF_COORDS.find((c) => c.id === spot.id);
      expect(p, spot.id).toBeDefined();
      const km = 111.19 * Math.hypot(p!.lat - spot.center[1], (p!.lon - spot.center[0]) * Math.cos((p!.lat * Math.PI) / 180));
      expect(km, spot.id).toBeLessThan(3);
    }
  });

  it('names no spot the config does not have', () => {
    const ids = new Set(ALL_SPOTS.map((s) => s.id as string));
    for (const c of SURF_COORDS) expect(ids.has(c.id), c.id).toBe(true);
  });
});
