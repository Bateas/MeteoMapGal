// One anemometer published by two networks counts once (config/stationCopies.ts).
// 19-dic: Nigrán-Panasco reached O Vao both as MeteoClimatic (preferred there) and as MeteoGalicia.
import { describe, it, expect } from 'vitest';
import { scoreAllSpots } from './spotScoringEngine';
import { STATION_COPIES, primaryOfCopy, keepOnePerInstrument, instrumentExcluded } from '../config/stationCopies';
import type { NormalizedStation, NormalizedReading } from '../types/station';
import { RIAS_SPOTS } from '../config/spots';

const vao = RIAS_SPOTS.find((s) => s.id === 'vao')!;
const [lon, lat] = vao.center;
const msFromKt = (kt: number) => kt / 1.94384;

function station(id: string, dLat: number, dLon: number, source: NormalizedStation['source']): NormalizedStation {
  return { id, name: id, lat: lat + dLat, lon: lon + dLon, altitude: 20, source, tempOnly: false };
}

function reading(id: string, kt: number, dir: number, ageMin: number): NormalizedReading {
  return {
    stationId: id, timestamp: new Date(Date.now() - ageMin * 60_000),
    windSpeed: msFromKt(kt), windGust: null, windDirection: dir,
    temperature: 12, humidity: 80, precipitation: null, solarRadiation: null, pressure: 1010, dewPoint: 9,
  };
}

const MC = 'mc_ESGAL3600000036350C';
const MG = 'mg_10515';

function score(entries: { st: NormalizedStation; rd: NormalizedReading }[]) {
  return scoreAllSpots([vao], entries.map((e) => e.st), new Map(entries.map((e) => [e.st.id, e.rd])), []).get('vao')!;
}

const ids = (s: ReturnType<typeof score>) => s.wind!.contributions.map((c) => c.name);

describe('STATION_COPIES', () => {
  it('names a primary for each copy, never a copy of a copy, never itself', () => {
    for (const [copy, primary] of Object.entries(STATION_COPIES)) {
      expect(primary).not.toBe(copy);
      expect(STATION_COPIES[primary]).toBeUndefined();
    }
  });

  it('pairs MeteoGalicia with MeteoClimatic only', () => {
    for (const [copy, primary] of Object.entries(STATION_COPIES)) {
      expect([copy.split('_')[0], primary.split('_')[0]].sort()).toEqual(['mc', 'mg']);
    }
  });

  it('keeps Nigrán-Panasco on the MeteoClimatic id the spot configuration already names', () => {
    expect(primaryOfCopy(MG)).toBe(MC);
    expect(vao.preferredStations).toContain(MC);
    expect(primaryOfCopy(MC)).toBeNull();
  });
});

describe('O Vao: Nigrán-Panasco under two networks', () => {
  const other = { st: station('mg_other', 0.03, 0.02, 'meteogalicia'), rd: reading('mg_other', 10, 250, 5) };

  it('counts the instrument once when both copies arrive', () => {
    const s = score([
      { st: station(MC, -0.02, 0.01, 'meteoclimatic'), rd: reading(MC, 18, 260, 10) },
      { st: station(MG, -0.0195, 0.0105, 'meteogalicia'), rd: reading(MG, 18, 260, 5) },
      other,
    ]);
    expect(ids(s)).toContain(MC);
    expect(ids(s)).not.toContain(MG);
  });

  it('lets the copy stand in when the primary is stale', () => {
    const s = score([
      { st: station(MC, -0.02, 0.01, 'meteoclimatic'), rd: reading(MC, 18, 260, 300) },
      { st: station(MG, -0.0195, 0.0105, 'meteogalicia'), rd: reading(MG, 18, 260, 5) },
      other,
    ]);
    expect(ids(s)).not.toContain(MC);
    expect(ids(s)).toContain(MG);
  });

  it('lets the copy stand in when the primary is missing', () => {
    const s = score([{ st: station(MG, -0.0195, 0.0105, 'meteogalicia'), rd: reading(MG, 18, 260, 5) }, other]);
    expect(ids(s)).toContain(MG);
  });
});

describe('keepOnePerInstrument', () => {
  const T = Date.UTC(2026, 11, 19, 12, 0);
  const cadence = (id: string) => (id.startsWith('mg_') ? 10 : 30);
  const row = (id: string, minAgo: number) => ({ id, t: T - minAgo * 60_000 });
  const keep = (rows: { id: string; t: number }[]) =>
    keepOnePerInstrument(rows, (r) => r.id, (r) => r.t, cadence).map((r) => r.id);

  it('keeps the primary when the copy is newer by less than a cycle of the primary', () => {
    expect(keep([row('mg_10514', 8), row('mc_ESGAL3600000036212A', 2)])).toEqual(['mg_10514']);
  });

  it('keeps the copy when it is newer by more than a cycle (a frozen MeteoGalicia station)', () => {
    expect(keep([row('mg_10514', 60), row('mc_ESGAL3600000036212A', 5)])).toEqual(['mc_ESGAL3600000036212A']);
  });

  it('keeps the input order and leaves other stations alone', () => {
    expect(keep([row('mg_x', 1), row('mc_ESGAL3600000036212A', 2), row('mg_10514', 3), row('mg_y', 4)]))
      .toEqual(['mg_x', 'mg_10514', 'mg_y']);
  });
});

describe('instrumentExcluded', () => {
  it('excludes both ids of an instrument when the spot names either of them', () => {
    expect(instrumentExcluded('mc_ESGAL3600000036212A', new Set(['mg_10514']))).toBe(true);
    expect(instrumentExcluded('mg_10514', new Set(['mc_ESGAL3600000036212A']))).toBe(true);
    expect(instrumentExcluded('mg_10514', new Set(['mg_10514']))).toBe(true);
    expect(instrumentExcluded('mg_10516', new Set(['mg_10514']))).toBe(false);
    expect(instrumentExcluded('mg_10514', new Set())).toBe(false);
  });
});
