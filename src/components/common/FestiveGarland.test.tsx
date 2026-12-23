import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { FestiveGarland } from './FestiveGarland';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderOn(date: Date) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(date);
  return render(<FestiveGarland />);
}

describe('FestiveGarland', () => {
  it('is not mounted outside the festive days', () => {
    const { container } = renderOn(new Date(2027, 0, 8, 10));
    expect(container.firstChild).toBeNull();
  });

  it('is decoration only: hidden from assistive technology', () => {
    const { getByTestId } = renderOn(new Date(2026, 11, 24, 10));
    expect(getByTestId('festive-garland').getAttribute('aria-hidden')).toBe('true');
  });

  it('stays still until the visitor does something, then flashes at most three lights', () => {
    const { container } = renderOn(new Date(2026, 11, 24, 10));
    expect(container.querySelectorAll('.is-twinkle').length).toBe(0);
    fireEvent.pointerDown(window);
    const lit = container.querySelectorAll('.is-twinkle').length;
    expect(lit).toBeGreaterThanOrEqual(1);
    expect(lit).toBeLessThanOrEqual(3);
  });
});
