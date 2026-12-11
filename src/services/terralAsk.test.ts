import { describe, it, expect } from 'vitest';
import { terralOn, terralAskFor, TERRAL_ASK, TERRAL_NOTE, TERRAL_ASK_SPOTS } from './terralAsk';

describe('terralAsk', () => {
  it('reads the terral from the Bocana spot only', () => {
    expect(terralOn(new Map([['bocana', { bocana: { active: true } }]]))).toBe(true);
    expect(terralOn(new Map([['bocana', { bocana: { active: false } }]]))).toBe(false);
    expect(terralOn(new Map([['bocana', { bocana: null }]]))).toBe(false);
    expect(terralOn(new Map([['cesantes', { bocana: { active: true } }]]))).toBe(false);
    expect(terralOn(new Map())).toBe(false);
  });

  it('asks on the three spots of that morning wind, and only with terral', () => {
    for (const id of TERRAL_ASK_SPOTS) expect(terralAskFor(id, true)).toBe(TERRAL_ASK);
    expect(terralAskFor('bocana', false)).toBeNull();
    expect(terralAskFor('castrelo', true)).toBeNull();
    expect(terralAskFor('lourido', true)).toBeNull();
  });

  it('never puts a figure in the note or the ask', () => {
    expect(TERRAL_NOTE).not.toMatch(/\d/);
    expect(TERRAL_ASK).not.toMatch(/\d/);
  });
});
