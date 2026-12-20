// A 10-minute station that drops to one reading an hour (noteReadingTimes / inHourlyMode).
// Night of 18-dic: A Lanzada (mg_19069) sent once an hour for 16 hours and the 40-min gate counted it
// about 25 minutes of each hour; the spot showed «BUENO 13-14 kt» with 21-24 measured.
import { describe, it, expect, beforeEach } from 'vitest';
import {
  scoreAllSpots, noteReadingTimes, inHourlyMode, staleGateForStation, staleGateMinFor,
  HOURLY_MODE_GATE_MIN, __resetStationCadenceForTests, __resetHourlyOutlivedMemoryForTests,
} from './spotScoringEngine';
import type { NormalizedStation, NormalizedReading } from '../types/station';
import { RIAS_SPOTS } from '../config/spots';

const lanzada = RIAS_SPOTS.find((s) => s.id === 'lanzada')!;
const [lon, lat] = lanzada.center;
const msFromKt = (kt: number) => kt / 1.94384;
const H = 3_600_000;

function rd(id: string, kt: number, atMs: number): NormalizedReading {
  return {
    stationId: id, timestamp: new Date(atMs), windSpeed: msFromKt(kt), windGust: null, windDirection: 220,
    temperature: 12, humidity: 85, precipitation: null, solarRadiation: null, pressure: 1000, dewPoint: 9,
  };
}
const st = (id: string, dLat: number, source: NormalizedStation['source']): NormalizedStation =>
  ({ id, name: id, lat: lat + dLat, lon, altitude: 10, source, tempOnly: false });

beforeEach(() => { __resetStationCadenceForTests(); __resetHourlyOutlivedMemoryForTests(); });

describe('hourly mode of a 10-minute station', () => {
  it('a reading an hour after the one before puts it in hourly mode: gate 90 min, not 40', () => {
    const t0 = Date.parse('2026-12-18T19:00:00Z');
    noteReadingTimes(new Map([['mg_19069', rd('mg_19069', 21, t0)]]), t0 + 15 * 60_000);
    expect(inHourlyMode('mg_19069')).toBe(false);
    noteReadingTimes(new Map([['mg_19069', rd('mg_19069', 22, t0 + H)]]), t0 + H + 15 * 60_000);
    expect(inHourlyMode('mg_19069')).toBe(true);
    expect(staleGateMinFor('mg_19069')).toBe(40);
    expect(staleGateForStation('mg_19069')).toBe(HOURLY_MODE_GATE_MIN);
  });

  it('the next 10-minute reading ends it', () => {
    const t0 = Date.parse('2026-12-19T08:00:00Z');
    noteReadingTimes(new Map([['mg_19069', rd('mg_19069', 21, t0)]]), t0);
    noteReadingTimes(new Map([['mg_19069', rd('mg_19069', 21, t0 + H)]]), t0 + H);
    noteReadingTimes(new Map([['mg_19069', rd('mg_19069', 20, t0 + H + 10 * 60_000)]]), t0 + H + 12 * 60_000);
    expect(inHourlyMode('mg_19069')).toBe(false);
    expect(staleGateForStation('mg_19069')).toBe(40);
  });

  it('the same reading seen again does not count as a gap; a long silence is not hourly', () => {
    const t0 = Date.parse('2026-12-18T10:00:00Z');
    noteReadingTimes(new Map([['mg_1', rd('mg_1', 10, t0)]]), t0);
    noteReadingTimes(new Map([['mg_1', rd('mg_1', 10, t0)]]), t0 + 50 * 60_000);
    expect(inHourlyMode('mg_1')).toBe(false);
    noteReadingTimes(new Map([['mg_1', rd('mg_1', 10, t0 + 3 * H)]]), t0 + 3 * H);
    expect(inHourlyMode('mg_1')).toBe(false);
  });

  it('hourly networks keep their own gate', () => {
    const t0 = Date.parse('2026-12-18T10:00:00Z');
    noteReadingTimes(new Map([['aemet_1701X', rd('aemet_1701X', 10, t0)]]), t0);
    noteReadingTimes(new Map([['aemet_1701X', rd('aemet_1701X', 10, t0 + H)]]), t0 + H);
    expect(inHourlyMode('aemet_1701X')).toBe(false);
    expect(staleGateForStation('aemet_1701X')).toBe(staleGateMinFor('aemet_1701X'));
  });
});

describe('A Lanzada, night of 18-dic: the station keeps counting through its hour', () => {
  it('a 55-min-old reading of a station in hourly mode stays in the consensus', () => {
    const stations = [st('mg_19069', 0.005, 'meteogalicia'), st('mc_test1', -0.01, 'meteoclimatic'), st('mc_test2', 0.012, 'meteoclimatic')];
    const t0 = Date.now() - H - 55 * 60_000; // two hourly readings; the newest is 55 min old now
    // First pass: the earlier hourly reading (noted when it was fresh).
    noteReadingTimes(new Map([['mg_19069', rd('mg_19069', 22, t0)]]), t0 + 15 * 60_000);
    const readings = new Map<string, NormalizedReading>([
      ['mg_19069', rd('mg_19069', 22, t0 + H)],
      ['mc_test1', rd('mc_test1', 13, Date.now() - 10 * 60_000)],
      ['mc_test2', rd('mc_test2', 14, Date.now() - 12 * 60_000)],
    ]);
    const s = scoreAllSpots([lanzada], stations, readings, []).get('lanzada')!;
    expect(s.wind?.contributions?.some((c) => c.name === 'mg_19069')).toBe(true);

    // Without the earlier reading the engine does not know it is hourly: 55 min is past the 40-min gate.
    __resetStationCadenceForTests();
    const s2 = scoreAllSpots([lanzada], stations, readings, []).get('lanzada')!;
    expect(s2.wind?.contributions?.some((c) => c.name === 'mg_19069')).toBe(false);
  });
});
