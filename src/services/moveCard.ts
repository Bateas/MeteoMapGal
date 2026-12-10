/**
 * Which card the notice of a change of address shows (components/common/MoveNotice.tsx), decided from the
 * address the app is opened on and the two marks a move leaves behind. Pure: the reader of the marks is passed in.
 */
import { HOME_ORIGIN, isSiteOrigin } from '../config/site';
import { MOVED_IN_KEY, MOVED_OUT_KEY } from './originMove';

export type MoveCard = 'leave' | 'left' | 'arrived';

const read = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };

export function moveCard(origin: string, search: string, get: (key: string) => string | null = read): MoveCard | null {
  const sim = new URLSearchParams(search).get('mudanza');
  if (sim === 'salir') return 'leave';
  if (sim === 'vuelta') return 'left';
  if (sim === 'llegada') return 'arrived';
  if (origin === HOME_ORIGIN) return get(MOVED_IN_KEY) ? 'arrived' : null;
  if (!isSiteOrigin(origin)) return null;
  return get(MOVED_OUT_KEY) ? 'left' : 'leave';
}
