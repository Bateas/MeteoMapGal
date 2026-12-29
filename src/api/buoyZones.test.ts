import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ALL_BUOY_STATIONS, NORTH_BUOY_STATIONS, RIAS_BUOY_STATIONS, BUOY_COORDS_MAP,
  buoyStationsForSector, sectorHasBuoys, fetchStoredBuoys,
} from './buoyClient';
import { ALL_SECTORS, WHOLE_SECTOR_ID } from '../config/sectors';
import { SCORING_BUOY_IDS } from '../../ingestor/latestRows';

afterEach(() => { vi.restoreAllMocks(); });

describe('which buoys each zone shows', () => {
  it('the Rías keep exactly their own, and no buoy of the north', () => {
    expect(buoyStationsForSector('rias')).toBe(RIAS_BUOY_STATIONS);
    const north = new Set(NORTH_BUOY_STATIONS.map((s) => s.id));
    expect(RIAS_BUOY_STATIONS.some((s) => north.has(s.id))).toBe(false);
  });

  it('all Galicia shows every one; an inland zone, none', () => {
    expect(buoyStationsForSector(WHOLE_SECTOR_ID)).toEqual(ALL_BUOY_STATIONS);
    expect(sectorHasBuoys('embalse')).toBe(false);
    expect(sectorHasBuoys('norte')).toBe(false);
    expect(sectorHasBuoys(null)).toBe(false);
    expect(sectorHasBuoys('nope')).toBe(false);
  });

  it('a zone of the north shows the buoys that name it', () => {
    expect(buoyStationsForSector('artabro').map((s) => s.name)).toContain('Langosteira (boya)');
    expect(buoyStationsForSector('marina').map((s) => s.id).sort()).toEqual([2244, 3210]);
    expect(buoyStationsForSector('artabro').some((s) => s.id === 2244)).toBe(false);
  });

  it('every buoy of the north names a zone that exists, has its place on the map and a unique id', () => {
    const zones = new Set(ALL_SECTORS.map((s) => s.id));
    for (const s of NORTH_BUOY_STATIONS) {
      expect(s.sectors.length, s.name).toBeGreaterThan(0);
      for (const z of s.sectors) expect(zones.has(z), `${s.name} → ${z}`).toBe(true);
      expect(BUOY_COORDS_MAP.get(s.id), s.name).toEqual({ lat: s.lat, lon: s.lon });
      expect(s.lat, s.name).toBeGreaterThan(42.9); // north of Muros
    }
    expect(new Set(ALL_BUOY_STATIONS.map((s) => s.id)).size).toBe(ALL_BUOY_STATIONS.length);
  });

  it('the server scores, alerts and summarises with the buoys of the Rías only', () => {
    expect([...SCORING_BUOY_IDS].sort()).toEqual(RIAS_BUOY_STATIONS.map((s) => s.id).sort());
    for (const s of NORTH_BUOY_STATIONS) expect(SCORING_BUOY_IDS).not.toContain(s.id);
  });
});

describe('what our API answers is cut to the buoys asked for', () => {
  const row = (station_id: number) => ({ station_id, station_name: `b${station_id}`, time: new Date().toISOString(), source: 'portus' });
  const answer = () => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
    JSON.stringify({ readings: [row(3221), row(2244), row(1239)] }), { status: 200, headers: { 'content-type': 'application/json' } },
  ));

  it('by default only the Rías: nothing that scores with buoys hears another zone', async () => {
    answer();
    expect((await fetchStoredBuoys()).map((b) => b.stationId)).toEqual([3221]);
  });

  it('a zone of the north gets its own, all Galicia every one', async () => {
    answer();
    expect((await fetchStoredBuoys(buoyStationsForSector('marina'))).map((b) => b.stationId)).toEqual([2244]);
    answer();
    expect((await fetchStoredBuoys(buoyStationsForSector(WHOLE_SECTOR_ID))).map((b) => b.stationId).sort()).toEqual([1239, 2244, 3221]);
  });
});
