/**
 * MeteoGalicia's stations come from the list our server keeps. On 1-jan-2027 MeteoGalicia's own list answered
 * with an error page: every visitor asked it, and the map lost its 34 stations of Rías Baixas while our server
 * was still getting their readings.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NormalizedStation } from '../types/station';

vi.mock('./aemetClient', () => ({ fetchStationInventory: vi.fn(async () => []) }));
vi.mock('./aemetFromApi', () => ({ fetchListedAemetStations: vi.fn(async () => []) }));
vi.mock('./meteogaliciaClient', () => ({ fetchStationList: vi.fn(async () => []) }));
vi.mock('./meteoclimaticClient', () => ({ fetchMeteoclimaticFeed: vi.fn(async () => []) }));
vi.mock('./wundergroundClient', () => ({
  fetchWUNearbyStations: vi.fn(async () => []),
  fetchWUStationsFromApi: vi.fn(async () => []),
}));
vi.mock('./netatmoClient', () => ({
  fetchNetatmoStations: vi.fn(async () => []),
  netatmoStationsInRadius: vi.fn(() => []),
  NETATMO_DIRECT: false,
}));
vi.mock('./stationListClient', () => ({ fetchListedStations: vi.fn(async () => null) }));
vi.mock('./ipmaClient', () => ({ fetchIpmaNearby: vi.fn(async () => ({ stations: [], readings: [] })) }));
vi.mock('./skyxClient', () => ({ fetchSkyXData: vi.fn(async () => ({ station: null, reading: null })) }));

import { discoverStations, clearSectorStationsCache } from './stationDiscovery';
import { fetchListedStations } from './stationListClient';
import { fetchStationList } from './meteogaliciaClient';
import { fetchListedAemetStations } from './aemetFromApi';

const rias = { center: [-8.68, 42.3] as [number, number], radiusKm: 40, meteoclimaticRegions: [], sectorId: 'rias' };
const mg = (n: number, lat: number, lon: number): NormalizedStation =>
  ({ id: `mg_${n}`, source: 'meteogalicia', name: `Estación ${n}`, lat, lon, altitude: 20, province: 'Pontevedra' });
const ids = (s: NormalizedStation[]) => s.filter((x) => x.source === 'meteogalicia').map((x) => x.id);

describe('MeteoGalicia discovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSectorStationsCache();
  });

  it('takes them from our list and does not ask MeteoGalicia, even with its own list broken', async () => {
    vi.mocked(fetchListedStations).mockImplementation(async (source) =>
      source === 'meteogalicia' ? [mg(1, 42.25, -8.7), mg(2, 42.35, -8.6), mg(3, 43.3, -8.4)] : null);
    vi.mocked(fetchStationList).mockRejectedValue(new SyntaxError('Unexpected token <'));
    expect(ids(await discoverStations(rias))).toEqual(['mg_1', 'mg_2']); // the third one is in A Coruña
    expect(fetchStationList).not.toHaveBeenCalled();
  });

  it('asks MeteoGalicia only when our list cannot be read', async () => {
    vi.mocked(fetchListedStations).mockResolvedValue(null);
    vi.mocked(fetchStationList).mockResolvedValue([
      { idEstacion: 9, estacion: 'Vigo', lat: 42.24, lon: -8.63, altitude: 40, provincia: 'Pontevedra', concello: 'Vigo' },
    ] as never);
    expect(ids(await discoverStations(rias))).toEqual(['mg_9']);
  });

  it('both broken: the rest of the networks still come', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(fetchListedStations).mockImplementation(async (source) =>
      source === 'ipma' ? [{ id: 'ipma_1', source: 'ipma', name: 'Valença', lat: 42.03, lon: -8.63, altitude: 0 }] : null);
    vi.mocked(fetchStationList).mockRejectedValue(new Error('down'));
    const got = await discoverStations(rias);
    expect(ids(got)).toEqual([]);
    expect(got.map((s) => s.id)).toContain('ipma_1');
  });
});

describe('how long a run is kept', () => {
  const aemet: NormalizedStation = { id: 'aemet_1484C', source: 'aemet', name: 'Pontevedra', lat: 42.43, lon: -8.61, altitude: 108 };
  const runs = () => vi.mocked(fetchListedAemetStations).mock.calls.length;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.clearAllMocks();
    clearSectorStationsCache();
    vi.mocked(fetchListedStations).mockImplementation(async (source) => (source === 'meteogalicia' ? [mg(1, 42.25, -8.7)] : null));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('with AEMET and MeteoGalicia in it, an hour', async () => {
    vi.mocked(fetchListedAemetStations).mockResolvedValue([aemet]);
    await discoverStations(rias);
    vi.setSystemTime(Date.now() + 59 * 60_000);
    await discoverStations(rias);
    expect(runs()).toBe(1);
  });

  it('without one of them, five minutes: the network is back on the map soon after it returns', async () => {
    vi.mocked(fetchListedAemetStations).mockResolvedValue([]);
    await discoverStations(rias);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    expect((await discoverStations(rias)).map((s) => s.source)).toEqual(['meteogalicia']);
    expect(runs()).toBe(1);
    vi.mocked(fetchListedAemetStations).mockResolvedValue([aemet]);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await discoverStations(rias)).map((s) => s.source).sort()).toEqual(['aemet', 'meteogalicia']);
  });
});
