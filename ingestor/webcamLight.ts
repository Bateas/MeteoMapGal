/**
 * When the vision model has light to look (pure, testable).
 *
 * The model used to run from 08 to 22 h by the clock. In December 08 h is still dark and in June the
 * morning fog is gone by then, so it now follows the sun: from civil twilight (sun 3 degrees below the
 * horizon) on, the same rule all year.
 *
 * Camera images are not kept by this service: the image archive runs outside the app.
 */
import { solarElevationDeg } from '../src/services/solarUtils.js';

export const VISION_MIN_SUN_DEG = -3;
const RIA_LAT = 42.24;
const RIA_LON = -8.72;

/** The sun is high enough for a camera to show the sky and the water. */
export function lightForVision(at: number, lat = RIA_LAT, lon = RIA_LON): boolean {
  return solarElevationDeg(at, lat, lon) >= VISION_MIN_SUN_DEG;
}
