import { describe, it, expect } from 'vitest';
import { toWindSafetyNow } from './windSafetyNow.js';
import type { WindSafetyAssessment } from './windSafetyLogic.js';

const base = (over: Partial<WindSafetyAssessment>): WindSafetyAssessment => ({
  sector: 'rias', area: 'vigo', level: null, singleSource: false, evidence: [], spots: [], spotIds: [], ...over,
});

describe('/api/v1/safety/wind: what the card reads', () => {
  it('only the areas with a level, whole knots, at most five sources', () => {
    const evidence = Array.from({ length: 7 }, (_, i) => ({ name: `E${i}`, gustKt: 40.6 - i, meanKt: 20.4, lat: 42, lon: -8.8, atMs: 1000 + i }));
    const out = toWindSafetyNow([
      base({ area: 'arousa' }),
      base({ level: 'peligro', evidence, spots: ['Cíes'], spotIds: ['cies-ria', 'centro-ria'] }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ area: 'vigo', sector: 'rias', level: 'peligro', spotIds: ['cies-ria', 'centro-ria'] });
    expect(out[0].evidence).toHaveLength(5);
    expect(out[0].evidence[0]).toEqual({ name: 'E0', gustKt: 41, meanKt: 20, atMs: 1000 });
  });

  it('keeps the reading before when one station speaks alone', () => {
    const [a] = toWindSafetyNow([base({
      sector: 'embalse', area: 'embalse', level: 'aviso', singleSource: true, spotIds: ['castrelo'],
      evidence: [{ name: 'Ribadavia', gustKt: 36.2, meanKt: 17, lat: 42.29, lon: -8.14, before: { gustKt: 37.4, atMs: 5 } }],
    })]);
    expect(a.singleSource).toBe(true);
    expect(a.evidence[0]).toEqual({ name: 'Ribadavia', gustKt: 36, meanKt: 17, before: { gustKt: 37, atMs: 5 } });
  });
});
