import { describe, it, expect, vi, beforeEach } from 'vitest';
import { aemetFromRows, fetchAemetFromApi, __clearAemetFromApiForTests, __clearAemetFromApiForTestsKeepingLast } from './aemetFromApi';
import { fetchLatestReadings, type HistoryReading } from './historyClient';
import { fetchListedStations } from './stationListClient';

vi.mock('./stationListClient', () => ({ fetchListedStations: vi.fn() }));
vi.mock('./historyClient', async (original) => ({ ...(await original<typeof import('./historyClient')>()), fetchLatestReadings: vi.fn() }));
import type { NormalizedStation } from '../types/station';

const row = (id: string, extra: Partial<HistoryReading> = {}): HistoryReading => ({
  time: '2026-10-21T10:00:00+00', station_id: id, source: 'aemet',
  temperature: 15, humidity: 80, wind_speed: 3, wind_gust: 5, wind_dir: 250,
  pressure: 1012, dew_point: 11, precip: 0, solar_rad: null, ...extra,
});
const st = (id: string, name: string): NormalizedStation => ({ id, source: 'aemet', name, lat: 43, lon: -8.4, altitude: 50 });

describe('aemetFromRows', () => {
  it('keeps only the sector stations as readings', () => {
    const out = aemetFromRows([row('aemet_1484C'), row('aemet_1690A')], null, new Set(['aemet_1484C']));
    expect(out.readings.map((r) => r.stationId)).toEqual(['aemet_1484C']);
  });

  it('takes visibility from the regional stations, outside the sector too, with their position', () => {
    const out = aemetFromRows(
      [row('aemet_1400', { visibility: 0.4 }), row('aemet_1484C', { visibility: 12 }), row('aemet_9999', { visibility: 1 })],
      [st('aemet_1400', 'Fisterra'), st('aemet_1484C', 'Pontevedra')],
      new Set(['aemet_1484C']),
    );
    expect(out.visibility.map((v) => [v.stationId, v.name, v.visibility])).toEqual([
      ['aemet_1400', 'Fisterra', 0.4], ['aemet_1484C', 'Pontevedra', 12],
    ]);
    expect(out.readings[0].visibility).toBe(12);
  });

  it('drops visibility it cannot place or that is out of range', () => {
    const out = aemetFromRows([row('aemet_1351', { visibility: 2 }), row('aemet_1428', { visibility: 80 })], [st('aemet_1428', 'Santiago')], new Set());
    expect(out.visibility).toEqual([]);
  });
});

describe('fetchAemetFromApi, when the list of stations does not arrive', () => {
  const rows = [row('aemet_1400', { visibility: 0.4 }), row('aemet_1484C', { visibility: 12 })];
  const list = [st('aemet_1400', 'Fisterra'), st('aemet_1484C', 'Pontevedra')];
  const sector = new Set(['aemet_1484C']);

  beforeEach(() => {
    __clearAemetFromApiForTests();
    vi.mocked(fetchLatestReadings).mockReset().mockResolvedValue(rows);
    vi.mocked(fetchListedStations).mockReset();
  });

  it('without positions it says it cannot tell the visibility (null), and the readings still arrive', async () => {
    vi.mocked(fetchListedStations).mockResolvedValue(null);
    const out = await fetchAemetFromApi(sector);
    expect(out.visibility).toBeNull();
    expect(out.readings.map((r) => r.stationId)).toEqual(['aemet_1484C']);
  });

  it('a failed list is not kept for an hour: the next poll asks again and gets it', async () => {
    vi.mocked(fetchListedStations).mockResolvedValueOnce(null).mockResolvedValueOnce(list);
    expect((await fetchAemetFromApi(sector)).visibility).toBeNull();
    const second = await fetchAemetFromApi(sector);
    expect(second.visibility?.map((v) => v.stationId)).toEqual(['aemet_1400', 'aemet_1484C']);
    expect(fetchListedStations).toHaveBeenCalledTimes(2);
  });

  it('a list that arrived is kept: one request serves the next polls', async () => {
    vi.mocked(fetchListedStations).mockResolvedValue(list);
    await fetchAemetFromApi(sector);
    await fetchAemetFromApi(sector);
    expect(fetchListedStations).toHaveBeenCalledTimes(1);
  });

  it('once a list arrived, a later failure or a rejected request uses that one', async () => {
    vi.mocked(fetchListedStations).mockResolvedValueOnce(list);
    await fetchAemetFromApi(sector);
    __clearAemetFromApiForTestsKeepingLast();
    vi.mocked(fetchListedStations).mockResolvedValueOnce(null);
    expect((await fetchAemetFromApi(sector)).visibility).toHaveLength(2);
    vi.mocked(fetchListedStations).mockRejectedValueOnce(new Error('network'));
    expect((await fetchAemetFromApi(sector)).visibility).toHaveLength(2);
  });
});
