/**
 * Which card the notice of a change of address shows (components/common/MoveNotice.tsx), decided from the
 * address the app is opened on and the two marks a move leaves behind. Pure: the reader of the marks is passed in.
 */
import { HOME_ORIGIN, isSiteOrigin } from '../config/site';
import { MOVED_IN_KEY, MOVED_IN_EMPTY, MOVED_IN_KEPT, MOVED_OUT_KEY } from './originMove';

/**
 * The address the app is moving to. Only the previews of the notice (`?mudanza=`) read it, so that before the
 * switch they name the address people will be sent to and not the one they are already on. After the switch it
 * is HOME_ORIGIN. It lives here and not in config/site.ts because only the web needs it.
 */
export const MOVE_TARGET_ORIGIN: string = 'https://meteomapgal.com';

export type MoveCard = 'leave' | 'left' | 'arrived' | 'arrived-empty' | 'arrived-kept';

const read = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };

/** A preview asked for the installed-app wording (`?mudanza=salir-app`, `vuelta-app`, `llegada-app`). */
export const previewsInstalledApp = (search: string): boolean =>
  (new URLSearchParams(search).get('mudanza') ?? '').endsWith('-app');

export function moveCard(origin: string, search: string, get: (key: string) => string | null = read): MoveCard | null {
  const sim = (new URLSearchParams(search).get('mudanza') ?? '').replace(/-app$/, '');
  if (sim === 'salir') return 'leave';
  if (sim === 'vuelta') return 'left';
  if (sim === 'llegada') return 'arrived';
  if (sim === 'vacia') return 'arrived-empty';
  if (sim === 'guardado') return 'arrived-kept';
  if (origin === HOME_ORIGIN) {
    const mark = get(MOVED_IN_KEY);
    if (!mark) return null;
    if (mark === MOVED_IN_KEPT) return 'arrived-kept';
    return mark === MOVED_IN_EMPTY ? 'arrived-empty' : 'arrived';
  }
  if (!isSiteOrigin(origin)) return null;
  return get(MOVED_OUT_KEY) ? 'left' : 'leave';
}
