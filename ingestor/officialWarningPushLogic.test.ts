import { describe, it, expect } from 'vitest';
import {
  officialItems, isOfficialNews, markOfficialSent, buildOfficialPushPayload, officialSpan,
  OFFICIAL_EPISODE_GAP_MS, type OfficialSendState, type PushSpot,
} from './officialWarningPushLogic';
import type { WarningRow } from './mgWarningsArchiveLogic';
import { safetySpots } from './windSafetyLogic';

const H = 3_600_000;
// 19-dic, the red waves of the archive: from 06:00 on the 19th to 18:00 on the 20th (Madrid).
const START = new Date('2026-12-19T05:00:00Z'), END = new Date('2026-12-20T17:00:00Z');
const NOW = START.getTime() - 10 * H;
const row = (zone: string, zoneId: number, level: number, type = 'Ondas', start = START, end = END): WarningRow =>
  ({ type, typeId: type === 'Ondas' ? 9 : 4, zone, zoneId, level, start, end, comment: null, publishedAt: null });
const SPOTS = safetySpots() as PushSpot[];
const sectorOf = (ids: string[]) => new Set(ids.map((id) => SPOTS.find((s) => s.id === id)!.sector));

describe('officialItems', () => {
  it('a red for Rías Baixas (mar) reaches the Rías spots and none inland', () => {
    const [item] = officialItems([row('Rías Baixas (mar)', 400, 3)], SPOTS, NOW);
    expect(item.level).toBe(3);
    expect(item.spotIds.length).toBeGreaterThan(3);
    expect(sectorOf(item.spotIds)).toEqual(new Set(['rias']));
  });

  it('yellow, ended, and the northern seas never go', () => {
    expect(officialItems([
      row('Rías Baixas (mar)', 400, 1),
      row('Rías Baixas (mar)', 400, 2, 'Ondas', new Date(NOW - 10 * H), new Date(NOW - H)),
      row('Mariña luguesa (mar)', 337, 3),
      row('Costa da Morte (mar)', 401, 3),
    ], SPOTS, NOW)).toEqual([]);
  });

  it('Litoral A Coruña (mar) reaches Corrubedo and not Cesantes', () => {
    const [item] = officialItems([row('Litoral A Coruña (mar)', 345, 2, 'Vento no mar')], SPOTS, NOW);
    expect(item.spotIds.some((id) => id.includes('corrubedo'))).toBe(true);
    expect(item.spotIds).not.toContain('cesantes');
  });

  it('an orange for south Ourense reaches the reservoir only', () => {
    const [item] = officialItems([row('Sur de Ourense', 331, 2, 'Refacho máximo de vento')], SPOTS, NOW);
    expect(sectorOf(item.spotIds)).toEqual(new Set(['embalse']));
  });
});

describe('isOfficialNews / markOfficialSent', () => {
  const [orange] = officialItems([row('Rías Baixas (mar)', 400, 2)], SPOTS, NOW);
  const [red] = officialItems([row('Rías Baixas (mar)', 400, 3)], SPOTS, NOW);
  const [longer] = officialItems([row('Rías Baixas (mar)', 400, 2, 'Ondas', START, new Date(END.getTime() + 12 * H))], SPOTS, NOW);
  const later = new Date(END.getTime() + OFFICIAL_EPISODE_GAP_MS + H);
  const [nextWeek] = officialItems([row('Rías Baixas (mar)', 400, 2, 'Ondas', later, new Date(later.getTime() + 12 * H))], SPOTS, NOW);

  it('told once; extended is the same warning; raised and a later one are news', () => {
    const st: OfficialSendState = new Map();
    expect(isOfficialNews(st, 'e1', orange)).toBe(true);
    markOfficialSent(st, 'e1', [orange]);
    expect(isOfficialNews(st, 'e1', orange)).toBe(false);
    expect(isOfficialNews(st, 'e1', longer)).toBe(false);
    expect(isOfficialNews(st, 'e1', red)).toBe(true);
    expect(isOfficialNews(st, 'e1', nextWeek)).toBe(true);
    expect(isOfficialNews(st, 'e2', orange)).toBe(true);
  });

  it('after a raise, the orange that follows inside the episode does not ring again', () => {
    const st: OfficialSendState = new Map();
    markOfficialSent(st, 'e1', [orange]);
    markOfficialSent(st, 'e1', [red]);
    expect(isOfficialNews(st, 'e1', longer)).toBe(false);
  });
});

describe('buildOfficialPushPayload', () => {
  const spot = { id: 'cies-ria', name: 'Cíes', sector: 'rias' as const };

  it('what MeteoGalicia says, in Madrid hours, the worst first, no advice', () => {
    const items = officialItems([row('Rías Baixas (mar)', 400, 2, 'Vento no mar'), row('Rías Baixas (mar)', 400, 3)], SPOTS, NOW);
    const p = buildOfficialPushPayload(spot, items, NOW);
    expect(p.title).toBe('Aviso rojo - Cíes');
    expect(p.body).toBe('MeteoGalicia: oleaje en Rías Baixas (mar), del 19 a las 06:00 al 20 a las 18:00. También viento en el mar (naranja).');
    expect(p.url).toBe('/?sector=rias&spot=cies-ria');
    expect(p.tag).toBe('official-9|400');
    expect(`${p.title} ${p.body}`).not.toMatch(/peligros|embarcaci|no salgas|precauci/i);
  });

  it('kinds the map leaves in Galician are said in Spanish', () => {
    const items = officialItems([row('Litoral Pontevedra', 334, 2, 'Refacho máximo de vento')], SPOTS, NOW);
    expect(buildOfficialPushPayload(spot, items, NOW).body).toMatch(/^MeteoGalicia: rachas de viento en Litoral Pontevedra,/);
  });

  it('spans: one day, two days, already started', () => {
    const d = (iso: string) => new Date(iso).getTime();
    expect(officialSpan(d('2026-12-19T05:00:00Z'), d('2026-12-19T17:00:00Z'), NOW)).toBe('el 19 de 06:00 a 18:00');
    expect(officialSpan(START.getTime(), END.getTime(), NOW)).toBe('del 19 a las 06:00 al 20 a las 18:00');
    expect(officialSpan(START.getTime(), END.getTime(), START.getTime() + H)).toBe('hasta el 20 a las 18:00');
  });
});
