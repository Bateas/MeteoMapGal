import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { OpinaPage } from './OpinaPage';
import { useUIStore } from '../../store/uiStore';
import { opinaAlreadySent } from '../../services/opinaInApp';

describe('OpinaPage', () => {
  beforeEach(() => {
    localStorage.clear();
    useUIStore.setState({ opinaChannel: 'wa', opinaProfile: null });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
    useUIStore.setState({ opinaChannel: null, opinaProfile: null });
  });

  it('renders nothing when closed', () => {
    useUIStore.setState({ opinaChannel: null });
    const { container } = render(<OpinaPage />);
    expect(container.innerHTML).toBe('');
  });

  it('a link with a profile opens on that profile and its questions, and it can still be changed', () => {
    useUIStore.setState({ opinaChannel: 'correo', opinaProfile: 'empresa' });
    render(<OpinaPage />);
    expect(screen.getByRole('radio', { name: /empresa con trabajo al aire libre/i }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/¿Quién decide parar por el tiempo\?/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Enviar' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('radio', { name: /por mi cuenta/i }));
    expect(screen.queryByText(/¿Quién decide parar por el tiempo\?/)).toBeNull();
  });

  it('asks the profile first and only then the rest; sending needs the profile', () => {
    render(<OpinaPage />);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByText(/qué miras hoy/i)).toBeNull();
    const sendBtn = screen.getByRole('button', { name: 'Enviar' }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: /escuela o un negocio/i }));
    expect(screen.getByText(/¿Qué miráis hoy para decidir\?/)).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: /en directo, en mi web/i })).toBeTruthy();
    expect(sendBtn.disabled).toBe(false);
  });

  it('a company gets company questions and no price; a person gets a concrete price', () => {
    render(<OpinaPage />);
    fireEvent.click(screen.getByRole('radio', { name: /empresa con trabajo al aire libre/i }));
    expect(screen.getByText(/¿Cuántos sois\?/)).toBeTruthy();
    expect(screen.getByText(/¿Quién decide parar por el tiempo\?/)).toBeTruthy();
    expect(screen.getByText(/un día parado o parar tarde/)).toBeTruthy();
    expect(screen.getByText(/gratis un mes en una obra/)).toBeTruthy();
    expect(screen.queryByText(/Si costara/)).toBeNull();
    expect(screen.queryByText(/cuánto pagarías/i)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /por mi cuenta/i }));
    expect(screen.getByText(/Si costara 1 € al mes, ¿te apuntarías\?/)).toBeTruthy();
    expect(screen.getByText(/¿Le preguntarías al mapa por tu sitio\?/)).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Si acierta, sí' })).toBeTruthy();
    expect(screen.queryByText(/¿Cuántos sois\?/)).toBeNull();
  });

  it('a business is asked in plural all the way; a person in singular', () => {
    render(<OpinaPage />);
    fireEvent.click(screen.getByRole('radio', { name: /empresa con trabajo al aire libre/i }));
    expect(screen.getByText(/¿Qué miráis hoy para decidir\?/)).toBeTruthy();
    expect(screen.getByText(/¿Qué os falla\?/)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /por mi cuenta/i }));
    expect(screen.getByText(/¿Qué miras hoy para decidir\?/)).toBeTruthy();
    expect(screen.getByText(/¿Qué te falla\?/)).toBeTruthy();
    expect(screen.getByText(/el tiempo te estropea una salida o un plan/)).toBeTruthy();
  });

  it('asks no contact, shows no address and links the privacy policy', () => {
    render(<OpinaPage />);
    fireEvent.click(screen.getByRole('radio', { name: /por mi cuenta/i }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelectorAll('input[type="text"]:not([name="url_hp"])').length).toBe(0);
    expect(dialog.textContent).not.toMatch(/@|Vortal/);
    expect(dialog.textContent).toMatch(/No guardamos datos personales/);
    const link = screen.getByRole('link', { name: /política de privacidad/i }) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/guia/legal');
  });

  it('sends the channel and the answers, and thanks', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ status: 201 });
    vi.stubGlobal('fetch', fetchMock);
    render(<OpinaPage />);
    fireEvent.click(screen.getByRole('radio', { name: /monto eventos/i }));
    fireEvent.click(screen.getByRole('checkbox', { name: /rayos cerca del recinto/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }));
    await waitFor(() => expect(screen.getByText(/gracias/i)).toBeTruthy());
    const body = JSON.parse((fetchMock.mock.calls[0] as [string, { body: string }])[1].body);
    expect(body.profile).toBe('eventos');
    expect(body.channel).toBe('wa');
    expect(body.useful).toEqual(['aviso_rayos']);
    expect(body.station).toBeNull();
    expect(body.website).toBe('');
    expect(body.contact).toBeUndefined();
    // More to say or wants to try it: the app's own form, opened from the thanks
    fireEvent.click(screen.getByRole('button', { name: 'Opinión' }));
    expect(useUIStore.getState().feedbackOpen).toBe(true);
    expect(useUIStore.getState().opinaChannel).toBeNull();
    // And that form does not offer the survey again on this device
    expect(opinaAlreadySent()).toBe(true);
  });

  it('a survey that could not be sent is still offered', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    render(<OpinaPage />);
    fireEvent.click(screen.getByRole('radio', { name: /por mi cuenta/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(opinaAlreadySent()).toBe(false);
  });
});
