/**
 * The install card keeps quiet while the notice of the new address is speaking: inviting to install on the address
 * the app is leaving contradicts it, and two cards offering the same install trip over each other.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';

const site = vi.hoisted(() => ({ ours: [] as string[], home: '' }));
vi.mock('../../config/site', () => ({
  get HOME_ORIGIN() { return site.home; },
  isSiteOrigin: (origin: string) => site.ours.includes(origin),
}));

import { PwaInstallBanner } from './PwaInstallBanner';
import { MOVED_IN_KEY } from '../../services/originMove';

const ELSEWHERE = 'https://nueva.example';
const width = window.innerWidth;

beforeEach(() => {
  // A phone on its third day: the card would show
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
  localStorage.setItem('pwa-visit-count', '3');
  site.ours = [];
  site.home = '';
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
});

const offered = (): boolean => {
  const { container } = render(<PwaInstallBanner />);
  act(() => { window.dispatchEvent(new Event('beforeinstallprompt')); });
  return container.textContent?.includes('Instalar MeteoMapGal') ?? false;
};

describe('PwaInstallBanner', () => {
  it('invites to install on the home address and on a copy that is not ours', () => {
    expect(offered()).toBe(true);
    cleanup();
    site.ours = [window.location.origin, ELSEWHERE];
    site.home = window.location.origin;
    expect(offered()).toBe(true);
  });

  it('says nothing on an address of ours the app is moving out of', () => {
    site.ours = [window.location.origin, ELSEWHERE];
    site.home = ELSEWHERE;
    expect(offered()).toBe(false);
  });

  it('waits while the arrival card has not been read', () => {
    localStorage.setItem(MOVED_IN_KEY, '1');
    expect(offered()).toBe(false);
  });
});
