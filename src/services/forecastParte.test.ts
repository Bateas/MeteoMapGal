import { describe, it, expect } from 'vitest';
import { buildDayParts, buildHourCols, daySentence, tempBand, windTone, type PartHour } from './forecastParte';
import type { HourlyForecast } from '../types/forecast';

const KT = 1 / 1.944;
function hour(day: number, h: number, kt: number, extra: Partial<HourlyForecast> = {}): HourlyForecast {
  return {
    time: new Date(2026, 9, day, h), temperature: 18, humidity: 70, windSpeed: kt * KT, windDirection: 225,
    windGusts: kt * 1.3 * KT, precipitation: 0, precipProbability: 0, cloudCover: 30, pressure: 1018,
    solarRadiation: 400, cape: null, boundaryLayerHeight: null, visibility: null, liftedIndex: null, cin: null,
    snowLevel: null, skyState: null, isDay: h >= 8 && h <= 20, ...extra,
  };
}
const ph = (h: number, kt: number, extra: Partial<PartHour> = {}): PartHour => ({
  time: new Date(2026, 9, 8, h), kt, gustKt: kt * 1.3, dirDeg: 225, tone: windTone(kt), rainMm: 0, rainProb: 0, temp: 18, ...extra,
});

describe('windTone: the words of the map', () => {
  it('calma < 6, flojo 6-8, navegable 8-12, bueno 12-18, fuerte 18+', () => {
    expect([5.4, 6, 7.4, 8, 11.4, 12, 17.4, 18].map(windTone))
      .toEqual(['calma', 'flojo', 'flojo', 'navegable', 'navegable', 'bueno', 'bueno', 'fuerte']);
  });
});

describe('daySentence', () => {
  it('several stretches: the best one and how many other sailable hours, never a list (Cesantes, 18-nov)', () => {
    // 8-9 navegable, 10-13 navegable/bueno, 14-18 with the peak: the sentence names one window.
    const kts = [10, 2, 9, 12, 8, 5, 13, 8, 9, 12];
    const s = daySentence(kts.map((kt, i) => ph(8 + i, kt)));
    expect(s).toBe('Mejor de 14 a 18 h, hasta 13 kt del SW; navegable otras 4 h.');
  });
  it('the 17-nov Friday: the 15 kt afternoon is the best window, and the rest is not called calm', () => {
    const kts = [14, 11, 8, 9, 6, 15, 12, 10, 7, 9];
    const s = daySentence(kts.map((kt, i) => ph(8 + i, kt)));
    expect(s).toBe('Mejor de 13 a 16 h, hasta 15 kt del SW; navegable otras 5 h.');
    expect(s).not.toMatch(/calma|flojo/);
  });
  it('on a tie in strength the longer stretch wins', () => {
    expect(daySentence([ph(9, 11), ph(10, 3), ph(12, 11), ph(13, 9), ph(14, 9)])).toBe('Mejor de 12 a 15 h, hasta 11 kt del SW; navegable otra hora.');
  });
  it('every stretch of strong wind, then the sailing window', () => {
    const s = daySentence([ph(12, 19, { gustKt: 30 }), ph(13, 10), ph(14, 20, { gustKt: 33 }), ph(15, 4)]);
    expect(s).toBe('Fuerte de 12 a 13 h y de 14 a 15 h (rachas de 33 kt); navegable de 13 a 14 h, hasta 10 kt del SW.');
  });
  it('one window: its word and its peak, nothing about the rest', () => {
    const s = daySentence([ph(10, 4), ph(11, 7), ph(12, 9), ph(13, 13), ph(14, 14), ph(15, 10), ph(16, 5)]);
    expect(s).toBe('Navegable de 12 a 16 h, hasta 14 kt del SW.');
  });
  it('a window that is all «bueno» says so', () => {
    expect(daySentence([ph(13, 13), ph(14, 15)])).toBe('Bueno de 13 a 15 h, hasta 15 kt del SW.');
  });
  it('no wind: the best it gets and when', () => {
    expect(daySentence([ph(10, 2), ph(15, 5), ph(18, 3)])).toBe('Sin viento para navegar: como mucho 5 kt hacia las 15 h.');
  });
  it('strong wind goes first, with its gusts', () => {
    const s = daySentence([ph(12, 14), ph(13, 20, { gustKt: 31 }), ph(14, 19, { gustKt: 28 }), ph(15, 10)]);
    expect(s.startsWith('Fuerte de 13 a 15 h (rachas de 31 kt); ')).toBe(true);
  });
  it('strong wind with no gust for those hours gives the mean, never as a gust', () => {
    const s = daySentence([ph(12, 14), ph(13, 20, { gustKt: null }), ph(14, 19, { gustKt: null }), ph(15, 10)]);
    expect(s.startsWith('Fuerte de 13 a 15 h (hasta 20 kt); ')).toBe(true);
  });
  it('rain only when the model gives it even odds', () => {
    expect(daySentence([ph(13, 9, { rainMm: 1.2, rainProb: 70 }), ph(14, 9), ph(15, 9), ph(16, 9)])).toMatch(/Lluvia hacia las 13 h\.$/);
    expect(daySentence([ph(13, 9, { rainMm: 1.2, rainProb: 20 }), ph(14, 9)])).not.toMatch(/Lluvia/);
  });
});

describe('buildDayParts', () => {
  it('a gust below the mean of its own hour is left out (Castrelo, 30-dic: 14 kt with gusts of 7)', () => {
    const now = new Date(2026, 9, 6, 13, 0);
    const hourly = [hour(6, 13, 7, { windGusts: 8 * KT }), hour(6, 14, 14, { windGusts: 7 * KT }), hour(6, 15, 12, { windGusts: 12.2 * KT })];
    const gusts = buildDayParts(hourly, now, 1, () => true)[0].hours.map((h) => (h.gustKt == null ? null : Math.round(h.gustKt)));
    expect(gusts).toEqual([8, null, 12]);
  });

  it('night hours are left out by the daylight test, not by the model flag', () => {
    const now = new Date(2026, 9, 6, 6, 0);
    const hourly = Array.from({ length: 24 }, (_, h) => hour(6, h, 9, { isDay: true }));
    const parts = buildDayParts(hourly, now, 1, (t) => t.getHours() >= 9 && t.getHours() <= 19);
    expect(parts[0].hours.map((h) => h.time.getHours())).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  it('daylight hours from the current hour, one entry per day, today first', () => {
    const now = new Date(2026, 9, 6, 15, 20);
    const hourly = [6, 7].flatMap((d) => Array.from({ length: 24 }, (_, h) => hour(d, h, h >= 12 && h <= 15 ? 10 : 4)));
    const parts = buildDayParts(hourly, now, 3, (t) => t.getHours() >= 8 && t.getHours() <= 20);
    expect(parts.map((p) => p.label)).toEqual(['Hoy', 'Mañana']);
    expect(parts[0].hours.map((h) => h.time.getHours())).toEqual([15, 16, 17, 18, 19, 20]);
    expect(parts[1].hours[0].time.getHours()).toBe(8);
    expect(parts[1].sentence).toBe('Navegable de 12 a 16 h, hasta 10 kt del SW.');
  });
});

describe('buildHourCols', () => {
  it('every hour from now for the window, night flagged, days labelled', () => {
    const now = new Date(2026, 9, 6, 22, 40);
    const hourly = [6, 7].flatMap((d) => Array.from({ length: 24 }, (_, h) => hour(d, h, 9, { humidity: 80, pressure: 1016 })));
    const cols = buildHourCols(hourly, now, 6, (t) => t.getHours() >= 8 && t.getHours() <= 20);
    expect(cols.map((c) => c.time.getHours())).toEqual([22, 23, 0, 1, 2, 3]);
    expect(cols.every((c) => !c.light)).toBe(true);
    expect(cols.map((c) => c.dayLabel)).toEqual(['Hoy', 'Hoy', 'Mañana', 'Mañana', 'Mañana', 'Mañana']);
    expect(cols[0]).toMatchObject({ tone: 'navegable', humidity: 80, pressure: 1016 });
  });
  it('skips hours without wind instead of inventing a calm', () => {
    const now = new Date(2026, 9, 6, 10, 0);
    const hourly = [hour(6, 10, 9), hour(6, 11, 9, { windSpeed: null }), hour(6, 12, 9)];
    expect(buildHourCols(hourly, now, 4, () => true).map((c) => c.time.getHours())).toEqual([10, 12]);
  });
});

describe('tempBand', () => {
  it('the app breakpoints, plain ink between 10 and 25', () => {
    expect([2, 5, 9.9, 10, 24.9, 25, 29, 30, 34, 35].map(tempBand))
      .toEqual(['frio2', 'frio', 'frio', 'templado', 'templado', 'calido', 'calido', 'calor', 'calor', 'extremo']);
  });
});
