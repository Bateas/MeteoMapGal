/**
 * The notice of a change of address: silent at home, an offer elsewhere, a word on arrival.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MoveNotice } from './MoveNotice';
import { moveCard } from '../../services/moveCard';
import { HOME_ORIGIN, SITE_ORIGINS } from '../../config/site';
import { MOVED_IN_KEY, MOVED_IN_EMPTY, MOVED_OUT_KEY } from '../../services/originMove';

const none = () => null;
const having = (key: string) => (k: string) => (k === key ? '1' : null);
const other = SITE_ORIGINS.find((o) => o !== HOME_ORIGIN)!;

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('moveCard', () => {
  it('says nothing at home, unless the visitor has just arrived', () => {
    expect(moveCard(HOME_ORIGIN, '', none)).toBeNull();
    expect(moveCard(HOME_ORIGIN, '', having(MOVED_IN_KEY))).toBe('arrived');
  });

  it('an arrival that brought nothing is told apart', () => {
    expect(moveCard(HOME_ORIGIN, '', (k) => (k === MOVED_IN_KEY ? MOVED_IN_EMPTY : null))).toBe('arrived-empty');
    expect(moveCard(HOME_ORIGIN, '?mudanza=vacia', none)).toBe('arrived-empty');
  });

  it('offers the move on another address of ours, and points to the new one after it', () => {
    expect(moveCard(other, '', none)).toBe('leave');
    expect(moveCard(other, '', having(MOVED_OUT_KEY))).toBe('left');
  });

  it('says nothing on an address that is not ours (a local preview, a copy)', () => {
    expect(moveCard('http://localhost:5173', '', none)).toBeNull();
    expect(moveCard('https://otra.example', '', having(MOVED_IN_KEY))).toBeNull();
  });

  it('can be previewed with ?mudanza', () => {
    expect(moveCard(HOME_ORIGIN, '?mudanza=salir', none)).toBe('leave');
    expect(moveCard(HOME_ORIGIN, '?mudanza=vuelta', none)).toBe('left');
    expect(moveCard(HOME_ORIGIN, '?mudanza=llegada', none)).toBe('arrived');
    expect(moveCard(HOME_ORIGIN, '?mudanza=otra', none)).toBeNull();
  });
});

describe('MoveNotice', () => {
  it('renders nothing on a normal visit', () => {
    const { container } = render(<MoveNotice />);
    expect(container.firstChild).toBeNull();
  });

  it('the offer names the new address and says the settings go along', () => {
    window.history.replaceState(null, '', '/?mudanza=salir');
    render(<MoveNotice />);
    expect(screen.getByText('MeteoMapGal cambia de dirección')).toBeTruthy();
    expect(document.body.textContent).toContain('Tus sitios y ajustes van contigo');
    expect(screen.getByRole('button', { name: 'Ir a la nueva dirección' })).toBeTruthy();
  });

  it('a preview never moves anything: the button only closes the card', () => {
    window.history.replaceState(null, '', '/?mudanza=salir');
    const { container } = render(<MoveNotice />);
    fireEvent.click(screen.getByRole('button', { name: 'Ir a la nueva dirección' }));
    expect(container.firstChild).toBeNull();
    expect(localStorage.getItem(MOVED_OUT_KEY)).toBeNull();
  });

  it('on arrival it says what has to be done again, once', () => {
    localStorage.setItem(MOVED_IN_KEY, '1');
    window.history.replaceState(null, '', '/?mudanza=llegada');
    const { container } = render(<MoveNotice />);
    expect(document.body.textContent).toContain('Si tenías la app instalada o los avisos activados');
    fireEvent.click(screen.getByRole('button', { name: 'Entendido' }));
    expect(container.firstChild).toBeNull();
    expect(localStorage.getItem(MOVED_IN_KEY)).toBeNull();
  });
});

describe('MoveNotice, arrival without the settings', () => {
  it('does not promise what did not come, and still says what has to be done again', () => {
    localStorage.setItem(MOVED_IN_KEY, MOVED_IN_EMPTY);
    window.history.replaceState(null, '', '/?mudanza=vacia');
    const { container } = render(<MoveNotice />);
    expect(document.body.textContent).toContain('no han podido venir');
    expect(document.body.textContent).not.toContain('han venido contigo');
    expect(document.body.textContent).toContain('Si tenías la app instalada o los avisos activados');
    fireEvent.click(screen.getByRole('button', { name: 'Entendido' }));
    expect(container.firstChild).toBeNull();
    expect(localStorage.getItem(MOVED_IN_KEY)).toBeNull();
  });
});
