import { describe, it, expect } from 'vitest';
import {
  parseOpinaAnswer, channelFromParam, profileFromParam, asksStation, OPINA_VERSION, USEFUL, PROFILES,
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
    expect('contact' in r.answer).toBe(false);
  });

  it('accepts a full answer', () => {
    const r = parseOpinaAnswer({
      ...base, sources: ['windguru', 'experiencia'], fails: 'tarde', days: '6-15', paysToday: 'no',
      useful: ['widget', 'aviso_clase'], teamSize: '3-9', dayCost: '<500', offer: 'depende', station: 'quiza',
      tryMonth: 'si', comment: 'Si avisa a tiempo, si.', appVersion: '3.0.22',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.answer.useful).toEqual(['widget', 'aviso_clase']);
    expect(r.answer.station).toBe('quiza');
    expect(r.answer.offer).toBe('depende');
    expect(r.answer.dayCost).toBe('<500');
    expect('wouldPay' in r.answer).toBe(false);
  });

  it('a company on building sites: size, who decides and what a lost day costs; no price offered', () => {
    const r = parseOpinaAnswer({
      version: OPINA_VERSION, profile: 'empresa', teamSize: '10-49', whoDecides: 'operario',
      dayCost: '2000-10000', useful: ['aviso_racha_obra'], offer: 'si', station: 'si', tryMonth: 'si',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.answer.whoDecides).toBe('operario');
    expect(r.answer.dayCost).toBe('2000-10000');
    expect(r.answer.offer).toBeNull();          // not asked to a company: dropped
    expect(r.answer.station).toBeNull();        // not asked either
  });

  it('a person is offered a price and never asked company questions', () => {
    const r = parseOpinaAnswer({ ...base, profile: 'navego', offer: 'si', dayCost: '<500', teamSize: '1-2', whoDecides: 'ojo' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.answer.offer).toBe('si');
    expect(r.answer.dayCost).toBeNull();
    expect(r.answer.teamSize).toBeNull();
    expect(r.answer.whoDecides).toBeNull();
  });

  it('takes the assistant question from every profile, and nothing outside its list', () => {
    for (const { key } of PROFILES) {
      const r = parseOpinaAnswer({ ...base, profile: key, assistant: 'si_acierta' });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.answer.assistant).toBe('si_acierta');
    }
    expect(parseOpinaAnswer({ ...base, assistant: 'quiza' }).ok).toBe(false);
  });

  it('a page from before the assistant question still sends: the answer is null', () => {
    const r = parseOpinaAnswer(base);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.answer.assistant).toBeNull();
    const v1 = parseOpinaAnswer({ version: 1, profile: 'navego', assistant: 'si' });
    expect(v1.ok).toBe(true);
    if (v1.ok) expect(v1.answer.assistant).toBeNull();
  });

  it('still takes an answer from an old copy of the page (version 1), kept apart', () => {
    const r = parseOpinaAnswer({ version: 1, profile: 'navego', wouldPay: '12-25', offer: 'si' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.answer.version).toBe(1);
    expect(r.answer.wouldPay).toBe('12-25');
    expect(r.answer.offer).toBeNull();
    expect(parseOpinaAnswer({ version: 1, profile: 'empresa' }).ok).toBe(false);
  });

  it('refuses another version, a missing or unknown profile, and non-objects', () => {
    expect(parseOpinaAnswer({ ...base, version: 99 }).ok).toBe(false);
    expect(parseOpinaAnswer({ version: OPINA_VERSION }).ok).toBe(false);
    expect(parseOpinaAnswer({ ...base, profile: 'admin' }).ok).toBe(false);
    expect(parseOpinaAnswer(null).ok).toBe(false);
    expect(parseOpinaAnswer([base]).ok).toBe(false);
  });

  it('refuses free text in any closed question', () => {
    for (const field of ['teamSize', 'whoDecides', 'dayCost', 'offer', 'station', 'tryMonth', 'days', 'paysToday', 'fails', 'assistant']) {
      expect(parseOpinaAnswer({ ...base, profile: 'empresa', [field]: 'texto libre' }).ok).toBe(false);
    }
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

describe('no contact is ever kept', () => {
  it('drops a contact sent by an old copy of the page instead of storing it', () => {
    const r = parseOpinaAnswer({ ...base, contact: 'alguien@example.com' });
    expect(r.ok).toBe(true);
    expect(r.ok && JSON.stringify(r.answer)).not.toContain('example.com');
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

describe('profileFromParam', () => {
  it('takes only a known profile key', () => {
    for (const p of PROFILES) expect(profileFromParam(p.key)).toBe(p.key);
    for (const v of [null, '', 'EMPRESA', 'constructor', '<script>']) expect(profileFromParam(v)).toBeNull();
  });
});
