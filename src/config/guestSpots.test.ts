import { describe, it, expect } from 'vitest';
import { guestSpotsForSector, homeSectorOfSpot, guestClusterRadiusKm } from './guestSpots';
import { ALL_SPOTS, getSpotsForSector } from './spots';
import { WHOLE_SECTOR_ID, BETA_SECTORS } from './sectors';
import { clusterSpots } from '../services/spotClustering';

describe('spots of other zones on the map', () => {
  it('the two zones that score their spots show no guests', () => {
    expect(guestSpotsForSector('rias')).toEqual([]);
    expect(guestSpotsForSector('embalse')).toEqual([]);
    expect(guestSpotsForSector('nope')).toEqual([]);
  });

  it('the whole view shows every spot, and every one has a zone to open in', () => {
    expect(guestSpotsForSector(WHOLE_SECTOR_ID)).toEqual(ALL_SPOTS);
    for (const s of ALL_SPOTS) expect(getSpotsForSector(homeSectorOfSpot(s.id)!).some((x) => x.id === s.id), s.id).toBe(true);
    expect(homeSectorOfSpot('nope')).toBeUndefined();
  });

  it('a zone in beta shows the spots that stand inside its circle, and only those', () => {
    expect(guestSpotsForSector('norte').map((s) => s.id)).toContain('belesar');
    for (const z of BETA_SECTORS.filter((b) => b.id !== WHOLE_SECTOR_ID)) {
      const ids = guestSpotsForSector(z.id).map((s) => s.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.length).toBeLessThan(ALL_SPOTS.length);
    }
    expect(guestSpotsForSector('marina')).toEqual([]);
  });

  it('from far away the spots come in a few groups, and one by one up close', () => {
    const far = clusterSpots(ALL_SPOTS, 7, guestClusterRadiusKm(7));
    expect(far.length).toBeLessThanOrEqual(6);
    expect(far.reduce((n, i) => n + (i.type === 'cluster' ? i.count : 1), 0)).toBe(ALL_SPOTS.length);
    const near = clusterSpots(ALL_SPOTS, 11, guestClusterRadiusKm(11));
    expect(near.every((i) => i.type === 'spot')).toBe(true);
    const radii = [7, 8, 9, 10, 11].map(guestClusterRadiusKm);
    expect([...radii].sort((a, b) => b - a)).toEqual(radii);
  });

  it('the zones that score their own spots group them as before', () => {
    expect(clusterSpots(getSpotsForSector('rias'), 10).every((i) => i.type === 'spot')).toBe(true);
  });
});
