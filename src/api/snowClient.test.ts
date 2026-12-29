import { afterEach, describe, it, expect, vi } from 'vitest';
import { fetchSnow, parseSnow } from './snowClient';

const P = { id: 'mg_1', name: ' Ancares ', lat: 42.8, lon: -6.9, altM: 1364, hours: [[1200, 3], ['x', 1]] };
afterEach(() => vi.unstubAllGlobals());

describe('snow answer', () => {
  it('keeps what is well formed and drops the rest', () => {
    const s = parseSnow({ at: 'x', real: [{ ...P, ground: true, grassC: 0.4, mm: 12 }, { id: 'bad' }], possible: [{ ...P, series: [['2026-12-31T00:00:00Z', 900, 1], [1, 2, 3]] }] })!;
    expect(s.real).toEqual([{ id: 'mg_1', name: 'Ancares', lat: 42.8, lon: -6.9, altM: 1364, hours: [[1200, 3]], ground: true, grassC: 0.4, mm: 12 }]);
    expect(s.possible[0].series).toHaveLength(1);
  });
  it('is null when it is not an answer, and when the request fails', async () => {
    expect(parseSnow(null)).toBeNull();
    expect(parseSnow({ real: [] })).toBeNull();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    expect(await fetchSnow()).toBeNull();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    expect(await fetchSnow()).toBeNull();
  });
});
