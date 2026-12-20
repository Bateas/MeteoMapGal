/**
 * Pure-layer tests for the Web Push lightning-safety dispatcher.
 *
 * Covers payload building, the per endpoint|spot cooldown, the
 * aviso→peligro escalation bypass, and night silence. The IO layer
 * (web-push + push_subscriptions) is exercised in production via the
 * `[Push] ...` heartbeat logs, following the documented cycle-test pattern.
 */

import { describe, it, expect } from 'vitest';
import {
  buildPushPayload,
  shouldSendPush,
  markPushSent,
  shouldNotifyRisk,
  PUSH_COOLDOWN_MS,
  makeRoomForNewSubscription,
  buildWindPushPayload,
  pickWindPushSpots,
  shouldSendWindPush,
  WIND_PUSH_COOLDOWN_MS,
  type PushSendState,
  type WindPushInput,
} from './pushDispatcher.js';
import type { SpotLightningRisk } from '../src/services/lightningProximityService.js';

// Real interface from the shared brain — not an ad-hoc test shape.
function makeRisk(overrides: Partial<SpotLightningRisk> = {}): SpotLightningRisk {
  return {
    spotId: 'cesantes',
    spotName: 'Cesantes',
    sector: 'rias',
    level: 'aviso',
    nearestKm: 17.3,
    countNear: 0,
    count25: 5,
    approaching: true,
    etaMin: 25,
    freshestAgeMin: 3,
    ...overrides,
  };
}

// Local-time constructor keeps getHours() deterministic across CI timezones
// (known trap: ISO-string + setSystemTime diverges between UTC and CEST).
const DAY = new Date(2026, 6, 21, 15, 0, 0);   // 15:00 local — outside 23-07
const NIGHT = new Date(2026, 6, 21, 2, 30, 0); // 02:30 local — inside 23-07

const KEY = 'https://push.example/sub-1|cesantes';

describe('buildPushPayload', () => {
  it('builds an aviso payload with the distance and never the minutes to arrival', () => {
    const p = buildPushPayload('Cesantes', 'rias', 'cesantes', makeRisk({ nearestKm: 17.3, etaMin: 25 }));
    expect(p.title).toBe('Aviso de tormenta - Cesantes');
    expect(p.body).toBe('Tormenta a 17 km, acercandose.');
    expect(p.url).toBe('/?sector=rias&spot=cesantes');
    expect(p.tag).toBe('lightning-cesantes');
  });

  it('builds an aviso payload without ETA when etaMin is null', () => {
    const p = buildPushPayload('Cesantes', 'rias', 'cesantes', makeRisk({ nearestKm: 21.6, etaMin: null }));
    expect(p.body).toBe('Tormenta a 22 km, acercandose.');
    expect(p.body).not.toContain('Llegada estimada');
  });

  it('builds a peligro payload with the get-out-of-the-water call', () => {
    const p = buildPushPayload('Patos', 'rias', 'patos', makeRisk({
      level: 'peligro', nearestKm: 4.2, countNear: 3, etaMin: null,
    }));
    expect(p.title).toBe('PELIGRO - Patos');
    expect(p.body).toBe('Rayos a menos de 10 km. Sal del agua.');
    expect(p.tag).toBe('lightning-patos');
  });

  it('tags per spot so a newer notification replaces, never stacks', () => {
    const a = buildPushPayload('Cesantes', 'rias', 'cesantes', makeRisk());
    const b = buildPushPayload('Patos', 'rias', 'patos', makeRisk({ spotId: 'patos' }));
    expect(a.tag).toBe('lightning-cesantes');
    expect(b.tag).toBe('lightning-patos');
    expect(a.tag).not.toBe(b.tag);
  });

  it('deep-links into the exact sector + spot', () => {
    const p = buildPushPayload('Castrelo', 'embalse', 'castrelo', makeRisk({
      spotId: 'castrelo', sector: 'embalse', level: 'peligro',
    }));
    expect(p.url).toBe('/?sector=embalse&spot=castrelo');
  });
});

describe('shouldSendPush — cooldown', () => {
  it('blocks a second send of the same level within the 45min cooldown', () => {
    const state: PushSendState = new Map();
    expect(shouldSendPush(state, KEY, 'aviso', DAY)).toBe(true);
    markPushSent(state, KEY, 'aviso', DAY);

    const tenMinLater = new Date(DAY.getTime() + 10 * 60_000);
    expect(shouldSendPush(state, KEY, 'aviso', tenMinLater)).toBe(false);

    const afterCooldown = new Date(DAY.getTime() + PUSH_COOLDOWN_MS + 60_000);
    expect(shouldSendPush(state, KEY, 'aviso', afterCooldown)).toBe(true);
  });

  it('lets the aviso→peligro escalation skip the cooldown', () => {
    const state: PushSendState = new Map();
    markPushSent(state, KEY, 'aviso', DAY);

    const fiveMinLater = new Date(DAY.getTime() + 5 * 60_000);
    expect(shouldSendPush(state, KEY, 'peligro', fiveMinLater)).toBe(true);
  });

  it('blocks a de-escalation peligro→aviso within the cooldown', () => {
    const state: PushSendState = new Map();
    markPushSent(state, KEY, 'peligro', DAY);

    const fiveMinLater = new Date(DAY.getTime() + 5 * 60_000);
    expect(shouldSendPush(state, KEY, 'aviso', fiveMinLater)).toBe(false);
  });

  it('scopes the cooldown to the endpoint|spot key', () => {
    const state: PushSendState = new Map();
    markPushSent(state, KEY, 'aviso', DAY);

    const otherSpot = 'https://push.example/sub-1|patos';
    const fiveMinLater = new Date(DAY.getTime() + 5 * 60_000);
    expect(shouldSendPush(state, otherSpot, 'aviso', fiveMinLater)).toBe(true);
  });
});

describe('shouldSendPush — night silence 23-07', () => {
  it('silences aviso at night', () => {
    expect(shouldSendPush(new Map(), KEY, 'aviso', NIGHT)).toBe(false);
    const elevenPm = new Date(2026, 6, 21, 23, 5, 0);
    expect(shouldSendPush(new Map(), KEY, 'aviso', elevenPm)).toBe(false);
  });

  it('does NOT silence peligro at night — safety beats sleep', () => {
    expect(shouldSendPush(new Map(), KEY, 'peligro', NIGHT)).toBe(true);
  });

  it('allows aviso again from 07:00', () => {
    const sevenAm = new Date(2026, 6, 21, 7, 0, 0);
    expect(shouldSendPush(new Map(), KEY, 'aviso', sevenAm)).toBe(true);
  });
});

describe('a lone strike within 10 km', () => {
  it('reaches the pocket, and says where it fell without saying it is coming', () => {
    const risk = makeRisk({ approaching: false, nearestKm: 7, etaMin: null });
    expect(shouldNotifyRisk(risk)).toBe(true);
    const push = buildPushPayload('Cesantes', 'rias', 'cesantes', risk);
    expect(push.body).toBe('Rayo a 7 km: posible tormenta en la zona.');
  });
});

describe('shouldNotifyRisk — aviso requires an approaching storm', () => {
  it('drops an aviso for a static storm (map info, not pocket info)', () => {
    expect(shouldNotifyRisk(makeRisk({ approaching: false }))).toBe(false);
  });

  it('passes an approaching aviso', () => {
    expect(shouldNotifyRisk(makeRisk({ approaching: true }))).toBe(true);
  });

  it('always passes peligro, approaching or not', () => {
    expect(shouldNotifyRisk(makeRisk({ level: 'peligro', approaching: false }))).toBe(true);
  });
});

describe('makeRoomForNewSubscription — a full store never locks new browsers out', () => {
  it('drops only a subscription that failed and was never delivered to, and says whether it found one', async () => {
    const calls: string[] = [];
    const db = { query: async (sql: string) => { calls.push(sql); return { rowCount: 1 }; } };
    expect(await makeRoomForNewSubscription(db)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/DELETE FROM push_subscriptions/);
    // Failed AND never delivered: not one still waiting for its first storm, not one reached before.
    expect(calls[0]).toMatch(/fail_count > 0 AND last_ok IS NULL/);
    expect(calls[0]).toMatch(/ORDER BY fail_count DESC, created_at ASC/);
    expect(calls[0]).toMatch(/LIMIT 1/);
  });

  it('returns false when there is no such subscription: nothing is dropped', async () => {
    const db = { query: async () => ({ rowCount: 0 }) };
    expect(await makeRoomForNewSubscription(db)).toBe(false);
  });
});

describe('strong-wind push', () => {
  const ribadavia: WindPushInput = {
    area: 'embalse', sector: 'embalse', level: 'aviso', singleSource: true,
    evidence: [{ name: 'Ribadavia', gustKt: 36.4 }],
  };
  const vigo: WindPushInput = {
    area: 'vigo', sector: 'rias', level: 'peligro', singleSource: false,
    evidence: [{ name: 'Cíes', gustKt: 53 }, { name: 'Porto de Vigo', gustKt: 52.2 }, { name: 'Cabo Udra', gustKt: 50 }],
  };

  it('the lock screen says where, how much and, inland, that one station measures it', () => {
    const p = buildWindPushPayload('Castrelo', 'castrelo', ribadavia);
    expect(p.title).toBe('Viento fuerte - Castrelo');
    expect(p.body).toBe('Rachas de 36 kt en Ribadavia. Lo mide una estación, en dos lecturas seguidas.');
    expect(p.url).toBe('/?sector=embalse&spot=castrelo');
    // Its own tag: a wind alert does not replace a lightning one on the phone.
    expect(p.tag).toBe('wind-embalse');
  });

  it('peligro names two gusts at most and says why it matters', () => {
    const p = buildWindPushPayload('Cíes', 'cies-ria', vigo);
    expect(p.title).toBe('VIENTO MUY FUERTE - Cíes');
    expect(p.body).toBe('Rachas de 53 kt en Cíes y 52 kt en Porto de Vigo. Peligroso para embarcaciones ligeras.');
  });

  it('one push per browser and area, named after its spot with the strongest gust', () => {
    const pick = pickWindPushSpots([
      { endpoint: 'a', spot_ids: ['cesantes', 'cies-ria'] },
      { endpoint: 'b', spot_ids: ['castrelo'] },
      { endpoint: 'c', spot_ids: ['vao'] },
    ], ['cies-ria', 'centro-ria', 'cesantes']);
    expect([...pick]).toEqual([['a', 'cies-ria']]);
  });

  it('silent at night at both levels, like the Telegram alert', () => {
    const state: PushSendState = new Map();
    expect(shouldSendWindPush(state, 'k', 'peligro', NIGHT)).toBe(false);
    expect(shouldSendWindPush(state, 'k', 'aviso', DAY)).toBe(true);
  });

  it('a retry of the same episode does not ring again; the step to peligro does', () => {
    const state: PushSendState = new Map();
    markPushSent(state, 'k', 'aviso', DAY);
    const later = new Date(DAY.getTime() + WIND_PUSH_COOLDOWN_MS - 60_000);
    expect(shouldSendWindPush(state, 'k', 'aviso', later)).toBe(false);
    expect(shouldSendWindPush(state, 'k', 'peligro', later)).toBe(true);
    expect(shouldSendWindPush(state, 'k', 'aviso', new Date(DAY.getTime() + WIND_PUSH_COOLDOWN_MS))).toBe(true);
  });
});
