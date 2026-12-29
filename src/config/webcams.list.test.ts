import { describe, it, expect } from 'vitest';
import { ALL_WEBCAMS, OTHER_MG_WEBCAMS, RIAS_WEBCAMS, EMBALSE_WEBCAMS, getWebcamsForSector } from './webcams';
import { WHOLE_SECTOR_ID } from './sectors';
import { camerasForSector } from '../services/webcamFogSites';

describe('camera list', () => {
  it('has no camera twice, by id or by image', () => {
    const ids = ALL_WEBCAMS.map((w) => w.id);
    expect(new Set(ids).size).toBe(ids.length);
    const images = ALL_WEBCAMS.map((w) => w.imageUrl).filter(Boolean);
    expect(new Set(images).size).toBe(images.length);
  });

  it('the cameras added from the provider list carry no invented viewing direction', () => {
    expect(OTHER_MG_WEBCAMS.length).toBe(15);
    for (const w of OTHER_MG_WEBCAMS) {
      expect(w.azimuth, w.id).toBeUndefined();
      expect(w.sector, w.id).toBe('all');
      expect(w.lat).toBeGreaterThan(41.8);
      expect(w.lat).toBeLessThan(43.9);
      expect(w.lon).toBeGreaterThan(-9.4);
      expect(w.lon).toBeLessThan(-6.7);
    }
  });

  it('they show in the whole view and leave the two full zones as they were', () => {
    const whole = getWebcamsForSector(WHOLE_SECTOR_ID).map((w) => w.id);
    for (const w of OTHER_MG_WEBCAMS) expect(whole).toContain(w.id);
    expect(getWebcamsForSector('rias')).toBe(RIAS_WEBCAMS);
    expect(getWebcamsForSector('embalse')).toBe(EMBALSE_WEBCAMS);
  });

  it('a camera with no known direction never counts as fog evidence', () => {
    const cams = camerasForSector(ALL_WEBCAMS, 'rias', 42.6, -8.2, 1000);
    for (const w of OTHER_MG_WEBCAMS) expect(cams.has(w.id), w.id).toBe(false);
    expect(cams.has('mg-baiona')).toBe(true);
  });
});
