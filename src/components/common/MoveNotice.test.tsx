/**
 * The notice of a change of address: silent at home, an offer elsewhere, a word on arrival.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MoveNotice } from './MoveNotice';
import { MOVE_TARGET_ORIGIN, moveCard } from '../../services/moveCard';
import { HOME_ORIGIN, SITE_ORIGINS } from '../../config/site';
import { MOVED_APP_KEY, MOVED_IN_KEY, MOVED_IN_EMPTY, MOVED_OUT_KEY } from '../../services/originMove';

const none = () => null;
const having = (key: string) => (k: string) => (k === key ? '1' : null);
const other = SITE_ORIGINS.find((o) => o !== HOME_ORIGIN)!;
const TARGET = new URL(MOVE_TARGET_ORIGIN).host;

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

  it('the installed-app previews show the same cards', () => {
    expect(moveCard(HOME_ORIGIN, '?mudanza=salir-app', none)).toBe('leave');
    expect(moveCard(HOME_ORIGIN, '?mudanza=vuelta-app', none)).toBe('left');
    expect(moveCard(HOME_ORIGIN, '?mudanza=llegada-app', none)).toBe('arrived');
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
    expect(screen.getByText(`MeteoMapGal se muda a ${TARGET}`)).toBeTruthy();
    expect(document.body.textContent).toContain('tus spots y ajustes van contigo');
    expect(screen.getByRole('button', { name: `Ir a ${TARGET}` })).toBeTruthy();
  });

  it('never says «cambia de dirección»: in a wind app that reads as the wind turning', () => {
    for (const sim of ['salir', 'vuelta', 'llegada', 'vacia', 'guardado', 'salir-app', 'vuelta-app', 'llegada-app']) {
      window.history.replaceState(null, '', `/?mudanza=${sim}`);
      render(<MoveNotice />);
      expect(document.body.textContent).not.toMatch(/cambia de direcci/i);
      cleanup();
    }
  });

  it('a preview names the address the move leads to, and says it moves nothing', () => {
    // Before the switch the home address is the one the visitor is already on: naming it explained nothing
    window.history.replaceState(null, '', '/?mudanza=salir');
    render(<MoveNotice />);
    expect(document.body.textContent).toContain(TARGET);
    expect(document.body.textContent).toContain('Vista de prueba');
  });

  it('someone with the app installed is told before leaving that it has to be installed again', () => {
    window.history.replaceState(null, '', '/?mudanza=salir');
    render(<MoveNotice />);
    expect(document.body.textContent).not.toContain('Tienes la app instalada');
    cleanup();
    window.history.replaceState(null, '', '/?mudanza=salir-app');
    render(<MoveNotice />);
    expect(document.body.textContent).toContain('Tienes la app instalada: allí tendrás que instalarla otra vez y borrar esta');
  });

  it('a preview never moves anything: the button only closes the card', () => {
    window.history.replaceState(null, '', '/?mudanza=salir');
    const { container } = render(<MoveNotice />);
    fireEvent.click(screen.getByRole('button', { name: `Ir a ${TARGET}` }));
    expect(container.firstChild).toBeNull();
    expect(localStorage.getItem(MOVED_OUT_KEY)).toBeNull();
  });

  it('on arrival it says what has to be done again', () => {
    window.history.replaceState(null, '', '/?mudanza=llegada');
    const { container } = render(<MoveNotice />);
    expect(screen.getByRole('heading', { name: `Ya estás en ${TARGET}` })).toBeTruthy();
    expect(document.body.textContent).toContain('Tus spots y ajustes han venido contigo');
    expect(document.body.textContent).toContain('Si tenías la app instalada o los avisos activados');
    fireEvent.click(screen.getByRole('button', { name: 'Entendido' }));
    expect(container.firstChild).toBeNull();
  });

  it('a preview deletes nothing: someone who has really just arrived keeps their card', () => {
    localStorage.setItem(MOVED_IN_KEY, '1');
    localStorage.setItem(MOVED_APP_KEY, '1');
    window.history.replaceState(null, '', '/?mudanza=llegada');
    render(<MoveNotice />);
    fireEvent.click(screen.getByRole('button', { name: 'Entendido' }));
    expect(localStorage.getItem(MOVED_IN_KEY)).toBe('1');
    expect(localStorage.getItem(MOVED_APP_KEY)).toBe('1');
  });

  it('back on the old address the button offers the trip again, and in a preview it only closes', () => {
    window.history.replaceState(null, '', '/?mudanza=vuelta');
    const { container } = render(<MoveNotice />);
    expect(screen.getByRole('heading', { name: `MeteoMapGal ya está en ${TARGET}` })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `Ir a ${TARGET}` }));
    expect(container.firstChild).toBeNull();
    expect(localStorage.getItem(MOVED_OUT_KEY)).toBeNull();
  });

  it('settings that were not kept because this browser had its own are not said to have come', () => {
    window.history.replaceState(null, '', '/?mudanza=guardado');
    render(<MoveNotice />);
    expect(document.body.textContent).toContain('Aquí ya había spots y ajustes guardados y se han dejado como estaban');
    expect(document.body.textContent).not.toContain('han venido contigo');
  });

  it('only someone with alerts switched on is told that they are switched off on leaving', () => {
    window.history.replaceState(null, '', '/?mudanza=salir');
    render(<MoveNotice />);
    expect(document.body.textContent).not.toContain('Tus avisos se apagan aquí');
    cleanup();
    localStorage.setItem('meteomap-push-spots', '["cesantes"]');
    render(<MoveNotice />);
    expect(document.body.textContent).toContain('Tus avisos se apagan aquí: actívalos otra vez allí');
  });

  it('the card is a named region with a heading, not a status that nobody hears', () => {
    window.history.replaceState(null, '', '/?mudanza=salir');
    render(<MoveNotice />);
    expect(screen.getByRole('region', { name: 'Nueva dirección web de MeteoMapGal' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('the address the previews name is one of ours', () => {
    expect((SITE_ORIGINS as readonly string[]).includes(MOVE_TARGET_ORIGIN)).toBe(true);
  });
});

describe('MoveNotice, arrival from an installed app', () => {
  it('says to install it again from here, in which browser, and to remove the old one', () => {
    window.history.replaceState(null, '', '/?mudanza=llegada-app');
    render(<MoveNotice />);
    expect(document.body.textContent).toContain('Tenías la app instalada: instálala otra vez desde aquí y borra la antigua');
    expect(document.body.textContent).not.toContain('Si tenías la app instalada o los avisos activados');
    // Inside the old app's window there may be no browser menu: the card names the browser to open
    expect(document.body.textContent).toContain(`abre ${TARGET} en Chrome`);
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
  });
});
