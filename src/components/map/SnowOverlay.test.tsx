import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { SnowPoint, SnowState } from '../../services/snowField';

vi.mock('react-map-gl/maplibre', () => ({
  Source: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Layer: ({ id }: { id: string }) => <i data-testid={id.replace(/-\d+$/, '')} />,
  Marker: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useMap: () => ({ current: undefined }),
}));
vi.mock('./Ficha', () => ({
  Ficha: ({ children }: { children?: ReactNode }) => <div role="dialog">{children}</div>,
  Note: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
}));
vi.mock('../../api/demElevation', async (orig) => ({ ...(await orig<object>()), loadElevationSampler: vi.fn().mockRejectedValue(new Error('no tiles here')) }));
const fetchSnow = vi.fn<() => Promise<SnowState | null>>();
vi.mock('../../api/snowClient', () => ({ fetchSnow: () => fetchSnow() }));

import { SnowOverlay } from './SnowOverlay';
import { snowDay, snowLabel, snowMarks, snowSpan } from '../../services/snowMarks';
import { useSectorStore } from '../../store/sectorStore';
import { ALL_SECTORS } from '../../config/sectors';

const place = (id: string, name: string, lat: number, lon: number, altM: number, over: Partial<SnowPoint> = {}): SnowPoint => ({ id, name, lat, lon, altM, hours: [], ...over });
const series = Array.from({ length: 6 }, (_, i) => [`2026-12-31T0${i}:00:00Z`, 900, 2] as const);
const ancares = place('mg_10062', 'Ancares', 42.82, -6.92, 1364, { ground: true, mm: 20, grassC: 0.3 });
const poio = place('mg_10201', 'Alto do Poio', 42.71, -7.13, 1330, { hours: series.map(([, l, m]) => [l, m] as const), series });
const manzaneda = { ...poio, id: 'mg_10131', name: 'Cabeza de Manzaneda', lat: 42.26, lon: -7.3, altM: 1758 };
const cebreiro = place('mg_10132', 'O Cebreiro', 42.707, -7.047, 1310, { hours: [[900, 3]], series });

const openZone = (id: string) => useSectorStore.setState({ activeSector: ALL_SECTORS.find((s) => s.id === id)! });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
  openZone('galicia');
});
afterEach(() => { cleanup(); vi.useRealTimers(); fetchSnow.mockReset(); });

describe('the marks', () => {
  it('one per range, the snow on the ground first', () => {
    const marks = snowMarks({ at: '', real: [ancares], possible: [poio, cebreiro] }, 12);
    expect(marks.map((m) => [m.kind, m.point.name])).toEqual([['real', 'Ancares'], ['possible', 'Alto do Poio']]);
  });
  it('a station without snow on the ground, or a forecast of nothing, has none', () => {
    expect(snowMarks({ at: '', real: [{ ...ancares, ground: undefined }], possible: [place('x', 'X', 42, -7, 900)] }, 5)).toEqual([]);
  });
});

describe('when', () => {
  it('a night across two days names both', () => {
    expect(snowSpan('2026-12-30T18:00:00Z', '2026-12-31T00:00:00Z')).toBe('del miércoles 30 a las 19 h al jueves 31 a la 1 h');
  });
});

describe('what is forecast says when', () => {
  const now = Date.parse('2026-12-29T20:00:00Z');
  const [m] = snowMarks({ at: '', real: [], possible: [poio] }, 5);
  it('hoy, mañana, or the weekday, in the time of Galicia', () => {
    expect(snowDay('2026-12-29T22:00:00Z', now)).toBe('hoy');
    expect(snowDay('2026-12-29T19:00:00Z', now)).toBe('hoy');
    expect(snowDay('2026-12-29T23:30:00Z', now)).toBe('mañana');
    expect(snowDay('2026-12-31T00:00:00Z', now)).toBe('jueves');
  });
  it('at every distance: a flake alone read as snow that was there', () => {
    expect(snowLabel(m, 0, now)).toBe('jueves');
    expect(snowLabel(m, 1, now)).toBe('jueves · 7-15 cm');
    expect(snowLabel(m, 2, now)).toBe('Alto do Poio · jueves 1 h · 7-15 cm');
  });
  it('snow on the ground carries no day', () => {
    const [real] = snowMarks({ at: '', real: [ancares], possible: [] }, 5);
    expect([0, 1, 2].map((n) => snowLabel(real, n, now))).toEqual(['', 'más de 15 cm', 'Ancares · más de 15 cm']);
  });
});

describe('the layer', () => {
  it('shows the flakes even when the relief cannot be read, and a tap opens the card', async () => {
    fetchSnow.mockResolvedValue({ at: '', real: [ancares], possible: [manzaneda] });
    render(<SnowOverlay />);
    await vi.advanceTimersByTimeAsync(5_000);
    const flake = await screen.findByRole('button', { name: /Manzaneda: puede dejar 7-15 cm de nieve, mañana/ });
    expect(screen.getByRole('button', { name: /Ancares: nieve en el suelo, más de 15 cm/ })).toBeTruthy();
    fireEvent.click(flake);
    expect(screen.getByRole('dialog').textContent).toContain('Puede dejar 7-15 cm de nieve, el jueves 31, de 1 a 6 h');
  });
  it('draws nothing without snow, and does not ask in the rías or in summer', async () => {
    fetchSnow.mockResolvedValue({ at: '', real: [], possible: [] });
    const { container, unmount } = render(<SnowOverlay />);
    await vi.advanceTimersByTimeAsync(5_000);
    await waitFor(() => expect(fetchSnow).toHaveBeenCalledTimes(1));
    expect(container.innerHTML).toBe('');
    unmount();
    openZone('rias');
    render(<SnowOverlay />);
    await vi.advanceTimersByTimeAsync(5_000);
    cleanup();
    vi.setSystemTime(new Date('2026-07-15T12:00:00Z'));
    openZone('galicia');
    render(<SnowOverlay />);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchSnow).toHaveBeenCalledTimes(1);
  });
});
