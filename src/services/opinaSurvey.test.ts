import { describe, it, expect } from 'vitest';
import {
  parseOpinaAnswer, cleanContact, channelFromParam, asksStation, OPINA_VERSION, USEFUL, PROFILES,
} from './opinaSurvey';

const base = { version: OPINA_VERSION, profile: 'negocio', channel: 'wa' };

describe('parseOpinaAnswer', () => {
  it('accepts a survey with only the profile', () => {
    const r = parseOpinaAnswer(base);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.answer.profile).toBe('negocio');
    expect(r.answer.channel).toBe('wa');
    expect(r.answer.sources).toEqual([]);
    expect(r.answer.useful).toEqual([]);
    expect(r.answer.contact).toBeNull();
  });

  it('accepts a full answer', () => {
    const r = parseOpinaAnswer({
      ...base, sources: ['windguru', 'experiencia'], fails: 'tarde', days: '6-15', paysToday: 'no',
      useful: ['widget', 'aviso_clase'], wouldPay: '25-100', station: 'quiza', tryMonth: 'si',
      comment: 'Si avisa a tiempo, si.', contact: 'escuela@example.com', appVersion: '3.0.18',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.answer.useful).toEqual(['widget', 'aviso_clase']);
    expect(r.answer.station).toBe('quiza');
    expect(r.answer.contact).toBe('escuela@example.com');
  });

  it('refuses another version, a missing or unknown profile, and non-objects', () => {
    expect(parseOpinaAnswer({ ...base, version: 99 }).ok).toBe(false);
    expect(parseOpinaAnswer({ version: OPINA_VERSION }).ok).toBe(false);
    expect(parseOpinaAnswer({ ...base, profile: 'admin' }).ok).toBe(false);
    expect(parseOpinaAnswer(null).ok).toBe(false);
    expect(parseOpinaAnswer([base]).ok).toBe(false);
  });

  it('refuses keys outside the closed lists', () => {
    expect(parseOpinaAnswer({ ...base, fails: 'x' }).ok).toBe(false);
    expect(parseOpinaAnswer({ ...base, sources: ['windguru', '<script>'] }).ok).toBe(false);
    expect(parseOpinaAnswer({ ...base, sources: 'windguru' }).ok).toBe(false);
    expect(parseOpinaAnswer({ ...base, wouldPay: 12 }).ok).toBe(false);
  });

  it('checks «useful» against the list of the chosen profile', () => {
    expect(parseOpinaAnswer({ ...base, useful: ['aviso_racha'] }).ok).toBe(false);   // an events answer
    expect(parseOpinaAnswer({ ...base, profile: 'eventos', useful: ['aviso_racha'] }).ok).toBe(true);
  });

  it('never stores «nada» together with something else', () => {
    expect(parseOpinaAnswer({ ...base, useful: ['nada', 'widget'] }).ok).toBe(false);
    expect(parseOpinaAnswer({ ...base, useful: ['nada'] }).ok).toBe(true);
  });

  it('drops duplicates and the station answer where it is not asked', () => {
    const r = parseOpinaAnswer({ ...base, profile: 'eventos', sources: ['aemet', 'aemet'], station: 'si' });
    expect(r.ok && r.answer.sources).toEqual(['aemet']);
    expect(r.ok && r.answer.station).toBeNull();
  });

  it('keeps a price written with € or % (the comment asks what would make you pay)', () => {
    const r = parseOpinaAnswer({ ...base, comment: '10€ al año, o un 20% menos' });
    expect(r.ok && r.answer.comment).toBe('10 euros al año, o un 20 por ciento menos');
  });

  it('sanitizes the comment and refuses a huge one', () => {
    const r = parseOpinaAnswer({ ...base, comment: '<b>hola</b> DROP TABLE x' });
    expect(r.ok && r.answer.comment).not.toMatch(/[<>]/);
    expect(parseOpinaAnswer({ ...base, comment: 'a'.repeat(5000) }).ok).toBe(false);
  });

  it('an unknown channel counts as web; a bad app version is dropped', () => {
    const r = parseOpinaAnswer({ ...base, channel: 'spam', appVersion: '1.0; DROP' });
    expect(r.ok && r.answer.channel).toBe('web');
    expect(r.ok && r.answer.appVersion).toBeNull();
  });
});

describe('cleanContact', () => {
  it('takes an e-mail or a phone and nothing else', () => {
    expect(cleanContact('  a.b@example.es ')).toEqual({ ok: true, value: 'a.b@example.es' });
    expect(cleanContact('+00 111 222 333')).toEqual({ ok: true, value: '+00 111 222 333' });
    expect(cleanContact('')).toEqual({ ok: true, value: null });
    expect(cleanContact(undefined)).toEqual({ ok: true, value: null });
    expect(cleanContact('llamadme').ok).toBe(false);
    expect(cleanContact('12345').ok).toBe(false);
    expect(cleanContact('<a@b.c>').ok).toBe(false);
    expect(cleanContact('x'.repeat(200) + '@example.com').ok).toBe(false);
  });
});

describe('profiles', () => {
  it('every profile has its «useful» list ending in «nada»', () => {
    for (const p of PROFILES) {
      const list = USEFUL[p.key];
      expect(list.length).toBeGreaterThan(1);
      expect(list[list.length - 1].key).toBe('nada');
    }
  });

  it('asks about a shared station only where there is a fixed place by the water', () => {
    expect(asksStation('negocio')).toBe(true);
    expect(asksStation('eventos')).toBe(false);
    expect(asksStation('otro')).toBe(false);
  });

  it('reads the channel from the link', () => {
    expect(channelFromParam('wa')).toBe('wa');
    expect(channelFromParam('')).toBe('web');
    expect(channelFromParam(null)).toBe('web');
  });
});
