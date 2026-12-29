import { describe, it, expect } from 'vitest';
import { parseUswanHours } from './meteoSixFetcher';

type Answer = Parameters<typeof parseUswanHours>[0];
const answer = (values: { timeInstant: string; value: number | string | null }[]): Answer => ({
  type: 'FeatureCollection',
  features: [{
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [-8.853, 42.394] },
    properties: { days: [{ variables: [{ name: 'significative_wave_height', values }] }] },
  }],
} as unknown as Answer);

describe('nearshore wave model answer', () => {
  it('reads the hours, with the offset the provider writes', () => {
    const h = parseUswanHours(answer([
      { timeInstant: '2026-12-29T17:00:00+01', value: 1.24 },
      { timeInstant: '2026-12-29T18:00:00+01', value: '1.22' },
    ]));
    expect(h).toEqual([
      { time: new Date('2026-12-29T16:00:00Z'), waveHeight: 1.24 },
      { time: new Date('2026-12-29T17:00:00Z'), waveHeight: 1.22 },
    ]);
  });

  // Both came as a 200 on 29-dic-2026 and were read as «no hours», in silence, since the forecast was added.
  it('a refusal is an error that says why, never an empty forecast', () => {
    const refused = (code: string, message: string) => ({ exception: { code, message } }) as unknown as Answer;
    expect(() => parseUswanHours(refused('315', "El modelo 'USWAN' no es aplicable a la variable 'mean_wave_direction'"))).toThrow(/code 315/);
    expect(() => parseUswanHours(refused('217', 'El punto indicado cae fuera'))).toThrow(/code 217/);
    expect(() => parseUswanHours({} as Answer)).toThrow(/no features/);
  });

  it('hours without a single height are not a forecast', () => {
    expect(() => parseUswanHours(answer([{ timeInstant: '2026-12-29T17:00:00+01', value: null }]))).toThrow(/no wave height/);
  });
});
