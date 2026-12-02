import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { OpinaPage } from './OpinaPage';
import { useUIStore } from '../../store/uiStore';

describe('OpinaPage', () => {
  beforeEach(() => {
    useUIStore.setState({ opinaChannel: 'wa' });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useUIStore.setState({ opinaChannel: null });
  });

  it('renders nothing when closed', () => {
    useUIStore.setState({ opinaChannel: null });
    const { container } = render(<OpinaPage />);
    expect(container.innerHTML).toBe('');
  });

  it('asks the profile first and only then the rest; sending needs the profile', () => {
    render(<OpinaPage />);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByText(/qué miras hoy/i)).toBeNull();
    const sendBtn = screen.getByRole('button', { name: 'Enviar' }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: /escuela o un negocio/i }));
    expect(screen.getByText(/qué miras hoy/i)).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: /en mi web, con mi nombre/i })).toBeTruthy();
    expect(sendBtn.disabled).toBe(false);
  });

  it('gives the MeteoMap address for questions and for removing a contact', () => {
    render(<OpinaPage />);
    fireEvent.click(screen.getByRole('radio', { name: /por mi cuenta/i }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('ola@meteomapgal.com');
    expect(dialog.textContent).not.toContain('svh.forxaxr.com');
  });

  it('a contact that is not an e-mail or phone blocks the send and says why', () => {
    render(<OpinaPage />);
    fireEvent.click(screen.getByRole('radio', { name: /por mi cuenta/i }));
    fireEvent.change(screen.getByLabelText(/correo o un teléfono/i), { target: { value: 'llamadme' } });
    expect((screen.getByRole('button', { name: 'Enviar' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/no parece un correo/i)).toBeTruthy();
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
  });
});
