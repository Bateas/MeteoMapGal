import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';

vi.mock('react-map-gl/maplibre', () => ({
  Source: ({ id, children }: { id: string; children?: React.ReactNode }) => <div data-source={id}>{children}</div>,
  Layer: () => null,
  useMap: () => ({ current: null }),
}));

const fetchMarineData = vi.fn();
vi.mock('../../api/marineClient', () => ({ fetchMarineData: (...a: unknown[]) => fetchMarineData(...a) }));

import { SwanWaveOverlay } from './SwanWaveOverlay';
import { useSectorStore } from '../../store/sectorStore';
import { useMapStyleStore } from '../../store/mapStyleStore';
import { useUIStore } from '../../store/uiStore';

const sourceIds = (c: HTMLElement) => [...c.querySelectorAll('[data-source]')].map((e) => e.getAttribute('data-source'));

describe('SwanWaveOverlay: three states of its server', () => {
  let answer: (r: { ok: boolean }) => void;
  let fail: (e: Error) => void;

  beforeEach(() => {
    useSectorStore.getState().switchSector('rias');
    useMapStyleStore.setState({ showSwan: true });
    useUIStore.setState({ isMobile: false });
    fetchMarineData.mockReset().mockResolvedValue({ waveHeight: 1.2 });
    vi.stubGlobal('fetch', vi.fn(() => new Promise((res, rej) => { answer = res; fail = rej; })));
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('says nothing and asks nobody else while the check is on its way', () => {
    const { container } = render(<SwanWaveOverlay />);
    expect(screen.queryByText(/sin servicio/)).toBeNull();
    expect(screen.queryByText('Oleaje (modelo)')).toBeNull();
    expect(fetchMarineData).not.toHaveBeenCalled();
    expect(sourceIds(container)).toEqual([]);
  });

  it('server up: tiles and the panel, never the fallback', async () => {
    const { container } = render(<SwanWaveOverlay />);
    await act(async () => { answer({ ok: true }); });
    expect(screen.getByText('Oleaje (modelo)')).toBeInTheDocument();
    expect(sourceIds(container)).toEqual(['swan-wave']);
    expect(fetchMarineData).not.toHaveBeenCalled();
    expect(screen.queryByText(/sin servicio/)).toBeNull();
  });

  it('server down: notice and points from the other model', async () => {
    const { container } = render(<SwanWaveOverlay />);
    await act(async () => { answer({ ok: false }); });
    expect(screen.getByText('Oleaje (modelo) sin servicio')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/en 6 puntos/)).toBeInTheDocument());
    expect(fetchMarineData).toHaveBeenCalledTimes(6);
    expect(sourceIds(container)).toEqual(['swan-fallback']);
  });

  it('a failed check counts as down', async () => {
    render(<SwanWaveOverlay />);
    await act(async () => { fail(new Error('timeout')); });
    expect(screen.getByText('Oleaje (modelo) sin servicio')).toBeInTheDocument();
  });

  it('says so on a phone too, which used to show dots with no explanation', async () => {
    useUIStore.setState({ isMobile: true });
    render(<SwanWaveOverlay />);
    await act(async () => { answer({ ok: false }); });
    expect(screen.getByText('Oleaje (modelo) sin servicio')).toBeInTheDocument();
  });

  it('never names the model or says forecast on screen', async () => {
    const { container } = render(<SwanWaveOverlay />);
    await act(async () => { answer({ ok: true }); });
    expect(container.textContent).not.toMatch(/SWAN|forecast/i);
    for (const el of container.querySelectorAll('[aria-label]')) {
      expect(el.getAttribute('aria-label')).not.toMatch(/SWAN|forecast/i);
    }
  });
});

describe('SwanWaveOverlay: the slider stops where the model ends', () => {
  const CAPS = '<Dimension name="time" units="unknown">2026-12-01T00:00:00.000Z/2026-12-22T00:00:00.000Z/PT1H</Dimension>';
  let answers: Array<(r: unknown) => void>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T11:45:00Z'));
    useSectorStore.getState().switchSector('rias');
    useMapStyleStore.setState({ showSwan: true });
    useUIStore.setState({ isMobile: false });
    answers = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise((res) => { answers.push(res); })));
  });

  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('20-dic: the run ended at +37 h, so the slider ends there and stays on screen', async () => {
    render(<SwanWaveOverlay />);
    await act(async () => { answers[0]({ ok: true }); });
    await act(async () => { answers[1]({ ok: true, text: async () => CAPS }); });
    const slider = screen.getByRole('slider', { name: 'Hora de la previsión de oleaje' });
    expect(slider.getAttribute('max')).toBe('37');
    expect(screen.getByText('+37 h')).toBeInTheDocument();
    expect(screen.queryByText('+48 h')).toBeNull();
  });

  it('unreadable range: keeps +48 h, as before', async () => {
    render(<SwanWaveOverlay />);
    await act(async () => { answers[0]({ ok: true }); });
    await act(async () => { answers[1]({ ok: false }); });
    expect(screen.getByRole('slider', { name: 'Hora de la previsión de oleaje' }).getAttribute('max')).toBe('48');
  });
});
