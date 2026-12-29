/**
 * Spots a zone shows without scoring them: the ones that stand in its view but belong to another zone.
 *
 * A spot is scored in its own zone, with that zone's stations, buoys, forecast and thermal context. The
 * whole-Galicia view and the zones in beta have none of that, so a figure there could differ from the
 * one the spot shows at home. They show WHERE the spots are, neutral, and a tap opens the spot in its zone.
 */
import { ALL_SPOTS, getSpotsForSector, type SailingSpot } from './spots';
import { SECTORS, WHOLE_SECTOR_ID, sectorById } from './sectors';

function kmBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

/** The spots of other zones that stand in this zone's view. None in a zone that scores its own. */
export function guestSpotsForSector(sectorId: string): SailingSpot[] {
  if (getSpotsForSector(sectorId).length > 0) return [];
  if (sectorId === WHOLE_SECTOR_ID) return ALL_SPOTS;
  const sector = sectorById(sectorId);
  if (!sector?.beta) return [];
  const [lon0, lat0] = sector.center;
  return ALL_SPOTS.filter((s) => kmBetween(lat0, lon0, s.center[1], s.center[0]) <= sector.radiusKm);
}

/** The zone that scores a spot, or undefined for an id nobody has. */
export function homeSectorOfSpot(spotId: string): string | undefined {
  return SECTORS.find((s) => getSpotsForSector(s.id).some((sp) => sp.id === spotId))?.id;
}

/**
 * How far apart (km) guest spots are grouped at a zoom. Wider than in a zone: from all of Galicia a ría is
 * a few pixels. 0 = each one on its own.
 */
export function guestClusterRadiusKm(zoom: number): number {
  if (zoom >= 10.5) return 0;
  if (zoom >= 9.5) return 6;
  if (zoom >= 8.5) return 12;
  if (zoom >= 7.5) return 22;
  return 35;
}
