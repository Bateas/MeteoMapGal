import { describe, it, expect } from 'vitest';
import { lightForVision, terralMorning, archiveDue, archivePath, expiredDays } from './webcamArchiveLogic';

const T = (iso: string) => Date.parse(iso);

describe('webcamArchiveLogic', () => {
  it('light follows the sun, not the clock: dark at 08 h in December, light at 08 h in June', () => {
    expect(lightForVision(T('2026-12-13T07:00:00Z'))).toBe(false);   // 08:00 Madrid, before twilight
    expect(lightForVision(T('2026-12-13T08:30:00Z'))).toBe(true);    // 09:30 Madrid
    expect(lightForVision(T('2026-06-15T05:30:00Z'))).toBe(true);    // 07:30 Madrid in summer
    expect(lightForVision(T('2026-12-13T22:00:00Z'))).toBe(false);
  });

  it('terral morning runs from half an hour before sunrise to three hours after', () => {
    expect(terralMorning(T('2026-12-13T08:30:00Z'))).toBe(true);
    expect(terralMorning(T('2026-12-13T10:30:00Z'))).toBe(true);
    expect(terralMorning(T('2026-12-13T14:00:00Z'))).toBe(false);
    expect(terralMorning(T('2026-12-13T05:00:00Z'))).toBe(false);
  });

  it('keeps an image only for marked cameras, in daylight, every 10 min, with room for fog or terral', () => {
    const morning = T('2026-12-13T09:00:00Z'), afternoon = T('2026-12-13T14:00:00Z'), night = T('2026-12-13T21:00:00Z');
    expect(archiveDue({ archive: true, at: morning, fogLook: false })).toBe(true);
    expect(archiveDue({ at: morning, fogLook: true })).toBe(false);
    expect(archiveDue({ archive: true, at: afternoon, fogLook: false })).toBe(false);
    expect(archiveDue({ archive: true, at: afternoon, fogLook: true })).toBe(true);
    expect(archiveDue({ archive: true, at: night, fogLook: true })).toBe(false);
    expect(archiveDue({ archive: true, at: morning, lastAt: morning - 5 * 60_000, fogLook: true })).toBe(false);
    expect(archiveDue({ archive: true, at: morning, lastAt: morning - 10 * 60_000, fogLook: true })).toBe(true);
  });

  it('names files by Madrid time, winter and summer', () => {
    expect(archivePath(T('2026-12-13T08:05:00Z'), 'dgt-rande-sur')).toEqual({ day: '2026-12-13', file: '0905_dgt-rande-sur.jpg' });
    expect(archivePath(T('2026-06-30T22:30:00Z'), 'x')).toEqual({ day: '2026-07-01', file: '0030_x.jpg' });
  });

  it('expires only day folders older than the keep window', () => {
    expect(expiredDays(['2026-11-12', '2026-11-13', '2026-12-13', 'notes.txt', 'tmp'], '2026-12-13', 30)).toEqual(['2026-11-12']);
  });
});
