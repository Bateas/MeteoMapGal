import { describe, it, expect } from 'vitest';
import {
  assessStrongWind, windAlertDue, formatWindSafetyMessage, episodesFromSends, reopenFromHistory, windLogDue, windLogState, WIND_LOG_HEARTBEAT_MS,
  WIND_EPISODE_GAP_MS, windAreaOf, windMaxAgeMin, safetySpots, SINGLE_SOURCE_GUST_STATIONS, type SafetySpot, type WindArea,
} from './windSafetyLogic';
import type { BuoyWind, StationReading } from './analyzerLogic';

const KT = 1 / 1.94384; // kt → m/s, the unit the rows arrive in
const NOW = Date.UTC(2026, 8, 29, 9, 0);
const recent = new Date(NOW - 10 * 60_000);

const SPOTS: SafetySpot[] = [
  { id: 'lanzada', name: 'A Lanzada', lat: 42.4493, lon: -8.8795, sector: 'rias' },
  { id: 'surf-lanzada', name: 'Lanzada Surf', lat: 42.448, lon: -8.876, sector: 'rias' },
  { id: 'limens', name: 'Liméns', lat: 42.2575, lon: -8.8143, sector: 'rias' },
  { id: 'castrelo', name: 'Castrelo', lat: 42.2991, lon: -8.1087, sector: 'embalse' },
];

function station(name: string, lat: number, lon: number, meanKt: number, gustKt: number, extra: Partial<StationReading> = {}): StationReading {
  return {
    station_id: `mg_${name}`, name, latitude: lat, longitude: lon, altitude: 20, time: recent,
    wind_speed: meanKt * KT, wind_gust: gustKt * KT, wind_dir: 190, temperature: 18, humidity: 90, ...extra,
  };
}

function buoy(id: number, name: string, lat: number, lon: number, meanKt: number, gustKt: number): BuoyWind {
  return { station_id: id, station_name: name, lat, lon, time: recent, wind_speed: meanKt * KT, wind_gust: gustKt * KT, wind_dir: 190 };
}

const inArea = (area: WindArea, readings: StationReading[], buoys: BuoyWind[] = []) =>
  assessStrongWind(SPOTS, readings, buoys, NOW).find((a) => a.area === area)!;
/** Ons and A Lanzada: the Pontevedra area. */
const rias = (readings: StationReading[], buoys: BuoyWind[] = []) => inArea('pontevedra', readings, buoys);
const names = (a: { evidence: { name: string }[] }) => a.evidence.map((e) => e.name);

describe('assessStrongWind — measured gusts, two sources, near a spot', () => {
  it('the front of 29-sep: Ons and Cabo Udra with 44 kt gusts is PELIGRO, one message per area with its own stations', () => {
    const all = assessStrongWind(SPOTS,
      [station('Ons', 42.38, -8.93, 29, 44, { station_id: 'mg_10126' }), station('Cabo Udra', 42.34, -8.83, 28, 44)],
      [buoy(4272, 'Ons', 42.38, -8.94, 29, 43)], NOW);
    const pv = all.find((a) => a.area === 'pontevedra')!;
    expect(pv.level).toBe('peligro');
    expect(names(pv)).toEqual(['Ons']);
    expect(pv.spots).toEqual(['A Lanzada']); // Lanzada Surf is the same place, named once
    const vigo = all.find((a) => a.area === 'vigo')!;
    expect(vigo.level).toBe('peligro');
    expect(names(vigo)).toEqual(['Cabo Udra']);
    expect(vigo.spots).toEqual(['Liméns']);
  });

  it('the two sources are counted over all the Rías; an area alone with one still gets its message (24-nov: Sálvora and Ons)', () => {
    const pv = rias([station('Ons', 42.38, -8.93, 24, 36)]);
    expect(pv.level).toBeNull();
    const all = assessStrongWind(SPOTS, [station('Ons', 42.38, -8.93, 24, 36), station('Vigo-Navia', 42.214, -8.756, 26, 38)], [], NOW);
    expect(all.find((a) => a.area === 'pontevedra')!.level).toBe('aviso');
    expect(all.find((a) => a.area === 'vigo')!.level).toBe('aviso');
  });

  it('peligro reaches an area only with a peligro gust of its own', () => {
    const all = assessStrongWind(SPOTS, [
      station('Ons', 42.38, -8.93, 30, 45), station('Sálvora', 42.46, -8.95, 30, 44), station('Vigo-Navia', 42.214, -8.756, 26, 37),
    ], [], NOW);
    expect(all.find((a) => a.area === 'pontevedra')!.level).toBe('peligro');
    expect(all.find((a) => a.area === 'vigo')!.level).toBe('aviso');
  });

  describe('one anemometer is one source, also under two networks (config/stationCopies.ts)', () => {
    // Vigo-Navia reaches us as MeteoGalicia and as MeteoClimatic: two rows, one instrument.
    const navia = (extra: Partial<StationReading> = {}) => station('Vigo-Navia', 42.214, -8.756, 26, 38, { station_id: 'mg_10514', ...extra });
    const naviaMc = (extra: Partial<StationReading> = {}) => station('Vigo-Navia MC', 42.214, -8.757, 26, 38, { station_id: 'mc_ESGAL3600000036212A', ...extra });

    it('the two copies alone are not the two sources of an aviso', () => {
      expect(inArea('vigo', [navia(), naviaMc()]).level).toBeNull();
    });

    it('a second instrument still makes it', () => {
      const a = inArea('vigo', [navia(), naviaMc(), station('Cabo Udra', 42.34, -8.83, 24, 36)]);
      expect(a.level).toBe('aviso');
      expect(a.evidence.map((e) => e.name).sort()).toEqual(['Cabo Udra', 'Vigo-Navia']);
    });

    it('the copy speaks when it is newer by more than a cycle of the primary', () => {
      const a = inArea('vigo', [navia({ time: new Date(NOW - 40 * 60_000) }), naviaMc(), station('Cabo Udra', 42.34, -8.83, 24, 36)]);
      expect(a.evidence.map((e) => e.name).sort()).toEqual(['Cabo Udra', 'Vigo-Navia MC']);
    });
  });

  describe('one anemometer is one source (9-nov: «Ons» and «Boya Ons»)', () => {
    const ons = (extra: Partial<StationReading> = {}) => station('Ons', 42.38, -8.93, 27, 39, { station_id: 'mg_10126', ...extra });
    const onsCopy = buoy(4272, 'Ons', 42.38, -8.94, 27, 39);

    it('the station and its Puertos del Estado copy are not two sources', () => {
      const a = rias([ons()], [onsCopy]);
      expect(a.level).toBeNull();
      expect(a.evidence.map((e) => e.name)).toEqual(['Ons']);
    });

    it('a copy with the station silent counts once, and needs a second instrument like anything else', () => {
      expect(rias([], [onsCopy]).level).toBeNull();
      const a = rias([station('Cabo Udra', 42.34, -8.83, 28, 37)], [onsCopy]);
      expect(a.level).toBe('aviso');
      expect(names(a)).toEqual(['Boya Ons']); // Cabo Udra is near the Vigo spots, not these
      expect(names(inArea('vigo', [station('Cabo Udra', 42.34, -8.83, 28, 37)], [onsCopy]))).toEqual(['Cabo Udra']);
    });

    it('a real buoy still counts next to a station', () => {
      expect(rias([ons()], [buoy(2248, 'Cabo Silleiro', 42.13, -8.86, 28, 38)]).level).toBeNull(); // out of range of every spot
      expect(rias([ons()], [buoy(1255, 'Ribeira', 42.40, -8.92, 28, 38)]).level).toBe('aviso');
    });
  });

  it('two sources with 35-39 kt gusts is AVISO', () => {
    expect(rias([station('Ons', 42.38, -8.93, 24, 36), station('Cabo Udra', 42.34, -8.83, 22, 37)]).level).toBe('aviso');
  });

  it('one source is never enough, however strong', () => {
    const a = rias([station('Ons', 42.38, -8.93, 30, 45)]);
    expect(a.level).toBeNull();
    expect(a.evidence).toHaveLength(1);
  });

  it('a spike inside a weak mean does not count (wu_IMARN3, 39 kt gust in a 4 kt mean)', () => {
    const a = rias([station('Ons', 42.38, -8.93, 30, 45), station('Marin WU', 42.40, -8.70, 3.9, 39)]);
    expect(a.level).toBeNull();
  });

  it('a mountain station, or one of unknown altitude, measures the mountain, not the water', () => {
    expect(rias([station('Ons', 42.38, -8.93, 30, 45), station('Monte', 42.33, -8.80, 30, 44, { altitude: 600 })]).level).toBeNull();
    expect(rias([station('Ons', 42.38, -8.93, 30, 45), station('Sin cota', 42.33, -8.80, 30, 44, { altitude: null })]).level).toBeNull();
  });

  it('stale readings and sources far from every spot are left out', () => {
    const old = new Date(NOW - 120 * 60_000);
    expect(rias([station('Ons', 42.38, -8.93, 30, 45), station('Udra', 42.34, -8.83, 30, 44, { time: old })]).level).toBeNull();
    expect(rias([station('Ons', 42.38, -8.93, 30, 45), station('Lejos', 42.90, -9.30, 30, 44)]).level).toBeNull();
  });

  it('each sector is judged by its own spots', () => {
    const all = assessStrongWind(SPOTS, [station('Ons', 42.38, -8.93, 30, 45), station('Cabo Udra', 42.34, -8.83, 28, 44)], [], NOW);
    expect(all.find((a) => a.area === 'embalse')!.level).toBeNull();
  });
});

describe('windAlertDue — one message per episode, one more if it escalates', () => {
  it('announces the start, stays quiet while it lasts, speaks again on escalation', () => {
    const first = windAlertDue(undefined, 'aviso', NOW);
    expect(first.due).toBe(true);
    first.episode!.sentLevel = 'aviso'; // the caller records it after a successful send
    const again = windAlertDue(first.episode, 'aviso', NOW + 5 * 60_000);
    expect(again.due).toBe(false);
    expect(windAlertDue(again.episode, 'peligro', NOW + 10 * 60_000).due).toBe(true);
  });

  it('a send that did not happen (night silence) is retried on the next cycle', () => {
    const night = windAlertDue(undefined, 'peligro', NOW);
    expect(night.due).toBe(true); // nothing recorded as sent
    expect(windAlertDue(night.episode, 'peligro', NOW + 5 * 60_000).due).toBe(true);
  });

  it('after two quiet hours the episode is over and a new one is announced again', () => {
    const ep = { sentLevel: 'peligro' as const, lastActiveMs: NOW };
    expect(windAlertDue(ep, null, NOW + 30 * 60_000).episode).toBe(ep);
    expect(windAlertDue(ep, null, NOW + WIND_EPISODE_GAP_MS + 60_000).episode).toBeUndefined();
    expect(windAlertDue(ep, 'aviso', NOW + WIND_EPISODE_GAP_MS + 60_000).due).toBe(true);
  });
});

describe('formatWindSafetyMessage', () => {
  it('S-03: a station name with Markdown characters is escaped, so Telegram does not reject the alert', () => {
    const a = rias([station('Estacion_Vigo*', 42.38, -8.93, 29, 44), station('Cabo Udra', 42.34, -8.83, 28, 44)]);
    const { message } = formatWindSafetyMessage(a);
    expect(message).toContain('Estacion\\_Vigo\\*: rachas 44 kt (media 29)');
    // Only our title stays in bold: one pair of asterisks, nothing unpaired.
    expect(message.replace(/\\[_*`[]/g, '').match(/\*/g)).toHaveLength(2);
    expect(message.replace(/\\[_*`[]/g, '')).not.toMatch(/[_`[]/);
  });

  it('gives the measured figures with their source and no advice, at either level', () => {
    const a = rias([station('Ons', 42.38, -8.93, 29, 44), station('Cabo Udra', 42.34, -8.83, 28, 44)]);
    const { title, message } = formatWindSafetyMessage(a);
    expect(title).toBe('VIENTO MUY FUERTE — Pontevedra y A Lanzada');
    expect(message).toContain('Ons: rachas 44 kt (media 29)');
    expect(message).not.toMatch(/peligros|embarcaci/i);
    const aviso = formatWindSafetyMessage(rias([station('Ons', 42.38, -8.93, 24, 36), station('Cabo Udra', 42.34, -8.83, 22, 37)]));
    expect(aviso.title).toBe('Viento fuerte — Pontevedra y A Lanzada');
    expect(aviso.message).not.toMatch(/peligros|embarcaci/i);
    // Informs, never authorises
    expect(`${message} ${aviso.message}`).not.toMatch(/puedes|permitido|apto|v[ií]a libre|sal a navegar/i);
  });

  it('with every reading fresh the message still says «Medido ahora» and adds nothing', () => {
    const a = rias([station('Ons', 42.38, -8.93, 24, 36), station('Cabo Udra', 42.34, -8.83, 22, 37)]);
    const { message } = formatWindSafetyMessage(a, NOW);
    expect(message).toContain('Medido ahora:');
    expect(message).toContain('Ons: rachas 36 kt (media 24)\n');
    expect(message).not.toContain(', a las ');
    expect(message).not.toContain(', ahora');
    expect(formatWindSafetyMessage(a).message).toBe(message);
  });

  it('24-nov: a gust of 10:50 in the alert of 12:14 carries its hour, and the heading no longer says «ahora»', () => {
    const at = (h: number, m: number) => new Date(Date.UTC(2026, 10, 24, h - 1, m)); // local = UTC+1 in November
    const now = at(12, 14).getTime();
    const spots: SafetySpot[] = [...SPOTS, { id: 'castineiras', name: 'Castiñeiras', lat: 42.528255, lon: -9.001197, sector: 'rias' }];
    const all = assessStrongWind(spots, [
      station('Sálvora-Pazo', 42.4714, -9.0059, 26, 41, { time: at(10, 50) }),
      station('Ons', 42.38, -8.93, 22, 39, { station_id: 'mg_10126', time: at(12, 0) }),
      station('Monte Louro', 42.47, -8.99, 22, 39, { time: at(12, 10) }),
    ], [], now);
    const a = all.find((x) => x.area === 'arousa')!;
    expect(a.level).toBe('aviso'); // the old reading still counts as a source
    const { message } = formatWindSafetyMessage(a, now);
    expect(message).toContain('\nMedido:\n');
    expect(message).not.toContain('Medido ahora');
    expect(message).toContain('Sálvora-Pazo: rachas 41 kt (media 26), a las 10:50');
    expect(message).toContain('Monte Louro: rachas 39 kt (media 22), ahora');
    const pv = formatWindSafetyMessage(all.find((x) => x.area === 'pontevedra')!, now).message;
    expect(pv).toContain('Medido ahora:\nOns: rachas 39 kt (media 22)\n');
  });

  it('a reading without a time is never given an hour', () => {
    const a = rias([station('Ons', 42.38, -8.93, 24, 36, { time: undefined }), station('Cabo Udra', 42.34, -8.83, 22, 37, { time: undefined })]);
    expect(formatWindSafetyMessage(a, NOW + 60 * 60_000).message).toContain('Medido ahora:');
  });
});

describe('assessStrongWind — names the most exposed spots first (first live alert, 29-sep)', () => {
  it('orders the spots by the strongest gust near them, not by config order', () => {
    const spots: SafetySpot[] = [
      { id: 'bocana', name: 'Bocana', lat: 42.265, lon: -8.7, sector: 'rias' },
      { id: 'limens', name: 'Liméns', lat: 42.2575, lon: -8.8143, sector: 'rias' },
    ];
    const a = assessStrongWind(spots, [
      station('Cangas-Porto', 42.26, -8.78, 21, 36),   // near both
      station('Cíes', 42.22, -8.90, 31, 44),           // near Liméns only
    ], [], NOW).find((x) => x.area === 'vigo')!;
    expect(a.spots).toEqual(['Liméns', 'Bocana']);
  });
});

describe('episodesFromSends — a restart in the middle of a gale does not announce it again', () => {
  it('reopens the episode of a recent send, ignores old ones and other alerts', () => {
    const eps = episodesFromSends([
      { key: 'wind:vigo', atMs: NOW - 20 * 60_000, level: 'peligro' },
      { key: 'wind:rias', atMs: NOW - 10 * 60_000, level: 'aviso' }, // one episode for all the Rías, before 3.0.59
      { key: 'wind:embalse', atMs: NOW - WIND_EPISODE_GAP_MS - 60_000, level: 'aviso' },
      { key: 'spot:cies-ria', atMs: NOW - 5 * 60_000, level: 'moderate' },
    ], NOW);
    expect([...eps.keys()]).toEqual(['vigo']);
    expect(windAlertDue(eps.get('vigo'), 'peligro', NOW).due).toBe(false);
    expect(windAlertDue(eps.get('embalse'), 'aviso', NOW).due).toBe(true);
  });
});

describe('reopenFromHistory — a gale announced hours ago that is still blowing is not announced again', () => {
  const H = 60 * 60_000;
  const at = (ms: number) => new Date(ms);
  const sends = [{ key: 'wind:pontevedra', atMs: NOW - 4.5 * H, level: 'peligro' }];
  const gale = (t: number) => [
    station('Ons', 42.38, -8.93, 30, 46, { time: at(t) }),
    station('Cabo Udra', 42.34, -8.83, 33, 42, { time: at(t) }),
  ];
  const calm = (t: number) => [
    station('Ons', 42.38, -8.93, 12, 18, { time: at(t) }),
    station('Cabo Udra', 42.34, -8.83, 10, 16, { time: at(t) }),
  ];

  it('29-sep: announced at 12:06, still 44-49 kt at the 16:41 restart → the episode stays open, no resend', () => {
    const eps = reopenFromHistory(sends, new Set(), SPOTS, [...gale(NOW - 3 * H), ...gale(NOW - 10 * 60_000)], [], NOW);
    expect(eps.get('pontevedra')?.sentLevel).toBe('peligro');
    expect(windAlertDue(eps.get('pontevedra'), 'peligro', NOW).due).toBe(false);
  });

  it('the wind stopped for the whole gap → no episode, a new gale is announced', () => {
    const eps = reopenFromHistory(sends, new Set(), SPOTS, [...gale(NOW - 4 * H), ...calm(NOW - 150 * 60_000), ...calm(NOW - 10 * 60_000)], [], NOW);
    expect(eps.size).toBe(0);
    expect(windAlertDue(eps.get('pontevedra'), 'peligro', NOW).due).toBe(true);
  });

  it('the episode ends at the last step the replay saw the gale, with the latest row of each source', () => {
    const eps = reopenFromHistory(sends, new Set(), SPOTS, [...gale(NOW - 95 * 60_000), ...calm(NOW - 25 * 60_000)], [], NOW);
    const ep = eps.get('pontevedra')!;
    expect(NOW - ep.lastActiveMs).toBe(30 * 60_000);   // steps of 10 min: the calm rows take over at -25 min
  });

  it('leaves alone a sector already reopened, other alerts and sends older than a day', () => {
    const readings = gale(NOW - 10 * 60_000);
    expect(reopenFromHistory(sends, new Set(['pontevedra']), SPOTS, readings, [], NOW).size).toBe(0);
    expect(reopenFromHistory([{ key: 'spot:cies-ria', atMs: NOW - 3 * H, level: 'moderate' }], new Set(), SPOTS, readings, [], NOW).size).toBe(0);
    expect(reopenFromHistory([{ key: 'wind:pontevedra', atMs: NOW - 25 * H, level: 'peligro' }], new Set(), SPOTS, readings, [], NOW).size).toBe(0);
  });
});

describe('wind areas', () => {
  it('every spot of the config falls in the area of its ría', () => {
    const by: Record<string, string[]> = {};
    for (const s of safetySpots()) (by[windAreaOf(s)] ??= []).push(s.id);
    expect(by.vigo?.sort()).toEqual(['bocana', 'centro-ria', 'cesantes', 'cies-ria', 'limens', 'praia-america', 'rodas', 'samil', 'surf-patos', 'vao']);
    expect(by.pontevedra?.sort()).toEqual(['lanzada', 'lourido', 'silgar', 'surf-lanzada', 'surf-montalvo']);
    expect(by.arousa?.sort()).toEqual(['castineiras', 'illa-arousa', 'surf-corrubedo']);
    expect(by.embalse?.sort()).toEqual(['belesar', 'castrelo', 'velle']);
  });

  it('19-dic: the Vigo gusts of 52-53 kt get a message of their own while Arousa already had one', () => {
    const spots = safetySpots();
    const all = assessStrongWind(spots, [
      station('Cíes', 42.22, -8.90, 30, 53), station('Porto de Vigo', 42.24, -8.72, 25, 52),
      station('Ribeira', 42.55, -8.99, 28, 41),
    ], [], NOW);
    const vigo = all.find((a) => a.area === 'vigo')!;
    expect(vigo.level).toBe('peligro');
    expect(names(vigo)).toEqual(['Cíes', 'Porto de Vigo']);
    expect(formatWindSafetyMessage(vigo).title).toBe('VIENTO MUY FUERTE — Ría de Vigo');
    // A send for Arousa does not cover Vigo: each area is its own episode.
    const arousaSent = episodesFromSends([{ key: 'wind:arousa', atMs: NOW - 60 * 60_000, level: 'peligro' }], NOW);
    expect(windAlertDue(arousaSent.get('vigo'), vigo.level, NOW).due).toBe(true);
  });

  it('the push goes to the spots near the gusts, strongest first, twins included', () => {
    const spots = safetySpots();
    const all = assessStrongWind(spots, [
      station('A Lanzada', 42.43, -8.87, 25, 41), station('Ons', 42.38, -8.93, 26, 38),
    ], [], NOW);
    const pont = all.find((a) => a.area === 'pontevedra')!;
    // The message names A Lanzada once; the push reaches whoever follows the sail or the surf spot.
    expect(pont.spotIds).toContain('lanzada');
    expect(pont.spotIds).toContain('surf-lanzada');
    expect(all.find((a) => a.area === 'vigo')!.spotIds).toEqual([]);
  });
});

describe('inland: one station checked against the water may speak alone if it repeats (19-dic, Ribadavia)', () => {
  const at = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 19, h, m)); // UTC; local is UTC+1
  const now = at(7, 35).getTime(); // the 06:00 reading arrives about 95 min late
  const riba = (t: Date, meanKt: number, gustKt: number, id = 'aemet_1701X') =>
    station('Ribadavia', 42.2858, -8.1418, meanKt, gustKt, { station_id: id, time: t, altitude: 112 });
  const inland = (readings: StationReading[], history: StationReading[]) =>
    assessStrongWind(SPOTS, readings, [], now, history).find((a) => a.area === 'embalse')!;

  it('Ribadavia is on the list, with the comparison that put it there', () => {
    expect(SINGLE_SOURCE_GUST_STATIONS.get('aemet_1701X')).toMatch(/0\.76/);
  });

  it('an hourly reading counts up to its cadence plus 90 min; a 10-min one keeps 90', () => {
    expect(windMaxAgeMin('aemet_1701X')).toBe(150);
    expect(windMaxAgeMin('mg_19032')).toBe(90);
  });

  it('36 kt at 06:00 after 37 kt at 05:00 → aviso, saying it is one station, with both readings', () => {
    const a = inland([riba(at(6), 17, 36)], [riba(at(5), 19, 37), riba(at(6), 17, 36)]);
    expect(a.level).toBe('aviso');
    expect(a.singleSource).toBe(true);
    const { title, message } = formatWindSafetyMessage(a, now);
    expect(title).toBe('Viento fuerte — Interior');
    expect(message).toContain('Ribadavia: rachas 36 kt (media 17), a las 07:00; antes 37 kt a las 06:00');
    expect(message).toContain('Cerca de: Castrelo');
    expect(message).toContain('Lo mide una sola estación, en dos lecturas seguidas.');
  });

  it('never peligro alone, however strong', () => {
    expect(inland([riba(at(6), 17, 44)], [riba(at(5), 19, 45)]).level).toBe('aviso');
  });

  it('no repeat, or a gap of more than one reading, or a weak reading before → nothing', () => {
    expect(inland([riba(at(6), 17, 36)], []).level).toBeNull();
    expect(inland([riba(at(6), 17, 36)], [riba(at(4), 19, 37)]).level).toBeNull();
    expect(inland([riba(at(6), 17, 36)], [riba(at(5), 15, 30)]).level).toBeNull();
    expect(inland([riba(at(6), 17, 36)], [riba(at(5), 4, 37)]).level).toBeNull(); // a spike in a weak mean
  });

  it('a station that is not on the list does not speak alone, whatever its network', () => {
    const prado = (t: Date, g: number) => riba(t, 17, g, 'mg_19032');
    expect(inland([prado(at(7, 20), 36)], [prado(at(7, 10), 37)]).level).toBeNull();
  });

  it('in the Rías one station never speaks alone, repeated or not', () => {
    const ons = (t: number, g: number) => station('Ons', 42.38, -8.93, 30, g, { time: new Date(t) });
    const a = assessStrongWind(SPOTS, [ons(NOW - 10 * 60_000, 45)], [], NOW, [ons(NOW - 20 * 60_000, 46)]).find((x) => x.area === 'pontevedra')!;
    expect(a.level).toBeNull();
  });
});

describe('windLogDue — the state line is written when it changes, not every cycle (29-sep)', () => {
  it('writes on a change of level, then only the hourly heartbeat while it holds', () => {
    const t0 = NOW;
    expect(windLogDue(undefined, 'peligro', t0)).toBe(true);
    const prev = { state: 'peligro', atMs: t0 };
    expect(windLogDue(prev, 'peligro', t0 + 5 * 60_000)).toBe(false);   // figures moved, same level
    expect(windLogDue(prev, 'aviso', t0 + 10 * 60_000)).toBe(true);
    expect(windLogDue(prev, 'peligro', t0 + WIND_LOG_HEARTBEAT_MS)).toBe(true);
  });

  it('says nothing on a calm start, and says once that it went calm', () => {
    expect(windLogDue(undefined, 'sin rachas fuertes', NOW)).toBe(false);
    expect(windLogDue({ state: 'aviso', atMs: NOW }, 'sin rachas fuertes', NOW + 5 * 60_000)).toBe(true);
    expect(windLogDue({ state: 'sin rachas fuertes', atMs: NOW }, 'sin rachas fuertes', NOW + 2 * WIND_LOG_HEARTBEAT_MS)).toBe(false);
  });

  it('the state is the level, or whether there is anything uncorroborated', () => {
    expect(windLogState({ level: 'peligro', evidence: [] })).toBe('peligro');
    expect(windLogState({ level: null, evidence: [{ name: 'Ons', meanKt: 30, gustKt: 45, lat: 0, lon: 0 }] })).toBe('sin corroborar');
    expect(windLogState({ level: null, evidence: [] })).toBe('sin rachas fuertes');
  });
});
