/**
 * A change of address carries the saved settings once, only between our own addresses, and never overwrites.
 */
import { describe, it, expect } from 'vitest';
import { packMove, moveUrl, readMove, applyMove, noteEmptyArrival, MOVE_PARAM, MOVED_APP_KEY, MOVED_IN_KEY, MOVED_IN_EMPTY, MOVED_IN_KEPT, MAX_MOVE_CHARS } from './originMove';

const OLD = 'https://vieja.example';
const NEW = 'https://nueva.example';
const OURS = [OLD, NEW];
const CODE = 'abcdefghijkl12';

function storage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    dump: () => Object.fromEntries(map),
  };
}

const saved = (state: object, version = 0) => JSON.stringify({ state, version });
const full = () => storage({
  'mmg-observer': CODE,
  'spot-store': saved({ activeSpotId: '', favoriteSpotId: 'cesantes', windHistory: { cesantes: [1, 2, 3] } }, 2),
  'sector-store': saved({ activeSectorId: 'rias' }),
  'meteomap-theme': saved({ theme: 'light' }),
  'user-spot-store': saved({ spots: [{ id: 'user-1', name: 'Mi cala', lat: 42.2, lon: -8.8 }] }),
  'meteomap-push-spots': '["cesantes"]',
  'otra-cosa': 'no viaja',
});
const hashOf = (packed: string | null) => new URL(moveUrl(NEW, packed)).hash;

describe('packMove', () => {
  it('takes the observer code, the settings and the favourite spot, and nothing else', () => {
    const data = readMove(hashOf(packMove(full(), OLD)), `${OLD}/`, NEW, OURS)!;
    expect(Object.keys(data).sort()).toEqual(['meteomap-theme', 'mmg-observer', 'sector-store', 'spot-store', 'user-spot-store']);
    expect(data['mmg-observer']).toBe(CODE);
    expect(JSON.parse(data['spot-store'])).toEqual({ state: { activeSpotId: '', favoriteSpotId: 'cesantes' }, version: 2 });
  });

  it('is null when the device has nothing worth carrying, and the address is then just the new home', () => {
    expect(packMove(storage({ 'otra-cosa': 'x' }), OLD)).toBeNull();
    expect(moveUrl(NEW, null)).toBe(`${NEW}/`);
  });

  it('skips a malformed observer code or a setting that is not a saved store', () => {
    const s = storage({ 'mmg-observer': 'CORTO', 'sector-store': 'no es json', 'meteomap-theme': saved({ theme: 'dark' }) });
    const data = readMove(hashOf(packMove(s, OLD)), OLD, NEW, OURS)!;
    expect(Object.keys(data)).toEqual(['meteomap-theme']);
  });

  it('drops the heaviest settings first when the pack would not fit, never the observer code', () => {
    const many = Array.from({ length: 2000 }, (_, i) => ({ id: `user-${i}`, name: `Sitio número ${i}`, lat: 42 + i / 1e4, lon: -8.8 }));
    const s = full();
    s.setItem('user-spot-store', saved({ spots: many }));
    const packed = packMove(s, OLD)!;
    expect(packed.length).toBeLessThanOrEqual(MAX_MOVE_CHARS);
    const data = readMove(hashOf(packed), OLD, NEW, OURS)!;
    expect(data['user-spot-store']).toBeUndefined();
    expect(data['mmg-observer']).toBe(CODE);
  });

  it('survives accents and emojis in a saved name', () => {
    const s = storage({ 'user-spot-store': saved({ spots: [{ id: 'user-1', name: 'Praia de Limens 🌊 ñ' }] }) });
    const data = readMove(hashOf(packMove(s, OLD)), OLD, NEW, OURS)!;
    expect(JSON.parse(data['user-spot-store']).state.spots[0].name).toBe('Praia de Limens 🌊 ñ');
  });
});

describe('readMove', () => {
  const hash = hashOf(packMove(full(), OLD));

  it('accepts a pack sent by the page the visitor comes from, when that page is ours', () => {
    expect(readMove(hash, `${OLD}/?sector=rias`, NEW, OURS)).not.toBeNull();
  });

  it('refuses a pasted or forwarded link: no page of ours sent the visitor', () => {
    expect(readMove(hash, '', NEW, OURS)).toBeNull();
    expect(readMove(hash, 'https://otra.example/', NEW, OURS)).toBeNull();
    expect(readMove(hash, 'no es una direccion', NEW, OURS)).toBeNull();
  });

  it('refuses a pack that says it comes from somewhere that is not ours, or from this same address', () => {
    const foreign = hashOf(packMove(full(), 'https://otra.example'));
    expect(readMove(foreign, 'https://otra.example/', NEW, OURS)).toBeNull();
    expect(readMove(hashOf(packMove(full(), NEW)), `${NEW}/`, NEW, OURS)).toBeNull();
    expect(readMove(hash, `${OLD}/`, 'https://tercera.example', OURS)).toBeNull();
  });

  it('refuses anything that is not a pack: another hash, broken text, a huge one', () => {
    expect(readMove('#mapa', OLD, NEW, OURS)).toBeNull();
    expect(readMove(`#${MOVE_PARAM}=%%%`, OLD, NEW, OURS)).toBeNull();
    expect(readMove(`#${MOVE_PARAM}=${'A'.repeat(MAX_MOVE_CHARS + 10)}`, OLD, NEW, OURS)).toBeNull();
    expect(readMove(`#${MOVE_PARAM}=${btoa('{"v":2,"from":"x","data":{}}')}`, OLD, NEW, OURS)).toBeNull();
  });

  it('keeps only known keys with the shape each should have', () => {
    const evil = { v: 1, from: OLD, data: {
      'mmg-observer': '<script>', 'meteomap-ui': 'x', 'spot-store': saved({ activeSpotId: '../x', favoriteSpotId: 'a' }),
      'clave-inventada': saved({ a: 1 }), 'meteomap-theme': saved({ theme: 'light' }), 'sector-store': 7,
    } };
    const data = readMove(`#${MOVE_PARAM}=${btoa(JSON.stringify(evil))}`, OLD, NEW, OURS)!;
    expect(Object.keys(data)).toEqual(['meteomap-theme']);
  });
});

describe('applyMove', () => {
  const data = readMove(hashOf(packMove(full(), OLD)), OLD, NEW, OURS)!;

  it('fills an empty device and notes the arrival', () => {
    const s = storage();
    const written = applyMove(data, s);
    expect(written.sort()).toEqual(['meteomap-theme', 'mmg-observer', 'sector-store', 'spot-store', 'user-spot-store']);
    expect(s.getItem('mmg-observer')).toBe(CODE);
    expect(s.getItem(MOVED_IN_KEY)).toBe('1');
  });

  it('never overwrites what the device already has', () => {
    const mine = saved({ theme: 'dark' });
    const s = storage({ 'meteomap-theme': mine, 'mmg-observer': CODE });
    const written = applyMove(data, s);
    expect(s.getItem('meteomap-theme')).toBe(mine);
    expect(written).not.toContain('meteomap-theme');
    expect(written).not.toContain('mmg-observer');
  });

  it('a different observer code waits for a yes instead of replacing the one in use', () => {
    const s = storage({ 'mmg-observer': 'zzzzzzzzzzzz99' });
    applyMove(data, s);
    expect(s.getItem('mmg-observer')).toBe('zzzzzzzzzzzz99');
    expect(s.getItem('mmg-observer-pending')).toBe(CODE);
  });
});

describe('noteEmptyArrival', () => {
  it('notes an empty arrival when the browser did not say where the visitor comes from', () => {
    const s = storage();
    expect(noteEmptyArrival('', NEW, OURS, s)).toBe(true);
    expect(s.getItem(MOVED_IN_KEY)).toBe(MOVED_IN_EMPTY);
  });

  it('notes it too when the visitor comes from another address of ours with a pack that could not be read', () => {
    const s = storage();
    expect(noteEmptyArrival(`${OLD}/`, NEW, OURS, s)).toBe(true);
    expect(s.getItem(MOVED_IN_KEY)).toBe(MOVED_IN_EMPTY);
  });

  it('leaves no trace for a pack sent from someone else’s page, or on an address that is not ours', () => {
    const s = storage();
    expect(noteEmptyArrival('https://otra.example/pagina', NEW, OURS, s)).toBe(false);
    expect(noteEmptyArrival('no es una direccion', NEW, OURS, s)).toBe(false);
    expect(noteEmptyArrival(`${NEW}/`, NEW, OURS, s)).toBe(false);
    expect(noteEmptyArrival('', 'https://copia.example', OURS, s)).toBe(false);
    expect(s.getItem(MOVED_IN_KEY)).toBeNull();
  });

  it('never turns a good arrival into an empty one', () => {
    const s = storage({ [MOVED_IN_KEY]: '1' });
    noteEmptyArrival('', NEW, OURS, s);
    expect(s.getItem(MOVED_IN_KEY)).toBe('1');
  });
});

describe('the installed app', () => {
  it('cannot move, but the word that it existed does', () => {
    expect(readMove(hashOf(packMove(full(), OLD)), OLD, NEW, OURS)![MOVED_APP_KEY]).toBeUndefined();
    const data = readMove(hashOf(packMove(full(), OLD, true)), OLD, NEW, OURS)!;
    expect(data[MOVED_APP_KEY]).toBe('1');
    const there = storage();
    applyMove(data, there);
    expect(there.getItem(MOVED_APP_KEY)).toBe('1');
  });

  it('travels even when nothing else was saved', () => {
    const data = readMove(hashOf(packMove(storage(), OLD, true)), OLD, NEW, OURS)!;
    expect(data).toEqual({ [MOVED_APP_KEY]: '1' });
  });

  it('only the plain mark is accepted', () => {
    const forged = btoa(JSON.stringify({ v: 1, from: OLD, data: { [MOVED_APP_KEY]: '<img src=x>' } })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(readMove(`#${MOVE_PARAM}=${forged}`, OLD, NEW, OURS)).toEqual({});
  });
});

describe('the page the visitor was on', () => {
  it('is kept, so a link to a spot lands on that spot at the new address', () => {
    expect(moveUrl(NEW, 'abc', '/?spot=cesantes')).toBe(`${NEW}/?spot=cesantes#${MOVE_PARAM}=abc`);
    expect(moveUrl(NEW, null, '/?spot=cesantes')).toBe(`${NEW}/?spot=cesantes`);
    expect(moveUrl(NEW, 'abc')).toBe(`${NEW}/#${MOVE_PARAM}=abc`);
  });

  it('never becomes another site or a second fragment', () => {
    expect(moveUrl(NEW, 'abc', '//otra.example/x')).toBe(`${NEW}/#${MOVE_PARAM}=abc`);
    expect(moveUrl(NEW, 'abc', 'otra.example')).toBe(`${NEW}/#${MOVE_PARAM}=abc`);
    expect(moveUrl(NEW, 'abc', '/?a=1#obs=x')).toBe(`${NEW}/?a=1#${MOVE_PARAM}=abc`);
  });
});

describe('a browser that had already opened the new address', () => {
  it('keeps its own settings, and the arrival is noted as «kept», not as «came along»', () => {
    const data = readMove(hashOf(packMove(full(), OLD)), OLD, NEW, OURS)!;
    const there = storage(Object.fromEntries(Object.keys(data).map((k) => [k, k === 'mmg-observer' ? CODE : saved({ own: true })])));
    const written = applyMove(data, there);
    expect(written).toEqual([]);
    expect(there.getItem(MOVED_IN_KEY)).toBe(MOVED_IN_KEPT);
  });

  it('one setting that did come is enough to say they came', () => {
    const data = readMove(hashOf(packMove(full(), OLD)), OLD, NEW, OURS)!;
    const there = storage({ 'sector-store': saved({ own: true }) });
    applyMove(data, there);
    expect(there.getItem(MOVED_IN_KEY)).toBe('1');
  });

  it('the mark of the installed app alone does not count as settings', () => {
    const data = readMove(hashOf(packMove(full(), OLD, true)), OLD, NEW, OURS)!;
    const there = storage(Object.fromEntries(Object.keys(data).filter((k) => k !== MOVED_APP_KEY).map((k) => [k, k === 'mmg-observer' ? CODE : saved({ own: true })])));
    applyMove(data, there);
    expect(there.getItem(MOVED_APP_KEY)).toBe('1');
    expect(there.getItem(MOVED_IN_KEY)).toBe(MOVED_IN_KEPT);
  });
});
