/**
 * The spot card keeps the place of its wind chart while the forecast is on its way, and marks it as the end of the
 * first look (`data-peek-end`), so the sheet of a phone opens at its final height instead of growing a second later.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';

const { pending, forecast } = vi.hoisted(() => ({
  pending: () => new Promise<never>(() => {}),
  forecast: { reject: null as null | ((e: Error) => void) },
}));

vi.mock('../../services/spotForecastFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/spotForecastFetch')>()),
  fetchSpotForecast: vi.fn(() => new Promise((_, reject) => { forecast.reject = reject; })),
}));
vi.mock('../../api/marineClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/marineClient')>()),
  fetchMarineForecast: vi.fn(pending),
  fetchMarineData: vi.fn(pending),
}));
vi.mock('../../api/meteoSixClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/meteoSixClient')>()),
  fetchMeteoSixSeaTemp: vi.fn(pending),
}));
vi.mock('../../api/swanGetFeatureInfo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/swanGetFeatureInfo')>()),
  fetchSwanHsAt: vi.fn(pending),
}));
vi.mock('../../api/tideClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/tideClient')>()),
  fetchTidePredictions: vi.fn(pending),
  fetchTides48h: vi.fn(pending),
}));

import { SpotPopup } from './SpotPopup';
import { ALL_SPOTS } from '../../config/spots';
import { useSpotStore } from '../../store/spotStore';
import type { SpotScore } from '../../services/spotScoringEngine';

const spot = ALL_SPOTS.find((s) => s.id === 'castrelo')!;
const surf = ALL_SPOTS.find((s) => s.category === 'surf')!;

function score(spotId: string, over: Partial<SpotScore> = {}): SpotScore {
  return {
    spotId, spotName: spotId, verdict: 'light', score: 30, summary: '',
    wind: { stationCount: 3, avgSpeedKt: 7, rawAvgSpeedKt: 7, dominantDir: 'SW', dirDeg: 225 },
    waves: null, effectiveWindKt: 7, gustKt: 9, windDirDeg: 225, provisional: false, hardGateTriggered: null, thermal: null,
    computedAt: new Date(), ...over,
  } as unknown as SpotScore;
}

const place = () => document.querySelector('.gf-plotwait');

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(pending));
  forecast.reject = null;
  useSpotStore.setState({ spotForecasts: new Map(), scores: new Map() } as never);
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('the place of the wind chart in the spot card', () => {
  it('is kept while the forecast is being asked for, and marks where the first look ends', () => {
    render(<SpotPopup spot={spot} score={score(spot.id)} />);
    expect(place()).not.toBeNull();
    expect(place()!.hasAttribute('data-peek-end')).toBe(true);
    expect(place()!.getAttribute('aria-hidden')).toBe('true');
    expect(document.querySelectorAll('[data-peek-end]')).toHaveLength(1);
  });

  it('is kept while the figure is still «calculando»', () => {
    render(<SpotPopup spot={spot} score={score(spot.id, { provisional: true })} />);
    expect(place()).not.toBeNull();
  });

  it('goes when the forecast fails: no empty box left behind', async () => {
    render(<SpotPopup spot={spot} score={score(spot.id)} />);
    expect(place()).not.toBeNull();
    await act(async () => { forecast.reject!(new Error('sin respuesta')); await Promise.resolve(); });
    expect(place()).toBeNull();
  });

  it('a surf beach keeps no place for it: its own chart ends the first look', () => {
    render(<SpotPopup spot={surf} score={score(surf.id)} />);
    expect(place()).toBeNull();
  });
});

/**
 * The state line while the verdict is on its way stands in one row as tall as the figure that replaces it. With
 * the chip on a row of its own and the words under it, the block was 75 to 96 px against the 42 of the verdict,
 * and a sheet opened from a link in the cold rose 22 px and then dropped 55 (measured at 375x812, 3-dic).
 */
describe('the state line while the verdict is on its way', () => {
  const wait = () => document.querySelector('.gf-big--wait');

  it('no score yet: chip and words in one row, nothing hanging under it', () => {
    render(<SpotPopup spot={spot} />);
    expect(wait()).not.toBeNull();
    expect(wait()!.querySelector('.gf-chip')).not.toBeNull();
    expect(wait()!.querySelector('.gf-waitcol')!.textContent).toBe('Calculando condiciones (esperando estaciones)…');
    expect(wait()!.querySelector('.gf-side')).toBeNull();
  });

  it('a provisional score: one short line, and the heading and the stations so far on the second', () => {
    render(<SpotPopup spot={spot} score={score(spot.id, { provisional: true })} />);
    expect(wait()!.querySelector('.gf-pending')!.textContent).toBe('Calculando condiciones…');
    const note = wait()!.querySelector('.gf-waitnote')!.textContent ?? '';
    expect(note).toMatch(/^(del [A-Z]+ \d+°|dirección variable) · 3 estaciones por ahora$/);
    // The figure stays withheld
    expect(wait()!.textContent).not.toMatch(/\bkt\b|nudos/);
    expect(wait()!.querySelector('.gf-side')).toBeNull();
  });

  it('one station is not «1 estaciones»', () => {
    const one = score(spot.id, { provisional: true });
    render(<SpotPopup spot={spot} score={{ ...one, wind: { ...one.wind!, stationCount: 1 } }} />);
    expect(wait()!.querySelector('.gf-waitnote')!.textContent).toContain('1 estación por ahora');
  });

  it('the settled verdict is not in the waiting row', () => {
    render(<SpotPopup spot={spot} score={score(spot.id)} />);
    expect(wait()).toBeNull();
    expect(document.querySelector('.gf-big .gf-figure')).not.toBeNull();
  });

  it('the row is as tall as the figure: no wrap, and the height of 36 and 40 px type at 1.05', async () => {
    // Node through a string variable: the app tsconfig carries no Node types (same as FieldDrawer.test.tsx).
    const fsModule = 'node:fs';
    const { readFileSync } = await import(/* @vite-ignore */ fsModule);
    const css: string = readFileSync('src/styles/ficha.css', 'utf8');
    expect(css).toMatch(/\.gf-big--wait\s*\{[^}]*flex-wrap:\s*nowrap[^}]*min-height:\s*38px/);
    expect(css).toMatch(/\.gf-sheetwrap \.gf-big--wait\s*\{[^}]*min-height:\s*42px/);
    expect(css).toMatch(/\.gf-figure\s*\{[^}]*font:\s*700 36px\/1\.05/);
    expect(css).toMatch(/\.gf-sheetwrap \.gf-figure\s*\{[^}]*font-size:\s*40px/);
  });
});
