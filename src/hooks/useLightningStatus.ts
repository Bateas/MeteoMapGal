/**
 * The measured lightning state around the chosen spot, or around the active sector's point while
 * no spot is chosen (services/lightningStatus.ts), for the ticker. Recomputed with every
 * lightning poll.
 */
import { useMemo } from 'react';
import { useLightningStore } from './useLightningData';
import { useSpotLightningRisk } from './useSpotLightningRisk';
import { useSectorStore } from '../store/sectorStore';
import { useSpotStore } from '../store/spotStore';
import { getSpotsForSector } from '../config/spots';
import { lightningPlace, lightningStatus, type LightningStatus } from '../services/lightningStatus';

export function useLightningStatus(): LightningStatus {
  const strikes = useLightningStore((s) => s.strikes);
  const sectorLevel = useLightningStore((s) => s.stormAlert.level);
  const lastFetch = useLightningStore((s) => s.lastFetch);
  const sectorId = useSectorStore((s) => s.activeSector.id);
  const center = useSectorStore((s) => s.activeSector.center); // [lon, lat]
  const activeSpotId = useSpotStore((s) => s.activeSpotId);
  const risks = useSpotLightningRisk();
  // lastFetch is a dependency on purpose: a poll that brings the same strikes still ages them.
  return useMemo(() => {
    // A spot of another sector stays chosen in the store after the sector changes: it is not
    // on screen, so the sector's point is the place.
    const spot = activeSpotId ? getSpotsForSector(sectorId).find((s) => s.id === activeSpotId) ?? null : null;
    const risk = spot ? risks.find((r) => r.spotId === spot.id)?.level ?? null : null;
    const place = lightningPlace(center, sectorLevel, spot, risk);
    return lightningStatus(strikes, place.lat, place.lon, place.level, Date.now(), place.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strikes, sectorLevel, center, sectorId, activeSpotId, risks, lastFetch]);
}
