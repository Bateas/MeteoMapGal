import { describe, it, expect } from 'vitest';
import { marksFromFailures, marksFromRain, LOW, MEDIUM, type ConfidenceMark, type GaugeDay } from './sensorConfidence';
import { judgeHealth, type HealthStrike } from '../src/services/stationHealth';

const day = (n: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
/** The levels from day 0 to day n, high = '.' */
const line = (marks: ConfidenceMark[], n: number, id = 'x') => {
  const by = new Map(marks.filter((m) => m.stationId === id).map((m) => [m.day, m.level]));
  return Array.from({ length: n + 1 }, (_, i) => by.get(day(i)) ?? '.').join('');
};

describe('marksFromFailures — temperature and humidity', () => {
  const fail = (days: number[], rule = 'calor de noche', stationId = 'x'): HealthStrike[] => days.map((d) => ({ day: day(d), stationId, variable: 'temperature', rule }));

  it('one bad night is medium that day and nothing else (Castrove, 9-dec)', () => {
    expect(line(marksFromFailures(fail([4], 'dentro de casa'), day(10)), 10)).toBe('....2......');
  });

  it('three failures: low from the first of them, and still low today', () => {
    const marks = marksFromFailures(fail([2, 5, 8]), day(12));
    expect(line(marks, 12)).toBe('..11111111111');
    expect(marks[0]).toMatchObject({ level: LOW, reason: 'calor de noche', variable: 'temperature' });
  });

  it('works again: fourteen clean days, medium when read later, and then high', () => {
    const marks = marksFromFailures(fail([0, 1, 2]), day(20));
    expect(line(marks, 20)).toBe('111' + '2'.repeat(13) + '.....');
    expect(marks.find((m) => m.day === day(10))!.reason).toBe('en observacion');
  });

  it('breaks again after coming back: two stretches', () => {
    expect(line(marksFromFailures(fail([0, 1, 2, 25, 26, 27]), day(28)), 28)).toBe('111' + '2'.repeat(13) + '.........' + '1111');
  });

  it('a rule that does not act leaves no mark', () => {
    expect(marksFromFailures(fail([1, 2, 3], 'cambio brusco'), day(5))).toEqual([]);
  });

  it('today it says the same as the live rule, whatever the failures', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let k = 0; k < 200; k++) {
      const days = Array.from({ length: 60 }, (_, i) => i).filter(() => rnd() < 0.08);
      const strikes = fail(days);
      const out = judgeHealth(strikes, day(60)).some((v) => v.out);
      const low = marksFromFailures(strikes, day(60)).some((m) => m.day === day(60) && m.level === LOW);
      expect(low, days.join(' ')).toBe(out);
    }
  });
});

describe('marksFromRain — judged on the days it rains', () => {
  const at = (km: number) => ({ lat: 42.4 + km / 111, lon: -8.7 });
  const coords = new Map([['x', at(0)], ['mg_1', at(3)], ['mg_2', at(-4)], ['aemet_3', at(8)], ['mg_far', at(30)]]);
  /** '1' and '0': it rained around and the gauge measured or not; '-': a dry day. */
  const season = (seq: string, id = 'x'): GaugeDay[] => [...seq].flatMap((c, i) => {
    const rain = c === '-' ? 0 : 12;
    return [
      { stationId: id, day: day(i), mm: c === '1' ? 9 : 0, hours: 24 },
      ...['mg_1', 'mg_2', 'aemet_3'].map((w) => ({ stationId: w, day: day(i), mm: rain, hours: 24 })),
    ];
  });
  const run = (seq: string, n = seq.length) => line(marksFromRain(season(seq), coords, day(n)), n);

  it('a good gauge has no marks, and one or two dry readings are medium those days', () => {
    expect(run('1111')).toBe('.....');
    expect(run('110011')).toBe('..22...');
  });

  it('three rainy days in a row at 0 mm: low from the first, dry days included, and still low today', () => {
    const marks = marksFromRain(season('10-00---'), coords, day(8));
    expect(line(marks, 8)).toBe('.11111111');
    expect(marks[0].reason).toBe('0 mm en 3 dias de lluvia');
  });

  it('Punta Langosteira, autumn 2026: blocked, two good days in the middle do not bring it back, repaired, high again', () => {
    expect(run('1110000001100000000011111')).toBe('...' + '1'.repeat(17) + '222' + '...');
  });

  it('a dry month does not clear a blocked gauge', () => {
    expect(run('000' + '-'.repeat(30))).toBe('1'.repeat(34));
  });

  it('nobody to compare with, or only one official gauge near: no opinion', () => {
    const alone = season('00000').filter((r) => r.stationId === 'x' || r.stationId === 'mg_1');
    expect(marksFromRain(alone, coords, day(5))).toEqual([]);
    const far = season('00000').map((r) => (r.stationId === 'x' ? r : { ...r, stationId: 'mg_far' }));
    expect(marksFromRain(far, coords, day(5))).toEqual([]);
  });

  it('a blocked witness does not hide the rain the other two measured', () => {
    const rows = season('000').map((r) => (r.stationId === 'mg_1' ? { ...r, mm: 0 } : r));
    expect(line(marksFromRain(rows, coords, day(3)), 3)).toBe('1111');
  });

  it('half a day of data is not judged', () => {
    const rows = season('0000').map((r) => (r.stationId === 'x' ? { ...r, hours: 10 } : r));
    expect(marksFromRain(rows, coords, day(4))).toEqual([]);
  });

  it('an isolated failure is medium, never low', () => {
    const marks = marksFromRain(season('1101'), coords, day(4));
    expect(marks).toEqual([{ day: day(2), stationId: 'x', variable: 'precipitation', level: MEDIUM, reason: '0 mm con 12 alrededor' }]);
  });
});
