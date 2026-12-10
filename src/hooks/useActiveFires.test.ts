/**
 * A passing error must not take the fires off the map: what was not answered stays as it was.
 */
import { describe, it, expect, vi } from 'vitest';
import { storeFireAnswers } from './useActiveFires';
import type { FirmsFetchResult } from '../api/firmsClient';

const setters = () => ({ setFires: vi.fn(), setAttribution: vi.fn(), setEvents: vi.fn() });
const answer = (n: number): FirmsFetchResult => ({ fires: new Array(n).fill(null).map((_, i) => ({ id: `f${i}` })) as FirmsFetchResult['fires'], fetchedAt: 1, fromCache: 'stored' });

describe('storeFireAnswers', () => {
  it('stores everything that was answered, an empty answer included', () => {
    const s = setters();
    storeFireAnswers(s, answer(0), new Map(), []);
    expect(s.setFires).toHaveBeenCalledWith([]);
    expect(s.setAttribution).toHaveBeenCalledTimes(1);
    expect(s.setEvents).toHaveBeenCalledWith([]);
  });

  it('touches nothing when the server did not answer', () => {
    const s = setters();
    storeFireAnswers(s, null, null, null);
    expect(s.setFires).not.toHaveBeenCalled();
    expect(s.setAttribution).not.toHaveBeenCalled();
    expect(s.setEvents).not.toHaveBeenCalled();
  });

  it('each part stands alone: the fires arrive although their story does not', () => {
    const s = setters();
    storeFireAnswers(s, answer(2), null, null);
    expect(s.setFires).toHaveBeenCalledTimes(1);
    expect(s.setFires.mock.calls[0][0]).toHaveLength(2);
    expect(s.setAttribution).not.toHaveBeenCalled();
    expect(s.setEvents).not.toHaveBeenCalled();
  });
});
