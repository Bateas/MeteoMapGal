/**
 * The list our server keeps says, per station, whether any recent reading carried wind. For
 * Netatmo that is the only way left to tell a station without its anemometer module, once the
 * browser stops asking Netatmo itself.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchListedStations } from './stationListClient';

const row = (station_id: string, source: string, extra: Record<string, unknown> = {}) => ({
  station_id, source, name: station_id, lat: 42.2, lon: -8.7, altitude: 10, seen_min_ago: 30, ...extra,
});

function serve(stations: unknown[]) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ count: stations.length, stations }))));
}

afterEach(() => vi.unstubAllGlobals());

describe('fetchListedStations — wind flag', () => {
  it('marks a Netatmo without wind (or with no recent reading) as temperature-only', async () => {
    serve([
      row('nt_wind01', 'netatmo', { has_wind: true }),
      row('nt_temp01', 'netatmo', { has_wind: false }),
      row('nt_quiet1', 'netatmo', { has_wind: null }),
    ]);
    const got = await fetchListedStations('netatmo');
    expect(got?.map((s) => [s.id, s.tempOnly])).toEqual([
      ['nt_wind01', false],
      ['nt_temp01', true],
      ['nt_quiet1', true],
    ]);
  });

  it('leaves the flag unset when the server does not send it (older server)', async () => {
    serve([row('nt_wind01', 'netatmo')]);
    const got = await fetchListedStations('netatmo');
    expect(got?.[0].tempOnly).toBeUndefined();
  });

  it('does not touch other networks: an AEMET station without wind keeps its place', async () => {
    serve([row('aemet_1484C', 'aemet', { has_wind: false })]);
    const got = await fetchListedStations('aemet');
    expect(got?.[0].tempOnly).toBeUndefined();
  });
});

describe('fetchListedStations — how long a station stays on the list', () => {
  it('three hours for the networks whose stations come and go, three days for MeteoGalicia', async () => {
    serve([
      row('aemet_old', 'aemet', { seen_min_ago: 181 }), row('aemet_ok', 'aemet', { seen_min_ago: 180 }),
      row('mg_outage', 'meteogalicia', { seen_min_ago: 1500 }), row('mg_ok', 'meteogalicia', { seen_min_ago: 4320 }),
      row('mg_gone', 'meteogalicia', { seen_min_ago: 4321 }),
    ]);
    expect((await fetchListedStations())?.map((s) => s.id)).toEqual(['aemet_ok', 'mg_outage', 'mg_ok']);
  });

  it('keeps the province of a MeteoGalicia station, as its own list did', async () => {
    serve([row('mg_10045', 'meteogalicia', { province: 'A Coruña' }), row('mg_2', 'meteogalicia', { province: null })]);
    expect((await fetchListedStations('meteogalicia'))?.map((s) => s.province)).toEqual(['A Coruña', undefined]);
  });
});
