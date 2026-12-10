/**
 * Runs before anything else of the app: a pack of saved settings that arrives in the address (see originMove.ts) has
 * to be on the device BEFORE the stores read what is saved, and that happens while their modules load. So this is
 * the first import of main.tsx and it imports nothing that touches storage.
 * The «#» leaves the address whether the pack was accepted or not.
 */
import { SITE_ORIGINS } from '../config/site';
import { MOVE_PARAM, readMove, applyMove, noteEmptyArrival } from './originMove';

/** In development the two local servers stand for the two addresses, to try a real move. */
const ours: readonly string[] = import.meta.env.DEV ? [...SITE_ORIGINS, 'http://localhost:5173', 'http://localhost:5174'] : SITE_ORIGINS;

try {
  if (window.location.hash.startsWith(`#${MOVE_PARAM}=`)) {
    const data = readMove(window.location.hash, document.referrer, window.location.origin, ours);
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    if (data) applyMove(data, window.localStorage);
    else noteEmptyArrival(document.referrer, window.location.origin, ours, window.localStorage);
  }
} catch {
  // Storage blocked or no window (tests): nothing to move
}
