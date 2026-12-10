/**
 * Moving house: when MeteoMapGal changes address, a browser sees a different site and everything saved on the
 * device stays behind. This carries what matters from the old address to the new one, once and on the person's click.
 *
 * How: the old page packs a short list of saved values and opens the new address with them after the «#». That part
 * of an address never travels to a server and is in no log. The new page keeps what it does not already have and
 * removes the «#» at once.
 *
 * What makes it safe to accept:
 *  - it only comes from another address of ours (the page that sent the visitor here), never from a pasted link;
 *  - only the keys listed here, each checked for its shape;
 *  - it never overwrites what this device already has. A different observer code waits for a yes, like any other.
 * What cannot move: the installed app and the notification permission belong to the address. The notice says so.
 */
import { OBSERVER_CODE_RE } from './fieldReport';

export const MOVE_PARAM = 'traslado';
/** Set on arrival, so the new address can say once what came along. */
export const MOVED_IN_KEY = 'mmg-moved-in';
/** Set on leaving, so the old address stops offering the move and points to the new one. */
export const MOVED_OUT_KEY = 'mmg-moved-out';
/** Travels with the move when the old address ran as an installed app, so the new one can say «install it again». */
export const MOVED_APP_KEY = 'mmg-moved-app';

const OBSERVER_KEY = 'mmg-observer';
const OBSERVER_PENDING_KEY = 'mmg-observer-pending';
const SPOT_STORE_KEY = 'spot-store';
/** Saved settings carried whole. In order of importance: the last ones are dropped first if the pack is too big. */
const STORE_KEYS = ['sector-store', 'meteomap-ui', 'meteomap-theme', 'meteomap-map-style', 'meteomap-layer-prefs', 'user-spot-store'] as const;

/** An address longer than this is not ours: the pack is a handful of settings. */
export const MAX_MOVE_CHARS = 48_000;

type Reader = Pick<Storage, 'getItem'>;
type Writer = Pick<Storage, 'getItem' | 'setItem'>;
export type MoveData = Record<string, string>;

/** A setting as the stores save it: a JSON object with its state inside. */
function isSavedStore(raw: string): boolean {
  try {
    const v: unknown = JSON.parse(raw);
    return v != null && typeof v === 'object' && !Array.isArray(v)
      && typeof (v as { state?: unknown }).state === 'object' && (v as { state?: unknown }).state !== null;
  } catch { return false; }
}

/** Of the spots' store, only which spot is open and which is the favourite: its wind history is rebuilt in minutes. */
function slimSpotStore(raw: string): string | null {
  try {
    const v = JSON.parse(raw) as { state?: { activeSpotId?: unknown; favoriteSpotId?: unknown }; version?: unknown };
    const state: Record<string, string> = {};
    for (const k of ['activeSpotId', 'favoriteSpotId'] as const) {
      const id = v?.state?.[k];
      if (typeof id === 'string' && /^[a-z0-9-]{0,64}$/.test(id)) state[k] = id;
    }
    if (Object.keys(state).length === 0) return null;
    return JSON.stringify({ state, version: typeof v.version === 'number' ? v.version : 0 });
  } catch { return null; }
}

function validValue(key: string, value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (key === OBSERVER_KEY) return OBSERVER_CODE_RE.test(value);
  if (key === MOVED_APP_KEY) return value === '1';
  if (key === SPOT_STORE_KEY) return slimSpotStore(value) === value;
  return (STORE_KEYS as readonly string[]).includes(key) && isSavedStore(value);
}

const toBase64Url = (text: string): string => {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const fromBase64Url = (b64: string): string => {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

/**
 * What this device takes along, packed for the address. Null when there is nothing worth carrying.
 * `installed`: the old address ran as an installed app. The app itself cannot move; the word that it existed can.
 */
export function packMove(storage: Reader, fromOrigin: string, installed = false): string | null {
  const data: MoveData = {};
  if (installed) data[MOVED_APP_KEY] = '1';
  const observer = storage.getItem(OBSERVER_KEY);
  if (observer && OBSERVER_CODE_RE.test(observer)) data[OBSERVER_KEY] = observer;
  const spots = storage.getItem(SPOT_STORE_KEY);
  const slim = spots ? slimSpotStore(spots) : null;
  if (slim) data[SPOT_STORE_KEY] = slim;
  for (const key of STORE_KEYS) {
    const raw = storage.getItem(key);
    if (raw && isSavedStore(raw)) data[key] = raw;
  }
  if (Object.keys(data).length === 0) return null;

  const pack = () => toBase64Url(JSON.stringify({ v: 1, from: fromOrigin, data }));
  let packed = pack();
  for (let i = STORE_KEYS.length - 1; i >= 0 && packed.length > MAX_MOVE_CHARS; i--) {
    delete data[STORE_KEYS[i]];
    packed = pack();
  }
  return packed.length > MAX_MOVE_CHARS ? null : packed;
}

/**
 * `path`: the page the visitor is on (path and query), kept so that someone who opened a link to a spot lands on
 * that spot at the new address and not on the front page.
 */
export function moveUrl(homeOrigin: string, packed: string | null, path = '/'): string {
  const page = path.startsWith('/') && !path.startsWith('//') ? path.split('#')[0] : '/';
  return packed ? `${homeOrigin}${page}#${MOVE_PARAM}=${packed}` : `${homeOrigin}${page}`;
}

function originOf(url: string): string | null {
  try { return new URL(url).origin; } catch { return null; }
}

/**
 * Reads a pack from the address. Null unless it was sent by the page the visitor comes from, that page is another
 * address of ours, and every value has the shape its key should have.
 */
export function readMove(hash: string, referrer: string, hereOrigin: string, ours: readonly string[]): MoveData | null {
  const prefix = `#${MOVE_PARAM}=`;
  if (!hash.startsWith(prefix) || hash.length > MAX_MOVE_CHARS + prefix.length) return null;
  let parsed: { v?: unknown; from?: unknown; data?: unknown };
  try { parsed = JSON.parse(fromBase64Url(hash.slice(prefix.length))); } catch { return null; }
  if (parsed == null || typeof parsed !== 'object' || parsed.v !== 1 || typeof parsed.from !== 'string') return null;
  if (!ours.includes(hereOrigin) || !ours.includes(parsed.from) || parsed.from === hereOrigin) return null;
  if (originOf(referrer) !== parsed.from) return null;
  if (parsed.data == null || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) return null;

  const data: MoveData = {};
  for (const [key, value] of Object.entries(parsed.data as Record<string, unknown>)) {
    if (validValue(key, value)) data[key] = value;
  }
  return data;
}

/**
 * What MOVED_IN_KEY holds when settings arrived and none was kept, because this browser already had its own for
 * every one of them (it had opened the new address before). The app must not say «they came along» then.
 */
export const MOVED_IN_KEPT = 'kept';

/** Keeps what this device does not have yet. Returns the keys it wrote. */
export function applyMove(data: MoveData, storage: Writer): string[] {
  const written: string[] = [];
  const carried = Object.keys(data).filter((key) => key !== MOVED_APP_KEY);
  for (const [key, value] of Object.entries(data)) {
    const mine = storage.getItem(key);
    if (key === OBSERVER_KEY && mine && mine !== value) {
      // Someone else's code must not replace this device's silently: the report box asks
      storage.setItem(OBSERVER_PENDING_KEY, value);
      written.push(OBSERVER_PENDING_KEY);
    } else if (mine === null) {
      storage.setItem(key, value);
      written.push(key);
    }
  }
  const kept = written.some((key) => key !== MOVED_APP_KEY);
  storage.setItem(MOVED_IN_KEY, carried.length > 0 && !kept ? MOVED_IN_KEPT : '1');
  return written;
}

/** What MOVED_IN_KEY holds when the visitor arrived from a move and nothing could be brought along. */
export const MOVED_IN_EMPTY = 'empty';

/**
 * A pack arrived and was refused. If the visitor comes from a page of ours, or the browser did not say from
 * where (some remove it), it was most likely a real move that lost its luggage: the arrival is noted as empty
 * so the app can say so instead of promising settings that did not come. A pack sent from someone else's page
 * leaves no trace.
 */
export function noteEmptyArrival(referrer: string, hereOrigin: string, ours: readonly string[], storage: Writer): boolean {
  if (!ours.includes(hereOrigin)) return false;
  const from = referrer === '' ? '' : originOf(referrer);
  if (from !== '' && (from === null || from === hereOrigin || !ours.includes(from))) return false;
  if (storage.getItem(MOVED_IN_KEY) === null) storage.setItem(MOVED_IN_KEY, MOVED_IN_EMPTY);
  return true;
}
