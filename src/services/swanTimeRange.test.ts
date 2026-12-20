import { describe, it, expect } from 'vitest';
import { modelTimeEndMs, lastModelHour } from './swanTimeRange';

// The dimension as the server gave it on 20-dic (WMS 1.3.0)
const CAPS = '<Layer><Name>hs</Name><Dimension name="time" units="unknown" multipleValues="true" current="true" default="2026-12-20T12:00:00.000Z">'
  + '            2026-12-01T00:00:00.000Z/2026-12-22T00:00:00.000Z/PT1H        </Dimension></Layer>';
const NOW = Date.parse('2026-12-20T11:45:00Z');

describe('swanTimeRange', () => {
  it('reads the end of the time dimension', () => {
    expect(modelTimeEndMs(CAPS)).toBe(Date.parse('2026-12-22T00:00:00Z'));
  });

  it('20-dic: the model reached +37 h, not +48 (the hours after answered 400)', () => {
    expect(lastModelHour(CAPS, NOW, 48)).toBe(37);
  });

  it('never past the slider limit, never below zero', () => {
    expect(lastModelHour(CAPS, Date.parse('2026-12-19T00:10:00Z'), 48)).toBe(48);
    expect(lastModelHour(CAPS, Date.parse('2026-12-23T00:00:00Z'), 48)).toBe(0);
  });

  it('takes the latest of several intervals or a list of instants (WMS 1.1.1 Extent)', () => {
    const list = '<Extent name="time" default="x">2026-12-20T00:00:00Z,2026-12-21T06:00:00Z,2026-12-20T12:00:00Z</Extent>';
    expect(modelTimeEndMs(list)).toBe(Date.parse('2026-12-21T06:00:00Z'));
    const two = '<Dimension name="time">2026-12-01T00:00Z/2026-12-10T00:00Z/PT1H,2026-12-11T00:00Z/2026-12-21T12:00Z/PT1H</Dimension>';
    expect(modelTimeEndMs(two)).toBe(Date.parse('2026-12-21T12:00:00Z'));
  });

  it('unreadable: null, so the caller keeps its own limit', () => {
    expect(modelTimeEndMs('<html>error</html>')).toBeNull();
    expect(lastModelHour('<Dimension name="time">nada</Dimension>', NOW, 48)).toBeNull();
  });
});
