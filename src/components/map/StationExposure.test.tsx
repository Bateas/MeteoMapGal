import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { StationExposureMap } from '../../services/idwInterpolation';

let table: StationExposureMap = new Map();
vi.mock('../../api/stationExposureClient', () => ({
  fetchStationExposure: () => Promise.resolve(table),
}));

import { StationExposure } from './StationExposure';

beforeEach(() => {
  table = new Map([
    ['mg_10125', { ratio: 0.72, sectors: [0.56, 0.4, 0.89, 0.79, 0.84, 0.9, 0.8, null], status: 'sheltered' }],
    ['nt_dead', { ratio: 0.2, sectors: [], status: 'dead' }],
    ['nt_far', { ratio: 1.2, sectors: [], status: 'unreferenced' }],
  ]);
});

describe('StationExposure', () => {
  it('shows the share of the direction blowing now, and the wheel folded', async () => {
    render(<StationExposure stationId="mg_10125" dirDeg={45} speedKt={12} isStale={false} />);
    expect(await screen.findByText('Con este viento ve el 40 % del viento de los cabos.')).toBeTruthy();
    expect(screen.getByText('Funciona')).toBeTruthy();
    expect(document.querySelector('.gf-expowheel')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Cómo ve el viento/ }));
    expect(document.querySelectorAll('.gf-expowheel path')).toHaveLength(8);
    expect(screen.getByText('sin medir')).toBeTruthy();
    expect(screen.getByText(/con NE, 40 %/)).toBeTruthy();
  });

  it('does not say it works when the reading is old', async () => {
    render(<StationExposure stationId="mg_10125" dirDeg={45} speedKt={12} isStale />);
    await screen.findByText(/del viento de los cabos/);
    expect(screen.queryByText('Funciona')).toBeNull();
  });

  it('says a dead station does not follow the wind', async () => {
    render(<StationExposure stationId="nt_dead" dirDeg={90} speedKt={8} isStale={false} />);
    expect(await screen.findByText('No sigue el viento de la zona.')).toBeTruthy();
  });

  it('draws nothing for a station without a comparable measurement', async () => {
    const { container } = render(<StationExposure stationId="nt_far" dirDeg={90} speedKt={8} isStale={false} />);
    await Promise.resolve();
    await Promise.resolve();
    expect(container.textContent).toBe('');
  });

  it('names a reference site without waiting for the table', () => {
    render(<StationExposure stationId="mg_10126" dirDeg={90} speedKt={8} isStale={false} />);
    expect(screen.getByText(/estaciones de referencia/)).toBeTruthy();
  });
});
