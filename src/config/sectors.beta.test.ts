import { describe, it, expect } from 'vitest';
import { ALL_SECTORS, BETA_SECTORS, SECTORS, WHOLE_SECTOR_ID, isBetaSector, isCoastalSector, sectorGroups } from './sectors';
import { BETA_SECTOR_ZONES, SECTOR_ZONES, getWarningsForSector, type MGWarning } from '../api/mgWarningsClient';
import { getIpmaWarningsForSector, type IpmaWarning } from '../api/ipmaWarningsClient';
import { getSpotsForSector } from './spots';
import { ALL_WEBCAMS, RIAS_WEBCAMS, getWebcamsForSector } from './webcams';

const warning = (zone: string): MGWarning => ({
  zones: [{ name: zone, level: 2, startTime: new Date(Date.now() - 3600_000), endTime: new Date(Date.now() + 3600_000), comment: '' }],
} as unknown as MGWarning);

describe('zones in beta', () => {
  it('stay out of SECTORS: the server and the scoring loop over that list', () => {
    expect(SECTORS.map((s) => s.id)).toEqual(['rias', 'embalse']);
    expect(SECTORS.some((s) => s.beta)).toBe(false);
    expect(BETA_SECTORS.every((s) => s.beta === true)).toBe(true);
    expect(new Set(ALL_SECTORS.map((s) => s.id)).size).toBe(ALL_SECTORS.length);
  });

  it('have no spots, and no marine feature even on the coast', () => {
    for (const s of BETA_SECTORS) {
      expect(isBetaSector(s.id), s.id).toBe(true);
      expect(getSpotsForSector(s.id), s.id).toEqual([]);
      // Only the view of all Galicia draws the buoys and the sea layers: there they are where they are.
      expect(isCoastalSector(s.id), s.id).toBe(s.whole === true);
    }
    expect(isCoastalSector('rias')).toBe(true);
    expect(isBetaSector('rias')).toBe(false);
    expect(isBetaSector('nope')).toBe(false);
  });

  it('are all in the chooser, each once, the sea first', () => {
    const groups = sectorGroups();
    expect(groups.map((g) => g.label)).toEqual(['Galicia', 'Costa', 'Interior']);
    expect(groups[0].sectors.map((s) => s.id)).toEqual([WHOLE_SECTOR_ID]);
    expect(groups.flatMap((g) => g.sectors.map((s) => s.id)).sort()).toEqual(ALL_SECTORS.map((s) => s.id).sort());
    expect(groups[1].sectors.every((s) => s.coastal)).toBe(true);
  });

  it('each has its warning zones, and none shares the table of the full sectors', () => {
    for (const s of BETA_SECTORS) {
      if (s.whole) continue; // it lists every zone, with no table
      expect(BETA_SECTOR_ZONES[s.id]?.size ?? 0, s.id).toBeGreaterThan(0);
      expect(SECTOR_ZONES[s.id], s.id).toBeUndefined();
    }
  });

  it('show the warning of their own zone and not the one of another', () => {
    expect(getWarningsForSector([warning('A Mariña')], 'marina')).toHaveLength(1);
    expect(getWarningsForSector([warning('Miño de Pontevedra')], 'marina')).toHaveLength(0);
    expect(getWarningsForSector([warning('Costa da Morte (mar)')], 'morte')).toHaveLength(1);
  });

  it('all Galicia lists the warnings of every zone, also one never seen before', () => {
    const all = [warning('A Mariña'), warning('Miño de Pontevedra'), warning('Zona nueva')];
    expect(getWarningsForSector(all, WHOLE_SECTOR_ID)).toHaveLength(3);
  });

  it('all Galicia has every camera; a zone in beta, the ones inside its circle', () => {
    expect(getWebcamsForSector(WHOLE_SECTOR_ID)).toEqual(ALL_WEBCAMS);
    const marina = getWebcamsForSector('marina').map((w) => w.name);
    for (const name of ['Burela', 'Ribadeo', 'Penedo do Galo']) expect(marina).toContain(name);
    expect(marina).not.toContain('Baiona');
    expect(getWebcamsForSector('artabro').map((w) => w.name)).toContain('A Coruna (Dique)');
    expect(getWebcamsForSector('nope')).toEqual([]);
    expect(getWebcamsForSector('rias')).toEqual(RIAS_WEBCAMS);
  });

  it('an id nobody knows shows no warning and does not throw', () => {
    expect(getWarningsForSector([warning('Galicia')], 'nope')).toEqual([]);
  });

  it('list no Portuguese warning', () => {
    const pt = [{ districtCode: 'VCT', type: 'Vento' }, { districtCode: 'BGC', type: 'Chuva' }] as unknown as IpmaWarning[];
    for (const s of BETA_SECTORS) expect(getIpmaWarningsForSector(pt, s.id), s.id).toEqual([]);
  });
});
