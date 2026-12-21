import { describe, it, expect } from 'vitest';
import { exposureView, exposureSentence, exposureLevel, sectorOf, REFERENCE_SITE_IDS } from './stationExposureView';
import type { StationExposure } from './idwInterpolation';

// The Cíes station's measured table (21-dec): sheltered from the N-NE, open to the S-SW.
const cies: StationExposure = { ratio: 0.72, sectors: [0.56, 0.40, 0.89, 0.79, 0.84, 0.90, 0.80, 0.70], status: 'sheltered' };

describe('sectorOf', () => {
  it('cuts at the same 45° sectors as the calibration', () => {
    expect(sectorOf(0)).toBe(0);
    expect(sectorOf(22)).toBe(0);
    expect(sectorOf(23)).toBe(1);
    expect(sectorOf(359)).toBe(0);
    expect(sectorOf(-45)).toBe(7);
    expect(sectorOf(225)).toBe(5);
  });
});

describe('exposureLevel', () => {
  it('bands the share', () => {
    expect(exposureLevel(0.8)).toBe('full');
    expect(exposureLevel(0.79)).toBe('part');
    expect(exposureLevel(0.5)).toBe('part');
    expect(exposureLevel(0.49)).toBe('sheltered');
  });
});

describe('exposureView', () => {
  it('gives the share of the sector blowing now', () => {
    const v = exposureView('mg_10125', cies, 45, 12);
    expect(v).toMatchObject({ kind: 'share', sector: 1, level: 'sheltered' });
    if (v?.kind !== 'share') throw new Error('share expected');
    expect(v.ratio).toBeCloseTo(0.4);
    expect(exposureSentence(v)).toBe('Con este viento ve el 40 % del viento de los cabos.');
  });

  it('gives the overall share in a calm, without naming a direction', () => {
    const v = exposureView('mg_10125', cies, 45, 1);
    if (v?.kind !== 'share') throw new Error('share expected');
    expect(v.sector).toBeNull();
    expect(exposureSentence(v)).toBe('En conjunto ve el 72 % del viento de los cabos.');
  });

  it('falls back to the overall share when the sector lacked hours', () => {
    const v = exposureView('x', { ratio: 0.6, sectors: [null, null, null, null, 0.3, null, null, null], status: 'sheltered' }, 0, 10);
    if (v?.kind !== 'share') throw new Error('share expected');
    expect(v.sector).toBeNull();
    expect(v.ratio).toBeCloseTo(0.6);
  });

  it('caps the bar at the whole and says so in words', () => {
    const v = exposureView('x', { ratio: 1.14, sectors: Array(8).fill(1.14), status: 'exposed' }, 200, 10);
    if (v?.kind !== 'share') throw new Error('share expected');
    expect(v.ratio).toBe(1);
    expect(v.level).toBe('full');
    expect(exposureSentence(v)).toBe('Con este viento ve lo mismo que los cabos.');
  });

  it('says a dead station does not follow the wind', () => {
    expect(exposureView('nt_x', { ratio: 0.2, sectors: [], status: 'dead' }, 90, 8)).toEqual({ kind: 'dead' });
  });

  it('says nothing without a comparable measurement', () => {
    expect(exposureView('x', undefined, 90, 8)).toBeNull();
    expect(exposureView('x', { ratio: 1.2, sectors: [], status: 'unreferenced' }, 90, 8)).toBeNull();
    expect(exposureView('x', { ratio: null, sectors: [], status: 'insufficient' }, 90, 8)).toBeNull();
  });

  it('names the reference sites instead of measuring them against themselves', () => {
    for (const id of REFERENCE_SITE_IDS) {
      expect(exposureView(id, { ratio: 1, sectors: Array(8).fill(1), status: 'exposed' }, 90, 8)).toEqual({ kind: 'reference' });
    }
  });

  it('never words a verdict or advice', () => {
    const v = exposureView('mg_10125', cies, 45, 12);
    if (v?.kind !== 'share') throw new Error('share expected');
    expect(exposureSentence(v)).not.toMatch(/fiab|conf[ií]a|no uses|mala|buena|peligr/i);
  });
});
