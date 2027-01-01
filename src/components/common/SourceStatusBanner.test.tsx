/**
 * When a source fails the banner names it. A count says nothing to someone who does not know how many there are, and
 * «no responde» on a source that answered a minute ago would be a false alarm.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent } from '@testing-library/react';
import { SourceStatusBanner } from './SourceStatusBanner';
import { useWeatherStore } from '../../store/weatherStore';

const MIN = 60_000;
const down = (errorMessage?: string) => ({ lastSuccess: new Date(Date.now() - 60 * MIN), lastError: new Date(), readingCount: 0, errorMessage });
const up = (dataAgeMin = 12) => ({ lastSuccess: new Date(), lastError: null, readingCount: 12, dataTime: new Date(Date.now() - dataAgeMin * MIN) });
/** Our server answers, with no station of that network in the answer. */
const empty = () => ({ lastSuccess: new Date(), lastError: null, readingCount: 0, dataTime: null });

function seed(sources: Record<string, unknown>) {
  useWeatherStore.setState({ sourceFreshness: new Map(Object.entries(sources)) } as never);
}

afterEach(() => {
  cleanup();
  useWeatherStore.setState({ sourceFreshness: new Map() } as never);
});

describe('the banner of missing sources', () => {
  it('names them, it does not count them', () => {
    seed({ aemet: down(), meteogalicia: down(), meteoclimatic: up() });
    render(<SourceStatusBanner />);
    expect(screen.getByRole('alert').textContent).toContain('Faltan datos de AEMET y MeteoGalicia');
    expect(screen.getByRole('alert').textContent).not.toMatch(/\d+ fuentes/);
  });

  it('with three, a list that reads', () => {
    seed({ aemet: down(), meteogalicia: down(), netatmo: down() });
    render(<SourceStatusBanner />);
    expect(screen.getByRole('alert').textContent).toContain('Faltan datos de AEMET, MeteoGalicia y Netatmo');
  });

  it('all well: nothing at all', () => {
    seed({ aemet: up(), meteogalicia: up() });
    render(<SourceStatusBanner />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an error right after a success a minute ago is not a source down', () => {
    seed({ aemet: { lastSuccess: new Date(Date.now() - MIN), lastError: new Date(), readingCount: 8 } });
    render(<SourceStatusBanner />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('one secondary source down does not raise it; a critical one does', () => {
    seed({ netatmo: down() });
    render(<SourceStatusBanner />);
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    seed({ aemet: down('Sin respuesta') });
    render(<SourceStatusBanner />);
    expect(screen.getByRole('alert').textContent).toContain('Faltan datos de AEMET');
  });

  it('AEMET answered with no station at all: it is missing (1-jan-2027, a day and a half without the banner)', () => {
    seed({ aemet: empty(), meteogalicia: up() });
    render(<SourceStatusBanner />);
    expect(screen.getByRole('alert').textContent).toContain('Faltan datos de AEMET');
    expect(screen.getByRole('alert').textContent).toContain('Ves menos estaciones');
  });

  it('MeteoGalicia answered with readings an hour old: it is missing too', () => {
    seed({ aemet: empty(), meteogalicia: up(60) });
    render(<SourceStatusBanner />);
    expect(screen.getByRole('alert').textContent).toContain('Faltan datos de AEMET y MeteoGalicia');
  });

  it('what the server said of the failure is not for the reader', () => {
    seed({ aemet: down('Error: HTTP 502 from /api/v1') });
    render(<SourceStatusBanner />);
    expect(screen.getByRole('alert').textContent).not.toMatch(/HTTP|Error/);
  });

  it('Weather Underground, SkyX and IPMA neither raise it nor are named', () => {
    seed({ wunderground: down(), skyx: empty(), ipma: empty() });
    render(<SourceStatusBanner />);
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    seed({ aemet: empty(), wunderground: down(), skyx: empty() });
    render(<SourceStatusBanner />);
    expect(screen.getByRole('alert').querySelector('b')!.textContent).toBe('Faltan datos de AEMET');
  });

  it('once closed it stays closed while the same ones come and go, and opens for a new one', () => {
    seed({ aemet: empty(), meteogalicia: up(60) });
    render(<SourceStatusBanner />);
    fireEvent.click(screen.getByRole('alert').querySelector('button')!);
    act(() => seed({ aemet: empty(), meteogalicia: up() }));
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => seed({ aemet: empty(), meteogalicia: up(60) }));
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => seed({ aemet: empty(), meteogalicia: up(), netatmo: empty() }));
    expect(screen.getByRole('alert').textContent).toContain('Faltan datos de AEMET y Netatmo');
  });

  it('goes away on its own when the network comes back', () => {
    seed({ aemet: empty() });
    render(<SourceStatusBanner />);
    expect(screen.getByRole('alert')).toBeTruthy();
    act(() => seed({ aemet: up(70) }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('can be closed', () => {
    seed({ aemet: down() });
    render(<SourceStatusBanner />);
    fireEvent.click(screen.getByRole('alert').querySelector('button')!);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
