// The card says when the figure rests on an old reading (spotFigureAge).
// 19-dic: Castrelo showed 16 kt from a Ribadavia reading of almost two hours and nothing said so.
import { describe, it, expect, beforeEach } from 'vitest';
import {
  scoreAllSpots, spotFigureAge, titleCaseStation, __resetHourlyOutlivedMemoryForTests, type WindContribution,
} from './spotScoringEngine';
import type { NormalizedStation, NormalizedReading } from '../types/station';
import { EMBALSE_SPOTS } from '../config/spots';

const castrelo = EMBALSE_SPOTS.find((s) => s.id === 'castrelo')!;
const msFromKt = (kt: number) => kt / 1.94384;

function reading(id: string, kt: number, ageMin: number): NormalizedReading {
  return {
    stationId: id, timestamp: new Date(Date.now() - ageMin * 60_000),
    windSpeed: msFromKt(kt), windGust: null, windDirection: 228,
    temperature: 10, humidity: 90, precipitation: null, solarRadiation: null, pressure: 1006, dewPoint: 9,
  };
}

const c = (name: string, weightPct: number, ageMin?: number): WindContribution =>
  ({ name, source: 'aemet', speedKt: 16, dir: 'SW', distKm: 1.7, weightPct, ...(ageMin == null ? {} : { ageMin }) });

beforeEach(() => __resetHourlyOutlivedMemoryForTests());

describe('spotFigureAge', () => {
  it('says the age and the station when an old reading carries the figure', () => {
    expect(spotFigureAge([c('RIBADAVIA', 72, 100), c('Prado', 28, 5)])).toBe('medido hace 1 h 40 en Ribadavia');
    expect(spotFigureAge([c('RIBADAVIA', 60, 120)])).toBe('medido hace 2 h en Ribadavia');
  });

  it('says nothing when the reading is fresh, carries less than half, or has no age', () => {
    expect(spotFigureAge([c('RIBADAVIA', 72, 45)])).toBeNull();
    expect(spotFigureAge([c('RIBADAVIA', 40, 100), c('Prado', 35, 5)])).toBeNull();
    expect(spotFigureAge([c('RIBADAVIA', 72)])).toBeNull();
    expect(spotFigureAge([])).toBeNull();
    expect(spotFigureAge(undefined)).toBeNull();
  });
});

describe('titleCaseStation', () => {
  it('turns AEMET capitals into a name, and leaves a written name alone', () => {
    expect(titleCaseStation('RIBADAVIA')).toBe('Ribadavia');
    expect(titleCaseStation('VIGO AEROPUERTO')).toBe('Vigo Aeropuerto');
    expect(titleCaseStation('Illas Cíes')).toBe('Illas Cíes');
  });
});

describe('the consensus carries each reading\'s age', () => {
  it('Castrelo: Ribadavia alone, 100 min old, is said on the figure', () => {
    const rib = { id: 'aemet_1701X', name: 'RIBADAVIA', lat: 42.30, lon: -8.1292, altitude: 114, source: 'aemet', tempOnly: false } as NormalizedStation;
    const s = scoreAllSpots([castrelo], [rib], new Map([['aemet_1701X', reading('aemet_1701X', 16, 100)]]), []).get('castrelo')!;
    const top = s.wind!.contributions[0];
    expect(top.ageMin).toBeGreaterThanOrEqual(99);
    expect(top.ageMin).toBeLessThanOrEqual(101);
    expect(spotFigureAge(s.wind!.contributions)).toMatch(/^medido hace 1 h (39|40|41) en Ribadavia$/);
  });
});
