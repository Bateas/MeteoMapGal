import { describe, it, expect } from 'vitest';
import { parseBeachForecast, beachLine, beachSlotAt, seaLabel, madridDay } from './mgBeach';
import { MG_BEACH_IDS, ALL_SPOTS, isBeachSpot } from '../config/spots';

/** The provider's answer for A Lanzada on 29-dic-2026, cut to two days. */
const BODY = {
  predPraia: {
    dataActualizacion: null,
    idPraia: 2236,
    lat: 42.4496,
    listaPredDiaPraia: [
      { ceo: { manha: 102, noite: 202, tarde: 102 }, dataPredicion: '2026-12-29T00:00:00', mar: { manha: 1, noite: 1, tarde: 1 }, pchoiva: { manha: 5, noite: 5, tarde: 5 }, tAuga: 14, tMax: 16, tMin: 9, uvMax: 1, vento: { manha: 302, noite: 302, tarde: 299 } },
      { ceo: { manha: 104, noite: 218, tarde: 108 }, dataPredicion: '2026-12-30T00:00:00', mar: { manha: 1, noite: 3, tarde: 2 }, pchoiva: { manha: 55, noite: 55, tarde: 95 }, tAuga: 14, tMax: 14, tMin: 8, uvMax: -9999, vento: { manha: 305, noite: 308, tarde: 300 } },
    ],
    lon: -8.8751,
    nomePraia: 'Praia da Lanzada',
  },
};
const NOON_29 = Date.parse('2026-12-29T11:00:00Z'); // 12:00 in Madrid

describe('MeteoGalicia beach forecast', () => {
  it('reads the days, and their «not available» as nothing', () => {
    const f = parseBeachForecast(BODY)!;
    expect(f.id).toBe(2236);
    expect(f.name).toBe('Praia da Lanzada');
    expect(f.updatedAt).toBeNull();
    expect(f.days.map((d) => d.date)).toEqual(['2026-12-29', '2026-12-30']);
    expect(f.days[0].waterC).toBe(14);
    expect(f.days[0].sea).toEqual({ morning: 1, afternoon: 1, night: 1 });
    expect(f.days[1].uvMax).toBeNull();
  });

  it('reads the update time as Madrid wall time', () => {
    const f = parseBeachForecast({ predPraia: { ...BODY.predPraia, dataActualizacion: '2026-12-29T12:10:00' } })!;
    expect(f.updatedAt).toBe(Date.parse('2026-12-29T11:10:00Z'));
  });

  it('an unknown beach or a broken body is no forecast', () => {
    expect(parseBeachForecast({ predPraia: null })).toBeNull();
    expect(parseBeachForecast(null)).toBeNull();
    expect(parseBeachForecast({ predPraia: { idPraia: 1, listaPredDiaPraia: [] } })).toBeNull();
  });

  it('says water and sea for today, a low UV not at all, and tomorrow only when the sea grows', () => {
    const f = parseBeachForecast(BODY)!;
    expect(beachLine(f, NOON_29, 12)).toEqual({ today: 'agua 14 °C · mar débil', tomorrow: 'Mañana, mar fuerte' });
    const summer = parseBeachForecast({ predPraia: { ...BODY.predPraia, listaPredDiaPraia: [{ ...BODY.predPraia.listaPredDiaPraia[0], uvMax: 8 }] } })!;
    expect(beachLine(summer, NOON_29, 12)).toEqual({ today: 'agua 14 °C · mar débil · UV máximo 8', tomorrow: null });
  });

  it('says nothing when the forecast has no line for today', () => {
    const f = parseBeachForecast(BODY)!;
    expect(beachLine(f, NOON_29 + 5 * 24 * 3_600_000, 12)).toBeNull();
  });

  it('splits the day as they do and keys days by the Madrid date', () => {
    expect([7, 13, 14, 20, 21, 3].map(beachSlotAt)).toEqual(['morning', 'morning', 'afternoon', 'afternoon', 'night', 'night']);
    expect(madridDay(Date.parse('2026-12-29T23:30:00Z'))).toBe('2026-12-30');
    expect(seaLabel(2)).toBe('mar moderada');
    expect(seaLabel(null)).toBeNull();
  });

  it('only spots that are beaches name a MeteoGalicia beach', () => {
    expect(MG_BEACH_IDS.size).toBeGreaterThanOrEqual(5);
    for (const s of ALL_SPOTS) if (s.mgBeachId != null) expect(isBeachSpot(s.id), s.id).toBe(true);
  });
});
