import { describe, it, expect } from 'vitest';
import { silentPreferredStations } from './silentStations';
import type { NormalizedStation, NormalizedReading } from '../types/station';

const NOW = Date.UTC(2026, 11, 19, 9, 30); // 10:30 in Madrid
const st = (id: string, name: string, tempOnly = false) =>
  ({ id, name, lat: 42.2, lon: -8.9, altitude: 20, source: 'meteogalicia', tempOnly }) as NormalizedStation;
const rd = (id: string, minAgo: number) =>
  ({ stationId: id, timestamp: new Date(NOW - minAgo * 60_000), windSpeed: 5, windGust: null, windDirection: 250,
    temperature: 12, humidity: 80, precipitation: null, solarRadiation: null, pressure: 1006, dewPoint: 9 }) as NormalizedReading;

describe('silentPreferredStations', () => {
  const stations = [st('mg_10125', 'Illas Cíes'), st('mg_10154', 'O Viso'), st('mg_temp', 'Solo temperatura', true)];

  it('names a preferred station silent for 3 h or more, with the hour it stopped (19-dic: Cíes from 04:00)', () => {
    const out = silentPreferredStations(['mg_10125', 'mg_10154'], stations, new Map([['mg_10125', rd('mg_10125', 390)], ['mg_10154', rd('mg_10154', 10)]]), NOW);
    expect(out).toEqual([{ id: 'mg_10125', name: 'Illas Cíes', label: 'sin dato desde las 04:00' }]);
  });

  it('says nothing for a station that is only late (under 3 h)', () => {
    expect(silentPreferredStations(['mg_10125'], stations, new Map([['mg_10125', rd('mg_10125', 120)]]), NOW)).toEqual([]);
  });

  it('a known station with no reading at all is «sin dato»', () => {
    expect(silentPreferredStations(['mg_10154'], stations, new Map(), NOW)).toEqual([{ id: 'mg_10154', name: 'O Viso', label: 'sin dato' }]);
  });

  it('skips stations the map does not know and temperature-only ones', () => {
    expect(silentPreferredStations(['mg_unknown', 'mg_temp'], stations, new Map(), NOW)).toEqual([]);
    expect(silentPreferredStations(undefined, stations, new Map(), NOW)).toEqual([]);
  });
});
