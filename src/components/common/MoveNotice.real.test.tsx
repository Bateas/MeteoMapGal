/**
 * The notice of the new address in a real move, not in a preview: what leaving packs and where it goes, what a
 * real arrival deletes once read, and the install offer. The card is chosen here; which card shows where is
 * tested in MoveNotice.test.tsx.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';

const world = vi.hoisted(() => ({ card: null as string | null, installed: false, urls: [] as string[] }));

vi.mock('../../services/moveCard', () => ({ moveCard: () => world.card, previewsInstalledApp: () => false }));
vi.mock('../../services/installedApp', () => ({ isInstalledApp: () => world.installed }));
vi.mock('../../api/pushClient', () => ({ getSubscribedSpots: () => [], unsubscribeAllSpots: vi.fn(async () => undefined) }));
vi.mock('../../services/originMove', async (original) => {
  const actual = await original<typeof import('../../services/originMove')>();
  return { ...actual, moveUrl: (...args: Parameters<typeof actual.moveUrl>) => { const url = actual.moveUrl(...args); world.urls.push(url); return url; } };
});

import { MoveNotice } from './MoveNotice';
import { HOME_ORIGIN, SITE_ORIGINS } from '../../config/site';
import { MOVE_PARAM, MOVED_APP_KEY, MOVED_IN_KEY, MOVED_IN_KEPT, MOVED_OUT_KEY, readMove } from '../../services/originMove';
import { unsubscribeAllSpots } from '../../api/pushClient';

afterEach(() => {
  cleanup();
  localStorage.clear();
  world.card = null;
  world.installed = false;
  world.urls = [];
  window.history.replaceState(null, '', '/');
  vi.clearAllMocks();
});

describe('leaving for the new address', () => {
  it('switches the old alerts off, packs what is saved, keeps the page and marks the departure', async () => {
    world.card = 'leave';
    world.installed = true;
    localStorage.setItem('sector-store', JSON.stringify({ state: { activeSectorId: 'rias' }, version: 0 }));
    window.history.replaceState(null, '', '/?spot=cesantes');
    render(<MoveNotice />);
    expect(document.body.textContent).toContain('Tienes la app instalada');
    fireEvent.click(screen.getByRole('button', { name: `Ir a ${new URL(HOME_ORIGIN).host}` }));
    await waitFor(() => expect(world.urls.length).toBe(1));
    expect(unsubscribeAllSpots).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(MOVED_OUT_KEY)).toBe('1');
    const url = new URL(world.urls[0]);
    expect(url.origin).toBe(HOME_ORIGIN);
    expect(url.pathname + url.search).toBe('/?spot=cesantes');
    expect(url.hash.startsWith(`#${MOVE_PARAM}=`)).toBe(true);
    // What travels says the app was installed, and the new address accepts it from this one
    const here = window.location.origin;
    const data = readMove(url.hash, `${here}/`, HOME_ORIGIN, [...SITE_ORIGINS, here]);
    expect(data?.[MOVED_APP_KEY]).toBe('1');
    expect(data?.['sector-store']).toContain('rias');
  });

  it('opened again after having left, the same button repeats the trip', async () => {
    world.card = 'left';
    localStorage.setItem(MOVED_OUT_KEY, '1');
    localStorage.setItem('sector-store', JSON.stringify({ state: { activeSectorId: 'rias' }, version: 0 }));
    render(<MoveNotice />);
    fireEvent.click(screen.getByRole('button', { name: `Ir a ${new URL(HOME_ORIGIN).host}` }));
    await waitFor(() => expect(world.urls.length).toBe(1));
    expect(world.urls[0]).toContain(`#${MOVE_PARAM}=`);
  });
});

describe('a real arrival', () => {
  it('is said once: «Entendido» forgets both marks', () => {
    world.card = 'arrived';
    localStorage.setItem(MOVED_IN_KEY, '1');
    localStorage.setItem(MOVED_APP_KEY, '1');
    const { container } = render(<MoveNotice />);
    expect(document.body.textContent).toContain('Tenías la app instalada');
    expect(document.body.textContent).not.toContain('Vista de prueba');
    fireEvent.click(screen.getByRole('button', { name: 'Entendido' }));
    expect(container.firstChild).toBeNull();
    expect(localStorage.getItem(MOVED_IN_KEY)).toBeNull();
    expect(localStorage.getItem(MOVED_APP_KEY)).toBeNull();
  });

  it('offers the browser\'s own install when it gives one, and only to who had the app installed', () => {
    world.card = 'arrived-kept';
    localStorage.setItem(MOVED_IN_KEY, MOVED_IN_KEPT);
    localStorage.setItem(MOVED_APP_KEY, '1');
    render(<MoveNotice />);
    expect(screen.queryByRole('button', { name: 'Instalar app' })).toBeNull();
    act(() => { window.dispatchEvent(new Event('beforeinstallprompt')); });
    expect(screen.getByRole('button', { name: 'Instalar app' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Entendido' })).toBeTruthy();
    cleanup();
    localStorage.removeItem(MOVED_APP_KEY);
    render(<MoveNotice />);
    act(() => { window.dispatchEvent(new Event('beforeinstallprompt')); });
    expect(screen.queryByRole('button', { name: 'Instalar app' })).toBeNull();
  });
});
