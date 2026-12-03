import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { FeedbackModal } from './FeedbackModal';
import { useUIStore } from '../../store/uiStore';
import { markOpinaSent, opinaAlreadySent } from '../../services/opinaInApp';

const installed = (on: boolean) => vi.stubGlobal('matchMedia', vi.fn((q: string) => ({ matches: on && q.includes('standalone') })));
const tab = (name: string) => screen.getByRole('tab', { name });
const selected = (name: string) => tab(name).getAttribute('aria-selected') === 'true';
const firstQuestion = () => screen.findByText('1. ¿Qué te describe mejor?');
const message = () => screen.getByRole('textbox', { name: 'Tu mensaje', hidden: true }) as HTMLTextAreaElement;

describe('the «Encuesta» tab of the «Opinión» dialog', () => {
  beforeEach(() => {
    localStorage.clear();
    useUIStore.setState({ feedbackOpen: true, opinaChannel: null });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
    useUIStore.setState({ feedbackOpen: false, opinaChannel: null });
  });

  it('opens on the message; the survey is one tab away and its questions only come when asked', async () => {
    render(<FeedbackModal />);
    expect(selected('Mensaje')).toBe(true);
    expect(screen.getByRole('textbox', { name: 'Tu mensaje' })).toBeTruthy();
    expect(screen.queryByText('1. ¿Qué te describe mejor?')).toBeNull();
    fireEvent.click(tab('Encuesta'));
    expect(await firstQuestion()).toBeTruthy();
    expect(selected('Encuesta')).toBe(true);
    // The message form is out of the way, not on screen with the survey
    expect(screen.queryByRole('textbox', { name: 'Tu mensaje' })).toBeNull();
  });

  it('sends as «web» from a browser tab, thanks, and the way to say more is the «Mensaje» tab', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ status: 201 });
    vi.stubGlobal('fetch', fetchMock);
    render(<FeedbackModal />);
    fireEvent.click(tab('Encuesta'));
    await firstQuestion();
    fireEvent.click(screen.getByRole('radio', { name: /por mi cuenta/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }));
    await waitFor(() => expect(screen.getByText('Gracias.')).toBeTruthy());
    const [url, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(url).toBe('/api/v1/opina');
    expect(JSON.parse(init.body).channel).toBe('web');
    expect(opinaAlreadySent()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Mensaje' }));
    expect(selected('Mensaje')).toBe(true);
    expect(useUIStore.getState().feedbackOpen).toBe(true);
    // The link's own page was never opened: this is the dialog's tab, not a second window
    expect(useUIStore.getState().opinaChannel).toBeNull();
  });

  it('sends as «app» when the app is installed', async () => {
    installed(true);
    const fetchMock = vi.fn().mockResolvedValue({ status: 201 });
    vi.stubGlobal('fetch', fetchMock);
    render(<FeedbackModal />);
    fireEvent.click(tab('Encuesta'));
    await firstQuestion();
    fireEvent.click(screen.getByRole('radio', { name: /por mi cuenta/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls[0] as [string, { body: string }])[1].body).channel).toBe('app');
  });

  it('on a device that already sent it, the tab says so and asks before showing the questions again', async () => {
    markOpinaSent();
    render(<FeedbackModal />);
    fireEvent.click(tab('Encuesta'));
    expect(screen.getByText(/Ya enviaste la encuesta desde este dispositivo/)).toBeTruthy();
    expect(screen.queryByText('1. ¿Qué te describe mejor?')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Contestar otra vez' }));
    expect(await firstQuestion()).toBeTruthy();
  });

  it('going to the other tab and back keeps both the answers and the message', async () => {
    render(<FeedbackModal />);
    fireEvent.change(message(), { target: { value: 'Falta la playa de Samil' } });
    fireEvent.click(tab('Encuesta'));
    await firstQuestion();
    fireEvent.click(screen.getByRole('radio', { name: /escuela o un negocio/i }));
    fireEvent.click(tab('Mensaje'));
    expect(message().value).toBe('Falta la playa de Samil');
    fireEvent.click(tab('Encuesta'));
    expect(screen.getByRole('radio', { name: /escuela o un negocio/i }).getAttribute('aria-checked')).toBe('true');
  });

  it('the arrow keys move between the two tabs', async () => {
    render(<FeedbackModal />);
    fireEvent.keyDown(tab('Mensaje'), { key: 'ArrowRight' });
    expect(selected('Encuesta')).toBe(true);
    expect(document.activeElement).toBe(tab('Encuesta'));
    await firstQuestion();
    fireEvent.keyDown(tab('Encuesta'), { key: 'ArrowLeft' });
    expect(selected('Mensaje')).toBe(true);
  });

  it('closed on the survey, it opens again on the message', async () => {
    render(<FeedbackModal />);
    fireEvent.click(tab('Encuesta'));
    await firstQuestion();
    fireEvent.click(screen.getByRole('button', { name: 'Ahora no' }));
    expect(useUIStore.getState().feedbackOpen).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => useUIStore.getState().setFeedbackOpen(true));
    expect(selected('Mensaje')).toBe(true);
    expect(screen.queryByText('1. ¿Qué te describe mejor?')).toBeNull();
  });

  it('the keyboard stays inside the dialog and skips the tab that is not showing', async () => {
    render(<FeedbackModal />);
    fireEvent.click(tab('Encuesta'));
    await firstQuestion();
    fireEvent.click(tab('Mensaje'));
    // Back on the message, the survey is still there but hidden. The last thing to reach is «Cancelar»
    // («Enviar» is disabled with no text); the survey's buttons come after it and must not count.
    const last = screen.getByRole('button', { name: 'Cancelar' });
    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cerrar' }));
  });
});
