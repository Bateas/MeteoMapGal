import { describe, it, expect } from 'vitest';
import { sourceAnswers, sourceWentQuiet } from './sourceNotice';
import type { SourceStatus } from '../store/weatherStore';

const at = (min: number) => new Date(Date.UTC(2026, 11, 3, 12, min));
const status = (over: Partial<SourceStatus>): SourceStatus => ({ lastSuccess: null, lastError: null, errorMessage: null, readingCount: 0, ...over });

describe('when a data source is worth a notice', () => {
  it('a source that has not been asked yet: no notice, and it does not count as answering', () => {
    expect(sourceWentQuiet(undefined)).toBe(false);
    expect(sourceAnswers(undefined)).toBe(false);
  });

  it('silent since the app opened (never a reading in this visit): no notice', () => {
    // Weather Underground since 21-oct-2026: every visitor got «error de conexión» on opening the map
    const silent = status({ lastError: at(0), errorMessage: 'Ninguna estación con lectura reciente' });
    expect(sourceWentQuiet(silent)).toBe(false);
    expect(sourceAnswers(silent)).toBe(false);
  });

  it('still silent cycle after cycle: still no notice', () => {
    expect(sourceWentQuiet(status({ lastError: at(25) }))).toBe(false);
  });

  it('gave readings and then failed: that is the notice', () => {
    const dropped = status({ lastSuccess: at(0), lastError: at(5), readingCount: 12 });
    expect(sourceWentQuiet(dropped)).toBe(true);
    expect(sourceAnswers(dropped)).toBe(false);
  });

  it('failed and came back: it answers, no notice', () => {
    const back = status({ lastError: at(0), lastSuccess: at(5), readingCount: 12 });
    expect(sourceAnswers(back)).toBe(true);
    expect(sourceWentQuiet(back)).toBe(false);
  });

  it('answering with no failure on record: it answers', () => {
    expect(sourceAnswers(status({ lastSuccess: at(0), readingCount: 30 }))).toBe(true);
    expect(sourceWentQuiet(status({ lastSuccess: at(0) }))).toBe(false);
  });

  it('a failure in the same instant as the last reading counts as a failure', () => {
    const same = status({ lastSuccess: at(5), lastError: at(5) });
    expect(sourceAnswers(same)).toBe(false);
    expect(sourceWentQuiet(same)).toBe(true);
  });

  it('never both at once', () => {
    for (const s of [undefined, status({}), status({ lastError: at(1) }), status({ lastSuccess: at(1) }), status({ lastSuccess: at(1), lastError: at(2) }), status({ lastSuccess: at(2), lastError: at(1) })]) {
      expect(sourceAnswers(s) && sourceWentQuiet(s)).toBe(false);
    }
  });
});
