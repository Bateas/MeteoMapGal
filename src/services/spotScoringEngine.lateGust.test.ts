// The gust of an hourly station that arrives too late to be the gust of now (lateHourlyGust).
// 19-dic, Castrelo: Ribadavia measured gusts of 35-40 kt and the card never showed them, because
// an AEMET reading lands 95-115 min after its hour and the shown gust only takes 60 min.
import { describe, it, expect, beforeEach } from 'vitest';
import { scoreAllSpots, lateHourlyGust, lateGustText, __resetHourlyOutlivedMemoryForTests } from './spotScoringEngine';
import type { NormalizedStation, NormalizedReading } from '../types/station';
import { EMBALSE_SPOTS } from '../config/spots';

const castrelo = EMBALSE_SPOTS.find((s) => s.id === 'castrelo')!;
const msFromKt = (kt: number) => kt / 1.94384;
const NOW = Date.now();

function reading(id: string, kt: number, gustKt: number | null, ageMin: number): NormalizedReading {
  return {
    stationId: id, timestamp: new Date(NOW - ageMin * 60_000),
    windSpeed: msFromKt(kt), windGust: gustKt == null ? null : msFromKt(gustKt), windDirection: 228,
    temperature: 10, humidity: 90, precipitation: null, solarRadiation: null, pressure: 1006, dewPoint: 9,
  };
}

const RIB_ST = { id: 'aemet_1701X', name: 'RIBADAVIA', lat: 42.30, lon: -8.1292, altitude: 114, source: 'aemet', tempOnly: false } as NormalizedStation;
const row = (rd: NormalizedReading, distKm = 1.7, altitude: number | null = 114, name = 'RIBADAVIA') =>
  ({ reading: rd, distKm, station: { name, altitude } });

beforeEach(() => __resetHourlyOutlivedMemoryForTests());

describe('lateHourlyGust', () => {
  it('names the hourly gust the shown gust cannot take (19-dic, 11:00: 40 kt over 16)', () => {
    const g = lateHourlyGust([row(reading('aemet_1701X', 16.3, 40.2, 100))], 23, NOW, 250);
    expect(g).not.toBeNull();
    expect(g!.kt).toBeCloseTo(40.2, 1);
    expect(g!.stationName).toBe('RIBADAVIA');
  });

  it('says nothing while the reading is young enough to be the shown gust', () => {
    expect(lateHourlyGust([row(reading('aemet_1701X', 16, 40, 50))], null, NOW, 250)).toBeNull();
  });

  it('says nothing after three hours', () => {
    expect(lateHourlyGust([row(reading('aemet_1701X', 16, 40, 190))], null, NOW, 250)).toBeNull();
  });

  it('says nothing when it is not above the gust already shown', () => {
    expect(lateHourlyGust([row(reading('aemet_1701X', 16, 30, 100))], 30, NOW, 250)).toBeNull();
  });

  it('only for hourly networks, near the water and with a sane gust', () => {
    expect(lateHourlyGust([row(reading('mg_19032', 16, 40, 100))], null, NOW, 250)).toBeNull();
    expect(lateHourlyGust([row(reading('aemet_1701X', 16, 40, 100), 12)], null, NOW, 250)).toBeNull();
    expect(lateHourlyGust([row(reading('aemet_1701X', 16, 40, 100), 1.7, 600)], null, NOW, 250)).toBeNull();
    expect(lateHourlyGust([row(reading('aemet_1701X', 1, 40, 100))], null, NOW, 250)).toBeNull();
    expect(lateHourlyGust([row(reading('aemet_1701X', 16, null, 100))], null, NOW, 250)).toBeNull();
  });
});

describe('lateGustText', () => {
  it('says the gust, the station and the hour it closes, briefly', () => {
    const end = new Date('2026-12-19T10:00:00Z').getTime(); // 11:00 in Madrid
    expect(lateGustText({ kt: 40.2, stationName: 'RIBADAVIA', hourEndMs: end })).toBe('racha 40 en Ribadavia (10-11 h)');
    expect(lateGustText({ kt: 29.6, stationName: 'VIGO AEROPUERTO', hourEndMs: end })).toBe('racha 30 en Vigo Aeropuerto (10-11 h)');
  });

  it('crosses midnight', () => {
    const end = new Date('2026-12-19T23:00:00Z').getTime(); // 00:00 in Madrid
    expect(lateGustText({ kt: 20, stationName: 'RIBADAVIA', hourEndMs: end })).toBe('racha 20 en Ribadavia (23-0 h)');
  });
});

describe('Castrelo carries it on its score, and it decides nothing', () => {
  it('the score names Ribadavia\'s gust while the shown gust stays with fresh stations', () => {
    const prado = { id: 'mg_19032', name: 'Prado', lat: 42.32, lon: -8.10, altitude: 120, source: 'meteogalicia', tempOnly: false } as NormalizedStation;
    const stations = [RIB_ST, prado];
    const readings = new Map([
      ['aemet_1701X', reading('aemet_1701X', 16.3, 40.2, 100)],
      ['mg_19032', reading('mg_19032', 6, 14, 5)],
    ]);
    const s = scoreAllSpots([castrelo], stations, readings, []).get('castrelo')!;
    expect(s.lateHourlyGust?.kt).toBeCloseTo(40.2, 1);
    expect(s.gustKt ?? 0).toBeLessThan(20);
  });
});
