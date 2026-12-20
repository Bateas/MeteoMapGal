import { describe, it, expect } from 'vitest';
import { windSafetyForSpot, windSafetyCardText, simulatedWindSafety, type WindSafetyArea } from './windSafetyCard';

// 19-dic, 06:00 and 07:00 in Madrid (UTC+1): Ribadavia, the inland alert that the card missed.
const at = (h: number) => Date.UTC(2026, 11, 19, h - 1, 0);
const ribadavia: WindSafetyArea = {
  area: 'embalse', sector: 'embalse', level: 'aviso', singleSource: true, spotIds: ['castrelo'],
  evidence: [{ name: 'Ribadavia', gustKt: 36, meanKt: 17, atMs: at(7), before: { gustKt: 37, atMs: at(6) } }],
};
const vigo: WindSafetyArea = {
  area: 'vigo', sector: 'rias', level: 'peligro', singleSource: false, spotIds: ['cies-ria', 'centro-ria'],
  evidence: [{ name: 'Cíes', gustKt: 53, meanKt: 30, atMs: at(12) }, { name: 'Porto de Vigo', gustKt: 52, meanKt: 25 }, { name: 'Cabo Udra', gustKt: 50, meanKt: 28 }],
};

describe('the spot card says what the push says', () => {
  it('finds the area that covers the spot, or nothing', () => {
    expect(windSafetyForSpot([ribadavia, vigo], 'centro-ria')).toBe(vigo);
    expect(windSafetyForSpot([ribadavia, vigo], 'vao')).toBeNull();
    expect(windSafetyForSpot(null, 'castrelo')).toBeNull();
  });

  it('inland: one station, both readings with their hour', () => {
    expect(windSafetyCardText(ribadavia)).toEqual({
      title: 'Viento fuerte medido cerca',
      detail: 'Rachas de 36 kt en Ribadavia a las 07:00 (antes 37 kt a las 06:00). Lo mide una sola estación.',
    });
  });

  it('peligro: two gusts at most, the hour only when known, and why it matters', () => {
    expect(windSafetyCardText(vigo)).toEqual({
      title: 'Viento muy fuerte medido cerca',
      detail: 'Rachas de 53 kt en Cíes a las 12:00 y 52 kt en Porto de Vigo. Peligroso para embarcaciones ligeras.',
    });
  });

  it('?simwind gives the inland case for Castrelo and never peligro there', () => {
    const [a] = simulatedWindSafety('castrelo,peligro', at(8));
    expect(a.level).toBe('aviso');
    expect(a.singleSource).toBe(true);
    expect(windSafetyForSpot([a], 'castrelo')).toBe(a);
    expect(simulatedWindSafety('cies-ria,peligro', at(8))[0].level).toBe('peligro');
    expect(simulatedWindSafety('', at(8))).toEqual([]);
  });
});
