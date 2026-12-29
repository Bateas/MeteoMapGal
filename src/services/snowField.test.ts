import { describe, it, expect } from 'vitest';
import { paintSnow, snowAmounts, snowAt, snowDepthWords, snowDots, snowMmAt, type SnowGrid, type SnowPoint } from './snowField';

const point = (over: Partial<SnowPoint> = {}): SnowPoint => ({ id: 'a', name: 'A', lat: 42.5, lon: -7, altM: 1300, hours: [[1200, 4], [1200, 4]], ...over });

/** A slope from 800 m (west) to 2000 m (east) around the point. */
function slope(): SnowGrid {
  const width = 25; const height = 5;
  const elev = Float32Array.from({ length: width * height }, (_, i) => 800 + 50 * (i % width));
  return { width, height, elev, lon: Float64Array.from({ length: width }, (_, x) => -7.06 + x * 0.005), lat: Float64Array.from({ length: height }, (_, y) => 42.51 - y * 0.005) };
}
const flat = (mm: number, reach = 1) => ({ mm: new Float32Array(125).fill(mm), reach: new Float32Array(125).fill(reach) });
const alphaAt = (mm: number) => {
  const g = slope();
  const px = paintSnow(g, flat(mm), 226);
  return px[(2 * g.width + 12) * 4 + 3];
};

describe('water that falls as snow', () => {
  it('all of it well above the level, none well below, half at the level', () => {
    expect(snowMmAt(point(), 1500)).toBeCloseTo(8);
    expect(snowMmAt(point(), 1000)).toBe(0);
    expect(snowMmAt(point(), 1200)).toBeCloseTo(4);
  });
  it('a height is told by the stations near it, not by the valley below them', () => {
    const summit = point({ id: 's', altM: 1700, hours: [[1200, 20]] });
    const valley = point({ id: 'v', altM: 700, hours: [] });
    expect(snowAt(42.5, -7, 1700, [summit, valley])).toBeGreaterThan(19);
    expect(snowAt(42.5, -7, 1700, [])).toBe(0);
  });
  it('fills the slope above the level only, and unknown ground stays empty', () => {
    const g = slope();
    g.elev[24] = NaN;
    const { mm } = snowAmounts(g, [point()]);
    expect(mm[0]).toBe(0);
    expect(mm[2 * 25 + 20]).toBeCloseTo(8, 0);
    expect(mm[24]).toBe(0);
  });
  it('fades away from the stations instead of ending on a line, and far enough there is nothing', () => {
    const g = slope();
    const at = (lon: number) => snowAmounts(g, [point({ lon })]);
    expect(at(-7).reach[60]).toBe(1);
    const half = at(-7.45).reach[60];
    expect(half).toBeGreaterThan(0.1);
    expect(half).toBeLessThan(0.9);
    expect(Math.max(...at(-8).mm)).toBe(0);
    const px = (r: number) => paintSnow(g, flat(18, r), 226)[(2 * g.width + 12) * 4 + 3];
    expect(px(0.5)).toBeCloseTo(px(1) / 2, -1);
  });
});

describe('how it is drawn', () => {
  it('a thin cover lets the ground through and a thick one is solid white', () => {
    expect(alphaAt(2)).toBeLessThan(100);
    expect(alphaAt(9)).toBeGreaterThan(alphaAt(4));
    expect(alphaAt(18)).toBe(255);
  });
  it('more snow expected, bigger dots', () => {
    const g = slope();
    const r = (mm: number) => snowDots(g, flat(mm))[0].r;
    expect(r(14)).toBeGreaterThan(2.5 * r(2));
    expect(snowDots(g, flat(0.5))).toHaveLength(0);
  });
  it('centimetres as a range, and none under one', () => {
    expect(snowDepthWords(0.6)).toBeNull();
    expect([2, 5, 10, 20, 40].map(snowDepthWords)).toEqual(['1-3 cm', '3-7 cm', '7-15 cm', 'más de 15 cm', 'más de 15 cm']);
  });
});
